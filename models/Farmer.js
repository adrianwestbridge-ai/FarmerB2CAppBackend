const mongoose = require('mongoose');
const accountSecurity = require('./plugins/accountSecurity');

const farmerSchema = new mongoose.Schema({
  owner_id: { type: String, required: true, index: true },
  phoneNumber: { type: String, required: true, unique: true, index: true, trim: true },
  username: { type: String, unique: true, sparse: true, index: true, trim: true, lowercase: true },
  name: { type: String, default: '', trim: true },
  language: { type: String, default: 'English' }, // spoken language, informational
  cropType: { type: String, default: '' },
  landSizeAcres: { type: Number, default: 0 },
  addressLine: { type: String, default: '' },
  village: { type: String, default: '' },
  district: { type: String, default: '' },
  state: { type: String, default: '' },
  pincode: { type: String, default: '' },
  profileUrl: { type: String, default: '' },
  coverImageUrl: { type: String, default: '' },
  status: { type: String, default: 'Active', enum: ['Active', 'Suspended', 'Pending', 'Deleted'] },
  deletedAt: { type: Date, default: null },
  createdBy: { type: String, default: null },

  // Refer & earn. Every farmer gets a share code; a new farmer may enter someone's code at sign-up.
  // The ₹ reward lands in the wallet once the new farmer's first order is delivered.
  referralCode: { type: String, unique: true, sparse: true, trim: true, uppercase: true },
  referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer', default: null, index: true },
  referredByCode: { type: String, default: '' },
  // Wallet balance (₹). Changed only through services/walletService (atomic, with a ledger entry).
  walletBalance: { type: Number, default: 0, min: 0 },
}, {
  timestamps: true,
});

farmerSchema.plugin(accountSecurity);

module.exports = mongoose.model('Farmer', farmerSchema);
