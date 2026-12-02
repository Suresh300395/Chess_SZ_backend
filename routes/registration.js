const mongoose = require('mongoose');
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const Registration = require('../models/Registration');
const CautionDeposit = require('../models/CautionDeposit');
const User = require('../models/User');
const HostelBlock = require('../models/HostelBlock');
const University = require('../models/University');
const PlayerMapping = require('../models/PlayerMapping');
const Payment = require('../models/Payment');
const { verifyToken, requireAdmin } = require('../Modules/authMiddleware');
const cryptoUtils = require('../utils/cryptoUtils');
const smsController = require('../controllers/smsController');
const { MEAL_PRICES, calculateMealPlanPricing } = require('../config/mealConfig');
const { getEffectiveRoomCapacity, autoAllotPlayersFromPlans } = require('../utils/roomAllotmentHelper');

const registrationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many registration requests. Please try again later.' }
});

const normAiuKey = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Resolves online Razorpay payment verification for a list of Online-opted player objects/patches.
 * Players already covered by a prior PAID Payment record (matched by mealOrderId/paymentId or aiuId)
 * are reconciled automatically without requiring a second payment in the current request.
 */
const resolveOnlinePaymentForSubmission = async (onlineTargets = [], onlinePayment = null) => {
    const activeTargets = onlineTargets.filter(
        t => t && t.mealPaymentMode === 'Online' && Number(t.mealTotalAmount || 0) > 0
    );
    if (activeTargets.length === 0) {
        return { verifiedCurrentPayment: null, prepaidPaymentsToLink: [] };
    }

    const paidDocs = await Payment.find({
        status: 'PAID',
        signatureVerified: true
    }).sort({ paidAt: -1 });

    const paidByAiu = new Map();
    const paidByOrder = new Map();
    for (const pd of paidDocs) {
        if (pd.orderId) paidByOrder.set(pd.orderId, pd);
        for (const ps of (pd.playersSummary || [])) {
            const k = normAiuKey(ps?.aiuId);
            if (k && !paidByAiu.has(k)) {
                paidByAiu.set(k, pd);
            }
        }
    }

    const unpaidTargets = [];
    const prepaidPaymentsToLink = [];
    const seenLinkIds = new Set();

    for (const target of activeTargets) {
        let matchedPrepaid = null;
        if (target.mealOrderId && paidByOrder.has(String(target.mealOrderId).trim())) {
            matchedPrepaid = paidByOrder.get(String(target.mealOrderId).trim());
        } else {
            const k = normAiuKey(target.aiuId);
            if (k && paidByAiu.has(k)) {
                matchedPrepaid = paidByAiu.get(k);
            }
        }

        // If the current submission explicitly carries a matching onlinePayment orderId, verify it via current flow
        if (
            matchedPrepaid &&
            onlinePayment?.orderId &&
            matchedPrepaid.orderId === String(onlinePayment.orderId).trim()
        ) {
            unpaidTargets.push(target);
            continue;
        }

        if (matchedPrepaid) {
            target.mealPaidAt = matchedPrepaid.paidAt || new Date();
            target.mealCollectedBy = 'Razorpay Online';
            target.mealPaymentStatus = 'Paid';
            if (!matchedPrepaid.registrationId && !seenLinkIds.has(String(matchedPrepaid._id))) {
                seenLinkIds.add(String(matchedPrepaid._id));
                prepaidPaymentsToLink.push(matchedPrepaid);
            }
        } else {
            unpaidTargets.push(target);
        }
    }

    const remainingAmount = unpaidTargets.reduce((sum, t) => sum + Number(t.mealTotalAmount || 0), 0);
    let verifiedCurrentPayment = null;

    if (remainingAmount > 0) {
        if (!onlinePayment?.orderId || !onlinePayment?.paymentId) {
            return {
                errorStatus: 400,
                errorMessage: 'Online payment verification details are required.'
            };
        }
        verifiedCurrentPayment = await Payment.findOne({
            orderId: String(onlinePayment.orderId).trim(),
            paymentId: String(onlinePayment.paymentId).trim(),
            status: 'PAID',
            signatureVerified: true,
            registrationId: null
        });
        if (!verifiedCurrentPayment) {
            return {
                errorStatus: 400,
                errorMessage: 'Online payment could not be verified. Please complete payment before submitting.'
            };
        }
        if (Number(verifiedCurrentPayment.actualAmount) !== Number(remainingAmount)) {
            return {
                errorStatus: 400,
                errorMessage: 'Paid meal amount does not match registration meal total.'
            };
        }
        unpaidTargets.forEach(t => {
            t.mealPaidAt = verifiedCurrentPayment.paidAt || new Date();
            t.mealCollectedBy = 'Razorpay Online';
        });
    }

    return { verifiedCurrentPayment, prepaidPaymentsToLink };
};

const searchLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many search requests. Please try again later.' }
});

/**
 * Helper: Escapes special regex characters in a query string
 */
const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Date helper functions for validation
 */
const getTodayDateString = () => {
    const today = new Date();
    const year = today.getFullYear();
    const month = String(today.getMonth() + 1).padStart(2, '0');
    const day = String(today.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const getMaxDobDateString = () => {
    const d = new Date();
    d.setFullYear(d.getFullYear() - 15);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

/**
 * Helper: Applies team-level common travel/accommodation defaults to a player object
 * when individual player fields are omitted.
 */
const mergeCommonPlayerDetails = (player, commonDetails) => {
    if (!commonDetails || typeof commonDetails !== 'object') return player;
    const transportMode = player.transportMode || commonDetails.transportMode || '';
    const needsTransportNo = transportMode === 'Train' || transportMode === 'Flight';
    return {
        ...player,
        transportMode,
        transportNumber: needsTransportNo
            ? (player.transportNumber ?? commonDetails.transportNumber ?? '')
            : (player.transportNumber || ''),
        arrivalDate: player.arrivalDate || commonDetails.arrivalDate || '',
        arrivalTime: player.arrivalTime || commonDetails.arrivalTime || '',
        departureDate: player.departureDate ?? commonDetails.departureDate ?? '',
        departureTime: player.departureTime ?? commonDetails.departureTime ?? '',
        accommodation: player.accommodation || commonDetails.accommodation || ''
    };
};

const sanitizeMealPlan = (mealPlan, foodWilling, arrivalDate = '', departureDate = '') => {
    return calculateMealPlanPricing(mealPlan, foodWilling, arrivalDate, departureDate);
};

const hasTravelDetails = (obj) => {
    if (!obj || typeof obj !== 'object') return false;
    const mode = String(obj.transportMode || '').trim();
    if (!mode) return false;
    if ((mode === 'Train' || mode === 'Flight') && !String(obj.transportNumber || '').trim()) {
        return false;
    }
    if (!String(obj.arrivalDate || '').trim()) return false;
    if (!String(obj.arrivalTime || '').trim()) return false;
    if (!String(obj.departureDate || '').trim()) return false;
    return true;
};

const isPlayerEligibleForLogin = (player) => {
    if (!player || typeof player !== 'object') return false;
    const cleanMobile = String(player.mobileNo || '').trim();
    if (!/^[6-9]\d{9}$/.test(cleanMobile)) return false;
    if (player.foodWilling !== 'Yes' && player.foodWilling !== 'No') return false;
    if (player.accommodation !== 'Yes' && player.accommodation !== 'No') return false;
    return hasTravelDetails(player);
};

const isCoachEligibleForLogin = (coach, commonDetails, teamPlayers = []) => {
    if (!coach || typeof coach !== 'object') return false;
    const cleanMobile = String(coach.mobileNo || '').trim();
    if (!/^[6-9]\d{9}$/.test(cleanMobile)) return false;
    const hasFood = ['Veg', 'Non-Veg'].includes(coach.foodType) || ['Yes', 'No'].includes(coach.foodWilling);
    if (!hasFood) return false;
    if (coach.accommodation !== 'Yes' && coach.accommodation !== 'No') return false;
    return hasTravelDetails(commonDetails) || (Array.isArray(teamPlayers) && teamPlayers.some(hasTravelDetails));
};

const hasMeaningfulPlayerFields = (player) => {
    if (!player || typeof player !== 'object') return false;
    return Boolean(
        String(player.playerName || '').trim() ||
        String(player.fideId || '').trim() ||
        String(player.aiuId || '').trim() ||
        String(player.mobileNo || '').trim() ||
        String(player.dob || '').trim() ||
        player.foodWilling === 'Yes' ||
        player.foodWilling === 'No'
    );
};

const hasMeaningfulCoachFields = (coach) => {
    if (!coach || typeof coach !== 'object') return false;
    return Boolean(
        String(coach.name || '').trim() ||
        String(coach.mobileNo || '').trim() ||
        String(coach.mailId || '').trim() ||
        String(coach.foodType || '').trim()
    );
};

/**
 * Helper: Creates or links a User login account only when a valid mobile number is provided
 */
const createOrLinkParticipantAccount = async ({
    mobile,
    name,
    role,
    registrationId,
    participantId,
    participantType,
    defaultPassword,
    createdUserIds,
    createdCredentials
}) => {
    const cleanMobile = String(mobile || '').trim();
    if (!cleanMobile || !/^[6-9]\d{9}$/.test(cleanMobile)) {
        return false;
    }

    const displayName = (name || '').trim() || (role === 'player' ? 'Player' : 'Coach');
    let existingUser = await User.findOne({ username: cleanMobile });

    if (!existingUser) {
        const newUser = await User.create({
            username: cleanMobile,
            name: displayName,
            password: defaultPassword,
            mobile: cleanMobile,
            role,
            registrationId,
            participantId,
            participantType
        });
        createdUserIds.push(newUser._id);
        createdCredentials.push({
            name: displayName,
            mobile: cleanMobile,
            password: defaultPassword,
            role
        });
        return true;
    }

    if (['admin', 'superadmin'].includes(existingUser.role)) {
        console.warn(`Participant registration skipped overriding admin account ${cleanMobile}`);
        return false;
    }

    existingUser.registrationId = registrationId;
    existingUser.participantId = participantId;
    existingUser.participantType = participantType;
    if (!existingUser.name && name) existingUser.name = displayName;
    await existingUser.save();
    createdCredentials.push({
        name: existingUser.name || displayName,
        mobile: cleanMobile,
        password: defaultPassword,
        role
    });
    return true;
};

/**
 * Helper: Validates non-empty player fields without blocking partial/incomplete submissions
 */
const validateOptionalPlayerFields = (p, label, { todayStr, maxDobStr, mobileRegex, numberRegex }) => {
    if (p.playerName && numberRegex.test(p.playerName)) {
        return `${label}: Name cannot contain numbers`;
    }
    if (p.mobileNo && !mobileRegex.test(String(p.mobileNo).trim())) {
        return `${label}: Mobile number must be exactly 10 digits starting with 6, 7, 8, or 9`;
    }
    if (p.dob) {
        if (p.dob > todayStr) return `${label}: Date of birth cannot be in the future`;
        if (p.dob > maxDobStr) return `${label}: Player must be at least 15 years old (DOB must be on or before ${maxDobStr})`;
    }
    if (p.arrivalDate && p.arrivalDate < todayStr) {
        return `${label}: Arrival date cannot be in the past`;
    }
    if (p.departureDate) {
        if (p.departureDate < todayStr) return `${label}: Departure date cannot be in the past`;
        if (p.arrivalDate && p.departureDate < p.arrivalDate) return `${label}: Departure date cannot be before arrival date`;
    }
    return null;
};

/**
 * Helper: Validates non-empty coach fields without blocking partial/incomplete submissions
 */
const validateOptionalCoachFields = (c, label, { mobileRegex, numberRegex }) => {
    if (c.name && numberRegex.test(c.name)) {
        return `${label}: Name cannot contain numbers`;
    }
    if (c.mobileNo && !mobileRegex.test(String(c.mobileNo).trim())) {
        return `${label}: Mobile number must be exactly 10 digits starting with 6, 7, 8, or 9`;
    }
    if (c.mailId && !/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,4}$/i.test(String(c.mailId).trim())) {
        return `${label}: Valid email address is required`;
    }
    return null;
};

/**
 * Helper: Syncs saved Registration players back to matching PlayerMapping rows
 */
const syncSavedPlayersWithMappings = async (regDoc) => {
    try {
        if (!regDoc || !regDoc.universityName) return;
        const normUni = University.normalize(regDoc.universityName);
        if (!normUni) return;

        const mappings = await PlayerMapping.find({ normalizedUniversityName: normUni });
        if (!mappings || mappings.length === 0) return;

        const normAiu = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const normName = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');

        let regModified = false;
        let anyMappingUpdated = false;

        for (const mapping of mappings) {
            let matchedPlayer = null;
            if (mapping.normalizedAiuId) {
                matchedPlayer = (regDoc.players || []).find(p => p.aiuId && normAiu(p.aiuId) === mapping.normalizedAiuId);
            }
            if (!matchedPlayer && mapping.playerName) {
                const targetName = normName(mapping.playerName);
                if (mapping.dob) {
                    matchedPlayer = (regDoc.players || []).find(
                        p => normName(p.playerName) === targetName && p.dob === mapping.dob
                    );
                }
                if (!matchedPlayer) {
                    const nameHits = (regDoc.players || []).filter(p => normName(p.playerName) === targetName);
                    if (nameHits.length === 1) matchedPlayer = nameHits[0];
                }
            }

            let changed = false;
            if (!mapping.registrationId || String(mapping.registrationId) !== String(regDoc._id)) {
                mapping.registrationId = regDoc._id;
                changed = true;
            }
            if (matchedPlayer) {
                if (!mapping.syncedRegistrationPlayerId || String(mapping.syncedRegistrationPlayerId) !== String(matchedPlayer._id)) {
                    mapping.syncedRegistrationPlayerId = matchedPlayer._id;
                    changed = true;
                }
                if (!matchedPlayer.aiuId && mapping.aiuId) {
                    matchedPlayer.aiuId = mapping.aiuId;
                    regModified = true;
                }
                if (!mapping.dob && matchedPlayer.dob) {
                    mapping.dob = matchedPlayer.dob;
                    changed = true;
                }
            }
            if (changed) {
                await mapping.save();
                anyMappingUpdated = true;
            }
        }

        if (regModified) {
            await regDoc.save();
        }
        if (anyMappingUpdated || regModified) {
            try {
                const io = require('../socket').getIO();
                io.emit('playerMappingUpdated');
                io.emit('universityUpdated');
            } catch (_) {}
        }
    } catch (err) {
        console.error('Note: PlayerMapping sync after registration:', err.message);
    }
};

/**
 * POST /api/registration/calculate-meal-amount
 * Calculates per-day and total meal amounts on the backend
 */
router.post('/calculate-meal-amount', (req, res) => {
    try {
        const { mealPlan = [], foodWilling = 'Yes', arrivalDate = '', departureDate = '' } = req.body || {};
        const calculated = calculateMealPlanPricing(mealPlan, foodWilling, arrivalDate, departureDate);
        res.status(200).json({
            prices: MEAL_PRICES,
            mealPlan: calculated.mealPlan,
            totalAmount: calculated.totalAmount
        });
    } catch (error) {
        console.error('Error calculating meal amount:', error);
        res.status(500).json({ error: 'Failed to calculate meal amount' });
    }
});

/**
 * GET /api/registration/search-universities
 * Public debounced search for existing universities with sanitized records
 */
router.get('/search-universities', searchLimiter, async (req, res) => {
    try {
        const query = (req.query.q || req.query.query || '').trim();
        if (!query || query.length < 2) {
            return res.json([]);
        }

        const escaped = escapeRegex(query);
        const universities = await Registration.find(
            { universityName: { $regex: escaped, $options: 'i' } }
        ).sort({ createdAt: -1 }).limit(15).lean();

        const results = universities.map(uni => ({
            _id: uni._id,
            universityName: uni.universityName,
            universityContact: uni.universityContact,
            universityEmail: uni.universityEmail || uni.address || '',
            address: uni.address || uni.universityEmail || '',
            players: (uni.players || []).map(p => {
                const priced = calculateMealPlanPricing(p.mealPlan, p.foodWilling, p.arrivalDate, p.departureDate);
                return {
                    _id: p._id,
                    playerName: p.playerName,
                    fideId: p.fideId || '',
                    aiuId: p.aiuId || '',
                    mobileNo: p.mobileNo,
                    gender: p.gender,
                    dob: p.dob,
                    foodWilling: p.foodWilling || '',
                    mealPlan: p.foodWilling === 'Yes' ? priced.mealPlan : [],
                    mealTotalAmount: p.foodWilling === 'Yes' ? (p.mealTotalAmount || priced.totalAmount) : 0,
                    mealPaymentMode: p.mealPaymentMode || '',
                    mealPaymentStatus: p.mealPaymentStatus || '',
                    transportMode: p.transportMode,
                    transportNumber: p.transportNumber || '',
                    arrivalDate: p.arrivalDate,
                    arrivalTime: p.arrivalTime,
                    departureDate: p.departureDate,
                    departureTime: p.departureTime,
                    accommodation: p.accommodation,
                    photo: p.photo || '',
                    roomAllocation: p.roomAllocation
                };
            }),
            coaches: (uni.coaches || []).map(c => ({
                _id: c._id,
                role: c.role,
                name: c.name,
                mobileNo: c.mobileNo,
                mailId: c.mailId,
                gender: c.gender,
                foodType: c.foodType,
                accommodation: c.accommodation,
                photo: c.photo || '',
                roomAllocation: c.roomAllocation
            }))
        }));

        res.json(results);
    } catch (error) {
        console.error('Error searching universities:', error);
        res.status(500).json({ error: 'Failed to search universities' });
    }
});

/**
 * GET /api/registration/university/:id
 * Public endpoint to fetch full registration record of an existing university
 */
router.get('/university/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Invalid university ID' });
        }

        const university = await Registration.findById(id).lean();
        if (!university) {
            return res.status(404).json({ error: 'University not found' });
        }

        res.json({
            _id: university._id,
            universityName: university.universityName,
            universityContact: university.universityContact,
            universityEmail: university.universityEmail || university.address || '',
            address: university.address || university.universityEmail || '',
            players: (university.players || []).map(p => {
                const priced = calculateMealPlanPricing(p.mealPlan, p.foodWilling, p.arrivalDate, p.departureDate);
                return {
                    _id: p._id,
                    playerName: p.playerName,
                    fideId: p.fideId || '',
                    aiuId: p.aiuId || '',
                    mobileNo: p.mobileNo,
                    gender: p.gender,
                    dob: p.dob,
                    foodWilling: p.foodWilling || '',
                    mealPlan: p.foodWilling === 'Yes' ? priced.mealPlan : [],
                    mealTotalAmount: p.foodWilling === 'Yes' ? (p.mealTotalAmount || priced.totalAmount) : 0,
                    mealPaymentMode: p.mealPaymentMode || '',
                    mealPaymentStatus: p.mealPaymentStatus || '',
                    transportMode: p.transportMode,
                    transportNumber: p.transportNumber || '',
                    arrivalDate: p.arrivalDate,
                    arrivalTime: p.arrivalTime,
                    departureDate: p.departureDate,
                    departureTime: p.departureTime,
                    accommodation: p.accommodation,
                    photo: p.photo || '',
                    roomAllocation: p.roomAllocation
                };
            }),
            coaches: (university.coaches || []).map(c => ({
                _id: c._id,
                role: c.role,
                name: c.name,
                mobileNo: c.mobileNo,
                mailId: c.mailId,
                gender: c.gender,
                foodType: c.foodType,
                accommodation: c.accommodation,
                photo: c.photo || '',
                roomAllocation: c.roomAllocation
            }))
        });
    } catch (error) {
        console.error('Error fetching university:', error);
        res.status(500).json({ error: 'Failed to fetch university details' });
    }
});

/**
 * POST /api/registration
 * Handles new university registration as well as adding new members to an existing university
 */
router.post('/', registrationLimiter, async (req, res) => {
    try {
        const { universityId, masterUniversityId, teamDetails, commonPlayerDetails, players: rawPlayers = [], coaches = [], onlinePayment = null } = req.body;
        const players = Array.isArray(rawPlayers)
            ? rawPlayers.map(p => (p && !p._id ? mergeCommonPlayerDetails(p, commonPlayerDetails) : p))
            : [];

        const mobileRegex = /^[6-9]\d{9}$/;
        const numberRegex = /[0-9]/;
        const todayStr = getTodayDateString();
        const maxDobStr = getMaxDobDateString();

        if (!teamDetails?.universityName || numberRegex.test(teamDetails.universityName)) {
            return res.status(400).json({ error: 'University name cannot contain numbers' });
        }

        const trimmedUniName = teamDetails.universityName.trim();
        const escapedUniName = escapeRegex(trimmedUniName);

        // Check if an existing university was selected by ID or matches by exact name in Registration
        let existingUniversity = null;

        if (universityId) {
            if (!mongoose.Types.ObjectId.isValid(universityId)) {
                return res.status(400).json({ error: 'Invalid university ID provided' });
            }
            existingUniversity = await Registration.findById(universityId);
        }

        if (!existingUniversity) {
            // Case-insensitive exact name match to detect existing university in Registration
            existingUniversity = await Registration.findOne({
                universityName: new RegExp(`^${escapedUniName}$`, 'i')
            });
        }

        const defaultPassword = process.env.DEFAULT_USER_PASSWORD || 'Aditya@123';

        // =========================================================================
        // CASE A: EXISTING UNIVERSITY DETECTED (REUSE & APPEND)
        // =========================================================================
        if (existingUniversity) {
            const authoritativePlayerIds = new Set(existingUniversity.players.map(p => p._id.toString()));
            const authoritativeCoachIds = new Set(existingUniversity.coaches.map(c => c._id.toString()));

            const submittedExistingPlayers = [];
            const genuinelyNewPlayers = [];

            if (Array.isArray(players)) {
                for (let i = 0; i < players.length; i++) {
                    const p = players[i];
                    if (p._id) {
                        const pid = String(p._id);
                        if (!authoritativePlayerIds.has(pid)) {
                            return res.status(400).json({
                                error: `Invalid player ID: '${p._id}' does not belong to the selected university.`
                            });
                        }
                        submittedExistingPlayers.push(p);
                    } else if (hasMeaningfulPlayerFields(p)) {
                        genuinelyNewPlayers.push(p);
                    }
                }
            }

            const submittedExistingCoaches = [];
            const genuinelyNewCoaches = [];

            if (Array.isArray(coaches)) {
                for (let i = 0; i < coaches.length; i++) {
                    const c = coaches[i];
                    if (c._id) {
                        const cid = String(c._id);
                        if (!authoritativeCoachIds.has(cid)) {
                            return res.status(400).json({
                                error: `Invalid coach ID: '${c._id}' does not belong to the selected university.`
                            });
                        }
                        submittedExistingCoaches.push(c);
                    } else if (hasMeaningfulCoachFields(c)) {
                        genuinelyNewCoaches.push(c);
                    }
                }
            }

            // Check if any existing saved player has newly filled previously-empty fields
            const existingPlayerMap = new Map(existingUniversity.players.map(p => [p._id.toString(), p]));
            const existingPlayerUpdates = [];

            for (let i = 0; i < submittedExistingPlayers.length; i++) {
                const sub = submittedExistingPlayers[i];
                const dbPlayer = existingPlayerMap.get(String(sub._id));
                if (!dbPlayer) continue;

                const subMobile = String(sub.mobileNo || '').trim();
                const hadNoMobile = !String(dbPlayer.mobileNo || '').trim();
                const newlyFilledMobile = hadNoMobile && Boolean(subMobile);
                const wasEligibleBefore = isPlayerEligibleForLogin(dbPlayer);
                const fillableFields = [
                    'playerName', 'fideId', 'aiuId', 'mobileNo', 'gender', 'dob',
                    'foodWilling', 'transportMode', 'transportNumber', 'arrivalDate',
                    'arrivalTime', 'departureDate', 'departureTime', 'accommodation'
                ];

                const patch = {};
                let hasPatch = false;
                for (const field of fillableFields) {
                    const currentVal = String(dbPlayer[field] || '').trim();
                    const incomingVal = String(sub[field] || '').trim();
                    // Players saved without a mobile number or incomplete registration may carry legacy defaults;
                    // allow setting foodWilling and accommodation when their details/payment are completed later.
                    const allowFoodOverwrite =
                        field === 'foodWilling' &&
                        (hadNoMobile || (!wasEligibleBefore && !dbPlayer.mealPaymentStatus)) &&
                        (incomingVal === 'Yes' || incomingVal === 'No');
                    const allowAccommodationOverwrite =
                        field === 'accommodation' &&
                        (hadNoMobile || (!wasEligibleBefore && !dbPlayer.mealPaymentStatus)) &&
                        (incomingVal === 'Yes' || incomingVal === 'No');
                    if ((!currentVal || allowFoodOverwrite || allowAccommodationOverwrite) && incomingVal) {
                        patch[field] = field === 'mobileNo' || field === 'playerName' || field === 'fideId' || field === 'aiuId'
                            ? incomingVal
                            : sub[field];
                        hasPatch = true;
                    }
                }

                const effectiveFoodWilling = patch.foodWilling || dbPlayer.foodWilling;
                if (
                    effectiveFoodWilling === 'Yes' &&
                    (!dbPlayer.mealPlan || dbPlayer.mealPlan.length === 0) &&
                    Array.isArray(sub.mealPlan) &&
                    sub.mealPlan.length > 0
                ) {
                    const priced = sanitizeMealPlan(
                        sub.mealPlan,
                        effectiveFoodWilling,
                        patch.arrivalDate || sub.arrivalDate || dbPlayer.arrivalDate,
                        patch.departureDate || sub.departureDate || dbPlayer.departureDate
                    );
                    if (priced.mealPlan.length > 0) {
                        patch.mealPlan = priced.mealPlan;
                        patch.mealTotalAmount = priced.totalAmount;
                        if (sub.mealPaymentMode) {
                            patch.mealPaymentMode = String(sub.mealPaymentMode).trim();
                            patch.mealPaymentStatus = patch.mealPaymentMode === 'Online' ? 'Paid' : 'Pending';
                        }
                        hasPatch = true;
                    }
                }

                if (hasPatch) {
                    const errMsg = validateOptionalPlayerFields(patch, `Existing Player ${i + 1}`, {
                        todayStr,
                        maxDobStr,
                        mobileRegex,
                        numberRegex
                    });
                    if (errMsg) {
                        return res.status(400).json({ error: errMsg });
                    }
                    existingPlayerUpdates.push({ dbPlayer, patch, newlyFilledMobile, wasEligibleBefore });
                }
            }

            // Also allow filling previously-empty university contact / email
            const incomingUniContact = String(teamDetails?.universityContact || '').trim();
            const incomingUniEmail = String(teamDetails?.universityEmail || teamDetails?.email || teamDetails?.address || '').trim();
            if (incomingUniContact && !mobileRegex.test(incomingUniContact)) {
                return res.status(400).json({ error: 'University contact must be exactly 10 digits starting with 6, 7, 8, or 9' });
            }
            if (incomingUniEmail && incomingUniEmail.includes('@') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(incomingUniEmail)) {
                return res.status(400).json({ error: 'Valid university email is required' });
            }
            const willUpdateTeamContact = !existingUniversity.universityContact && Boolean(incomingUniContact);
            const willUpdateTeamEmail = !(existingUniversity.universityEmail || existingUniversity.address) && Boolean(incomingUniEmail);

            if (
                genuinelyNewPlayers.length === 0 &&
                genuinelyNewCoaches.length === 0 &&
                existingPlayerUpdates.length === 0 &&
                !willUpdateTeamContact &&
                !willUpdateTeamEmail
            ) {
                return res.status(400).json({
                    error: 'No new details or participants were added to update for this university.'
                });
            }

            const totalPlayersAfterAppend = (existingUniversity.players?.length || 0) + genuinelyNewPlayers.length;
            if (totalPlayersAfterAppend > 6) {
                return res.status(400).json({
                    error: `Cannot add ${genuinelyNewPlayers.length} player(s). University already has ${existingUniversity.players?.length || 0} registered player(s). Maximum allowed is 6 players (4 Main + 2 Reserves).`
                });
            }

            const totalCoachesAfterAppend = (existingUniversity.coaches?.length || 0) + genuinelyNewCoaches.length;
            if (totalCoachesAfterAppend > 2) {
                return res.status(400).json({
                    error: `Cannot add ${genuinelyNewCoaches.length} coach/manager(s). University already has ${existingUniversity.coaches?.length || 0} registered coach/manager(s). Maximum allowed is 2 Coach/Manager members.`
                });
            }

            // Validate non-empty fields for genuinely new players
            for (let i = 0; i < genuinelyNewPlayers.length; i++) {
                const errMsg = validateOptionalPlayerFields(genuinelyNewPlayers[i], `New Player ${i + 1}`, {
                    todayStr,
                    maxDobStr,
                    mobileRegex,
                    numberRegex
                });
                if (errMsg) return res.status(400).json({ error: errMsg });
            }

            // Validate non-empty fields for genuinely new coaches
            for (let i = 0; i < genuinelyNewCoaches.length; i++) {
                const errMsg = validateOptionalCoachFields(genuinelyNewCoaches[i], `New Coach/Manager ${i + 1}`, {
                    mobileRegex,
                    numberRegex
                });
                if (errMsg) return res.status(400).json({ error: errMsg });
            }

            // Duplicate checks in the submitted new entries & newly filled existing mobiles
            const seenMobilesInForm = new Map();
            const seenEmailsInForm = new Map();

            for (let i = 0; i < existingPlayerUpdates.length; i++) {
                const mob = existingPlayerUpdates[i].newlyFilledMobile ? existingPlayerUpdates[i].patch.mobileNo : '';
                if (mob) {
                    if (seenMobilesInForm.has(mob)) {
                        return res.status(400).json({
                            error: `Duplicate mobile number '${mob}' in form.`
                        });
                    }
                    seenMobilesInForm.set(mob, `Existing Player ${i + 1}`);
                }
            }

            for (let i = 0; i < genuinelyNewPlayers.length; i++) {
                const mob = genuinelyNewPlayers[i].mobileNo?.trim();
                if (mob) {
                    if (seenMobilesInForm.has(mob)) {
                        return res.status(400).json({
                            error: `Duplicate mobile number '${mob}' in form (New Player ${i + 1} and ${seenMobilesInForm.get(mob)}). Each participant must have a unique mobile number.`
                        });
                    }
                    seenMobilesInForm.set(mob, `New Player ${i + 1}`);
                }
            }

            for (let i = 0; i < genuinelyNewCoaches.length; i++) {
                const mob = genuinelyNewCoaches[i].mobileNo?.trim();
                const email = genuinelyNewCoaches[i].mailId?.trim().toLowerCase();

                if (mob) {
                    if (seenMobilesInForm.has(mob)) {
                        return res.status(400).json({
                            error: `Duplicate mobile number '${mob}' in form (New Coach/Manager ${i + 1} and ${seenMobilesInForm.get(mob)}). Each participant must have a unique mobile number.`
                        });
                    }
                    seenMobilesInForm.set(mob, `New Coach/Manager ${i + 1}`);
                }

                if (email) {
                    if (seenEmailsInForm.has(email)) {
                        return res.status(400).json({
                            error: `Duplicate email '${email}' in form (New Coach/Manager ${i + 1} and Coach/Manager ${seenEmailsInForm.get(email)}). Each coach must have a unique email address.`
                        });
                    }
                    seenEmailsInForm.set(email, i + 1);
                }
            }

            // Check for duplicate mobile numbers against existing registrations in DB
            const allSubmittedNewMobiles = Array.from(seenMobilesInForm.keys());
            if (allSubmittedNewMobiles.length > 0) {
                const existingWithMobile = await Registration.findOne({
                    $or: [
                        { 'players.mobileNo': { $in: allSubmittedNewMobiles } },
                        { 'coaches.mobileNo': { $in: allSubmittedNewMobiles } }
                    ]
                });

                if (existingWithMobile) {
                    for (const mob of allSubmittedNewMobiles) {
                        const existingPlayer = existingWithMobile.players?.find(p => p.mobileNo === mob);
                        if (existingPlayer) {
                            return res.status(400).json({
                                error: `Mobile number '${mob}' is already registered for player '${existingPlayer.playerName}' (${existingWithMobile.universityName}). Duplicate entries are not allowed.`
                            });
                        }
                        const existingCoach = existingWithMobile.coaches?.find(c => c.mobileNo === mob);
                        if (existingCoach) {
                            return res.status(400).json({
                                error: `Mobile number '${mob}' is already registered for coach '${existingCoach.name}' (${existingWithMobile.universityName}). Duplicate entries are not allowed.`
                            });
                        }
                    }
                }
            }

            // Check for duplicate coach email IDs against existing registrations in DB
            const allSubmittedNewEmails = Array.from(seenEmailsInForm.keys());
            if (allSubmittedNewEmails.length > 0) {
                const emailRegexList = allSubmittedNewEmails.map(e => new RegExp(`^${escapeRegex(e)}$`, 'i'));
                const existingWithEmail = await Registration.findOne({
                    'coaches.mailId': { $in: emailRegexList }
                });

                if (existingWithEmail) {
                    for (const email of allSubmittedNewEmails) {
                        const existingCoach = existingWithEmail.coaches?.find(c => (c.mailId || '').toLowerCase() === email);
                        if (existingCoach) {
                            return res.status(400).json({
                                error: `Email address '${existingCoach.mailId}' is already registered for coach '${existingCoach.name}' (${existingWithEmail.universityName}). Duplicate entries are not allowed.`
                            });
                        }
                    }
                }
            }

            // Build new subdocuments to append
            const playersToPush = genuinelyNewPlayers.map(p => {
                const priced = sanitizeMealPlan(p.mealPlan, p.foodWilling, p.arrivalDate, p.departureDate);
                return {
                    _id: new mongoose.Types.ObjectId(),
                    playerName: (p.playerName || '').trim(),
                    fideId: (p.fideId || '').trim(),
                    aiuId: (p.aiuId || '').trim(),
                    mobileNo: (p.mobileNo || '').trim(),
                    gender: p.gender || '',
                    dob: p.dob || '',
                    foodWilling: p.foodWilling || '',
                    mealPlan: priced.mealPlan,
                    mealTotalAmount: priced.totalAmount,
                    mealPaymentMode: p.foodWilling === 'Yes' ? (p.mealPaymentMode || '') : '',
                    mealPaymentStatus: p.foodWilling === 'Yes' && p.mealPaymentMode ? (p.mealPaymentMode === 'Online' ? 'Paid' : 'Pending') : '',
                    transportMode: p.transportMode || '',
                    transportNumber: p.transportNumber || '',
                    arrivalDate: p.arrivalDate || '',
                    arrivalTime: p.arrivalTime || '',
                    departureDate: p.departureDate || '',
                    departureTime: p.departureTime || '',
                    accommodation: p.accommodation || '',
                    photo: p.photo || ''
                };
            });

            const coachesToPush = genuinelyNewCoaches.map(c => ({
                _id: new mongoose.Types.ObjectId(),
                role: c.role || 'Coach',
                name: (c.name || '').trim(),
                mobileNo: (c.mobileNo || '').trim(),
                mailId: (c.mailId || '').trim().toLowerCase(),
                gender: c.gender || '',
                foodType: c.foodType || '',
                accommodation: c.accommodation || '',
                photo: c.photo || ''
            }));

            // Validate online Razorpay payment if any player opted for Online mode
            const onlineTargetsCaseA = [
                ...existingPlayerUpdates.map(item => ({
                    ...item.patch,
                    aiuId: item.patch.aiuId || item.dbPlayer.aiuId || '',
                    _targetRef: item.patch
                })),
                ...playersToPush.map(p => ({
                    ...p,
                    _targetRef: p
                }))
            ].filter(t => t.mealPaymentMode === 'Online' && Number(t.mealTotalAmount || 0) > 0);

            const onlineResolutionCaseA = await resolveOnlinePaymentForSubmission(
                onlineTargetsCaseA.map(t => t._targetRef),
                onlinePayment
            );
            if (onlineResolutionCaseA.errorStatus) {
                return res.status(onlineResolutionCaseA.errorStatus).json({ error: onlineResolutionCaseA.errorMessage });
            }
            const verifiedOnlinePaymentCaseA = onlineResolutionCaseA.verifiedCurrentPayment;
            const prepaidPaymentsToLinkCaseA = onlineResolutionCaseA.prepaidPaymentsToLink || [];

            // Apply patches to existing university & existing players with newly filled fields
            if (willUpdateTeamContact) existingUniversity.universityContact = incomingUniContact;
            if (willUpdateTeamEmail) {
                existingUniversity.universityEmail = incomingUniEmail;
                existingUniversity.address = incomingUniEmail;
            }
            const newlyEligiblePlayers = [];
            for (const item of existingPlayerUpdates) {
                Object.assign(item.dbPlayer, item.patch);
                if (!item.wasEligibleBefore && isPlayerEligibleForLogin(item.dbPlayer)) {
                    newlyEligiblePlayers.push(item.dbPlayer);
                }
            }
            if (playersToPush.length > 0) existingUniversity.players.push(...playersToPush);
            if (coachesToPush.length > 0) existingUniversity.coaches.push(...coachesToPush);

            const updatedRegistration = await existingUniversity.save();
            if (verifiedOnlinePaymentCaseA) {
                verifiedOnlinePaymentCaseA.registrationId = updatedRegistration._id;
                await verifiedOnlinePaymentCaseA.save();
            }
            for (const preDoc of prepaidPaymentsToLinkCaseA) {
                preDoc.registrationId = updatedRegistration._id;
                await preDoc.save();
            }

            // Create accounts ONLY for participants who filled Mobile Number, Food (Yes/No), Travel, and Accommodation
            const createdUserIds = [];
            const pushedPlayerIds = playersToPush.map(p => p._id);
            const pushedCoachIds = coachesToPush.map(c => c._id);
            let accountsCreated = 0;
            const createdCredentials = [];

            try {
                const eligiblePlayersCaseA = [
                    ...newlyEligiblePlayers,
                    ...playersToPush.filter(isPlayerEligibleForLogin)
                ];
                for (const p of eligiblePlayersCaseA) {
                    const created = await createOrLinkParticipantAccount({
                        mobile: p.mobileNo,
                        name: p.playerName,
                        role: 'player',
                        registrationId: existingUniversity._id,
                        participantId: p._id,
                        participantType: 'player',
                        defaultPassword,
                        createdUserIds,
                        createdCredentials
                    });
                    if (created) accountsCreated++;
                }

                const eligibleCoachesCaseA = coachesToPush.filter(c =>
                    isCoachEligibleForLogin(c, commonPlayerDetails, updatedRegistration.players)
                );
                for (const c of eligibleCoachesCaseA) {
                    const created = await createOrLinkParticipantAccount({
                        mobile: c.mobileNo,
                        name: c.name,
                        role: 'coach',
                        registrationId: existingUniversity._id,
                        participantId: c._id,
                        participantType: 'coach',
                        defaultPassword,
                        createdUserIds,
                        createdCredentials
                    });
                    if (created) accountsCreated++;
                }
            } catch (creationErr) {
                console.error('Account creation failed during existing university update. Rolling back:', creationErr);
                if (createdUserIds.length > 0) {
                    await User.deleteMany({ _id: { $in: createdUserIds } });
                }
                if (pushedPlayerIds.length > 0 || pushedCoachIds.length > 0) {
                    await Registration.findByIdAndUpdate(existingUniversity._id, {
                        $pull: {
                            ...(pushedPlayerIds.length > 0 ? { players: { _id: { $in: pushedPlayerIds } } } : {}),
                            ...(pushedCoachIds.length > 0 ? { coaches: { _id: { $in: pushedCoachIds } } } : {})
                        }
                    });
                }
                throw creationErr;
            }

            await syncSavedPlayersWithMappings(updatedRegistration);

            let autoAllottedRoomsCount = 0;
            try {
                autoAllottedRoomsCount = await autoAllotPlayersFromPlans(updatedRegistration, isPlayerEligibleForLogin, {
                    masterUniversityId
                });
            } catch (allotErr) {
                console.error('Note: Room allotment plan sync (Case A):', allotErr);
            }

            try {
                require('../socket').getIO().emit('dataUpdated');
            } catch (socketErr) {
                console.error('Socket emit error:', socketErr);
            }

            return res.status(200).json({
                message: 'Registration updated successfully',
                data: updatedRegistration,
                summary: {
                    totalPlayers: updatedRegistration.players?.length || 0,
                    totalCoaches: updatedRegistration.coaches?.length || 0,
                    newPlayersAdded: playersToPush.length,
                    newCoachesAdded: coachesToPush.length,
                    accountsCreated,
                    autoAllottedRoomsCount,
                    createdCredentials,
                    sampleCredentials: createdCredentials[0] || null,
                    isExistingUniversity: true
                }
            });
        }

        // =========================================================================
        // CASE C: NEW UNIVERSITY REGISTRATION
        // =========================================================================
        // Strict Validation: The university MUST exist in the University Master database
        const normUni = University.normalize(trimmedUniName);
        let masterUniversity = null;

        if (masterUniversityId && mongoose.Types.ObjectId.isValid(masterUniversityId)) {
            masterUniversity = await University.findOne({
                _id: masterUniversityId,
                status: 'ACTIVE'
            });
        }

        if (!masterUniversity && universityId && mongoose.Types.ObjectId.isValid(universityId)) {
            masterUniversity = await University.findOne({
                _id: universityId,
                status: 'ACTIVE'
            });
        }

        if (!masterUniversity) {
            masterUniversity = await University.findOne({
                status: 'ACTIVE',
                $or: [
                    { normalizedName: normUni },
                    { name: new RegExp(`^${escapedUniName}$`, 'i') }
                ]
            });
        }

        if (!masterUniversity) {
            return res.status(400).json({
                error: `University '${trimmedUniName}' is not registered in the database. Only universities present in the database can register.`
            });
        }

        const uniContactVal = String(teamDetails?.universityContact || '').trim();
        if (uniContactVal && !mobileRegex.test(uniContactVal)) {
            return res.status(400).json({ error: 'University contact must be exactly 10 digits starting with 6, 7, 8, or 9' });
        }

        const uniEmailVal = (teamDetails?.universityEmail || teamDetails?.email || teamDetails?.address || '').trim();
        if (uniEmailVal && uniEmailVal.includes('@') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(uniEmailVal)) {
            return res.status(400).json({ error: 'Valid university email is required' });
        }

        // Check for duplicate university name
        const conflictCheck = await Registration.findOne({
            universityName: new RegExp(`^${escapedUniName}$`, 'i')
        });
        if (conflictCheck) {
            return res.status(409).json({
                error: `University '${teamDetails.universityName}' is already registered. Please select it from the search list to add new members.`
            });
        }

        if (Array.isArray(players) && players.length > 6) {
            return res.status(400).json({ error: 'Maximum 6 players are allowed for university registration (4 Main + 2 Reserves).' });
        }

        if (Array.isArray(coaches) && coaches.length > 2) {
            return res.status(400).json({ error: 'Maximum 2 Coach/Manager members are allowed for university registration.' });
        }

        for (let i = 0; i < players.length; i++) {
            const errMsg = validateOptionalPlayerFields(players[i], `Player ${i + 1}`, {
                todayStr,
                maxDobStr,
                mobileRegex,
                numberRegex
            });
            if (errMsg) return res.status(400).json({ error: errMsg });
        }

        for (let i = 0; i < coaches.length; i++) {
            const errMsg = validateOptionalCoachFields(coaches[i], `Coach/Manager ${i + 1}`, {
                mobileRegex,
                numberRegex
            });
            if (errMsg) return res.status(400).json({ error: errMsg });
        }

        // Duplicate checks within submission
        const seenMobilesInForm = new Map();
        const seenEmailsInForm = new Map();

        if (Array.isArray(players)) {
            for (let i = 0; i < players.length; i++) {
                const mob = players[i].mobileNo?.trim();
                if (mob) {
                    if (seenMobilesInForm.has(mob)) {
                        return res.status(400).json({
                            error: `Duplicate mobile number '${mob}' in form (Player ${i + 1} and ${seenMobilesInForm.get(mob)}). Each participant must have a unique mobile number.`
                        });
                    }
                    seenMobilesInForm.set(mob, `Player ${i + 1}`);
                }
            }

            for (let i = 0; i < coaches.length; i++) {
                const mob = coaches[i].mobileNo?.trim();
                const email = coaches[i].mailId?.trim().toLowerCase();

                if (mob) {
                    if (seenMobilesInForm.has(mob)) {
                        return res.status(400).json({
                            error: `Duplicate mobile number '${mob}' in form (Coach/Manager ${i + 1} and ${seenMobilesInForm.get(mob)}). Each participant must have a unique mobile number.`
                        });
                    }
                    seenMobilesInForm.set(mob, `Coach/Manager ${i + 1}`);
                }

                if (email) {
                    if (seenEmailsInForm.has(email)) {
                        return res.status(400).json({
                            error: `Duplicate email '${email}' in form (Coach/Manager ${i + 1} and Coach/Manager ${seenEmailsInForm.get(email)}). Each coach must have a unique email address.`
                        });
                    }
                    seenEmailsInForm.set(email, i + 1);
                }
            }
        }

        // Duplicate checks against existing registrations in DB
        const allSubmittedMobiles = Array.from(seenMobilesInForm.keys());
        if (allSubmittedMobiles.length > 0) {
            const existingWithMobile = await Registration.findOne({
                $or: [
                    { 'players.mobileNo': { $in: allSubmittedMobiles } },
                    { 'coaches.mobileNo': { $in: allSubmittedMobiles } }
                ]
            });

            if (existingWithMobile) {
                for (const mob of allSubmittedMobiles) {
                    const existingPlayer = existingWithMobile.players?.find(p => p.mobileNo === mob);
                    if (existingPlayer) {
                        return res.status(400).json({
                            error: `Mobile number '${mob}' is already registered for player '${existingPlayer.playerName}' (${existingWithMobile.universityName}). Duplicate entries are not allowed.`
                        });
                    }
                    const existingCoach = existingWithMobile.coaches?.find(c => c.mobileNo === mob);
                    if (existingCoach) {
                        return res.status(400).json({
                            error: `Mobile number '${mob}' is already registered for coach '${existingCoach.name}' (${existingWithMobile.universityName}). Duplicate entries are not allowed.`
                        });
                    }
                }
            }
        }

        const allSubmittedEmails = Array.from(seenEmailsInForm.keys());
        if (allSubmittedEmails.length > 0) {
            const emailRegexList = allSubmittedEmails.map(e => new RegExp(`^${escapeRegex(e)}$`, 'i'));
            const existingWithEmail = await Registration.findOne({
                'coaches.mailId': { $in: emailRegexList }
            });

            if (existingWithEmail) {
                for (const email of allSubmittedEmails) {
                    const existingCoach = existingWithEmail.coaches?.find(c => (c.mailId || '').toLowerCase() === email);
                    if (existingCoach) {
                        return res.status(400).json({
                            error: `Email address '${existingCoach.mailId}' is already registered for coach '${existingCoach.name}' (${existingWithEmail.universityName}). Duplicate entries are not allowed.`
                        });
                    }
                }
            }
        }

        const nonEmptyPlayers = Array.isArray(players) ? players.filter(hasMeaningfulPlayerFields) : [];
        const nonEmptyCoaches = Array.isArray(coaches) ? coaches.filter(hasMeaningfulCoachFields) : [];

        const mappedNewPlayers = nonEmptyPlayers.map(p => {
            const priced = sanitizeMealPlan(p.mealPlan, p.foodWilling, p.arrivalDate, p.departureDate);
            return {
                playerName: (p.playerName || '').trim(),
                fideId: (p.fideId || '').trim(),
                aiuId: (p.aiuId || '').trim(),
                mobileNo: (p.mobileNo || '').trim(),
                gender: p.gender || '',
                dob: p.dob || '',
                foodWilling: p.foodWilling || '',
                mealPlan: priced.mealPlan,
                mealTotalAmount: priced.totalAmount,
                mealPaymentMode: p.foodWilling === 'Yes' ? (p.mealPaymentMode || '') : '',
                mealPaymentStatus: p.foodWilling === 'Yes' && p.mealPaymentMode ? (p.mealPaymentMode === 'Online' ? 'Paid' : 'Pending') : '',
                mealPaidAt: null,
                mealCollectedBy: '',
                transportMode: p.transportMode || '',
                transportNumber: p.transportNumber || '',
                arrivalDate: p.arrivalDate || '',
                arrivalTime: p.arrivalTime || '',
                departureDate: p.departureDate || '',
                departureTime: p.departureTime || '',
                accommodation: p.accommodation || '',
                photo: p.photo || ''
            };
        });

        const mappedNewCoaches = nonEmptyCoaches.map(c => ({
            role: c.role || 'Coach',
            name: (c.name || '').trim(),
            mobileNo: (c.mobileNo || '').trim(),
            mailId: (c.mailId || '').trim().toLowerCase(),
            gender: c.gender || '',
            foodType: c.foodType || '',
            accommodation: c.accommodation || '',
            photo: c.photo || ''
        }));

        const hasAnyLoginEligibleParticipant =
            mappedNewPlayers.some(isPlayerEligibleForLogin) ||
            mappedNewCoaches.some(c => isCoachEligibleForLogin(c, commonPlayerDetails, mappedNewPlayers));

        if (!hasAnyLoginEligibleParticipant) {
            return res.status(400).json({
                error: 'Please fill Mobile Number, Food (Yes/No), Travel, and Accommodation details for at least one participant before submitting.'
            });
        }

        const onlineResolutionCaseC = await resolveOnlinePaymentForSubmission(mappedNewPlayers, onlinePayment);
        if (onlineResolutionCaseC.errorStatus) {
            return res.status(onlineResolutionCaseC.errorStatus).json({ error: onlineResolutionCaseC.errorMessage });
        }
        const verifiedOnlinePaymentCaseC = onlineResolutionCaseC.verifiedCurrentPayment;
        const prepaidPaymentsToLinkCaseC = onlineResolutionCaseC.prepaidPaymentsToLink || [];

        const newRegistration = new Registration({
            universityName: (masterUniversity?.name || teamDetails.universityName).trim(),
            universityContact: uniContactVal,
            universityEmail: uniEmailVal,
            address: teamDetails.address ? teamDetails.address.trim() : uniEmailVal,
            players: mappedNewPlayers,
            coaches: mappedNewCoaches
        });

        const savedRegistration = await newRegistration.save();
        if (verifiedOnlinePaymentCaseC) {
            verifiedOnlinePaymentCaseC.registrationId = savedRegistration._id;
            await verifiedOnlinePaymentCaseC.save();
        }
        for (const preDoc of prepaidPaymentsToLinkCaseC) {
            preDoc.registrationId = savedRegistration._id;
            await preDoc.save();
        }

        let accountsCreated = 0;
        const createdCredentials = [];
        const createdUserIds = [];

        try {
            // 1. Create or link user accounts ONLY for players with Mobile Number, Food (Yes/No), Travel, and Accommodation
            if (Array.isArray(savedRegistration.players)) {
                for (const player of savedRegistration.players.filter(isPlayerEligibleForLogin)) {
                    const created = await createOrLinkParticipantAccount({
                        mobile: player.mobileNo,
                        name: player.playerName,
                        role: 'player',
                        registrationId: savedRegistration._id,
                        participantId: player._id,
                        participantType: 'player',
                        defaultPassword,
                        createdUserIds,
                        createdCredentials
                    });
                    if (created) accountsCreated++;
                }
            }

            // 2. Create or link user accounts ONLY for coaches/managers with Mobile Number, Food, Travel, and Accommodation
            if (Array.isArray(savedRegistration.coaches)) {
                for (const coach of savedRegistration.coaches.filter(c =>
                    isCoachEligibleForLogin(c, commonPlayerDetails, savedRegistration.players)
                )) {
                    const created = await createOrLinkParticipantAccount({
                        mobile: coach.mobileNo,
                        name: coach.name,
                        role: 'coach',
                        registrationId: savedRegistration._id,
                        participantId: coach._id,
                        participantType: 'coach',
                        defaultPassword,
                        createdUserIds,
                        createdCredentials
                    });
                    if (created) accountsCreated++;
                }
            }
        } catch (creationErr) {
            console.error('Account creation failed during new university registration. Rolling back:', creationErr);
            if (createdUserIds.length > 0) {
                await User.deleteMany({ _id: { $in: createdUserIds } });
            }
            await Registration.findByIdAndDelete(savedRegistration._id);
            throw creationErr;
        }

        // Update University Master registeredTeamCount
        try {
            if (masterUniversity?._id) {
                await University.findByIdAndUpdate(masterUniversity._id, {
                    $inc: { registeredTeamCount: 1 }
                });
            } else {
                const norm = University.normalize(teamDetails.universityName);
                await University.findOneAndUpdate(
                    {
                        $or: [
                            { normalizedName: norm },
                            { normalizedAliases: norm }
                        ]
                    },
                    { $inc: { registeredTeamCount: 1 } }
                );
            }
        } catch (uErr) {
            console.error('Note: University Master team count sync:', uErr.message);
        }

        await syncSavedPlayersWithMappings(savedRegistration);

        let autoAllottedRoomsCount = 0;
        try {
            autoAllottedRoomsCount = await autoAllotPlayersFromPlans(savedRegistration, isPlayerEligibleForLogin, {
                masterUniversityId: masterUniversity?._id || masterUniversityId
            });
        } catch (allotErr) {
            console.error('Note: Room allotment plan sync (Case C):', allotErr);
        }

        // Emit event for real-time update
        try {
            require('../socket').getIO().emit('dataUpdated');
            require('../socket').getIO().emit('universityUpdated');
        } catch (socketErr) {
            console.error('Socket emit error:', socketErr);
        }

        res.status(201).json({
            message: 'Registration successful',
            data: savedRegistration,
            summary: {
                totalPlayers: savedRegistration.players?.length || 0,
                totalCoaches: savedRegistration.coaches?.length || 0,
                accountsCreated,
                autoAllottedRoomsCount,
                createdCredentials,
                sampleCredentials: createdCredentials[0] || null,
                isExistingUniversity: false
            }
        });
    } catch (error) {
        console.error('Registration Error:', error);
        // Handle MongoDB duplicate key error (code 11000) for concurrent university creation
        if (error.code === 11000) {
            return res.status(409).json({
                error: 'A university with this name already exists. Please select it from the search list to add members.'
            });
        }
        res.status(500).json({ message: 'Server error during registration' });
    }
});

router.get('/', verifyToken, requireAdmin, async (req, res) => {
    try {
        const [registrations, participantUsers] = await Promise.all([
            Registration.find().sort({ createdAt: -1 }).lean(),
            User.find({ role: { $in: ['player', 'coach'] } })
                .select('participantId username mobile')
                .lean()
        ]);

        const participantIdsWithCreds = new Set();
        const mobilesWithCreds = new Set();
        participantUsers.forEach(u => {
            if (u.participantId) participantIdsWithCreds.add(String(u.participantId));
            if (u.username) mobilesWithCreds.add(String(u.username).trim());
            if (u.mobile) mobilesWithCreds.add(String(u.mobile).trim());
        });

        const enrichedRegistrations = registrations.map(reg => ({
            ...reg,
            players: (reg.players || []).map(p => {
                const mob = String(p.mobileNo || '').trim();
                const hasCreds = participantIdsWithCreds.has(String(p._id)) || (Boolean(mob) && mobilesWithCreds.has(mob));
                return {
                    ...p,
                    hasLoginCredentials: hasCreds
                };
            }),
            coaches: (reg.coaches || []).map(c => {
                const mob = String(c.mobileNo || '').trim();
                const hasCreds = participantIdsWithCreds.has(String(c._id)) || (Boolean(mob) && mobilesWithCreds.has(mob));
                return {
                    ...c,
                    hasLoginCredentials: hasCreds
                };
            })
        }));

        res.status(200).json(enrichedRegistrations);
    } catch (error) {
        console.error('Error fetching registrations:', error);
        res.status(500).json({ message: 'Failed to fetch registrations' });
    }
});

const verifyParticipantRoomEligibility = async (registrationDoc, personId, role) => {
    if (!registrationDoc) {
        return 'Registration record not found.';
    }
    const isPlayer = role === 'Player';
    const person = isPlayer
        ? (registrationDoc.players || []).find(p => String(p._id) === String(personId))
        : (registrationDoc.coaches || []).find(c => String(c._id) === String(personId));
    if (!person) {
        return 'Participant record not found.';
    }
    const mob = String(person.mobileNo || '').trim();
    if (!mob) {
        return `${person.playerName || person.name || 'Participant'} is missing a mobile number and cannot be mapped to a room.`;
    }
    const hasFoodChoice = isPlayer
        ? (person.foodWilling === 'Yes' || person.foodWilling === 'No')
        : (Boolean(person.foodType && String(person.foodType).trim()) || person.foodWilling === 'Yes' || person.foodWilling === 'No');
    if (!hasFoodChoice) {
        return `${person.playerName || person.name || 'Participant'} has not selected a food option and cannot be mapped to a room.`;
    }
    const hasCredentials = await User.exists({
        role: { $in: ['player', 'coach'] },
        $or: [
            { participantId: person._id },
            { username: mob },
            { mobile: mob }
        ]
    });
    if (!hasCredentials) {
        return `${person.playerName || person.name || 'Participant'} does not have login credentials generated and cannot be mapped to a room.`;
    }
    return null;
};

router.put('/assign-room', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { registrationId, personId, role, building, floor, roomNumber } = req.body;

        if (!registrationId || !personId || !role || !building || !floor || !roomNumber) {
            return res.status(400).json({ message: 'Missing required fields for room allocation' });
        }

        const targetReg = await Registration.findById(registrationId).lean();
        const eligibilityErr = await verifyParticipantRoomEligibility(targetReg, personId, role);
        if (eligibilityErr) {
            return res.status(400).json({ message: eligibilityErr });
        }

        // Verify capacity dynamically from block definition (supports per-room capacity or default 4)
        let roomCapacity = 4;
        try {
            const blockObj = await HostelBlock.findOne({ name: building });
            if (blockObj) {
                roomCapacity = getEffectiveRoomCapacity(blockObj, roomNumber);
            }
        } catch (e) {
            console.error('Error fetching block capacity:', e);
        }

        const allRegistrations = await Registration.find({});
        let currentOccupants = 0;

        allRegistrations.forEach(reg => {
            if (reg.players) {
                reg.players.forEach(p => {
                    if (p.roomAllocation &&
                        p.roomAllocation.building === building &&
                        p.roomAllocation.floor === floor &&
                        p.roomAllocation.roomNumber === roomNumber &&
                        p._id.toString() !== personId.toString()) {
                        currentOccupants++;
                    }
                });
            }
            if (reg.coaches) {
                reg.coaches.forEach(c => {
                    if (c.roomAllocation &&
                        c.roomAllocation.building === building &&
                        c.roomAllocation.floor === floor &&
                        c.roomAllocation.roomNumber === roomNumber &&
                        c._id.toString() !== personId.toString()) {
                        currentOccupants++;
                    }
                });
            }
        });

        if (currentOccupants >= roomCapacity) {
            return res.status(400).json({ message: `This room has reached maximum capacity of ${roomCapacity} members.` });
        }

        const allocationData = {
            building,
            floor,
            roomNumber,
            allocatedAt: new Date()
        };

        if (role === 'Player') {
            await Registration.updateOne(
                { _id: registrationId, 'players._id': personId },
                { $set: { 'players.$.roomAllocation': allocationData } }
            );
        } else {
            await Registration.updateOne(
                { _id: registrationId, 'coaches._id': personId },
                { $set: { 'coaches.$.roomAllocation': allocationData } }
            );
        }

        // Emit real-time socket event
        try {
            require('../socket').getIO().emit('dataUpdated');
        } catch (socketErr) {
            console.error('Socket emit error:', socketErr);
        }

        res.status(200).json({ message: 'Room allocated successfully', allocation: allocationData });
    } catch (error) {
        console.error('Error assigning room:', error);
        res.status(500).json({ message: 'Failed to assign room' });
    }
});

router.put('/bulk-assign-room', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { allocations, building, floor, roomNumber } = req.body;

        if (!Array.isArray(allocations) || allocations.length === 0 || !building || !floor || !roomNumber) {
            return res.status(400).json({ message: 'Missing required fields or allocations array' });
        }

        // Determine capacity of this block (supports per-room capacity or default 4)
        let capacity = 4;
        try {
            const blockObj = await HostelBlock.findOne({ name: building });
            if (blockObj) {
                capacity = getEffectiveRoomCapacity(blockObj, roomNumber);
            }
        } catch (e) {
            console.error('Error fetching block capacity:', e);
        }

        // Count current occupants in this room (excluding any participant that is in allocations)
        const allocationPersonIds = new Set(allocations.map(a => a.personId.toString()));
        const allRegistrations = await Registration.find({});
        const regById = new Map(allRegistrations.map(r => [String(r._id), r]));
        for (const item of allocations) {
            const targetReg = regById.get(String(item.registrationId));
            const eligibilityErr = await verifyParticipantRoomEligibility(targetReg, item.personId, item.role);
            if (eligibilityErr) {
                return res.status(400).json({ message: eligibilityErr });
            }
        }
        let currentOccupants = 0;

        allRegistrations.forEach(reg => {
            if (reg.players) {
                reg.players.forEach(p => {
                    if (p.roomAllocation &&
                        p.roomAllocation.building === building &&
                        p.roomAllocation.floor === floor &&
                        p.roomAllocation.roomNumber === roomNumber &&
                        !allocationPersonIds.has(p._id.toString())) {
                        currentOccupants++;
                    }
                });
            }
            if (reg.coaches) {
                reg.coaches.forEach(c => {
                    if (c.roomAllocation &&
                        c.roomAllocation.building === building &&
                        c.roomAllocation.floor === floor &&
                        c.roomAllocation.roomNumber === roomNumber &&
                        !allocationPersonIds.has(c._id.toString())) {
                        currentOccupants++;
                    }
                });
            }
        });

        const availableSlots = capacity - currentOccupants;
        if (allocations.length > availableSlots) {
            return res.status(400).json({
                message: `Room ${roomNumber} can only fit ${availableSlots} more member(s) (Capacity: ${capacity}, Already Occupied: ${currentOccupants}). You attempted to allot ${allocations.length}.`
            });
        }

        const allocationData = {
            building,
            floor,
            roomNumber,
            allocatedAt: new Date()
        };

        // Update each participant's room allocation
        for (const item of allocations) {
            if (item.role === 'Player') {
                await Registration.updateOne(
                    { _id: item.registrationId, 'players._id': item.personId },
                    { $set: { 'players.$.roomAllocation': allocationData } }
                );
            } else {
                await Registration.updateOne(
                    { _id: item.registrationId, 'coaches._id': item.personId },
                    { $set: { 'coaches.$.roomAllocation': allocationData } }
                );
            }
        }

        // Emit real-time socket event
        try {
            require('../socket').getIO().emit('dataUpdated');
        } catch (socketErr) {
            console.error('Socket emit error:', socketErr);
        }

        res.status(200).json({
            message: `Room ${roomNumber} successfully allotted to ${allocations.length} member(s)!`,
            allocation: allocationData,
            count: allocations.length
        });
    } catch (error) {
        console.error('Error in bulk room assignment:', error);
        res.status(500).json({ message: 'Failed to complete bulk room assignment' });
    }
});

router.put('/unassign-room', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { registrationId, personId, role } = req.body;

        if (!registrationId || !personId || !role) {
            return res.status(400).json({ message: 'Missing registrationId, personId, or role' });
        }

        if (role === 'Player') {
            await Registration.updateOne(
                { _id: registrationId, 'players._id': personId },
                { $unset: { 'players.$.roomAllocation': 1 } }
            );
        } else {
            await Registration.updateOne(
                { _id: registrationId, 'coaches._id': personId },
                { $unset: { 'coaches.$.roomAllocation': 1 } }
            );
        }

        // Check if registration still has any allotted members left
        const updatedReg = await Registration.findById(registrationId);
        if (updatedReg) {
            const hasAnyAllocated = (updatedReg.players || []).some(p => p.roomAllocation && p.roomAllocation.roomNumber) ||
                                    (updatedReg.coaches || []).some(c => c.roomAllocation && c.roomAllocation.roomNumber);
            // Only reset caution deposit if it was NOT paid; paid deposits must be retained so admin can refund them upon vacating!
            if (!hasAnyAllocated && updatedReg.cautionDeposit && !updatedReg.cautionDeposit.paid) {
                updatedReg.cautionDeposit = {
                    paid: false,
                    amount: 0,
                    paidBy: { personId: '', name: '', role: '', phone: '', roomNumber: '' },
                    paymentMode: 'Cash',
                    receiptNo: '',
                    notes: '',
                    refundStatus: 'N/A',
                    refundedAmount: 0
                };
                await updatedReg.save();
            }
        }

        try {
            require('../socket').getIO().emit('dataUpdated');
        } catch (socketErr) {
            console.error('Socket emit error:', socketErr);
        }

        res.status(200).json({ message: 'Room unassigned successfully' });
    } catch (error) {
        console.error('Error unassigning room:', error);
        res.status(500).json({ message: 'Failed to unassign room' });
    }
});

// Record manual caution deposit payment - Saves full record in CautionDeposit collection & syncs status to Registration
router.put('/caution-deposit', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { registrationId, universityName, coachId, paidBy, amount, paymentMode, notes, receiptNo } = req.body;

        let query = {};
        if (registrationId && mongoose.Types.ObjectId.isValid(registrationId)) {
            query._id = registrationId;
        } else if (universityName) {
            query.universityName = universityName;
        } else {
            return res.status(400).json({ message: 'Missing registrationId or universityName' });
        }

        const registration = await Registration.findOne(query);
        if (!registration) {
            return res.status(404).json({ message: 'Registration not found' });
        }

        const generatedReceiptNo = receiptNo || `CD-${Date.now().toString().slice(-6)}`;
        const depositData = {
            paid: true,
            amount: Number(amount) || 2000,
            paidBy: {
                personId: paidBy?.personId || '',
                name: paidBy?.name || 'Representative',
                role: paidBy?.role || (coachId ? 'Coach' : 'Player'),
                phone: paidBy?.phone || '',
                roomNumber: paidBy?.roomNumber || ''
            },
            paymentMode: paymentMode || 'Cash',
            receiptNo: generatedReceiptNo,
            paidAt: new Date(),
            collectedBy: req.user?.username || req.user?.name || 'Hostel Admin',
            notes: notes || 'Cash collected manually at hostel counter',
            refundStatus: 'Refund Pending',
            refundedAmount: 0
        };

        if (coachId) {
            const coach = registration.coaches.id(coachId) || (registration.coaches || []).find(c => c._id.toString() === coachId.toString());
            if (!coach) {
                return res.status(404).json({ message: 'Coach not found in registration' });
            }

            // 1. Save / Update in separate CautionDeposit collection (with all detailed fields)
            const cautionDoc = await CautionDeposit.findOneAndUpdate(
                {
                    registrationId: registration._id,
                    targetType: 'Coach',
                    coachId: coachId.toString()
                },
                {
                    $set: {
                        registrationId: registration._id,
                        universityName: registration.universityName,
                        targetType: 'Coach',
                        coachId: coachId.toString(),
                        paid: true,
                        amount: depositData.amount,
                        paidBy: depositData.paidBy,
                        paymentMode: depositData.paymentMode,
                        receiptNo: depositData.receiptNo,
                        paidAt: depositData.paidAt,
                        collectedBy: depositData.collectedBy,
                        notes: depositData.notes,
                        refundStatus: 'Refund Pending',
                        refundedAmount: 0,
                        refundedAt: null,
                        rooms: coach.roomAllocation?.roomNumber ? [`Room ${coach.roomAllocation.roomNumber}`] : []
                    }
                },
                { upsert: true, returnDocument: 'after' }
            );

            // 2. Dynamically sync into Registration collection (maintains paid status, paidByName, depositId)
            coach.cautionDeposit = {
                paid: true,
                paidByName: depositData.paidBy.name,
                depositId: cautionDoc._id,
                amount: depositData.amount,
                paidBy: depositData.paidBy,
                paymentMode: depositData.paymentMode,
                receiptNo: depositData.receiptNo,
                paidAt: depositData.paidAt,
                collectedBy: depositData.collectedBy,
                notes: depositData.notes,
                refundStatus: 'Refund Pending',
                refundedAmount: 0
            };
            registration.markModified('coaches');
            await registration.save();

            try {
                require('../socket').getIO().emit('dataUpdated');
                require('../socket').getIO().emit('caution_deposit_updated', {
                    universityName: registration.universityName,
                    coachId,
                    cautionDeposit: depositData,
                    depositId: cautionDoc._id
                });
            } catch (socketErr) {
                console.error('Socket error in coach caution deposit update:', socketErr);
            }

            return res.status(200).json({
                message: `Caution deposit of ₹${depositData.amount} successfully recorded for Coach ${coach.name} (${registration.universityName})!`,
                cautionDeposit: depositData,
                coachId,
                depositId: cautionDoc._id
            });
        }

        // 1. Save / Update in separate CautionDeposit collection (with all detailed fields)
        const teamRooms = (registration.players || [])
            .map(p => p.roomAllocation?.roomNumber ? `Room ${p.roomAllocation.roomNumber}` : null)
            .filter(Boolean);

        const cautionDoc = await CautionDeposit.findOneAndUpdate(
            {
                registrationId: registration._id,
                targetType: 'Team',
                coachId: ''
            },
            {
                $set: {
                    registrationId: registration._id,
                    universityName: registration.universityName,
                    targetType: 'Team',
                    coachId: '',
                    paid: true,
                    amount: depositData.amount,
                    paidBy: depositData.paidBy,
                    paymentMode: depositData.paymentMode,
                    receiptNo: depositData.receiptNo,
                    paidAt: depositData.paidAt,
                    collectedBy: depositData.collectedBy,
                    notes: depositData.notes,
                    refundStatus: 'Refund Pending',
                    refundedAmount: 0,
                    refundedAt: null,
                    rooms: Array.from(new Set(teamRooms))
                }
            },
            { upsert: true, returnDocument: 'after' }
        );

        // 2. Dynamically sync into Registration collection (maintains paid status, paidByName, depositId)
        registration.cautionDeposit = {
            paid: true,
            paidByName: depositData.paidBy.name,
            depositId: cautionDoc._id,
            amount: depositData.amount,
            paidBy: depositData.paidBy,
            paymentMode: depositData.paymentMode,
            receiptNo: depositData.receiptNo,
            paidAt: depositData.paidAt,
            collectedBy: depositData.collectedBy,
            notes: depositData.notes,
            refundStatus: 'Refund Pending',
            refundedAmount: 0
        };
        await registration.save();

        try {
            require('../socket').getIO().emit('dataUpdated');
            require('../socket').getIO().emit('caution_deposit_updated', {
                universityName: registration.universityName,
                cautionDeposit: depositData,
                depositId: cautionDoc._id
            });
        } catch (socketErr) {
            console.error('Socket error in caution deposit update:', socketErr);
        }

        res.status(200).json({
            message: `Caution deposit of ₹${depositData.amount} successfully recorded for ${registration.universityName}!`,
            cautionDeposit: depositData,
            depositId: cautionDoc._id
        });
    } catch (error) {
        console.error('Error recording caution deposit:', error);
        res.status(500).json({ message: 'Failed to record caution deposit payment' });
    }
});

// Send Refund OTP to the payer before initiating caution deposit refund
router.post('/caution-deposit/send-refund-otp', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { registrationId, universityName, coachId } = req.body;
        let query = {};
        if (registrationId && mongoose.Types.ObjectId.isValid(registrationId)) {
            query._id = registrationId;
        } else if (universityName) {
            query.universityName = universityName;
        } else {
            return res.status(400).json({ message: 'Missing registrationId or universityName' });
        }

        const registration = await Registration.findOne(query);
        if (!registration) {
            return res.status(404).json({ message: 'Registration not found' });
        }

        let recipientName = '';
        let recipientPhone = '';
        let targetType = 'Team';
        let targetId = '';

        if (coachId) {
            targetType = 'Coach';
            targetId = coachId.toString();
            const coach = registration.coaches.id(coachId) || (registration.coaches || []).find(c => c._id.toString() === coachId.toString());
            if (!coach) {
                return res.status(404).json({ message: 'Coach not found' });
            }
            if (!coach.cautionDeposit || !coach.cautionDeposit.paid) {
                return res.status(400).json({ message: 'Coach caution deposit has not been paid yet' });
            }
            if (coach.cautionDeposit.refundStatus === 'Refunded') {
                return res.status(400).json({ message: 'Caution deposit has already been refunded' });
            }
            if (coach.roomAllocation && coach.roomAllocation.roomNumber) {
                return res.status(400).json({ message: `Cannot process refund: Coach is still occupying Room ${coach.roomAllocation.roomNumber}. Room must be vacated first.` });
            }

            recipientName = coach.cautionDeposit?.paidBy?.name || coach.name || 'Coach';
            recipientPhone = coach.cautionDeposit?.paidBy?.phone || coach.mobileNo || coach.phone || registration.universityContact;
        } else {
            if (!registration.cautionDeposit || !registration.cautionDeposit.paid) {
                return res.status(400).json({ message: 'Caution deposit has not been paid yet' });
            }
            if (registration.cautionDeposit.refundStatus === 'Refunded') {
                return res.status(400).json({ message: 'Caution deposit has already been refunded' });
            }

            const stillOccupiedPlayers = (registration.players || []).filter(p => p.roomAllocation && p.roomAllocation.roomNumber);
            if (stillOccupiedPlayers.length > 0) {
                return res.status(400).json({
                    message: `Cannot process refund: ${stillOccupiedPlayers.length} team player(s) are still occupying room(s). All rooms must be vacated before refund.`
                });
            }

            recipientName = registration.cautionDeposit.paidBy?.name || registration.cautionDeposit.paidByName || '';
            recipientPhone = registration.cautionDeposit.paidBy?.phone || '';

            // Try to find matching player phone if phone is missing
            if (!recipientPhone && registration.cautionDeposit.paidBy?.personId) {
                const player = (registration.players || []).find(p => p._id.toString() === registration.cautionDeposit.paidBy.personId.toString());
                if (player) {
                    recipientPhone = player.mobileNo || player.phone;
                    if (!recipientName) recipientName = player.playerName;
                }
            }
            if (!recipientPhone && recipientName) {
                const player = (registration.players || []).find(p => (p.playerName || '').trim().toLowerCase() === recipientName.trim().toLowerCase());
                if (player) {
                    recipientPhone = player.mobileNo || player.phone;
                }
            }
            if (!recipientPhone) {
                recipientPhone = registration.universityContact || registration.managerContact;
            }
            if (!recipientName) {
                recipientName = 'Team Representative';
            }
        }

        const cleanDigits = String(recipientPhone || '').replace(/[\s\-()+]/g, '');
        if (!cleanDigits || cleanDigits.length < 10) {
            return res.status(400).json({
                message: `Cannot send OTP: No valid 10-digit mobile number found for ${recipientName}. Please check contact details.`
            });
        }

        const valid10Digits = cleanDigits.slice(-10);
        const maskedPhone = `+91 ${valid10Digits.slice(0, 2)}****${valid10Digits.slice(-4)}`;

        // Generate secure 6-digit OTP
        const otp = cryptoUtils.generateSecureOtp();
        const otpHash = cryptoUtils.hashOtp(otp);
        const otpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // 1. Update in separate CautionDeposit collection
        await CautionDeposit.findOneAndUpdate(
            {
                registrationId: registration._id,
                targetType,
                coachId: targetId
            },
            {
                $set: {
                    refundOtpHash: otpHash,
                    refundOtpExpires: otpExpires,
                    refundOtpSentTo: valid10Digits,
                    refundOtpSentName: recipientName
                }
            }
        );

        // 2. Update in Registration collection
        if (coachId) {
            const coach = registration.coaches.id(coachId) || (registration.coaches || []).find(c => c._id.toString() === coachId.toString());
            if (coach && coach.cautionDeposit) {
                coach.cautionDeposit.refundOtpHash = otpHash;
                coach.cautionDeposit.refundOtpExpires = otpExpires;
                coach.cautionDeposit.refundOtpSentTo = valid10Digits;
                coach.cautionDeposit.refundOtpSentName = recipientName;
                registration.markModified('coaches');
            }
        } else {
            registration.cautionDeposit.refundOtpHash = otpHash;
            registration.cautionDeposit.refundOtpExpires = otpExpires;
            registration.cautionDeposit.refundOtpSentTo = valid10Digits;
            registration.cautionDeposit.refundOtpSentName = recipientName;
        }
        await registration.save();

        // 3. Dispatch SMS via VISPL gateway
        try {
            await smsController.sendSms({
                to: valid10Digits,
                otp,
                name: recipientName
            });
            console.log(`[CautionDeposit Refund] OTP ${otp} dispatched via SMS to ${valid10Digits} (${recipientName})`);
        } catch (smsErr) {
            console.error('[CautionDeposit Refund] SMS delivery error:', smsErr.message);
        }

        res.status(200).json({
            ok: true,
            message: `OTP sent successfully to ${recipientName} (${maskedPhone})`,
            recipientName,
            maskedPhone,
            phone: valid10Digits,
            expiresInSeconds: 600,
            devOtp: (process.env.NODE_ENV !== 'production' || process.env.LOG_OTP_FOR_DEV === 'true') ? otp : undefined
        });
    } catch (error) {
        console.error('Error generating refund OTP:', error);
        res.status(500).json({ message: 'Failed to send refund OTP' });
    }
});

// Mark caution deposit as refunded - Updates both CautionDeposit & Registration collections dynamically
router.put('/caution-deposit/refund', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { registrationId, universityName, coachId, refundedAmount, otp } = req.body;
        let query = {};
        if (registrationId && mongoose.Types.ObjectId.isValid(registrationId)) {
            query._id = registrationId;
        } else if (universityName) {
            query.universityName = universityName;
        } else {
            return res.status(400).json({ message: 'Missing registrationId or universityName' });
        }

        if (!otp || typeof otp !== 'string' || !otp.trim()) {
            return res.status(400).json({ message: 'Refund verification OTP is required' });
        }

        const registration = await Registration.findOne(query);
        if (!registration) {
            return res.status(404).json({ message: 'Registration not found' });
        }

        const now = new Date();
        const adminName = req.user?.username || req.user?.name || 'Admin';

        if (coachId) {
            const coach = registration.coaches.id(coachId) || (registration.coaches || []).find(c => c._id.toString() === coachId.toString());
            if (!coach) {
                return res.status(404).json({ message: 'Coach not found' });
            }
            if (!coach.cautionDeposit || !coach.cautionDeposit.paid) {
                return res.status(400).json({ message: 'Coach caution deposit has not been paid yet' });
            }
            if (coach.roomAllocation && coach.roomAllocation.roomNumber) {
                return res.status(400).json({ message: `Cannot process refund: Coach is still occupying Room ${coach.roomAllocation.roomNumber}. Room must be vacated first.` });
            }

            const storedHash = coach.cautionDeposit.refundOtpHash;
            const expires = coach.cautionDeposit.refundOtpExpires;

            if (!storedHash || !expires) {
                return res.status(400).json({ message: 'No active refund OTP found. Please click "Refund" to generate a new OTP.' });
            }
            if (new Date() > new Date(expires)) {
                return res.status(400).json({ message: 'OTP has expired. Please request a new OTP.' });
            }

            const isValid = cryptoUtils.verifyOtpHash(otp.trim(), storedHash);
            if (!isValid) {
                return res.status(400).json({ message: 'Invalid OTP. Please enter the correct 6-digit code received by the coach.' });
            }

            const refundAmt = Number(refundedAmount) || coach.cautionDeposit.amount || 2000;

            // 1. Update in separate CautionDeposit collection
            const updatedCaution = await CautionDeposit.findOneAndUpdate(
                {
                    registrationId: registration._id,
                    targetType: 'Coach',
                    coachId: coachId.toString()
                },
                {
                    $set: {
                        refundStatus: 'Refunded',
                        refundedAt: now,
                        refundedAmount: refundAmt,
                        refundedBy: adminName,
                        refundOtpHash: null,
                        refundOtpExpires: null
                    }
                },
                { returnDocument: 'after' }
            );

            // 2. Dynamically sync into Registration collection
            coach.cautionDeposit.refundStatus = 'Refunded';
            coach.cautionDeposit.refundedAt = now;
            coach.cautionDeposit.refundedAmount = refundAmt;
            coach.cautionDeposit.refundOtpHash = null;
            coach.cautionDeposit.refundOtpExpires = null;
            if (updatedCaution) {
                coach.cautionDeposit.depositId = updatedCaution._id;
            }
            registration.markModified('coaches');
            await registration.save();

            try {
                require('../socket').getIO().emit('dataUpdated');
                require('../socket').getIO().emit('caution_deposit_updated', {
                    universityName: registration.universityName,
                    coachId,
                    cautionDeposit: coach.cautionDeposit,
                    depositId: updatedCaution?._id
                });
            } catch (sErr) {}

            return res.status(200).json({
                message: `Caution deposit marked as refunded for Coach ${coach.name}`,
                cautionDeposit: coach.cautionDeposit,
                coachId,
                depositId: updatedCaution?._id
            });
        }

        if (!registration.cautionDeposit || !registration.cautionDeposit.paid) {
            return res.status(400).json({ message: 'Caution deposit has not been paid yet' });
        }

        const stillOccupiedPlayers = (registration.players || []).filter(p => p.roomAllocation && p.roomAllocation.roomNumber);
        if (stillOccupiedPlayers.length > 0) {
            return res.status(400).json({
                message: `Cannot process refund: ${stillOccupiedPlayers.length} team player(s) are still occupying room(s). All rooms must be vacated before refund.`
            });
        }

        const storedHash = registration.cautionDeposit.refundOtpHash;
        const expires = registration.cautionDeposit.refundOtpExpires;

        if (!storedHash || !expires) {
            return res.status(400).json({ message: 'No active refund OTP found. Please click "Refund" to generate a new OTP.' });
        }
        if (new Date() > new Date(expires)) {
            return res.status(400).json({ message: 'OTP has expired. Please request a new OTP.' });
        }

        const isValid = cryptoUtils.verifyOtpHash(otp.trim(), storedHash);
        if (!isValid) {
            return res.status(400).json({ message: 'Invalid OTP. Please enter the correct 6-digit code received by the player.' });
        }

        const refundAmt = Number(refundedAmount) || registration.cautionDeposit.amount || 2000;

        // 1. Update in separate CautionDeposit collection
        const updatedCaution = await CautionDeposit.findOneAndUpdate(
            {
                registrationId: registration._id,
                targetType: 'Team',
                coachId: ''
            },
            {
                $set: {
                    refundStatus: 'Refunded',
                    refundedAt: now,
                    refundedAmount: refundAmt,
                    refundedBy: adminName,
                    refundOtpHash: null,
                    refundOtpExpires: null
                }
            },
            { returnDocument: 'after' }
        );

        // 2. Dynamically sync into Registration collection
        registration.cautionDeposit.refundStatus = 'Refunded';
        registration.cautionDeposit.refundedAt = now;
        registration.cautionDeposit.refundedAmount = refundAmt;
        registration.cautionDeposit.refundOtpHash = null;
        registration.cautionDeposit.refundOtpExpires = null;
        if (updatedCaution) {
            registration.cautionDeposit.depositId = updatedCaution._id;
        }
        await registration.save();

        try {
            require('../socket').getIO().emit('dataUpdated');
            require('../socket').getIO().emit('caution_deposit_updated', {
                universityName: registration.universityName,
                cautionDeposit: registration.cautionDeposit,
                depositId: updatedCaution?._id
            });
        } catch (sErr) {}

        res.status(200).json({
            message: `Caution deposit marked as refunded for ${registration.universityName}`,
            cautionDeposit: registration.cautionDeposit,
            depositId: updatedCaution?._id
        });
    } catch (error) {
        console.error('Error refunding caution deposit:', error);
        res.status(500).json({ message: 'Failed to process caution deposit refund' });
    }
});

// Reset / delete caution deposit payment - Resets both collections in sync
router.delete('/caution-deposit', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { registrationId, universityName, coachId } = req.body;
        let query = {};
        if (registrationId && mongoose.Types.ObjectId.isValid(registrationId)) {
            query._id = registrationId;
        } else if (universityName) {
            query.universityName = universityName;
        } else {
            return res.status(400).json({ message: 'Missing registrationId or universityName' });
        }

        const registration = await Registration.findOne(query);
        if (!registration) {
            return res.status(404).json({ message: 'Registration not found' });
        }

        if (coachId) {
            const coach = registration.coaches.id(coachId) || (registration.coaches || []).find(c => c._id.toString() === coachId.toString());
            if (!coach) {
                return res.status(404).json({ message: 'Coach not found' });
            }

            // 1. Reset in CautionDeposit collection
            await CautionDeposit.findOneAndUpdate(
                {
                    registrationId: registration._id,
                    targetType: 'Coach',
                    coachId: coachId.toString()
                },
                {
                    $set: {
                        paid: false,
                        amount: 0,
                        paidBy: { personId: '', name: '', role: 'Coach', phone: '', roomNumber: '' },
                        paymentMode: 'Cash',
                        receiptNo: '',
                        notes: '',
                        refundStatus: 'N/A',
                        refundedAmount: 0,
                        refundedAt: null
                    }
                }
            );

            // 2. Reset in Registration collection
            coach.cautionDeposit = {
                paid: false,
                paidByName: '',
                depositId: null,
                amount: 0,
                paidBy: { personId: '', name: '', role: 'Coach', phone: '', roomNumber: '' },
                paymentMode: 'Cash',
                receiptNo: '',
                notes: '',
                refundStatus: 'N/A',
                refundedAmount: 0
            };
            registration.markModified('coaches');
            await registration.save();

            try {
                require('../socket').getIO().emit('dataUpdated');
                require('../socket').getIO().emit('caution_deposit_updated', {
                    universityName: registration.universityName,
                    coachId,
                    cautionDeposit: coach.cautionDeposit
                });
            } catch (sErr) {}

            return res.status(200).json({ message: `Caution deposit reset for Coach ${coach.name}` });
        }

        // 1. Reset in CautionDeposit collection
        await CautionDeposit.findOneAndUpdate(
            {
                registrationId: registration._id,
                targetType: 'Team',
                coachId: ''
            },
            {
                $set: {
                    paid: false,
                    amount: 0,
                    paidBy: { personId: '', name: '', role: '', phone: '', roomNumber: '' },
                    paymentMode: 'Cash',
                    receiptNo: '',
                    notes: '',
                    refundStatus: 'N/A',
                    refundedAmount: 0,
                    refundedAt: null
                }
            }
        );

        // 2. Reset in Registration collection
        registration.cautionDeposit = {
            paid: false,
            paidByName: '',
            depositId: null,
            amount: 0,
            paidBy: { personId: '', name: '', role: '', phone: '', roomNumber: '' },
            paymentMode: 'Cash',
            receiptNo: '',
            notes: '',
            refundStatus: 'N/A',
            refundedAmount: 0
        };
        await registration.save();

        try {
            require('../socket').getIO().emit('dataUpdated');
            require('../socket').getIO().emit('caution_deposit_updated', {
                universityName: registration.universityName,
                cautionDeposit: registration.cautionDeposit
            });
        } catch (sErr) {}

        res.status(200).json({ message: 'Caution deposit reset successfully' });
    } catch (error) {
        console.error('Error resetting caution deposit:', error);
        res.status(500).json({ message: 'Failed to reset caution deposit' });
    }
});

// GET all caution deposits directly from CautionDeposit collection (Teams only)
router.get('/caution-deposits-list', verifyToken, requireAdmin, async (req, res) => {
    try {
        const deposits = await CautionDeposit.find({ targetType: { $ne: 'Coach' } }).sort({ updatedAt: -1 }).populate('registrationId', 'universityName universityContact address');
        res.status(200).json(deposits);
    } catch (error) {
        console.error('Error fetching caution deposits list:', error);
        res.status(500).json({ message: 'Failed to fetch caution deposits' });
    }
});

// Auto-sync existing registrations into CautionDeposit collection on startup
const syncExistingCautionDeposits = async () => {
    try {
        // Clean up any legacy coach caution records
        await CautionDeposit.deleteMany({ targetType: { $regex: /^coach$/i } });

        const registrations = await Registration.find({});
        for (const reg of registrations) {
            // Sync Team Deposit
            if (reg.cautionDeposit && reg.cautionDeposit.paid) {
                const cautionDoc = await CautionDeposit.findOneAndUpdate(
                    {
                        registrationId: reg._id,
                        targetType: 'Team',
                        coachId: ''
                    },
                    {
                        $set: {
                            registrationId: reg._id,
                            universityName: reg.universityName,
                            targetType: 'Team',
                            coachId: '',
                            paid: reg.cautionDeposit.paid,
                            amount: reg.cautionDeposit.amount || 2000,
                            paidBy: reg.cautionDeposit.paidBy || {},
                            paymentMode: reg.cautionDeposit.paymentMode || 'Cash',
                            receiptNo: reg.cautionDeposit.receiptNo || '',
                            paidAt: reg.cautionDeposit.paidAt || reg.updatedAt,
                            collectedBy: reg.cautionDeposit.collectedBy || 'Hostel Admin',
                            notes: reg.cautionDeposit.notes || '',
                            refundStatus: reg.cautionDeposit.refundStatus || 'Refund Pending',
                            refundedAt: reg.cautionDeposit.refundedAt || null,
                            refundedAmount: reg.cautionDeposit.refundedAmount || 0
                        }
                    },
                    { upsert: true, returnDocument: 'after' }
                );

                if (!reg.cautionDeposit.paidByName && reg.cautionDeposit.paidBy?.name) {
                    reg.cautionDeposit.paidByName = reg.cautionDeposit.paidBy.name;
                    reg.cautionDeposit.depositId = cautionDoc._id;
                    await reg.save();
                }
            }
        }
    } catch (err) {
        console.error('Error during caution deposit initial sync:', err);
    }
};

// Run auto-sync safely only after MongoDB connection is established
if (mongoose.connection.readyState === 1) {
    syncExistingCautionDeposits();
} else {
    mongoose.connection.once('connected', () => {
        syncExistingCautionDeposits();
    });
}

router.eligibilityHelpers = {
    hasTravelDetails,
    isPlayerEligibleForLogin,
    isCoachEligibleForLogin,
    hasMeaningfulPlayerFields,
    hasMeaningfulCoachFields
};

/**
 * PUT /api/registration/:id/food-willing
 * Admin endpoint to toggle or bulk-update player foodWilling ('Yes' | 'No') for a university registration.
 */
router.put('/:id/food-willing', verifyToken, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Invalid registration ID' });
        }

        const rawWilling = String(req.body?.foodWilling || '').trim();
        const nextFoodWilling = rawWilling.toLowerCase() === 'yes' ? 'Yes' : (rawWilling.toLowerCase() === 'no' ? 'No' : '');
        if (!nextFoodWilling) {
            return res.status(400).json({ message: 'foodWilling must be "Yes" or "No"' });
        }

        const playerIdsInput = req.body?.playerIds;
        const targetAll = !Array.isArray(playerIdsInput) || playerIdsInput.length === 0;
        const targetIdSet = targetAll ? null : new Set(playerIdsInput.map(pid => String(pid)));

        const reg = await Registration.findById(id);
        if (!reg) {
            return res.status(404).json({ message: 'Registration not found' });
        }

        const players = Array.isArray(reg.players) ? reg.players : [];
        const teamArrivals = players.map(p => p.arrivalDate).filter(Boolean).sort();
        const teamDepartures = players.map(p => p.departureDate).filter(Boolean).sort();
        const fallbackArrival = teamArrivals[0] || '';
        const fallbackDeparture = teamDepartures[teamDepartures.length - 1] || '';

        let updatedCount = 0;
        const skippedPaidNames = [];

        for (const player of players) {
            if (targetIdSet && !targetIdSet.has(String(player._id))) continue;

            if (nextFoodWilling === 'Yes') {
                const effArrival = player.arrivalDate || fallbackArrival;
                const effDeparture = player.departureDate || fallbackDeparture;
                const priced = calculateMealPlanPricing(player.mealPlan, 'Yes', effArrival, effDeparture);
                player.foodWilling = 'Yes';
                player.mealPlan = priced.mealPlan;
                player.mealTotalAmount = priced.totalAmount;
                const statusLower = String(player.mealPaymentStatus || '').trim().toLowerCase();
                if (statusLower !== 'paid' && statusLower !== 'partial') {
                    player.mealPaymentMode = player.mealPaymentMode || 'Offline';
                    player.mealPaymentStatus = player.mealPaymentStatus || 'Pending';
                }
                updatedCount++;
            } else {
                const statusLower = String(player.mealPaymentStatus || '').trim().toLowerCase();
                if (statusLower === 'paid' || statusLower === 'partial' || Number(player.mealPaidAmount || 0) > 0) {
                    skippedPaidNames.push(player.playerName || 'Player');
                    continue;
                }
                player.foodWilling = 'No';
                player.mealPlan = [];
                player.mealTotalAmount = 0;
                player.mealPaymentMode = '';
                player.mealPaymentStatus = '';
                updatedCount++;
            }
        }

        if (updatedCount === 0 && skippedPaidNames.length > 0) {
            return res.status(400).json({
                message: `Cannot change food to No because payment is already recorded for: ${skippedPaidNames.join(', ')}`
            });
        }

        if (updatedCount > 0) {
            reg.markModified('players');
            await reg.save();

            try {
                const io = require('../socket').getIO();
                if (io) {
                    io.emit('dataUpdated');
                    io.emit('foodTokenUpdated');
                    io.emit('universityUpdated');
                }
            } catch (_) {
                // Socket may not be initialized in tests
            }
        }

        return res.status(200).json({
            message: `Updated food status to ${nextFoodWilling} for ${updatedCount} player(s).`,
            updatedCount,
            skippedPaidNames,
            registration: reg
        });
    } catch (error) {
        console.error('Error updating foodWilling:', error);
        return res.status(500).json({ message: 'Failed to update food status' });
    }
});

module.exports = router;
