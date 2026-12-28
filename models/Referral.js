const mongoose = require('mongoose');

// One row per farmer who signed up with someone's referral code.
//   PENDING   signed up; waiting for their first order to be delivered
//   EARNED    first order delivered; the reward was credited to the referrer's wallet
//   CANCELLED will never pay (referrer deleted, referred account deleted, or cancelled by the Super Admin)
const REFERRAL_STATUSES = ['PENDING', 'EARNED', 'CANCELLED'];

const referralSchema = new mongoose.Schema({
  referrerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer', required: true, index: true },
  referrerName: { type: String, default: '' },
  referrerPhone: { type: String, default: '' },
  code: { type: String, required: true, index: true },

  // A farmer can be referred only once.
  referredId: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer', required: true, unique: true },
  referredName: { type: String, default: '' },
  referredPhone: { type: String, default: '' },

  status: { type: String, enum: REFERRAL_STATUSES, default: 'PENDING', index: true },
  // Reward promised when the referred farmer signed up (the setting can change later).
  rewardAmount: { type: Number, required: true, min: 0 },

  qualifyingOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
  qualifyingOrderNumber: { type: String, default: '' },
  earnedAt: { type: Date, default: null, index: true },
  walletTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction', default: null },

  cancelledAt: { type: Date, default: null },
  cancelReason: { type: String, default: '' },
  // Who added the referral: the farmer at sign-up, or an admin creating the account.
  createdById: { type: String, default: null },
  createdByRole: { type: String, default: '' },
}, { timestamps: true });

referralSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Referral', referralSchema);
module.exports.REFERRAL_STATUSES = REFERRAL_STATUSES;
