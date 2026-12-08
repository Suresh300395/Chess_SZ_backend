const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Payment = require('../models/Payment');
const Registration = require('../models/Registration');
const User = require('../models/User');
const CautionDeposit = require('../models/CautionDeposit');
const { FoodToken } = require('../models/FoodToken');
const paymentController = require('../controllers/paymentController');
const foodTokenController = require('../controllers/foodTokenController');
const authController = require('../controllers/authController');

const createChainableQuery = (result) => {
    const query = {
        sort: () => query,
        select: () => query,
        lean: async () => result,
        then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
        catch: (reject) => Promise.resolve(result).catch(reject)
    };
    return query;
};

const createMockRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (data) => {
        res.body = data;
        return res;
    };
    return res;
};

describe('Payment -> FoodTokens synchronization', () => {
    const originals = {
        paymentFind: Payment.find,
        paymentFindOne: Payment.findOne,
        regFind: Registration.find,
        regFindById: Registration.findById,
        regFindOne: Registration.findOne,
        userFindById: User.findById,
        cautionFind: CautionDeposit.find,
        tokenFind: FoodToken.find,
        tokenAggregate: FoodToken.aggregate,
        tokenExists: FoodToken.exists,
        tokenCreate: FoodToken.create,
        tokenUpdateOne: FoodToken.updateOne,
        fetch: global.fetch,
        rpKeyId: process.env.RAZORPAY_KEY_ID,
        rpKeySecret: process.env.RAZORPAY_KEY_SECRET,
        paymentTesting: process.env.PAYMENT_TESTING
    };

    beforeEach(() => {
        Payment.find = originals.paymentFind;
        Payment.findOne = originals.paymentFindOne;
        Registration.find = () => createChainableQuery([]);
        Registration.findById = originals.regFindById;
        Registration.findOne = originals.regFindOne;
        User.findById = originals.userFindById;
        CautionDeposit.find = originals.cautionFind;
        FoodToken.find = originals.tokenFind;
        FoodToken.aggregate = originals.tokenAggregate;
        FoodToken.exists = originals.tokenExists;
        FoodToken.create = originals.tokenCreate;
        FoodToken.updateOne = originals.tokenUpdateOne;
        global.fetch = originals.fetch;
    });

    afterEach(() => {
        Payment.find = originals.paymentFind;
        Payment.findOne = originals.paymentFindOne;
        Registration.find = originals.regFind;
        Registration.findById = originals.regFindById;
        Registration.findOne = originals.regFindOne;
        User.findById = originals.userFindById;
        CautionDeposit.find = originals.cautionFind;
        FoodToken.find = originals.tokenFind;
        FoodToken.aggregate = originals.tokenAggregate;
        FoodToken.exists = originals.tokenExists;
        FoodToken.create = originals.tokenCreate;
        FoodToken.updateOne = originals.tokenUpdateOne;
        global.fetch = originals.fetch;
        process.env.RAZORPAY_KEY_ID = originals.rpKeyId;
        process.env.RAZORPAY_KEY_SECRET = originals.rpKeySecret;
        if (originals.paymentTesting === undefined) {
            delete process.env.PAYMENT_TESTING;
        } else {
            process.env.PAYMENT_TESTING = originals.paymentTesting;
        }
    });

    test('reconcilePaidPaymentDocsWithRegistrations updates Offline/Pending players covered by a linked PAID Razorpay order while preserving already Paid Offline players', async () => {
        const regId = new mongoose.Types.ObjectId();
        let regSaved = false;

        const regDoc = {
            _id: regId,
            universityName: 'Bengaluru North University (BNU)',
            players: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'Mohammed Saheem Saeed',
                    aiuId: 'AIU-26-05-0040161',
                    mobileNo: '8825605857',
                    foodWilling: 'Yes',
                    mealTotalAmount: 1250,
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Pending',
                    mealPaidAt: null,
                    mealCollectedBy: ''
                },
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'Desk Paid Player',
                    aiuId: 'AIU-26-05-0099999',
                    mobileNo: '9999988888',
                    foodWilling: 'Yes',
                    mealTotalAmount: 1250,
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Paid',
                    mealPaidAt: new Date('2026-12-01T09:00:00Z'),
                    mealCollectedBy: 'hosteladmin'
                }
            ],
            save: async () => {
                regSaved = true;
                return regDoc;
            }
        };

        const paidAt = new Date('2026-12-01T10:28:00Z');
        const paidOrderDoc = {
            orderId: 'order_U6erZHAqudnuay',
            paymentId: 'pay_U6etEOBo9zP5Ol',
            status: 'PAID',
            gateway: 'RAZORPAY',
            registrationId: regId,
            universityName: 'Bengaluru North University (BNU)',
            paidAt,
            playersSummary: [
                {
                    playerName: 'Mohammed Saheem Saeed',
                    aiuId: 'AIU-26-05-0040161',
                    mobileNo: '8825605857',
                    actualAmount: 1250
                },
                {
                    playerName: 'Desk Paid Player',
                    aiuId: 'AIU-26-05-0099999',
                    mobileNo: '9999988888',
                    actualAmount: 1250
                }
            ],
            save: async () => paidOrderDoc
        };

        Payment.find = () => createChainableQuery([paidOrderDoc]);
        Registration.findById = async (id) => (String(id) === String(regId) ? regDoc : null);

        const result = await paymentController.reconcilePaidPaymentDocsWithRegistrations({
            actor: 'Razorpay Online',
            allowCreateMissingPlayer: false,
            minAgeMsForUnlinked: 0
        });

        assert.equal(regSaved, true);
        assert.equal(result.updatedPlayers, 1);

        // Pending offline player is now synced to Online / Paid
        assert.equal(regDoc.players[0].mealPaymentMode, 'Online');
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Paid');
        assert.equal(regDoc.players[0].mealOrderId, 'order_U6erZHAqudnuay');
        assert.equal(regDoc.players[0].mealPaymentId, 'pay_U6etEOBo9zP5Ol');
        assert.equal(regDoc.players[0].mealCollectedBy, 'Razorpay Online');

        // Already-paid offline desk player remains untouched
        assert.equal(regDoc.players[1].mealPaymentMode, 'Offline');
        assert.equal(regDoc.players[1].mealPaymentStatus, 'Paid');
        assert.equal(regDoc.players[1].mealCollectedBy, 'hosteladmin');
    });

    test('foodTokenController.getPeople resolves unpaid players to Online/Paid when a matching recent PAID Payment doc exists', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();

        const regLean = {
            _id: regId,
            universityName: 'Bengaluru North University (BNU)',
            players: [
                {
                    _id: playerId,
                    playerName: 'SYED ALI',
                    aiuId: 'AIU-26-06-0040339',
                    mobileNo: '9353093341',
                    foodWilling: 'Yes',
                    mealTotalAmount: 1250,
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Pending',
                    arrivalDate: '2026-12-01',
                    departureDate: '2026-12-05',
                    mealPlan: []
                }
            ],
            coaches: []
        };

        const recentPaidOrder = {
            orderId: 'order_RecentPaid123',
            paymentId: 'pay_RecentPaid123',
            status: 'PAID',
            gateway: 'RAZORPAY',
            registrationId: null, // Within 60s window before linking
            universityName: 'Bengaluru North University (BNU)',
            paidAt: new Date(),
            playersSummary: [
                {
                    playerName: 'SYED ALI',
                    aiuId: 'AIU-26-06-0040339',
                    mobileNo: '9353093341',
                    actualAmount: 1250
                }
            ]
        };

        // First call from reconcilePaidPaymentDocsWithRegistrations returns [], or recentPaidOrder (skipped by 60s guard),
        // second call from getPeople resolves in memory for immediate display.
        Payment.find = () => createChainableQuery([recentPaidOrder]);
        Registration.find = () => createChainableQuery([regLean]);
        FoodToken.find = () => createChainableQuery([]);

        const req = { query: {} };
        const res = createMockRes();
        await foodTokenController.getPeople(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.people.length, 1);
        assert.equal(res.body.people[0].mealPaymentMode, 'Online');
        assert.equal(res.body.people[0].mealPaymentStatus, 'Paid');
        assert.equal(res.body.people[0].mealCollectedBy, 'Razorpay Online');
    });

    test('confirmPayment supports day/coupon-based partial payments and marks Paid only when full stay amount is covered', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();

        const regDoc = {
            _id: regId,
            universityName: 'Bengaluru North University (BNU)',
            players: [
                {
                    _id: playerId,
                    playerName: 'Mohammed Saheem Saeed',
                    aiuId: 'AIU-26-05-0040161',
                    mobileNo: '8825605857',
                    foodWilling: 'Yes',
                    mealTotalAmount: 1250,
                    mealPaidAmount: 0,
                    paidMealKeys: [],
                    mealOrderIds: [],
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Pending',
                    arrivalDate: '2026-12-01',
                    departureDate: '2026-12-05',
                    mealPlan: []
                }
            ],
            save: async () => regDoc
        };

        Registration.findById = async (id) => (String(id) === String(regId) ? regDoc : null);

        // Pay Day 1 only (Breakfast ₹50 + Lunch ₹100 + Dinner ₹100 = ₹250)
        const resDay1 = createMockRes();
        await foodTokenController.confirmPayment({
            user: { username: 'desk_admin' },
            body: {
                registrationId: String(regId),
                personRefs: [String(playerId)],
                paymentMode: 'Offline',
                selectionsByPerson: {
                    [String(playerId)]: [
                        { mealDate: '2026-12-01', mealType: 'Breakfast' },
                        { mealDate: '2026-12-01', mealType: 'Lunch' },
                        { mealDate: '2026-12-01', mealType: 'Dinner' }
                    ]
                }
            }
        }, resDay1);

        assert.equal(resDay1.statusCode, 200);
        assert.equal(regDoc.players[0].mealPaidAmount, 250);
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Partial');
        assert.equal(regDoc.players[0].paidMealKeys.length, 3);

        // Pay remaining Days 2-5 (12 coupons = ₹1,000)
        const remainingSelections = [];
        for (const d of ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']) {
            for (const m of ['Breakfast', 'Lunch', 'Dinner']) {
                remainingSelections.push({ mealDate: d, mealType: m });
            }
        }
        const resRest = createMockRes();
        await foodTokenController.confirmPayment({
            user: { username: 'desk_admin' },
            body: {
                registrationId: String(regId),
                personRefs: [String(playerId)],
                paymentMode: 'Offline',
                selectionsByPerson: {
                    [String(playerId)]: remainingSelections
                }
            }
        }, resRest);

        assert.equal(resRest.statusCode, 200);
        assert.equal(regDoc.players[0].mealPaidAmount, 1250);
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Paid');
        assert.equal(regDoc.players[0].paidMealKeys.length, 15);
    });

    test('reconcilePaidPaymentDocsWithRegistrations records partial online coupon order as Partial without marking full stay Paid', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();

        const regDoc = {
            _id: regId,
            universityName: 'Test University',
            players: [
                {
                    _id: playerId,
                    playerName: 'Partial Player',
                    aiuId: 'AIU-TEST-1',
                    mobileNo: '9876543210',
                    foodWilling: 'Yes',
                    mealTotalAmount: 1250,
                    mealPaidAmount: 0,
                    paidMealKeys: [],
                    mealOrderIds: [],
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Pending',
                    arrivalDate: '2026-12-01',
                    departureDate: '2026-12-05',
                    mealPlan: []
                }
            ],
            save: async () => regDoc
        };

        const partialOrder = {
            orderId: 'order_PartialDay1',
            paymentId: 'pay_PartialDay1',
            status: 'PAID',
            gateway: 'RAZORPAY',
            registrationId: regId,
            universityName: 'Test University',
            paidAt: new Date(),
            playersSummary: [
                {
                    playerName: 'Partial Player',
                    aiuId: 'AIU-TEST-1',
                    mobileNo: '9876543210',
                    actualAmount: 250,
                    paidMealKeys: ['2026-12-01_Breakfast', '2026-12-01_Lunch', '2026-12-01_Dinner']
                }
            ],
            save: async () => partialOrder
        };

        Payment.find = () => createChainableQuery([partialOrder]);
        Registration.findById = async () => regDoc;

        const firstRun = await paymentController.reconcilePaidPaymentDocsWithRegistrations({
            actor: 'Razorpay Online',
            allowCreateMissingPlayer: false,
            minAgeMsForUnlinked: 0
        });
        assert.equal(firstRun.updatedPlayers, 1);
        assert.equal(regDoc.players[0].mealPaidAmount, 250);
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Partial');
        assert.deepEqual(regDoc.players[0].mealOrderIds, ['order_PartialDay1']);

        // Second run must be idempotent and not double-count order_PartialDay1
        const secondRun = await paymentController.reconcilePaidPaymentDocsWithRegistrations({
            actor: 'Razorpay Online',
            allowCreateMissingPlayer: false,
            minAgeMsForUnlinked: 0
        });
        assert.equal(secondRun.updatedPlayers, 0);
        assert.equal(regDoc.players[0].mealPaidAmount, 250);
    });

    test('runRazorpayPendingSync never attaches one Razorpay paymentId to a different orderId even when AIU-IDs overlap', async () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';

        const abandonedOrder = {
            _id: new mongoose.Types.ObjectId(),
            orderId: 'order_Abandoned1',
            paymentId: '',
            status: 'CREATED',
            signatureVerified: false,
            playersSummary: [{ playerName: 'Player A', aiuId: 'AIU-OVERLAP-1', actualAmount: 1500 }],
            save: async () => abandonedOrder
        };
        const realPaidOrder = {
            _id: new mongoose.Types.ObjectId(),
            orderId: 'order_RealPaid2',
            paymentId: '',
            status: 'CREATED',
            signatureVerified: false,
            playersSummary: [{ playerName: 'Player A', aiuId: 'AIU-OVERLAP-1', actualAmount: 1500 }],
            save: async () => realPaidOrder
        };

        const capturedRpPayment = {
            id: 'pay_UniqueRp999',
            order_id: 'order_RealPaid2',
            status: 'captured',
            method: 'upi',
            email: 'a@test.com',
            contact: '9876543210',
            created_at: Math.floor(Date.now() / 1000),
            notes: { aiuId: 'AIU-OVERLAP-1' }
        };

        global.fetch = async (url) => {
            if (String(url).includes('/v1/payments?')) {
                return { ok: true, json: async () => ({ items: [capturedRpPayment] }) };
            }
            if (String(url).includes('/v1/orders/')) {
                return { ok: true, json: async () => ({ items: [] }) };
            }
            return { ok: false, json: async () => ({}) };
        };

        Payment.find = (filter = {}) => {
            if (filter?.status && filter.status.$ne === 'PAID') {
                return createChainableQuery([abandonedOrder, realPaidOrder]);
            }
            if (filter?.status === 'PAID') {
                return createChainableQuery([realPaidOrder].filter(d => d.status === 'PAID'));
            }
            return createChainableQuery([]);
        };
        Payment.findOne = (filter = {}) => {
            if (filter.paymentId === capturedRpPayment.id) {
                const owner = [abandonedOrder, realPaidOrder].find(
                    d => d.paymentId === capturedRpPayment.id && String(d._id) !== String(filter._id?.$ne)
                );
                return createChainableQuery(owner || null);
            }
            if (filter.orderId) {
                return createChainableQuery(
                    [abandonedOrder, realPaidOrder].find(d => d.orderId === filter.orderId) || null
                );
            }
            return createChainableQuery(null);
        };
        Registration.find = () => createChainableQuery([]);

        const result = await paymentController.runRazorpayPendingSync({
            actor: 'Test Sync',
            onlyIfPending: false
        });

        assert.equal(result.updatedOrders, 1);
        assert.equal(realPaidOrder.status, 'PAID');
        assert.equal(realPaidOrder.paymentId, 'pay_UniqueRp999');

        // Abandoned order must remain CREATED with empty paymentId
        assert.equal(abandonedOrder.status, 'CREATED');
        assert.equal(abandonedOrder.paymentId, '');
    });

    test('authController.getDashboard returns team Caution Deposit and PAID team Food Token payments for Coach login', async () => {
        const regId = new mongoose.Types.ObjectId();
        const coachId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();

        User.findById = () => createChainableQuery({
            _id: userId,
            name: 'Ramannagari chandrasekara',
            username: '9346771191',
            mobile: '9346771191',
            role: 'coach',
            participantType: 'coach',
            registrationId: regId,
            participantId: coachId,
            save: async () => ({})
        });

        Registration.findById = () => createChainableQuery({
            _id: regId,
            universityName: 'Jawaharlal Nehru Technological University , Anantapur',
            cautionDeposit: {
                paid: true,
                amount: 2000,
                receiptNo: 'CD-183661',
                paymentMode: 'Cash',
                refundStatus: 'Refund Pending',
                collectedBy: 'admin_accom',
                paidBy: { name: 'AVVARI UDAY KUMAR', role: 'Player', phone: '6300219563', roomNumber: '226' }
            },
            players: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'AVVARI UDAY KUMAR',
                    foodWilling: 'Yes',
                    mealTotalAmount: 250,
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid'
                }
            ],
            coaches: [
                {
                    _id: coachId,
                    role: 'Coach',
                    name: 'Ramannagari chandrasekara',
                    mobileNo: '9346771191',
                    accommodation: 'Yes',
                    cautionDeposit: { paid: false, amount: 0, refundStatus: 'N/A' }
                }
            ]
        });

        FoodToken.find = () => createChainableQuery([]);
        Payment.find = () => createChainableQuery([
            {
                orderId: 'order_U6ceibXP2zkeeQ',
                paymentId: 'pay_U6cfCZ3t3nms5y',
                status: 'PAID',
                gateway: 'RAZORPAY',
                actualAmount: 1500,
                chargedAmount: 1500,
                paidAt: new Date('2026-12-01T02:47:05.742Z'),
                playersSummary: Array.from({ length: 6 }, (_, i) => ({ playerName: `Player ${i + 1}`, actualAmount: 250 }))
            }
        ]);

        const req = { user: { id: userId }, protocol: 'https', get: () => 'example.com' };
        const res = createMockRes();
        await authController.getDashboard(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.userType, 'coach');
        assert.equal(res.body.cautionDeposit.paid, true);
        assert.equal(res.body.cautionDeposit.amount, 2000);
        assert.equal(res.body.cautionDeposit.receiptNo, 'CD-183661');
        assert.equal(res.body.mealPayment.paid, true);
        assert.equal(res.body.mealPayment.amount, 1500);
        assert.equal(res.body.mealPayment.mode, 'Online');
        assert.equal(res.body.mealPayment.orderId, 'order_U6ceibXP2zkeeQ');
        assert.equal(res.body.mealPayment.paymentId, 'pay_U6cfCZ3t3nms5y');
    });

    test('authController.getDashboard reports partial paid amount (₹350 of ₹1000) and remaining balance for partially paid player even if status says Paid', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();

        User.findById = () => createChainableQuery({
            _id: userId,
            name: 'Duppala Tarakeswara rao',
            username: '9000011111',
            mobile: '9000011111',
            role: 'player',
            participantType: 'player',
            registrationId: regId,
            participantId: playerId,
            save: async () => ({})
        });

        const paidKeys = [
            '2026-12-01_Dinner',
            '2026-12-02_Breakfast',
            '2026-12-02_Lunch',
            '2026-12-02_Dinner'
        ];

        Registration.findById = () => createChainableQuery({
            _id: regId,
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            universityName: 'Jawaharlal Nehru Technological University Gurajada Vizianagaram-Andhra Pradesh',
            cautionDeposit: { paid: false, amount: 0 },
            players: [
                {
                    _id: playerId,
                    playerName: 'Duppala Tarakeswara rao',
                    aiuId: 'AIU-JNTUGV-01',
                    mobileNo: '9000011111',
                    foodWilling: 'Yes',
                    arrivalDate: '2026-12-01',
                    departureDate: '2026-12-05',
                    mealTotalAmount: 1000,
                    mealPaidAmount: 350,
                    paidMealKeys: paidKeys,
                    mealOrderId: 'order_U6mcYV7ldLEvok',
                    mealOrderIds: ['order_U6mcYV7ldLEvok'],
                    mealPaymentId: 'pay_U6mcfuLBPm02Yv',
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    mealPaidAt: new Date('2026-12-01T12:31:00.000Z'),
                    mealCollectedBy: 'Razorpay Auto-Sync Cron',
                    mealPlan: [
                        { date: '2026-12-01', breakfast: false, lunch: false, dinner: true, amount: 100 },
                        { date: '2026-12-02', breakfast: true, lunch: true, dinner: true, amount: 250 },
                        { date: '2026-12-03', breakfast: true, lunch: true, dinner: true, amount: 250 },
                        { date: '2026-12-04', breakfast: true, lunch: true, dinner: true, amount: 250 },
                        { date: '2026-12-05', breakfast: true, lunch: true, dinner: false, amount: 150 }
                    ]
                }
            ],
            coaches: []
        });

        FoodToken.find = () => createChainableQuery([]);
        Payment.find = () => createChainableQuery([
            {
                orderId: 'order_U6mcYV7ldLEvok',
                paymentId: 'pay_U6mcfuLBPm02Yv',
                status: 'PAID',
                gateway: 'RAZORPAY',
                actualAmount: 350,
                chargedAmount: 350,
                paidAt: new Date('2026-12-01T12:31:00.000Z'),
                playersSummary: [
                    {
                        playerName: 'Duppala Tarakeswara rao',
                        aiuId: 'AIU-JNTUGV-01',
                        mobileNo: '9000011111',
                        actualAmount: 350,
                        mealKeys: paidKeys
                    }
                ]
            }
        ]);

        const req = { user: { id: userId }, protocol: 'https', get: () => 'example.com' };
        const res = createMockRes();
        await authController.getDashboard(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.mealPayment.paid, true);
        assert.equal(res.body.mealPayment.partial, true);
        assert.equal(res.body.mealPayment.status, 'Partial');
        assert.equal(res.body.mealPayment.amount, 350);
        assert.equal(res.body.mealPayment.paidAmount, 350);
        assert.equal(res.body.mealPayment.totalAmount, 1000);
        assert.equal(res.body.mealPayment.remainingAmount, 650);
        assert.equal(res.body.mealPayment.paidMealsCount, 4);
        assert.equal(res.body.mealPayment.optedMealsCount, 12);
    });

    test('authController.getDashboard marks stale cron false-positive player as Pending with ₹0 paid instead of Paid', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();

        User.findById = () => createChainableQuery({
            _id: userId,
            name: 'Stale False Positive Player',
            username: '9000022222',
            mobile: '9000022222',
            role: 'player',
            participantType: 'player',
            registrationId: regId,
            participantId: playerId,
            save: async () => ({})
        });

        Registration.findById = () => createChainableQuery({
            _id: regId,
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            universityName: 'Sample University',
            cautionDeposit: { paid: false, amount: 0 },
            players: [
                {
                    _id: playerId,
                    playerName: 'Stale False Positive Player',
                    mobileNo: '9000022222',
                    foodWilling: 'Yes',
                    mealTotalAmount: 1000,
                    mealPaidAmount: 0,
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    mealCollectedBy: 'Razorpay Auto-Sync Cron',
                    mealPaidAt: new Date('2026-11-30T10:00:00.000Z'),
                    mealPlan: []
                }
            ],
            coaches: []
        });

        FoodToken.find = () => createChainableQuery([]);
        Payment.find = () => createChainableQuery([]);

        const req = { user: { id: userId }, protocol: 'https', get: () => 'example.com' };
        const res = createMockRes();
        await authController.getDashboard(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.mealPayment.paid, false);
        assert.equal(res.body.mealPayment.partial, false);
        assert.equal(res.body.mealPayment.status, 'Pending');
        assert.equal(res.body.mealPayment.amount, 1000);
        assert.equal(res.body.mealPayment.paidAmount, 0);
        assert.equal(res.body.mealPayment.remainingAmount, 1000);
    });

    test('authController.getDashboard dynamically accumulates future Razorpay payments (₹350 + ₹750 = ₹1100) and updates latest Order/Payment IDs', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();

        User.findById = () => createChainableQuery({
            _id: userId,
            name: 'Duppala Tarakeswara rao',
            username: '9000011111',
            mobile: '9000011111',
            role: 'player',
            participantType: 'player',
            registrationId: regId,
            participantId: playerId,
            save: async () => ({})
        });

        const firstKeys = ['2026-12-01_Dinner', '2026-12-02_Breakfast', '2026-12-02_Lunch', '2026-12-02_Dinner'];
        const secondKeys = [
            '2026-12-03_Breakfast', '2026-12-03_Lunch', '2026-12-03_Dinner',
            '2026-12-04_Breakfast', '2026-12-04_Lunch', '2026-12-04_Dinner',
            '2026-12-05_Breakfast', '2026-12-05_Lunch', '2026-12-05_Dinner' // extra ₹100 dinner
        ];

        Registration.findById = () => createChainableQuery({
            _id: regId,
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            universityName: 'Jawaharlal Nehru Technological University Gurajada Vizianagaram-Andhra Pradesh',
            cautionDeposit: { paid: false, amount: 0 },
            players: [
                {
                    _id: playerId,
                    playerName: 'Duppala Tarakeswara rao',
                    aiuId: 'AIU-JNTUGV-01',
                    mobileNo: '9000011111',
                    foodWilling: 'Yes',
                    mealTotalAmount: 1000,
                    mealPaidAmount: 350,
                    paidMealKeys: firstKeys,
                    mealOrderId: 'order_U6mcYV7ldLEvok',
                    mealOrderIds: ['order_U6mcYV7ldLEvok', 'order_U6secondOrder99'],
                    mealPaymentId: 'pay_U6mcfuLBPm02Yv',
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    mealPaidAt: new Date('2026-12-01T12:31:00.000Z'),
                    mealPlan: []
                }
            ],
            coaches: []
        });

        FoodToken.find = () => createChainableQuery([]);
        Payment.find = () => createChainableQuery([
            {
                orderId: 'order_U6secondOrder99',
                paymentId: 'pay_U6secondPay99',
                status: 'PAID',
                gateway: 'RAZORPAY',
                actualAmount: 750,
                chargedAmount: 750,
                paidAt: new Date('2026-12-02T14:00:00.000Z'),
                playersSummary: [
                    {
                        playerName: 'Duppala Tarakeswara rao',
                        aiuId: 'AIU-JNTUGV-01',
                        mobileNo: '9000011111',
                        actualAmount: 750,
                        paidMealKeys: secondKeys
                    }
                ]
            },
            {
                orderId: 'order_U6mcYV7ldLEvok',
                paymentId: 'pay_U6mcfuLBPm02Yv',
                status: 'PAID',
                gateway: 'RAZORPAY',
                actualAmount: 350,
                chargedAmount: 350,
                paidAt: new Date('2026-12-01T12:31:00.000Z'),
                playersSummary: [
                    {
                        playerName: 'Duppala Tarakeswara rao',
                        aiuId: 'AIU-JNTUGV-01',
                        mobileNo: '9000011111',
                        actualAmount: 350,
                        paidMealKeys: firstKeys
                    }
                ]
            }
        ]);

        const req = { user: { id: userId }, protocol: 'https', get: () => 'example.com' };
        const res = createMockRes();
        await authController.getDashboard(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.mealPayment.paid, true);
        assert.equal(res.body.mealPayment.amount, 1100);
        assert.equal(res.body.mealPayment.paidAmount, 1100);
        assert.equal(res.body.mealPayment.paidMealsCount, 13);
        assert.equal(res.body.mealPayment.orderId, 'order_U6secondOrder99');
        assert.equal(res.body.mealPayment.paymentId, 'pay_U6secondPay99');
    });

    test('confirmPayment expands mealTotalAmount cleanly when an already-Paid player pays for an extra un-opted coupon', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();

        const regDoc = {
            _id: regId,
            universityName: 'A P J Abdul Kalam Technological University',
            players: [
                {
                    _id: playerId,
                    playerName: 'ABEL M S',
                    aiuId: 'AIU-ABEL-1',
                    mobileNo: '9876500001',
                    foodWilling: 'Yes',
                    mealTotalAmount: 200,
                    mealPaidAmount: 0,
                    paidMealKeys: [],
                    mealOrderIds: [],
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    arrivalDate: '2026-12-01',
                    departureDate: '2026-12-05',
                    mealPlan: [
                        { date: '2026-12-01', breakfast: false, lunch: true, dinner: true, amount: 200 }
                    ]
                }
            ],
            save: async () => regDoc
        };

        Registration.findById = async () => regDoc;

        const res = createMockRes();
        await foodTokenController.confirmPayment({
            user: { username: 'desk_admin' },
            body: {
                registrationId: String(regId),
                personRefs: [String(playerId)],
                paymentMode: 'Offline',
                selectionsByPerson: {
                    [String(playerId)]: [{ mealDate: '2026-12-01', mealType: 'Breakfast' }]
                }
            }
        }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Paid');
        assert.equal(regDoc.players[0].mealTotalAmount, 250);
        assert.equal(regDoc.players[0].mealPaidAmount, 250);
        assert.deepEqual(regDoc.players[0].paidMealKeys, ['2026-12-01_Breakfast']);
    });

    test('runRazorpayPendingSync never marks Offline-pending players Paid from testingMode or orphaned Razorpay transactions', async () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_live_test';
        process.env.RAZORPAY_KEY_SECRET = 'secret';
        process.env.PAYMENT_TESTING = 'false';

        const regId = new mongoose.Types.ObjectId();
        let saved = false;

        const regDoc = {
            _id: regId,
            universityName: 'Alagappa University',
            createdAt: new Date('2026-12-01T06:29:32.518Z'),
            coaches: [],
            players: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'Radhakrishnan S',
                    aiuId: 'AIU-26-05-0056505',
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Pending',
                    mealTotalAmount: 1250,
                    mealPaidAmount: 0,
                    mealOrderIds: []
                },
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'JAFER N',
                    aiuId: 'AIU-26-06-0056540',
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Pending',
                    mealTotalAmount: 1250,
                    mealPaidAmount: 0,
                    mealOrderIds: []
                }
            ],
            markModified: () => {},
            save: async () => {
                saved = true;
            }
        };

        const orphanTestPayment = {
            id: 'pay_U6MC484i1CpY9b',
            order_id: 'order_U6MBugFkhoF3mu',
            status: 'captured',
            method: 'upi',
            amount: 102,
            created_at: Math.floor(new Date('2026-11-30T10:39:57.000Z').getTime() / 1000),
            notes: {
                aiuId: 'AIU-26-05-0056505, AIU-26-06-0056540',
                testingMode: 'true'
            }
        };

        const orphanNonTestPayment = {
            id: 'pay_OrphanLive999',
            order_id: 'order_UnknownOrder999',
            status: 'captured',
            method: 'upi',
            amount: 250000,
            created_at: Math.floor(new Date('2026-12-01T07:00:00.000Z').getTime() / 1000),
            notes: {
                aiuId: 'AIU-26-05-0056505, AIU-26-06-0056540'
            }
        };

        global.fetch = async (url) => {
            if (String(url).includes('/v1/payments?')) {
                return { ok: true, json: async () => ({ items: [orphanTestPayment, orphanNonTestPayment] }) };
            }
            return { ok: false, json: async () => ({}) };
        };

        Payment.find = (filter = {}) => {
            if (filter?.status && filter.status.$ne === 'PAID') {
                return createChainableQuery([]);
            }
            if (filter?.status === 'PAID') {
                return createChainableQuery([]);
            }
            return createChainableQuery([{ orderId: 'order_U6gerBt6ggSjhz', status: 'PAID' }]);
        };
        Payment.findOne = () => createChainableQuery(null);
        Registration.find = () => createChainableQuery([regDoc]);

        const result = await paymentController.runRazorpayPendingSync({
            actor: 'Razorpay Auto-Sync Cron',
            onlyIfPending: false
        });

        assert.equal(saved, false);
        assert.equal(result.updatedOrders, 0);
        assert.equal(result.updatedPlayers, 0);
        assert.equal(regDoc.players[0].mealPaymentMode, 'Offline');
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Pending');
        assert.equal(regDoc.players[1].mealPaymentMode, 'Offline');
        assert.equal(regDoc.players[1].mealPaymentStatus, 'Pending');
    });

    test('foodTokenController.issueBulk issues tokens ONLY for Paid players and skips Offline/Pending teammates when registrationId is passed', async () => {
        const regId = new mongoose.Types.ObjectId();
        const paidId = new mongoose.Types.ObjectId();
        const unpaidId = new mongoose.Types.ObjectId();

        Registration.findById = () => createChainableQuery({
            _id: regId,
            universityName: 'Alagappa University',
            createdAt: new Date('2026-12-01T06:29:32.518Z'),
            coaches: [],
            players: [
                {
                    _id: paidId,
                    playerName: 'Manoj Guru R',
                    mobileNo: '7339526444',
                    foodWilling: 'Yes',
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    mealPaidAmount: 1200,
                    mealPlan: [{ date: '2026-12-01', breakfast: false, lunch: true, dinner: true }]
                },
                {
                    _id: unpaidId,
                    playerName: 'JAFER N',
                    mobileNo: '9176485468',
                    foodWilling: 'Yes',
                    mealPaymentMode: 'Offline',
                    mealPaymentStatus: 'Pending',
                    mealPaidAmount: 0,
                    mealPlan: [{ date: '2026-12-01', breakfast: false, lunch: true, dinner: true }]
                }
            ]
        });

        FoodToken.find = () => createChainableQuery([]);
        const createdNames = [];
        FoodToken.create = async (doc) => {
            createdNames.push(doc.name);
            return doc;
        };

        const res = createMockRes();
        await foodTokenController.issueBulk({
            user: { username: 'admin_meals' },
            body: {
                registrationId: String(regId),
                selections: [{ mealDate: '2026-12-01', mealType: 'Lunch' }]
            }
        }, res);

        assert.equal(res.statusCode, 200);
        assert.deepEqual(createdNames, ['Manoj Guru R']);
        assert.equal(res.body.issuedCount, 1);
        assert.equal(res.body.skippedUnpaidCount, 1);
    });

    test('reconcilePaidPaymentDocsWithRegistrations heals stale pre-registration Razorpay Auto-Sync Cron false positives back to Offline/Pending', async () => {
        const regId = new mongoose.Types.ObjectId();
        let saved = false;
        const regDoc = {
            _id: regId,
            universityName: 'Alagappa University',
            createdAt: new Date('2026-12-01T06:29:32.518Z'),
            coaches: [],
            players: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'Radhakrishnan S',
                    aiuId: 'AIU-26-05-0056505',
                    foodWilling: 'Yes',
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    mealPaidAmount: 0,
                    mealOrderId: '',
                    mealOrderIds: [],
                    mealPaidAt: new Date('2026-11-30T10:39:57.000Z'),
                    mealCollectedBy: 'Razorpay Auto-Sync Cron'
                }
            ],
            markModified: () => {},
            save: async () => {
                saved = true;
            }
        };

        Registration.find = () => createChainableQuery([regDoc]);
        Payment.find = () => createChainableQuery([]);

        await paymentController.reconcilePaidPaymentDocsWithRegistrations({
            actor: 'Razorpay Online'
        });

        assert.equal(saved, true);
        assert.equal(regDoc.players[0].mealPaymentMode, 'Offline');
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Pending');
        assert.equal(regDoc.players[0].mealCollectedBy, '');
        assert.equal(regDoc.players[0].mealPaidAt, null);
    });

    test('runRazorpayPendingSync does NOT overwrite a Partial online coupon payment (₹350 of ₹1,000) to Paid', async () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_live_test';
        process.env.RAZORPAY_KEY_SECRET = 'secret';
        process.env.PAYMENT_TESTING = 'false';

        const regId = new mongoose.Types.ObjectId();
        let regSaved = false;

        const partialOrder = {
            _id: new mongoose.Types.ObjectId(),
            orderId: 'order_U6mcYV7ldLEvok',
            paymentId: 'pay_U6mcfuLBPm02Yv',
            registrationId: regId,
            universityName: 'Jawaharlal Nehru Technological University Gurajada Vizianagaram-Andhra Pradesh',
            status: 'PAID',
            gateway: 'RAZORPAY',
            actualAmount: 2100,
            paidAt: new Date('2026-12-01T12:31:33.625Z'),
            playersSummary: [
                {
                    playerName: 'Duppala Tarakeswara rao',
                    aiuId: 'AIU-26-05-0042923',
                    mobileNo: '9392820461',
                    actualAmount: 350,
                    paidMealKeys: [
                        '2026-12-01_Dinner',
                        '2026-12-02_Breakfast',
                        '2026-12-02_Lunch',
                        '2026-12-02_Dinner'
                    ]
                }
            ]
        };

        const regDoc = {
            _id: regId,
            universityName: partialOrder.universityName,
            createdAt: new Date('2026-12-01T12:24:39.875Z'),
            coaches: [],
            players: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'Duppala Tarakeswara rao',
                    aiuId: 'AIU-26-05-0042923',
                    mobileNo: '9392820461',
                    foodWilling: 'Yes',
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Partial',
                    mealTotalAmount: 1000,
                    mealPaidAmount: 350,
                    paidMealKeys: [...partialOrder.playersSummary[0].paidMealKeys],
                    mealOrderId: 'order_U6mcYV7ldLEvok',
                    mealOrderIds: ['order_U6mcYV7ldLEvok']
                }
            ],
            markModified: () => {},
            save: async () => {
                regSaved = true;
            }
        };

        const rpPay = {
            id: 'pay_U6mcfuLBPm02Yv',
            order_id: 'order_U6mcYV7ldLEvok',
            status: 'captured',
            method: 'upi',
            amount: 210000,
            created_at: Math.floor(new Date('2026-12-01T12:31:33.625Z').getTime() / 1000),
            notes: { aiuId: 'AIU-26-05-0042923' }
        };

        global.fetch = async (url) => {
            if (String(url).includes('/v1/payments?')) {
                return { ok: true, json: async () => ({ items: [rpPay] }) };
            }
            return { ok: false, json: async () => ({}) };
        };

        Payment.find = (filter = {}) => {
            if (filter?.status && filter.status.$ne === 'PAID') {
                return createChainableQuery([]);
            }
            if (filter?.status === 'PAID') {
                return createChainableQuery([partialOrder]);
            }
            return createChainableQuery([partialOrder]);
        };
        Payment.findOne = () => createChainableQuery(partialOrder);
        Registration.find = () => createChainableQuery([regDoc]);
        Registration.findById = () => createChainableQuery(regDoc);

        const result = await paymentController.runRazorpayPendingSync({
            actor: 'Razorpay Auto-Sync Cron',
            onlyIfPending: false
        });

        assert.equal(regSaved, false);
        assert.equal(result.updatedPlayers, 0);
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Partial');
        assert.equal(regDoc.players[0].mealPaidAmount, 350);
    });

    test('reconcilePaidPaymentDocsWithRegistrations heals partial online payments previously overwritten to Paid by Razorpay Auto-Sync Cron', async () => {
        const regId = new mongoose.Types.ObjectId();
        let saved = false;
        const regDoc = {
            _id: regId,
            universityName: 'Jawaharlal Nehru Technological University Gurajada Vizianagaram-Andhra Pradesh',
            createdAt: new Date('2026-12-01T12:24:39.875Z'),
            coaches: [],
            players: [
                {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: 'Duppala Tarakeswara rao',
                    aiuId: 'AIU-26-05-0042923',
                    foodWilling: 'Yes',
                    mealPaymentMode: 'Online',
                    mealPaymentStatus: 'Paid',
                    mealTotalAmount: 1000,
                    mealPaidAmount: 350,
                    paidMealKeys: ['2026-12-01_Dinner', '2026-12-02_Breakfast', '2026-12-02_Lunch', '2026-12-02_Dinner'],
                    mealOrderIds: ['order_U6mcYV7ldLEvok'],
                    mealCollectedBy: 'Razorpay Auto-Sync Cron'
                }
            ],
            markModified: () => {},
            save: async () => {
                saved = true;
            }
        };

        Registration.find = () => createChainableQuery([regDoc]);
        Payment.find = () => createChainableQuery([]);

        await paymentController.reconcilePaidPaymentDocsWithRegistrations({
            actor: 'Razorpay Online'
        });

        assert.equal(saved, true);
        assert.equal(regDoc.players[0].mealPaymentStatus, 'Partial');
        assert.equal(regDoc.players[0].mealPaidAmount, 350);
        assert.equal(regDoc.players[0].mealCollectedBy, 'Razorpay Online');
    });

    test('getStats computes date-wise and meal-wise Online/Offline amounts without breaking token counts', async () => {
        const regId = new mongoose.Types.ObjectId();
        const mixedPlayerId = new mongoose.Types.ObjectId();
        const offlinePlayerId = new mongoose.Types.ObjectId();

        let aggCall = 0;
        FoodToken.aggregate = async () => {
            aggCall++;
            if (aggCall === 1) {
                return [
                    { _id: { mealType: 'Lunch', status: 'ISSUED' }, count: 1 },
                    { _id: { mealType: 'Dinner', status: 'REDEEMED' }, count: 1 },
                    { _id: { mealType: 'Breakfast', status: 'ISSUED' }, count: 1 }
                ];
            }
            return [
                { _id: { mealDate: '2026-12-01', mealType: 'Lunch', status: 'ISSUED' }, count: 1 },
                { _id: { mealDate: '2026-12-01', mealType: 'Dinner', status: 'REDEEMED' }, count: 1 },
                { _id: { mealDate: '2026-12-02', mealType: 'Breakfast', status: 'ISSUED' }, count: 1 }
            ];
        };

        FoodToken.find = () => createChainableQuery([
            { personType: 'PLAYER', personRef: mixedPlayerId, mealDate: '2026-12-01', mealType: 'Lunch' },
            { personType: 'PLAYER', personRef: mixedPlayerId, mealDate: '2026-12-01', mealType: 'Dinner' },
            { personType: 'PLAYER', personRef: offlinePlayerId, mealDate: '2026-12-02', mealType: 'Breakfast' }
        ]);

        Payment.find = () => createChainableQuery([
            {
                orderId: 'order_mixed_online',
                registrationId: regId,
                universityName: 'Test University',
                status: 'PAID',
                gateway: 'RAZORPAY',
                playersSummary: [
                    {
                        playerName: 'Mixed Player',
                        aiuId: 'AIU-MIX-1',
                        mobileNo: '9999999901',
                        actualAmount: 100,
                        paidMealKeys: ['2026-12-01_Lunch']
                    }
                ]
            }
        ]);

        Registration.find = () => createChainableQuery([
            {
                _id: regId,
                universityName: 'Test University',
                createdAt: new Date('2026-12-01T00:00:00Z'),
                players: [
                    {
                        _id: mixedPlayerId,
                        playerName: 'Mixed Player',
                        aiuId: 'AIU-MIX-1',
                        mobileNo: '9999999901',
                        foodWilling: 'Yes',
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Paid',
                        mealTotalAmount: 200,
                        mealPaidAmount: 200,
                        paidMealKeys: ['2026-12-01_Lunch', '2026-12-01_Dinner'],
                        mealOrderIds: ['order_mixed_online']
                    },
                    {
                        _id: offlinePlayerId,
                        playerName: 'Offline Player',
                        aiuId: 'AIU-OFF-2',
                        mobileNo: '9999999902',
                        foodWilling: 'Yes',
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Paid',
                        mealTotalAmount: 50,
                        mealPaidAmount: 50,
                        paidMealKeys: ['2026-12-02_Breakfast']
                    }
                ]
            }
        ]);

        const res = createMockRes();
        await foodTokenController.getStats({ query: {} }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.overall.totalIssued, 2);
        assert.equal(res.body.overall.totalRedeemed, 1);
        assert.equal(res.body.overall.totalActive, 3);
        assert.equal(res.body.overall.onlineAmount, 100);
        assert.equal(res.body.overall.offlineAmount, 150);

        const day1 = res.body.byDate.find(d => d.date === '2026-12-01');
        assert.ok(day1);
        assert.equal(day1.totalTokens, 2);
        assert.equal(day1.onlineAmount, 100);
        assert.equal(day1.offlineAmount, 100);
        assert.equal(day1.lunch.onlineAmount, 100);
        assert.equal(day1.lunch.offlineAmount, 0);
        assert.equal(day1.dinner.onlineAmount, 0);
        assert.equal(day1.dinner.offlineAmount, 100);

        const day2 = res.body.byDate.find(d => d.date === '2026-12-02');
        assert.ok(day2);
        assert.equal(day2.totalTokens, 1);
        assert.equal(day2.onlineAmount, 0);
        assert.equal(day2.offlineAmount, 50);
        assert.equal(day2.breakfast.onlineAmount, 0);
        assert.equal(day2.breakfast.offlineAmount, 50);
    });

    test('getAllPayments and getStats tally 100% across partial offline, orphaned online flags, and mixed online+offline payments', async () => {
        const regId = new mongoose.Types.ObjectId();
        const partialOfflinePlayerId = new mongoose.Types.ObjectId();
        const orphanedOnlinePlayerId = new mongoose.Types.ObjectId();
        const onlineLegacyCappedPlayerId = new mongoose.Types.ObjectId();
        const mixedPlayerId = new mongoose.Types.ObjectId();

        const regData = [
            {
                _id: regId,
                universityName: 'Tally University',
                createdAt: new Date('2026-12-01T00:00:00Z'),
                updatedAt: new Date('2026-12-01T10:00:00Z'),
                players: [
                    // 1. Player opted 5 days (1250), paid Offline ONLY for 1 day Lunch+Dinner (₹200) with mealTotalAmount=0 and inherited dates
                    {
                        _id: partialOfflinePlayerId,
                        playerName: 'Partial Desk Player',
                        aiuId: 'AIU-T-1',
                        mobileNo: '9888888801',
                        foodWilling: 'Yes',
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Partial',
                        mealTotalAmount: 0,
                        mealPaidAmount: 200,
                        paidMealKeys: ['2026-12-01_Lunch', '2026-12-01_Dinner']
                    },
                    // 2. Player marked Online/Paid without ANY Razorpay Payment doc (phantom ₹250 should NOT count in Payments or FoodTokens Online)
                    {
                        _id: orphanedOnlinePlayerId,
                        playerName: 'Orphaned Online Player',
                        aiuId: 'AIU-T-2',
                        mobileNo: '9888888802',
                        foodWilling: 'Yes',
                        mealPaymentMode: 'Online',
                        mealPaymentStatus: 'Paid',
                        mealTotalAmount: 250,
                        mealPaidAmount: 250
                    },
                    // 3. Player paid ₹100 legacy Online order (empty paidMealKeys), somehow has ₹150 of tokens issued -> capped at ₹100
                    {
                        _id: onlineLegacyCappedPlayerId,
                        playerName: 'Legacy Online Player',
                        aiuId: 'AIU-T-3',
                        mobileNo: '9888888803',
                        foodWilling: 'Yes',
                        arrivalDate: '2026-12-01',
                        departureDate: '2026-12-01',
                        mealPaymentMode: 'Online',
                        mealPaymentStatus: 'Paid',
                        mealTotalAmount: 100,
                        mealPaidAmount: 100,
                        mealOrderIds: ['order_legacy_100']
                    },
                    // 4. Mixed player: ₹100 Online + ₹100 remaining Offline -> Total ₹200 (never double counted)
                    {
                        _id: mixedPlayerId,
                        playerName: 'Mixed Split Player',
                        aiuId: 'AIU-T-4',
                        mobileNo: '9888888804',
                        foodWilling: 'Yes',
                        arrivalDate: '2026-12-01',
                        departureDate: '2026-12-02',
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Paid',
                        mealTotalAmount: 200,
                        mealPaidAmount: 200,
                        paidMealKeys: ['2026-12-01_Lunch', '2026-12-02_Lunch'],
                        mealOrderIds: ['order_mixed_100']
                    }
                ]
            }
        ];

        const paymentDocs = [
            {
                orderId: 'order_legacy_100',
                registrationId: regId,
                universityName: 'Tally University',
                status: 'PAID',
                gateway: 'RAZORPAY',
                actualAmount: 100,
                chargedAmount: 100,
                playersSummary: [
                    {
                        playerName: 'Legacy Online Player',
                        aiuId: 'AIU-T-3',
                        mobileNo: '9888888803',
                        actualAmount: 100,
                        paidMealKeys: []
                    }
                ]
            },
            {
                orderId: 'order_mixed_100',
                registrationId: regId,
                universityName: 'Tally University',
                status: 'PAID',
                gateway: 'RAZORPAY',
                actualAmount: 100,
                chargedAmount: 100,
                playersSummary: [
                    {
                        playerName: 'Mixed Split Player',
                        aiuId: 'AIU-T-4',
                        mobileNo: '9888888804',
                        actualAmount: 100,
                        paidMealKeys: ['2026-12-01_Lunch']
                    }
                ]
            }
        ];

        Payment.find = () => createChainableQuery(paymentDocs);
        Registration.find = () => createChainableQuery(regData);
        Registration.findById = () => createChainableQuery(null);
        Registration.findOne = () => createChainableQuery(null);
        CautionDeposit.find = () => createChainableQuery([]);

        const paymentsRes = createMockRes();
        await paymentController.getAllPayments({}, paymentsRes);
        assert.equal(paymentsRes.statusCode, 200);
        assert.equal(paymentsRes.body.summary.foodTokenOnline.totalAmount, 200);
        assert.equal(paymentsRes.body.summary.foodTokenOffline.paidTotal, 300);

        let aggCall = 0;
        FoodToken.aggregate = async () => {
            aggCall++;
            if (aggCall === 1) {
                return [
                    { _id: { mealType: 'Breakfast', status: 'ISSUED' }, count: 2 },
                    { _id: { mealType: 'Lunch', status: 'ISSUED' }, count: 4 },
                    { _id: { mealType: 'Dinner', status: 'ISSUED' }, count: 1 }
                ];
            }
            return [
                { _id: { mealDate: '2026-12-01', mealType: 'Breakfast', status: 'ISSUED' }, count: 2 },
                { _id: { mealDate: '2026-12-01', mealType: 'Lunch', status: 'ISSUED' }, count: 3 },
                { _id: { mealDate: '2026-12-01', mealType: 'Dinner', status: 'ISSUED' }, count: 1 },
                { _id: { mealDate: '2026-12-02', mealType: 'Lunch', status: 'ISSUED' }, count: 1 }
            ];
        };
        FoodToken.find = () => createChainableQuery([
            { personType: 'PLAYER', personRef: partialOfflinePlayerId, mealDate: '2026-12-01', mealType: 'Lunch' },
            { personType: 'PLAYER', personRef: partialOfflinePlayerId, mealDate: '2026-12-01', mealType: 'Dinner' },
            { personType: 'PLAYER', personRef: orphanedOnlinePlayerId, mealDate: '2026-12-01', mealType: 'Breakfast' },
            { personType: 'PLAYER', personRef: onlineLegacyCappedPlayerId, mealDate: '2026-12-01', mealType: 'Breakfast' },
            { personType: 'PLAYER', personRef: onlineLegacyCappedPlayerId, mealDate: '2026-12-01', mealType: 'Lunch' },
            { personType: 'PLAYER', personRef: mixedPlayerId, mealDate: '2026-12-01', mealType: 'Lunch' },
            { personType: 'PLAYER', personRef: mixedPlayerId, mealDate: '2026-12-02', mealType: 'Lunch' }
        ]);

        const statsRes = createMockRes();
        await foodTokenController.getStats({ query: {} }, statsRes);
        assert.equal(statsRes.statusCode, 200);
        // Online in FoodTokens matches Payments Online (₹200) and never exceeds ₹100 cap on legacy player
        assert.equal(statsRes.body.overall.onlineAmount, paymentsRes.body.summary.foodTokenOnline.totalAmount);
        // Offline in FoodTokens matches Payments Offline (₹300: ₹200 partial + ₹100 mixed remaining)
        assert.equal(statsRes.body.overall.offlineAmount, paymentsRes.body.summary.foodTokenOffline.paidTotal);
    });

    test('issueDayTokens issues only paid coupons and skips unpaid meals for a player who paid only for selected coupons', async () => {
        const regId = new mongoose.Types.ObjectId();
        const playerId = new mongoose.Types.ObjectId();
        const originalSave = FoodToken.prototype.save;
        const savedMeals = [];
        FoodToken.prototype.save = async function () {
            savedMeals.push(`${this.mealDate}_${this.mealType}`);
            return this;
        };

        try {
            Registration.findOne = () => createChainableQuery({
                _id: regId,
                universityName: 'Partial Day University',
                createdAt: new Date('2026-12-01T00:00:00Z'),
                players: [
                    {
                        _id: playerId,
                        playerName: 'Two Meal Player',
                        mobileNo: '9777777701',
                        foodWilling: 'Yes',
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Partial',
                        paidMealKeys: ['2026-12-01_Lunch']
                    }
                ]
            });

            FoodToken.find = () => createChainableQuery([]);
            FoodToken.exists = async () => false;

            const partialRes = createMockRes();
            await foodTokenController.issueDayTokens({
                user: { username: 'admin' },
                body: {
                    personType: 'PLAYER',
                    personRef: String(playerId),
                    mealDate: '2026-12-01'
                }
            }, partialRes);

            assert.equal(partialRes.statusCode, 200);
            assert.equal(partialRes.body.newlyIssuedCount, 1);
            assert.deepEqual(savedMeals, ['2026-12-01_Lunch']);
        } finally {
            FoodToken.prototype.save = originalSave;
        }
    });

    test('getStats reconciles un-issued extra-date paidMealKeys, team fallback dates, and partial offline collections without keys so Offline total tallies 100% with getAllPayments', async () => {
        const regId = new mongoose.Types.ObjectId();
        const extraDatePlayerId = new mongoose.Types.ObjectId();
        const teamFallbackPlayerId = new mongoose.Types.ObjectId();
        const partialNoKeysPlayerId = new mongoose.Types.ObjectId();

        const regData = [
            {
                _id: regId,
                universityName: 'Reconcile Offline University',
                createdAt: new Date('2026-12-01T00:00:00Z'),
                updatedAt: new Date('2026-12-06T05:00:00Z'),
                players: [
                    {
                        _id: extraDatePlayerId,
                        playerName: 'Extra Date Offline Player',
                        foodWilling: 'Yes',
                        arrivalDate: '2026-12-01',
                        departureDate: '2026-12-02',
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Partial',
                        mealPaidAmount: 100,
                        paidMealKeys: ['2026-12-06_Dinner'] // outside arrival..departure and un-issued (₹100)
                    },
                    {
                        _id: teamFallbackPlayerId,
                        playerName: 'Fallback Date Full Paid Player',
                        foodWilling: 'Yes',
                        // Inherits arrivalDate='2026-12-01'..departureDate='2026-12-02' (₹500), mealTotalAmount unset
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Paid',
                        mealPlan: []
                    },
                    {
                        _id: partialNoKeysPlayerId,
                        playerName: 'Partial Offline No Keys Player',
                        foodWilling: 'Yes',
                        mealPaymentMode: 'Offline',
                        mealPaymentStatus: 'Partial',
                        mealPaidAmount: 200,
                        mealPaidAt: new Date('2026-12-06T06:00:00Z')
                    }
                ]
            }
        ];

        Payment.find = () => createChainableQuery([]);
        Registration.find = () => createChainableQuery(regData);
        CautionDeposit.find = () => createChainableQuery([]);

        const paymentsRes = createMockRes();
        await paymentController.getAllPayments({}, paymentsRes);
        assert.equal(paymentsRes.statusCode, 200);
        assert.equal(paymentsRes.body.summary.foodTokenOffline.paidTotal, 800);

        FoodToken.aggregate = async () => [];
        FoodToken.find = () => createChainableQuery([]);

        const statsRes = createMockRes();
        await foodTokenController.getStats({ query: {} }, statsRes);
        assert.equal(statsRes.statusCode, 200);
        assert.equal(statsRes.body.overall.offlineAmount, paymentsRes.body.summary.foodTokenOffline.paidTotal);
        assert.equal(statsRes.body.overall.offlineAmount, 800);
        const byDateSum = statsRes.body.byDate.reduce((s, d) => s + (d.offlineAmount || 0), 0);
        assert.equal(byDateSum, 800);
    });

    test('getMealsConfig, createMealsConfig, updateMealsConfig, deleteMealsConfig support multiple event configs', async () => {
        const MealConfig = require('../models/MealConfig');
        const origFind = MealConfig.find;
        const origCreate = MealConfig.create;
        const origFindByIdAndUpdate = MealConfig.findByIdAndUpdate;
        const origFindByIdAndDelete = MealConfig.findByIdAndDelete;
        const store = [];

        try {
            MealConfig.find = () => createChainableQuery(store);
            MealConfig.create = async (payload) => {
                const doc = { _id: new mongoose.Types.ObjectId(), ...payload, updatedAt: new Date('2026-12-08T07:00:00Z') };
                store.push(doc);
                return doc;
            };
            MealConfig.findByIdAndUpdate = (id, update) => {
                const idx = store.findIndex(d => String(d._id) === String(id));
                if (idx >= 0) {
                    store[idx] = { ...store[idx], ...update.$set, updatedAt: new Date('2026-12-08T07:10:00Z') };
                    return createChainableQuery(store[idx]);
                }
                return createChainableQuery(null);
            };
            MealConfig.findByIdAndDelete = async (id) => {
                const idx = store.findIndex(d => String(d._id) === String(id));
                if (idx < 0) return null;
                const [removed] = store.splice(idx, 1);
                return removed;
            };

            const badRes = createMockRes();
            await foodTokenController.createMealsConfig({
                user: { username: 'superadmin' },
                body: { eventName: '', startDate: '2026-12-08', endDate: '2026-12-10' }
            }, badRes);
            assert.equal(badRes.statusCode, 400);

            const createRes1 = createMockRes();
            await foodTokenController.createMealsConfig({
                user: { username: 'superadmin' },
                body: {
                    eventName: 'Chess Men 2026',
                    startDate: '2026-12-08',
                    endDate: '2026-12-10',
                    startDateMeals: { breakfast: false, lunch: false, dinner: true },
                    endDateMeals: { breakfast: true, lunch: true, dinner: false },
                    mealPrices: { breakfast: 60, lunch: 120, dinner: 110 },
                    assignedAdmins: ['admin_chess_id']
                }
            }, createRes1);
            assert.equal(createRes1.statusCode, 201);
            assert.equal(createRes1.body.config.eventName, 'Chess Men 2026');
            assert.deepEqual(createRes1.body.config.mealPrices, { breakfast: 60, lunch: 120, dinner: 110 });
            assert.deepEqual(createRes1.body.config.assignedAdmins, ['admin_chess_id']);

            const createRes2 = createMockRes();
            await foodTokenController.createMealsConfig({
                user: { username: 'superadmin' },
                body: {
                    eventName: 'Athletics Meet 2026',
                    startDate: '2026-12-15',
                    endDate: '2026-12-18',
                    startDateMeals: { breakfast: true, lunch: true, dinner: true },
                    endDateMeals: { breakfast: true, lunch: false, dinner: false }
                }
            }, createRes2);
            assert.equal(createRes2.statusCode, 201);

            const getRes = createMockRes();
            await foodTokenController.getMealsConfig({ user: { role: 'superadmin' } }, getRes);
            assert.equal(getRes.statusCode, 200);
            assert.equal(getRes.body.configs.length, 2);

            const adminFilteredRes = createMockRes();
            await foodTokenController.getMealsConfig({ user: { id: 'other_admin_id', username: 'other_admin', role: 'admin' } }, adminFilteredRes);
            assert.equal(adminFilteredRes.statusCode, 200);
            assert.equal(adminFilteredRes.body.configs.length, 1);
            assert.equal(adminFilteredRes.body.configs[0].eventName, 'Athletics Meet 2026');

            const updRes = createMockRes();
            await foodTokenController.updateMealsConfig({
                params: { id: String(createRes1.body.config._id) },
                user: { username: 'superadmin' },
                body: {
                    eventName: 'Chess Men Updated',
                    startDate: '2026-12-08',
                    endDate: '2026-12-11',
                    startDateMeals: { breakfast: false, lunch: true, dinner: true },
                    endDateMeals: { breakfast: true, lunch: false, dinner: false }
                }
            }, updRes);
            assert.equal(updRes.statusCode, 200);
            assert.equal(updRes.body.config.eventName, 'Chess Men Updated');

            const delRes = createMockRes();
            await foodTokenController.deleteMealsConfig({ params: { id: String(createRes2.body.config._id) } }, delRes);
            assert.equal(delRes.statusCode, 200);
            assert.equal(store.length, 1);
        } finally {
            MealConfig.find = origFind;
            MealConfig.create = origCreate;
            MealConfig.findByIdAndUpdate = origFindByIdAndUpdate;
            MealConfig.findByIdAndDelete = origFindByIdAndDelete;
        }
    });

    test('issueEventMealCoupons & getEventMealCoupons enforce admin assignment, boundary meals, custom prices, and verify/redeem works for event coupons', async () => {
        const MealConfig = require('../models/MealConfig');
        const EventMealCoupon = require('../models/EventMealCoupon');
        const origFindById = MealConfig.findById;
        const origFindConfigs = MealConfig.find;
        const origCouponExists = EventMealCoupon.exists;
        const origCouponCreate = EventMealCoupon.create;
        const origCouponFind = EventMealCoupon.find;
        const origCouponFindOne = EventMealCoupon.findOne;
        const origFoodTokenFindOne = FoodToken.findOne;

        const cfgId = new mongoose.Types.ObjectId();
        const sampleConfig = {
            _id: cfgId,
            eventName: 'JNTUK - Central Zone',
            startDate: '2026-12-08',
            endDate: '2026-12-10',
            startDateMeals: { breakfast: false, lunch: false, dinner: true },
            endDateMeals: { breakfast: true, lunch: true, dinner: false },
            mealPrices: { breakfast: 30, lunch: 60, dinner: 60 },
            assignedAdmins: ['admin_jntuk_1']
        };
        const issuedStore = [];

        try {
            MealConfig.findById = (id) => createChainableQuery(String(id) === String(cfgId) ? sampleConfig : null);
            MealConfig.find = () => createChainableQuery([sampleConfig]);
            EventMealCoupon.exists = async ({ code }) => issuedStore.some(c => c.code === code);
            EventMealCoupon.create = async (payload) => {
                const doc = {
                    _id: new mongoose.Types.ObjectId(),
                    ...payload,
                    save: async function () { return this; }
                };
                issuedStore.push(doc);
                return doc;
            };
            EventMealCoupon.find = () => createChainableQuery(issuedStore);
            EventMealCoupon.findOne = async ({ code }) => issuedStore.find(c => c.code === code) || null;
            FoodToken.findOne = async () => null;

            // Unassigned admin blocked (403)
            const forbiddenRes = createMockRes();
            await foodTokenController.issueEventMealCoupons({
                user: { id: 'other_admin', username: 'other', role: 'admin' },
                body: {
                    mealConfigId: String(cfgId),
                    selections: [{ mealDate: '2026-12-08', mealType: 'Dinner' }]
                }
            }, forbiddenRes);
            assert.equal(forbiddenRes.statusCode, 403);

            // Disallowed boundary meal (Breakfast on 2026-12-08) is rejected
            const invalidMealRes = createMockRes();
            await foodTokenController.issueEventMealCoupons({
                user: { id: 'admin_jntuk_1', username: 'admin_1', role: 'admin' },
                body: {
                    mealConfigId: String(cfgId),
                    selections: [{ mealDate: '2026-12-08', mealType: 'Breakfast' }]
                }
            }, invalidMealRes);
            assert.equal(invalidMealRes.statusCode, 400);

            // Assigned admin issues 2 meals (Dinner ₹60 on 08th + Breakfast ₹30 on 10th) -> ₹90
            const issueRes = createMockRes();
            await foodTokenController.issueEventMealCoupons({
                user: { id: 'admin_jntuk_1', username: 'admin_1', role: 'admin' },
                body: {
                    mealConfigId: String(cfgId),
                    participantName: 'Ravi Kumar',
                    mobileNo: '9876543210',
                    organization: 'JNTUK',
                    quantity: 1,
                    selections: [
                        { mealDate: '2026-12-08', mealType: 'Dinner' },
                        { mealDate: '2026-12-10', mealType: 'Breakfast' }
                    ]
                }
            }, issueRes);
            assert.equal(issueRes.statusCode, 201);
            assert.equal(issueRes.body.issuedCount, 2);
            assert.equal(issueRes.body.totalAmount, 90);
            assert.equal(issueRes.body.printPayloads[0].eventName, 'JNTUK - Central Zone');

            // Verify QR scanner works for event coupon
            const sampleCode = issuedStore[0].code;
            const verifyRes = createMockRes();
            await foodTokenController.verifyToken({ params: { code: sampleCode } }, verifyRes);
            assert.equal(verifyRes.statusCode, 200);
            assert.equal(verifyRes.body.isEventCoupon, true);
            assert.equal(verifyRes.body.token.name, 'Ravi Kumar');
        } finally {
            MealConfig.findById = origFindById;
            MealConfig.find = origFindConfigs;
            EventMealCoupon.exists = origCouponExists;
            EventMealCoupon.create = origCouponCreate;
            EventMealCoupon.find = origCouponFind;
            EventMealCoupon.findOne = origCouponFindOne;
            FoodToken.findOne = origFoodTokenFindOne;
        }
    });
});
