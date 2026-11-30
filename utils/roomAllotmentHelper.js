const mongoose = require('mongoose');
const HostelBlock = require('../models/HostelBlock');
const RoomAllotmentPlan = require('../models/RoomAllotmentPlan');
const Registration = require('../models/Registration');
const University = require('../models/University');
const PlayerMapping = require('../models/PlayerMapping');

const cleanCellText = (val) => {
    if (val === undefined || val === null) return '';
    return String(val)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
};

const normalizeUniLoose = (name) => University.normalize(cleanCellText(name));
const normalizeUniCompact = (name) => normalizeUniLoose(name).replace(/\s+/g, '');

const getEffectiveRoomCapacity = (blockObj, roomNumber) => {
    if (!blockObj) return 4;
    const roomKey = String(roomNumber || '').trim();
    if (roomKey && blockObj.roomCapacities) {
        if (typeof blockObj.roomCapacities.get === 'function') {
            const cap = Number(blockObj.roomCapacities.get(roomKey));
            if (Number.isFinite(cap) && cap > 0) return cap;
        } else if (typeof blockObj.roomCapacities === 'object') {
            const cap = Number(blockObj.roomCapacities[roomKey]);
            if (Number.isFinite(cap) && cap > 0) return cap;
        }
    }
    const fallback = Number(blockObj.capacityPerRoom);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 4;
};

const isGenderCompatibleWithCategory = (gender, category) => {
    const cat = String(category || '').toLowerCase();
    const g = String(gender || '').toLowerCase().trim();
    if (!g) return true;
    const isBoysCat = (cat.includes('boy') || /\bmen\b/.test(cat)) && !cat.includes('girl') && !cat.includes('women');
    const isGirlsCat = cat.includes('girl') || cat.includes('women');
    if (isBoysCat && g === 'female') return false;
    if (isGirlsCat && g === 'male') return false;
    return true;
};

const makeRoomKey = (building, floor, roomNumber) =>
    `${cleanCellText(building).toLowerCase()}::${cleanCellText(floor).toLowerCase()}::${cleanCellText(roomNumber).toLowerCase()}`;

/**
 * Automatically assigns eligible unallotted players and coaches of a Registration document
 * into any saved RoomAllotmentPlan entries for that university.
 */
const autoAllotPlayersFromPlans = async (regDoc, isPlayerEligibleFn, options = {}) => {
    if (!regDoc || !regDoc.universityName) {
        return 0;
    }

    const normUni = normalizeUniLoose(regDoc.universityName);
    const compactUni = normalizeUniCompact(regDoc.universityName);
    if (!normUni) return 0;

    // Collect all candidate normalized names / IDs for robust RoomAllotmentPlan matching
    const candidateNormNames = new Set([normUni]);
    const candidateCompactNames = new Set(compactUni ? [compactUni] : []);
    const candidateUniIds = new Set();
    if (options.masterUniversityId) {
        candidateUniIds.add(String(options.masterUniversityId));
    }

    try {
        const [masterUnis, linkedMappings] = await Promise.all([
            University.find({
                $or: [
                    ...(options.masterUniversityId ? [{ _id: options.masterUniversityId }] : []),
                    { normalizedName: normUni }
                ]
            }).lean(),
            PlayerMapping.find({ registrationId: regDoc._id }).select('universityId normalizedUniversityName universityName').lean()
        ]);

        for (const u of (masterUnis || [])) {
            if (u._id) candidateUniIds.add(String(u._id));
            if (u.normalizedName) candidateNormNames.add(u.normalizedName);
            if (u.name) {
                candidateNormNames.add(normalizeUniLoose(u.name));
                candidateCompactNames.add(normalizeUniCompact(u.name));
            }
            if (Array.isArray(u.normalizedAliases)) {
                u.normalizedAliases.forEach(a => {
                    if (a) {
                        candidateNormNames.add(a);
                        candidateCompactNames.add(a.replace(/\s+/g, ''));
                    }
                });
            }
            if (Array.isArray(u.aliases)) {
                u.aliases.forEach(a => {
                    if (a) {
                        candidateNormNames.add(normalizeUniLoose(a));
                        candidateCompactNames.add(normalizeUniCompact(a));
                    }
                });
            }
        }

        for (const m of (linkedMappings || [])) {
            if (m.universityId) candidateUniIds.add(String(m.universityId));
            if (m.normalizedUniversityName) {
                candidateNormNames.add(m.normalizedUniversityName);
                candidateCompactNames.add(m.normalizedUniversityName.replace(/\s+/g, ''));
            }
            if (m.universityName) {
                candidateNormNames.add(normalizeUniLoose(m.universityName));
                candidateCompactNames.add(normalizeUniCompact(m.universityName));
            }
        }
    } catch (_) {
        // Optional lookup fallback when mocks omit University/PlayerMapping
    }

    const orFilters = [
        { normalizedUniversityName: { $in: Array.from(candidateNormNames) } },
        { registrationId: regDoc._id }
    ];
    if (candidateUniIds.size > 0) {
        orFilters.push({ universityId: { $in: Array.from(candidateUniIds) } });
    }

    const plans = await RoomAllotmentPlan.find({ $or: orFilters }).sort({ createdAt: 1, roomNumber: 1 }).lean();

    // Fallback check using compact name if no exact loose/ID match
    let matchedPlans = plans;
    if (matchedPlans.length === 0 && candidateCompactNames.size > 0) {
        const allPlans = await RoomAllotmentPlan.find({}).sort({ createdAt: 1, roomNumber: 1 }).lean();
        matchedPlans = allPlans.filter(p =>
            candidateCompactNames.has(normalizeUniCompact(p.universityName)) ||
            candidateCompactNames.has(String(p.normalizedUniversityName || '').replace(/\s+/g, ''))
        );
    }

    if (matchedPlans.length === 0) return 0;

    // Keep RoomAllotmentPlan linked to registrationId for future reference
    const unlinkedPlanIds = matchedPlans
        .filter(p => p._id && (!p.registrationId || String(p.registrationId) !== String(regDoc._id)))
        .map(p => p._id);
    if (unlinkedPlanIds.length > 0 && typeof RoomAllotmentPlan.updateMany === 'function') {
        try {
            await RoomAllotmentPlan.updateMany(
                { _id: { $in: unlinkedPlanIds } },
                { $set: { registrationId: regDoc._id } }
            );
        } catch (_) {}
    }

    // Split plans strictly by personType
    const playerPlans = matchedPlans.filter(p => !p.personType || p.personType === 'Player');
    const coachPlans = matchedPlans.filter(p => p.personType === 'Coach');

    // Identify eligible unallotted players
    const candidatePlayers = playerPlans.length > 0
        ? (regDoc.players || []).filter(p => {
            const plain = p && typeof p.toObject === 'function' ? p.toObject() : p;
            return (
                plain &&
                !plain.roomAllocation?.roomNumber &&
                plain.accommodation === 'Yes' &&
                (typeof isPlayerEligibleFn === 'function' ? isPlayerEligibleFn(plain) : true)
            );
        })
        : [];

    // Identify eligible unallotted coaches / managers (only if coach plans exist)
    const candidateCoaches = coachPlans.length > 0
        ? (regDoc.coaches || []).filter(c => {
            const plain = c && typeof c.toObject === 'function' ? c.toObject() : c;
            return (
                plain &&
                !plain.roomAllocation?.roomNumber &&
                plain.accommodation === 'Yes'
            );
        })
        : [];

    if (candidatePlayers.length === 0 && candidateCoaches.length === 0) return 0;

    // Build current live occupancy across all registrations
    const allRegs = await Registration.find({}, {
        universityName: 1,
        'players.roomAllocation': 1,
        'coaches.roomAllocation': 1
    }).lean();

    const blocks = await HostelBlock.find({}).lean();
    const blockByName = new Map(blocks.map(b => [cleanCellText(b.name).toLowerCase(), b]));

    const roomOccupancy = new Map();
    const bumpOcc = (alloc, uniName) => {
        if (!alloc || !alloc.roomNumber || !alloc.building) return;
        const rk = makeRoomKey(alloc.building, alloc.floor, alloc.roomNumber);
        if (!roomOccupancy.has(rk)) {
            roomOccupancy.set(rk, { total: 0, byUni: new Map() });
        }
        const entry = roomOccupancy.get(rk);
        entry.total += 1;
        const uKey = normalizeUniCompact(uniName);
        entry.byUni.set(uKey, (entry.byUni.get(uKey) || 0) + 1);
    };

    for (const r of allRegs) {
        for (const p of (r.players || [])) bumpOcc(p.roomAllocation, r.universityName);
        for (const c of (r.coaches || [])) bumpOcc(c.roomAllocation, r.universityName);
    }

    let allottedCount = 0;
    const now = new Date();
    const pendingPlayerUpdates = [];
    const pendingCoachUpdates = [];

    const tryAllotMember = (member, plansList, pendingArr, idField) => {
        for (const plan of plansList) {
            if (!isGenderCompatibleWithCategory(member.gender, plan.category)) continue;

            const rk = makeRoomKey(plan.blockName, plan.floor, plan.roomNumber);
            if (!roomOccupancy.has(rk)) {
                roomOccupancy.set(rk, { total: 0, byUni: new Map() });
            }
            const occ = roomOccupancy.get(rk);
            const blockObj = blockByName.get(cleanCellText(plan.blockName).toLowerCase());
            const cap = Number(plan.roomCapacity) > 0
                ? Number(plan.roomCapacity)
                : getEffectiveRoomCapacity(blockObj, plan.roomNumber);

            if (occ.total >= cap) continue;

            const uniKey = normalizeUniCompact(regDoc.universityName);
            const uniUsed = occ.byUni.get(uniKey) || 0;
            if (Number(plan.allotCount) > 0 && uniUsed >= Number(plan.allotCount)) continue;

            const allocationData = {
                building: plan.blockName,
                floor: plan.floor,
                roomNumber: plan.roomNumber,
                allocatedAt: now
            };
            member.roomAllocation = allocationData;
            pendingArr.push({ [idField]: member._id, allocationData });
            occ.total += 1;
            occ.byUni.set(uniKey, uniUsed + 1);
            allottedCount += 1;
            return true;
        }
        return false;
    };

    // 1. Allot unallotted players into Player plans
    for (const player of candidatePlayers) {
        tryAllotMember(player, playerPlans, pendingPlayerUpdates, 'playerId');
    }

    // 2. Allot unallotted coaches into Coach plans
    for (const coach of candidateCoaches) {
        tryAllotMember(coach, coachPlans, pendingCoachUpdates, 'coachId');
    }

    if (allottedCount > 0) {
        if (mongoose.connection.readyState === 1 && typeof Registration.updateOne === 'function') {
            for (const item of pendingPlayerUpdates) {
                await Registration.updateOne(
                    { _id: regDoc._id, 'players._id': item.playerId },
                    { $set: { 'players.$.roomAllocation': item.allocationData } }
                );
            }
            for (const item of pendingCoachUpdates) {
                await Registration.updateOne(
                    { _id: regDoc._id, 'coaches._id': item.coachId },
                    { $set: { 'coaches.$.roomAllocation': item.allocationData } }
                );
            }
        } else if (typeof regDoc.save === 'function') {
            regDoc.markModified('players');
            regDoc.markModified('coaches');
            await regDoc.save();
        }
    }

    return allottedCount;
};

/**
 * Iterates through all registrations and auto-allots any players or coaches
 * who have accommodation requested but no room allocated yet, matching their respective plans.
 */
const autoAllotAllUnallottedMembers = async () => {
    const regs = await Registration.find({});
    let totalAllotted = 0;
    let playersAllotted = 0;
    let coachesAllotted = 0;

    for (const reg of regs) {
        const prevP = (reg.players || []).filter(p => p.accommodation === 'Yes' && p.roomAllocation?.roomNumber).length;
        const prevC = (reg.coaches || []).filter(c => c.accommodation === 'Yes' && c.roomAllocation?.roomNumber).length;

        const unallottedPCount = (reg.players || []).filter(p => p.accommodation === 'Yes' && (!p.roomAllocation || !p.roomAllocation.roomNumber)).length;
        const unallottedCCount = (reg.coaches || []).filter(c => c.accommodation === 'Yes' && (!c.roomAllocation || !c.roomAllocation.roomNumber)).length;

        if (unallottedPCount === 0 && unallottedCCount === 0) continue;

        const allotted = await autoAllotPlayersFromPlans(reg);
        if (allotted > 0) {
            totalAllotted += allotted;
            const updated = await Registration.findById(reg._id).lean();
            if (updated) {
                const nowP = (updated.players || []).filter(p => p.accommodation === 'Yes' && p.roomAllocation?.roomNumber).length;
                const nowC = (updated.coaches || []).filter(c => c.accommodation === 'Yes' && c.roomAllocation?.roomNumber).length;
                playersAllotted += Math.max(0, nowP - prevP);
                coachesAllotted += Math.max(0, nowC - prevC);
            }
        }
    }

    return { totalAllotted, playersAllotted, coachesAllotted };
};

module.exports = {
    cleanCellText,
    normalizeUniLoose,
    normalizeUniCompact,
    getEffectiveRoomCapacity,
    isGenderCompatibleWithCategory,
    makeRoomKey,
    autoAllotPlayersFromPlans,
    autoAllotAllUnallottedMembers
};
