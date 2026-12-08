const crypto = require('crypto');
const mongoose = require('mongoose');
const MealsPayment = require('../models/MealsPayment');
const MealConfig = require('../models/MealConfig');
const EventMealCoupon = require('../models/EventMealCoupon');
const { generateSecureCode } = require('../models/FoodToken');
const { MEAL_TYPES } = require('../config/mealConfig');

const getRazorpayCredentials = () => ({
    keyId: String(process.env.RAZORPAY_KEY_ID || '').trim(),
    keySecret: String(process.env.RAZORPAY_KEY_SECRET || '').trim()
});

const getBasicAuthHeader = (keyId, keySecret) => {
    const token = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    return `Basic ${token}`;
};

const normalizeMobile = (raw) => {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
    if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
    return digits;
};

const isValidMobile10 = (mobile) => /^[6-9]\d{9}$/.test(String(mobile || ''));

const normalizeAssignedAdmins = (arr) => (
    Array.isArray(arr)
        ? Array.from(new Set(arr.map(v => String(v || '').trim()).filter(Boolean)))
        : []
);

const canAdminAccessMealConfig = (cfg, user) => {
    const role = String(user?.role || '').trim().toLowerCase();
    if (role !== 'admin') return true;
    const assigned = normalizeAssignedAdmins(cfg?.assignedAdmins);
    if (assigned.length === 0) return true;
    const userIdStr = String(user?.id || user?._id || '').trim();
    const usernameStr = String(user?.username || '').trim();
    return Boolean((userIdStr && assigned.includes(userIdStr)) || (usernameStr && assigned.includes(usernameStr)));
};

const isMealAllowedInConfig = (cfg, mealDate, mealType) => {
    if (!cfg || !mealDate || !mealType || !MEAL_TYPES.includes(mealType)) return false;
    if (mealDate < cfg.startDate || mealDate > cfg.endDate) return false;
    const key = mealType.toLowerCase();
    if (mealDate === cfg.startDate && cfg.startDateMeals?.[key] === false) return false;
    if (mealDate === cfg.endDate && cfg.endDateMeals?.[key] === false) return false;
    return true;
};

const normalizeMealPrices = (rawPrices = {}) => ({
    breakfast: Math.max(0, Number(rawPrices?.breakfast ?? 50) || 0),
    lunch: Math.max(0, Number(rawPrices?.lunch ?? 100) || 0),
    dinner: Math.max(0, Number(rawPrices?.dinner ?? 100) || 0)
});

const buildEventCouponPrintPayload = (doc) => ({
    code: doc.code,
    name: doc.participantName,
    identifier: doc.mobileNo || doc.organization || doc.eventName,
    teamOrSport: doc.organization || doc.eventName,
    block: '',
    room: '',
    mealType: doc.mealType,
    mealDate: doc.mealDate,
    eventName: doc.eventName,
    issuedAt: doc.issuedAt
});

const emitFoodTokenUpdate = () => {
    try {
        const socket = require('../socket');
        if (socket && socket.getIO()) {
            socket.getIO().emit('foodTokenUpdated');
        }
    } catch (_) {
        // Socket may not be initialized
    }
};

/**
 * GET /api/meals-payments/status?mealConfigId=...&mobileNo=...
 * Returns already-paid meal keys and payment history for a student's unique mobile number.
 */
exports.getPaidStatusByMobile = async (req, res) => {
    try {
        const { mealConfigId = '', mobileNo = '' } = req.query || {};
        if (!mealConfigId || !mongoose.Types.ObjectId.isValid(mealConfigId)) {
            return res.status(400).json({ error: 'Valid mealConfigId is required.' });
        }

        const cleanMobile = normalizeMobile(mobileNo);
        if (!isValidMobile10(cleanMobile)) {
            return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
        }

        const cfg = await MealConfig.findById(mealConfigId).lean();
        if (!cfg) {
            return res.status(404).json({ error: 'Selected Meal Config not found.' });
        }
        if (!canAdminAccessMealConfig(cfg, req.user)) {
            return res.status(403).json({ error: 'You are not assigned to this Meal Config.' });
        }

        const paidDocs = await MealsPayment.find({
            mealConfigId: cfg._id,
            mobileNo: cleanMobile,
            status: 'PAID'
        })
            .sort({ paidAt: -1, createdAt: -1 })
            .lean();

        const paidKeySet = new Set();
        let latestParticipantName = '';
        let latestOrganization = '';
        for (const doc of paidDocs) {
            if (!latestParticipantName && doc.participantName) latestParticipantName = doc.participantName;
            if (!latestOrganization && doc.organization) latestOrganization = doc.organization;
            for (const key of (doc.paidMealKeys || [])) {
                if (key) paidKeySet.add(key);
            }
        }

        const coupons = await EventMealCoupon.find({
            mealConfigId: cfg._id,
            mobileNo: cleanMobile,
            status: { $ne: 'CANCELLED' }
        })
            .sort({ mealDate: 1, createdAt: -1 })
            .lean();

        return res.status(200).json({
            success: true,
            mobileNo: cleanMobile,
            paidMealKeys: Array.from(paidKeySet),
            participantName: latestParticipantName,
            organization: latestOrganization,
            payments: paidDocs,
            coupons
        });
    } catch (error) {
        console.error('Error in getPaidStatusByMobile:', error);
        return res.status(500).json({ error: 'Failed to check meal payment status.' });
    }
};

/**
 * GET /api/meals-payments/list?mealConfigId=...
 * Lists paid MealsPayment transactions for the selected (or assigned) MealConfigs.
 */
exports.getMealsPaymentsList = async (req, res) => {
    try {
        const { mealConfigId = '' } = req.query || {};
        const allConfigs = await MealConfig.find({}).lean();
        const visibleConfigs = allConfigs.filter(cfg => canAdminAccessMealConfig(cfg, req.user));
        const visibleIds = visibleConfigs.map(c => c._id);

        if (visibleIds.length === 0) {
            return res.status(200).json({
                success: true,
                payments: [],
                stats: { totalTransactions: 0, totalCollected: 0, totalMealsPaid: 0 }
            });
        }

        const filter = { status: 'PAID' };
        if (mealConfigId && mongoose.Types.ObjectId.isValid(mealConfigId)) {
            const allowed = visibleIds.some(id => String(id) === String(mealConfigId));
            if (!allowed) {
                return res.status(403).json({ error: 'You are not assigned to this Meal Config.' });
            }
            filter.mealConfigId = mealConfigId;
        } else {
            filter.mealConfigId = { $in: visibleIds };
        }

        const payments = await MealsPayment.find(filter)
            .sort({ paidAt: -1, createdAt: -1 })
            .limit(500)
            .lean();

        let totalCollected = 0;
        let totalMealsPaid = 0;
        for (const p of payments) {
            totalCollected += Number(p.amount || 0);
            totalMealsPaid += Array.isArray(p.paidMealKeys) ? p.paidMealKeys.length : 0;
        }

        return res.status(200).json({
            success: true,
            payments,
            stats: {
                totalTransactions: payments.length,
                totalCollected,
                totalMealsPaid
            }
        });
    } catch (error) {
        console.error('Error in getMealsPaymentsList:', error);
        return res.status(500).json({ error: 'Failed to load meals payment history.' });
    }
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
        console.error(`Failed to auto-capture MealsPayment ${rpPayment.id}:`, err.message);
    }
    return rpPayment;
};

/**
 * POST /api/meals-payments/sync
 * Reconciles pending (CREATED / FAILED) MealsPayment orders against Razorpay Orders API.
 * Auto-captures authorized payments, marks PAID, and issues EventMealCoupon records.
 */
exports.syncPendingMealsPayments = async (req, res) => {
    try {
        const { keyId, keySecret } = getRazorpayCredentials();
        if (!keyId || !keySecret) {
            return res.status(503).json({ error: 'Payment gateway is not configured on the server.' });
        }

        const { mealConfigId = '' } = req.body || {};
        const allConfigs = await MealConfig.find({}).lean();
        const visibleConfigs = allConfigs.filter(cfg => canAdminAccessMealConfig(cfg, req.user));
        const visibleIds = visibleConfigs.map(c => c._id);

        if (visibleIds.length === 0) {
            return res.status(200).json({
                success: true,
                checkedOrders: 0,
                updatedOrders: 0,
                issuedCoupons: 0,
                message: 'No assigned Meal Configs found.'
            });
        }

        const pendingFilter = {
            gateway: 'RAZORPAY',
            status: { $ne: 'PAID' }
        };
        if (mealConfigId && mongoose.Types.ObjectId.isValid(mealConfigId)) {
            const allowed = visibleIds.some(id => String(id) === String(mealConfigId));
            if (!allowed) {
                return res.status(403).json({ error: 'You are not assigned to this Meal Config.' });
            }
            pendingFilter.mealConfigId = mealConfigId;
        } else {
            pendingFilter.mealConfigId = { $in: visibleIds };
        }

        const pendingOrders = await MealsPayment.find(pendingFilter).sort({ createdAt: -1 }).limit(100);
        if (pendingOrders.length === 0) {
            return res.status(200).json({
                success: true,
                checkedOrders: 0,
                updatedOrders: 0,
                issuedCoupons: 0,
                message: 'No pending Razorpay meals payments found.'
            });
        }

        const authHeader = getBasicAuthHeader(keyId, keySecret);
        const adminName = (req.user && (req.user.username || req.user.name)) || 'Razorpay Sync';
        let updatedOrders = 0;
        let issuedCoupons = 0;
        const syncedOrders = [];

        for (const orderDoc of pendingOrders) {
            if (!orderDoc.orderId) continue;
            try {
                const ordPayRes = await fetch(
                    `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderDoc.orderId)}/payments`,
                    { method: 'GET', headers: { Authorization: authHeader } }
                );
                if (!ordPayRes.ok) continue;
                const ordPayData = await ordPayRes.json();
                const items = Array.isArray(ordPayData?.items) ? ordPayData.items : [];

                let confirmedRp = null;
                for (const rawPay of items) {
                    if (!rawPay || (rawPay.status !== 'captured' && rawPay.status !== 'authorized')) continue;
                    const resolved = await captureIfAuthorized(rawPay, authHeader);
                    if (resolved.status === 'captured' && Number(resolved.amount) >= Number(orderDoc.amountPaise)) {
                        confirmedRp = resolved;
                        break;
                    }
                }

                if (!confirmedRp) continue;

                // Ensure no duplicate paid keys exist for this mobileNo
                const conflict = await MealsPayment.findOne({
                    _id: { $ne: orderDoc._id },
                    mealConfigId: orderDoc.mealConfigId,
                    mobileNo: orderDoc.mobileNo,
                    status: 'PAID',
                    paidMealKeys: { $in: orderDoc.paidMealKeys || [] }
                }).lean();
                if (conflict) continue;

                const createdCoupons = [];
                for (const sel of (orderDoc.selections || [])) {
                    let code = generateSecureCode(10);
                    let exists = await EventMealCoupon.exists({ code });
                    let attempts = 0;
                    while (exists && attempts < 5) {
                        code = generateSecureCode(10);
                        exists = await EventMealCoupon.exists({ code });
                        attempts++;
                    }
                    const couponDoc = await EventMealCoupon.create({
                        code,
                        mealConfigId: orderDoc.mealConfigId,
                        eventName: orderDoc.eventName || 'Event Meals',
                        participantName: orderDoc.participantName || `Student ${orderDoc.mobileNo}`,
                        mobileNo: orderDoc.mobileNo,
                        organization: orderDoc.organization || '',
                        mealDate: sel.mealDate,
                        mealType: sel.mealType,
                        price: Number(sel.price || 0),
                        status: 'ISSUED',
                        issuedBy: adminName,
                        issuedAt: new Date()
                    });
                    createdCoupons.push(couponDoc);
                }

                orderDoc.paymentId = confirmedRp.id;
                orderDoc.signatureVerified = true;
                orderDoc.status = 'PAID';
                orderDoc.confirmedVia = 'SYNC';
                orderDoc.syncedAt = new Date();
                orderDoc.syncedBy = adminName;
                orderDoc.paidAt = confirmedRp.created_at ? new Date(confirmedRp.created_at * 1000) : new Date();
                orderDoc.issuedCouponCodes = createdCoupons.map(c => c.code);
                orderDoc.gatewayPayload = {
                    method: confirmedRp.method || '',
                    email: confirmedRp.email || orderDoc.gatewayPayload?.email || '',
                    contact: confirmedRp.contact || orderDoc.gatewayPayload?.contact || '',
                    status: confirmedRp.status
                };
                await orderDoc.save();

                updatedOrders++;
                issuedCoupons += createdCoupons.length;
                syncedOrders.push({
                    orderId: orderDoc.orderId,
                    paymentId: orderDoc.paymentId,
                    mobileNo: orderDoc.mobileNo,
                    participantName: orderDoc.participantName,
                    amount: orderDoc.amount
                });
            } catch (err) {
                console.error(`Error syncing MealsPayment order ${orderDoc.orderId}:`, err.message);
            }
        }

        if (updatedOrders > 0) {
            emitFoodTokenUpdate();
        }

        const message = updatedOrders > 0
            ? `Synced with Razorpay: ${updatedOrders} pending order(s) confirmed and ${issuedCoupons} coupon(s) issued.`
            : `Checked ${pendingOrders.length} pending order(s): No new Razorpay captures found.`;

        return res.status(200).json({
            success: true,
            checkedOrders: pendingOrders.length,
            updatedOrders,
            issuedCoupons,
            syncedOrders,
            message
        });
    } catch (error) {
        console.error('Error in syncPendingMealsPayments:', error);
        return res.status(500).json({ error: 'Failed to sync pending meals payments.' });
    }
};

/**
 * POST /api/meals-payments/create-order
 * Creates a secure Razorpay order for unpaid meal options selected for a student's unique mobile number.
 */
exports.createMealsPaymentOrder = async (req, res) => {
    try {
        const { keyId, keySecret } = getRazorpayCredentials();
        if (!keyId || !keySecret) {
            return res.status(503).json({ error: 'Payment gateway is not configured on the server.' });
        }

        const {
            mealConfigId,
            mobileNo = '',
            participantName = '',
            organization = '',
            selections = []
        } = req.body || {};

        if (!mealConfigId || !mongoose.Types.ObjectId.isValid(mealConfigId)) {
            return res.status(400).json({ error: 'Valid mealConfigId is required.' });
        }

        const cleanMobile = normalizeMobile(mobileNo);
        if (!isValidMobile10(cleanMobile)) {
            return res.status(400).json({ error: 'Please enter a valid 10-digit student mobile number.' });
        }

        const cfg = await MealConfig.findById(mealConfigId).lean();
        if (!cfg) {
            return res.status(404).json({ error: 'Selected Meal Config not found.' });
        }
        if (!canAdminAccessMealConfig(cfg, req.user)) {
            return res.status(403).json({ error: 'You are not assigned to this Meal Config.' });
        }

        const validSelections = (Array.isArray(selections) ? selections : [])
            .filter(s => s && s.mealDate && s.mealType && isMealAllowedInConfig(cfg, String(s.mealDate).trim(), s.mealType));

        if (validSelections.length === 0) {
            return res.status(400).json({ error: 'Please select at least one valid meal option to pay.' });
        }

        // Deduplicate selections
        const uniqueSelMap = new Map();
        for (const s of validSelections) {
            const d = String(s.mealDate).trim();
            const k = `${d}_${s.mealType}`;
            if (!uniqueSelMap.has(k)) {
                uniqueSelMap.set(k, { mealDate: d, mealType: s.mealType });
            }
        }
        const uniqueSelections = Array.from(uniqueSelMap.values());
        const requestedKeys = uniqueSelections.map(s => `${s.mealDate}_${s.mealType}`);

        // Enforce one-time payment per meal option for this (mealConfigId, mobileNo)
        const existingPaidDocs = await MealsPayment.find({
            mealConfigId: cfg._id,
            mobileNo: cleanMobile,
            status: 'PAID'
        })
            .select('paidMealKeys')
            .lean();

        const alreadyPaidKeys = new Set();
        for (const doc of existingPaidDocs) {
            for (const k of (doc.paidMealKeys || [])) {
                alreadyPaidKeys.add(k);
            }
        }

        const duplicateKeys = requestedKeys.filter(k => alreadyPaidKeys.has(k));
        if (duplicateKeys.length > 0) {
            return res.status(409).json({
                error: `Payment already completed for: ${duplicateKeys.join(', ')}. You can only pay once per meal option.`,
                alreadyPaidKeys: Array.from(alreadyPaidKeys)
            });
        }

        // Compute authoritative amount from MealConfig.mealPrices
        const prices = normalizeMealPrices(cfg.mealPrices);
        let totalAmount = 0;
        const pricedSelections = uniqueSelections.map(sel => {
            const unitPrice = Number(prices[sel.mealType.toLowerCase()] ?? 0);
            totalAmount += unitPrice;
            return {
                mealDate: sel.mealDate,
                mealType: sel.mealType,
                price: unitPrice
            };
        });

        if (totalAmount <= 0) {
            return res.status(400).json({ error: 'Total payable amount must be greater than ₹0.' });
        }

        const amountPaise = Math.round(totalAmount * 100);
        const cleanName = String(participantName || '').trim() || `Student ${cleanMobile}`;
        const cleanOrg = String(organization || '').trim();
        const receipt = `mfc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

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
                    module: 'meals_payment',
                    eventName: String(cfg.eventName || '').slice(0, 100),
                    mobileNo: cleanMobile,
                    participantName: cleanName.slice(0, 100),
                    mealKeys: requestedKeys.join(', ').slice(0, 250)
                }
            })
        });

        const rpData = await rpResponse.json();
        if (!rpResponse.ok || !rpData?.id) {
            console.error('Razorpay order creation failed (MealsPayment):', rpData);
            return res.status(502).json({
                error: rpData?.error?.description || 'Failed to initiate payment order with Razorpay.'
            });
        }

        const adminName = (req.user && (req.user.username || req.user.name)) || 'Admin';
        await MealsPayment.create({
            orderId: rpData.id,
            mealConfigId: cfg._id,
            eventName: cfg.eventName || '',
            mobileNo: cleanMobile,
            participantName: cleanName,
            organization: cleanOrg,
            paidMealKeys: requestedKeys,
            selections: pricedSelections,
            amount: totalAmount,
            amountPaise,
            currency: rpData.currency || 'INR',
            status: 'CREATED',
            gateway: 'RAZORPAY',
            gatewayPayload: {
                contact: cleanMobile,
                status: rpData.status || 'created'
            },
            createdBy: adminName
        });

        return res.status(201).json({
            orderId: rpData.id,
            amountPaise,
            currency: rpData.currency || 'INR',
            keyId,
            amount: totalAmount,
            eventName: cfg.eventName || '',
            mobileNo: cleanMobile,
            participantName: cleanName,
            paidMealKeys: requestedKeys
        });
    } catch (error) {
        console.error('Error in createMealsPaymentOrder:', error);
        return res.status(500).json({ error: 'Unable to create meals payment order. Please try again.' });
    }
};

/**
 * POST /api/meals-payments/verify
 * Verifies Razorpay HMAC signature + captures payment via Razorpay API,
 * marks MealsPayment PAID, and issues EventMealCoupon records.
 */
exports.verifyMealsPayment = async (req, res) => {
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

        const paymentDoc = await MealsPayment.findOne({ orderId: String(razorpay_order_id).trim() });
        if (!paymentDoc) {
            return res.status(404).json({ error: 'Meals payment order not found.' });
        }

        // Idempotent return if already verified & paid
        if (paymentDoc.status === 'PAID' && paymentDoc.signatureVerified) {
            const existingCoupons = await EventMealCoupon.find({
                code: { $in: paymentDoc.issuedCouponCodes || [] }
            }).lean();
            return res.status(200).json({
                verified: true,
                orderId: paymentDoc.orderId,
                paymentId: paymentDoc.paymentId,
                amount: paymentDoc.amount,
                paidMealKeys: paymentDoc.paidMealKeys,
                coupons: existingCoupons,
                printPayloads: existingCoupons.map(buildEventCouponPrintPayload)
            });
        }

        // Constant-time HMAC-SHA256 verification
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
            headers: { Authorization: getBasicAuthHeader(keyId, keySecret) }
        });
        let rpPayment = await rpPayRes.json();

        if (!rpPayRes.ok || !rpPayment?.id) {
            return res.status(502).json({ error: 'Unable to verify payment status with Razorpay.' });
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

        // Re-check for race condition: ensure none of these meal keys were already paid by another order
        const conflictingPaid = await MealsPayment.findOne({
            _id: { $ne: paymentDoc._id },
            mealConfigId: paymentDoc.mealConfigId,
            mobileNo: paymentDoc.mobileNo,
            status: 'PAID',
            paidMealKeys: { $in: paymentDoc.paidMealKeys || [] }
        }).lean();

        if (conflictingPaid) {
            paymentDoc.status = 'FAILED';
            await paymentDoc.save();
            return res.status(409).json({
                error: 'Duplicate payment detected: some meal options were already paid for this mobile number.'
            });
        }

        // Issue EventMealCoupon records for each paid selection
        const adminName = (req.user && (req.user.username || req.user.name)) || paymentDoc.createdBy || 'Admin';
        const createdCoupons = [];
        for (const sel of (paymentDoc.selections || [])) {
            let code = generateSecureCode(10);
            let exists = await EventMealCoupon.exists({ code });
            let attempts = 0;
            while (exists && attempts < 5) {
                code = generateSecureCode(10);
                exists = await EventMealCoupon.exists({ code });
                attempts++;
            }

            const couponDoc = await EventMealCoupon.create({
                code,
                mealConfigId: paymentDoc.mealConfigId,
                eventName: paymentDoc.eventName || 'Event Meals',
                participantName: paymentDoc.participantName || `Student ${paymentDoc.mobileNo}`,
                mobileNo: paymentDoc.mobileNo,
                organization: paymentDoc.organization || '',
                mealDate: sel.mealDate,
                mealType: sel.mealType,
                price: Number(sel.price || 0),
                status: 'ISSUED',
                issuedBy: adminName,
                issuedAt: new Date()
            });
            createdCoupons.push(couponDoc);
        }

        paymentDoc.paymentId = razorpay_payment_id;
        paymentDoc.signatureVerified = true;
        paymentDoc.status = 'PAID';
        paymentDoc.paidAt = new Date();
        paymentDoc.issuedCouponCodes = createdCoupons.map(c => c.code);
        paymentDoc.gatewayPayload = {
            method: rpPayment.method || '',
            email: rpPayment.email || paymentDoc.gatewayPayload?.email || '',
            contact: rpPayment.contact || paymentDoc.gatewayPayload?.contact || '',
            status: rpPayment.status
        };
        await paymentDoc.save();

        emitFoodTokenUpdate();

        return res.status(200).json({
            verified: true,
            paymentDocId: paymentDoc._id,
            orderId: paymentDoc.orderId,
            paymentId: paymentDoc.paymentId,
            amount: paymentDoc.amount,
            paidMealKeys: paymentDoc.paidMealKeys,
            coupons: createdCoupons,
            printPayloads: createdCoupons.map(buildEventCouponPrintPayload)
        });
    } catch (error) {
        console.error('Error in verifyMealsPayment:', error);
        return res.status(500).json({ error: 'Meals payment verification failed. Please contact support if deducted.' });
    }
};

/**
 * POST /api/meals-payments/:id/mark-printed
 * Marks a paid MealsPayment transaction's coupons as printed (tracks count, timestamp, admin).
 */
exports.markCouponsPrinted = async (req, res) => {
    try {
        const { id } = req.params;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Valid payment ID is required.' });
        }

        const doc = await MealsPayment.findById(id);
        if (!doc) {
            return res.status(404).json({ error: 'Meals payment record not found.' });
        }

        const cfg = await MealConfig.findById(doc.mealConfigId).lean();
        if (cfg && !canAdminAccessMealConfig(cfg, req.user)) {
            return res.status(403).json({ error: 'You are not assigned to this Meal Config.' });
        }

        const adminName = (req.user && (req.user.username || req.user.name)) || 'Admin';
        doc.printed = true;
        doc.printedAt = new Date();
        doc.printedBy = adminName;
        doc.printCount = (Number(doc.printCount) || 0) + 1;
        await doc.save();

        return res.status(200).json({
            success: true,
            payment: doc
        });
    } catch (error) {
        console.error('Error in markCouponsPrinted:', error);
        return res.status(500).json({ error: 'Failed to update coupon print status.' });
    }
};

/**
 * GET /api/meals-payments/report
 * Returns filtered student meals coupon records & summary for Meals Report page & Excel export.
 */
exports.getMealsReport = async (req, res) => {
    try {
        const {
            mealConfigId = '',
            mealDate = '',
            fromDate = '',
            toDate = '',
            mealType = 'ALL',
            search = ''
        } = req.query || {};

        const allConfigs = await MealConfig.find({}).lean();
        const visibleConfigs = allConfigs.filter(cfg => canAdminAccessMealConfig(cfg, req.user));
        const visibleIds = visibleConfigs.map(c => c._id);

        if (visibleIds.length === 0) {
            return res.status(200).json({
                success: true,
                records: [],
                summary: {
                    totalRecords: 0,
                    totalAmount: 0,
                    breakfastCount: 0,
                    breakfastAmount: 0,
                    lunchCount: 0,
                    lunchAmount: 0,
                    dinnerCount: 0,
                    dinnerAmount: 0,
                    issuedCount: 0,
                    redeemedCount: 0
                }
            });
        }

        const filter = { status: { $ne: 'CANCELLED' } };
        if (mealConfigId && mealConfigId !== 'ALL' && mongoose.Types.ObjectId.isValid(mealConfigId)) {
            const allowed = visibleIds.some(id => String(id) === String(mealConfigId));
            if (!allowed) {
                return res.status(403).json({ error: 'You are not assigned to this Meal Config.' });
            }
            filter.mealConfigId = mealConfigId;
        } else {
            filter.mealConfigId = { $in: visibleIds };
        }

        if (mealDate) {
            filter.mealDate = String(mealDate).trim();
        } else if (fromDate || toDate) {
            filter.mealDate = {};
            if (fromDate) filter.mealDate.$gte = String(fromDate).trim();
            if (toDate) filter.mealDate.$lte = String(toDate).trim();
        }

        if (mealType && mealType !== 'ALL' && MEAL_TYPES.includes(mealType)) {
            filter.mealType = mealType;
        }

        const cleanSearch = String(search || '').trim();
        if (cleanSearch) {
            const escaped = cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(escaped, 'i');
            filter.$or = [
                { mobileNo: regex },
                { participantName: regex },
                { organization: regex },
                { code: regex }
            ];
        }

        const coupons = await EventMealCoupon.find(filter)
            .sort({ mealDate: -1, createdAt: -1 })
            .limit(2000)
            .lean();

        const codes = coupons.map(c => c.code).filter(Boolean);
        const paymentByCode = new Map();
        if (codes.length > 0) {
            const paidDocs = await MealsPayment.find({
                status: 'PAID',
                issuedCouponCodes: { $in: codes }
            })
                .select('orderId paymentId issuedCouponCodes printed paidAt')
                .lean();
            for (const pd of paidDocs) {
                for (const c of (pd.issuedCouponCodes || [])) {
                    paymentByCode.set(c, pd);
                }
            }
        }

        const summary = {
            totalRecords: 0,
            totalAmount: 0,
            breakfastCount: 0,
            breakfastAmount: 0,
            lunchCount: 0,
            lunchAmount: 0,
            dinnerCount: 0,
            dinnerAmount: 0,
            issuedCount: 0,
            redeemedCount: 0
        };

        const records = coupons.map(c => {
            const pay = paymentByCode.get(c.code);
            const amt = Number(c.price || 0);
            summary.totalRecords++;
            summary.totalAmount += amt;
            if (c.status === 'REDEEMED') summary.redeemedCount++;
            else summary.issuedCount++;

            if (c.mealType === 'Breakfast') {
                summary.breakfastCount++;
                summary.breakfastAmount += amt;
            } else if (c.mealType === 'Lunch') {
                summary.lunchCount++;
                summary.lunchAmount += amt;
            } else if (c.mealType === 'Dinner') {
                summary.dinnerCount++;
                summary.dinnerAmount += amt;
            }

            return {
                _id: c._id,
                code: c.code,
                eventName: c.eventName || '',
                participantName: c.participantName || '',
                mobileNo: c.mobileNo || '',
                organization: c.organization || '',
                mealDate: c.mealDate,
                mealType: c.mealType,
                price: amt,
                status: c.status,
                issuedBy: c.issuedBy || '',
                issuedAt: c.issuedAt || c.createdAt,
                redeemedAt: c.redeemedAt || null,
                orderId: pay?.orderId || '',
                paymentId: pay?.paymentId || '',
                printed: Boolean(pay?.printed)
            };
        });

        return res.status(200).json({
            success: true,
            records,
            summary
        });
    } catch (error) {
        console.error('Error in getMealsReport:', error);
        return res.status(500).json({ error: 'Failed to load meals report.' });
    }
};
