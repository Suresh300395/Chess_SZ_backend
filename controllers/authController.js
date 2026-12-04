const User = require('../models/User');
const Admin = require('../models/Admin');
const HostelBlock = require('../models/HostelBlock');
const { isMealTokenExpired, MEAL_TYPES, calculateMealPlanPricing, sumMealKeysAmount } = require('../config/mealConfig');
const {
    findMatchingRegistrationPlayer,
    isStaleCronFalsePositivePlayer,
    isPartialCronOverwritePlayer
} = require('./paymentController');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

const getJwtSecret = () => {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
        throw new Error('FATAL: JWT_SECRET environment variable is missing.');
    }
    return secret;
};
const JWT_EXPIRES = '7d';

const { formatUploadUrl } = require('../utils/urlHelper');

// Helper: Format photo path to full URL for clients if relative
const formatPhotoUrl = (req, photoPath) => formatUploadUrl(req, photoPath, null);

// Helper: generate JWT token with algorithm restriction
const generateToken = (user) => {
    return jwt.sign(
        { id: user._id, username: user.username, role: user.role },
        getJwtSecret(),
        { algorithm: 'HS256', expiresIn: JWT_EXPIRES }
    );
};

exports.login = async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ message: 'Username/Mobile and password are required' });
    }
    const cleanIdentifier = String(username).trim();
    try {
        let user = await Admin.findOne({
            $or: [{ username: cleanIdentifier }, { mobile: cleanIdentifier }]
        });
        let isUserAdmin = true;

        if (!user) {
            user = await User.findOne({
                $or: [{ username: cleanIdentifier }, { mobile: cleanIdentifier }]
            });
            isUserAdmin = false;
        }

        if (!user) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }

        // Support both hashed and legacy plain-text passwords (migration period)
        let isMatch = false;
        if (user.password.startsWith('$2')) {
            // Already hashed with bcrypt
            isMatch = await user.comparePassword(password);
        } else {
            // Plain text - legacy, auto-migrate to hashed
            isMatch = (user.password === password);
            if (isMatch) {
                user.password = password; // will be hashed by pre-save hook
                await user.save();
            }
        }

        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }

        const token = generateToken(user);

        res.status(200).json({
            message: 'Login successful',
            token,
            user: {
                id: user._id,
                username: user.username,
                role: user.role,
                name: user.name || null,
                photo: formatPhotoUrl(req, user.photo),
                allowedModules: user.allowedModules || []
            }
        });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.checkMobile = async (req, res) => {
    const { mobile } = req.body;
    if (!mobile) {
        return res.status(400).json({ message: 'Mobile number is required' });
    }
    try {
        const user = await User.findOne({ mobile });
        if (!user) {
            return res.status(404).json({ message: 'Mobile number not registered' });
        }
        res.status(200).json({ message: 'Mobile number found', exists: true });
    } catch (error) {
        console.error('Check mobile error:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.getDashboard = async (req, res) => {
    try {
        const Registration = require('../models/Registration');

        const user = await User.findById(req.user.id).select('-password -__v');
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        let mappedAcc = {
            block: '',
            roomNumber: '',
            roomType: '',
            status: 'Not Allocated'
        };
        let playerDetails = null;
        let reg = null;
        let participant = null;
        let pType = null;
        let needsSave = false;

        // 1. Try explicit relationship first (fastest)
        if (user.registrationId && user.participantId && user.participantType) {
            reg = await Registration.findById(user.registrationId).lean();
            if (reg) {
                const arr = user.participantType === 'player' ? reg.players : reg.coaches;
                participant = arr.find(p => p._id.toString() === user.participantId.toString());
                pType = user.participantType;
            }
        }

        // 2. Fallback: search by mobile if not explicitly linked (backfill strategy)
        if (!participant) {
            const userMobile = String(user.mobile || user.username).trim();
            reg = await Registration.findOne({ 'players.mobileNo': userMobile }).lean();
            if (reg) {
                participant = reg.players.find(p => String(p.mobileNo).trim() === userMobile);
                pType = 'player';
            } else {
                reg = await Registration.findOne({ 'coaches.mobileNo': userMobile }).lean();
                if (reg) {
                    participant = reg.coaches.find(c => String(c.mobileNo).trim() === userMobile);
                    pType = 'coach';
                }
            }

            // Link records for future requests to improve performance
            if (reg && participant) {
                user.registrationId = reg._id;
                user.participantId = participant._id;
                user.participantType = pType;
                needsSave = true;
            }
        }

        // 3. Map details if a valid participant record was found
        if (participant && reg) {
            playerDetails = {
                ...participant,
                universityName: reg.universityName
            };
            if (participant.roomAllocation) {
                mappedAcc = {
                    block: participant.roomAllocation.building || mappedAcc.block,
                    roomNumber: participant.roomAllocation.roomNumber || mappedAcc.roomNumber,
                    roomType: 'Not specified',
                    status: 'Allocated'
                };
            }
        }

        if (needsSave) {
            // Save in the background to avoid delaying the API response
            user.save().catch(err => console.error('Error backfilling user registration info:', err));
        }

        // Calculate user food tokens dynamically from FoodToken collection
        const { FoodToken } = require('../models/FoodToken');
        const userMobile = String(user.mobile || user.username || '').trim();
        const participantRef = participant?._id || user.participantId;

        const tokenOrConditions = [];
        if (participantRef) {
            tokenOrConditions.push({ personRef: participantRef });
        }
        if (userMobile) {
            tokenOrConditions.push({ identifier: userMobile });
        }

        let userFoodTokens = [];
        if (tokenOrConditions.length > 0) {
            userFoodTokens = await FoodToken.find({
                $or: tokenOrConditions,
                mealType: { $in: MEAL_TYPES },
                status: { $ne: 'CANCELLED' }
            }).sort({ mealDate: 1, mealType: 1 }).lean();
        }

        const defaultName = participant?.playerName || participant?.name || user.name || user.username || 'Participant';
        const defaultMobile = participant?.mobileNo || user.mobile || user.username || '';
        const defaultTeam = reg?.universityName || reg?.sport || '';
        const defaultBlock = participant?.roomAllocation?.building || '';
        const defaultRoom = participant?.roomAllocation?.roomNumber || '';

        const tokensWithExpiry = userFoodTokens.map(t => {
            const expired = t.status === 'ISSUED' && isMealTokenExpired(t.mealDate, t.mealType);
            const blockVal = t.block || defaultBlock || '';
            const roomVal = t.room || defaultRoom || '';
            const stayText = (blockVal || roomVal)
                ? [blockVal, roomVal ? (String(roomVal).toLowerCase().includes('room') ? roomVal : `Room ${roomVal}`) : ''].filter(Boolean).join(' - ')
                : 'Not Allocated';

            return {
                id: t._id,
                code: t.code,
                name: t.name || defaultName,
                identifier: t.identifier || defaultMobile,
                teamOrSport: t.teamOrSport || defaultTeam,
                block: blockVal,
                room: roomVal,
                stay: stayText,
                eventName: t.eventName || 'South Zone Inter-University Chess (Men) Tournament',
                mealType: t.mealType,
                mealDate: t.mealDate,
                status: expired ? 'EXPIRED' : t.status,
                rawStatus: t.status,
                isExpired: expired,
                issuedAt: t.issuedAt,
                lastPrintedAt: t.lastPrintedAt || t.issuedAt,
                redeemedAt: t.redeemedAt
            };
        });

        const activeTokens = tokensWithExpiry.filter(t => !t.isExpired && t.status !== 'CANCELLED');
        const usedTokens = tokensWithExpiry.filter(t => t.rawStatus === 'REDEEMED').length;
        const availableTokens = activeTokens.filter(t => t.status === 'ISSUED').length;
        const totalTokens = activeTokens.length;
        const ftStatus = activeTokens.length === 0 ? (usedTokens > 0 ? 'Used' : 'Inactive') : (availableTokens > 0 ? 'Active' : 'Used');

        const foodTokensData = {
            total: totalTokens,
            used: usedTokens,
            available: availableTokens,
            expiredCount: tokensWithExpiry.filter(t => t.isExpired).length,
            status: ftStatus,
            tokens: tokensWithExpiry
        };

        const userPhoto = user.photo || (participant && participant.photo) || null;

        const isCoach = pType === 'coach' || user.role === 'coach' || user.participantType === 'coach';
        let cautionDepositData = {
            amount: 0,
            paid: false,
            refundStatus: 'N/A'
        };

        if (isCoach) {
            const coachDeposit = participant?.cautionDeposit?.paid
                ? participant.cautionDeposit
                : (reg?.cautionDeposit?.paid ? reg.cautionDeposit : null);

            if (coachDeposit && coachDeposit.paid) {
                const payerName = String(coachDeposit.paidBy?.name || coachDeposit.paidByName || '').trim().toLowerCase();
                const payerPhone = String(coachDeposit.paidBy?.phone || '').trim();
                const payerPersonId = String(coachDeposit.paidBy?.personId || '').trim();
                const currentName = String(participant?.name || user.name || '').trim().toLowerCase();
                const currentPhone = String(participant?.mobileNo || user.mobile || user.username || '').trim();
                const currentPersonId = String(participant?._id || '').trim();

                const isPayer = Boolean(
                    participant?.cautionDeposit?.paid ||
                    (payerPersonId && (payerPersonId === currentPersonId || payerPersonId === String(user._id))) ||
                    (payerPhone && currentPhone && (payerPhone === currentPhone || (payerPhone.length >= 10 && currentPhone.length >= 10 && payerPhone.slice(-10) === currentPhone.slice(-10)))) ||
                    (payerName && currentName && payerName === currentName)
                );

                cautionDepositData = {
                    amount: Number(coachDeposit.amount) || 0,
                    paid: true,
                    isPayer,
                    refundStatus: coachDeposit.refundStatus || 'Refund Pending',
                    paidBy: coachDeposit.paidBy?.name || coachDeposit.paidByName || participant?.name || user.name || 'Representative',
                    paidByRole: coachDeposit.paidBy?.role || participant?.role || 'Coach',
                    paidByPhone: coachDeposit.paidBy?.phone || participant?.mobileNo || user.mobile || '',
                    receiptNo: coachDeposit.receiptNo || '',
                    paymentMode: coachDeposit.paymentMode || 'Cash',
                    roomNumber: coachDeposit.paidBy?.roomNumber || participant?.roomAllocation?.roomNumber || mappedAcc?.roomNumber || '',
                    building: participant?.roomAllocation?.building || mappedAcc?.building || '',
                    universityName: reg?.universityName || participant?.university || '',
                    collectedBy: coachDeposit.collectedBy || '',
                    paidAt: coachDeposit.paidAt,
                    refundedAt: coachDeposit.refundedAt || null
                };
            }
        } else {
            // Player / Student
            if (reg && reg.cautionDeposit && reg.cautionDeposit.paid) {
                const payerName = String(reg.cautionDeposit.paidBy?.name || reg.cautionDeposit.paidByName || '').trim().toLowerCase();
                const payerPhone = String(reg.cautionDeposit.paidBy?.phone || '').trim();
                const payerPersonId = String(reg.cautionDeposit.paidBy?.personId || '').trim();

                const currentName = String(participant?.playerName || participant?.name || user.name || '').trim().toLowerCase();
                const currentPhone = String(participant?.mobileNo || user.mobile || user.username || '').trim();
                const currentPersonId = String(participant?._id || '').trim();

                const isPayer = Boolean(
                    (payerPersonId && (payerPersonId === currentPersonId || payerPersonId === String(user._id))) ||
                    (payerPhone && currentPhone && (payerPhone === currentPhone || (payerPhone.length >= 10 && currentPhone.length >= 10 && payerPhone.slice(-10) === currentPhone.slice(-10)))) ||
                    (payerName && currentName && payerName === currentName)
                );

                cautionDepositData = {
                    amount: Number(reg.cautionDeposit.amount) || 0,
                    paid: true,
                    isPayer: isPayer,
                    refundStatus: reg.cautionDeposit.refundStatus || 'Refund Pending',
                    paidBy: reg.cautionDeposit.paidBy?.name || reg.cautionDeposit.paidByName || 'Representative',
                    paidByRole: reg.cautionDeposit.paidBy?.role || 'Player',
                    paidByPhone: reg.cautionDeposit.paidBy?.phone || '',
                    receiptNo: reg.cautionDeposit.receiptNo || '',
                    paymentMode: reg.cautionDeposit.paymentMode || 'Cash',
                    roomNumber: reg.cautionDeposit.paidBy?.roomNumber || mappedAcc?.roomNumber || '',
                    building: mappedAcc?.hostelName || mappedAcc?.building || '',
                    universityName: reg.universityName || '',
                    paidAt: reg.cautionDeposit.paidAt,
                    refundedAt: reg.cautionDeposit.refundedAt || null
                };
            }
        }

        const Payment = require('../models/Payment');
        let mealPaymentData;

        if (isCoach) {
            const orConditions = [];
            if (reg?._id) orConditions.push({ registrationId: reg._id });
            if (reg?.universityName) orConditions.push({ universityName: reg.universityName });

            const teamPaidOrders = orConditions.length > 0
                ? await Payment.find({
                    gateway: 'RAZORPAY',
                    status: 'PAID',
                    $or: orConditions
                }).sort({ paidAt: -1, createdAt: -1 }).lean()
                : [];

            const regPlayers = Array.isArray(reg?.players) ? reg.players : [];
            const onlineOrdersTotal = teamPaidOrders.reduce(
                (sum, ord) => sum + (Number(ord.actualAmount) || Number(ord.chargedAmount) || 0),
                0
            );
            const offlinePaidPlayers = regPlayers.filter(p => {
                const modeLower = String(p.mealPaymentMode || '').trim().toLowerCase();
                const statusLower = String(p.mealPaymentStatus || '').trim().toLowerCase();
                return modeLower === 'offline' && (statusLower === 'paid' || Number(p.mealPaidAmount || 0) > 0);
            });
            const offlinePaidTotal = offlinePaidPlayers.reduce((sum, p) => {
                const statusLower = String(p.mealPaymentStatus || '').trim().toLowerCase();
                const paidAmt = Number(p.mealPaidAmount || 0);
                const totalAmt = Number(p.mealTotalAmount || 0);
                if (paidAmt > 0 && totalAmt > 0 && paidAmt < totalAmt) {
                    return sum + paidAmt;
                }
                return sum + (statusLower === 'paid' ? (totalAmt || paidAmt || 0) : paidAmt);
            }, 0);

            // Fallback if players were synced as Online/Paid without a linked Payment doc
            const onlinePaidPlayersFallback = teamPaidOrders.length === 0
                ? regPlayers.filter(p => {
                    if (isStaleCronFalsePositivePlayer(p, reg?.createdAt)) return false;
                    const statusLower = String(p.mealPaymentStatus || '').trim().toLowerCase();
                    const modeLower = String(p.mealPaymentMode || '').trim().toLowerCase();
                    return modeLower !== 'offline' && (statusLower === 'paid' || statusLower === 'partial' || Number(p.mealPaidAmount || 0) > 0);
                })
                : [];
            const fallbackOnlineTotal = onlinePaidPlayersFallback.reduce((sum, p) => {
                const paidAmt = Number(p.mealPaidAmount || 0);
                const totalAmt = Number(p.mealTotalAmount || 0);
                if (paidAmt > 0 && totalAmt > 0 && paidAmt < totalAmt) return sum + paidAmt;
                return sum + (totalAmt || paidAmt || 0);
            }, 0);

            const totalCoachTeamMealPaid = onlineOrdersTotal + offlinePaidTotal + fallbackOnlineTotal;
            const latestOrder = teamPaidOrders[0] || null;
            const isTeamMealPaid = totalCoachTeamMealPaid > 0 || teamPaidOrders.length > 0 || offlinePaidPlayers.length > 0 || onlinePaidPlayersFallback.length > 0;

            const paidPlayersCount = Math.max(
                teamPaidOrders.reduce((max, o) => Math.max(max, (o.playersSummary || []).length), 0),
                offlinePaidPlayers.length + onlinePaidPlayersFallback.length
            );
            const totalOptedMealsCount = regPlayers.reduce((sum, p) => {
                const isPlayerPaid = String(p.mealPaymentStatus || '').trim().toLowerCase() === 'paid' || Number(p.mealPaidAmount || 0) > 0;
                if (!isPlayerPaid && teamPaidOrders.length === 0) return sum;
                const planCount = Array.isArray(p.mealPlan)
                    ? p.mealPlan.reduce((acc, d) => acc + (d.breakfast ? 1 : 0) + (d.lunch ? 1 : 0) + (d.dinner ? 1 : 0), 0)
                    : 0;
                return sum + planCount;
            }, 0) || userFoodTokens.length;

            const orderIdVal = latestOrder?.orderId || '';
            const paymentIdVal = latestOrder?.paymentId || '';
            const latestOffline = offlinePaidPlayers[0] || onlinePaidPlayersFallback[0] || null;
            const receiptNoVal = paymentIdVal
                ? `FT-${paymentIdVal.replace(/^pay_/, '').slice(-8).toUpperCase()}`
                : (orderIdVal
                    ? `FT-${orderIdVal.replace(/^order_/, '').slice(-8).toUpperCase()}`
                    : (latestOffline?._id ? `FT-${latestOffline._id.toString().slice(-6).toUpperCase()}` : 'FT-TEAM'));

            mealPaymentData = {
                foodWilling: isTeamMealPaid ? 'Yes' : (participant?.foodWilling || 'No'),
                paid: isTeamMealPaid,
                status: isTeamMealPaid ? 'Paid' : 'Not Paid',
                mode: (teamPaidOrders.length > 0 || onlinePaidPlayersFallback.length > 0) ? 'Online' : (isTeamMealPaid ? 'Offline' : ''),
                amount: totalCoachTeamMealPaid,
                paidAt: latestOrder?.paidAt || latestOffline?.mealPaidAt || null,
                collectedBy: teamPaidOrders.length > 0
                    ? 'Razorpay Gateway'
                    : (latestOffline?.mealCollectedBy || 'Desk Coordinator'),
                orderId: orderIdVal,
                paymentId: paymentIdVal,
                receiptNo: isTeamMealPaid ? receiptNoVal : '',
                universityName: reg?.universityName || participant?.university || '',
                playerName: paidPlayersCount > 0
                    ? `${reg?.universityName || 'Team'} (${paidPlayersCount} ${paidPlayersCount === 1 ? 'Player' : 'Players'})`
                    : (participant?.name || user.name || 'Coach'),
                mobileNo: participant?.mobileNo || user.mobile || '',
                optedMealsCount: totalOptedMealsCount
            };
        } else {
            const knownOrderIds = [...new Set([
                participant?.mealOrderId,
                ...(Array.isArray(participant?.mealOrderIds) ? participant.mealOrderIds : [])
            ].map(v => String(v || '').trim()).filter(Boolean))];

            const playerOrConditions = [];
            if (knownOrderIds.length > 0) playerOrConditions.push({ orderId: { $in: knownOrderIds } });
            if (reg?._id) playerOrConditions.push({ registrationId: reg._id });
            if (reg?.universityName) playerOrConditions.push({ universityName: reg.universityName });

            let candidateOrders = [];
            if (playerOrConditions.length > 0 && typeof Payment.find === 'function') {
                candidateOrders = await Payment.find({
                    status: 'PAID',
                    $or: playerOrConditions
                }).sort({ paidAt: -1, createdAt: -1 }).lean();
            } else if (typeof Payment.findOne === 'function') {
                let singleDoc = null;
                if (participant?.mealOrderId) {
                    singleDoc = await Payment.findOne({ orderId: participant.mealOrderId, status: 'PAID' }).lean();
                } else if (reg?.universityName && (participant?.playerName || participant?.name)) {
                    singleDoc = await Payment.findOne({
                        universityName: reg.universityName,
                        status: 'PAID',
                        'playersSummary.playerName': participant.playerName || participant.name
                    }).sort({ createdAt: -1 }).lean();
                }
                if (singleDoc) candidateOrders = [singleDoc];
            }

            // Filter candidate orders strictly down to orders covering THIS participant and dedupe by orderId
            const participantArr = participant ? [participant] : [];
            const matchedOrdersMap = new Map();
            for (const ord of (Array.isArray(candidateOrders) ? candidateOrders : [])) {
                if (!ord) continue;
                const ordId = String(ord.orderId || ord._id || '').trim();
                if (!ordId || matchedOrdersMap.has(ordId)) continue;
                const summary = Array.isArray(ord.playersSummary) ? ord.playersSummary : [];
                const hasSummaryMatch = participantArr.length > 0 && summary.some(ps => Boolean(findMatchingRegistrationPlayer(participantArr, ps)));
                const isDirectOrder = knownOrderIds.includes(ordId) && summary.length === 0;
                if (hasSummaryMatch || isDirectOrder) {
                    matchedOrdersMap.set(ordId, ord);
                }
            }
            const matchedOrders = [...matchedOrdersMap.values()];
            const onlinePaymentDoc = matchedOrders[0] || null;

            let onlinePaidFromOrders = 0;
            const onlineOrderKeys = new Set();
            for (const ord of matchedOrders) {
                const summary = Array.isArray(ord.playersSummary) ? ord.playersSummary : [];
                const matchedEntries = participantArr.length > 0
                    ? summary.filter(ps => Boolean(findMatchingRegistrationPlayer(participantArr, ps)))
                    : [];
                if (matchedEntries.length > 0) {
                    for (const ps of matchedEntries) {
                        const psKeys = Array.isArray(ps.paidMealKeys)
                            ? ps.paidMealKeys
                            : (Array.isArray(ps.mealKeys) ? ps.mealKeys : []);
                        psKeys.forEach(k => onlineOrderKeys.add(String(k)));
                        const entryAmt = Number(ps.actualAmount || 0) || (psKeys.length > 0 ? sumMealKeysAmount(psKeys) : 0);
                        onlinePaidFromOrders += entryAmt;
                    }
                } else {
                    onlinePaidFromOrders += Number(ord.actualAmount || ord.chargedAmount || 0);
                }
            }

            const staleCron = isStaleCronFalsePositivePlayer(participant, reg?.createdAt) && matchedOrders.length === 0;
            const partialCron = !staleCron && isPartialCronOverwritePlayer(participant);
            const rawStatusLower = staleCron ? 'pending' : String(participant?.mealPaymentStatus || '').trim().toLowerCase();

            const playerPaidKeys = new Set([
                ...(Array.isArray(participant?.paidMealKeys) ? participant.paidMealKeys.map(k => String(k)) : []),
                ...onlineOrderKeys
            ]);
            const keysPaidAmt = playerPaidKeys.size > 0 ? sumMealKeysAmount([...playerPaidKeys]) : 0;

            const hasMealPlan = Array.isArray(participant?.mealPlan) && participant.mealPlan.length > 0;
            const planPricing = hasMealPlan
                ? calculateMealPlanPricing(participant.mealPlan, participant.foodWilling, participant.arrivalDate, participant.departureDate)
                : { totalAmount: 0 };
            const optedMealsCount = (participant?.mealPlan || []).reduce(
                (acc, d) => acc + (d.breakfast ? 1 : 0) + (d.lunch ? 1 : 0) + (d.dinner ? 1 : 0),
                0
            ) || userFoodTokens.length;

            const storedTotalAmt = Number(participant?.mealTotalAmount || 0);
            const planTotalAmt = Number(planPricing?.totalAmount || 0);
            const fullStayBase = Math.max(storedTotalAmt, planTotalAmt);

            const playerPaidAmt = staleCron ? 0 : Number(participant?.mealPaidAmount || 0);
            const modeLower = String(participant?.mealPaymentMode || '').trim().toLowerCase();
            let paidAmount = Math.max(playerPaidAmt, onlinePaidFromOrders, keysPaidAmt);

            // Guard against erroneous full-stay writes when both Razorpay orders and paidMealKeys show only partial coupons paid
            if (
                matchedOrders.length > 0 &&
                onlinePaidFromOrders > 0 &&
                fullStayBase > 0 &&
                onlinePaidFromOrders < fullStayBase &&
                keysPaidAmt > 0 &&
                keysPaidAmt < fullStayBase &&
                modeLower !== 'offline'
            ) {
                paidAmount = Math.max(onlinePaidFromOrders, keysPaidAmt);
            } else if (
                rawStatusLower === 'paid' &&
                !staleCron &&
                !partialCron &&
                matchedOrders.length === 0 &&
                paidAmount === 0 &&
                fullStayBase > 0
            ) {
                // Legacy / offline Desk full-paid record without explicit mealPaidAmount
                paidAmount = fullStayBase;
            }

            const effectiveTotalAmount = Math.max(fullStayBase, paidAmount);
            const isPartialPaid = paidAmount > 0 && effectiveTotalAmount > 0 && paidAmount < effectiveTotalAmount;
            const isFullPaid = !isPartialPaid && (
                (paidAmount > 0 && (effectiveTotalAmount === 0 || paidAmount >= effectiveTotalAmount)) ||
                (rawStatusLower === 'paid' && !staleCron && !partialCron && effectiveTotalAmount > 0)
            );
            const isMealPaid = isFullPaid || isPartialPaid;
            const remainingAmount = Math.max(0, effectiveTotalAmount - paidAmount);

            const isFoodWilling = String(participant?.foodWilling || '').trim().toLowerCase() === 'yes' || isMealPaid;
            const mealMode = (onlinePaymentDoc && modeLower !== 'offline') ? 'Online' : (participant?.mealPaymentMode || (onlinePaymentDoc ? 'Online' : (isMealPaid ? 'Offline' : '')));
            const displayAmount = isMealPaid ? paidAmount : effectiveTotalAmount;
            const latestOrderPaidMs = onlinePaymentDoc?.paidAt ? new Date(onlinePaymentDoc.paidAt).getTime() : 0;
            const participantPaidMs = participant?.mealPaidAt ? new Date(participant.mealPaidAt).getTime() : 0;
            const useLatestOrderMeta = Boolean(onlinePaymentDoc && (!participant?.mealOrderId || latestOrderPaidMs >= participantPaidMs));
            const orderIdVal = useLatestOrderMeta
                ? (onlinePaymentDoc?.orderId || participant?.mealOrderId || knownOrderIds[knownOrderIds.length - 1] || '')
                : (participant?.mealOrderId || onlinePaymentDoc?.orderId || knownOrderIds[knownOrderIds.length - 1] || '');
            const paymentIdVal = useLatestOrderMeta
                ? (onlinePaymentDoc?.paymentId || participant?.mealPaymentId || '')
                : (participant?.mealPaymentId || onlinePaymentDoc?.paymentId || '');
            const latestPaidAtVal = staleCron
                ? null
                : (useLatestOrderMeta ? (onlinePaymentDoc?.paidAt || participant?.mealPaidAt || null) : (participant?.mealPaidAt || onlinePaymentDoc?.paidAt || null));
            const receiptNoVal = staleCron
                ? ''
                : ((!useLatestOrderMeta && participant?.mealReceiptNo) || (paymentIdVal
                    ? `FT-${paymentIdVal.replace(/^pay_/, '').slice(-8).toUpperCase()}`
                    : (orderIdVal
                        ? `FT-${orderIdVal.replace(/^order_/, '').slice(-8).toUpperCase()}`
                        : (participant?._id ? `FT-${participant._id.toString().slice(-6).toUpperCase()}` : 'FT-MANUAL'))));
            const paidMealsCount = playerPaidKeys.size > 0 ? playerPaidKeys.size : (isFullPaid ? optedMealsCount : 0);

            mealPaymentData = {
                foodWilling: isFoodWilling ? 'Yes' : 'No',
                paid: isMealPaid,
                partial: isPartialPaid,
                status: isFullPaid ? 'Paid' : (isPartialPaid ? 'Partial' : (isFoodWilling ? 'Pending' : 'Not Opted')),
                mode: mealMode,
                amount: displayAmount,
                paidAmount,
                totalAmount: effectiveTotalAmount,
                remainingAmount,
                paidAt: latestPaidAtVal,
                collectedBy: staleCron ? '' : (participant?.mealCollectedBy || (onlinePaymentDoc ? 'Razorpay Gateway' : 'Desk Coordinator')),
                orderId: orderIdVal,
                paymentId: paymentIdVal,
                receiptNo: receiptNoVal,
                universityName: reg?.universityName || participant?.university || '',
                playerName: participant?.playerName || participant?.name || user.name || 'Participant',
                mobileNo: participant?.mobileNo || user.mobile || '',
                optedMealsCount,
                paidMealsCount
            };
        }

        res.status(200).json({
            name: user.name || user.username,
            email: user.username,
            role: user.role,
            userType: isCoach ? 'coach' : 'player',
            photo: formatPhotoUrl(req, userPhoto),
            photoPath: userPhoto,
            accommodation: mappedAcc,
            foodTokens: foodTokensData,
            cautionDeposit: cautionDepositData,
            mealPayment: mealPaymentData,
            details: playerDetails
        });
    } catch (error) {
        console.error('Dashboard error:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.getAccommodationDetails = async (req, res) => {
    try {
        const Registration = require('../models/Registration');
        const user = await User.findById(req.user.id).select('registrationId participantId participantType mobile username');
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        let building = null;
        let roomNumber = null;
        let floor = null;
        let allocatedAt = null;

        // Find user's allocation
        if (user.registrationId && user.participantId) {
            const reg = await Registration.findById(user.registrationId).lean();
            if (reg) {
                const arr = user.participantType === 'player' ? reg.players : reg.coaches;
                const p = arr.find(x => x._id.toString() === user.participantId.toString());
                if (p && p.roomAllocation) {
                    building = p.roomAllocation.building;
                    roomNumber = p.roomAllocation.roomNumber;
                    floor = p.roomAllocation.floor;
                    allocatedAt = p.roomAllocation.allocatedAt;
                }
            }
        } else {
            // Fallback mobile lookup
            const mobile = String(user.mobile || user.username).trim();
            const reg = await Registration.findOne({
                $or: [
                    { 'players.mobileNo': mobile },
                    { 'coaches.mobileNo': mobile }
                ]
            }).lean();
            if (reg) {
                const p = reg.players.find(x => String(x.mobileNo).trim() === mobile) ||
                    reg.coaches.find(x => String(x.mobileNo).trim() === mobile);
                if (p && p.roomAllocation) {
                    building = p.roomAllocation.building;
                    roomNumber = p.roomAllocation.roomNumber;
                    floor = p.roomAllocation.floor;
                    allocatedAt = p.roomAllocation.allocatedAt;
                }
            }
        }

        if (!building || !roomNumber) {
            return res.status(200).json({ 
                allocated: false, 
                message: 'Accommodation not allocated yet' 
            });
        }

        // Find roommates
        // We query Registration to find any player or coach in the same building and room
        const roommates = [];
        const allRegs = await Registration.find({
            $or: [
                { 'players.roomAllocation.building': building, 'players.roomAllocation.roomNumber': roomNumber },
                { 'coaches.roomAllocation.building': building, 'coaches.roomAllocation.roomNumber': roomNumber }
            ]
        }).lean();

        for (const r of allRegs) {
            r.players.forEach(p => {
                if (p.roomAllocation && p.roomAllocation.building === building && p.roomAllocation.roomNumber === roomNumber) {
                    roommates.push({
                        id: p._id.toString(),
                        name: p.playerName,
                        course: r.universityName, // Using university as course/reg info for now
                        regNo: p.mobileNo, // Using mobile as regNo for now
                        status: 'Allocated'
                    });
                }
            });
            r.coaches.forEach(c => {
                if (c.roomAllocation && c.roomAllocation.building === building && c.roomAllocation.roomNumber === roomNumber) {
                    roommates.push({
                        id: c._id.toString(),
                        name: c.name,
                        course: r.universityName + ' (Coach)',
                        regNo: c.mobileNo,
                        status: 'Allocated'
                    });
                }
            });
        }

        // Fetch block details from the database if they exist
        const blockDetails = await HostelBlock.findOne({ name: building }) || {};

        // Fetch dynamic accommodation guidelines
        const HostelGuideline = require('../models/HostelGuideline');
        const guidelineDoc = await HostelGuideline.findOne().sort({ updatedAt: -1 });
        const guidelines = guidelineDoc && guidelineDoc.points && guidelineDoc.points.length > 0
            ? guidelineDoc.points
            : [
                'Keep the room clean and maintain discipline.',
                'Any damage to property will be charged.',
                'Visitors are not allowed inside the hostel rooms.',
                'Follow hostel timings strictly.',
                'Report maintenance issues to the warden office.',
                'Ragging is strictly prohibited.'
            ];

        res.status(200).json({
            building,
            roomNumber,
            floor,
            allocatedAt,
            status: 'Allocated',
            capacity: blockDetails.capacityPerRoom ? `${blockDetails.capacityPerRoom} Sharing` : '4 Sharing',
            roommates,
            hostelInfo: {
                name: blockDetails.name || building,
                block: blockDetails.block || building,
                warden: blockDetails.incharge || blockDetails.warden || '',
                wardenContact: blockDetails.inchargeContact || blockDetails.wardenContact || '',
                incharge: blockDetails.incharge || blockDetails.warden || '',
                inchargeContact: blockDetails.inchargeContact || blockDetails.wardenContact || '',
                officeHours: blockDetails.officeHours || '',
                address: blockDetails.address || ''
            },
            guidelines
        });

    } catch (error) {
        console.error('Accommodation details error:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.getFoodTokenDetails = async (req, res) => {
    try {
        const Registration = require('../models/Registration');
        const { FoodToken } = require('../models/FoodToken');
        const user = await User.findById(req.user.id).select('registrationId participantId participantType mobile username name');
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        let participant = null;
        let reg = null;
        if (user.registrationId && user.participantId) {
            reg = await Registration.findById(user.registrationId).lean();
            if (reg) {
                const arr = user.participantType === 'player' ? reg.players : reg.coaches;
                participant = arr.find(x => x._id.toString() === user.participantId.toString());
            }
        }
        if (!participant) {
            const userMobile = String(user.mobile || user.username).trim();
            reg = await Registration.findOne({ 'players.mobileNo': userMobile }).lean();
            if (reg) {
                participant = reg.players.find(p => String(p.mobileNo).trim() === userMobile);
            } else {
                reg = await Registration.findOne({ 'coaches.mobileNo': userMobile }).lean();
                if (reg) {
                    participant = reg.coaches.find(c => String(c.mobileNo).trim() === userMobile);
                }
            }
        }

        const userMobile = String(user.mobile || user.username || '').trim();
        const participantRef = participant?._id || user.participantId;

        const tokenOrConditions = [];
        if (participantRef) {
            tokenOrConditions.push({ personRef: participantRef });
        }
        if (userMobile) {
            tokenOrConditions.push({ identifier: userMobile });
        }

        let tokens = [];
        if (tokenOrConditions.length > 0) {
            tokens = await FoodToken.find({
                $or: tokenOrConditions,
                mealType: { $in: MEAL_TYPES },
                status: { $ne: 'CANCELLED' }
            }).sort({ mealDate: 1, mealType: 1 }).lean();
        }

        const defaultName = participant?.playerName || participant?.name || user.name || user.username || 'Participant';
        const defaultMobile = participant?.mobileNo || user.mobile || user.username || '';
        const defaultTeam = reg?.universityName || reg?.sport || '';
        const defaultBlock = participant?.roomAllocation?.building || '';
        const defaultRoom = participant?.roomAllocation?.roomNumber || '';

        const tokensWithExpiry = tokens.map(t => {
            const expired = t.status === 'ISSUED' && isMealTokenExpired(t.mealDate, t.mealType);
            const blockVal = t.block || defaultBlock || '';
            const roomVal = t.room || defaultRoom || '';
            const stayText = (blockVal || roomVal)
                ? [blockVal, roomVal ? (String(roomVal).toLowerCase().includes('room') ? roomVal : `Room ${roomVal}`) : ''].filter(Boolean).join(' - ')
                : 'Not Allocated';

            return {
                id: t._id,
                code: t.code,
                name: t.name || defaultName,
                identifier: t.identifier || defaultMobile,
                teamOrSport: t.teamOrSport || defaultTeam,
                block: blockVal,
                room: roomVal,
                stay: stayText,
                eventName: t.eventName || 'South Zone Inter-University Chess (Men) Tournament',
                mealType: t.mealType,
                mealDate: t.mealDate,
                status: expired ? 'EXPIRED' : t.status,
                rawStatus: t.status,
                isExpired: expired,
                issuedAt: t.issuedAt,
                lastPrintedAt: t.lastPrintedAt || t.issuedAt,
                redeemedAt: t.redeemedAt
            };
        });

        const activeTokens = tokensWithExpiry.filter(t => !t.isExpired && t.status !== 'CANCELLED');
        const used = tokensWithExpiry.filter(t => t.rawStatus === 'REDEEMED').length;
        const available = activeTokens.filter(t => t.status === 'ISSUED').length;
        const total = activeTokens.length;

        res.status(200).json({
            userName: participant?.playerName || participant?.name || user.name || user.username,
            teamOrSport: reg?.universityName || reg?.sport || '',
            total,
            used,
            available,
            expiredCount: tokensWithExpiry.filter(t => t.isExpired).length,
            status: total === 0 ? (used > 0 ? 'Used' : 'Inactive') : (available > 0 ? 'Active' : 'Used'),
            tokens: tokensWithExpiry
        });
    } catch (error) {
        console.error('getFoodTokenDetails error:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.getMe = async (req, res) => {
    try {
        let user = await Admin.findById(req.user.id).select('-password -__v');
        if (!user) {
            user = await User.findById(req.user.id).select('-password -__v');
        }
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }
        res.status(200).json({
            id: user._id,
            username: user.username,
            role: user.role,
            name: user.name || null,
            photo: formatPhotoUrl(req, user.photo),
            allowedModules: user.allowedModules || []
        });
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.registerAdmin = async (req, res) => {
    const { username, password, mobile, allowedModules } = req.body;
    if (!username || !password) {
        return res.status(400).json({ message: 'Username and password are required' });
    }
    try {
        const existingUser = await Admin.findOne({ username });
        if (existingUser) {
            return res.status(400).json({ message: 'Username already exists' });
        }

        const modules = Array.isArray(allowedModules) ? allowedModules : [];
        const newUser = await Admin.create({ username, password, mobile, role: 'admin', allowedModules: modules });
        try {
            require('../socket').getIO().emit('admins_updated');
        } catch (e) {}
        res.status(201).json({
            message: 'Admin created successfully',
            user: { id: newUser._id, username: newUser.username, role: newUser.role, allowedModules: newUser.allowedModules }
        });
    } catch (error) {
        console.error('Register admin error:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.getAdmins = async (req, res) => {
    try {
        const admins = await Admin.find({ role: 'admin' }).select('-password -__v');
        res.status(200).json(admins);
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.updateAdmin = async (req, res) => {
    const { id } = req.params;
    const { username, password, mobile, allowedModules } = req.body;
    try {
        const admin = await Admin.findById(id);
        if (!admin) {
            return res.status(404).json({ message: 'Admin not found' });
        }

        if (username) admin.username = username;
        if (mobile !== undefined) admin.mobile = mobile;
        if (Array.isArray(allowedModules)) {
            admin.allowedModules = allowedModules;
        }
        if (password) {
            admin.password = password; // will be auto-hashed by pre-save hook
        }

        await admin.save();
        try {
            require('../socket').getIO().emit('admins_updated');
        } catch (e) {}
        res.status(200).json({
            message: 'Admin updated successfully',
            user: { id: admin._id, username: admin.username, mobile: admin.mobile, role: admin.role, allowedModules: admin.allowedModules || [] }
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ message: 'Username already exists' });
        }
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.deleteAdmin = async (req, res) => {
    const { id } = req.params;
    try {
        const admin = await Admin.findByIdAndDelete(id);
        if (!admin) {
            return res.status(404).json({ message: 'Admin not found' });
        }
        try {
            require('../socket').getIO().emit('admins_updated');
        } catch (e) {}
        res.status(200).json({ message: 'Admin deleted successfully' });
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.updateProfilePhoto = async (req, res) => {
    try {
        const { photo } = req.body;
        if (!photo) {
            return res.status(400).json({ message: 'Photo is required' });
        }

        let user = await User.findById(req.user.id);
        let isAdmin = false;

        if (!user) {
            user = await Admin.findById(req.user.id);
            isAdmin = true;
        }

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        let savedPath = photo;

        // Save physical image file to disk if base64 provided
        if (typeof photo === 'string' && photo.startsWith('data:image/')) {
            const uploadDir = path.join(__dirname, '../public/uploads/profiles');
            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }

            let ext = 'jpg';
            if (photo.startsWith('data:image/png')) ext = 'png';
            else if (photo.startsWith('data:image/webp')) ext = 'webp';
            else if (photo.startsWith('data:image/jpeg') || photo.startsWith('data:image/jpg')) ext = 'jpg';

            const base64Data = photo.replace(/^data:image\/\w+;base64,/, '');
            const buffer = Buffer.from(base64Data, 'base64');

            const fileName = `profile-${user._id}-${Date.now()}.${ext}`;
            const targetFilePath = path.join(uploadDir, fileName);

            // Clean up old uploaded image file safely without path traversal
            if (user.photo && typeof user.photo === 'string' && user.photo.startsWith('/uploads/profiles/')) {
                const safeDir = path.resolve(__dirname, '../public/uploads/profiles');
                const oldFilePath = path.resolve(__dirname, '../public', '.' + user.photo);
                if (oldFilePath.startsWith(safeDir) && fs.existsSync(oldFilePath)) {
                    try { fs.unlinkSync(oldFilePath); } catch (e) { /* ignore */ }
                }
            }

            await fs.promises.writeFile(targetFilePath, buffer);
            savedPath = `/uploads/profiles/${fileName}`;
        }

        // Store relative path in MongoDB
        user.photo = savedPath;
        await user.save();

        // If user is linked to registration/participant, sync photo in Registration collection as well
        if (!isAdmin && user.registrationId && user.participantId && user.participantType) {
            try {
                const Registration = require('../models/Registration');
                const reg = await Registration.findById(user.registrationId);
                if (reg) {
                    const list = user.participantType === 'player' ? reg.players : reg.coaches;
                    const participant = list.id(user.participantId);
                    if (participant) {
                        participant.photo = savedPath;
                        await reg.save();
                    }
                }
            } catch (regErr) {
                console.error('Error syncing photo to registration participant:', regErr);
            }
        }

        const fullPhotoUrl = formatPhotoUrl(req, savedPath);

        res.status(200).json({
            message: 'Profile photo updated successfully',
            photo: fullPhotoUrl,
            photoPath: savedPath
        });
    } catch (error) {
        console.error('Update profile photo error:', error);
        res.status(500).json({ message: 'Failed to update photo' });
    }
};

// Authenticated password change endpoint
exports.changePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ message: 'Current password and new password are required' });
        }
        if (typeof newPassword !== 'string' || newPassword.length < 8) {
            return res.status(400).json({ message: 'New password must be at least 8 characters long' });
        }

        let account = await Admin.findById(req.user.id);
        if (!account) {
            account = await User.findById(req.user.id);
        }

        if (!account) {
            return res.status(404).json({ message: 'Account not found' });
        }

        const isMatch = await account.comparePassword(currentPassword);
        if (!isMatch) {
            return res.status(401).json({ message: 'Current password is incorrect' });
        }

        account.password = newPassword; // Auto-hashed by pre-save hook
        await account.save();

        res.status(200).json({ message: 'Password changed successfully' });
    } catch (error) {
        console.error('Change password error:', error);
        res.status(500).json({ message: 'Failed to change password' });
    }
};

// Secure initial administrator provisioning from environment configuration
exports.seedAdmin = async () => {
    try {
        const initialUser = process.env.INITIAL_ADMIN_USERNAME || 'superadmin';
        const initialPass = process.env.INITIAL_ADMIN_PASSWORD || 'Pngs@3003';

        if (initialUser && initialPass) {
            const existingAdmin = await Admin.findOne({ username: initialUser });
            if (!existingAdmin) {
                await Admin.create({
                    username: initialUser,
                    password: initialPass,
                    role: 'superadmin'
                });
                console.log(`✅ Initial administrator account created for '${initialUser}'`);
            } else {
                // Check if password or role needs syncing with environment settings
                const isMatch = await existingAdmin.comparePassword(initialPass);
                if (!isMatch || existingAdmin.role !== 'superadmin') {
                    existingAdmin.password = initialPass; // Automatically hashed by pre('save') hook
                    existingAdmin.role = 'superadmin';
                    await existingAdmin.save();
                    console.log(`✅ Administrator credentials updated from .env for '${initialUser}'`);
                }
            }
        }
    } catch (error) {
        console.error('Admin provisioning note:', error.message);
    }
};
