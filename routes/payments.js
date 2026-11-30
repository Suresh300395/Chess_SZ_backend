const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const paymentController = require('../controllers/paymentController');
const { verifyToken, requireAdmin } = require('../Modules/authMiddleware');

const paymentLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many payment requests. Please try again in a minute.' }
});

router.post('/create-order', paymentLimiter, paymentController.createOrder);
router.post('/verify', paymentLimiter, paymentController.verifyPayment);
router.get('/all', verifyToken, requireAdmin, paymentController.getAllPayments);
router.post('/sync', verifyToken, requireAdmin, paymentController.syncPendingPayments);

module.exports = router;
