const mongoose = require('mongoose');
const { FoodToken, generateSecureCode } = require('../models/FoodToken');
const MealConfig = require('../models/MealConfig');
const EventMealCoupon = require('../models/EventMealCoupon');
const Registration = require('../models/Registration');
const Payment = require('../models/Payment');
const {
    reconcilePaidPaymentDocsWithRegistrations,
    findMatchingRegistrationPlayer,
    isStaleCronFalsePositivePlayer,
    isPartialCronOverwritePlayer
} = require('./paymentController');
const { MEAL_TYPES, MEAL_PRICES, EVENT_NAME, getTodayString, isMealTokenExpired, calculateMealPlanPricing, sumMealKeysAmount } = require('../config/mealConfig');

// Helper to safely get Socket.io instance
const emitSocketUpdate = () => {
    try {
        const socket = require('../socket');
        if (socket && socket.getIO()) {
            socket.getIO().emit('foodTokenUpdated');
        }
    } catch (e) {
        // Socket may not be initialized in test environments
    }
};

// Helper to escape regex special characters to prevent ReDoS
const escapeRegex = (string) => {
    if (typeof string !== 'string') return '';
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

/**
 * 1. Search people eligible for tokens (Players, Coaches, Managers)
 * GET /api/food-tokens/people?search=
 */
exports.getPeople = async (req, res) => {
    try {
        const search = (req.query.search || '').trim();
        const mealDate = getTodayString();
        const searchRegex = new RegExp(escapeRegex(search), 'i');

        // Reconcile any confirmed PAID Razorpay orders whose players are still Pending in Registration
        try {
            await reconcilePaidPaymentDocsWithRegistrations({
                actor: 'Razorpay Online',
                allowCreateMissingPlayer: false,
                minAgeMsForUnlinked: 60000
            });
        } catch (syncErr) {
            console.warn('FoodTokens getPeople payment reconciliation warning:', syncErr.message);
        }

        const people = [];

        // 1. Search Registrations for participants who opted for meals (foodWilling === 'Yes')
        const regFilter = search ? {
            'players.foodWilling': 'Yes',
            $or: [
                { universityName: searchRegex },
                { 'players.playerName': searchRegex },
                { 'players.mobileNo': searchRegex }
            ]
        } : {
            'players.foodWilling': 'Yes'
        };

        const [registrations, paidRazorpayOrders] = await Promise.all([
            Registration.find(regFilter).sort({ universityName: 1 }).lean(),
            Payment.find({ gateway: 'RAZORPAY', status: 'PAID', 'playersSummary.0': { $exists: true } })
                .sort({ paidAt: -1, createdAt: -1 })
                .lean()
                .catch(() => [])
        ]);

        const paidOrdersByRegId = new Map();
        const paidOrdersByUni = new Map();
        for (const ord of (Array.isArray(paidRazorpayOrders) ? paidRazorpayOrders : [])) {
            if (ord.registrationId) {
                const key = String(ord.registrationId);
                if (!paidOrdersByRegId.has(key)) paidOrdersByRegId.set(key, []);
                paidOrdersByRegId.get(key).push(ord);
            }
            const uniKey = String(ord.universityName || '').trim().toLowerCase();
            if (uniKey) {
                if (!paidOrdersByUni.has(uniKey)) paidOrdersByUni.set(uniKey, []);
                paidOrdersByUni.get(uniKey).push(ord);
            }
        }

        for (const reg of registrations) {
            // Determine team arrival and departure dates as fallback
            const teamArrivalDates = (reg.players || []).map(p => p.arrivalDate).filter(Boolean).sort();
            const teamDepartureDates = (reg.players || []).map(p => p.departureDate).filter(Boolean).sort();
            const fallbackArrival = teamArrivalDates[0] || '';
            const fallbackDeparture = teamDepartureDates[teamDepartureDates.length - 1] || '';

            // Process Players who opted for food ('Yes')
            if (Array.isArray(reg.players)) {
                const candidateOrders = [
                    ...(paidOrdersByRegId.get(String(reg._id)) || []),
                    ...(paidOrdersByUni.get(String(reg.universityName || '').trim().toLowerCase()) || [])
                ];

                for (const player of reg.players) {
                    if (player.foodWilling !== 'Yes') continue;
                    if (!search || searchRegex.test(player.playerName) || searchRegex.test(player.mobileNo) || searchRegex.test(reg.universityName)) {
                        const rawDeparture = (player.departureDate || '').trim();
                        const hasDep = Boolean(rawDeparture);
                        const effArrival = player.arrivalDate || fallbackArrival;
                        const priced = calculateMealPlanPricing(player.mealPlan, player.foodWilling, effArrival, rawDeparture || fallbackDeparture);
                        const optedMealsCount = (priced.mealPlan || []).reduce((cnt, day) => (
                            cnt +
                            (day.breakfast !== false ? 1 : 0) +
                            (day.lunch !== false ? 1 : 0) +
                            (day.dinner !== false ? 1 : 0)
                        ), 0);

                        const fullPlayerAmount = Number(player.mealTotalAmount) || priced.totalAmount;
                        const staleFalsePositive = isStaleCronFalsePositivePlayer(player, reg.createdAt);
                        const partialCronOverwrite = !staleFalsePositive && isPartialCronOverwritePlayer(player);
                        let resolvedPaymentMode = staleFalsePositive ? 'Offline' : (player.mealPaymentMode || '');
                        let resolvedPaymentStatus = staleFalsePositive
                            ? 'Pending'
                            : (partialCronOverwrite ? 'Partial' : (player.mealPaymentStatus || ''));
                        let resolvedPaidAmount = staleFalsePositive ? 0 : Number(player.mealPaidAmount || 0);
                        let resolvedPaidKeys = staleFalsePositive ? [] : (Array.isArray(player.paidMealKeys) ? [...player.paidMealKeys] : []);
                        let resolvedPaidAt = staleFalsePositive ? null : (player.mealPaidAt || null);
                        let resolvedCollectedBy = staleFalsePositive ? '' : (partialCronOverwrite ? 'Razorpay Online' : (player.mealCollectedBy || ''));

                        if (String(resolvedPaymentStatus).trim().toLowerCase() === 'paid') {
                            resolvedPaidAmount = resolvedPaidAmount || fullPlayerAmount;
                        } else if (candidateOrders.length > 0) {
                            const appliedOrders = new Set([
                                ...(Array.isArray(player.mealOrderIds) ? player.mealOrderIds : []),
                                ...(player.mealOrderId ? [player.mealOrderId] : [])
                            ].filter(Boolean));

                            const unappliedMatches = candidateOrders.filter(ord =>
                                !appliedOrders.has(ord.orderId) &&
                                (ord.playersSummary || []).some(ps => findMatchingRegistrationPlayer([player], ps))
                            );
                            if (unappliedMatches.length > 0) {
                                const mergedKeys = new Set(resolvedPaidKeys);
                                let addedAmt = 0;
                                let isLegacyFull = false;
                                for (const ord of unappliedMatches) {
                                    const ps = (ord.playersSummary || []).find(entry => findMatchingRegistrationPlayer([player], entry));
                                    const psKeys = Array.isArray(ps?.paidMealKeys) ? ps.paidMealKeys : [];
                                    psKeys.forEach(k => mergedKeys.add(k));
                                    const ordAmt = Number(ps?.actualAmount || 0);
                                    addedAmt += ordAmt;
                                    if (psKeys.length === 0 && (fullPlayerAmount <= 0 || ordAmt >= fullPlayerAmount)) {
                                        isLegacyFull = true;
                                    }
                                    resolvedPaidAt = ord.paidAt || resolvedPaidAt;
                                }
                                resolvedPaidKeys = Array.from(mergedKeys);
                                resolvedPaidAmount = isLegacyFull
                                    ? (fullPlayerAmount || addedAmt)
                                    : Math.min(fullPlayerAmount || (resolvedPaidAmount + addedAmt), resolvedPaidAmount + addedAmt);
                                const coversFull = isLegacyFull || (fullPlayerAmount > 0 && resolvedPaidAmount >= fullPlayerAmount);
                                resolvedPaymentMode = 'Online';
                                resolvedPaymentStatus = coversFull ? 'Paid' : 'Partial';
                                resolvedCollectedBy = resolvedCollectedBy || 'Razorpay Online';
                            }
                        }

                        people.push({
                            personType: 'PLAYER',
                            personRef: player._id,
                            registrationId: reg._id,
                            name: player.playerName || 'Unnamed Player',
                            identifier: player.mobileNo || '',
                            aiuId: player.aiuId || '',
                            roleLabel: 'Player',
                            teamOrSport: reg.universityName,
                            gender: player.gender || '',
                            foodWilling: player.foodWilling,
                            mealPlan: priced.mealPlan,
                            optedMealsCount,
                            mealTotalAmount: fullPlayerAmount,
                            mealPaidAmount: resolvedPaidAmount,
                            paidMealKeys: resolvedPaidKeys,
                            mealPaymentMode: resolvedPaymentMode,
                            mealPaymentStatus: resolvedPaymentStatus,
                            mealPaidAt: resolvedPaidAt,
                            mealCollectedBy: resolvedCollectedBy,
                            arrivalDate: effArrival,
                            arrivalTime: player.arrivalTime || '',
                            departureDate: rawDeparture,
                            departureTime: (player.departureTime || '').trim(),
                            hasDepartureDate: hasDep,
                            block: player.roomAllocation?.building || '',
                            room: player.roomAllocation?.roomNumber || '',
                            floor: player.roomAllocation?.floor || ''
                        });
                    }
                }
            }

            // Include Coaches / Managers only if explicitly opted for food ('Yes')
            if (Array.isArray(reg.coaches)) {
                for (const coach of reg.coaches) {
                    if (coach.foodWilling !== 'Yes') continue;
                    if (!search || searchRegex.test(coach.name) || searchRegex.test(coach.mobileNo) || searchRegex.test(reg.universityName)) {
                        const roleUpper = (coach.role || '').toUpperCase();
                        const isManager = roleUpper.includes('MANAGER');
                        const hasDep = Boolean(fallbackDeparture);
                        people.push({
                            personType: isManager ? 'MANAGER' : 'COACH',
                            personRef: coach._id,
                            registrationId: reg._id,
                            name: coach.name,
                            identifier: coach.mobileNo,
                            roleLabel: coach.role || (isManager ? 'Manager' : 'Coach'),
                            teamOrSport: reg.universityName,
                            gender: coach.gender || '',
                            foodWilling: coach.foodWilling,
                            mealPlan: [],
                            mealTotalAmount: 0,
                            mealPaymentMode: '',
                            mealPaymentStatus: '',
                            arrivalDate: fallbackArrival,
                            departureDate: fallbackDeparture,
                            departureTime: '',
                            hasDepartureDate: hasDep,
                            block: coach.roomAllocation?.building || '',
                            room: coach.roomAllocation?.roomNumber || '',
                            floor: coach.roomAllocation?.floor || ''
                        });
                    }
                }
            }
        }

        // Sort university-wise, then by participant name
        people.sort((a, b) => (
            (a.teamOrSport || '').localeCompare(b.teamOrSport || '') ||
            (a.name || '').localeCompare(b.name || '')
        ));

        // Allow up to 1000 results so all food-opted universities/players display
        const limitedPeople = people.slice(0, 1000);

        // Fetch ALL existing active tokens for these people across their entire stay
        const personRefs = limitedPeople.map(p => p.personRef);
        const existingTokens = await FoodToken.find({
            personRef: { $in: personRefs },
            status: { $ne: 'CANCELLED' }
        }).lean();

        // Map tokens back to people grouped by date and mealType
        const tokenMapByDate = {};
        const tokenMapToday = {};
        const todayStr = getTodayString();

        for (const token of existingTokens) {
            const pKey = token.personRef.toString();
            if (!tokenMapByDate[pKey]) tokenMapByDate[pKey] = {};
            if (!tokenMapByDate[pKey][token.mealDate]) tokenMapByDate[pKey][token.mealDate] = {};

            const tokenInfo = {
                id: token._id,
                _id: token._id,
                code: token.code,
                status: token.status,
                mealType: token.mealType,
                mealDate: token.mealDate,
                issuedAt: token.issuedAt,
                printCount: token.printCount
            };

            tokenMapByDate[pKey][token.mealDate][token.mealType] = tokenInfo;

            if (token.mealDate === todayStr) {
                if (!tokenMapToday[pKey]) tokenMapToday[pKey] = {};
                tokenMapToday[pKey][token.mealType] = tokenInfo;
            }
        }

        const enrichedPeople = limitedPeople.map(p => {
            const pKey = p.personRef.toString();
            return {
                ...p,
                tokensByDate: tokenMapByDate[pKey] || {},
                tokensToday: tokenMapToday[pKey] || {}
            };
        });

        res.status(200).json({
            count: enrichedPeople.length,
            totalFound: people.length,
            mealDate,
            people: enrichedPeople
        });
    } catch (error) {
        console.error('Error in getPeople:', error);
        res.status(500).json({ message: 'Failed to search participants', error: error.message });
    }
};

/**
 * 2. Issue Token for a single person
 * POST /api/food-tokens/issue
 */
exports.issueToken = async (req, res) => {
    try {
        const { personType, personRef, mealType } = req.body;
        const mealDate = (req.body.mealDate || getTodayString()).trim();

        if (!personType || !personRef || !mealType) {
            return res.status(400).json({ message: 'personType, personRef, and mealType are required' });
        }

        if (!MEAL_TYPES.includes(mealType)) {
            return res.status(400).json({ message: `Invalid mealType. Allowed: ${MEAL_TYPES.join(', ')}` });
        }

        // Look up snapshot details from existing records
        let snapshot = null;
        let personTypeModel = 'Registration';

        if (personType === 'PLAYER' || personType === 'COACH' || personType === 'MANAGER') {
            const reg = await Registration.findOne({
                $or: [
                    { 'players._id': personRef },
                    { 'coaches._id': personRef }
                ]
            }).lean();

            if (!reg) {
                return res.status(404).json({ message: 'Participant not found in registrations' });
            }

            const player = reg.players?.find(p => p._id.toString() === personRef.toString());
            const coach = reg.coaches?.find(c => c._id.toString() === personRef.toString());
            const person = player || coach;
            if (!person) {
                return res.status(404).json({ message: 'Participant not found in registration' });
            }

            const personDeparture = player ? (player.departureDate || '').trim() : ((reg.players || []).map(p => p.departureDate).filter(Boolean).sort().pop() || '');
            if (!personDeparture) {
                return res.status(400).json({
                    message: `Cannot issue token for ${person.playerName || person.name}: Departure date is missing. Please enter departure details first.`
                });
            }

            snapshot = {
                name: person.playerName || person.name,
                identifier: person.mobileNo,
                teamOrSport: reg.universityName,
                block: person.roomAllocation?.building || '',
                room: person.roomAllocation?.roomNumber || '',
                eventName: EVENT_NAME
            };
        } else {
            return res.status(400).json({ message: 'Invalid personType. Food tokens are only eligible for Players, Coaches, and Managers.' });
        }

        // Check if token already exists to provide clean 409
        const existingToken = await FoodToken.findOne({
            personType,
            personRef,
            mealType,
            mealDate
        });

        if (existingToken) {
            return res.status(409).json({
                message: `Token already issued for ${snapshot.name} (${mealType} on ${mealDate}).`,
                existingToken,
                printPayload: {
                    code: existingToken.code,
                    name: existingToken.name,
                    identifier: existingToken.identifier,
                    teamOrSport: existingToken.teamOrSport,
                    block: existingToken.block,
                    room: existingToken.room,
                    eventName: existingToken.eventName,
                    mealType: existingToken.mealType,
                    mealDate: existingToken.mealDate,
                    issuedAt: existingToken.issuedAt
                }
            });
        }

        // Retry loop to guarantee uniqueness of generated code
        let newToken = null;
        let attempts = 0;
        const maxAttempts = 5;

        while (!newToken && attempts < maxAttempts) {
            attempts++;
            const code = generateSecureCode(10);
            try {
                newToken = await FoodToken.create({
                    code,
                    personType,
                    personRef,
                    personTypeModel,
                    name: snapshot.name,
                    identifier: snapshot.identifier,
                    teamOrSport: snapshot.teamOrSport,
                    block: snapshot.block,
                    room: snapshot.room,
                    eventName: snapshot.eventName,
                    mealType,
                    mealDate,
                    status: 'ISSUED',
                    issuedBy: req.user?.username || 'admin',
                    issuedAt: new Date(),
                    printCount: 1,
                    lastPrintedAt: new Date(),
                    auditLog: [{
                        action: 'ISSUE',
                        performedBy: req.user?.username || 'admin',
                        timestamp: new Date(),
                        details: `Issued token for ${mealType} on ${mealDate}`
                    }]
                });
            } catch (err) {
                // Duplicate code error (code 11000) -> retry with new code
                if (err.code === 11000 && err.keyPattern?.code) {
                    continue;
                }
                // Duplicate person/meal/date error -> return 409
                if (err.code === 11000) {
                    const dup = await FoodToken.findOne({ personType, personRef, mealType, mealDate });
                    return res.status(409).json({
                        message: `Token already exists for this person and meal.`,
                        existingToken: dup
                    });
                }
                throw err;
            }
        }

        if (!newToken) {
            return res.status(500).json({ message: 'Failed to generate a unique token code. Please retry.' });
        }

        emitSocketUpdate();

        const printPayload = {
            code: newToken.code,
            name: newToken.name,
            identifier: newToken.identifier,
            teamOrSport: newToken.teamOrSport,
            block: newToken.block,
            room: newToken.room,
            eventName: newToken.eventName,
            mealType: newToken.mealType,
            mealDate: newToken.mealDate,
            issuedAt: newToken.issuedAt
        };

        res.status(201).json({
            message: 'Token issued successfully',
            token: newToken,
            printPayload
        });
    } catch (error) {
        console.error('Error in issueToken:', error);
        res.status(500).json({ message: 'Failed to issue token', error: error.message });
    }
};

const isPlayerCouponPaid = (player, regCreatedAt, mealDate, mealType) => {
    if (!player || !mealDate || !mealType) return false;
    if (isStaleCronFalsePositivePlayer(player, regCreatedAt)) return false;

    const key = `${mealDate}_${mealType}`;
    const paidKeys = Array.isArray(player.paidMealKeys) ? player.paidMealKeys : [];
    if (paidKeys.includes(key)) return true;

    if (isPartialCronOverwritePlayer(player)) return false;

    const isFullPaid = String(player.mealPaymentStatus || '').trim().toLowerCase() === 'paid';
    if (!isFullPaid) return false;

    if (Array.isArray(player.mealPlan) && player.mealPlan.length > 0) {
        const dayPlan = player.mealPlan.find(d => d && d.date === mealDate);
        if (dayPlan) {
            const mealField = mealType.toLowerCase();
            return dayPlan[mealField] !== false;
        }
    }
    return paidKeys.length === 0;
};

/**
 * 3. Issue Bulk Tokens (for whole team/university or selected participants)
 * POST /api/food-tokens/issue-bulk
 */
exports.issueBulk = async (req, res) => {
    try {
        const { registrationId, personRefs, universityName, mealType, selections } = req.body;
        const fallbackDate = (req.body.mealDate || getTodayString()).trim();

        if (!registrationId && (!Array.isArray(personRefs) || personRefs.length === 0) && !universityName) {
            return res.status(400).json({ message: 'registrationId, personRefs, or universityName is required' });
        }

        let targetItems = [];
        if (Array.isArray(selections) && selections.length > 0) {
            targetItems = selections.filter(s => s && s.mealType && MEAL_TYPES.includes(s.mealType)).map(s => ({
                mealType: s.mealType,
                mealDate: (s.mealDate || fallbackDate).trim()
            }));
        } else if (mealType && MEAL_TYPES.includes(mealType)) {
            targetItems = [{
                mealType,
                mealDate: fallbackDate
            }];
        }

        if (targetItems.length === 0) {
            return res.status(400).json({ message: 'Valid mealType or selections array is required' });
        }

        const participants = [];

        // 1. If specific personRefs are passed (multi-selection)
        if (Array.isArray(personRefs) && personRefs.length > 0) {
            const requestedRefs = new Set(personRefs.map(r => r.toString()));
            const registrations = await Registration.find({
                $or: [
                    { 'players._id': { $in: personRefs } },
                    { 'coaches._id': { $in: personRefs } }
                ]
            }).lean();

            for (const reg of registrations) {
                if (Array.isArray(reg.players)) {
                    for (const p of reg.players) {
                        if (requestedRefs.has(p._id.toString())) {
                            participants.push({
                                personType: 'PLAYER',
                                personRef: p._id,
                                registrationId: reg._id,
                                name: p.playerName,
                                identifier: p.mobileNo,
                                teamOrSport: reg.universityName,
                                block: p.roomAllocation?.building || '',
                                room: p.roomAllocation?.roomNumber || '',
                                regCreatedAt: reg.createdAt,
                                playerDoc: p
                            });
                        }
                    }
                }
                if (Array.isArray(reg.coaches)) {
                    for (const c of reg.coaches) {
                        if (requestedRefs.has(c._id.toString())) {
                            const isManager = (c.role || '').toUpperCase().includes('MANAGER');
                            participants.push({
                                personType: isManager ? 'MANAGER' : 'COACH',
                                personRef: c._id,
                                registrationId: reg._id,
                                name: c.name,
                                identifier: c.mobileNo,
                                teamOrSport: reg.universityName,
                                block: c.roomAllocation?.building || '',
                                room: c.roomAllocation?.roomNumber || ''
                            });
                        }
                    }
                }
            }
        } else if (registrationId) {
            // 2. Existing registrationId based flow
            const reg = await Registration.findById(registrationId).lean();
            if (!reg) {
                return res.status(404).json({ message: 'Registration not found' });
            }

            if (Array.isArray(reg.players)) {
                reg.players.filter(p => p.foodWilling === 'Yes').forEach(p => participants.push({
                    personType: 'PLAYER',
                    personRef: p._id,
                    registrationId: reg._id,
                    name: p.playerName,
                    identifier: p.mobileNo,
                    teamOrSport: reg.universityName,
                    block: p.roomAllocation?.building || '',
                    room: p.roomAllocation?.roomNumber || '',
                    regCreatedAt: reg.createdAt,
                    playerDoc: p
                }));
            }
            if (Array.isArray(reg.coaches)) {
                reg.coaches.filter(c => c.foodWilling === 'Yes').forEach(c => {
                    const isManager = (c.role || '').toUpperCase().includes('MANAGER');
                    participants.push({
                        personType: isManager ? 'MANAGER' : 'COACH',
                        personRef: c._id,
                        registrationId: reg._id,
                        name: c.name,
                        identifier: c.mobileNo,
                        teamOrSport: reg.universityName,
                        block: c.roomAllocation?.building || '',
                        room: c.roomAllocation?.roomNumber || ''
                    });
                });
            }
        } else if (universityName) {
            // 3. All food-opted people from a specific university
            const trimmedUniv = universityName.trim();
            const registrations = await Registration.find({
                universityName: new RegExp('^' + trimmedUniv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i')
            }).lean();

            for (const reg of registrations) {
                if (Array.isArray(reg.players)) {
                    reg.players.filter(p => p.foodWilling === 'Yes').forEach(p => participants.push({
                        personType: 'PLAYER',
                        personRef: p._id,
                        registrationId: reg._id,
                        name: p.playerName,
                        identifier: p.mobileNo,
                        teamOrSport: reg.universityName,
                        block: p.roomAllocation?.building || '',
                        room: p.roomAllocation?.roomNumber || '',
                        regCreatedAt: reg.createdAt,
                        playerDoc: p
                    }));
                }
                if (Array.isArray(reg.coaches)) {
                    reg.coaches.filter(c => c.foodWilling === 'Yes').forEach(c => {
                        const isManager = (c.role || '').toUpperCase().includes('MANAGER');
                        participants.push({
                            personType: isManager ? 'MANAGER' : 'COACH',
                            personRef: c._id,
                            registrationId: reg._id,
                            name: c.name,
                            identifier: c.mobileNo,
                            teamOrSport: reg.universityName,
                            block: c.roomAllocation?.building || '',
                            room: c.roomAllocation?.roomNumber || ''
                        });
                    });
                }
            }
        }

        if (participants.length === 0) {
            return res.status(400).json({ message: 'No participants found to issue tokens' });
        }

        const newlyIssued = [];
        const printPayloads = [];
        let totalSkipped = 0;
        let skippedUnpaid = 0;

        for (const item of targetItems) {
            const currentMeal = item.mealType;
            const currentDate = item.mealDate;

            // Find existing tokens for this group for this specific meal and date
            const existingTokens = await FoodToken.find({
                personRef: { $in: participants.map(p => p.personRef) },
                mealType: currentMeal,
                mealDate: currentDate,
                status: { $ne: 'CANCELLED' }
            }).lean();

            const existingRefMap = new Map();
            existingTokens.forEach(t => existingRefMap.set(t.personRef.toString(), t));

            for (const person of participants) {
                if (existingRefMap.has(person.personRef.toString())) {
                    totalSkipped++;
                    const existingToken = existingRefMap.get(person.personRef.toString());

                    // Update token print count & log reprint action
                    await FoodToken.updateOne(
                        { _id: existingToken._id },
                        {
                            $inc: { printCount: 1 },
                            $set: { lastPrintedAt: new Date() },
                            $push: {
                                auditLog: {
                                    action: 'REPRINT',
                                    performedBy: req.user?.username || 'admin',
                                    timestamp: new Date(),
                                    details: `Bulk reprint for ${person.teamOrSport} (${currentDate} ${currentMeal})`
                                }
                            }
                        }
                    );

                    printPayloads.push({
                        code: existingToken.code,
                        name: existingToken.name,
                        identifier: existingToken.identifier,
                        teamOrSport: existingToken.teamOrSport,
                        block: existingToken.block,
                        room: existingToken.room,
                        eventName: existingToken.eventName,
                        mealType: existingToken.mealType,
                        mealDate: existingToken.mealDate,
                        issuedAt: existingToken.issuedAt,
                        isReprint: true,
                        printCount: (existingToken.printCount || 1) + 1
                    });
                    continue; // Skip creating new, proceed with print
                }

                // Never generate brand-new tokens for unpaid player coupons
                if (
                    person.personType === 'PLAYER' &&
                    !isPlayerCouponPaid(person.playerDoc, person.regCreatedAt, currentDate, currentMeal)
                ) {
                    skippedUnpaid++;
                    continue;
                }

                let codeCreated = false;
                let attempts = 0;
                while (!codeCreated && attempts < 5) {
                    attempts++;
                    const code = generateSecureCode(10);
                    try {
                        const token = await FoodToken.create({
                            code,
                            personType: person.personType,
                            personRef: person.personRef,
                            personTypeModel: 'Registration',
                            name: person.name,
                            identifier: person.identifier,
                            teamOrSport: person.teamOrSport,
                            block: person.block,
                            room: person.room,
                            eventName: EVENT_NAME,
                            mealType: currentMeal,
                            mealDate: currentDate,
                            status: 'ISSUED',
                            issuedBy: req.user?.username || 'admin',
                            issuedAt: new Date(),
                            printCount: 1,
                            lastPrintedAt: new Date(),
                            auditLog: [{
                                action: 'ISSUE',
                                performedBy: req.user?.username || 'admin',
                                timestamp: new Date(),
                                details: `Bulk issue for ${person.teamOrSport} (${currentDate} ${currentMeal})`
                            }]
                        });

                        newlyIssued.push(token);
                        printPayloads.push({
                            code: token.code,
                            name: token.name,
                            identifier: token.identifier,
                            teamOrSport: token.teamOrSport,
                            block: token.block,
                            room: token.room,
                            eventName: token.eventName,
                            mealType: token.mealType,
                            mealDate: token.mealDate,
                            issuedAt: token.issuedAt
                        });
                        codeCreated = true;
                    } catch (err) {
                        if (err.code === 11000 && err.keyPattern?.code) continue;
                        break;
                    }
                }
            }
        }

        if (newlyIssued.length > 0) {
            emitSocketUpdate();
        }

        // Sort printPayloads by participant name, then date, then mealType
        printPayloads.sort((a, b) => {
            const nameCmp = (a.name || '').localeCompare(b.name || '');
            if (nameCmp !== 0) return nameCmp;
            const dateCmp = (a.mealDate || '').localeCompare(b.mealDate || '');
            if (dateCmp !== 0) return dateCmp;
            const mealOrder = { BREAKFAST: 1, LUNCH: 2, DINNER: 3 };
            return (mealOrder[a.mealType] || 0) - (mealOrder[b.mealType] || 0);
        });

        if (newlyIssued.length === 0 && printPayloads.length === 0 && skippedUnpaid > 0) {
            return res.status(402).json({
                message: 'Payment is required before issuing food tokens for unpaid coupons.',
                issuedCount: 0,
                skippedCount: totalSkipped,
                skippedUnpaidCount: skippedUnpaid,
                printPayloads: []
            });
        }

        let message = '';
        if (newlyIssued.length > 0 && totalSkipped > 0) {
            message = `Issued ${newlyIssued.length} new tokens & reprinted ${totalSkipped} existing tokens (${printPayloads.length} sent to printer)`;
        } else if (newlyIssued.length > 0) {
            message = `Issued ${newlyIssued.length} tokens (${printPayloads.length} sent to printer)`;
        } else {
            message = `Tokens already issued. Sending all ${printPayloads.length} tokens to printer for reprint!`;
        }

        res.status(200).json({
            message,
            issuedCount: newlyIssued.length,
            skippedCount: totalSkipped,
            skippedUnpaidCount: skippedUnpaid,
            totalTeamMembers: participants.length,
            printPayloads
        });
    } catch (error) {
        console.error('Error in issueBulk:', error);
        res.status(500).json({ message: 'Failed to bulk issue tokens', error: error.message });
    }
};

/**
 * 3b. Issue All Unissued Meals for a Person on a Specific Date
 * POST /api/food-tokens/issue-day
 */
exports.issueDayTokens = async (req, res) => {
    try {
        const { personType, personRef } = req.body;
        const mealDate = (req.body.mealDate || getTodayString()).trim();

        if (!personType || !personRef) {
            return res.status(400).json({ message: 'personType and personRef are required' });
        }

        // Look up participant snapshot
        let snapshot = null;
        let player = null;
        let regCreatedAt = null;
        if (personType === 'PLAYER' || personType === 'COACH' || personType === 'MANAGER') {
            const reg = await Registration.findOne({
                $or: [
                    { 'players._id': personRef },
                    { 'coaches._id': personRef }
                ]
            }).lean();

            if (!reg) {
                return res.status(404).json({ message: 'Participant not found in registrations' });
            }

            regCreatedAt = reg.createdAt;
            player = reg.players?.find(p => p._id.toString() === personRef.toString()) || null;
            const coach = reg.coaches?.find(c => c._id.toString() === personRef.toString()) || null;
            const person = player || coach;

            if (!person) {
                return res.status(404).json({ message: 'Person not found in team' });
            }

            snapshot = {
                name: person.playerName || person.name,
                identifier: person.mobileNo,
                teamOrSport: reg.universityName,
                block: person.roomAllocation?.building || '',
                room: person.roomAllocation?.roomNumber || '',
                eventName: EVENT_NAME
            };
        } else {
            return res.status(400).json({ message: 'Invalid personType' });
        }

        // Find existing tokens for this person on this date
        const existingTokens = await FoodToken.find({
            personType,
            personRef,
            mealDate,
            status: { $ne: 'CANCELLED' }
        });

        const existingMap = new Map();
        existingTokens.forEach(t => existingMap.set(t.mealType, t));

        const newlyIssued = [];
        const printPayloads = [];

        for (const mealType of MEAL_TYPES) {
            if (existingMap.has(mealType)) {
                // Token already exists -> prepare reprint
                const tokenDoc = existingMap.get(mealType);
                tokenDoc.printCount = (tokenDoc.printCount || 1) + 1;
                tokenDoc.lastPrintedAt = new Date();
                tokenDoc.auditLog.push({
                    action: 'REPRINT',
                    performedBy: req.user?.username || req.user?.name || 'admin',
                    timestamp: new Date(),
                    details: `Day reprint for ${mealDate} (${mealType})`
                });
                await tokenDoc.save();

                printPayloads.push({
                    code: tokenDoc.code,
                    name: tokenDoc.name,
                    identifier: tokenDoc.identifier,
                    teamOrSport: tokenDoc.teamOrSport,
                    block: tokenDoc.block,
                    room: tokenDoc.room,
                    mealType: tokenDoc.mealType,
                    mealDate: tokenDoc.mealDate,
                    eventName: tokenDoc.eventName,
                    isReprint: true,
                    printCount: tokenDoc.printCount
                });
            } else {
                // Never issue unpaid player tokens when player paid only for selected days/coupons
                if (personType === 'PLAYER' && !isPlayerCouponPaid(player, regCreatedAt, mealDate, mealType)) {
                    continue;
                }
                // Skip issuing if participant has not opted for this meal on this date
                if (personType === 'PLAYER' && Array.isArray(player?.mealPlan) && player.mealPlan.length > 0) {
                    const dayMealPlan = player.mealPlan.find(m => m && (m.date === mealDate || m.mealDate === mealDate));
                    if (dayMealPlan && dayMealPlan[mealType.toLowerCase()] === false) {
                        continue;
                    }
                }

                // Generate unique code & create new token
                let uniqueCode = '';
                for (let attempt = 0; attempt < 5; attempt++) {
                    const candidate = generateSecureCode(10);
                    const exists = await FoodToken.exists({ code: candidate });
                    if (!exists) {
                        uniqueCode = candidate;
                        break;
                    }
                }
                if (!uniqueCode) uniqueCode = generateSecureCode(12);

                const tokenDoc = new FoodToken({
                    code: uniqueCode,
                    personType,
                    personRef,
                    personTypeModel: 'Registration',
                    name: snapshot.name,
                    identifier: snapshot.identifier,
                    teamOrSport: snapshot.teamOrSport,
                    block: snapshot.block,
                    room: snapshot.room,
                    eventName: snapshot.eventName,
                    mealType,
                    mealDate,
                    status: 'ISSUED',
                    issuedBy: req.user?.username || req.user?.name || 'admin',
                    issuedAt: new Date(),
                    printCount: 1,
                    lastPrintedAt: new Date(),
                    auditLog: [{
                        action: 'ISSUE',
                        performedBy: req.user?.username || req.user?.name || 'admin',
                        timestamp: new Date(),
                        details: `Day issued for ${mealDate} (${mealType})`
                    }]
                });

                await tokenDoc.save();
                newlyIssued.push(tokenDoc);

                printPayloads.push({
                    code: tokenDoc.code,
                    name: tokenDoc.name,
                    identifier: tokenDoc.identifier,
                    teamOrSport: tokenDoc.teamOrSport,
                    block: tokenDoc.block,
                    room: tokenDoc.room,
                    mealType: tokenDoc.mealType,
                    mealDate: tokenDoc.mealDate,
                    eventName: tokenDoc.eventName,
                    isReprint: false,
                    printCount: 1
                });
            }
        }

        emitSocketUpdate();

        const allTokens = [...existingTokens, ...newlyIssued];

        res.status(200).json({
            message: newlyIssued.length > 0
                ? `Successfully issued ${newlyIssued.length} token(s). Sending all 4 tokens for ${mealDate} to printer.`
                : `Sending all 4 tokens for ${mealDate} to printer.`,
            tokens: allTokens,
            newlyIssuedCount: newlyIssued.length,
            printPayloads
        });
    } catch (error) {
        console.error('Error in issueDayTokens:', error);
        res.status(500).json({ message: 'Failed to issue day tokens', error: error.message });
    }
};

/**
 * 4. Reprint Token
 * POST /api/food-tokens/:id/reprint
 */
exports.reprintToken = async (req, res) => {
    try {
        const token = await FoodToken.findById(req.params.id);

        if (!token) {
            return res.status(404).json({ message: 'Token not found' });
        }

        if (token.status !== 'ISSUED') {
            return res.status(400).json({
                message: `Cannot reprint a ${token.status.toLowerCase()} token.`
            });
        }

        token.printCount += 1;
        token.lastPrintedAt = new Date();
        token.auditLog.push({
            action: 'REPRINT',
            performedBy: req.user?.username || 'admin',
            timestamp: new Date(),
            details: `Reprinted (Copy #${token.printCount})`
        });

        await token.save();

        const printPayload = {
            code: token.code,
            name: token.name,
            identifier: token.identifier,
            teamOrSport: token.teamOrSport,
            block: token.block,
            room: token.room,
            eventName: token.eventName,
            mealType: token.mealType,
            mealDate: token.mealDate,
            issuedAt: token.issuedAt,
            isReprint: true,
            printCount: token.printCount
        };

        res.status(200).json({
            message: `Token reprinted successfully (Copy #${token.printCount})`,
            token,
            printPayload
        });
    } catch (error) {
        console.error('Error in reprintToken:', error);
        res.status(500).json({ message: 'Failed to reprint token', error: error.message });
    }
};


/**
 * 6. Cancel Token
 * POST /api/food-tokens/:id/cancel
 */
exports.cancelToken = async (req, res) => {
    try {
        const { reason } = req.body;
        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: 'A cancellation reason is required' });
        }

        const token = await FoodToken.findById(req.params.id);
        if (!token) {
            return res.status(404).json({ message: 'Token not found' });
        }

        if (token.status !== 'ISSUED') {
            return res.status(400).json({
                message: `Cannot cancel a ${token.status.toLowerCase()} token.`
            });
        }

        token.status = 'CANCELLED';
        token.cancelledBy = req.user?.username || 'admin';
        token.cancelledAt = new Date();
        token.cancelReason = reason.trim();
        token.auditLog.push({
            action: 'CANCEL',
            performedBy: req.user?.username || 'admin',
            timestamp: new Date(),
            details: `Cancelled: ${reason.trim()}`
        });

        await token.save();
        emitSocketUpdate();

        res.status(200).json({
            message: 'Token cancelled successfully',
            token
        });
    } catch (error) {
        console.error('Error in cancelToken:', error);
        res.status(500).json({ message: 'Failed to cancel token', error: error.message });
    }
};

/**
 * 7. List Tokens with filters and pagination
 * GET /api/food-tokens?mealType=&mealDate=&status=&personType=&search=&page=&limit=
 */
exports.getTokens = async (req, res) => {
    try {
        const { mealType, mealDate, status, personType, search, all } = req.query;
        const page = parseInt(req.query.page, 10) || 1;
        const parsedLimit = req.query.limit !== undefined ? parseInt(req.query.limit, 10) : 20;
        const isAll = all === 'true' || parsedLimit === 0;
        const limit = isAll ? 0 : parsedLimit;
        const skip = isAll ? 0 : (page - 1) * limit;

        const filter = {};

        if (mealType) filter.mealType = mealType;
        if (mealDate) filter.mealDate = mealDate;
        if (status) filter.status = status;
        if (personType) filter.personType = personType;

        if (search && search.trim()) {
            const regex = new RegExp(escapeRegex(search.trim()), 'i');
            filter.$or = [
                { code: regex },
                { name: regex },
                { identifier: regex },
                { teamOrSport: regex }
            ];
        }

        let query = FoodToken.find(filter).sort({ createdAt: -1 });
        if (!isAll && limit > 0) {
            query = query.skip(skip).limit(limit);
        }

        const [tokens, total] = await Promise.all([
            query.lean(),
            FoodToken.countDocuments(filter)
        ]);

        res.status(200).json({
            tokens,
            total,
            page: isAll ? 1 : page,
            limit: isAll ? total : limit,
            totalPages: isAll ? 1 : Math.ceil(total / (limit || 1))
        });
    } catch (error) {
        console.error('Error in getTokens:', error);
        res.status(500).json({ message: 'Failed to fetch tokens', error: error.message });
    }
};

/**
 * 8. Summary Statistics for today
 * GET /api/food-tokens/stats
 */
exports.getStats = async (req, res) => {
    try {
        const { mealDate, fromDate, toDate } = req.query;

        // Build match stage: single date, date range, or no filter
        const matchStage = {};
        if (mealDate) {
            matchStage.mealDate = mealDate;
        } else if (fromDate || toDate) {
            matchStage.mealDate = {};
            if (fromDate) matchStage.mealDate.$gte = fromDate;
            if (toDate) matchStage.mealDate.$lte = toDate;
        }

        const hasMatch = Object.keys(matchStage).length > 0;

        const activeTokenMatch = {
            ...matchStage,
            status: { $ne: 'CANCELLED' }
        };

        const [statsAgg, dateAgg, activeTokens, paidRazorpayOrders] = await Promise.all([
            FoodToken.aggregate([
                ...(hasMatch ? [{ $match: matchStage }] : []),
                {
                    $group: {
                        _id: { mealType: '$mealType', status: '$status' },
                        count: { $sum: 1 }
                    }
                }
            ]),
            FoodToken.aggregate([
                ...(hasMatch ? [{ $match: matchStage }] : []),
                {
                    $group: {
                        _id: { mealDate: '$mealDate', mealType: '$mealType', status: '$status' },
                        count: { $sum: 1 }
                    }
                },
                {
                    $sort: { '_id.mealDate': 1 }
                }
            ]),
            FoodToken.find(activeTokenMatch)
                .select('personType personRef mealType mealDate')
                .lean()
                .catch(() => []),
            Payment.find({ gateway: 'RAZORPAY', status: 'PAID' })
                .select('orderId registrationId universityName actualAmount chargedAmount paidAt createdAt playersSummary')
                .lean()
                .catch(() => [])
        ]);

        const registrations = await Registration.find({ 'players.foodWilling': 'Yes' })
            .select('createdAt updatedAt universityName players')
            .lean()
            .catch(() => []);

        const paidOrdersByOrderId = new Map();
        const paidOrdersByRegId = new Map();
        const paidOrdersByUni = new Map();
        for (const ord of (Array.isArray(paidRazorpayOrders) ? paidRazorpayOrders : [])) {
            if (ord?.orderId) {
                paidOrdersByOrderId.set(String(ord.orderId), ord);
            }
            if (ord?.registrationId) {
                const regKey = String(ord.registrationId);
                if (!paidOrdersByRegId.has(regKey)) paidOrdersByRegId.set(regKey, []);
                paidOrdersByRegId.get(regKey).push(ord);
            }
            const uniKey = String(ord?.universityName || '').trim().toLowerCase();
            if (uniKey) {
                if (!paidOrdersByUni.has(uniKey)) paidOrdersByUni.set(uniKey, []);
                paidOrdersByUni.get(uniKey).push(ord);
            }
        }

        const playerPaymentLookup = new Map();
        for (const reg of (Array.isArray(registrations) ? registrations : [])) {
            const teamArrivals = (reg.players || []).map(p => p.arrivalDate).filter(Boolean).sort();
            const teamDepartures = (reg.players || []).map(p => p.departureDate).filter(Boolean).sort();
            const fallbackArrival = teamArrivals[0] || '';
            const fallbackDeparture = teamDepartures[teamDepartures.length - 1] || '';

            const candidateOrders = [
                ...(paidOrdersByRegId.get(String(reg._id)) || []),
                ...(paidOrdersByUni.get(String(reg.universityName || '').trim().toLowerCase()) || [])
            ];

            for (const player of (reg.players || [])) {
                const refStr = String(player?._id || '');
                if (!refStr || player.foodWilling !== 'Yes') continue;

                const staleFalsePositive = isStaleCronFalsePositivePlayer(player, reg.createdAt);
                const partialCronOverwrite = !staleFalsePositive && isPartialCronOverwritePlayer(player);
                const effMode = staleFalsePositive
                    ? 'offline'
                    : String(partialCronOverwrite ? 'Online' : (player.mealPaymentMode || '')).trim().toLowerCase();
                const effStatus = staleFalsePositive
                    ? 'pending'
                    : String(partialCronOverwrite ? 'Partial' : (player.mealPaymentStatus || '')).trim().toLowerCase();
                const effPaidKeys = staleFalsePositive
                    ? new Set()
                    : new Set(Array.isArray(player.paidMealKeys) ? player.paidMealKeys : []);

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

                const onlineOrderKeys = new Set();
                let hasLegacyFullOnlineOrder = false;
                let onlineOrderAmountCap = 0;
                for (const ord of matchedOrders.values()) {
                    const summaries = Array.isArray(ord.playersSummary) ? ord.playersSummary : [];
                    if (summaries.length > 0) {
                        const ps = summaries.find(entry => findMatchingRegistrationPlayer([player], entry));
                        const psKeys = Array.isArray(ps?.paidMealKeys) ? ps.paidMealKeys : [];
                        if (ps) {
                            const psKeysAmt = sumMealKeysAmount(psKeys);
                            onlineOrderAmountCap += Number(ps.actualAmount || 0) || psKeysAmt;
                            if (psKeys.length > 0) {
                                psKeys.forEach(k => onlineOrderKeys.add(k));
                            } else if (Number(player.mealTotalAmount || 0) <= 0 || Number(ps.actualAmount || 0) >= Number(player.mealTotalAmount || 0)) {
                                hasLegacyFullOnlineOrder = true;
                            }
                        }
                    } else if (linkedOrderIds.has(String(ord.orderId))) {
                        onlineOrderAmountCap += Number(ord.actualAmount || ord.chargedAmount || 0);
                        hasLegacyFullOnlineOrder = true;
                    }
                }

                const effArrival = player.arrivalDate || fallbackArrival;
                const effDeparture = player.departureDate || fallbackDeparture;
                const pricedPlayerPlan = calculateMealPlanPricing(
                    player.mealPlan,
                    'Yes',
                    effArrival,
                    effDeparture
                );
                const paidKeysAmt = sumMealKeysAmount(Array.from(effPaidKeys));
                const fullPlayerAmount = Number(player.mealTotalAmount) || pricedPlayerPlan.totalAmount || paidKeysAmt || 0;
                let offlinePaidCap = 0;
                if (effMode !== 'online') {
                    const rawPaid = effStatus === 'paid'
                        ? Math.max(Number(player.mealPaidAmount || 0), fullPlayerAmount, paidKeysAmt)
                        : Math.max(Number(player.mealPaidAmount || 0), paidKeysAmt);
                    offlinePaidCap = Math.max(0, rawPaid - onlineOrderAmountCap);
                }

                playerPaymentLookup.set(refStr, {
                    player,
                    regCreatedAt: reg.createdAt,
                    regUpdatedAt: reg.updatedAt,
                    pricedPlanDays: Array.isArray(pricedPlayerPlan.mealPlan) ? pricedPlayerPlan.mealPlan : [],
                    effMode,
                    effStatus,
                    effPaidKeys,
                    onlineOrderKeys,
                    hasLegacyFullOnlineOrder,
                    onlineOrderAmountCap,
                    offlinePaidCap,
                    matchedOrderIds: Array.from(matchedOrders.keys()),
                    creditedCouponKeys: new Set(),
                    usedOnlineAmt: 0,
                    usedOfflineAmt: 0
                });
            }
        }

        // Build structured stats response
        const statsByMeal = {};
        for (const type of MEAL_TYPES) {
            statsByMeal[type] = {
                issued: 0,
                redeemed: 0,
                cancelled: 0,
                total: 0,
                onlineAmount: 0,
                offlineAmount: 0
            };
        }

        let totalIssued = 0;
        let totalRedeemed = 0;
        let totalCancelled = 0;

        for (const row of statsAgg) {
            const { mealType, status } = row._id;
            const count = row.count;

            if (statsByMeal[mealType]) {
                if (status === 'ISSUED') {
                    statsByMeal[mealType].issued += count;
                    totalIssued += count;
                } else if (status === 'REDEEMED') {
                    statsByMeal[mealType].redeemed += count;
                    totalRedeemed += count;
                } else if (status === 'CANCELLED') {
                    statsByMeal[mealType].cancelled += count;
                    totalCancelled += count;
                } else {
                    statsByMeal[mealType].issued += count;
                    totalIssued += count;
                }
                statsByMeal[mealType].total += count;
            }
        }

        // Build date-wise structured stats
        const byDateMap = {};
        for (const row of dateAgg) {
            const { mealDate: d, mealType, status } = row._id;
            if (!d) continue;

            if (!byDateMap[d]) {
                byDateMap[d] = {
                    date: d,
                    totalIssued: 0,
                    totalRedeemed: 0,
                    totalCancelled: 0,
                    totalTokens: 0,
                    onlineAmount: 0,
                    offlineAmount: 0,
                    breakfast: { issued: 0, redeemed: 0, total: 0, onlineAmount: 0, offlineAmount: 0 },
                    lunch: { issued: 0, redeemed: 0, total: 0, onlineAmount: 0, offlineAmount: 0 },
                    dinner: { issued: 0, redeemed: 0, total: 0, onlineAmount: 0, offlineAmount: 0 }
                };
            }

            const dObj = byDateMap[d];
            const count = row.count;
            const mealKey = (mealType || '').toLowerCase();

            if (status === 'ISSUED') {
                dObj.totalIssued += count;
                dObj.totalTokens += count;
                if (dObj[mealKey]) {
                    dObj[mealKey].issued += count;
                    dObj[mealKey].total += count;
                }
            } else if (status === 'REDEEMED') {
                dObj.totalRedeemed += count;
                dObj.totalTokens += count;
                if (dObj[mealKey]) {
                    dObj[mealKey].redeemed += count;
                    dObj[mealKey].total += count;
                }
            } else if (status === 'CANCELLED') {
                dObj.totalCancelled += count;
            } else {
                dObj.totalIssued += count;
                dObj.totalTokens += count;
                if (dObj[mealKey]) {
                    dObj[mealKey].issued += count;
                    dObj[mealKey].total += count;
                }
            }
        }

        // Accumulate Online vs Offline meal amounts for active (ISSUED + REDEEMED) player tokens
        // Sorted deterministically and capped by actual verified Online/Offline paid amounts
        const mealSortOrder = { Breakfast: 0, Lunch: 1, Dinner: 2 };
        const sortedActiveTokens = (Array.isArray(activeTokens) ? [...activeTokens] : []).sort((a, b) => (
            String(a?.mealDate || '').localeCompare(String(b?.mealDate || '')) ||
            ((mealSortOrder[a?.mealType] ?? 9) - (mealSortOrder[b?.mealType] ?? 9))
        ));

        const ensureDateBucket = (d) => {
            if (!byDateMap[d]) {
                byDateMap[d] = {
                    date: d,
                    totalIssued: 0,
                    totalRedeemed: 0,
                    totalCancelled: 0,
                    totalTokens: 0,
                    onlineAmount: 0,
                    offlineAmount: 0,
                    breakfast: { issued: 0, redeemed: 0, total: 0, onlineAmount: 0, offlineAmount: 0 },
                    lunch: { issued: 0, redeemed: 0, total: 0, onlineAmount: 0, offlineAmount: 0 },
                    dinner: { issued: 0, redeemed: 0, total: 0, onlineAmount: 0, offlineAmount: 0 }
                };
            }
            return byDateMap[d];
        };

        const matchesDateFilter = (d) => {
            if (!d) return false;
            if (mealDate) return d === mealDate;
            if (fromDate && d < fromDate) return false;
            if (toDate && d > toDate) return false;
            return true;
        };

        let overallOnlineAmount = 0;
        let overallOfflineAmount = 0;
        const orderAttributedAmount = new Map();

        const recordOrderAttribution = (info, amount) => {
            if (!amount || !Array.isArray(info.matchedOrderIds) || info.matchedOrderIds.length === 0) return;
            let remaining = amount;
            for (const oid of info.matchedOrderIds) {
                if (remaining <= 0) break;
                const ord = paidOrdersByOrderId.get(oid);
                const ordCap = Number(ord?.actualAmount || ord?.chargedAmount || 0);
                const used = orderAttributedAmount.get(oid) || 0;
                const avail = Math.max(0, ordCap - used);
                if (avail > 0) {
                    const take = Math.min(remaining, avail);
                    orderAttributedAmount.set(oid, used + take);
                    remaining -= take;
                }
            }
        };

        for (const token of sortedActiveTokens) {
            if (!token || token.personType !== 'PLAYER' || !token.mealDate || !token.mealType) continue;
            const info = playerPaymentLookup.get(String(token.personRef));
            if (!info) continue;

            const mealKey = String(token.mealType).toLowerCase();
            const unitPrice = MEAL_PRICES[mealKey] || 0;
            if (unitPrice <= 0) continue;

            const couponKey = `${token.mealDate}_${token.mealType}`;
            const isOnlineCoupon = info.onlineOrderKeys.has(couponKey) ||
                (info.hasLegacyFullOnlineOrder && isPlayerCouponPaid(info.player, info.regCreatedAt, token.mealDate, token.mealType));

            let channel = null;
            let creditAmount = 0;
            const remainingOnline = Math.max(0, info.onlineOrderAmountCap - info.usedOnlineAmt);
            if (isOnlineCoupon && remainingOnline > 0) {
                channel = 'onlineAmount';
                creditAmount = Math.min(unitPrice, remainingOnline);
                info.usedOnlineAmt += creditAmount;
                overallOnlineAmount += creditAmount;
                recordOrderAttribution(info, creditAmount);
            } else if (info.effMode !== 'online' && isPlayerCouponPaid(info.player, info.regCreatedAt, token.mealDate, token.mealType)) {
                const remainingOffline = Math.max(0, info.offlinePaidCap - info.usedOfflineAmt);
                if (remainingOffline > 0) {
                    channel = 'offlineAmount';
                    creditAmount = Math.min(unitPrice, remainingOffline);
                    info.usedOfflineAmt += creditAmount;
                    overallOfflineAmount += creditAmount;
                }
            }

            if (channel && creditAmount > 0) {
                info.creditedCouponKeys.add(couponKey);
                const dObj = ensureDateBucket(token.mealDate);
                dObj[channel] = (dObj[channel] || 0) + creditAmount;
                if (dObj[mealKey]) {
                    dObj[mealKey][channel] = (dObj[mealKey][channel] || 0) + creditAmount;
                }
                if (statsByMeal[token.mealType]) {
                    statsByMeal[token.mealType][channel] = (statsByMeal[token.mealType][channel] || 0) + creditAmount;
                }
            }
        }

        // Shared helper to distribute unattributed amounts across Breakfast (50) / Lunch (100) / Dinner (100)
        const distributeUnattributedToDateBucket = (istDate, amount, channel) => {
            if (!istDate || amount <= 0 || !matchesDateFilter(istDate)) return;
            const dObj = ensureDateBucket(istDate);
            dObj[channel] = (dObj[channel] || 0) + amount;
            if (channel === 'onlineAmount') overallOnlineAmount += amount;
            else overallOfflineAmount += amount;

            const fullDays = Math.floor(amount / 250);
            let rem = amount - fullDays * 250;
            let addB = fullDays * 50;
            let addL = fullDays * 100;
            let addD = fullDays * 100;

            if (rem >= 100) {
                addL += 100;
                rem -= 100;
            }
            if (rem >= 100) {
                addD += 100;
                rem -= 100;
            }
            if (rem >= 50) {
                addB += 50;
                rem -= 50;
            }
            if (rem > 0) {
                addL += rem;
            }

            dObj.breakfast[channel] += addB;
            dObj.lunch[channel] += addL;
            dObj.dinner[channel] += addD;
            if (statsByMeal.Breakfast) statsByMeal.Breakfast[channel] += addB;
            if (statsByMeal.Lunch) statsByMeal.Lunch[channel] += addL;
            if (statsByMeal.Dinner) statsByMeal.Dinner[channel] += addD;
        };

        // Credit paid meals for players whose FoodTokens have not been issued yet
        for (const info of playerPaymentLookup.values()) {
            const hasRemainingOnline = info.onlineOrderAmountCap - info.usedOnlineAmt > 0;
            const hasRemainingOffline = info.effMode !== 'online' && (info.offlinePaidCap - info.usedOfflineAmt > 0);
            if (!hasRemainingOnline && !hasRemainingOffline) continue;

            // First credit any un-issued paidMealKeys (including extra/out-of-range dates like checkout extensions)
            const sortedEffKeys = Array.from(info.effPaidKeys || []).sort();
            for (const couponKey of sortedEffKeys) {
                if (info.creditedCouponKeys.has(couponKey)) continue;
                const sepIdx = String(couponKey).lastIndexOf('_');
                if (sepIdx <= 0) continue;
                const d = couponKey.slice(0, sepIdx);
                const mealType = couponKey.slice(sepIdx + 1);
                const mealKey = mealType.toLowerCase();
                const unitPrice = MEAL_PRICES[mealKey] || 0;
                if (!d || unitPrice <= 0 || !matchesDateFilter(d)) continue;

                const isOnlineCoupon = info.onlineOrderKeys.has(couponKey) ||
                    (info.hasLegacyFullOnlineOrder && isPlayerCouponPaid(info.player, info.regCreatedAt, d, mealType));

                let channel = null;
                let creditAmount = 0;
                const remainingOnline = Math.max(0, info.onlineOrderAmountCap - info.usedOnlineAmt);
                if (isOnlineCoupon && remainingOnline > 0) {
                    channel = 'onlineAmount';
                    creditAmount = Math.min(unitPrice, remainingOnline);
                    info.usedOnlineAmt += creditAmount;
                    overallOnlineAmount += creditAmount;
                    recordOrderAttribution(info, creditAmount);
                } else if (info.effMode !== 'online') {
                    const remainingOffline = Math.max(0, info.offlinePaidCap - info.usedOfflineAmt);
                    if (remainingOffline > 0) {
                        channel = 'offlineAmount';
                        creditAmount = Math.min(unitPrice, remainingOffline);
                        info.usedOfflineAmt += creditAmount;
                        overallOfflineAmount += creditAmount;
                    }
                }

                if (channel && creditAmount > 0) {
                    info.creditedCouponKeys.add(couponKey);
                    const dObj = ensureDateBucket(d);
                    dObj[channel] = (dObj[channel] || 0) + creditAmount;
                    if (dObj[mealKey]) {
                        dObj[mealKey][channel] = (dObj[mealKey][channel] || 0) + creditAmount;
                    }
                    if (statsByMeal[mealType]) {
                        statsByMeal[mealType][channel] = (statsByMeal[mealType][channel] || 0) + creditAmount;
                    }
                }
            }

            const planDays = info.pricedPlanDays || [];
            for (const day of planDays) {
                const d = day?.date;
                if (!matchesDateFilter(d)) continue;

                for (const mealType of MEAL_TYPES) {
                    const mealKey = mealType.toLowerCase();
                    if (day[mealKey] === false) continue;

                    const couponKey = `${d}_${mealType}`;
                    if (info.creditedCouponKeys.has(couponKey)) continue;

                    const unitPrice = MEAL_PRICES[mealKey] || 0;
                    if (unitPrice <= 0) continue;

                    const isOnlineCoupon = info.onlineOrderKeys.has(couponKey) ||
                        (info.hasLegacyFullOnlineOrder && isPlayerCouponPaid(info.player, info.regCreatedAt, d, mealType));

                    let channel = null;
                    let creditAmount = 0;
                    const remainingOnline = Math.max(0, info.onlineOrderAmountCap - info.usedOnlineAmt);
                    if (isOnlineCoupon && remainingOnline > 0) {
                        channel = 'onlineAmount';
                        creditAmount = Math.min(unitPrice, remainingOnline);
                        info.usedOnlineAmt += creditAmount;
                        overallOnlineAmount += creditAmount;
                        recordOrderAttribution(info, creditAmount);
                    } else if (info.effMode !== 'online' && isPlayerCouponPaid(info.player, info.regCreatedAt, d, mealType)) {
                        const remainingOffline = Math.max(0, info.offlinePaidCap - info.usedOfflineAmt);
                        if (remainingOffline > 0) {
                            channel = 'offlineAmount';
                            creditAmount = Math.min(unitPrice, remainingOffline);
                            info.usedOfflineAmt += creditAmount;
                            overallOfflineAmount += creditAmount;
                        }
                    }

                    if (channel && creditAmount > 0) {
                        info.creditedCouponKeys.add(couponKey);
                        const dObj = ensureDateBucket(d);
                        dObj[channel] = (dObj[channel] || 0) + creditAmount;
                        if (dObj[mealKey]) {
                            dObj[mealKey][channel] = (dObj[mealKey][channel] || 0) + creditAmount;
                        }
                        if (statsByMeal[mealType]) {
                            statsByMeal[mealType][channel] = (statsByMeal[mealType][channel] || 0) + creditAmount;
                        }
                    }
                }
            }

            // Reconcile any remaining unattributed offlinePaidCap (e.g. partial offline without paidMealKeys or missing mealPlan)
            const remOfflineAfterLoops = info.effMode !== 'online'
                ? Math.max(0, info.offlinePaidCap - info.usedOfflineAmt)
                : 0;
            if (remOfflineAfterLoops > 0) {
                const refDate = info.player.mealPaidAt || info.regUpdatedAt || info.regCreatedAt || new Date();
                const istDate = new Date(new Date(refDate).getTime() + 5.5 * 60 * 60 * 1000)
                    .toISOString()
                    .slice(0, 10);
                if (matchesDateFilter(istDate)) {
                    info.usedOfflineAmt += remOfflineAfterLoops;
                    distributeUnattributedToDateBucket(istDate, remOfflineAfterLoops, 'offlineAmount');
                }
            }
        }

        // Reconcile any remaining PAID Razorpay order amounts not yet linked to a Registration mealPlan
        for (const ord of (Array.isArray(paidRazorpayOrders) ? paidRazorpayOrders : [])) {
            const ordTotal = Number(ord?.actualAmount || ord?.chargedAmount || 0);
            const used = orderAttributedAmount.get(String(ord?.orderId || '')) || 0;
            let unattributed = Math.max(0, ordTotal - used);
            if (unattributed <= 0) continue;

            // First try exact paidMealKeys from playersSummary if available
            for (const ps of (Array.isArray(ord.playersSummary) ? ord.playersSummary : [])) {
                if (unattributed <= 0) break;
                const keys = Array.isArray(ps?.paidMealKeys) ? ps.paidMealKeys : [];
                for (const key of keys) {
                    if (unattributed <= 0) break;
                    const [d, mealType] = String(key || '').split('_');
                    const mealKey = String(mealType || '').toLowerCase();
                    const unitPrice = MEAL_PRICES[mealKey] || 0;
                    if (!d || unitPrice <= 0 || !matchesDateFilter(d)) continue;
                    const take = Math.min(unitPrice, unattributed);
                    const dObj = ensureDateBucket(d);
                    dObj.onlineAmount = (dObj.onlineAmount || 0) + take;
                    if (dObj[mealKey]) {
                        dObj[mealKey].onlineAmount = (dObj[mealKey].onlineAmount || 0) + take;
                    }
                    if (statsByMeal[mealType]) {
                        statsByMeal[mealType].onlineAmount = (statsByMeal[mealType].onlineAmount || 0) + take;
                    }
                    overallOnlineAmount += take;
                    unattributed -= take;
                }
            }

            if (unattributed <= 0) continue;

            const refDate = ord.paidAt || ord.createdAt || new Date();
            const istDate = new Date(new Date(refDate).getTime() + 5.5 * 60 * 60 * 1000)
                .toISOString()
                .slice(0, 10);
            distributeUnattributedToDateBucket(istDate, unattributed, 'onlineAmount');
        }

        const byDate = Object.values(byDateMap).sort((a, b) => a.date.localeCompare(b.date));

        res.status(200).json({
            mealDate,
            fromDate: fromDate || null,
            toDate: toDate || null,
            byMeal: statsByMeal,
            byDate,
            overall: {
                totalIssued,
                totalRedeemed,
                totalCancelled,
                totalActive: totalIssued + totalRedeemed,
                onlineAmount: overallOnlineAmount,
                offlineAmount: overallOfflineAmount
            }
        });
    } catch (error) {
        console.error('Error in getStats:', error);
        res.status(500).json({ message: 'Failed to compute stats', error: error.message });
    }
};

/**
 * 9. Verify Token by Code
 * POST /api/food-tokens/verify or GET /api/food-tokens/verify/:code
 */
exports.verifyToken = async (req, res) => {
    try {
        const rawCode = (req.body && req.body.code) || (req.params && req.params.code) || (req.query && req.query.code);
        if (!rawCode || typeof rawCode !== 'string' || !rawCode.trim()) {
            return res.status(400).json({ success: false, message: 'Token code is required' });
        }

        const code = rawCode.trim().toUpperCase();
        let token = await FoodToken.findOne({ code });
        let isEventCoupon = false;

        if (!token) {
            const evCoupon = await EventMealCoupon.findOne({ code });
            if (evCoupon) {
                isEventCoupon = true;
                token = {
                    _id: evCoupon._id,
                    code: evCoupon.code,
                    personType: 'EVENT_COUPON',
                    name: evCoupon.participantName,
                    identifier: evCoupon.mobileNo || evCoupon.organization || evCoupon.eventName,
                    teamOrSport: evCoupon.organization || evCoupon.eventName,
                    eventName: evCoupon.eventName,
                    mealType: evCoupon.mealType,
                    mealDate: evCoupon.mealDate,
                    status: evCoupon.status,
                    price: evCoupon.price,
                    issuedBy: evCoupon.issuedBy,
                    issuedAt: evCoupon.issuedAt,
                    redeemedBy: evCoupon.redeemedBy,
                    redeemedAt: evCoupon.redeemedAt,
                    cancelledBy: evCoupon.cancelledBy,
                    cancelReason: evCoupon.cancelReason
                };
            }
        }

        if (!token) {
            return res.status(404).json({
                success: false,
                message: `Token code "${code}" not found. Please verify the code or QR.`,
                code
            });
        }

        // Check if token has expired based on mealDate and mealType cutoff
        if (isMealTokenExpired(token.mealDate, token.mealType)) {
            return res.status(200).json({
                success: false,
                isExpired: true,
                token,
                isEventCoupon,
                status: 'EXPIRED',
                message: `INVALID: Coupon has EXPIRED! Cutoff time passed for ${token.mealType} on ${token.mealDate}.`,
                isValidForRedemption: false,
                isRedeemed: token.status === 'REDEEMED',
                isCancelled: token.status === 'CANCELLED'
            });
        }

        return res.status(200).json({
            success: true,
            token,
            isEventCoupon,
            status: token.status,
            isValidForRedemption: token.status === 'ISSUED',
            isRedeemed: token.status === 'REDEEMED',
            isCancelled: token.status === 'CANCELLED'
        });
    } catch (error) {
        console.error('Error in verifyToken:', error);
        res.status(500).json({ success: false, message: 'Failed to verify token', error: error.message });
    }
};

/**
 * 10. Redeem Token (Food Served)
 * POST /api/food-tokens/redeem
 */
exports.redeemToken = async (req, res) => {
    try {
        const rawCode = (req.body && req.body.code) || (req.body && req.body.tokenId);
        if (!rawCode || typeof rawCode !== 'string' || !rawCode.trim()) {
            return res.status(400).json({ success: false, message: 'Token code or ID is required' });
        }

        const searchCriteria = mongoose.Types.ObjectId.isValid(rawCode.trim())
            ? { $or: [{ _id: rawCode.trim() }, { code: rawCode.trim().toUpperCase() }] }
            : { code: rawCode.trim().toUpperCase() };

        let token = await FoodToken.findOne(searchCriteria);
        let isEventCoupon = false;

        if (!token) {
            token = await EventMealCoupon.findOne(searchCriteria);
            if (token) isEventCoupon = true;
        }

        if (!token) {
            return res.status(404).json({
                success: false,
                message: `Token "${rawCode.trim().toUpperCase()}" not found.`
            });
        }

        const displayName = isEventCoupon ? token.participantName : token.name;

        if (token.status === 'CANCELLED') {
            return res.status(400).json({
                success: false,
                message: `CANNOT REDEEM: Token is CANCELLED! (Reason: ${token.cancelReason || 'Cancelled by admin'})`,
                token
            });
        }

        if (token.status === 'REDEEMED') {
            return res.status(409).json({
                success: false,
                message: `ALREADY REDEEMED: This token was already used on ${new Date(token.redeemedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} by ${token.redeemedBy || 'Staff'}.`,
                token,
                alreadyRedeemed: true
            });
        }

        // Check if token has expired based on mealDate and mealType cutoff
        if (isMealTokenExpired(token.mealDate, token.mealType)) {
            return res.status(410).json({
                success: false,
                isExpired: true,
                message: `INVALID: Coupon has EXPIRED! Meal cutoff time has passed for ${token.mealType} on ${token.mealDate}. This token is no longer valid.`,
                token
            });
        }

        // Mark as REDEEMED
        const redeemer = (req.user && (req.user.username || req.user.name)) || req.body.redeemedBy || 'Staff';
        token.status = 'REDEEMED';
        token.redeemedAt = new Date();
        token.redeemedBy = redeemer;
        if (!isEventCoupon && Array.isArray(token.auditLog)) {
            token.auditLog.push({
                action: 'REDEEM',
                performedBy: redeemer,
                timestamp: new Date(),
                details: `Meal served (${token.mealType}) on ${token.mealDate} via QR Scanner`
            });
        }

        await token.save();
        emitSocketUpdate();

        return res.status(200).json({
            success: true,
            message: `Food served successfully for ${displayName} (${token.mealType})!`,
            token
        });
    } catch (error) {
        console.error('Error in redeemToken:', error);
        res.status(500).json({ success: false, message: 'Failed to redeem token', error: error.message });
    }
};

/**
 * 11. Get all registered players with missing departure date & time
 * GET /api/food-tokens/missing-departure
 */
exports.getMissingDeparturePlayers = async (req, res) => {
    try {
        const registrations = await Registration.find({
            $or: [
                { 'players.departureDate': { $in: [null, '', undefined] } },
                { 'players.departureDate': { $exists: false } }
            ]
        }).lean();

        const missing = [];
        for (const reg of registrations) {
            if (Array.isArray(reg.players)) {
                for (const player of reg.players) {
                    const depDate = (player.departureDate || '').trim();
                    if (!depDate) {
                        missing.push({
                            registrationId: reg._id,
                            playerRef: player._id,
                            playerName: player.playerName,
                            mobileNo: player.mobileNo,
                            gender: player.gender || '',
                            universityName: reg.universityName,
                            arrivalDate: player.arrivalDate || '',
                            arrivalTime: player.arrivalTime || '',
                            departureDate: '',
                            departureTime: player.departureTime || '',
                            block: player.roomAllocation?.building || '',
                            room: player.roomAllocation?.roomNumber || ''
                        });
                    }
                }
            }
        }

        // Sort by university then player name
        missing.sort((a, b) => (a.universityName || '').localeCompare(b.universityName || '') || (a.playerName || '').localeCompare(b.playerName || ''));

        res.status(200).json({
            count: missing.length,
            players: missing
        });
    } catch (error) {
        console.error('Error in getMissingDeparturePlayers:', error);
        res.status(500).json({ message: 'Failed to fetch players with missing departure', error: error.message });
    }
};

/**
 * 12. Update departure date and time for a player
 * PUT /api/food-tokens/update-departure
 */
exports.updatePlayerDeparture = async (req, res) => {
    try {
        const { registrationId, playerRef, departureDate, departureTime } = req.body;

        if (!playerRef || !departureDate || !departureDate.trim()) {
            return res.status(400).json({ message: 'playerRef and departureDate are required' });
        }

        const cleanDate = departureDate.trim();
        const cleanTime = (departureTime || '').trim();

        let reg = null;
        if (registrationId) {
            reg = await Registration.findById(registrationId);
        }
        if (!reg) {
            reg = await Registration.findOne({ 'players._id': playerRef });
        }

        if (!reg) {
            return res.status(404).json({ message: 'Registration not found for player' });
        }

        const player = (reg.players.id ? reg.players.id(playerRef) : null) || (Array.isArray(reg.players) ? reg.players.find(p => String(p._id) === String(playerRef)) : null);
        if (!player) {
            return res.status(404).json({ message: 'Player not found in registration' });
        }

        player.departureDate = cleanDate;
        if (cleanTime !== undefined) {
            player.departureTime = cleanTime;
        }

        await reg.save();
        emitSocketUpdate();

        res.status(200).json({
            success: true,
            message: `Departure details updated successfully for ${player.playerName}!`,
            player: {
                registrationId: reg._id,
                playerRef: player._id,
                playerName: player.playerName,
                departureDate: player.departureDate,
                departureTime: player.departureTime
            }
        });
    } catch (error) {
        console.error('Error in updatePlayerDeparture:', error);
        res.status(500).json({ message: 'Failed to update departure details', error: error.message });
    }
};

/**
 * 13. Confirm Meal Payment for a Player (Offline or Online)
 * POST /api/food-tokens/confirm-payment
 * POST /api/food-tokens/confirm-offline-payment (legacy alias)
 */
const getMealSelectionKeyPrice = (key) => {
    const mealLower = String(key || '').split('_').pop().trim().toLowerCase();
    if (mealLower === 'breakfast') return 50;
    if (mealLower === 'lunch' || mealLower === 'dinner') return 100;
    return 0;
};

const toMealSelectionKey = (item) => {
    if (!item) return '';
    if (typeof item === 'string') return item.trim();
    if (item.mealDate && item.mealType) return `${String(item.mealDate).trim()}_${String(item.mealType).trim()}`;
    return '';
};

exports.confirmPayment = async (req, res) => {
    try {
        const {
            registrationId,
            personRef,
            personRefs,
            paymentMode = 'Offline',
            orderId,
            paymentId,
            paidSelections = null,
            selectionsByPerson = null
        } = req.body;
        const targetRefs = Array.isArray(personRefs) && personRefs.length > 0
            ? personRefs
            : (personRef ? [personRef] : []);

        if (targetRefs.length === 0) {
            return res.status(400).json({ message: 'personRef or personRefs is required' });
        }

        const stringRefs = targetRefs.map(r => String(r));
        let registrations = [];

        if (registrationId && mongoose.Types.ObjectId.isValid(registrationId)) {
            const reg = await Registration.findById(registrationId);
            if (reg) registrations = [reg];
        }

        if (registrations.length === 0) {
            registrations = await Registration.find({ 'players._id': { $in: targetRefs } });
        }

        if (registrations.length === 0) {
            return res.status(404).json({ message: 'Participant(s) not found in registration' });
        }

        const collector = (req.user && (req.user.username || req.user.name)) || 'Admin';
        let updatedCount = 0;
        let lastPlayer = null;
        const updatedPeople = [];

        for (const reg of registrations) {
            let modified = false;
            for (const player of (reg.players || [])) {
                if (stringRefs.includes(String(player._id))) {
                    const pricedFull = calculateMealPlanPricing(
                        player.mealPlan,
                        player.foodWilling || 'Yes',
                        player.arrivalDate,
                        player.departureDate
                    );
                    const fullAmount = Number(player.mealTotalAmount) || pricedFull.totalAmount || 0;
                    if (!player.mealTotalAmount && fullAmount > 0) {
                        player.mealTotalAmount = fullAmount;
                    }

                    const rawPaidBefore = Number(player.mealPaidAmount || 0);
                    const hasOrderLinked = Boolean(player.mealOrderId) || (Array.isArray(player.mealOrderIds) && player.mealOrderIds.length > 0);
                    const staleCronBefore =
                        String(player.mealPaymentStatus || '').trim().toLowerCase() === 'paid' &&
                        String(player.mealPaymentMode || '').trim().toLowerCase() === 'online' &&
                        String(player.mealCollectedBy || '').trim() === 'Razorpay Auto-Sync Cron' &&
                        !hasOrderLinked &&
                        rawPaidBefore === 0;
                    const partialBefore = rawPaidBefore > 0 && fullAmount > 0 && rawPaidBefore < fullAmount;
                    const wasAlreadyPaid =
                        String(player.mealPaymentStatus || '').trim().toLowerCase() === 'paid' &&
                        !staleCronBefore &&
                        !partialBefore;
                    const rawSel = (selectionsByPerson && selectionsByPerson[String(player._id)])
                        || paidSelections;
                    const normalizedKeys = Array.isArray(rawSel)
                        ? rawSel.map(toMealSelectionKey).filter(Boolean)
                        : [];

                    if (normalizedKeys.length > 0) {
                        const existingKeys = new Set(Array.isArray(player.paidMealKeys) ? player.paidMealKeys : []);
                        let addedAmt = 0;
                        let extraUnoptedAmt = 0;
                        for (const key of normalizedKeys) {
                            if (!existingKeys.has(key)) {
                                existingKeys.add(key);
                                const keyPrice = getMealSelectionKeyPrice(key);
                                addedAmt += keyPrice;
                                const lastUnderscore = key.lastIndexOf('_');
                                const mDate = key.substring(0, lastUnderscore);
                                const mType = key.substring(lastUnderscore + 1).toLowerCase();
                                const dayEntry = Array.isArray(player.mealPlan)
                                    ? player.mealPlan.find(d => d && String(d.date || '').trim() === mDate)
                                    : null;
                                const isOpted = dayEntry
                                    ? (dayEntry[mType] !== false && dayEntry[mType] !== 0)
                                    : (player.foodWilling === 'Yes' && (!Array.isArray(player.mealPlan) || player.mealPlan.length === 0));
                                if (!isOpted) {
                                    extraUnoptedAmt += keyPrice;
                                }
                            }
                        }
                        player.paidMealKeys = Array.from(existingKeys);

                        if (wasAlreadyPaid) {
                            // Player already paid for their opted meals; any extra un-opted coupons expand total/paid cleanly
                            if (extraUnoptedAmt > 0) {
                                const prevBase = Math.max(rawPaidBefore, fullAmount);
                                player.mealTotalAmount = prevBase + extraUnoptedAmt;
                                player.mealPaidAmount = prevBase + extraUnoptedAmt;
                            } else {
                                player.mealPaidAmount = Math.max(rawPaidBefore, fullAmount);
                            }
                            player.mealPaymentStatus = 'Paid';
                        } else {
                            const updatedFull = fullAmount + extraUnoptedAmt;
                            if (extraUnoptedAmt > 0) {
                                player.mealTotalAmount = updatedFull;
                            }
                            const prevPaid = staleCronBefore ? 0 : rawPaidBefore;
                            const nextPaid = updatedFull > 0
                                ? Math.min(updatedFull, prevPaid + addedAmt)
                                : (prevPaid + addedAmt);
                            const coversFull = updatedFull <= 0 || nextPaid >= updatedFull;
                            player.mealPaidAmount = coversFull ? (updatedFull || nextPaid) : nextPaid;
                            player.mealPaymentStatus = coversFull ? 'Paid' : 'Partial';
                        }
                    } else {
                        player.mealPaidAmount = fullAmount;
                        player.mealPaymentStatus = 'Paid';
                    }

                    player.mealPaymentMode = paymentMode;
                    player.mealPaidAt = new Date();
                    player.mealCollectedBy = collector;
                    if (orderId) {
                        player.mealOrderId = orderId;
                        const prevOrders = Array.isArray(player.mealOrderIds) ? player.mealOrderIds : [];
                        if (!prevOrders.includes(orderId)) {
                            player.mealOrderIds = [...prevOrders, orderId];
                        }
                    }
                    if (paymentId) player.mealPaymentId = paymentId;
                    modified = true;
                    updatedCount++;
                    lastPlayer = player;
                    updatedPeople.push({
                        personRef: player._id,
                        mealPaymentMode: player.mealPaymentMode,
                        mealPaymentStatus: player.mealPaymentStatus,
                        mealPaidAmount: player.mealPaidAmount || 0,
                        paidMealKeys: Array.isArray(player.paidMealKeys) ? player.paidMealKeys : [],
                        mealPaidAt: player.mealPaidAt,
                        mealCollectedBy: player.mealCollectedBy,
                        mealTotalAmount: player.mealTotalAmount || 0
                    });
                }
            }
            if (modified) {
                await reg.save();
            }
        }

        if (paymentMode === 'Online' && orderId && registrations.length === 1) {
            try {
                await Payment.updateOne(
                    { orderId: String(orderId).trim(), registrationId: null },
                    { $set: { registrationId: registrations[0]._id } }
                );
            } catch (linkErr) {
                console.warn('Could not link Payment orderId to Registration:', linkErr.message);
            }
        }

        emitSocketUpdate();

        return res.status(200).json({
            success: true,
            message: `${paymentMode} meal payment confirmed for ${updatedCount} participant(s).`,
            updatedPeople,
            payment: lastPlayer ? {
                mealPaymentMode: lastPlayer.mealPaymentMode,
                mealPaymentStatus: lastPlayer.mealPaymentStatus,
                mealPaidAmount: lastPlayer.mealPaidAmount || 0,
                paidMealKeys: Array.isArray(lastPlayer.paidMealKeys) ? lastPlayer.paidMealKeys : [],
                mealPaidAt: lastPlayer.mealPaidAt,
                mealCollectedBy: lastPlayer.mealCollectedBy,
                mealTotalAmount: lastPlayer.mealTotalAmount || 0
            } : null
        });
    } catch (error) {
        console.error('Error in confirmPayment:', error);
        res.status(500).json({ message: 'Failed to confirm payment', error: error.message });
    }
};

exports.confirmOfflinePayment = exports.confirmPayment;

/**
 * 14. Generate & Print All Opted Food Tokens for a Player (respecting mealPlan)
 * POST /api/food-tokens/generate-player-tokens
 */
exports.generatePlayerOptedTokens = async (req, res) => {
    try {
        const { registrationId, personRef, markPaid = false } = req.body;
        if (!personRef) {
            return res.status(400).json({ message: 'personRef is required' });
        }

        let reg = null;
        if (registrationId && mongoose.Types.ObjectId.isValid(registrationId)) {
            reg = await Registration.findById(registrationId);
        }
        if (!reg) {
            reg = await Registration.findOne({ 'players._id': personRef });
        }
        if (!reg) {
            return res.status(404).json({ message: 'Registration not found for player' });
        }

        const player = (reg.players.id ? reg.players.id(personRef) : null)
            || (Array.isArray(reg.players) ? reg.players.find(p => String(p._id) === String(personRef)) : null);
        if (!player) {
            return res.status(404).json({ message: 'Player not found in registration' });
        }

        if (player.foodWilling !== 'Yes') {
            return res.status(400).json({ message: `${player.playerName || 'Player'} has not opted for meals.` });
        }

        const departureDate = (player.departureDate || '').trim();
        if (!departureDate) {
            return res.status(400).json({
                message: `Cannot generate tokens for ${player.playerName}: Departure date is missing.`
            });
        }

        const priced = calculateMealPlanPricing(
            player.mealPlan,
            player.foodWilling,
            player.arrivalDate || departureDate,
            departureDate
        );

        const targetMeals = [];
        for (const day of (priced.mealPlan || [])) {
            for (const mealType of MEAL_TYPES) {
                if (day[mealType.toLowerCase()] !== false) {
                    targetMeals.push({ mealDate: day.date, mealType });
                }
            }
        }

        if (targetMeals.length === 0) {
            return res.status(400).json({ message: 'No meals are opted in this player’s meal schedule.' });
        }

        if (markPaid && player.mealPaymentStatus !== 'Paid') {
            player.mealPaymentMode = player.mealPaymentMode || 'Offline';
            player.mealPaymentStatus = 'Paid';
            player.mealPaidAt = new Date();
            player.mealCollectedBy = (req.user && (req.user.username || req.user.name)) || 'Admin';
            await reg.save();
        }

        const existingTokens = await FoodToken.find({
            personType: 'PLAYER',
            personRef: player._id,
            status: { $ne: 'CANCELLED' }
        });

        const existingByKey = new Map();
        existingTokens.forEach(t => {
            existingByKey.set(`${t.mealDate}__${t.mealType}`, t);
        });

        const adminName = (req.user && (req.user.username || req.user.name)) || 'admin';
        const newlyIssued = [];
        const printPayloads = [];
        let reprintedCount = 0;

        for (const { mealDate, mealType } of targetMeals) {
            const key = `${mealDate}__${mealType}`;
            if (existingByKey.has(key)) {
                const existing = existingByKey.get(key);
                existing.printCount = (existing.printCount || 1) + 1;
                existing.lastPrintedAt = new Date();
                existing.auditLog.push({
                    action: 'REPRINT',
                    performedBy: adminName,
                    timestamp: new Date(),
                    details: `Generated/reprinted opted meal token (${mealDate} ${mealType})`
                });
                await existing.save();
                reprintedCount++;
                printPayloads.push({
                    code: existing.code,
                    name: existing.name,
                    identifier: existing.identifier,
                    teamOrSport: existing.teamOrSport,
                    block: existing.block,
                    room: existing.room,
                    mealType: existing.mealType,
                    mealDate: existing.mealDate,
                    eventName: existing.eventName,
                    issuedAt: existing.issuedAt,
                    isReprint: true,
                    printCount: existing.printCount
                });
                continue;
            }

            let uniqueCode = '';
            for (let attempt = 0; attempt < 5; attempt++) {
                const candidate = generateSecureCode(10);
                const exists = await FoodToken.exists({ code: candidate });
                if (!exists) {
                    uniqueCode = candidate;
                    break;
                }
            }
            if (!uniqueCode) uniqueCode = generateSecureCode(12);

            const tokenDoc = await FoodToken.create({
                code: uniqueCode,
                personType: 'PLAYER',
                personRef: player._id,
                personTypeModel: 'Registration',
                name: player.playerName || 'Player',
                identifier: player.mobileNo || '',
                teamOrSport: reg.universityName,
                block: player.roomAllocation?.building || '',
                room: player.roomAllocation?.roomNumber || '',
                eventName: EVENT_NAME,
                mealType,
                mealDate,
                status: 'ISSUED',
                issuedBy: adminName,
                issuedAt: new Date(),
                printCount: 1,
                lastPrintedAt: new Date(),
                auditLog: [{
                    action: 'ISSUE',
                    performedBy: adminName,
                    timestamp: new Date(),
                    details: `Generated opted meal token for ${reg.universityName} (${mealDate} ${mealType})`
                }]
            });

            newlyIssued.push(tokenDoc);
            printPayloads.push({
                code: tokenDoc.code,
                name: tokenDoc.name,
                identifier: tokenDoc.identifier,
                teamOrSport: tokenDoc.teamOrSport,
                block: tokenDoc.block,
                room: tokenDoc.room,
                mealType: tokenDoc.mealType,
                mealDate: tokenDoc.mealDate,
                eventName: tokenDoc.eventName,
                issuedAt: tokenDoc.issuedAt
            });
        }

        const mealOrder = { Breakfast: 1, Lunch: 2, Dinner: 3 };
        printPayloads.sort((a, b) => (
            (a.mealDate || '').localeCompare(b.mealDate || '') ||
            (mealOrder[a.mealType] || 0) - (mealOrder[b.mealType] || 0)
        ));

        emitSocketUpdate();

        const msg = newlyIssued.length > 0 && reprintedCount > 0
            ? `Generated ${newlyIssued.length} new token(s) & prepared ${reprintedCount} existing token(s) for ${player.playerName}.`
            : newlyIssued.length > 0
                ? `Generated ${newlyIssued.length} food token(s) for ${player.playerName}.`
                : `All ${reprintedCount} opted token(s) were already generated — ready to reprint!`;

        return res.status(200).json({
            success: true,
            message: msg,
            issuedCount: newlyIssued.length,
            reprintedCount,
            totalOptedMeals: targetMeals.length,
            payment: {
                mealPaymentMode: player.mealPaymentMode || '',
                mealPaymentStatus: player.mealPaymentStatus || '',
                mealPaidAt: player.mealPaidAt || null,
                mealCollectedBy: player.mealCollectedBy || ''
            },
            printPayloads
        });
    } catch (error) {
        console.error('Error in generatePlayerOptedTokens:', error);
        res.status(500).json({ message: 'Failed to generate player tokens', error: error.message });
    }
};

const normalizeDayMealToggles = (raw = {}) => ({
    breakfast: raw?.breakfast !== false,
    lunch: raw?.lunch !== false,
    dinner: raw?.dinner !== false
});

const parsePriceValue = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    const num = Number(val);
    return Number.isFinite(num) && num >= 0 ? num : null;
};

const normalizeMealPrices = (raw = {}) => ({
    breakfast: parsePriceValue(raw?.breakfast, 50) ?? 50,
    lunch: parsePriceValue(raw?.lunch, 100) ?? 100,
    dinner: parsePriceValue(raw?.dinner, 100) ?? 100
});

const normalizeAssignedAdmins = (raw = []) => {
    if (!Array.isArray(raw)) return [];
    return Array.from(new Set(raw.map(v => String(v || '').trim()).filter(Boolean)));
};

const formatMealConfigDoc = (doc) => ({
    _id: doc._id,
    eventName: doc.eventName || '',
    startDate: doc.startDate || '',
    endDate: doc.endDate || '',
    startDateMeals: normalizeDayMealToggles(doc.startDateMeals),
    endDateMeals: normalizeDayMealToggles(doc.endDateMeals),
    mealPrices: normalizeMealPrices(doc.mealPrices),
    assignedAdmins: normalizeAssignedAdmins(doc.assignedAdmins),
    updatedBy: doc.updatedBy || 'Admin',
    updatedAt: doc.updatedAt || null,
    createdAt: doc.createdAt || null
});

const validateMealConfigPayload = (body = {}) => {
    const cleanEvent = String(body.eventName || '').trim();
    const cleanStart = String(body.startDate || '').trim();
    const cleanEnd = String(body.endDate || '').trim();
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;

    if (!cleanEvent) {
        return { error: 'Event Name is required.' };
    }
    if (!cleanStart || !datePattern.test(cleanStart)) {
        return { error: 'Valid Starting Date (YYYY-MM-DD) is required.' };
    }
    if (!cleanEnd || !datePattern.test(cleanEnd)) {
        return { error: 'Valid Ending Date (YYYY-MM-DD) is required.' };
    }
    if (cleanEnd < cleanStart) {
        return { error: 'Ending Date cannot be before Starting Date.' };
    }

    const rawPrices = body.mealPrices || {};
    const bPrice = parsePriceValue(rawPrices.breakfast, 50);
    const lPrice = parsePriceValue(rawPrices.lunch, 100);
    const dPrice = parsePriceValue(rawPrices.dinner, 100);
    if (bPrice === null || lPrice === null || dPrice === null) {
        return { error: 'Meal prices must be valid non-negative numbers.' };
    }

    const cleanStartMeals = normalizeDayMealToggles(body.startDateMeals);
    const cleanEndMeals = cleanStart === cleanEnd
        ? cleanStartMeals
        : normalizeDayMealToggles(body.endDateMeals);
    const cleanAssignedAdmins = normalizeAssignedAdmins(body.assignedAdmins);

    return {
        data: {
            eventName: cleanEvent,
            startDate: cleanStart,
            endDate: cleanEnd,
            startDateMeals: cleanStartMeals,
            endDateMeals: cleanEndMeals,
            mealPrices: { breakfast: bPrice, lunch: lPrice, dinner: dPrice },
            assignedAdmins: cleanAssignedAdmins
        }
    };
};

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

/**
 * 17. List Event Meal Coupons (filtered by admin's assigned MealConfigs)
 * GET /api/food-tokens/event-coupons
 */
exports.getEventMealCoupons = async (req, res) => {
    try {
        const { mealConfigId, mealDate, mealType, status, search } = req.query || {};
        const allConfigs = await MealConfig.find({}).lean();
        const visibleConfigs = (Array.isArray(allConfigs) ? allConfigs : [])
            .filter(cfg => canAdminAccessMealConfig(cfg, req.user));
        const visibleConfigIds = visibleConfigs.map(c => c._id);

        if (visibleConfigIds.length === 0) {
            return res.status(200).json({
                coupons: [],
                stats: { totalIssued: 0, totalRedeemed: 0, totalCancelled: 0, totalAmount: 0 }
            });
        }

        const filter = {};
        if (mealConfigId && mongoose.Types.ObjectId.isValid(mealConfigId)) {
            const allowed = visibleConfigIds.some(id => String(id) === String(mealConfigId));
            if (!allowed) {
                return res.status(403).json({ message: 'You do not have access to this event meal config.' });
            }
            filter.mealConfigId = mealConfigId;
        } else {
            filter.mealConfigId = { $in: visibleConfigIds };
        }

        if (mealDate) filter.mealDate = String(mealDate).trim();
        if (mealType && MEAL_TYPES.includes(mealType)) filter.mealType = mealType;
        if (status && ['ISSUED', 'REDEEMED', 'CANCELLED'].includes(status)) filter.status = status;

        if (search && String(search).trim()) {
            const regex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            filter.$or = [
                { code: regex },
                { participantName: regex },
                { mobileNo: regex },
                { organization: regex },
                { eventName: regex }
            ];
        }

        const coupons = await EventMealCoupon.find(filter)
            .sort({ createdAt: -1 })
            .limit(500)
            .lean();

        let totalIssued = 0;
        let totalRedeemed = 0;
        let totalCancelled = 0;
        let totalAmount = 0;
        for (const c of (Array.isArray(coupons) ? coupons : [])) {
            if (c.status === 'CANCELLED') {
                totalCancelled++;
            } else {
                totalAmount += Number(c.price || 0);
                if (c.status === 'REDEEMED') totalRedeemed++;
                else totalIssued++;
            }
        }

        return res.status(200).json({
            coupons: Array.isArray(coupons) ? coupons : [],
            stats: {
                totalIssued,
                totalRedeemed,
                totalCancelled,
                totalActive: totalIssued + totalRedeemed,
                totalAmount
            }
        });
    } catch (error) {
        console.error('Error in getEventMealCoupons:', error);
        return res.status(500).json({ message: 'Failed to load event meal coupons', error: error.message });
    }
};

/**
 * 18. Issue Event Meal Coupons for an assigned MealConfig
 * POST /api/food-tokens/event-coupons/issue
 */
exports.issueEventMealCoupons = async (req, res) => {
    try {
        const {
            mealConfigId,
            participantName = '',
            mobileNo = '',
            organization = '',
            selections = [],
            quantity = 1
        } = req.body || {};

        if (!mealConfigId || !mongoose.Types.ObjectId.isValid(mealConfigId)) {
            return res.status(400).json({ message: 'Valid mealConfigId is required.' });
        }

        const cfg = await MealConfig.findById(mealConfigId).lean();
        if (!cfg) {
            return res.status(404).json({ message: 'Selected Meal Config not found.' });
        }
        if (!canAdminAccessMealConfig(cfg, req.user)) {
            return res.status(403).json({ message: 'You are not assigned to this Meal Config.' });
        }

        const cleanName = String(participantName || '').trim() || 'Guest Participant';
        const cleanMobile = String(mobileNo || '').trim();
        const cleanOrg = String(organization || '').trim();
        const qty = Math.max(1, Math.min(50, Math.floor(Number(quantity) || 1)));

        const validSelections = (Array.isArray(selections) ? selections : [])
            .filter(s => s && s.mealDate && s.mealType && isMealAllowedInConfig(cfg, String(s.mealDate).trim(), s.mealType));

        if (validSelections.length === 0) {
            return res.status(400).json({
                message: 'Please select at least one valid date and meal enabled in this Meal Config.'
            });
        }

        // Deduplicate selections by mealDate + mealType
        const uniqueSelMap = new Map();
        for (const s of validSelections) {
            const d = String(s.mealDate).trim();
            const k = `${d}_${s.mealType}`;
            if (!uniqueSelMap.has(k)) {
                uniqueSelMap.set(k, { mealDate: d, mealType: s.mealType });
            }
        }
        const uniqueSelections = Array.from(uniqueSelMap.values());

        const prices = normalizeMealPrices(cfg.mealPrices);
        const adminName = (req.user && (req.user.username || req.user.name)) || 'Admin';
        const createdCoupons = [];

        for (let q = 0; q < qty; q++) {
            for (const sel of uniqueSelections) {
                const mealKey = sel.mealType.toLowerCase();
                const unitPrice = Number(prices[mealKey] ?? 0);

                let code = generateSecureCode(10);
                let exists = await EventMealCoupon.exists({ code });
                let attempts = 0;
                while (exists && attempts < 5) {
                    code = generateSecureCode(10);
                    exists = await EventMealCoupon.exists({ code });
                    attempts++;
                }

                const doc = await EventMealCoupon.create({
                    code,
                    mealConfigId: cfg._id,
                    eventName: cfg.eventName,
                    participantName: qty > 1 ? `${cleanName} #${q + 1}` : cleanName,
                    mobileNo: cleanMobile,
                    organization: cleanOrg,
                    mealDate: sel.mealDate,
                    mealType: sel.mealType,
                    price: unitPrice,
                    status: 'ISSUED',
                    issuedBy: adminName,
                    issuedAt: new Date()
                });
                createdCoupons.push(doc);
            }
        }

        const mealOrder = { Breakfast: 1, Lunch: 2, Dinner: 3 };
        const printPayloads = createdCoupons
            .map(buildEventCouponPrintPayload)
            .sort((a, b) => (
                (a.mealDate || '').localeCompare(b.mealDate || '') ||
                (mealOrder[a.mealType] || 0) - (mealOrder[b.mealType] || 0)
            ));

        const totalAmount = createdCoupons.reduce((s, c) => s + Number(c.price || 0), 0);
        emitSocketUpdate();

        return res.status(201).json({
            success: true,
            message: `Issued ${createdCoupons.length} meal coupon(s) for ${cfg.eventName}!`,
            issuedCount: createdCoupons.length,
            totalAmount,
            coupons: createdCoupons,
            printPayloads
        });
    } catch (error) {
        console.error('Error in issueEventMealCoupons:', error);
        return res.status(500).json({ message: 'Failed to issue event meal coupons', error: error.message });
    }
};

/**
 * 19. Reprint an Event Meal Coupon
 * POST /api/food-tokens/event-coupons/:id/reprint
 */
exports.reprintEventMealCoupon = async (req, res) => {
    try {
        const { id } = req.params;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Valid coupon ID is required.' });
        }
        const coupon = await EventMealCoupon.findById(id).lean();
        if (!coupon) {
            return res.status(404).json({ message: 'Coupon not found.' });
        }
        if (coupon.status === 'CANCELLED') {
            return res.status(400).json({ message: 'Cannot reprint a cancelled coupon.' });
        }
        return res.status(200).json({
            success: true,
            printPayload: buildEventCouponPrintPayload(coupon)
        });
    } catch (error) {
        console.error('Error in reprintEventMealCoupon:', error);
        return res.status(500).json({ message: 'Failed to reprint coupon', error: error.message });
    }
};

/**
 * 20. Cancel an Event Meal Coupon
 * POST /api/food-tokens/event-coupons/:id/cancel
 */
exports.cancelEventMealCoupon = async (req, res) => {
    try {
        const { id } = req.params;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Valid coupon ID is required.' });
        }
        const coupon = await EventMealCoupon.findById(id);
        if (!coupon) {
            return res.status(404).json({ message: 'Coupon not found.' });
        }
        if (coupon.status === 'REDEEMED') {
            return res.status(400).json({ message: 'Cannot cancel an already redeemed coupon.' });
        }
        if (coupon.status === 'CANCELLED') {
            return res.status(400).json({ message: 'Coupon is already cancelled.' });
        }

        const adminName = (req.user && (req.user.username || req.user.name)) || 'Admin';
        coupon.status = 'CANCELLED';
        coupon.cancelledBy = adminName;
        coupon.cancelledAt = new Date();
        coupon.cancelReason = String(req.body?.reason || 'Cancelled by admin').trim();
        await coupon.save();
        emitSocketUpdate();

        return res.status(200).json({ success: true, message: 'Coupon cancelled successfully.', coupon });
    } catch (error) {
        console.error('Error in cancelEventMealCoupon:', error);
        return res.status(500).json({ message: 'Failed to cancel coupon', error: error.message });
    }
};

/**
 * 13. Get All Meals Configs (filtered for admin role when assignedAdmins is specified)
 * GET /api/food-tokens/meals-config
 */
exports.getMealsConfig = async (req, res) => {
    try {
        const docs = await MealConfig.find({}).sort({ updatedAt: -1, createdAt: -1 }).lean();
        const role = String(req.user?.role || '').trim().toLowerCase();
        const userIdStr = String(req.user?.id || req.user?._id || '').trim();
        const usernameStr = String(req.user?.username || '').trim();

        const formatted = (Array.isArray(docs) ? docs : []).map(formatMealConfigDoc);
        const visible = role === 'admin'
            ? formatted.filter(cfg => {
                if (!Array.isArray(cfg.assignedAdmins) || cfg.assignedAdmins.length === 0) return true;
                return (userIdStr && cfg.assignedAdmins.includes(userIdStr)) ||
                    (usernameStr && cfg.assignedAdmins.includes(usernameStr));
            })
            : formatted;

        return res.status(200).json({ configs: visible });
    } catch (error) {
        console.error('Error in getMealsConfig:', error);
        return res.status(500).json({ message: 'Failed to fetch meals configs', error: error.message });
    }
};

/**
 * 14. Create Meals Config
 * POST /api/food-tokens/meals-config
 */
exports.createMealsConfig = async (req, res) => {
    try {
        const { error, data } = validateMealConfigPayload(req.body);
        if (error) {
            return res.status(400).json({ message: error });
        }

        const adminName = (req.user && (req.user.username || req.user.name)) || 'Admin';
        const created = await MealConfig.create({
            ...data,
            updatedBy: adminName
        });

        emitSocketUpdate();

        return res.status(201).json({
            message: 'Meal config created successfully!',
            config: formatMealConfigDoc(created)
        });
    } catch (error) {
        console.error('Error in createMealsConfig:', error);
        return res.status(500).json({ message: 'Failed to create meal config', error: error.message });
    }
};

/**
 * 15. Update Meals Config
 * PUT /api/food-tokens/meals-config/:id
 */
exports.updateMealsConfig = async (req, res) => {
    try {
        const id = req.params?.id || req.body?._id;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Valid config ID is required.' });
        }

        const { error, data } = validateMealConfigPayload(req.body);
        if (error) {
            return res.status(400).json({ message: error });
        }

        const adminName = (req.user && (req.user.username || req.user.name)) || 'Admin';
        const updated = await MealConfig.findByIdAndUpdate(
            id,
            { $set: { ...data, updatedBy: adminName } },
            { returnDocument: 'after' }
        ).lean();

        if (!updated) {
            return res.status(404).json({ message: 'Meal config not found.' });
        }

        emitSocketUpdate();

        return res.status(200).json({
            message: 'Meal config updated successfully!',
            config: formatMealConfigDoc(updated)
        });
    } catch (error) {
        console.error('Error in updateMealsConfig:', error);
        return res.status(500).json({ message: 'Failed to update meal config', error: error.message });
    }
};

/**
 * 16. Delete Meals Config
 * DELETE /api/food-tokens/meals-config/:id
 */
exports.deleteMealsConfig = async (req, res) => {
    try {
        const { id } = req.params;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Valid config ID is required.' });
        }

        const deleted = await MealConfig.findByIdAndDelete(id);
        if (!deleted) {
            return res.status(404).json({ message: 'Meal config not found.' });
        }

        emitSocketUpdate();

        return res.status(200).json({ message: 'Meal config deleted successfully!' });
    } catch (error) {
        console.error('Error in deleteMealsConfig:', error);
        return res.status(500).json({ message: 'Failed to delete meal config', error: error.message });
    }
};
