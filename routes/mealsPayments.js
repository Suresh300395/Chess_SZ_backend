const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const mealsPaymentController = require('../controllers/mealsPaymentController');
const { verifyToken, requireAdmin } = require('../Modules/authMiddleware');

const mealsPaymentLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many meals payment requests. Please try again in a minute.' }
});

router.use(verifyToken, requireAdmin);

router.get('/status', mealsPaymentController.getPaidStatusByMobile);
router.get('/list', mealsPaymentController.getMealsPaymentsList);
router.get('/report', mealsPaymentController.getMealsReport);
router.post('/create-order', mealsPaymentLimiter, mealsPaymentController.createMealsPaymentOrder);
router.post('/verify', mealsPaymentLimiter, mealsPaymentController.verifyMealsPayment);
router.post('/sync', mealsPaymentLimiter, mealsPaymentController.syncPendingMealsPayments);
router.post('/:id/mark-printed', mealsPaymentController.markCouponsPrinted);

module.exports = router;
