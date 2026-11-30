const HostelBlock = require('../models/HostelBlock');
const RoomAllotmentPlan = require('../models/RoomAllotmentPlan');
const Registration = require('../models/Registration');
const University = require('../models/University');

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
 * Automatically assigns eligible unallotted players of a Registration document
 * into any saved RoomAllotmentPlan entries for that university.
 */
const autoAllotPlayersFromPlans = async (regDoc, isPlayerEligibleFn) => {
    if (!regDoc || !regDoc.universityName || !Array.isArray(regDoc.players) || regDoc.players.length === 0) {
        return 0;
    }

    const normUni = normalizeUniLoose(regDoc.universityName);
    const compactUni = normalizeUniCompact(regDoc.universityName);
    if (!normUni) return 0;

    const plans = await RoomAllotmentPlan.find({
        $or: [
            { normalizedUniversityName: normUni },
            { registrationId: regDoc._id }
        ]
    }).sort({ createdAt: 1, roomNumber: 1 }).lean();

    // Fallback check using compact name if no exact loose match
    let matchedPlans = plans;
    if (matchedPlans.length === 0 && compactUni) {
        const allPlans = await RoomAllotmentPlan.find({}).sort({ createdAt: 1, roomNumber: 1 }).lean();
        matchedPlans = allPlans.filter(p => normalizeUniCompact(p.universityName) === compactUni);
    }

    if (matchedPlans.length === 0) return 0;

    const candidates = regDoc.players.filter(p =>
        !p.roomAllocation?.roomNumber &&
        p.accommodation === 'Yes' &&
        (typeof isPlayerEligibleFn === 'function' ? isPlayerEligibleFn(p) : Boolean(p.mobileNo))
    );
    if (candidates.length === 0) return 0;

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

    for (const player of candidates) {
        for (const plan of matchedPlans) {
            if (!isGenderCompatibleWithCategory(player.gender, plan.category)) continue;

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

            player.roomAllocation = {
                building: plan.blockName,
                floor: plan.floor,
                roomNumber: plan.roomNumber,
                allocatedAt: now
            };
            occ.total += 1;
            occ.byUni.set(uniKey, uniUsed + 1);
            allottedCount += 1;
            break;
        }
    }

    if (allottedCount > 0) {
        regDoc.markModified('players');
        await regDoc.save();
    }

    return allottedCount;
};

module.exports = {
    cleanCellText,
    normalizeUniLoose,
    normalizeUniCompact,
    getEffectiveRoomCapacity,
    isGenderCompatibleWithCategory,
    makeRoomKey,
    autoAllotPlayersFromPlans
};
