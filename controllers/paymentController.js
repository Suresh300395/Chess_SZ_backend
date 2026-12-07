const crypto = require('crypto');
const Payment = require('../models/Payment');
const Registration = require('../models/Registration');
const PlayerMapping = require('../models/PlayerMapping');
const CautionDeposit = require('../models/CautionDeposit');
const { calculateMealPlanPricing, sumMealKeysAmount } = require('../config/mealConfig');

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
            const paidMealKeys = [];
            for (const day of (priced.mealPlan || [])) {
                if (!day?.date) continue;
                if (day.breakfast !== false) paidMealKeys.push(`${day.date}_Breakfast`);
                if (day.lunch !== false) paidMealKeys.push(`${day.date}_Lunch`);
                if (day.dinner !== false) paidMealKeys.push(`${day.date}_Dinner`);
            }
            playersSummary.push({
                playerName: String(p.playerName || '').trim(),
                aiuId: String(p.aiuId || '').trim(),
                mobileNo: String(p.mobileNo || '').trim(),
                actualAmount: priced.totalAmount,
                mealDaysCount: (priced.mealPlan || []).length,
                paidMealKeys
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

        const existingWithPid = await Payment.findOne({
            paymentId: String(razorpay_payment_id).trim(),
            _id: { $ne: paymentDoc._id }
        }).lean();
        if (existingWithPid) {
            return res.status(409).json({
                error: 'This payment ID is already associated with another payment order.'
            });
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

        try {
            const socket = require('../socket');
            if (socket && socket.getIO()) {
                socket.getIO().emit('foodTokenUpdated');
                socket.getIO().emit('dataUpdated');
            }
        } catch (_) {
            // Socket may not be initialized in tests
        }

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
        // Ensure any confirmed PAID Razorpay orders whose players are still Pending in Registration
        // are synced before building offline/pending vs online summaries.
        try {
            await reconcilePaidPaymentDocsWithRegistrations({
                actor: 'Razorpay Online',
                allowCreateMissingPlayer: false,
                minAgeMsForUnlinked: 60000
            });
        } catch (syncErr) {
            console.warn('Pre-getAllPayments reconciliation warning:', syncErr.message);
        }

        // 1. Online Razorpay food payments
        const onlinePayments = await Payment.find({})
            .sort({ createdAt: -1 })
            .lean();

        // 2. Offline food payments from Registration (select createdAt too so stale-cron guard matches)
        const registrations = await Registration.find({ 'players.foodWilling': 'Yes' })
            .select('universityName universityContact players createdAt updatedAt')
            .lean();

        // Index PAID Razorpay orders so mixed Online + Offline payments are never double-counted
        const paidOrdersByOrderId = new Map();
        const paidOrdersByRegId = new Map();
        const paidOrdersByUni = new Map();
        for (const op of (Array.isArray(onlinePayments) ? onlinePayments : [])) {
            if (!op || op.status !== 'PAID') continue;
            if (op.orderId) paidOrdersByOrderId.set(String(op.orderId), op);
            if (op.registrationId) {
                const regKey = String(op.registrationId);
                if (!paidOrdersByRegId.has(regKey)) paidOrdersByRegId.set(regKey, []);
                paidOrdersByRegId.get(regKey).push(op);
            }
            const uniKey = String(op.universityName || '').trim().toLowerCase();
            if (uniKey) {
                if (!paidOrdersByUni.has(uniKey)) paidOrdersByUni.set(uniKey, []);
                paidOrdersByUni.get(uniKey).push(op);
            }
        }

        // Optionally load issued FoodToken records when connected to live DB
        const issuedTokensByPlayer = new Map();
        try {
            const mongoose = require('mongoose');
            if (mongoose.connection?.readyState === 1) {
                const FoodToken = require('../models/FoodToken');
                const tokens = await FoodToken.find({
                    personType: 'PLAYER',
                    status: { $ne: 'CANCELLED' }
                })
                    .select('personRef mealDate mealType status')
                    .lean();
                for (const tk of (Array.isArray(tokens) ? tokens : [])) {
                    const pKey = String(tk.personRef || '');
                    if (!pKey) continue;
                    if (!issuedTokensByPlayer.has(pKey)) issuedTokensByPlayer.set(pKey, []);
                    issuedTokensByPlayer.get(pKey).push({
                        mealDate: tk.mealDate || '',
                        mealType: tk.mealType || '',
                        status: tk.status || 'ISSUED'
                    });
                }
            }
        } catch (tkErr) {
            console.warn('getAllPayments FoodToken lookup warning:', tkErr.message);
        }

        const offlineFoodPayments = [];
        for (const reg of registrations) {
            const teamArrivals = (reg.players || []).map(p => p.arrivalDate).filter(Boolean).sort();
            const teamDepartures = (reg.players || []).map(p => p.departureDate).filter(Boolean).sort();
            const fallbackArrival = teamArrivals[0] || '';
            const fallbackDeparture = teamDepartures[teamDepartures.length - 1] || '';
            const candidateOrders = [
                ...(paidOrdersByRegId.get(String(reg._id)) || []),
                ...(paidOrdersByUni.get(String(reg.universityName || '').trim().toLowerCase()) || [])
            ];

            if (Array.isArray(reg.players)) {
                for (const player of reg.players) {
                    if (player.foodWilling !== 'Yes') continue;
                    const staleFalsePositive = isStaleCronFalsePositivePlayer(player, reg.createdAt);
                    const partialCronOverwrite = !staleFalsePositive && isPartialCronOverwritePlayer(player);
                    const mode = staleFalsePositive
                        ? 'offline'
                        : (partialCronOverwrite ? 'online' : (player.mealPaymentMode || '').toLowerCase());
                    // Include if mode is Offline or empty/pending (not Online)
                    if (mode === 'offline' || mode === '') {
                        const effArrival = player.arrivalDate || fallbackArrival;
                        const effDeparture = player.departureDate || fallbackDeparture;
                        const priced = calculateMealPlanPricing(
                            player.mealPlan,
                            player.foodWilling,
                            effArrival,
                            effDeparture
                        );

                        // Compute any portion of this player's meals already paid Online via Razorpay orders
                        const linkedOrderIds = new Set([
                            ...(Array.isArray(player.mealOrderIds) ? player.mealOrderIds : []),
                            ...(player.mealOrderId ? [player.mealOrderId] : [])
                        ].filter(Boolean));
                        const matchedOrders = new Map();
                        for (const oid of linkedOrderIds) {
                            const ord = paidOrdersByOrderId.get(String(oid));
                            if (ord) matchedOrders.set(String(ord.orderId), ord);
                        }
                        for (const ord of candidateOrders) {
                            if (ord && !matchedOrders.has(String(ord.orderId))) {
                                if ((ord.playersSummary || []).some(ps => findMatchingRegistrationPlayer([player], ps))) {
                                    matchedOrders.set(String(ord.orderId), ord);
                                }
                            }
                        }
                        let onlinePaidViaOrders = 0;
                        const onlineOrderKeys = new Set();
                        for (const ord of matchedOrders.values()) {
                            const summaries = Array.isArray(ord.playersSummary) ? ord.playersSummary : [];
                            if (summaries.length > 0) {
                                const ps = summaries.find(entry => findMatchingRegistrationPlayer([player], entry));
                                if (ps) {
                                    const psKeys = Array.isArray(ps.paidMealKeys)
                                        ? ps.paidMealKeys
                                        : (Array.isArray(ps.mealKeys) ? ps.mealKeys : []);
                                    psKeys.forEach(k => k && onlineOrderKeys.add(String(k)));
                                    const psKeysAmt = sumMealKeysAmount(psKeys);
                                    onlinePaidViaOrders += Number(ps.actualAmount || 0) || psKeysAmt;
                                }
                            } else if (linkedOrderIds.has(String(ord.orderId))) {
                                onlinePaidViaOrders += Number(ord.actualAmount || ord.chargedAmount || 0);
                            }
                        }

                        const effPaidKeys = staleFalsePositive ? [] : (Array.isArray(player.paidMealKeys) ? player.paidMealKeys : []);
                        const issuedList = issuedTokensByPlayer.get(String(player._id)) || [];
                        const issuedKeys = issuedList
                            .filter(t => t.mealDate && t.mealType)
                            .map(t => `${t.mealDate}_${t.mealType}`);
                        const paidKeysAmt = sumMealKeysAmount(effPaidKeys);
                        const fullAmount = Number(player.mealTotalAmount) || priced.totalAmount || paidKeysAmt || 0;
                        const isPaid = !staleFalsePositive && (player.mealPaymentStatus || '').toUpperCase() === 'PAID';
                        const rawPaidAmt = isPaid
                            ? Math.max(Number(player.mealPaidAmount || 0), fullAmount, paidKeysAmt)
                            : (staleFalsePositive ? 0 : Math.max(Number(player.mealPaidAmount || 0), paidKeysAmt));
                        const offlinePaidAmt = Math.max(0, rawPaidAmt - onlinePaidViaOrders);
                        const remainingAmt = isPaid ? 0 : Math.max(0, fullAmount - Math.max(rawPaidAmt, onlinePaidViaOrders));
                        const statusLabel = isPaid ? 'PAID' : (offlinePaidAmt > 0 ? 'PARTIAL' : 'PENDING');

                        let offlinePaidKeys = effPaidKeys.filter(k => !onlineOrderKeys.has(String(k)));
                        if (offlinePaidKeys.length === 0 && (isPaid || offlinePaidAmt > 0)) {
                            if (issuedKeys.length > 0) {
                                offlinePaidKeys = [...new Set(issuedKeys)].filter(k => !onlineOrderKeys.has(String(k)));
                            } else if (isPaid) {
                                const planKeys = [];
                                for (const d of (priced.mealPlan || [])) {
                                    if (!d || !d.date) continue;
                                    if (d.breakfast !== false) planKeys.push(`${d.date}_Breakfast`);
                                    if (d.lunch !== false) planKeys.push(`${d.date}_Lunch`);
                                    if (d.dinner !== false) planKeys.push(`${d.date}_Dinner`);
                                }
                                offlinePaidKeys = planKeys.filter(k => !onlineOrderKeys.has(k));
                            }
                        }

                        offlineFoodPayments.push({
                            _id: player._id,
                            registrationId: reg._id,
                            universityName: reg.universityName || 'Unknown University',
                            playerName: player.playerName || 'Unnamed Player',
                            mobileNo: player.mobileNo || '',
                            aiuId: player.aiuId || '',
                            gender: player.gender || '',
                            mealTotalAmount: isPaid ? offlinePaidAmt : remainingAmt,
                            mealFullAmount: fullAmount,
                            mealPaidAmount: offlinePaidAmt,
                            mealDaysCount: (priced.mealPlan || []).length,
                            paidMealKeys: offlinePaidKeys,
                            allPaidMealKeys: effPaidKeys,
                            issuedTokens: issuedList,
                            mealPlan: (priced.mealPlan || []).map(d => ({
                                date: d.date,
                                breakfast: d.breakfast !== false,
                                lunch: d.lunch !== false,
                                dinner: d.dinner !== false,
                                amount: Number(d.amount || 0)
                            })),
                            mealPaymentMode: 'Offline',
                            mealPaymentStatus: statusLabel,
                            mealPaidAt: staleFalsePositive ? null : (player.mealPaidAt || null),
                            mealCollectedBy: staleFalsePositive ? '' : (player.mealCollectedBy || ''),
                            updatedAt: (staleFalsePositive ? null : player.mealPaidAt) || reg.updatedAt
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
            const partialPaid = Number(off.mealPaidAmount || 0);
            if (off.mealPaymentStatus === 'PAID') {
                offlinePaidCount++;
                offlinePaidTotal += amt;
            } else {
                if (partialPaid > 0) {
                    offlinePaidTotal += partialPaid;
                }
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

const normalizeAiuId = (val) => String(val || '').trim().toUpperCase();
const normalizeMobile = (val) => String(val || '').replace(/\D/g, '').slice(-10);
const normalizeNameKey = (val) => String(val || '').trim().replace(/\s+/g, ' ').toLowerCase();

const findMatchingRegistrationPlayer = (players = [], summaryEntry = {}) => {
    const psAiu = normalizeAiuId(summaryEntry?.aiuId);
    const psMobile = normalizeMobile(summaryEntry?.mobileNo);
    const psName = normalizeNameKey(summaryEntry?.playerName);
    if (!psAiu && !psMobile && !psName) return null;

    return (Array.isArray(players) ? players : []).find(p => {
        if (!p) return false;
        if (psAiu && normalizeAiuId(p.aiuId) === psAiu) return true;
        if (psMobile && psMobile.length === 10 && normalizeMobile(p.mobileNo) === psMobile) return true;
        if (psName && normalizeNameKey(p.playerName) === psName) return true;
        return false;
    }) || null;
};

const isStaleCronFalsePositivePlayer = (player, regCreatedAt) => {
    if (!player) return false;
    const status = String(player.mealPaymentStatus || '').trim().toUpperCase();
    const mode = String(player.mealPaymentMode || '').trim().toLowerCase();
    const collectedBy = String(player.mealCollectedBy || '').trim();
    const hasOrder = Boolean(player.mealOrderId) || (Array.isArray(player.mealOrderIds) && player.mealOrderIds.length > 0);
    const hasPaidAmt = Number(player.mealPaidAmount || 0) > 0;
    const paidMs = player.mealPaidAt ? new Date(player.mealPaidAt).getTime() : 0;
    const regMs = regCreatedAt ? new Date(regCreatedAt).getTime() : 0;
    return (
        status === 'PAID' &&
        mode === 'online' &&
        collectedBy === 'Razorpay Auto-Sync Cron' &&
        !hasOrder &&
        !hasPaidAmt &&
        Boolean(regMs && paidMs && paidMs < regMs - 60000)
    );
};

const isPartialCronOverwritePlayer = (player) => {
    if (!player) return false;
    const status = String(player.mealPaymentStatus || '').trim().toUpperCase();
    const mode = String(player.mealPaymentMode || '').trim().toLowerCase();
    const collectedBy = String(player.mealCollectedBy || '').trim();
    const paidAmt = Number(player.mealPaidAmount || 0);
    const totalAmt = Number(player.mealTotalAmount || 0);
    const hasKeys = Array.isArray(player.paidMealKeys) && player.paidMealKeys.length > 0;
    return (
        status === 'PAID' &&
        mode === 'online' &&
        collectedBy === 'Razorpay Auto-Sync Cron' &&
        hasKeys &&
        paidAmt > 0 &&
        totalAmt > 0 &&
        paidAmt < totalAmt
    );
};

const healStaleCronFalsePositives = async () => {
    try {
        const regs = await Registration.find({
            players: {
                $elemMatch: {
                    mealPaymentStatus: 'Paid',
                    mealPaymentMode: 'Online',
                    mealCollectedBy: 'Razorpay Auto-Sync Cron'
                }
            }
        });
        if (!Array.isArray(regs)) return 0;

        let healed = 0;
        for (const reg of regs) {
            if (!reg || typeof reg.save !== 'function' || !Array.isArray(reg.players)) continue;
            let regModified = false;
            for (const player of reg.players) {
                if (isPartialCronOverwritePlayer(player)) {
                    player.mealPaymentStatus = 'Partial';
                    player.mealCollectedBy = 'Razorpay Online';
                    regModified = true;
                    healed++;
                    continue;
                }
                if (!isStaleCronFalsePositivePlayer(player, reg.createdAt)) continue;
                player.mealPaymentMode = 'Offline';
                player.mealPaymentStatus = 'Pending';
                player.mealPaidAmount = 0;
                player.paidMealKeys = [];
                player.mealOrderId = '';
                player.mealOrderIds = [];
                player.mealPaymentId = '';
                player.mealPaidAt = null;
                player.mealCollectedBy = '';
                regModified = true;
                healed++;
            }
            if (regModified) {
                if (typeof reg.markModified === 'function') reg.markModified('players');
                await reg.save();
            }
        }
        return healed;
    } catch (_) {
        return 0;
    }
};

/**
 * Reconciles verified PAID Razorpay Payment documents against Registration players.
 * Never overwrites players whose mealPaymentStatus is already 'Paid' (e.g., cash desk payments),
 * while ensuring unpaid players (including prior 'Offline' / 'Pending' selections) who completed
 * online Razorpay payment are marked as 'Online' / 'Paid'.
 */
const reconcilePaidPaymentDocsWithRegistrations = async ({
    actor = 'Razorpay Online',
    allowCreateMissingPlayer = false,
    minAgeMsForUnlinked = 0
} = {}) => {
    await healStaleCronFalsePositives();
    const adminActor = actor || 'Razorpay Online';
    const paidOrders = await Payment.find({
        gateway: 'RAZORPAY',
        status: 'PAID',
        'playersSummary.0': { $exists: true }
    });

    const updatedDetails = [];
    let updatedPlayers = 0;
    const nowMs = Date.now();

    for (const orderDoc of paidOrders) {
        if (!orderDoc.registrationId && minAgeMsForUnlinked > 0) {
            const docTime = new Date(orderDoc.paidAt || orderDoc.updatedAt || orderDoc.createdAt || 0).getTime();
            if (docTime > 0 && (nowMs - docTime) < minAgeMsForUnlinked) {
                continue;
            }
        }

        let reg = null;
        if (orderDoc.registrationId) {
            reg = await Registration.findById(orderDoc.registrationId);
        }
        if (!reg && orderDoc.universityName) {
            const escapedUni = String(orderDoc.universityName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            reg = await Registration.findOne({ universityName: { $regex: `^${escapedUni}$`, $options: 'i' } });
        }
        if (!reg) continue;

        let regModified = false;
        const templatePlayer = (reg.players || []).find(p => p.arrivalDate || p.departureDate) || reg.players?.[0] || {};
        const normUni = String(reg.universityName || '').trim().toLowerCase();

        for (const ps of (orderDoc.playersSummary || [])) {
            const psAiu = normalizeAiuId(ps?.aiuId);
            const psName = normalizeNameKey(ps?.playerName);
            const psMobile = normalizeMobile(ps?.mobileNo);
            if (!psAiu && !psName && !psMobile) continue;

            const matchedPlayer = findMatchingRegistrationPlayer(reg.players, ps);

            if (matchedPlayer) {
                const appliedOrders = new Set([
                    ...(Array.isArray(matchedPlayer.mealOrderIds) ? matchedPlayer.mealOrderIds : []),
                    ...(matchedPlayer.mealOrderId ? [matchedPlayer.mealOrderId] : [])
                ].filter(Boolean));
                if (appliedOrders.has(orderDoc.orderId)) {
                    continue;
                }

                const rawPaidBefore = Number(matchedPlayer.mealPaidAmount || 0);
                const fullBase = Number(matchedPlayer.mealTotalAmount || 0);
                const incomingKeys = Array.isArray(ps.paidMealKeys) ? ps.paidMealKeys.filter(Boolean) : [];
                const existingKeysArr = Array.isArray(matchedPlayer.paidMealKeys) ? matchedPlayer.paidMealKeys : [];
                const hasNewIncomingKeys = incomingKeys.some(k => !existingKeysArr.includes(k));
                const isPartialAlready = rawPaidBefore > 0 && fullBase > 0 && rawPaidBefore < fullBase;
                const isFollowUpOrder = (appliedOrders.size > 0 && hasNewIncomingKeys) || isPartialAlready;
                const isAlreadyPaid = String(matchedPlayer.mealPaymentStatus || '').trim().toUpperCase() === 'PAID' && !isFollowUpOrder;
                if (!isAlreadyPaid) {
                    const pricedFull = calculateMealPlanPricing(
                        matchedPlayer.mealPlan,
                        'Yes',
                        matchedPlayer.arrivalDate,
                        matchedPlayer.departureDate
                    );
                    const fullAmount = Number(matchedPlayer.mealTotalAmount) || pricedFull.totalAmount || Number(ps.actualAmount || 0);
                    const incomingAmount = Number(ps.actualAmount || 0);
                    const mergedKeySet = new Set([
                        ...existingKeysArr,
                        ...incomingKeys
                    ]);
                    if (mergedKeySet.size > 0) {
                        matchedPlayer.paidMealKeys = Array.from(mergedKeySet);
                    }

                    const mergedKeysTotalAmt = mergedKeySet.size > 0 ? sumMealKeysAmount(Array.from(mergedKeySet)) : 0;
                    const expandedTotal = Math.max(fullAmount, mergedKeysTotalAmt, rawPaidBefore + incomingAmount);

                    const nextPaidAmount = incomingKeys.length === 0 && (fullAmount <= 0 || incomingAmount >= fullAmount) && !isFollowUpOrder
                        ? (fullAmount || incomingAmount)
                        : (isFollowUpOrder && hasNewIncomingKeys
                            ? Math.max(mergedKeysTotalAmt, rawPaidBefore + incomingAmount)
                            : Math.min(
                                expandedTotal || (rawPaidBefore + incomingAmount),
                                rawPaidBefore + incomingAmount
                            ));

                    const finalTotal = Math.max(fullAmount, nextPaidAmount);
                    const coversFull = finalTotal <= 0
                        ? incomingKeys.length === 0
                        : nextPaidAmount >= finalTotal;

                    matchedPlayer.foodWilling = 'Yes';
                    matchedPlayer.mealPaymentMode = 'Online';
                    matchedPlayer.mealPaidAmount = nextPaidAmount;
                    matchedPlayer.mealPaymentStatus = coversFull ? 'Paid' : 'Partial';
                    matchedPlayer.mealPaidAt = orderDoc.paidAt || new Date();
                    matchedPlayer.mealCollectedBy = matchedPlayer.mealCollectedBy || adminActor;
                    matchedPlayer.mealOrderId = orderDoc.orderId;
                    matchedPlayer.mealOrderIds = Array.from(new Set([...appliedOrders, orderDoc.orderId]));
                    matchedPlayer.mealPaymentId = orderDoc.paymentId || '';
                    if (!matchedPlayer.mobileNo && ps.mobileNo) matchedPlayer.mobileNo = ps.mobileNo;
                    if (!matchedPlayer.aiuId && ps.aiuId) matchedPlayer.aiuId = ps.aiuId;
                    if (finalTotal > Number(matchedPlayer.mealTotalAmount || 0)) matchedPlayer.mealTotalAmount = finalTotal;
                    regModified = true;
                    updatedPlayers++;
                    updatedDetails.push({
                        type: 'player',
                        playerName: matchedPlayer.playerName || '',
                        aiuId: matchedPlayer.aiuId || '',
                        universityName: reg.universityName || '',
                        orderId: orderDoc.orderId,
                        paymentId: orderDoc.paymentId || ''
                    });
                }
            } else if (allowCreateMissingPlayer) {
                // Player paid online before Registration submit completed (e.g. Synced from AIU Roster)
                const normAiuClean = psAiu.replace(/[^A-Z0-9]/g, '');
                let mapping = null;
                if (normAiuClean) {
                    mapping = await PlayerMapping.findOne({ normalizedAiuId: normAiuClean });
                }
                if (!mapping && psName && normUni) {
                    const mappings = await PlayerMapping.find({ normalizedUniversityName: normUni });
                    mapping = mappings.find(m => normalizeNameKey(m.playerName) === psName) || null;
                }

                const arrDate = templatePlayer.arrivalDate || '';
                const depDate = templatePlayer.departureDate || '';
                const priced = calculateMealPlanPricing(templatePlayer.mealPlan || [], 'Yes', arrDate, depDate);

                reg.players.push({
                    playerName: mapping?.playerName || ps.playerName || '',
                    fideId: '',
                    aiuId: mapping?.aiuId || ps.aiuId || '',
                    mobileNo: ps.mobileNo || '',
                    gender: 'Male',
                    dob: mapping?.dob || '',
                    foodWilling: 'Yes',
                    mealPlan: priced.mealPlan || [],
                    mealTotalAmount: ps.actualAmount || priced.totalAmount || 0,
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    mealPaidAt: orderDoc.paidAt || new Date(),
                    mealCollectedBy: adminActor,
                    mealOrderId: orderDoc.orderId,
                    mealPaymentId: orderDoc.paymentId || '',
                    transportMode: templatePlayer.transportMode || 'Train',
                    transportNumber: templatePlayer.transportNumber || '',
                    arrivalDate: arrDate,
                    arrivalTime: templatePlayer.arrivalTime || '',
                    departureDate: depDate,
                    departureTime: templatePlayer.departureTime || '',
                    accommodation: templatePlayer.accommodation || 'Yes'
                });
                regModified = true;
                updatedPlayers++;

                if (mapping) {
                    const addedPlayer = reg.players[reg.players.length - 1];
                    mapping.registrationId = reg._id;
                    mapping.syncedRegistrationPlayerId = addedPlayer._id;
                    await mapping.save();
                }

                updatedDetails.push({
                    type: 'player',
                    playerName: mapping?.playerName || ps.playerName || '',
                    aiuId: mapping?.aiuId || ps.aiuId || '',
                    universityName: reg.universityName || '',
                    orderId: orderDoc.orderId,
                    paymentId: orderDoc.paymentId || ''
                });
            }
        }

        if (regModified) {
            await reg.save();
        }
        if (!orderDoc.registrationId) {
            orderDoc.registrationId = reg._id;
            await orderDoc.save();
        }
    }

    return { updatedPlayers, updatedDetails };
};

exports.reconcilePaidPaymentDocsWithRegistrations = reconcilePaidPaymentDocsWithRegistrations;
exports.findMatchingRegistrationPlayer = findMatchingRegistrationPlayer;
exports.isStaleCronFalsePositivePlayer = isStaleCronFalsePositivePlayer;
exports.isPartialCronOverwritePlayer = isPartialCronOverwritePlayer;

const extractAiuIdsFromNotes = (notes) => {
    const raw = notes && typeof notes === 'object' ? (notes.aiuId || notes.aiu_id || '') : '';
    if (!raw) return [];
    return String(raw)
        .split(',')
        .map(normalizeAiuId)
        .filter(id => id && id !== 'N/A' && id !== 'NA');
};

const captureIfAuthorized = async (rpPayment, authHeader) => {
    if (!rpPayment || rpPayment.status !== 'authorized') return rpPayment;
    try {
        const capRes = await fetch(
            `https://api.razorpay.com/v1/payments/${encodeURIComponent(rpPayment.id)}/capture`,
            {
                method: 'POST',
                headers: {
                    Authorization: authHeader,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    amount: rpPayment.amount,
                    currency: rpPayment.currency || 'INR'
                })
            }
        );
        const capData = await capRes.json();
        if (capRes.ok && capData?.status) {
            return capData;
        }
    } catch (err) {
        console.error(`Failed to auto-capture authorized payment ${rpPayment.id}:`, err.message);
    }
    return rpPayment;
};

let isRazorpaySyncRunning = false;

/**
 * Core Razorpay reconciliation logic.
 * Used by both POST /api/payments/sync and the background cron job.
 */
const runRazorpayPendingSync = async ({ actor = 'Razorpay Sync', onlyIfPending = false } = {}) => {
    if (isRazorpaySyncRunning) {
        return {
            success: true,
            skipped: true,
            reason: 'Sync already in progress',
            checkedRazorpayPayments: 0,
            confirmedRazorpayPayments: 0,
            updatedOrders: 0,
            updatedPlayers: 0,
            details: [],
            message: 'Sync already in progress.'
        };
    }

    const { keyId, keySecret } = getRazorpayCredentials();
    if (!keyId || !keySecret) {
        const err = new Error('Payment gateway is not configured on the server.');
        err.statusCode = 503;
        throw err;
    }

    if (onlyIfPending) {
        const [pendingOrdersCount, pendingOnlinePlayersCount, unlinkedPaidCount] = await Promise.all([
            Payment.countDocuments({ gateway: 'RAZORPAY', status: { $ne: 'PAID' } }),
            Registration.countDocuments({
                players: {
                    $elemMatch: {
                        foodWilling: 'Yes',
                        mealPaymentStatus: { $ne: 'Paid' },
                        mealPaymentMode: { $ne: 'Offline' }
                    }
                }
            }),
            Payment.countDocuments({
                gateway: 'RAZORPAY',
                status: 'PAID',
                registrationId: null,
                'playersSummary.0': { $exists: true }
            })
        ]);

        if (pendingOrdersCount === 0 && pendingOnlinePlayersCount === 0 && unlinkedPaidCount === 0) {
            const dbReconcile = await reconcilePaidPaymentDocsWithRegistrations({
                actor: actor || 'Razorpay Online',
                allowCreateMissingPlayer: false,
                minAgeMsForUnlinked: 0
            });
            if (dbReconcile.updatedPlayers > 0) {
                try {
                    const socket = require('../socket');
                    if (socket && socket.getIO()) {
                        socket.getIO().emit('foodTokenUpdated');
                        socket.getIO().emit('universityUpdated');
                        socket.getIO().emit('playerMappingUpdated');
                    }
                } catch (_) {
                    // Socket may not be initialized
                }
            }
            return {
                success: true,
                skipped: dbReconcile.updatedPlayers === 0,
                reason: dbReconcile.updatedPlayers > 0 ? 'Reconciled local PAID orders' : 'No pending Razorpay records',
                checkedRazorpayPayments: 0,
                confirmedRazorpayPayments: 0,
                updatedOrders: 0,
                updatedPlayers: dbReconcile.updatedPlayers,
                details: dbReconcile.updatedDetails,
                message: dbReconcile.updatedPlayers > 0
                    ? `Synced ${dbReconcile.updatedPlayers} player(s) from verified Razorpay records.`
                    : 'No pending Razorpay records to sync.'
            };
        }
    }

    isRazorpaySyncRunning = true;
    try {
        const authHeader = getBasicAuthHeader(keyId, keySecret);
        const adminActor = actor || 'Razorpay Sync';

        // 1. Fetch recent payments from Razorpay (up to 500)
        const allRpPayments = [];
        const seenRpIds = new Set();
        for (let page = 0; page < 5; page++) {
            const skip = page * 100;
            const rpRes = await fetch(`https://api.razorpay.com/v1/payments?count=100&skip=${skip}`, {
                method: 'GET',
                headers: { Authorization: authHeader }
            });
            if (!rpRes.ok) {
                if (page === 0) {
                    const errBody = await rpRes.json().catch(() => ({}));
                    const err = new Error(errBody?.error?.description || 'Failed to fetch payments from Razorpay.');
                    err.statusCode = 502;
                    throw err;
                }
                break;
            }
            const rpData = await rpRes.json();
            const items = Array.isArray(rpData?.items) ? rpData.items : [];
            for (const item of items) {
                if (item?.id && !seenRpIds.has(item.id)) {
                    seenRpIds.add(item.id);
                    allRpPayments.push(item);
                }
            }
            if (items.length < 100) break;
        }

        // 2. Also fetch payments for any pending Razorpay Payment orders not already covered
        const pendingOrders = await Payment.find({ gateway: 'RAZORPAY', status: { $ne: 'PAID' } });
        for (const orderDoc of pendingOrders) {
            const hasInList = allRpPayments.some(
                p => p.order_id === orderDoc.orderId && (p.status === 'captured' || p.status === 'authorized')
            );
            if (!hasInList && orderDoc.orderId) {
                try {
                    const ordPayRes = await fetch(
                        `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderDoc.orderId)}/payments`,
                        { method: 'GET', headers: { Authorization: authHeader } }
                    );
                    if (ordPayRes.ok) {
                        const ordPayData = await ordPayRes.json();
                        const items = Array.isArray(ordPayData?.items) ? ordPayData.items : [];
                        for (const item of items) {
                            if (item?.id && !seenRpIds.has(item.id)) {
                                seenRpIds.add(item.id);
                                allRpPayments.push(item);
                            }
                        }
                    }
                } catch (err) {
                    console.error(`Error checking Razorpay order ${orderDoc.orderId}:`, err.message);
                }
            }
        }

        // 3. Auto-capture authorized payments & index confirmed (captured) payments
        const isServerTestingMode = resolveTestingMode(false);
        const allLocalOrders = await Payment.find({ gateway: 'RAZORPAY' }).select('orderId status playersSummary actualAmount').lean().catch(() => []);
        const localOrderByOrderId = new Map();
        const knownLocalOrderIds = new Set();
        for (const ord of (Array.isArray(allLocalOrders) ? allLocalOrders : [])) {
            if (ord?.orderId) {
                knownLocalOrderIds.add(ord.orderId);
                localOrderByOrderId.set(ord.orderId, ord);
            }
        }

        const confirmedByOrderId = new Map();
        const confirmedByAiuId = new Map();
        let confirmedCount = 0;

        for (const rawPay of allRpPayments) {
            if (!rawPay || (rawPay.status !== 'captured' && rawPay.status !== 'authorized')) continue;
            // Never let testingMode ₹1 Razorpay transactions settle real orders/players in production mode
            const rpIsTesting = String(rawPay.notes?.testingMode || '').trim().toLowerCase() === 'true';
            if (!isServerTestingMode && rpIsTesting) continue;

            const rpPay = await captureIfAuthorized(rawPay, authHeader);
            if (rpPay.status !== 'captured') continue;

            confirmedCount++;
            if (rpPay.order_id && !confirmedByOrderId.has(rpPay.order_id)) {
                confirmedByOrderId.set(rpPay.order_id, rpPay);
            }

            // Only index by AIU-ID if the Razorpay order actually exists in this database
            if (rpPay.order_id && knownLocalOrderIds.has(rpPay.order_id)) {
                const aiuIds = extractAiuIdsFromNotes(rpPay.notes);
                for (const aiuId of aiuIds) {
                    if (!confirmedByAiuId.has(aiuId)) {
                        confirmedByAiuId.set(aiuId, rpPay);
                    }
                }
            }
        }

        const updatedDetails = [];
        let updatedOrders = 0;
        let updatedPlayers = 0;

        const markOrderDocPaid = async (orderDoc, rpPay) => {
            if (!orderDoc || orderDoc.status === 'PAID') return false;
            if (!rpPay || !rpPay.id || rpPay.order_id !== orderDoc.orderId) return false;
            const existingWithPid = await Payment.findOne({
                paymentId: rpPay.id,
                _id: { $ne: orderDoc._id }
            }).lean();
            if (existingWithPid) return false;

            orderDoc.paymentId = rpPay.id;
            orderDoc.signatureVerified = true;
            orderDoc.status = 'PAID';
            orderDoc.paidAt = rpPay.created_at ? new Date(rpPay.created_at * 1000) : new Date();
            orderDoc.gatewayPayload = {
                method: rpPay.method || '',
                email: rpPay.email || orderDoc.gatewayPayload?.email || '',
                contact: rpPay.contact || orderDoc.gatewayPayload?.contact || '',
                status: rpPay.status || 'captured'
            };
            await orderDoc.save();
            updatedOrders++;
            return true;
        };

        // 4. Reconcile pending Payment orders STRICTLY by exact Razorpay order_id
        //    (never reuse a paymentId from another orderId even if AIU-IDs overlap)
        for (const orderDoc of pendingOrders) {
            const matchedRp = confirmedByOrderId.get(orderDoc.orderId);
            if (matchedRp) {
                const didUpdate = await markOrderDocPaid(orderDoc, matchedRp);
                if (didUpdate) {
                    updatedDetails.push({
                        type: 'order',
                        orderId: orderDoc.orderId,
                        paymentId: matchedRp.id,
                        universityName: orderDoc.universityName || ''
                    });
                }
            }
        }

        // 5. Reconcile unpaid Registration players by AIU-ID or mealOrderId ONLY for local DB orders (never touch Offline-pending unless covered by Step 6)
        const registrations = await Registration.find({ 'players.foodWilling': 'Yes' });
        for (const reg of registrations) {
            let regModified = false;
            for (const player of (reg.players || [])) {
                if (player.foodWilling !== 'Yes') continue;
                if (String(player.mealPaymentStatus || '').trim().toUpperCase() === 'PAID') continue;
                const mode = String(player.mealPaymentMode || '').trim().toLowerCase();
                if (mode === 'offline') continue;

                const playerAiuId = normalizeAiuId(player.aiuId);
                let matchedRp = null;
                if (player.mealOrderId && confirmedByOrderId.has(player.mealOrderId)) {
                    matchedRp = confirmedByOrderId.get(player.mealOrderId);
                } else if (playerAiuId && confirmedByAiuId.has(playerAiuId)) {
                    matchedRp = confirmedByAiuId.get(playerAiuId);
                }

                if (matchedRp && matchedRp.order_id && knownLocalOrderIds.has(matchedRp.order_id)) {
                    const matchedTime = matchedRp.created_at ? new Date(matchedRp.created_at * 1000) : null;
                    if (reg.createdAt && matchedTime && matchedTime.getTime() < new Date(reg.createdAt).getTime() - 60000) {
                        continue;
                    }

                    const appliedOrders = new Set([
                        ...(Array.isArray(player.mealOrderIds) ? player.mealOrderIds : []),
                        ...(player.mealOrderId ? [player.mealOrderId] : [])
                    ].filter(Boolean));
                    if (appliedOrders.has(matchedRp.order_id)) {
                        continue;
                    }

                    if (matchedRp.order_id) {
                        const existingOrder = await Payment.findOne({ orderId: matchedRp.order_id });
                        if (existingOrder && existingOrder.status !== 'PAID') {
                            await markOrderDocPaid(existingOrder, matchedRp);
                        }
                    }

                    // If this order carries per-player/coupon playersSummary (or the player already has Partial status),
                    // leave settlement to Step 6 (reconcilePaidPaymentDocsWithRegistrations) so Partial is never forced to Paid.
                    const localOrder = localOrderByOrderId.get(matchedRp.order_id);
                    const hasOrderPlayersSummary = Boolean(localOrder && Array.isArray(localOrder.playersSummary) && localOrder.playersSummary.length > 0);
                    const isPartialPlayer = String(player.mealPaymentStatus || '').trim().toUpperCase() === 'PARTIAL' ||
                        (Array.isArray(player.paidMealKeys) && player.paidMealKeys.length > 0);
                    if (hasOrderPlayersSummary || isPartialPlayer) {
                        continue;
                    }

                    player.mealPaymentMode = 'Online';
                    player.mealPaymentStatus = 'Paid';
                    player.mealPaidAt = matchedRp.created_at ? new Date(matchedRp.created_at * 1000) : new Date();
                    player.mealCollectedBy = adminActor;
                    if (matchedRp.order_id) {
                        player.mealOrderId = matchedRp.order_id;
                        player.mealOrderIds = Array.from(new Set([...appliedOrders, matchedRp.order_id]));
                    }
                    player.mealPaymentId = matchedRp.id;
                    regModified = true;
                    updatedPlayers++;

                    updatedDetails.push({
                        type: 'player',
                        playerName: player.playerName || '',
                        aiuId: player.aiuId || '',
                        universityName: reg.universityName || '',
                        orderId: matchedRp.order_id || '',
                        paymentId: matchedRp.id
                    });
                }
            }
            if (regModified) {
                await reg.save();
            }
        }

        // 6. Cross-check PAID Razorpay Payment docs against Registration & PlayerMapping
        const step6Result = await reconcilePaidPaymentDocsWithRegistrations({
            actor: adminActor,
            allowCreateMissingPlayer: true,
            minAgeMsForUnlinked: 0
        });
        updatedPlayers += step6Result.updatedPlayers;
        updatedDetails.push(...step6Result.updatedDetails);

        if (updatedOrders > 0 || updatedPlayers > 0) {
            try {
                const socket = require('../socket');
                if (socket && socket.getIO()) {
                    socket.getIO().emit('foodTokenUpdated');
                    socket.getIO().emit('universityUpdated');
                    socket.getIO().emit('playerMappingUpdated');
                }
            } catch (_) {
                // Socket may not be initialized
            }
        }

        const totalUpdated = updatedOrders + updatedPlayers;
        const message = totalUpdated > 0
            ? `Synced with Razorpay: ${updatedPlayers} pending player(s) and ${updatedOrders} order(s) confirmed and updated.`
            : 'Sync complete: No new confirmed Razorpay payments matched pending records.';

        return {
            success: true,
            checkedRazorpayPayments: allRpPayments.length,
            confirmedRazorpayPayments: confirmedCount,
            updatedOrders,
            updatedPlayers,
            details: updatedDetails,
            message
        };
    } finally {
        isRazorpaySyncRunning = false;
    }
};

exports.runRazorpayPendingSync = runRazorpayPendingSync;

/**
 * POST /api/payments/sync
 * Syncs pending Payment orders and pending Registration meal payments against Razorpay,
 * matching by orderId and Razorpay payment notes.aiuId.
 */
exports.syncPendingPayments = async (req, res) => {
    try {
        const adminActor = (req.user && (req.user.username || req.user.name)) || 'Razorpay Sync';
        const result = await runRazorpayPendingSync({ actor: adminActor, onlyIfPending: false });
        return res.status(200).json(result);
    } catch (error) {
        console.error('Error syncing pending payments with Razorpay:', error);
        return res.status(error.statusCode || 500).json({
            error: error.message || 'Failed to sync payments with Razorpay.'
        });
    }
};
