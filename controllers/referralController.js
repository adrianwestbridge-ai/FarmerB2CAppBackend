const mongoose = require('mongoose');
const Farmer = require('../models/Farmer');
const Referral = require('../models/Referral');
const WalletTransaction = require('../models/WalletTransaction');
const { AppError } = require('../utils/i18n');
const { audit } = require('../utils/audit');
const { getSettings } = require('../utils/settings');
const { requireValidId, escapeRegex, parseDate, cleanText, toMoney } = require('../utils/validators');
const referrals = require('../services/referralService');
const wallet = require('../services/walletService');

const oid = (id) => new mongoose.Types.ObjectId(String(id));

// IST calendar day of a date, e.g. "2026-12-28".
const IST_DAY = { $dateToString: { format: '%Y-%m-%d', date: '$$d', timezone: 'Asia/Kolkata' } };
const istDay = (field) => ({ $let: { vars: { d: field }, in: IST_DAY } });

/** from / to (YYYY-MM-DD, IST) → Date range; default: the last 30 days. */
const rangeOf = (query) => {
  const to = parseDate(query.to, true) || new Date();
  const from = parseDate(query.from) || new Date(to.getTime() - 29 * 86400000);
  return { from, to };
};

const txnView = (x) => ({
  _id: x._id,
  txnNumber: x.txnNumber,
  farmerId: x.farmerId,
  farmerName: x.farmerName,
  farmerPhone: x.farmerPhone,
  type: x.type,
  direction: x.direction,
  amount: x.amount,
  balanceAfter: x.balanceAfter,
  referredName: x.referredName,
  orderId: x.orderId,
  orderNumber: x.orderNumber,
  payoutMethod: x.payoutMethod,
  payoutReference: x.payoutReference,
  note: x.note,
  byName: x.byName,
  byRole: x.byRole,
  createdAt: x.createdAt,
});

/** Money in / out per farmer from the wallet ledger. */
const walletTotals = async (match = {}) => {
  const rows = await WalletTransaction.aggregate([
    { $match: match },
    { $group: { _id: { farmerId: '$farmerId', type: '$type', direction: '$direction' }, amount: { $sum: '$amount' } } },
  ]);
  const map = new Map();
  rows.forEach((r) => {
    const key = String(r._id.farmerId);
    if (!map.has(key)) map.set(key, { earned: 0, redeemed: 0, returned: 0, paidOut: 0, adjusted: 0 });
    const t = map.get(key);
    if (r._id.type === 'REFERRAL_REWARD') t.earned += r.amount;
    else if (r._id.type === 'ORDER_REDEEM') t.redeemed += r.amount;
    else if (r._id.type === 'ORDER_REFUND') t.returned += r.amount;
    else if (r._id.type === 'PAYOUT') t.paidOut += r.amount;
    else if (r._id.type === 'ADJUSTMENT') t.adjusted += r._id.direction === 'CREDIT' ? r.amount : -r.amount;
  });
  map.forEach((t) => {
    // Wallet money actually spent on orders = used − given back (rejected / cancelled orders).
    t.redeemed = toMoney(Math.max(0, t.redeemed - t.returned));
    delete t.returned;
    Object.keys(t).forEach((k) => { t[k] = toMoney(t[k]); });
  });
  return map;
};

// ─── Farmer ──────────────────────────────────────────────────────────────────

// @route GET /api/referrals/me — my code, wallet, friends I invited and my wallet history
exports.getMine = async (req, res) => {
  const me = req.user;
  await referrals.ensureCode(me);
  const [settings, invited, joinedVia, txns, totals] = await Promise.all([
    getSettings(),
    Referral.find({ referrerId: me._id }).sort({ createdAt: -1 }).limit(200).lean(),
    Referral.findOne({ referredId: me._id }).lean(),
    WalletTransaction.find({ farmerId: me._id }).sort({ createdAt: -1 }).limit(100).lean(),
    walletTotals({ farmerId: me._id }),
  ]);
  const t = totals.get(String(me._id)) || { earned: 0, redeemed: 0, paidOut: 0, adjusted: 0 };
  const fresh = await Farmer.findById(me._id).select('walletBalance');
  res.status(200).json({
    success: true,
    data: {
      code: me.referralCode,
      enabled: settings.referralEnabled !== false,
      rewardAmount: toMoney(settings.referralReward === undefined ? 50 : settings.referralReward),
      walletRedeemEnabled: settings.walletRedeemEnabled !== false,
      walletBalance: toMoney(fresh ? fresh.walletBalance : 0),
      stats: {
        invited: invited.length,
        pending: invited.filter((r) => r.status === 'PENDING').length,
        earned: invited.filter((r) => r.status === 'EARNED').length,
        pendingAmount: toMoney(invited.filter((r) => r.status === 'PENDING').reduce((s, r) => s + r.rewardAmount, 0)),
        totalEarned: t.earned,
        redeemed: t.redeemed,
        paidOut: t.paidOut,
      },
      // Only first names / status for friends: their phone numbers are not shown to other farmers.
      referrals: invited.map((r) => ({ _id: r._id, name: r.referredName, status: r.status, rewardAmount: r.rewardAmount, createdAt: r.createdAt, earnedAt: r.earnedAt })),
      referredBy: joinedVia ? { name: joinedVia.referrerName, code: joinedVia.code, status: joinedVia.status } : null,
      transactions: txns.map((x) => ({
        _id: x._id, type: x.type, direction: x.direction, amount: x.amount, balanceAfter: x.balanceAfter,
        referredName: x.referredName, orderNumber: x.orderNumber, payoutMethod: x.payoutMethod, createdAt: x.createdAt,
      })),
    },
  });
};

// ─── Admin ───────────────────────────────────────────────────────────────────

// @route GET /api/referrals/summary?from&to — dashboard: totals, daily graph, top referrers
exports.summary = async (req, res) => {
  const { from, to } = rangeOf(req.query);
  const [byStatus, inRange, daily, top, balances, ledger] = await Promise.all([
    Referral.aggregate([{ $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$rewardAmount' } } }]),
    Referral.aggregate([
      { $facet: {
        joined: [{ $match: { createdAt: { $gte: from, $lte: to } } }, { $count: 'n' }],
        earned: [{ $match: { status: 'EARNED', earnedAt: { $gte: from, $lte: to } } }, { $group: { _id: null, n: { $sum: 1 }, amount: { $sum: '$rewardAmount' } } }],
      } },
    ]),
    Referral.aggregate([
      { $match: { $or: [{ createdAt: { $gte: from, $lte: to } }, { earnedAt: { $gte: from, $lte: to } }] } },
      { $project: {
        joinedDay: { $cond: [{ $and: [{ $gte: ['$createdAt', from] }, { $lte: ['$createdAt', to] }] }, istDay('$createdAt'), null] },
        earnedDay: { $cond: [{ $and: [{ $eq: ['$status', 'EARNED'] }, { $gte: ['$earnedAt', from] }, { $lte: ['$earnedAt', to] }] }, istDay('$earnedAt'), null] },
        rewardAmount: 1,
      } },
      { $facet: {
        joined: [{ $match: { joinedDay: { $ne: null } } }, { $group: { _id: '$joinedDay', n: { $sum: 1 } } }],
        earned: [{ $match: { earnedDay: { $ne: null } } }, { $group: { _id: '$earnedDay', n: { $sum: 1 }, amount: { $sum: '$rewardAmount' } } }],
      } },
    ]),
    Referral.aggregate([
      { $group: {
        _id: '$referrerId',
        name: { $last: '$referrerName' },
        phone: { $last: '$referrerPhone' },
        code: { $last: '$code' },
        joined: { $sum: 1 },
        earned: { $sum: { $cond: [{ $eq: ['$status', 'EARNED'] }, 1, 0] } },
        pending: { $sum: { $cond: [{ $eq: ['$status', 'PENDING'] }, 1, 0] } },
        amountEarned: { $sum: { $cond: [{ $eq: ['$status', 'EARNED'] }, '$rewardAmount', 0] } },
      } },
      { $sort: { earned: -1, joined: -1 } },
      { $limit: 10 },
    ]),
    Farmer.aggregate([{ $match: { walletBalance: { $gt: 0 } } }, { $group: { _id: null, total: { $sum: '$walletBalance' }, farmers: { $sum: 1 } } }]),
    WalletTransaction.aggregate([{ $group: { _id: '$type', amount: { $sum: '$amount' } } }]),
  ]);

  const status = (s) => byStatus.find((x) => x._id === s) || { count: 0, amount: 0 };
  const led = (type) => toMoney((ledger.find((x) => x._id === type) || { amount: 0 }).amount);
  const topBalances = await Farmer.find({ _id: { $in: top.map((x) => x._id) } }).select('walletBalance').lean();
  const balanceOf = new Map(topBalances.map((f) => [String(f._id), toMoney(f.walletBalance)]));

  // One point per IST day in the range, so the graph has no gaps.
  const joinedBy = new Map(daily[0].joined.map((d) => [d._id, d.n]));
  const earnedBy = new Map(daily[0].earned.map((d) => [d._id, d]));
  const days = [];
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
  for (let t = from.getTime(); t <= to.getTime() + 1; t += 86400000) {
    const day = fmt.format(new Date(t));
    if (days.length && days[days.length - 1].date === day) continue;
    const e = earnedBy.get(day);
    days.push({ date: day, joined: joinedBy.get(day) || 0, earned: e ? e.n : 0, amount: e ? toMoney(e.amount) : 0 });
    if (days.length > 370) break;
  }

  const r = inRange[0];
  res.status(200).json({
    success: true,
    data: {
      from, to,
      totals: {
        referrals: byStatus.reduce((s, x) => s + x.count, 0),
        pending: status('PENDING').count,
        earned: status('EARNED').count,
        cancelled: status('CANCELLED').count,
        rewardsEarned: toMoney(status('EARNED').amount),
        rewardsPending: toMoney(status('PENDING').amount),
        walletOutstanding: toMoney(balances[0] ? balances[0].total : 0),
        farmersWithBalance: balances[0] ? balances[0].farmers : 0,
        redeemed: toMoney(Math.max(0, led('ORDER_REDEEM') - led('ORDER_REFUND'))),
        paidOut: led('PAYOUT'),
      },
      range: {
        joined: r.joined[0] ? r.joined[0].n : 0,
        earned: r.earned[0] ? r.earned[0].n : 0,
        amount: toMoney(r.earned[0] ? r.earned[0].amount : 0),
      },
      daily: days,
      topReferrers: top.map((x) => ({
        farmerId: x._id, name: x.name, phone: x.phone, code: x.code, joined: x.joined, earned: x.earned,
        pending: x.pending, amountEarned: toMoney(x.amountEarned), walletBalance: balanceOf.get(String(x._id)) || 0,
      })),
    },
  });
};

// @route GET /api/referrals?status&q&from&to&page&limit — who referred whom
exports.list = async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const page = Math.max(1, Number(req.query.page) || 1);
  const filter = {};
  if (['PENDING', 'EARNED', 'CANCELLED'].includes(req.query.status)) filter.status = req.query.status;
  if (req.query.referrerId) { requireValidId(req.query.referrerId); filter.referrerId = req.query.referrerId; }
  const from = parseDate(req.query.from);
  const to = parseDate(req.query.to, true);
  if (from || to) filter.createdAt = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  const q = cleanText(req.query.q, 60);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ referrerName: rx }, { referrerPhone: rx }, { code: rx }, { referredName: rx }, { referredPhone: rx }, { qualifyingOrderNumber: rx }];
  }
  const [data, total] = await Promise.all([
    Referral.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Referral.countDocuments(filter),
  ]);
  res.status(200).json({ success: true, data, total, page, pages: Math.ceil(total / limit) });
};

// @route GET /api/referrals/wallets?q&withBalance — every farmer with a code in use or wallet money
exports.wallets = async (req, res) => {
  const [referrerRows, totals] = await Promise.all([
    Referral.aggregate([{ $group: {
      _id: '$referrerId',
      invited: { $sum: 1 },
      earnedCount: { $sum: { $cond: [{ $eq: ['$status', 'EARNED'] }, 1, 0] } },
      pending: { $sum: { $cond: [{ $eq: ['$status', 'PENDING'] }, 1, 0] } },
    } }]),
    walletTotals(),
  ]);
  const ids = new Set([...referrerRows.map((r) => String(r._id)), ...totals.keys()]);
  const filter = { $or: [{ _id: { $in: [...ids].map(oid) } }, { walletBalance: { $gt: 0 } }] };
  const q = cleanText(req.query.q, 60);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$and = [{ $or: [{ name: rx }, { phoneNumber: rx }, { username: rx }, { referralCode: rx }] }];
  }
  if (req.query.withBalance === 'true') filter.walletBalance = { $gt: 0 };
  const farmers = await Farmer.find(filter).select('name username phoneNumber referralCode walletBalance status').sort({ walletBalance: -1, name: 1 }).limit(500).lean();
  const byReferrer = new Map(referrerRows.map((r) => [String(r._id), r]));
  const data = farmers.map((f) => {
    const r = byReferrer.get(String(f._id)) || { invited: 0, earnedCount: 0, pending: 0 };
    const t = totals.get(String(f._id)) || { earned: 0, redeemed: 0, paidOut: 0, adjusted: 0 };
    return {
      farmerId: f._id, name: f.name || f.username, phone: f.phoneNumber, code: f.referralCode || '', status: f.status,
      walletBalance: toMoney(f.walletBalance), invited: r.invited, earnedCount: r.earnedCount, pending: r.pending,
      totalEarned: t.earned, redeemed: t.redeemed, paidOut: t.paidOut, adjusted: t.adjusted,
    };
  });
  res.status(200).json({ success: true, data });
};

// @route GET /api/referrals/farmers/:id — one farmer: code, wallet, friends invited, ledger
exports.farmerDetail = async (req, res) => {
  requireValidId(req.params.id);
  const farmer = await Farmer.findById(req.params.id);
  if (!farmer) throw new AppError(404, 'USER_NOT_FOUND');
  if (farmer.status !== 'Deleted') await referrals.ensureCode(farmer);
  const [invited, joinedVia, txns, totals] = await Promise.all([
    Referral.find({ referrerId: farmer._id }).sort({ createdAt: -1 }).lean(),
    Referral.findOne({ referredId: farmer._id }).lean(),
    WalletTransaction.find({ farmerId: farmer._id }).sort({ createdAt: -1 }).limit(300).lean(),
    walletTotals({ farmerId: farmer._id }),
  ]);
  res.status(200).json({
    success: true,
    data: {
      farmer: { _id: farmer._id, name: farmer.name || farmer.username, phone: farmer.phoneNumber, code: farmer.referralCode || '', status: farmer.status, walletBalance: toMoney(farmer.walletBalance) },
      totals: totals.get(String(farmer._id)) || { earned: 0, redeemed: 0, paidOut: 0, adjusted: 0 },
      referrals: invited,
      referredBy: joinedVia,
      transactions: txns.map(txnView),
    },
  });
};

// @route GET /api/referrals/transactions?type&farmerId&from&to&limit — wallet ledger for the Accounts team
exports.transactions = async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const filter = {};
  if (WalletTransaction.WALLET_TYPES.includes(req.query.type)) filter.type = req.query.type;
  if (req.query.farmerId) { requireValidId(req.query.farmerId); filter.farmerId = req.query.farmerId; }
  const from = parseDate(req.query.from);
  const to = parseDate(req.query.to, true);
  if (from || to) filter.createdAt = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  const q = cleanText(req.query.q, 60);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ farmerName: rx }, { farmerPhone: rx }, { orderNumber: rx }, { txnNumber: rx }, { payoutReference: rx }];
  }
  const [data, total] = await Promise.all([
    WalletTransaction.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
    WalletTransaction.countDocuments(filter),
  ]);
  res.status(200).json({ success: true, data: data.map(txnView), total });
};

// @route POST /api/referrals/payout  { farmerId, amount, method, reference, note }  (PAYMENTS_VERIFY)
// The Accounts team paid wallet money to the farmer in cash / UPI.
exports.payout = async (req, res) => {
  const body = req.body || {};
  requireValidId(body.farmerId);
  const amount = wallet.parseWalletAmount(body.amount);
  const method = String(body.method || '').toUpperCase();
  if (!WalletTransaction.PAYOUT_METHODS.includes(method)) throw new AppError(400, 'PAYOUT_METHOD_INVALID');
  const reference = cleanText(body.reference, 80);
  if (method !== 'CASH' && !reference) throw new AppError(400, 'PAYOUT_REFERENCE_REQUIRED');
  const txn = await wallet.debit(req, body.farmerId, amount, { type: 'PAYOUT', payoutMethod: method, payoutReference: reference, note: cleanText(body.note, 300) || `Paid by ${method}` });
  await audit(req, { action: 'WALLET_PAYOUT', entityType: 'WALLET', entityId: txn._id, entityRef: txn.txnNumber, reason: txn.note, metadata: { farmerId: String(body.farmerId), amount, method, reference, balanceAfter: txn.balanceAfter } });
  res.status(201).json({ success: true, data: txnView(txn) });
};

// @route POST /api/referrals/adjust  { farmerId, amount, direction: CREDIT | DEBIT, reason }  (Super Admin)
exports.adjust = async (req, res) => {
  const body = req.body || {};
  requireValidId(body.farmerId);
  const amount = wallet.parseWalletAmount(body.amount);
  const direction = String(body.direction || '').toUpperCase();
  if (!['CREDIT', 'DEBIT'].includes(direction)) throw new AppError(400, 'VALIDATION_FAILED');
  const reason = cleanText(body.reason, 300);
  if (reason.length < 3) throw new AppError(400, 'ORDER_REASON_REQUIRED');
  const fn = direction === 'CREDIT' ? wallet.credit : wallet.debit;
  const txn = await fn(req, body.farmerId, amount, { type: 'ADJUSTMENT', note: reason });
  await audit(req, { action: 'WALLET_ADJUSTED', entityType: 'WALLET', entityId: txn._id, entityRef: txn.txnNumber, reason, metadata: { farmerId: String(body.farmerId), amount, direction, balanceAfter: txn.balanceAfter } });
  res.status(201).json({ success: true, data: txnView(txn) });
};

// @route PATCH /api/referrals/:id/cancel  { reason }  (Super Admin) — e.g. a fake account
exports.cancel = async (req, res) => {
  requireValidId(req.params.id);
  const reason = cleanText((req.body || {}).reason, 300);
  if (reason.length < 3) throw new AppError(400, 'ORDER_REASON_REQUIRED');
  const ref = await Referral.findOneAndUpdate(
    { _id: req.params.id, status: 'PENDING' },
    { $set: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason } },
    { new: true },
  );
  if (!ref) throw new AppError(409, 'REFERRAL_NOT_PENDING');
  await audit(req, { action: 'REFERRAL_CANCELLED', entityType: 'REFERRAL', entityId: ref._id, entityRef: ref.code, fromStatus: 'PENDING', toStatus: 'CANCELLED', reason });
  res.status(200).json({ success: true, data: ref });
};
