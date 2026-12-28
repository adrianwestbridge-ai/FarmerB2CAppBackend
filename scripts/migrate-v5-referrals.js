/*
 * One-time, idempotent migration for refer & earn + deal discount.
 *
 * - Gives every farmer who has none a referral code (the API also does this on their next
 *   login, so this only makes the codes visible to staff straight away).
 * - Sets walletBalance = 0 where missing, and creates the new indexes.
 * - Existing orders need nothing: a missing dealDiscount / walletUsed simply means 0.
 *
 *   node scripts/migrate-v5-referrals.js            # migrates the database in MONGODB_URI (db FarmerB2C)
 *   DRY_RUN=1 node scripts/migrate-v5-referrals.js  # report only, no writes
 *
 * Take a backup (mongodump) before running it against production.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const DRY = process.env.DRY_RUN === '1';

async function run() {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.DB_NAME || 'FarmerB2C' });
  const Farmer = require('../models/Farmer');
  const Referral = require('../models/Referral');
  const WalletTransaction = require('../models/WalletTransaction');
  const { ensureCode } = require('../services/referralService');

  const missing = await Farmer.find({ referralCode: { $exists: false }, status: { $ne: 'Deleted' } }).select('name username referralCode');
  const noWallet = await Farmer.countDocuments({ walletBalance: { $exists: false } });
  console.log(`${DRY ? '[dry run] ' : ''}farmers without a referral code: ${missing.length}, without a wallet balance: ${noWallet}`);
  if (!DRY) {
    await Promise.all([Farmer.syncIndexes(), Referral.syncIndexes(), WalletTransaction.syncIndexes()]);
    await Farmer.updateMany({ walletBalance: { $exists: false } }, { $set: { walletBalance: 0 } });
    for (const f of missing) {
      // eslint-disable-next-line no-await-in-loop
      await ensureCode(f);
    }
    console.log(`done: ${missing.length} codes created`);
  }
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
