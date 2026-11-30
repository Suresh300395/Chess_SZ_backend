const crypto = require('crypto');
const Payment = require('../models/Payment');
const Registration = require('../models/Registration');
const CautionDeposit = require('../models/CautionDeposit');
const { calculateMealPlanPricing } = require('../config/mealConfig');

const getRazorpayCredentials = () => {
    const keyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
    return { keyId, keySecret };
};

const getBasicAuthHeader = (keyId, keySecret) => {
    const token = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    return `Basic ${token}`;
};

const resolveTestingMode = (clientTestingMode) => {
    if (process.env.PAYMENT_TESTING !== undefined && String(process.env.PAYMENT_TESTING).trim() !== '') {
        return String(process.env.PAYMENT_TESTING).trim().toLowerCase() === 'true';
    }
    return Boolean(clientTestingMode);
};

const mergeCommonPlayerDates = (player, commonDetails = {}) => ({
    ...player,
    arrivalDate: player.arrivalDate || commonDetails.arrivalDate || '',
    departureDate: player.departureDate || commonDetails.departureDate || ''
});

/**
 * Compute authoritative meal pricing from submitted players (never trust client amounts)
 */
const computeServerMealSummary = (rawPlayers = [], commonPlayerDetails = {}) => {
    const optedPlayers = (Array.isArray(rawPlayers) ? rawPlayers : [])
        .map(p => (p && !p._id ? mergeCommonPlayerDates(p, commonPlayerDetails) : p))
        .filter(p => p && p.foodWilling === 'Yes');

    let actualAmount = 0;
    const playersSummary = [];

    for (const p of optedPlayers) {
        const priced = calculateMealPlanPricing(
            p.mealPlan,
            p.foodWilling,
            p.arrivalDate,
            p.departureDate
        );
        if (priced.totalAmount > 0) {
            actualAmount += priced.totalAmount;
            playersSummary.push({
                playerName: String(p.playerName || '').trim(),
                aiuId: String(p.aiuId || '').trim(),
                mobileNo: String(p.mobileNo || '').trim(),
                actualAmount: priced.totalAmount,
                mealDaysCount: (priced.mealPlan || []).length
            });
        }
    }

    return { actualAmount, playersSummary };
};

/**
 * POST /api/payments/create-order
 * Creates a Razorpay order for the computed meal total (or ₹1 when PAYMENT_TESTING=true)
 */
exports.createOrder = async (req, res) => {
    try {
        const { keyId, keySecret } = getRazorpayCredentials();
        if (!keyId || !keySecret) {
            return res.status(503).json({ error: 'Payment gateway is not configured on the server.' });
        }

        const {
            universityName = '',
            players = [],
            commonPlayerDetails = {},
            payerContact = '',
            payerEmail = '',
            testingMode = false
        } = req.body || {};

        const { actualAmount, playersSummary } = computeServerMealSummary(players, commonPlayerDetails);
        if (actualAmount <= 0 || playersSummary.length === 0) {
            return res.status(400).json({ error: 'No payable meals found for online payment.' });
        }

        const isTestingMode = resolveTestingMode(testingMode);
        const chargedAmount = isTestingMode ? 1 : actualAmount;
        const amountPaise = Math.round(chargedAmount * 100);
        const receipt = `meal_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

        const playerNamesNote = playersSummary
            .map(p => p.playerName)
            .filter(Boolean)
            .join(', ')
            .slice(0, 250);
        const aiuIdsNote = playersSummary
            .map(p => p.aiuId || 'N/A')
            .join(', ')
            .slice(0, 250);

        const rpResponse = await fetch('https://api.razorpay.com/v1/orders', {
            method: 'POST',
            headers: {
                Authorization: getBasicAuthHeader(keyId, keySecret),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                amount: amountPaise,
                currency: 'INR',
                receipt,
                notes: {
                    universityName: String(universityName || '').slice(0, 100),
                    playerName: playerNamesNote,
                    aiuId: aiuIdsNote,
                    actualAmount: String(actualAmount),
                    chargedAmount: String(chargedAmount),
                    testingMode: String(isTestingMode)
                }
            })
        });

        const rpData = await rpResponse.json();
        if (!rpResponse.ok || !rpData?.id) {
            console.error('Razorpay order creation failed:', rpData);
            return res.status(502).json({
                error: rpData?.error?.description || 'Failed to initiate payment order with Razorpay.'
            });
        }

        await Payment.create({
            orderId: rpData.id,
            universityName: String(universityName || '').trim(),
            playersSummary,
            actualAmount,
            chargedAmount,
            amountPaise,
            currency: rpData.currency || 'INR',
            isTestingMode,
            status: 'CREATED',
            gateway: 'RAZORPAY',
            gatewayPayload: {
                email: String(payerEmail || '').trim(),
                contact: String(payerContact || '').trim(),
                status: rpData.status || 'created'
            }
        });

        return res.status(201).json({
            orderId: rpData.id,
            amountPaise,
            currency: rpData.currency || 'INR',
            keyId,
            actualAmount,
            chargedAmount,
            isTestingMode
        });
    } catch (error) {
        console.error('Error creating payment order:', error);
        return res.status(500).json({ error: 'Unable to create payment order. Please try again.' });
    }
};

/**
 * POST /api/payments/verify
 * Verifies Razorpay HMAC signature and confirms payment capture with Razorpay API
 */
exports.verifyPayment = async (req, res) => {
    try {
        const { keyId, keySecret } = getRazorpayCredentials();
        if (!keyId || !keySecret) {
            return res.status(503).json({ error: 'Payment gateway is not configured on the server.' });
        }

        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature
        } = req.body || {};

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ error: 'Incomplete payment verification parameters.' });
        }

        const paymentDoc = await Payment.findOne({ orderId: String(razorpay_order_id).trim() });
        if (!paymentDoc) {
            return res.status(404).json({ error: 'Payment order not found.' });
        }

        // Verify Razorpay signature using constant-time comparison
        const expectedSignature = crypto
            .createHmac('sha256', keySecret)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest('hex');

        const providedBuf = Buffer.from(String(razorpay_signature), 'utf8');
        const expectedBuf = Buffer.from(expectedSignature, 'utf8');
        const signatureMatches =
            providedBuf.length === expectedBuf.length &&
            crypto.timingSafeEqual(providedBuf, expectedBuf);

        if (!signatureMatches) {
            paymentDoc.status = 'FAILED';
            await paymentDoc.save();
            return res.status(400).json({ error: 'Payment signature verification failed.' });
        }

        // Cross-check payment directly with Razorpay Payments API
        const rpPayRes = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpay_payment_id)}`, {
            method: 'GET',
            headers: {
                Authorization: getBasicAuthHeader(keyId, keySecret)
            }
        });
        let rpPayment = await rpPayRes.json();

        if (!rpPayRes.ok || !rpPayment?.id) {
            return res.status(502).json({ error: 'Unable to verify payment status with payment gateway.' });
        }

        if (
            rpPayment.order_id !== paymentDoc.orderId ||
            rpPayment.currency !== (paymentDoc.currency || 'INR') ||
            Number(rpPayment.amount) < Number(paymentDoc.amountPaise)
        ) {
            paymentDoc.status = 'FAILED';
            await paymentDoc.save();
            return res.status(400).json({ error: 'Payment amount or order mismatch detected.' });
        }

        // Auto-capture if Razorpay returned authorized status
        if (rpPayment.status === 'authorized') {
            const capRes = await fetch(
                `https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpay_payment_id)}/capture`,
                {
                    method: 'POST',
                    headers: {
                        Authorization: getBasicAuthHeader(keyId, keySecret),
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        amount: paymentDoc.amountPaise,
                        currency: paymentDoc.currency || 'INR'
                    })
                }
            );
            const capData = await capRes.json();
            if (capRes.ok && capData?.status) {
                rpPayment = capData;
            }
        }

        if (rpPayment.status !== 'captured') {
            paymentDoc.status = 'FAILED';
            paymentDoc.gatewayPayload = {
                ...paymentDoc.gatewayPayload,
                status: rpPayment.status || 'failed'
            };
            await paymentDoc.save();
            return res.status(400).json({ error: `Payment was not captured (status: ${rpPayment.status}).` });
        }

        paymentDoc.paymentId = razorpay_payment_id;
        paymentDoc.signatureVerified = true;
        paymentDoc.status = 'PAID';
        paymentDoc.paidAt = new Date();
        paymentDoc.gatewayPayload = {
            method: rpPayment.method || '',
            email: rpPayment.email || paymentDoc.gatewayPayload?.email || '',
            contact: rpPayment.contact || paymentDoc.gatewayPayload?.contact || '',
            status: rpPayment.status
        };
        await paymentDoc.save();

        return res.status(200).json({
            verified: true,
            orderId: paymentDoc.orderId,
            paymentId: paymentDoc.paymentId,
            actualAmount: paymentDoc.actualAmount,
            chargedAmount: paymentDoc.chargedAmount,
            isTestingMode: paymentDoc.isTestingMode,
            status: paymentDoc.status
        });
    } catch (error) {
        console.error('Error verifying payment:', error);
        return res.status(500).json({ error: 'Payment verification failed. Please contact support if deducted.' });
    }
};

/**
 * GET /api/payments/all
 * Returns unified payment records:
 * - Online Razorpay food token orders/payments
 * - Offline desk food token payments (from Registration.players)
 * - Caution deposit payments (from CautionDeposit collection)
 * - Aggregated financial summaries
 */
exports.getAllPayments = async (req, res) => {
    try {
        // 1. Online Razorpay food payments
        const onlinePayments = await Payment.find({})
            .sort({ createdAt: -1 })
            .lean();

        // 2. Offline food payments from Registration
        const registrations = await Registration.find({ 'players.foodWilling': 'Yes' })
            .select('universityName universityContact players updatedAt')
            .lean();

        const offlineFoodPayments = [];
        for (const reg of registrations) {
            if (Array.isArray(reg.players)) {
                for (const player of reg.players) {
                    if (player.foodWilling !== 'Yes') continue;
                    const mode = (player.mealPaymentMode || '').toLowerCase();
                    // Include if mode is Offline or empty/pending (not Online)
                    if (mode === 'offline' || mode === '') {
                        const priced = calculateMealPlanPricing(
                            player.mealPlan,
                            player.foodWilling,
                            player.arrivalDate,
                            player.departureDate
                        );
                        const isPaid = (player.mealPaymentStatus || '').toUpperCase() === 'PAID';
                        offlineFoodPayments.push({
                            _id: player._id,
                            registrationId: reg._id,
                            universityName: reg.universityName || 'Unknown University',
                            playerName: player.playerName || 'Unnamed Player',
                            mobileNo: player.mobileNo || '',
                            aiuId: player.aiuId || '',
                            gender: player.gender || '',
                            mealTotalAmount: Number(player.mealTotalAmount) || priced.totalAmount || 0,
                            mealDaysCount: (priced.mealPlan || []).length,
                            mealPaymentMode: 'Offline',
                            mealPaymentStatus: isPaid ? 'PAID' : 'PENDING',
                            mealPaidAt: player.mealPaidAt || null,
                            mealCollectedBy: player.mealCollectedBy || '',
                            updatedAt: player.mealPaidAt || reg.updatedAt
                        });
                    }
                }
            }
        }
        offlineFoodPayments.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));

        // 3. Caution Deposits (Teams only)
        const cautionDeposits = await CautionDeposit.find({ targetType: { $ne: 'coach' } })
            .sort({ paidAt: -1, updatedAt: -1, createdAt: -1 })
            .lean();

        // 4. Compute authoritative summaries
        let onlineTotal = 0;
        let onlinePaidCount = 0;
        for (const op of onlinePayments) {
            if (op.status === 'PAID') {
                onlinePaidCount++;
                onlineTotal += Number(op.actualAmount || op.chargedAmount || 0);
            }
        }

        let offlinePaidTotal = 0;
        let offlinePaidCount = 0;
        let offlinePendingTotal = 0;
        let offlinePendingCount = 0;
        for (const off of offlineFoodPayments) {
            const amt = Number(off.mealTotalAmount || 0);
            if (off.mealPaymentStatus === 'PAID') {
                offlinePaidCount++;
                offlinePaidTotal += amt;
            } else {
                offlinePendingCount++;
                offlinePendingTotal += amt;
            }
        }

        let cautionCollectedTotal = 0;
        let cautionRefundedTotal = 0;
        let cautionPaidCount = 0;
        let cautionRefundedCount = 0;
        let cautionPendingRefundCount = 0;
        for (const cd of cautionDeposits) {
            if (cd.paid) {
                cautionPaidCount++;
                cautionCollectedTotal += Number(cd.amount || 2000);
            }
            if (cd.refundStatus === 'Refunded') {
                cautionRefundedCount++;
                cautionRefundedTotal += Number(cd.refundedAmount || cd.amount || 2000);
            } else if (cd.refundStatus === 'Refund Pending') {
                cautionPendingRefundCount++;
            }
        }

        const summary = {
            grandTotalCollected: onlineTotal + offlinePaidTotal + cautionCollectedTotal,
            foodTokenOnline: {
                totalAmount: onlineTotal,
                paidCount: onlinePaidCount,
                totalOrders: onlinePayments.length
            },
            foodTokenOffline: {
                paidTotal: offlinePaidTotal,
                paidCount: offlinePaidCount,
                pendingTotal: offlinePendingTotal,
                pendingCount: offlinePendingCount
            },
            cautionDeposit: {
                totalCollected: cautionCollectedTotal,
                totalRefunded: cautionRefundedTotal,
                netHolding: cautionCollectedTotal - cautionRefundedTotal,
                paidCount: cautionPaidCount,
                refundedCount: cautionRefundedCount,
                pendingRefundCount: cautionPendingRefundCount
            }
        };

        return res.status(200).json({
            success: true,
            summary,
            onlinePayments,
            offlineFoodPayments,
            cautionDeposits
        });
    } catch (error) {
        console.error('Error in getAllPayments:', error);
        return res.status(500).json({ error: 'Failed to fetch payments overview' });
    }
};
