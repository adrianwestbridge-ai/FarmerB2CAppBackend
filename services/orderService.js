const Order = require('../models/Order');
const Product = require('../models/Product');
const Partner = require('../models/Partner');
const Farmer = require('../models/Farmer');
const CartItem = require('../models/CartItem');
const { nextNumber } = require('../models/Counter');
const { AppError } = require('../utils/i18n');
const { audit, actorRoleOf } = require('../utils/audit');
const { getSettings } = require('../utils/settings');
const { cleanText, cleanImage, toMoney, requireValidId } = require('../utils/validators');
const { priceCart, deliveryChargeFor } = require('./pricingService');
const payments = require('./paymentService');
const wallet = require('./walletService');
const referrals = require('./referralService');

// Statuses from which the reserved stock is still held by the order (goods not handed over).
const STOCK_HELD = ['PENDING_APPROVAL', 'APPROVED', 'ASSIGNED', 'DELIVERY_FAILED'];

const actorOf = (req) => ({
  byId: req.user ? String(req.user._id) : null,
  byRole: actorRoleOf(req.user),
  byName: req.user ? (req.user.name || req.user.username || '') : '',
});

const pushStatus = (order, status, req, note = '') => {
  order.statusHistory.push({ status, at: new Date(), ...actorOf(req), note });
  order.status = status;
};

const pushPayment = (order, paymentStatus, req, note = '') => {
  order.paymentHistory.push({ status: paymentStatus, at: new Date(), ...actorOf(req), note });
  order.paymentStatus = paymentStatus;
};

const assertStatus = (order, allowed) => {
  if (!allowed.includes(order.status)) {
    throw new AppError(409, 'ORDER_TRANSITION_INVALID', { status: order.status });
  }
};

const requireReason = (reason) => {
  const clean = cleanText(reason, 500);
  if (clean.length < 3) throw new AppError(400, 'ORDER_REASON_REQUIRED');
  return clean;
};

const saveOrder = async (order) => {
  try {
    return await order.save();
  } catch (err) {
    if (err && err.name === 'VersionError') throw new AppError(409, 'ORDER_CHANGED');
    throw err;
  }
};

const loadOrder = async (id) => {
  requireValidId(id);
  const order = await Order.findById(id);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND');
  return order;
};

const auditOrder = (req, order, action, extra = {}) => audit(req, {
  action,
  entityType: 'ORDER',
  entityId: order._id,
  entityRef: order.orderNumber,
  ...extra,
});

// ─── Stock ───────────────────────────────────────────────────────────────────

const reserveStock = async (lines) => {
  const reserved = [];
  try {
    for (const line of lines) {
      // eslint-disable-next-line no-await-in-loop
      const result = await Product.updateOne(
        { _id: line.productId, isActive: true, quantityAvailable: { $gte: line.quantity } },
        { $inc: { quantityAvailable: -line.quantity } },
      );
      if (result.modifiedCount !== 1) {
        // eslint-disable-next-line no-await-in-loop
        const p = await Product.findById(line.productId).select('name quantityAvailable');
        throw new AppError(400, 'PRODUCT_OUT_OF_STOCK', { name: p ? p.name : line.productName, available: p ? p.quantityAvailable : 0 });
      }
      reserved.push(line);
    }
  } catch (err) {
    await releaseStock(reserved);
    throw err;
  }
};

const releaseStock = async (lines) => {
  await Promise.all(lines.map((line) => Product.updateOne(
    { _id: line.productId },
    { $inc: { quantityAvailable: line.quantity } },
  )));
};

// ─── Payment side effects of an order ending without delivery ───────────────

// Recomputed from the payment ledger: confirmed QR money becomes a refund, nothing else is owed.
const settlePaymentOnTermination = (order, req) => payments.recomputePayment(order, req);

const clearAssignment = (order) => {
  order.assignedPartnerId = null;
  order.assignedPartnerName = '';
  order.assignedPartnerPhone = '';
  order.assignedAt = null;
  order.assignedBy = '';
  order.assignedByName = '';
};

// ─── Wallet (refer & earn) ───────────────────────────────────────────────────

/**
 * Wallet money the farmer can put towards this quote (only when they asked for it).
 * Reads the balance fresh; the debit at placement is atomic anyway.
 */
const walletForQuote = async (farmerId, quote, useWallet) => {
  if (!(useWallet === true || useWallet === 'true')) return 0;
  const settings = await getSettings();
  if (settings.walletRedeemEnabled === false) return 0;
  const fresh = await Farmer.findById(farmerId).select('walletBalance');
  return wallet.usableFor(fresh ? fresh.walletBalance : 0, quote.itemsTotal);
};

/** Quote with the wallet applied (what the checkout screen shows and what placement charges). */
const applyWallet = (quote, walletUsed, walletBalance) => ({
  ...quote,
  walletBalance: toMoney(walletBalance || 0),
  walletUsed: toMoney(walletUsed),
  totalBeforeWallet: quote.totalAmount,
  totalAmount: toMoney(quote.totalAmount - walletUsed),
});

/** Give back the wallet money of an order that ended without delivery. Idempotent. */
const refundWallet = async (req, order, note) => {
  const due = toMoney((order.walletUsed || 0) - (order.walletRefunded || 0));
  if (!(due > 0)) return;
  const before = order.walletRefunded || 0;
  const res = await Order.updateOne({ _id: order._id, walletRefunded: before }, { $set: { walletRefunded: toMoney(before + due) } });
  if (res.modifiedCount !== 1) return; // refunded by another request
  order.walletRefunded = toMoney(before + due);
  try {
    await wallet.credit(req, order.farmerId, due, { type: 'ORDER_REFUND', orderId: order._id, orderNumber: order.orderNumber, note });
  } catch (err) {
    await Order.updateOne({ _id: order._id }, { $set: { walletRefunded: before } });
    console.error('[wallet] refund failed for order', order.orderNumber, err.message);
  }
};

// ─── Farmer: place order ─────────────────────────────────────────────────────

const { PAYMENT_REF_RE, normalizeReference } = payments;

const placeOrder = async (req, body) => {
  const farmer = req.user;
  const idempotencyKey = body.idempotencyKey ? cleanText(body.idempotencyKey, 80) : null;

  if (idempotencyKey) {
    const existing = await Order.findOne({ farmerId: farmer._id, idempotencyKey });
    if (existing) return { order: existing, duplicate: true };
  }

  const deliveryAddress = cleanText(body.deliveryAddress, 500);
  if (!deliveryAddress) throw new AppError(400, 'ADDRESS_REQUIRED');

  const paymentMethod = String(body.paymentMethod || '').toUpperCase();
  if (!['COD', 'ONLINE'].includes(paymentMethod)) throw new AppError(400, 'PAYMENT_METHOD_INVALID');
  const settings = await getSettings();
  if ((paymentMethod === 'COD' && !settings.codEnabled) || (paymentMethod === 'ONLINE' && (!settings.onlineEnabled || !settings.upiQrImage))) {
    throw new AppError(400, 'PAYMENT_METHOD_DISABLED');
  }

  let paymentReference = '';
  if (paymentMethod === 'ONLINE') {
    paymentReference = normalizeReference(body.paymentReference);
    if (!paymentReference) throw new AppError(400, 'PAYMENT_REFERENCE_REQUIRED');
    if (!PAYMENT_REF_RE.test(paymentReference)) throw new AppError(400, 'PAYMENT_REFERENCE_INVALID');
    await payments.assertReferenceUnused(paymentReference, null);
  }

  const quote = await priceCart(body.items, { strict: true });
  const walletUse = await walletForQuote(farmer._id, quote, body.useWallet);
  const totalAmount = toMoney(quote.totalAmount - walletUse);

  // The farmer confirmed a specific final amount; refuse silently charging something else.
  if (body.expectedTotal !== undefined && body.expectedTotal !== null) {
    if (toMoney(body.expectedTotal) !== totalAmount) {
      const err = new AppError(409, 'PRICE_CHANGED');
      err.data = applyWallet(quote, walletUse, farmer.walletBalance);
      throw err;
    }
  }

  await reserveStock(quote.items);

  const now = new Date();
  let order;
  let walletDebited = false;
  try {
    order = new Order({
      orderNumber: await nextNumber('ORD'),
      farmerId: farmer._id,
      owner_id: farmer.owner_id,
      farmerName: farmer.name || farmer.username || '',
      farmerPhone: farmer.phoneNumber || '',
      deliveryAddress,
      items: quote.items.map(({ availableStock, ...line }) => line),
      mrpTotal: quote.mrpTotal,
      subtotal: quote.subtotal,
      discount: quote.discount,
      deliveryCharge: quote.deliveryCharge,
      walletUsed: walletUse,
      totalAmount,
      status: 'PENDING_APPROVAL',
      statusHistory: [{ status: 'PENDING_APPROVAL', at: now, ...actorOf(req), note: 'Order placed' }],
      trackingNote: 'Waiting for admin approval',
      paymentMethod,
      paymentStatus: 'PENDING',
      paymentHistory: [],
      settlementStatus: 'NOT_APPLICABLE',
      idempotencyKey,
    });
    if (walletUse > 0) {
      await wallet.debit(req, farmer._id, walletUse, { type: 'ORDER_REDEEM', orderId: order._id, orderNumber: order.orderNumber, note: `Used on order ${order.orderNumber}` });
      walletDebited = true;
    }
    if (paymentMethod === 'ONLINE' && order.totalAmount > 0) {
      // The farmer may pay only part by QR (paidAmount); the rest is collected in cash on delivery.
      await payments.addFarmerPayment(req, order, { paymentReference, amount: body.paidAmount });
    } else {
      payments.recomputePayment(order, req, walletUse > 0 && order.totalAmount === 0 ? `Paid from wallet ₹${walletUse}` : 'Cash on delivery');
    }
    await order.save();
  } catch (err) {
    await releaseStock(quote.items);
    if (walletDebited) {
      await wallet.credit(req, farmer._id, walletUse, { type: 'ORDER_REFUND', orderId: order._id, orderNumber: order.orderNumber, note: 'Order could not be placed' }).catch((e) => console.error('[wallet] could not return money:', e.message));
    }
    if (err && err.code === 11000) {
      if (idempotencyKey && err.keyPattern && err.keyPattern.idempotencyKey) {
        const existing = await Order.findOne({ farmerId: farmer._id, idempotencyKey });
        if (existing) return { order: existing, duplicate: true };
      }
      if (err.keyPattern && err.keyPattern.paymentReference) throw new AppError(400, 'PAYMENT_REFERENCE_USED');
    }
    throw err;
  }

  // Remove the ordered products from the farmer's cart.
  await CartItem.deleteMany({ owner_id: farmer.owner_id, productId: { $in: quote.items.map((l) => l.productId) } });

  await auditOrder(req, order, 'ORDER_PLACED', {
    toStatus: 'PENDING_APPROVAL',
    metadata: { totalAmount: order.totalAmount, discount: order.discount, walletUsed: order.walletUsed, paymentMethod, items: order.items.length },
  });

  return { order, duplicate: false };
};

// ─── Admin: verification, approval, rejection ───────────────────────────────

const recordVerification = async (req, id, { outcome, note }) => {
  const order = await loadOrder(id);
  assertStatus(order, ['PENDING_APPROVAL']);
  if (!Order.VERIFICATION_OUTCOMES.includes(outcome)) throw new AppError(400, 'ORDER_VERIFICATION_INVALID');
  order.verificationCalls.push({ outcome, note: cleanText(note, 500), at: new Date(), byId: String(req.user._id), byName: req.user.name || req.user.username });
  order.verificationOutcome = outcome;
  await saveOrder(order);
  await auditOrder(req, order, 'ORDER_VERIFICATION_RECORDED', { reason: cleanText(note, 500), metadata: { outcome } });
  return order;
};

const approveOrder = async (req, id, { note } = {}) => {
  const order = await loadOrder(id);
  assertStatus(order, ['PENDING_APPROVAL']);
  if (order.verificationOutcome !== 'CONFIRMED') throw new AppError(400, 'ORDER_VERIFICATION_REQUIRED');
  const now = new Date();
  pushStatus(order, 'APPROVED', req, cleanText(note, 500) || 'Approved after phone verification');
  order.decisionBy = String(req.user._id);
  order.decisionByName = req.user.name || req.user.username;
  order.decisionAt = now;
  order.approvedAt = now;
  order.trackingNote = 'Order accepted. Waiting for a delivery partner.';
  await saveOrder(order);
  await auditOrder(req, order, 'ORDER_APPROVED', { fromStatus: 'PENDING_APPROVAL', toStatus: 'APPROVED' });
  return order;
};

const rejectOrder = async (req, id, { reason }) => {
  const clean = requireReason(reason);
  const order = await loadOrder(id);
  assertStatus(order, ['PENDING_APPROVAL']);
  pushStatus(order, 'REJECTED', req, clean);
  order.decisionBy = String(req.user._id);
  order.decisionByName = req.user.name || req.user.username;
  order.decisionAt = new Date();
  order.rejectionReason = clean;
  order.trackingNote = `Order rejected: ${clean}`;
  settlePaymentOnTermination(order, req);
  await saveOrder(order);
  await releaseStock(order.items);
  await refundWallet(req, order, `Order ${order.orderNumber} rejected`);
  await auditOrder(req, order, 'ORDER_REJECTED', { fromStatus: 'PENDING_APPROVAL', toStatus: 'REJECTED', reason: clean });
  return order;
};

// Farmers may cancel their own order until a delivery partner has it; admins (with approval
// permission) may cancel at any point before the goods leave with a partner.
const cancelOrder = async (req, id, { reason }) => {
  const clean = requireReason(reason);
  const order = await loadOrder(id);
  const isFarmer = req.userType === 'farmer';
  if (isFarmer) {
    if (String(order.farmerId) !== String(req.user._id)) throw new AppError(404, 'ORDER_NOT_FOUND');
    if (!(order.status === 'PENDING_APPROVAL' || (order.status === 'APPROVED' && !order.assignedPartnerId))) {
      throw new AppError(409, 'ORDER_TRANSITION_INVALID', { status: order.status });
    }
  } else {
    assertStatus(order, ['PENDING_APPROVAL', 'APPROVED', 'ASSIGNED', 'DELIVERY_FAILED']);
  }
  const fromStatus = order.status;
  const hadPartner = order.assignedPartnerId;
  pushStatus(order, 'CANCELLED', req, clean);
  order.cancelledBy = String(req.user._id);
  order.cancelledByRole = actorRoleOf(req.user);
  order.cancelledByName = req.user.name || req.user.username || '';
  order.cancelledAt = new Date();
  order.cancelReason = clean;
  order.trackingNote = `Order cancelled: ${clean}`;
  if (hadPartner) {
    order.assignmentHistory.push({ action: 'RELEASED_BY_ADMIN', partnerId: String(hadPartner), partnerName: order.assignedPartnerName, reason: 'Order cancelled', ...actorOf(req) });
    clearAssignment(order);
  }
  settlePaymentOnTermination(order, req);
  await saveOrder(order);
  await releaseStock(order.items);
  await refundWallet(req, order, `Order ${order.orderNumber} cancelled`);
  await auditOrder(req, order, 'ORDER_CANCELLED', { fromStatus, toStatus: 'CANCELLED', reason: clean });
  return order;
};

// ─── Delivery assignment ─────────────────────────────────────────────────────

const assignTo = (order, partner, req, byAdmin) => {
  const now = new Date();
  order.assignedPartnerId = partner._id;
  order.assignedPartnerName = partner.name || '';
  order.assignedPartnerPhone = partner.phoneNumber || '';
  order.assignedAt = now;
  order.assignedBy = byAdmin ? String(req.user._id) : 'SELF';
  order.assignedByName = byAdmin ? (req.user.name || req.user.username) : (partner.name || '');
  order.assignmentHistory.push({
    action: byAdmin ? 'ASSIGNED_BY_ADMIN' : 'ACCEPTED',
    partnerId: String(partner._id),
    partnerName: partner.name || '',
    ...actorOf(req),
  });
  pushStatus(order, 'ASSIGNED', req, `Delivery partner: ${partner.name || ''}`);
  order.trackingNote = `Delivery partner ${partner.name || ''} assigned.`;
};

// Partner accepts an approved order from the open pool (confirms availability).
const acceptFromPool = async (req, id) => {
  const partner = req.user;
  if (partner.online === false) throw new AppError(400, 'PARTNER_OFFLINE');
  const order = await loadOrder(id);
  if (order.status !== 'APPROVED') {
    if (['ASSIGNED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.status)) throw new AppError(409, 'ORDER_ALREADY_TAKEN');
    throw new AppError(409, 'ORDER_TRANSITION_INVALID', { status: order.status });
  }
  assignTo(order, partner, req, false);
  try {
    await saveOrder(order);
  } catch (err) {
    if (err instanceof AppError && err.key === 'ORDER_CHANGED') throw new AppError(409, 'ORDER_ALREADY_TAKEN');
    throw err;
  }
  await auditOrder(req, order, 'DELIVERY_ACCEPTED', { fromStatus: 'APPROVED', toStatus: 'ASSIGNED', metadata: { partnerId: String(partner._id) } });
  return order;
};

// Admin assigns / reassigns a specific partner.
const adminAssign = async (req, id, { partnerId }) => {
  requireValidId(partnerId);
  const partner = await Partner.findById(partnerId);
  if (!partner || partner.status !== 'Active') throw new AppError(400, 'PARTNER_NOT_AVAILABLE');
  const order = await loadOrder(id);
  assertStatus(order, ['APPROVED', 'ASSIGNED', 'DELIVERY_FAILED']);
  const fromStatus = order.status;
  const previous = order.assignedPartnerId ? { id: String(order.assignedPartnerId), name: order.assignedPartnerName } : null;
  if (previous) {
    order.assignmentHistory.push({ action: 'RELEASED_BY_ADMIN', partnerId: previous.id, partnerName: previous.name, reason: 'Reassigned by admin', ...actorOf(req) });
  }
  assignTo(order, partner, req, true);
  await saveOrder(order);
  await auditOrder(req, order, previous ? 'DELIVERY_REASSIGNED' : 'DELIVERY_ASSIGNED', {
    fromStatus,
    toStatus: 'ASSIGNED',
    metadata: { partnerId: String(partner._id), partnerName: partner.name, previousPartnerId: previous && previous.id },
  });
  return order;
};

// Admin returns an order to the open pool.
const adminRelease = async (req, id, { reason }) => {
  const clean = requireReason(reason);
  const order = await loadOrder(id);
  assertStatus(order, ['ASSIGNED', 'DELIVERY_FAILED']);
  const fromStatus = order.status;
  if (order.assignedPartnerId) {
    order.assignmentHistory.push({ action: 'RELEASED_BY_ADMIN', partnerId: String(order.assignedPartnerId), partnerName: order.assignedPartnerName, reason: clean, ...actorOf(req) });
  }
  clearAssignment(order);
  pushStatus(order, 'APPROVED', req, `Returned to delivery pool: ${clean}`);
  order.trackingNote = 'Waiting for a delivery partner.';
  await saveOrder(order);
  await auditOrder(req, order, 'DELIVERY_RELEASED', { fromStatus, toStatus: 'APPROVED', reason: clean });
  return order;
};

const assertOwnAssignment = (order, partner) => {
  if (!order.assignedPartnerId || String(order.assignedPartnerId) !== String(partner._id)) {
    throw new AppError(403, 'ORDER_NOT_ASSIGNED_TO_YOU');
  }
};

// Partner reports they cannot do an accepted delivery → back to the pool for someone else.
const partnerUnavailable = async (req, id, { reason }) => {
  const clean = requireReason(reason);
  const order = await loadOrder(id);
  assertOwnAssignment(order, req.user);
  assertStatus(order, ['ASSIGNED']);
  order.assignmentHistory.push({ action: 'UNAVAILABLE', partnerId: String(req.user._id), partnerName: req.user.name, reason: clean, ...actorOf(req) });
  clearAssignment(order);
  pushStatus(order, 'APPROVED', req, `Delivery partner unavailable: ${clean}`);
  order.trackingNote = 'Waiting for a delivery partner.';
  await saveOrder(order);
  await auditOrder(req, order, 'DELIVERY_UNAVAILABLE', { fromStatus: 'ASSIGNED', toStatus: 'APPROVED', reason: clean });
  return order;
};

const partnerPickup = async (req, id) => {
  const order = await loadOrder(id);
  assertOwnAssignment(order, req.user);
  assertStatus(order, ['ASSIGNED']);
  order.pickedUpAt = new Date();
  order.assignmentHistory.push({ action: 'PICKED_UP', partnerId: String(req.user._id), partnerName: req.user.name, ...actorOf(req) });
  pushStatus(order, 'OUT_FOR_DELIVERY', req, 'Picked up');
  order.trackingNote = 'Out for delivery.';
  await saveOrder(order);
  await auditOrder(req, order, 'DELIVERY_PICKED_UP', { fromStatus: 'ASSIGNED', toStatus: 'OUT_FOR_DELIVERY' });
  return order;
};

const partnerDeliver = async (req, id, body) => {
  const order = await loadOrder(id);
  assertOwnAssignment(order, req.user);
  assertStatus(order, ['OUT_FOR_DELIVERY']);
  const now = new Date();

  // Cash is collected for whatever QR payments do not cover (full total for COD orders).
  if (order.expectedCollection > 0) {
    const collected = Number(body.amountCollected);
    if (body.amountCollected === undefined || body.amountCollected === null || body.amountCollected === '' || !Number.isFinite(collected) || collected < 0) {
      throw new AppError(400, 'COLLECTION_AMOUNT_INVALID');
    }
    order.amountCollected = toMoney(collected);
    order.collectedAt = now;
    order.collectionNote = cleanText(body.collectionNote, 300);
    // Short or excess collection is flagged for the admin to reconcile.
    order.collectionStatus = order.amountCollected === toMoney(order.expectedCollection) ? 'COLLECTED' : 'DISPUTED';
    order.settlementStatus = order.amountCollected > 0 ? 'PENDING' : 'NOT_APPLICABLE';
  } else if (body.markAsPaid || (body.amountCollected !== undefined && Number(body.amountCollected) > 0)) {
    throw new AppError(403, 'COLLECTION_ONLINE_FORBIDDEN');
  }

  order.deliveredAt = now;
  order.deliveredBy = req.user._id;
  order.deliveryProofUrl = cleanImage(body.deliveryProofUrl);
  order.deliveryNote = cleanText(body.deliveryNote, 500);
  order.assignmentHistory.push({ action: 'DELIVERED', partnerId: String(req.user._id), partnerName: req.user.name, ...actorOf(req) });
  pushStatus(order, 'DELIVERED', req, order.deliveryNote || 'Delivered');
  order.trackingNote = 'Delivered.';
  if (order.expectedCollection > 0) {
    const short = order.amountCollected < order.expectedCollection;
    payments.recomputePayment(order, req, short
      ? `Short collection: cash ₹${order.amountCollected} of ₹${order.expectedCollection}`
      : `Cash ₹${order.amountCollected} collected`);
  } else {
    payments.recomputePayment(order, req);
  }
  await saveOrder(order);
  await auditOrder(req, order, 'ORDER_DELIVERED', {
    fromStatus: 'OUT_FOR_DELIVERY',
    toStatus: 'DELIVERED',
    metadata: { amountCollected: order.amountCollected, expected: order.expectedCollection, collectionStatus: order.collectionStatus },
  });
  // Refer & earn: the farmer's first delivered order pays whoever referred them.
  await referrals.onOrderDelivered(req, order);
  return order;
};

const partnerFail = async (req, id, { reason }) => {
  const clean = requireReason(reason);
  const order = await loadOrder(id);
  assertOwnAssignment(order, req.user);
  assertStatus(order, ['OUT_FOR_DELIVERY']);
  order.failureReason = clean;
  order.failedAt = new Date();
  order.assignmentHistory.push({ action: 'FAILED', partnerId: String(req.user._id), partnerName: req.user.name, reason: clean, ...actorOf(req) });
  pushStatus(order, 'DELIVERY_FAILED', req, clean);
  order.trackingNote = `Delivery attempt failed: ${clean}`;
  await saveOrder(order);
  await auditOrder(req, order, 'DELIVERY_FAILED', { fromStatus: 'OUT_FOR_DELIVERY', toStatus: 'DELIVERY_FAILED', reason: clean });
  return order;
};

/** Return every not-yet-picked-up order of a partner to the pool (offline / suspended). */
const releaseOrdersOfPartner = async (req, partner, reason) => {
  const orders = await Order.find({ assignedPartnerId: partner._id, status: 'ASSIGNED' });
  for (const order of orders) {
    order.assignmentHistory.push({ action: 'UNAVAILABLE', partnerId: String(partner._id), partnerName: partner.name, reason, ...actorOf(req) });
    clearAssignment(order);
    pushStatus(order, 'APPROVED', req, reason);
    order.trackingNote = 'Waiting for a delivery partner.';
    // eslint-disable-next-line no-await-in-loop
    await saveOrder(order);
    // eslint-disable-next-line no-await-in-loop
    await auditOrder(req, order, 'DELIVERY_RELEASED', { fromStatus: 'ASSIGNED', toStatus: 'APPROVED', reason });
  }
  return orders.length;
};

// ─── Admin: deal discount ────────────────────────────────────────────────────

// Until the goods leave with a delivery partner.
const DEAL_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'ASSIGNED'];

/**
 * Spread one discount on the whole bill over the product lines, so GST, settlement and
 * product reports stay right: PERCENT = the same % on every line, AMOUNT = ₹ split by each
 * line's value (after offers), paise left over from rounding go on the biggest line.
 */
const billToLines = (order, bill) => {
  const type = String((bill && bill.type) || 'AMOUNT').toUpperCase();
  const value = Number(bill && bill.value);
  if (!['AMOUNT', 'PERCENT'].includes(type) || !Number.isFinite(value) || value < 0 || (type === 'PERCENT' && value > 100)) {
    throw new AppError(400, 'DEAL_DISCOUNT_INVALID');
  }
  const bases = order.items.map((i) => ({ productId: String(i.productId), base: toMoney(i.lineSubtotal - (i.lineDiscount || 0)) }));
  if (type === 'PERCENT') return bases.map((b) => ({ productId: b.productId, type, value }));

  const total = toMoney(bases.reduce((s, b) => s + b.base, 0));
  const amount = toMoney(value);
  if (amount > total) throw new AppError(400, 'DEAL_DISCOUNT_BILL_TOO_HIGH', { max: total });
  const shares = bases.map((b) => (total > 0 ? Math.floor((amount * b.base * 100) / total) / 100 : 0));
  let left = toMoney(amount - shares.reduce((s, x) => s + x, 0));
  // Rounding remainder: biggest lines first, never beyond a line's own value.
  [...bases.keys()].sort((a, b) => bases[b].base - bases[a].base).forEach((k) => {
    if (left <= 0) return;
    const room = toMoney(bases[k].base - shares[k]);
    const add = toMoney(Math.min(room, left));
    shares[k] = toMoney(shares[k] + add);
    left = toMoney(left - add);
  });
  return bases.map((b, k) => ({ productId: b.productId, type: 'AMOUNT', value: shares[k] }));
};

/**
 * Admin gives a discount the farmer was promised on the phone, either
 *   per product line: { lines: [{ productId, type: 'AMOUNT' | 'PERCENT', value }], reason }
 *   or on the whole bill: { bill: { type: 'AMOUNT' | 'PERCENT', value }, reason }
 * AMOUNT = ₹ off, PERCENT = % of the items after any offer. value 0 removes it.
 * Per line: lines not listed keep their current deal. Whole bill: replaces every line's deal.
 * The delivery charge never changes.
 */
/** Validate deal lines and write them on the order's items (throws DEAL_DISCOUNT_TOO_HIGH per line). */
const applyDealLines = (order, lines) => {
  const wanted = new Map();
  lines.forEach((l) => {
    const type = String((l && l.type) || 'AMOUNT').toUpperCase();
    const value = Number(l && l.value);
    if (!['AMOUNT', 'PERCENT'].includes(type) || !Number.isFinite(value) || value < 0 || (type === 'PERCENT' && value > 100)) {
      throw new AppError(400, 'DEAL_DISCOUNT_INVALID');
    }
    wanted.set(String(l.productId || ''), { type, value: toMoney(value) });
  });
  const ids = new Set(order.items.map((i) => String(i.productId)));
  if ([...wanted.keys()].some((pid) => !ids.has(pid))) throw new AppError(400, 'DEAL_DISCOUNT_INVALID');

  order.items.forEach((item) => {
    const want = wanted.get(String(item.productId));
    if (!want) return;
    const base = toMoney(item.lineSubtotal - (item.lineDiscount || 0));
    const amount = want.type === 'PERCENT' ? toMoney((base * want.value) / 100) : want.value;
    if (amount > base) throw new AppError(400, 'DEAL_DISCOUNT_TOO_HIGH', { name: item.productName, max: base });
    item.dealDiscountType = amount > 0 ? want.type : '';
    item.dealDiscountValue = amount > 0 ? want.value : 0;
    item.dealDiscount = amount;
    item.lineTotal = toMoney(base - amount);
  });
};

/**
 * One place that turns the order's lines into its totals (subtotal, offer + deal discount,
 * wallet, delivery, total). Wallet money can never be more than the items cost: the excess
 * is returned (the caller credits it after saving). Money already paid / reported by QR must
 * still fit in the new total.
 */
const recomputeOrderTotals = (order) => {
  const subtotal = toMoney(order.items.reduce((s, i) => s + (i.lineSubtotal || 0), 0));
  const mrpTotal = toMoney(order.items.reduce((s, i) => s + (i.lineMrpTotal || i.lineSubtotal || 0), 0));
  const offerDiscount = toMoney(order.items.reduce((s, i) => s + (i.lineDiscount || 0), 0));
  const dealDiscount = toMoney(order.items.reduce((s, i) => s + (i.dealDiscount || 0), 0));
  const itemsTotal = toMoney(subtotal - offerDiscount - dealDiscount);
  const walletExcess = toMoney(Math.max(0, (order.walletUsed || 0) - itemsTotal));
  const walletUsed = toMoney((order.walletUsed || 0) - walletExcess);
  const totalAmount = toMoney(itemsTotal - walletUsed + (order.deliveryCharge || 0));

  const alreadyIn = toMoney((order.amountPaidOnline || 0) + (order.amountPendingOnline || 0));
  if (totalAmount < alreadyIn) throw new AppError(400, 'DEAL_DISCOUNT_PAID', { paid: alreadyIn });

  order.subtotal = subtotal;
  order.mrpTotal = mrpTotal;
  order.dealDiscount = dealDiscount;
  order.discount = toMoney(offerDiscount + dealDiscount);
  order.walletUsed = walletUsed;
  order.totalAmount = totalAmount;
  return walletExcess;
};

const returnWalletExcess = async (req, order, amount, why) => {
  if (!(amount > 0)) return;
  await wallet.credit(req, order.farmerId, amount, { type: 'ORDER_REFUND', orderId: order._id, orderNumber: order.orderNumber, note: `${why} on ${order.orderNumber}: unused wallet money returned` })
    .catch((e) => console.error('[wallet] refund failed:', e.message));
};

/** Write a deal (lines or whole bill) on the order in memory; returns the scope it ended with. */
const writeDeal = (order, { lines, bill }, reason) => {
  const isBill = !!bill && !lines;
  const dealLines = isBill ? billToLines(order, bill) : lines;
  if (!Array.isArray(dealLines) || dealLines.length === 0) throw new AppError(400, 'DEAL_DISCOUNT_INVALID');
  applyDealLines(order, dealLines);
  const dealNow = toMoney(order.items.reduce((s, i) => s + (i.dealDiscount || 0), 0));
  const scope = dealNow > 0 ? (isBill ? 'BILL' : 'LINES') : '';
  order.dealScope = scope;
  order.dealBillType = scope === 'BILL' ? String(bill.type || 'AMOUNT').toUpperCase() : '';
  order.dealBillValue = scope === 'BILL' ? toMoney(Number(bill.value)) : 0;
  order.dealDiscountReason = dealNow > 0 ? reason : '';
  return scope;
};

/**
 * Admin gives a discount the farmer was promised on the phone, either
 *   per product line: { lines: [{ productId, type: 'AMOUNT' | 'PERCENT', value }], reason }
 *   or on the whole bill: { bill: { type: 'AMOUNT' | 'PERCENT', value }, reason }
 * AMOUNT = ₹ off, PERCENT = % of the items after any offer. value 0 removes it.
 * Per line: lines not listed keep their current deal. Whole bill: replaces every line's deal.
 * The delivery charge never changes.
 */
const setDealDiscount = async (req, id, body = {}) => {
  const reason = requireReason(body.reason);
  const order = await loadOrder(id);
  assertStatus(order, DEAL_STATUSES);

  const fromDeal = toMoney(order.dealDiscount || 0);
  const fromTotal = toMoney(order.totalAmount);
  const scope = writeDeal(order, { lines: body.lines, bill: body.bill }, reason);
  const walletExcess = recomputeOrderTotals(order);
  const dealDiscount = order.dealDiscount;
  const totalAmount = order.totalAmount;

  order.dealHistory.push({ at: new Date(), ...actorOf(req), scope, fromDealDiscount: fromDeal, toDealDiscount: dealDiscount, fromTotal, toTotal: totalAmount, reason });
  payments.recomputePayment(order, req, `Deal discount ₹${dealDiscount}: total ₹${fromTotal} → ₹${totalAmount}`);
  await saveOrder(order);

  await returnWalletExcess(req, order, walletExcess, 'Deal discount');
  await auditOrder(req, order, 'ORDER_DEAL_DISCOUNT', {
    reason,
    metadata: { scope, fromDealDiscount: fromDeal, toDealDiscount: dealDiscount, fromTotal, toTotal: totalAmount, walletReturned: walletExcess },
  });
  return order;
};

// ─── Admin: change the products of an order ──────────────────────────────────

// Until a delivery partner has the order.
const EDIT_STATUSES = ['PENDING_APPROVAL', 'APPROVED'];

/** [{ productId, quantity }] → Map(productId → quantity); quantity 0 = remove. */
const wantedQuantities = (items) => {
  if (!Array.isArray(items)) throw new AppError(400, 'ORDER_ITEMS_EMPTY');
  const want = new Map();
  items.forEach((it) => {
    const pid = String((it && it.productId) || '');
    const qty = Math.floor(Number(it && it.quantity));
    requireValidId(pid);
    if (!Number.isFinite(qty) || qty < 0) throw new AppError(400, 'CART_QTY_INVALID');
    want.set(pid, (want.get(pid) || 0) + qty);
  });
  if (![...want.values()].some((q) => q > 0)) throw new AppError(400, 'ORDER_ITEMS_EMPTY');
  return want;
};

/** Re-apply the order's deal to its (changed) lines: whole bill again, or each line's own deal capped. */
const reapplyDeal = (order) => {
  if (order.dealScope === 'BILL') {
    const base = toMoney(order.items.reduce((s, i) => s + i.lineSubtotal - (i.lineDiscount || 0), 0));
    const value = order.dealBillType === 'PERCENT' ? order.dealBillValue : Math.min(order.dealBillValue || 0, base);
    order.items.forEach((i) => { i.dealDiscount = 0; i.dealDiscountType = ''; i.dealDiscountValue = 0; });
    applyDealLines(order, billToLines(order, { type: order.dealBillType || 'AMOUNT', value }));
    order.dealBillValue = toMoney(value);
    return;
  }
  order.items.forEach((item) => {
    const base = toMoney(item.lineSubtotal - (item.lineDiscount || 0));
    let deal = 0;
    if (item.dealDiscountType === 'PERCENT') deal = toMoney((base * (item.dealDiscountValue || 0)) / 100);
    else if (item.dealDiscountType === 'AMOUNT') deal = Math.min(toMoney(item.dealDiscountValue || item.dealDiscount || 0), base);
    if (item.dealDiscountType === 'AMOUNT') item.dealDiscountValue = deal;
    item.dealDiscount = deal;
    if (!(deal > 0)) { item.dealDiscountType = ''; item.dealDiscountValue = 0; }
    item.lineTotal = toMoney(base - deal);
  });
  if (!order.items.some((i) => (i.dealDiscount || 0) > 0)) { order.dealScope = ''; order.dealDiscountReason = ''; }
};

/**
 * Admin adds / removes products or changes quantities before a delivery partner has the order:
 *   { items: [{ productId, quantity }], reason }  — the full new list; quantity 0 or left out = removed.
 * Lines already in the order keep the price and offer the farmer was told; new products get
 * today's price and offer. Stock follows the change. The deal (whole bill or per line) is applied
 * again to the new lines, and the delivery charge follows the free-delivery rule.
 */
const editOrderItems = async (req, id, body = {}) => {
  const reason = requireReason(body.reason);
  const order = await loadOrder(id);
  if (!EDIT_STATUSES.includes(order.status)) throw new AppError(409, 'ORDER_EDIT_CLOSED');
  const want = wantedQuantities(body.items);

  const current = new Map(order.items.map((i) => [String(i.productId), i]));
  const added = [...want.entries()].filter(([pid, q]) => q > 0 && !current.has(pid));
  const priced = added.length ? await priceCart(added.map(([productId, quantity]) => ({ productId, quantity })), { strict: true }) : { items: [] };

  // Stock: take more for increases / new lines, give back decreases / removed lines.
  const take = [];
  const give = [];
  const changes = [];
  order.items.forEach((item) => {
    const pid = String(item.productId);
    const to = want.get(pid) || 0;
    if (to === item.quantity) return;
    if (to > item.quantity) take.push({ productId: item.productId, productName: item.productName, quantity: to - item.quantity });
    else give.push({ productId: item.productId, quantity: item.quantity - to });
    changes.push({ productId: pid, productName: item.productName, fromQty: item.quantity, toQty: to });
  });
  priced.items.forEach((l) => {
    take.push({ productId: l.productId, productName: l.productName, quantity: l.quantity });
    changes.push({ productId: String(l.productId), productName: l.productName, fromQty: 0, toQty: l.quantity });
  });
  if (changes.length === 0) throw new AppError(400, 'ORDER_ITEMS_UNCHANGED');

  const fromTotal = toMoney(order.totalAmount);
  const settings = await getSettings();

  // New line list: kept lines at their old price (offer per unit kept), then the new products.
  const lines = [];
  order.items.forEach((item) => {
    const to = want.get(String(item.productId)) || 0;
    if (to <= 0) return;
    const line = typeof item.toObject === 'function' ? item.toObject() : { ...item };
    if (to !== line.quantity) {
      const perUnit = line.quantity > 0 ? (line.lineDiscount || 0) / line.quantity : 0;
      line.quantity = to;
      line.lineSubtotal = toMoney(line.unitPrice * to);
      line.lineMrpTotal = toMoney((line.mrp || line.unitPrice) * to);
      line.lineDiscount = toMoney(perUnit * to);
    }
    lines.push(line);
  });
  priced.items.forEach(({ availableStock, ...line }) => lines.push({ ...line, dealDiscount: 0, dealDiscountType: '', dealDiscountValue: 0 }));
  order.items = lines;

  reapplyDeal(order);
  const itemsAfterOffers = toMoney(order.items.reduce((s, i) => s + i.lineSubtotal - (i.lineDiscount || 0), 0));
  order.deliveryCharge = deliveryChargeFor(itemsAfterOffers, settings);
  const walletExcess = recomputeOrderTotals(order);

  await reserveStock(take);
  try {
    order.itemHistory.push({ at: new Date(), ...actorOf(req), changes, fromTotal, toTotal: order.totalAmount, reason });
    payments.recomputePayment(order, req, `Products changed: total ₹${fromTotal} → ₹${order.totalAmount}`);
    await saveOrder(order);
  } catch (err) {
    await releaseStock(take);
    throw err;
  }
  await releaseStock(give);
  await returnWalletExcess(req, order, walletExcess, 'Products changed');

  await auditOrder(req, order, 'ORDER_ITEMS_EDITED', {
    reason,
    metadata: { changes, fromTotal, toTotal: order.totalAmount, walletReturned: walletExcess },
  });
  return order;
};

// ─── Admin: place an order for a farmer (phone order) ────────────────────────

/**
 * Super Admin / Admin places an order on behalf of a farmer who cannot use the app:
 *   { farmerId, items: [{ productId, quantity }], deliveryAddress?, deal?: { type, value }, note? }
 * Cash on delivery, no wallet. The admin spoke to the farmer, so it starts APPROVED (in the
 * delivery pool) without the phone-verification step. The farmer sees it in their app as usual.
 */
const adminPlaceOrder = async (req, body = {}) => {
  requireValidId(body.farmerId);
  const farmer = await Farmer.findById(body.farmerId);
  if (!farmer || farmer.status !== 'Active') throw new AppError(404, 'USER_NOT_FOUND');
  const settings = await getSettings();
  if (!settings.codEnabled) throw new AppError(400, 'PAYMENT_METHOD_DISABLED');

  const deliveryAddress = cleanText(body.deliveryAddress, 500)
    || [farmer.addressLine, farmer.village, farmer.district, farmer.state, farmer.pincode].filter(Boolean).join(', ');
  if (!deliveryAddress) throw new AppError(400, 'ADDRESS_REQUIRED');
  const note = cleanText(body.note, 500);
  const deal = body.deal && Number(body.deal.value) > 0 ? body.deal : null;
  const dealReason = note || 'Discount given on phone order';

  const quote = await priceCart(body.items, { strict: true });
  const now = new Date();
  const adminName = req.user.name || req.user.username || '';
  const order = new Order({
    orderNumber: await nextNumber('ORD'),
    farmerId: farmer._id,
    owner_id: farmer.owner_id,
    farmerName: farmer.name || farmer.username || '',
    farmerPhone: farmer.phoneNumber || '',
    deliveryAddress,
    items: quote.items.map(({ availableStock, ...line }) => line),
    mrpTotal: quote.mrpTotal,
    subtotal: quote.subtotal,
    discount: quote.discount,
    deliveryCharge: quote.deliveryCharge,
    walletUsed: 0,
    totalAmount: quote.totalAmount,
    status: 'APPROVED',
    statusHistory: [
      { status: 'PENDING_APPROVAL', at: now, ...actorOf(req), note: `Placed by ${adminName} for the farmer (phone order)` },
      { status: 'APPROVED', at: now, ...actorOf(req), note: 'Approved: placed by admin after talking to the farmer' },
    ],
    trackingNote: 'Order accepted. Waiting for a delivery partner.',
    verificationOutcome: 'CONFIRMED',
    decisionBy: String(req.user._id),
    decisionByName: adminName,
    decisionAt: now,
    approvedAt: now,
    placedByAdmin: true,
    placedById: String(req.user._id),
    placedByName: adminName,
    adminNote: note,
    paymentMethod: 'COD',
    paymentStatus: 'PENDING',
    paymentHistory: [],
    settlementStatus: 'NOT_APPLICABLE',
  });
  if (deal) {
    const scope = writeDeal(order, { bill: deal }, dealReason);
    recomputeOrderTotals(order);
    order.dealHistory.push({ at: now, ...actorOf(req), scope, fromDealDiscount: 0, toDealDiscount: order.dealDiscount, fromTotal: quote.totalAmount, toTotal: order.totalAmount, reason: dealReason });
  }
  payments.recomputePayment(order, req, 'Cash on delivery (phone order)');

  await reserveStock(quote.items);
  try {
    await order.save();
  } catch (err) {
    await releaseStock(quote.items);
    throw err;
  }
  await auditOrder(req, order, 'ORDER_PLACED_BY_ADMIN', {
    toStatus: 'APPROVED',
    reason: note,
    metadata: { farmer: order.farmerName, totalAmount: order.totalAmount, dealDiscount: order.dealDiscount || 0, items: order.items.length },
  });
  return order;
};

// ─── Payments ────────────────────────────────────────────────────────────────

const assertOnlinePaymentsOpen = async () => {
  const settings = await getSettings();
  if (!settings.onlineEnabled || !settings.upiQrImage) throw new AppError(400, 'PAYMENT_METHOD_DISABLED');
};

/** Farmer reports a (further) QR payment for an order: any amount up to what is still open. */
const submitPaymentReference = async (req, id, { paymentReference, amount }) => {
  const order = await loadOrder(id);
  if (String(order.farmerId) !== String(req.user._id)) throw new AppError(404, 'ORDER_NOT_FOUND');
  if (['REJECTED', 'CANCELLED'].includes(order.status)) throw new AppError(409, 'ORDER_TRANSITION_INVALID', { status: order.status });
  await assertOnlinePaymentsOpen();
  const from = order.paymentStatus;
  const entry = await payments.addFarmerPayment(req, order, { paymentReference, amount });
  await saveOrder(order);
  await auditOrder(req, order, 'PAYMENT_REFERENCE_SUBMITTED', { fromStatus: from, toStatus: order.paymentStatus, metadata: { reference: entry.reference, amount: entry.amount, entryId: String(entry._id) } });
  return order;
};

/** Accounts team: confirm (with the amount received) or reject one reported QR payment. */
const reviewPaymentEntry = async (req, id, entryId, body) => {
  const order = await loadOrder(id);
  const entry = payments.findEntry(order, entryId);
  const from = order.paymentStatus;
  payments.reviewEntry(req, order, entry, body || {});
  await saveOrder(order);
  await auditOrder(req, order, entry.status === 'CONFIRMED' ? 'PAYMENT_VERIFIED' : 'PAYMENT_REJECTED', {
    fromStatus: from,
    toStatus: order.paymentStatus,
    reason: entry.rejectReason || '',
    metadata: { entryId: String(entry._id), reference: entry.reference, reported: entry.amount, confirmed: entry.confirmedAmount },
  });
  return order;
};

/** Older clients: review the oldest waiting payment of the order. */
const verifyPayment = async (req, id, body) => {
  const order = await loadOrder(id);
  const entry = (order.payments || []).find((p) => p.status === 'PENDING');
  if (!entry) throw new AppError(409, 'PAYMENT_NOT_AWAITING');
  return reviewPaymentEntry(req, id, entry._id, body);
};

/** Super Admin: correct an entry (amount / status) with a reason. */
const editPaymentEntry = async (req, id, entryId, body) => {
  const order = await loadOrder(id);
  const entry = payments.findEntry(order, entryId);
  const from = order.paymentStatus;
  payments.editEntry(req, order, entry, body || {});
  await saveOrder(order);
  const edit = entry.edits[entry.edits.length - 1];
  await auditOrder(req, order, 'PAYMENT_EDITED', {
    fromStatus: from,
    toStatus: order.paymentStatus,
    reason: edit.reason,
    metadata: { entryId: String(entry._id), fromAmount: edit.fromAmount, toAmount: edit.toAmount, fromEntryStatus: edit.fromStatus, toEntryStatus: edit.toStatus },
  });
  return order;
};

/** Super Admin: record a payment received outside the app (e.g. reported on the helpline). */
const addManualPayment = async (req, id, body) => {
  const order = await loadOrder(id);
  if (['REJECTED', 'CANCELLED'].includes(order.status)) throw new AppError(409, 'ORDER_TRANSITION_INVALID', { status: order.status });
  const from = order.paymentStatus;
  const entry = await payments.addManualEntry(req, order, body || {});
  await saveOrder(order);
  await auditOrder(req, order, 'PAYMENT_RECORDED', { fromStatus: from, toStatus: order.paymentStatus, reason: entry.note, metadata: { entryId: String(entry._id), amount: entry.confirmedAmount, reference: entry.reference } });
  return order;
};

const recordRefund = async (req, id, { refundReference, amount, reason }) => {
  const order = await loadOrder(id);
  if (order.paymentStatus !== 'REFUND_PENDING') throw new AppError(409, 'REFUND_NOT_APPLICABLE');
  const refundAmount = amount !== undefined && amount !== '' ? toMoney(amount) : order.refundAmount || order.totalAmount;
  if (!(refundAmount > 0)) throw new AppError(400, 'VALIDATION_FAILED');
  // Never refund more than the farmer actually paid (confirmed QR payments).
  const maxRefund = toMoney(order.amountPaidOnline || order.refundAmount || 0);
  if (refundAmount > maxRefund) throw new AppError(400, 'REFUND_AMOUNT_TOO_HIGH', { max: maxRefund });
  order.refundAmount = refundAmount;
  order.refundReference = cleanText(refundReference, 60);
  order.refundReason = cleanText(reason, 300);
  order.refundedAt = new Date();
  order.refundedBy = String(req.user._id);
  pushPayment(order, 'REFUNDED', req, `Refund ₹${refundAmount}${order.refundReference ? ` ref ${order.refundReference}` : ''}`);
  await saveOrder(order);
  await auditOrder(req, order, 'PAYMENT_REFUNDED', { fromStatus: 'REFUND_PENDING', toStatus: 'REFUNDED', reason: order.refundReason, metadata: { amount: refundAmount, reference: order.refundReference } });
  return order;
};

module.exports = {
  STOCK_HELD,
  DEAL_STATUSES,
  EDIT_STATUSES,
  placeOrder,
  adminPlaceOrder,
  editOrderItems,
  setDealDiscount,
  walletForQuote,
  applyWallet,
  recordVerification,
  approveOrder,
  rejectOrder,
  cancelOrder,
  acceptFromPool,
  adminAssign,
  adminRelease,
  partnerUnavailable,
  partnerPickup,
  partnerDeliver,
  partnerFail,
  releaseOrdersOfPartner,
  submitPaymentReference,
  verifyPayment,
  reviewPaymentEntry,
  editPaymentEntry,
  addManualPayment,
  recordRefund,
  loadOrder,
  saveOrder,
  actorOf,
  pushStatus,
  pushPayment,
};
