const mongoose = require('mongoose');

// Single business-configuration document (key = 'global'), editable by the Super Admin.
const settingSchema = new mongoose.Schema({
  key: { type: String, default: 'global', unique: true },

  // Login: which identifier users may log in with.
  loginMethod: { type: String, enum: ['USERNAME_OR_MOBILE', 'USERNAME', 'MOBILE'], default: 'USERNAME_OR_MOBILE' },

  // Delivery charges (₹). freeDeliveryAbove = 0 disables the free-delivery threshold.
  deliveryFee: { type: Number, default: 50, min: 0 },
  freeDeliveryAbove: { type: Number, default: 0, min: 0 },

  // Payment modes.
  codEnabled: { type: Boolean, default: true },
  onlineEnabled: { type: Boolean, default: true },
  upiId: { type: String, default: '' },
  upiPayeeName: { type: String, default: '' },
  paymentInstructions: { type: String, default: '' },
  paymentInstructionsHi: { type: String, default: '' },
  // Payment QR uploaded by the Super Admin; farmers scan it to pay online (compressed data URI or URL).
  upiQrImage: { type: String, default: '' },
  // Customer helpline shown in the side menu and under the payment QR.
  helplineNumber: { type: String, default: '8223938620' },

  // Delivery partner earnings (kept separate from customer cash collections). 0 = not used.
  partnerEarningPerDelivery: { type: Number, default: 0, min: 0 },

  // Refer & earn: reward (₹) credited to the referrer's wallet when the referred farmer's first order is delivered.
  referralEnabled: { type: Boolean, default: true },
  referralReward: { type: Number, default: 50, min: 0 },
  // Farmers may spend their wallet balance as a discount at checkout.
  walletRedeemEnabled: { type: Boolean, default: true },

  updatedBy: { type: String, default: null },
}, {
  timestamps: true,
});

module.exports = mongoose.model('Setting', settingSchema);
