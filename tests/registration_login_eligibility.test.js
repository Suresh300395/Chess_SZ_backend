const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const CautionDeposit = require('../models/CautionDeposit');
const Registration = require('../models/Registration');
const University = require('../models/University');
const User = require('../models/User');
const PlayerMapping = require('../models/PlayerMapping');
const RoomAllotmentPlan = require('../models/RoomAllotmentPlan');
const HostelBlock = require('../models/HostelBlock');
const Payment = require('../models/Payment');

// Stub startup background sync before requiring registration router
CautionDeposit.deleteMany = async () => ({ deletedCount: 0 });
Registration.find = async () => [];

const registrationRouter = require('../routes/registration');
const {
    hasTravelDetails,
    isPlayerEligibleForLogin,
    isCoachEligibleForLogin,
    hasMeaningfulPlayerFields,
    hasMeaningfulCoachFields
} = registrationRouter.eligibilityHelpers;

function getPostRegistrationHandler() {
    const layer = registrationRouter.stack.find(
        (l) => l.route && l.route.path === '/' && l.route.methods.post
    );
    assert.ok(layer, 'POST / route handler must exist');
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createMockRes() {
    let statusCode = 200;
    let body = null;
    return {
        status(code) {
            statusCode = code;
            return this;
        },
        json(data) {
            body = data;
            return this;
        },
        getStatus: () => statusCode,
        getBody: () => body
    };
}

describe('Registration Login Eligibility & Empty Submission Guard', () => {
    const postHandler = getPostRegistrationHandler();
    let createdUsers = [];
    let savedRegistrations = [];

    before(() => {
        University.findOne = async () => ({
            _id: new mongoose.Types.ObjectId(),
            name: 'Aditya University',
            status: 'ACTIVE'
        });
        University.findByIdAndUpdate = async () => ({});
        University.find = () => ({ lean: async () => [] });
        PlayerMapping.find = (q) => {
            if (q && q.registrationId) return { select: () => ({ lean: async () => [] }) };
            return Promise.resolve([]);
        };
        RoomAllotmentPlan.find = () => ({ sort: () => ({ lean: async () => [] }) });
        HostelBlock.find = () => ({ lean: async () => [] });

        Registration.findOne = async () => null;
        Registration.findById = async () => null;
        Registration.prototype.save = async function () {
            if (!this._id) this._id = new mongoose.Types.ObjectId();
            (this.players || []).forEach((p) => {
                if (!p._id) p._id = new mongoose.Types.ObjectId();
            });
            (this.coaches || []).forEach((c) => {
                if (!c._id) c._id = new mongoose.Types.ObjectId();
            });
            savedRegistrations.push(this);
            return this;
        };

        User.findOne = async () => null;
        User.create = async (doc) => {
            const created = { _id: new mongoose.Types.ObjectId(), ...doc };
            createdUsers.push(created);
            return created;
        };
    });

    describe('Unit checks for eligibility helpers', () => {
        test('hasTravelDetails requires transportMode, transportNumber (for Train/Flight), arrivalDate, arrivalTime, departureDate', () => {
            assert.equal(hasTravelDetails({}), false);
            assert.equal(hasTravelDetails({ transportMode: 'Bus', arrivalDate: '2027-01-10', arrivalTime: '09:00', departureDate: '2027-01-15' }), true);
            assert.equal(hasTravelDetails({ transportMode: 'Train', arrivalDate: '2027-01-10', arrivalTime: '09:00', departureDate: '2027-01-15' }), false);
            assert.equal(hasTravelDetails({ transportMode: 'Train', transportNumber: '12727', arrivalDate: '2027-01-10', arrivalTime: '09:00', departureDate: '2027-01-15' }), true);
        });

        test('isPlayerEligibleForLogin requires mobile, food Yes/No, travel, and accommodation Yes/No', () => {
            const baseTravel = {
                transportMode: 'Bus',
                arrivalDate: '2027-01-10',
                arrivalTime: '09:00',
                departureDate: '2027-01-15',
                accommodation: 'Yes'
            };

            // Missing mobile
            assert.equal(isPlayerEligibleForLogin({ ...baseTravel, foodWilling: 'Yes' }), false);
            // Missing food Yes/No
            assert.equal(isPlayerEligibleForLogin({ ...baseTravel, mobileNo: '9876543210', foodWilling: '' }), false);
            // Missing travel
            assert.equal(isPlayerEligibleForLogin({ mobileNo: '9876543210', foodWilling: 'No', accommodation: 'No' }), false);
            // Missing accommodation
            assert.equal(isPlayerEligibleForLogin({
                mobileNo: '9876543210',
                foodWilling: 'Yes',
                transportMode: 'Bus',
                arrivalDate: '2027-01-10',
                arrivalTime: '09:00',
                departureDate: '2027-01-15',
                accommodation: ''
            }), false);
            // Complete with food No & accommodation No
            assert.equal(isPlayerEligibleForLogin({
                mobileNo: '9876543210',
                foodWilling: 'No',
                transportMode: 'Own',
                arrivalDate: '2027-01-10',
                arrivalTime: '09:00',
                departureDate: '2027-01-15',
                accommodation: 'No'
            }), true);
        });

        test('isCoachEligibleForLogin requires mobile, foodType/foodWilling, accommodation, and team travel', () => {
            const travel = {
                transportMode: 'Bus',
                arrivalDate: '2027-01-10',
                arrivalTime: '09:00',
                departureDate: '2027-01-15'
            };
            assert.equal(isCoachEligibleForLogin({ mobileNo: '9876543210', foodType: 'Veg', accommodation: 'Yes' }, {}), false);
            assert.equal(isCoachEligibleForLogin({ mobileNo: '9876543210', foodType: '', accommodation: 'Yes' }, travel), false);
            assert.equal(isCoachEligibleForLogin({ mobileNo: '9876543210', foodType: 'Veg', accommodation: '' }, travel), false);
            assert.equal(isCoachEligibleForLogin({ mobileNo: '9876543210', foodType: 'Non-Veg', accommodation: 'No' }, travel), true);
        });

        test('hasMeaningfulPlayerFields and hasMeaningfulCoachFields ignore empty stubs', () => {
            assert.equal(hasMeaningfulPlayerFields({ gender: 'Male' }), false);
            assert.equal(hasMeaningfulPlayerFields({ playerName: 'Ravi' }), true);
            assert.equal(hasMeaningfulCoachFields({ role: 'Coach', gender: 'Male' }), false);
            assert.equal(hasMeaningfulCoachFields({ mobileNo: '9876543210' }), true);
        });
    });

    describe('POST /api/registration enforcement', () => {
        test('Rejects completely empty submission without creating registration or user login', async () => {
            createdUsers = [];
            savedRegistrations = [];

            const req = {
                body: {
                    teamDetails: { universityName: 'Aditya University' },
                    commonPlayerDetails: { transportMode: '', arrivalDate: '', arrivalTime: '', departureDate: '', accommodation: '' },
                    players: [],
                    coaches: []
                }
            };
            const res = createMockRes();
            await postHandler(req, res);

            assert.equal(res.getStatus(), 400);
            assert.match(res.getBody().error, /Mobile Number.*Food.*Travel.*Accommodation/i);
            assert.equal(createdUsers.length, 0);
            assert.equal(savedRegistrations.length, 0);
        });

        test('Rejects submission when player only enters name or mobile without food/travel/accommodation', async () => {
            createdUsers = [];
            savedRegistrations = [];

            const req = {
                body: {
                    teamDetails: { universityName: 'Aditya University' },
                    commonPlayerDetails: { transportMode: '', arrivalDate: '', arrivalTime: '', departureDate: '', accommodation: '' },
                    players: [{ playerName: 'Test Player', mobileNo: '9876543210', foodWilling: '' }],
                    coaches: []
                }
            };
            const res = createMockRes();
            await postHandler(req, res);

            assert.equal(res.getStatus(), 400);
            assert.equal(createdUsers.length, 0);
            assert.equal(savedRegistrations.length, 0);
        });

        test('Generates login credentials ONLY for participant who fills mobile, food (Yes/No), travel, and accommodation', async () => {
            createdUsers = [];
            savedRegistrations = [];

            const req = {
                body: {
                    teamDetails: { universityName: 'Aditya University' },
                    commonPlayerDetails: {
                        transportMode: 'Bus',
                        arrivalDate: '2027-01-10',
                        arrivalTime: '09:00',
                        departureDate: '2027-01-15',
                        accommodation: 'Yes'
                    },
                    players: [
                        {
                            playerName: 'Complete Player',
                            mobileNo: '9876543210',
                            gender: 'Male',
                            dob: '2001-01-01',
                            foodWilling: 'No'
                        },
                        {
                            playerName: 'Partial Player No Mobile',
                            mobileNo: '',
                            gender: 'Male',
                            dob: '2001-02-02',
                            foodWilling: ''
                        },
                        {
                            playerName: 'Partial Player No Food',
                            mobileNo: '9876543211',
                            gender: 'Male',
                            dob: '2001-03-03',
                            foodWilling: ''
                        }
                    ],
                    coaches: []
                }
            };
            const res = createMockRes();
            await postHandler(req, res);

            assert.equal(res.getStatus(), 201);
            assert.equal(createdUsers.length, 1, 'Only 1 User login account should be created');
            assert.equal(createdUsers[0].username, '9876543210');
            assert.equal(res.getBody().summary.accountsCreated, 1);
            assert.equal(res.getBody().summary.createdCredentials.length, 1);
            assert.equal(res.getBody().summary.createdCredentials[0].mobile, '9876543210');
        });

        test('Allots rooms to ALL 2+ players when paying online together at registration', async () => {
            createdUsers = [];
            savedRegistrations = [];

            const uniId = new mongoose.Types.ObjectId();
            University.findOne = async () => ({
                _id: uniId,
                name: 'Aditya University',
                status: 'ACTIVE'
            });

            // 1 day meal: 50 + 100 + 100 = 250 per player => 500 total for 2 players
            Payment.find = () => ({ sort: async () => [] });
            Payment.findOne = async () => ({
                orderId: 'order_multi_123',
                paymentId: 'pay_multi_123',
                status: 'PAID',
                signatureVerified: true,
                actualAmount: 500,
                paidAt: new Date(),
                registrationId: null,
                save: async function () { return this; }
            });

            const planDocs = [
                {
                    _id: new mongoose.Types.ObjectId(),
                    universityId: uniId,
                    universityName: 'Aditya University',
                    normalizedUniversityName: 'adityauniversity',
                    category: 'Boys Hostel',
                    blockName: 'Block-F',
                    floor: 'First floor',
                    roomNumber: '109',
                    allotCount: 3,
                    roomCapacity: 3
                }
            ];
            RoomAllotmentPlan.find = () => ({ sort: () => ({ lean: async () => planDocs }) });
            RoomAllotmentPlan.updateMany = async () => ({ modifiedCount: 1 });
            Registration.find = () => ({ lean: async () => savedRegistrations });

            const mealPlan = [{ date: '2027-01-10', breakfast: true, lunch: true, dinner: true }];
            const req = {
                body: {
                    masterUniversityId: uniId.toString(),
                    teamDetails: { universityName: 'Aditya University' },
                    commonPlayerDetails: {
                        transportMode: 'Bus',
                        arrivalDate: '2027-01-10',
                        arrivalTime: '09:00',
                        departureDate: '2027-01-10',
                        accommodation: 'Yes'
                    },
                    onlinePayment: {
                        orderId: 'order_multi_123',
                        paymentId: 'pay_multi_123'
                    },
                    players: [
                        {
                            playerName: 'Paid Player One',
                            mobileNo: '9876543210',
                            gender: 'Male',
                            dob: '2001-01-01',
                            foodWilling: 'Yes',
                            mealPlan,
                            mealPaymentMode: 'Online'
                        },
                        {
                            playerName: 'Paid Player Two',
                            mobileNo: '9876543211',
                            gender: 'Male',
                            dob: '2001-02-02',
                            foodWilling: 'Yes',
                            mealPlan,
                            mealPaymentMode: 'Online'
                        }
                    ],
                    coaches: []
                }
            };

            const res = createMockRes();
            await postHandler(req, res);

            assert.equal(res.getStatus(), 201);
            const body = res.getBody();
            assert.equal(body.summary.accountsCreated, 2);
            assert.equal(body.summary.autoAllottedRoomsCount, 2);
            assert.equal(body.data.players[0].roomAllocation.roomNumber, '109');
            assert.equal(body.data.players[1].roomAllocation.roomNumber, '109');
        });

        test('PUT /:id/food-willing converts foodWilling No -> Yes (initializing mealPlan, mealTotalAmount, Offline/Pending) and blocks changing Paid players to No', async () => {
            const foodLayer = registrationRouter.stack.find(
                (l) => l.route && l.route.path === '/:id/food-willing' && l.route.methods.put
            );
            assert.ok(foodLayer, 'PUT /:id/food-willing route should exist');
            const putHandler = foodLayer.route.stack[foodLayer.route.stack.length - 1].handle;

            const regId = new mongoose.Types.ObjectId();
            const pNoId = new mongoose.Types.ObjectId();
            const pPaidId = new mongoose.Types.ObjectId();
            let saved = false;

            const mockReg = {
                _id: regId,
                universityName: 'Sri Krishnadevaraya University',
                players: [
                    {
                        _id: pNoId,
                        playerName: 'Player Food No',
                        foodWilling: 'No',
                        arrivalDate: '2026-12-01',
                        departureDate: '2026-12-05',
                        mealPlan: [],
                        mealTotalAmount: 0,
                        mealPaidAmount: 0,
                        mealPaymentMode: '',
                        mealPaymentStatus: ''
                    },
                    {
                        _id: pPaidId,
                        playerName: 'Player Already Paid',
                        foodWilling: 'Yes',
                        arrivalDate: '2026-12-01',
                        departureDate: '2026-12-05',
                        mealPlan: [],
                        mealTotalAmount: 1250,
                        mealPaidAmount: 1250,
                        mealPaymentMode: 'Online',
                        mealPaymentStatus: 'Paid'
                    }
                ],
                markModified: () => {},
                save: async () => {
                    saved = true;
                }
            };

            Registration.findById = async (id) => (String(id) === String(regId) ? mockReg : null);

            // 1. Switch pNoId from No -> Yes
            const resYes = createMockRes();
            await putHandler({
                params: { id: String(regId) },
                body: { playerIds: [String(pNoId)], foodWilling: 'Yes' }
            }, resYes);

            assert.equal(resYes.getStatus(), 200);
            assert.equal(saved, true);
            assert.equal(mockReg.players[0].foodWilling, 'Yes');
            assert.ok(mockReg.players[0].mealPlan.length > 0);
            assert.equal(mockReg.players[0].mealTotalAmount, 1250);
            assert.equal(mockReg.players[0].mealPaymentMode, 'Offline');
            assert.equal(mockReg.players[0].mealPaymentStatus, 'Pending');

            // 2. Reject switching already-Paid pPaidId from Yes -> No
            const resPaidNo = createMockRes();
            await putHandler({
                params: { id: String(regId) },
                body: { playerIds: [String(pPaidId)], foodWilling: 'No' }
            }, resPaidNo);

            assert.equal(resPaidNo.getStatus(), 400);
            assert.equal(mockReg.players[1].foodWilling, 'Yes');
        });
    });
});
