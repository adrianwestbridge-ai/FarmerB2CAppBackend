const express = require('express');
const c = require('../controllers/referralController');
const { protect, farmerOnly, adminOnly, superAdminOnly, requirePermission } = require('../middleware/authMiddleware');
const { PERMISSIONS: P } = require('../utils/permissions');

const router = express.Router();

router.use(protect);

// Farmer: my code, wallet and the friends I invited
router.get('/me', farmerOnly, c.getMine);

// Super Admin, Admin and Accounts team: everything about referrals and wallets
router.get('/summary', adminOnly, c.summary);
router.get('/wallets', adminOnly, c.wallets);
router.get('/transactions', adminOnly, c.transactions);
router.get('/farmers/:id', adminOnly, c.farmerDetail);
router.get('/', adminOnly, c.list);

// Paying wallet money out is a money action: the Accounts team / anyone who verifies payments.
router.post('/payout', requirePermission(P.PAYMENTS_VERIFY), c.payout);
// Corrections and cancelling a (fake) referral: Super Admin only.
router.post('/adjust', superAdminOnly, c.adjust);
router.patch('/:id/cancel', superAdminOnly, c.cancel);

module.exports = router;
