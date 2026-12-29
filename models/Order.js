const mongoose = require('mongoose');

const ORDER_STATUSES = [
  'PENDING_APPROVAL', // placed by the farmer, waiting for an admin to verify by phone
  'APPROVED',         // accepted by an admin; available to delivery partners (open pool)
  'ASSIGNED',         // a delivery partner confirmed availability / was assigned
  'OUT_FOR_DELIVERY', // picked up by the delivery partner
  'DELIVERED',
  'DELIVERY_FAILED',  // partner reported a failed attempt; admin decides next step
  'REJECTED',         // admin rejected after verification
  'CANCELLED',        // cancelled by the farmer or an admin
];

// CANCELLED = nothing is owed any more (order rejected / cancelled before any payment was made).
// PARTIALLY_PAID = part of the total has been received (QR payments and/or cash); the rest is still due.
const PAYMENT_STATUSES = ['PENDING', 'AWAITING_VERIFICATION', 'PARTIALLY_PAID', 'PAID', 'FAILED', 'REFUND_PENDING', 'REFUNDED', 'CANCELLED'];
const PAYMENT_ENTRY_STATUSES = ['PENDING', 'CONFIRMED', 'REJECTED'];
const COLLECTION_STATUSES = ['NOT_APPLICABLE', 'PENDING', 'COLLECTED', 'DISPUTED'];
const SETTLEMENT_STATUSES = ['NOT_APPLICABLE', 'PENDING', 'SUBMITTED', 'VERIFIED', 'DISPUTED'];
const VERIFICATION_OUTCOMES = ['CONFIRMED', 'DENIED', 'NOT_REACHABLE', 'DETAILS_INCORRECT'];

const itemSchema = new mongoose.Schema({
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  productName: { type: String, required: true },
  productNameHi: { type: String, default: '' },
  image: { type: String, default: '' },
  unit: { type: String, default: '' },
  unitQuantity: { type: Number, default: 1 },
  mrp: { type: Number, required: true },
  unitPrice: { type: Number, required: true },
  quantity: { type: Number, required: true, min: 1 },
  lineMrpTotal: { type: Number, required: true },
  lineSubtotal: { type: Number, required: true },
  offerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Offer', default: null },
  offerTitle: { type: String, default: '' },
  offerTitleHi: { type: String, default: '' },
  offerDiscountType: { type: String, default: '' },
  offerDiscountValue: { type: Number, default: 0 },
  discountPerUnit: { type: Number, default: 0 },
  lineDiscount: { type: Number, default: 0 },          // offer discount for the line
  // Deal discount an admin agreed with the farmer on the phone (AMOUNT = ₹ off the line, PERCENT = % of the line after the offer).
  dealDiscountType: { type: String, enum: ['', 'AMOUNT', 'PERCENT'], default: '' },
  dealDiscountValue: { type: Number, default: 0 },
  dealDiscount: { type: Number, default: 0 },          // ₹ taken off this line by the deal
  lineTotal: { type: Number, required: true },         // lineSubtotal − lineDiscount − dealDiscount
}, { _id: false });

const dealEventSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  byId: { type: String, default: null },
  byRole: { type: String, default: '' },
  byName: { type: String, default: '' },
  scope: { type: String, default: '' },             // LINES (per product) | BILL (whole bill) | '' (removed)
  fromDealDiscount: { type: Number, default: 0 },
  toDealDiscount: { type: Number, default: 0 },
  fromTotal: { type: Number, default: 0 },
  toTotal: { type: Number, default: 0 },
  reason: { type: String, default: '' },
}, { _id: false });

const itemEventSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  byId: { type: String, default: null },
  byRole: { type: String, default: '' },
  byName: { type: String, default: '' },
  changes: { type: [{ _id: false, productId: String, productName: String, fromQty: Number, toQty: Number }], default: [] },
  fromTotal: { type: Number, default: 0 },
  toTotal: { type: Number, default: 0 },
  reason: { type: String, default: '' },
}, { _id: false });

const historySchema = new mongoose.Schema({
  status: { type: String, required: true },
  at: { type: Date, default: Date.now },
  byId: { type: String, default: null },
  byRole: { type: String, default: '' },
  byName: { type: String, default: '' },
  note: { type: String, default: '' },
}, { _id: false });

const callSchema = new mongoose.Schema({
  outcome: { type: String, enum: VERIFICATION_OUTCOMES, required: true },
  note: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  byId: { type: String, required: true },
  byName: { type: String, default: '' },
}, { _id: false });

const assignmentEventSchema = new mongoose.Schema({
  action: { type: String, enum: ['ACCEPTED', 'ASSIGNED_BY_ADMIN', 'UNAVAILABLE', 'RELEASED_BY_ADMIN', 'FAILED', 'PICKED_UP', 'DELIVERED'], required: true },
  partnerId: { type: String, default: null },
  partnerName: { type: String, default: '' },
  reason: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  byId: { type: String, default: null },
  byRole: { type: String, default: '' },
  byName: { type: String, default: '' },
}, { _id: false });

// Every QR / UPI payment the farmer reports, and every manual entry by the Super Admin.
// The Accounts team confirms (with the amount that actually arrived) or rejects each one.
const paymentEditSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  byId: { type: String, default: null },
  byRole: { type: String, default: '' },
  byName: { type: String, default: '' },
  fromAmount: { type: Number, default: 0 },
  toAmount: { type: Number, default: 0 },
  fromStatus: { type: String, default: '' },
  toStatus: { type: String, default: '' },
  reason: { type: String, default: '' },
}, { _id: false });

const paymentEntrySchema = new mongoose.Schema({
  amount: { type: Number, required: true, min: 0 },          // amount the farmer says they paid
  confirmedAmount: { type: Number, default: 0, min: 0 },     // amount the Accounts team confirmed as received
  reference: { type: String, default: '', trim: true },      // UPI transaction reference (UTR)
  source: { type: String, enum: ['FARMER_QR', 'MANUAL'], default: 'FARMER_QR' },
  status: { type: String, enum: PAYMENT_ENTRY_STATUSES, default: 'PENDING' },
  note: { type: String, default: '' },
  submittedAt: { type: Date, default: Date.now },
  submittedById: { type: String, default: null },
  submittedByRole: { type: String, default: '' },
  submittedByName: { type: String, default: '' },
  reviewedAt: { type: Date, default: null },
  reviewedById: { type: String, default: null },
  reviewedByRole: { type: String, default: '' },
  reviewedByName: { type: String, default: '' },
  rejectReason: { type: String, default: '' },
  edits: { type: [paymentEditSchema], default: [] },
}, { timestamps: false });

const orderSchema = new mongoose.Schema({
  orderNumber: { type: String, required: true, unique: true, index: true },

  // Farmer
  farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer', required: true, index: true },
  owner_id: { type: String, required: true, index: true },
  farmerName: { type: String, default: '' },
  farmerPhone: { type: String, default: '' },
  deliveryAddress: { type: String, required: true },

  // Line items and totals (₹), computed on the server at placement time.
  items: { type: [itemSchema], validate: (v) => Array.isArray(v) && v.length > 0 },
  mrpTotal: { type: Number, required: true },
  subtotal: { type: Number, required: true },
  discount: { type: Number, default: 0 },          // offer discounts + deal discounts
  dealDiscount: { type: Number, default: 0 },      // the deal part of `discount`
  dealDiscountReason: { type: String, default: '' },
  // How the deal was given: per product line, or one figure on the whole bill (spread over the lines).
  dealScope: { type: String, enum: ['', 'LINES', 'BILL'], default: '' },
  dealBillType: { type: String, enum: ['', 'AMOUNT', 'PERCENT'], default: '' },
  dealBillValue: { type: Number, default: 0 },
  dealHistory: { type: [dealEventSchema], default: [] },
  // Products added / removed / quantity changed by an admin before delivery.
  itemHistory: { type: [itemEventSchema], default: [] },
  // Phone order: placed by an admin on behalf of the farmer.
  placedByAdmin: { type: Boolean, default: false },
  placedById: { type: String, default: null },
  placedByName: { type: String, default: '' },
  adminNote: { type: String, default: '' },
  deliveryCharge: { type: Number, default: 0 },
  // Wallet money (refer & earn) the farmer used on this order; returned to the wallet if the order ends without delivery.
  walletUsed: { type: Number, default: 0, min: 0 },
  walletRefunded: { type: Number, default: 0, min: 0 },
  totalAmount: { type: Number, required: true, min: 0 }, // subtotal − discount − walletUsed + deliveryCharge

  // Order lifecycle
  status: { type: String, enum: ORDER_STATUSES, default: 'PENDING_APPROVAL', index: true },
  statusHistory: { type: [historySchema], default: [] },
  trackingNote: { type: String, default: '' },

  // Admin phone verification & decision
  verificationCalls: { type: [callSchema], default: [] },
  verificationOutcome: { type: String, enum: [...VERIFICATION_OUTCOMES, ''], default: '' },
  decisionBy: { type: String, default: null, index: true },
  decisionByName: { type: String, default: '' },
  decisionAt: { type: Date, default: null },
  approvedAt: { type: Date, default: null, index: true },
  rejectionReason: { type: String, default: '' },

  // Cancellation
  cancelledBy: { type: String, default: null },
  cancelledByRole: { type: String, default: '' },
  cancelledByName: { type: String, default: '' },
  cancelledAt: { type: Date, default: null },
  cancelReason: { type: String, default: '' },

  // Delivery assignment
  assignedPartnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', default: null, index: true },
  assignedPartnerName: { type: String, default: '' },
  assignedPartnerPhone: { type: String, default: '' },
  assignedAt: { type: Date, default: null },
  assignedBy: { type: String, default: '' },  // 'SELF' (accepted from pool) or admin id
  assignedByName: { type: String, default: '' },
  assignmentHistory: { type: [assignmentEventSchema], default: [] },
  pickedUpAt: { type: Date, default: null },
  deliveredAt: { type: Date, default: null, index: true },
  deliveredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', default: null, index: true },
  deliveryProofUrl: { type: String, default: '' },
  deliveryNote: { type: String, default: '' },
  failureReason: { type: String, default: '' },
  failedAt: { type: Date, default: null },

  // Payment
  paymentMethod: { type: String, enum: ['COD', 'ONLINE'], required: true },
  paymentStatus: { type: String, enum: PAYMENT_STATUSES, default: 'PENDING', index: true },
  paymentReference: { type: String, default: '', trim: true },
  paymentSubmittedAt: { type: Date, default: null },
  paymentVerifiedBy: { type: String, default: null },
  paymentVerifiedByName: { type: String, default: '' },
  paidAt: { type: Date, default: null },
  paymentFailureReason: { type: String, default: '' },
  refundAmount: { type: Number, default: 0 },
  refundReference: { type: String, default: '' },
  refundReason: { type: String, default: '' },
  refundedAt: { type: Date, default: null },
  refundedBy: { type: String, default: null },
  paymentHistory: { type: [historySchema], default: [] },

  // Payment ledger (QR / UPI). Totals are recomputed from the entries on every change.
  payments: { type: [paymentEntrySchema], default: [] },
  amountPaidOnline: { type: Number, default: 0 },     // confirmed QR / UPI money
  amountPendingOnline: { type: Number, default: 0 },  // reported, waiting for the Accounts team

  // Cash on delivery collection & settlement (separate from the order and payment status)
  expectedCollection: { type: Number, default: 0 },
  amountCollected: { type: Number, default: 0 },
  collectedAt: { type: Date, default: null },
  collectionStatus: { type: String, enum: COLLECTION_STATUSES, default: 'NOT_APPLICABLE', index: true },
  collectionNote: { type: String, default: '' },
  settlementStatus: { type: String, enum: SETTLEMENT_STATUSES, default: 'NOT_APPLICABLE', index: true },
  settlementId: { type: mongoose.Schema.Types.ObjectId, ref: 'Settlement', default: null, index: true },

  // Prevents duplicate submissions from double taps / retries.
  idempotencyKey: { type: String, default: null },
}, {
  timestamps: true,
  // Concurrent edits (e.g. two partners accepting the same order) fail with a VersionError
  // instead of silently overwriting each other.
  optimisticConcurrency: true,
});

orderSchema.index({ farmerId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
orderSchema.index({ paymentReference: 1 }, { unique: true, partialFilterExpression: { paymentReference: { $gt: '' } } });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ 'payments.status': 1, 'payments.submittedAt': -1 });
orderSchema.index({ 'payments.reference': 1 });

module.exports = mongoose.model('Order', orderSchema);
module.exports.ORDER_STATUSES = ORDER_STATUSES;
module.exports.PAYMENT_STATUSES = PAYMENT_STATUSES;
module.exports.PAYMENT_ENTRY_STATUSES = PAYMENT_ENTRY_STATUSES;
module.exports.COLLECTION_STATUSES = COLLECTION_STATUSES;
module.exports.SETTLEMENT_STATUSES = SETTLEMENT_STATUSES;
module.exports.VERIFICATION_OUTCOMES = VERIFICATION_OUTCOMES;
