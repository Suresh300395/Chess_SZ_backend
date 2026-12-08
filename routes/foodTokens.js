const express = require('express');
const router = express.Router();
const foodTokenController = require('../controllers/foodTokenController');
const { verifyToken, requireAdmin } = require('../Modules/authMiddleware');

// In-memory lightweight rate limiter for high-frequency sensitive endpoints
const createRateLimiter = (windowMs = 60000, maxRequests = 120) => {
    const hits = new Map();
    return (req, res, next) => {
        const key = req.user?.id || req.ip || 'global';
        const now = Date.now();
        const record = hits.get(key) || { count: 0, resetTime: now + windowMs };

        if (now > record.resetTime) {
            record.count = 1;
            record.resetTime = now + windowMs;
        } else {
            record.count += 1;
        }

        hits.set(key, record);

        if (record.count > maxRequests) {
            return res.status(429).json({
                message: 'Too many requests. Please slow down and try again in a moment.'
            });
        }
        next();
    };
};

const issueLimiter = createRateLimiter(60000, 100);

// All food token routes require authentication and admin/superadmin role
router.use(verifyToken, requireAdmin);

// 1. Search people eligible for tokens (Players, Coaches, Managers)
router.get('/people', foodTokenController.getPeople);

// 2. Issue a token for one person
router.post('/issue', issueLimiter, foodTokenController.issueToken);

// 3. Issue tokens in bulk for a whole team/university
router.post('/issue-bulk', issueLimiter, foodTokenController.issueBulk);

// 3b. Issue all tokens for one person for a specific day
router.post('/issue-day', issueLimiter, foodTokenController.issueDayTokens);

// 3c. Confirm meal payment for a player (Offline or Online)
router.post('/confirm-payment', foodTokenController.confirmPayment);
router.post('/confirm-offline-payment', foodTokenController.confirmOfflinePayment);

// 3d. Generate & print all opted meal tokens for a player (and optionally mark offline payment paid)
router.post('/generate-player-tokens', issueLimiter, foodTokenController.generatePlayerOptedTokens);

// 4. Verify a token by code
router.post('/verify', foodTokenController.verifyToken);
router.get('/verify/:code', foodTokenController.verifyToken);

// 5. Redeem a token (mark as redeemed / food served)
router.post('/redeem', foodTokenController.redeemToken);

// 6. Reprint an existing token (ISSUED only)
router.post('/:id/reprint', foodTokenController.reprintToken);

// 7. Cancel a token with a mandatory reason
router.post('/:id/cancel', foodTokenController.cancelToken);

// 7. Get token list with filters and pagination
router.get('/', foodTokenController.getTokens);

// 8. Aggregated statistics by meal type and status for a date
router.get('/stats', foodTokenController.getStats);

// 9. Get registered players missing departure details
router.get('/missing-departure', foodTokenController.getMissingDeparturePlayers);

// 10. Update departure date and time for a player
router.put('/update-departure', foodTokenController.updatePlayerDeparture);

// 11. Meals Config (Multiple Event Date Range & Boundary Meals)
router.get('/meals-config', foodTokenController.getMealsConfig);
router.post('/meals-config', foodTokenController.createMealsConfig);
router.put('/meals-config/:id', foodTokenController.updateMealsConfig);
router.delete('/meals-config/:id', foodTokenController.deleteMealsConfig);

// 12. Event Meal Coupons (Meals Coupons page for assigned admins)
router.get('/event-coupons', foodTokenController.getEventMealCoupons);
router.post('/event-coupons/issue', issueLimiter, foodTokenController.issueEventMealCoupons);
router.post('/event-coupons/:id/reprint', foodTokenController.reprintEventMealCoupon);
router.post('/event-coupons/:id/cancel', foodTokenController.cancelEventMealCoupon);

module.exports = router;
