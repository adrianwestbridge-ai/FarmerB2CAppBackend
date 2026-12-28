const mongoose = require('mongoose');

// Ledger of every change to a farmer's wallet. The balance on the Farmer document is only ever
// changed together with one of these entries (see services/walletService.js).
//   REFERRAL_REWARD  + reward for a referred farmer's first delivered order
//   ORDER_REDEEM     − wallet money used as a discount on an order
//   ORDER_REFUND     + money returned because that order was rejected / cancelled / re-priced
//   PAYOUT           − paid to the farmer in cash / UPI by the Accounts team
//   ADJUSTMENT       ± correction by the Super Admin (with a reason)
const WALLET_TYPES = ['REFERRAL_REWARD', 'ORDER_REDEEM', 'ORDER_REFUND', 'PAYOUT', 'ADJUSTMENT'];
const PAYOUT_METHODS = ['CASH', 'UPI', 'BANK'];

const walletTransactionSchema = new mongoose.Schema({
  txnNumber: { type: String, required: true, unique: true },
  farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer', required: true, index: true },
  farmerName: { type: String, default: '' },
  farmerPhone: { type: String, default: '' },

  type: { type: String, enum: WALLET_TYPES, required: true, index: true },
  direction: { type: String, enum: ['CREDIT', 'DEBIT'], required: true },
  amount: { type: Number, required: true, min: 0 },
  balanceAfter: { type: Number, required: true },

  referralId: { type: mongoose.Schema.Types.ObjectId, ref: 'Referral', default: null },
  referredName: { type: String, default: '' },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null, index: true },
  orderNumber: { type: String, default: '' },

  payoutMethod: { type: String, enum: [...PAYOUT_METHODS, ''], default: '' },
  payoutReference: { type: String, default: '' },
  note: { type: String, default: '' },

  byId: { type: String, default: null },
  byRole: { type: String, default: '' },
  byName: { type: String, default: '' },
}, { timestamps: true });

walletTransactionSchema.index({ createdAt: -1 });
walletTransactionSchema.index({ farmerId: 1, createdAt: -1 });

module.exports = mongoose.model('WalletTransaction', walletTransactionSchema);
module.exports.WALLET_TYPES = WALLET_TYPES;
module.exports.PAYOUT_METHODS = PAYOUT_METHODS;
