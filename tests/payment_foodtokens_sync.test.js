const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Payment = require('../models/Payment');
const Registration = require('../models/Registration');
const { FoodToken } = require('../models/FoodToken');
const paymentController = require('../controllers/paymentController');
const foodTokenController = require('../controllers/foodTokenController');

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
        tokenFind: FoodToken.find,
        fetch: global.fetch,
        rpKeyId: process.env.RAZORPAY_KEY_ID,
        rpKeySecret: process.env.RAZORPAY_KEY_SECRET
    };

    beforeEach(() => {
        Payment.find = originals.paymentFind;
        Payment.findOne = originals.paymentFindOne;
        Registration.find = originals.regFind;
        Registration.findById = originals.regFindById;
        Registration.findOne = originals.regFindOne;
        FoodToken.find = originals.tokenFind;
        global.fetch = originals.fetch;
    });

    afterEach(() => {
        Payment.find = originals.paymentFind;
        Payment.findOne = originals.paymentFindOne;
        Registration.find = originals.regFind;
        Registration.findById = originals.regFindById;
        Registration.findOne = originals.regFindOne;
        FoodToken.find = originals.tokenFind;
        global.fetch = originals.fetch;
        process.env.RAZORPAY_KEY_ID = originals.rpKeyId;
        process.env.RAZORPAY_KEY_SECRET = originals.rpKeySecret;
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
});
