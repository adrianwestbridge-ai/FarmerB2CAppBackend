// Farmer wallet (refer & earn money).
//
// The balance lives on the Farmer document and is changed only here: with an atomic $inc
// (a debit also checks that enough is left, so two requests can never spend the same rupees)
// and always together with a WalletTransaction entry, so the ledger explains every rupee.

const Farmer = require('../models/Farmer');
const WalletTransaction = require('../models/WalletTransaction');
const { nextNumber } = require('../models/Counter');
const { AppError } = require('../utils/i18n');
const { actorRoleOf } = require('../utils/audit');
const { cleanText, toMoney } = require('../utils/validators');

const actorOf = (req) => ({
  byId: req && req.user ? String(req.user._id) : null,
  byRole: req && req.user ? actorRoleOf(req.user) : 'SYSTEM',
  byName: req && req.user ? (req.user.name || req.user.username || '') : 'System',
});

const parseWalletAmount = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new AppError(400, 'WALLET_AMOUNT_INVALID');
  return toMoney(n);
};

const record = async (req, farmer, { type, direction, amount, balanceAfter, ...info }) => {
  const entry = {
    txnNumber: await nextNumber('WAL'),
    farmerId: farmer._id,
    farmerName: farmer.name || farmer.username || '',
    farmerPhone: farmer.phoneNumber || '',
    type,
    direction,
    amount,
    balanceAfter: toMoney(balanceAfter),
    referralId: info.referralId || null,
    referredName: info.referredName || '',
    orderId: info.orderId || null,
    orderNumber: info.orderNumber || '',
    payoutMethod: info.payoutMethod || '',
    payoutReference: cleanText(info.payoutReference, 80),
    note: cleanText(info.note, 300),
    ...actorOf(req),
  };
  return WalletTransaction.create(entry);
};

/** Add money to a farmer's wallet. Returns the ledger entry. */
const credit = async (req, farmerId, amount, info) => {
  const value = toMoney(amount);
  if (!(value > 0)) throw new AppError(400, 'WALLET_AMOUNT_INVALID');
  const farmer = await Farmer.findOneAndUpdate({ _id: farmerId }, { $inc: { walletBalance: value } }, { new: true });
  if (!farmer) throw new AppError(404, 'USER_NOT_FOUND');
  try {
    return await record(req, farmer, { ...info, direction: 'CREDIT', amount: value, balanceAfter: farmer.walletBalance });
  } catch (err) {
    await Farmer.updateOne({ _id: farmerId }, { $inc: { walletBalance: -value } });
    throw err;
  }
};

/** Take money out of a farmer's wallet; fails without changing anything if the balance is too low. */
const debit = async (req, farmerId, amount, info) => {
  const value = toMoney(amount);
  if (!(value > 0)) throw new AppError(400, 'WALLET_AMOUNT_INVALID');
  const farmer = await Farmer.findOneAndUpdate(
    { _id: farmerId, walletBalance: { $gte: value } },
    { $inc: { walletBalance: -value } },
    { new: true },
  );
  if (!farmer) {
    const current = await Farmer.findById(farmerId).select('walletBalance');
    if (!current) throw new AppError(404, 'USER_NOT_FOUND');
    throw new AppError(400, 'WALLET_INSUFFICIENT', { balance: toMoney(current.walletBalance || 0) });
  }
  try {
    return await record(req, farmer, { ...info, direction: 'DEBIT', amount: value, balanceAfter: farmer.walletBalance });
  } catch (err) {
    await Farmer.updateOne({ _id: farmerId }, { $inc: { walletBalance: value } });
    throw err;
  }
};

/** How much of the wallet can go towards an order whose items cost `itemsTotal` (delivery is never paid from the wallet). */
const usableFor = (balance, itemsTotal) => toMoney(Math.max(0, Math.min(toMoney(balance || 0), toMoney(itemsTotal || 0))));

module.exports = { credit, debit, usableFor, parseWalletAmount };
