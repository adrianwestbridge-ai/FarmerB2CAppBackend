// Refer & earn.
//
// Every farmer has a short share code. A new farmer enters it at sign-up (or an admin enters it
// when creating the account) → a PENDING referral. When that farmer's FIRST order is delivered,
// the referral becomes EARNED and the reward is credited to the referrer's wallet. The reward
// is fixed when the referral is created, so changing the setting never changes a promise made.
// There is no OTP in the app, so nothing is paid for a sign-up alone.

const crypto = require('crypto');
const Farmer = require('../models/Farmer');
const Referral = require('../models/Referral');
const Order = require('../models/Order');
const { AppError } = require('../utils/i18n');
const { audit, actorRoleOf } = require('../utils/audit');
const { getSettings } = require('../utils/settings');
const { toMoney } = require('../utils/validators');
const wallet = require('./walletService');

// No 0/O, 1/I/L, so codes read out on the phone are never confused.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_RE = /^[A-Z0-9]{4,12}$/;

const normalizeCode = (value) => String(value || '').replace(/[\s-]+/g, '').toUpperCase().slice(0, 20);

const randomPart = (n) => {
  const bytes = crypto.randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
};

// e.g. "RAMESH PATEL" → "RAM7K4Q". Letters from the name make it easy to remember.
const makeCode = (name) => {
  const letters = String(name || '').toUpperCase().replace(/[^A-Z]/g, '').replace(/[OIL]/g, '').slice(0, 3);
  return `${letters.padEnd(3, randomPart(3)).slice(0, 3)}${randomPart(4)}`;
};

const uniqueCode = async (name) => {
  for (let i = 0; i < 8; i += 1) {
    const code = makeCode(name);
    // eslint-disable-next-line no-await-in-loop
    if (!(await Farmer.exists({ referralCode: code }))) return code;
  }
  return `${randomPart(4)}${randomPart(4)}`;
};

/** Give a farmer a referral code if they do not have one yet (older accounts). Returns the code. */
const ensureCode = async (farmer) => {
  if (!farmer || farmer.referralCode) return farmer && farmer.referralCode;
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const code = await uniqueCode(farmer.name || farmer.username);
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await Farmer.updateOne({ _id: farmer._id, referralCode: { $exists: false } }, { $set: { referralCode: code } });
      if (res.modifiedCount === 1) { farmer.referralCode = code; return code; }
      // Someone else gave it a code at the same moment: use that one.
      // eslint-disable-next-line no-await-in-loop
      const fresh = await Farmer.findById(farmer._id).select('referralCode');
      if (fresh && fresh.referralCode) { farmer.referralCode = fresh.referralCode; return fresh.referralCode; }
    } catch (err) {
      if (!(err && err.code === 11000)) throw err; // code taken in a race: try another one
    }
  }
  return farmer.referralCode;
};

/**
 * Check a code typed at sign-up before the account is created. Empty → null (no referral).
 * Throws REFERRAL_CODE_INVALID for an unknown code or an inactive referrer.
 */
const findReferrer = async (rawCode) => {
  const code = normalizeCode(rawCode);
  if (!code) return null;
  const settings = await getSettings();
  if (settings.referralEnabled === false) throw new AppError(400, 'REFERRAL_DISABLED');
  if (!CODE_RE.test(code)) throw new AppError(400, 'REFERRAL_CODE_INVALID');
  const referrer = await Farmer.findOne({ referralCode: code });
  if (!referrer || referrer.status !== 'Active') throw new AppError(400, 'REFERRAL_CODE_INVALID');
  return { referrer, code, rewardAmount: toMoney(settings.referralReward === undefined ? 50 : settings.referralReward) };
};

/** Record that `farmer` signed up with `found` (from findReferrer). Never blocks the sign-up. */
const recordReferral = async (req, farmer, found) => {
  if (!found) return null;
  const { referrer, code, rewardAmount } = found;
  if (String(referrer._id) === String(farmer._id)) return null;
  try {
    const referral = await Referral.create({
      referrerId: referrer._id,
      referrerName: referrer.name || referrer.username || '',
      referrerPhone: referrer.phoneNumber || '',
      code,
      referredId: farmer._id,
      referredName: farmer.name || farmer.username || '',
      referredPhone: farmer.phoneNumber || '',
      status: 'PENDING',
      rewardAmount,
      createdById: req && req.user ? String(req.user._id) : String(farmer._id),
      createdByRole: req && req.user ? actorRoleOf(req.user) : 'FARMER',
    });
    await Farmer.updateOne({ _id: farmer._id }, { $set: { referredBy: referrer._id, referredByCode: code } });
    farmer.referredBy = referrer._id;
    farmer.referredByCode = code;
    await audit(req, {
      actor: req && req.user ? req.user : farmer,
      actorRole: req && req.user ? undefined : 'FARMER',
      action: 'REFERRAL_JOINED',
      entityType: 'REFERRAL',
      entityId: referral._id,
      entityRef: code,
      toStatus: 'PENDING',
      metadata: { referrerId: String(referrer._id), referredId: String(farmer._id), rewardAmount },
    });
    return referral;
  } catch (err) {
    if (err && err.code === 11000) return null; // already referred
    throw err;
  }
};

/**
 * Called after an order is saved as DELIVERED. If it is the farmer's first delivered order and
 * they joined with a referral code, pay the referrer. Idempotent and never throws (a failure here
 * must not undo a delivery); problems are logged.
 */
const onOrderDelivered = async (req, order) => {
  try {
    const pending = await Referral.findOne({ referredId: order.farmerId, status: 'PENDING' });
    if (!pending) return null;
    const delivered = await Order.countDocuments({ farmerId: order.farmerId, status: 'DELIVERED' });
    if (delivered < 1) return null;

    const referrer = await Farmer.findById(pending.referrerId);
    if (!referrer || referrer.status === 'Deleted') {
      await Referral.updateOne({ _id: pending._id, status: 'PENDING' }, { $set: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'Referrer account deleted' } });
      return null;
    }

    // Claim the referral first, so two deliveries at the same moment can never pay twice.
    const claimed = await Referral.findOneAndUpdate(
      { _id: pending._id, status: 'PENDING' },
      { $set: { status: 'EARNED', earnedAt: new Date(), qualifyingOrderId: order._id, qualifyingOrderNumber: order.orderNumber } },
      { new: true },
    );
    if (!claimed) return null;

    if (claimed.rewardAmount > 0) {
      let txn;
      try {
        txn = await wallet.credit(req, referrer._id, claimed.rewardAmount, {
          type: 'REFERRAL_REWARD',
          referralId: claimed._id,
          referredName: claimed.referredName,
          orderId: order._id,
          orderNumber: order.orderNumber,
          note: `Referral reward: ${claimed.referredName} (${order.orderNumber})`,
        });
      } catch (err) {
        // Put it back to PENDING so the next delivery (or a retry) can pay it.
        await Referral.updateOne({ _id: claimed._id }, { $set: { status: 'PENDING', earnedAt: null, qualifyingOrderId: null, qualifyingOrderNumber: '' } });
        throw err;
      }
      claimed.walletTransactionId = txn._id;
      await claimed.save();
    }
    await audit(req, {
      action: 'REFERRAL_EARNED',
      entityType: 'REFERRAL',
      entityId: claimed._id,
      entityRef: claimed.code,
      fromStatus: 'PENDING',
      toStatus: 'EARNED',
      metadata: { referrerId: String(referrer._id), referredId: String(order.farmerId), orderNumber: order.orderNumber, amount: claimed.rewardAmount },
    });
    return claimed;
  } catch (err) {
    console.error('[referral] reward failed for order', order && order.orderNumber, err.message);
    return null;
  }
};

/** A referred account was deleted before its first delivery: it can no longer earn. */
const cancelForDeletedFarmer = async (farmerId) => {
  await Referral.updateMany(
    { referredId: farmerId, status: 'PENDING' },
    { $set: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'Referred account deleted' } },
  );
};

/**
 * A farmer deleted their account: their code stops working, a referral still waiting for them
 * can never pay, and their name / number are removed from referral and wallet records
 * (the amounts stay, so the books still add up).
 */
const forgetFarmer = async (farmerId) => {
  const WalletTransaction = require('../models/WalletTransaction');
  await cancelForDeletedFarmer(farmerId);
  await Farmer.updateOne({ _id: farmerId }, { $unset: { referralCode: 1 } });
  await Referral.updateMany({ referredId: farmerId }, { $set: { referredName: 'Deleted farmer', referredPhone: '' } });
  await Referral.updateMany({ referrerId: farmerId }, { $set: { referrerName: 'Deleted farmer', referrerPhone: '' } });
  await WalletTransaction.updateMany({ farmerId }, { $set: { farmerName: 'Deleted farmer', farmerPhone: '' } });
};

module.exports = { normalizeCode, ensureCode, findReferrer, recordReferral, onOrderDelivered, cancelForDeletedFarmer, forgetFarmer, CODE_RE };
