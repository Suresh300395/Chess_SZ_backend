const mongoose = require('mongoose');
const xlsx = require('xlsx');
const HostelBlock = require('../models/HostelBlock');
const PlayerMapping = require('../models/PlayerMapping');
const University = require('../models/University');
const Registration = require('../models/Registration');
const User = require('../models/User');
const RoomAllotmentPlan = require('../models/RoomAllotmentPlan');
const {
    cleanCellText,
    normalizeUniLoose,
    normalizeUniCompact,
    getEffectiveRoomCapacity,
    isGenderCompatibleWithCategory,
    makeRoomKey,
    autoAllotAllUnallottedMembers
} = require('../utils/roomAllotmentHelper');

const emitBlockUpdate = () => {
    try {
        const socket = require('../socket');
        const io = socket.getIO();
        if (io) {
            io.emit('blocks_updated');
            io.emit('dataUpdated');
        }
    } catch (e) {
        // Socket optional
    }
};

exports.addBlock = async (req, res) => {
    try {
        const { name, block, warden, wardenContact, incharge, inchargeContact, officeHours, address, capacityPerRoom, floors } = req.body;
        
        // Validation
        if (!name || !block) {
            return res.status(400).json({ message: 'Name and Block fields are required' });
        }

        const existingBlock = await HostelBlock.findOne({ name });
        if (existingBlock) {
            return res.status(400).json({ message: 'A block with this name already exists' });
        }

        const inchargeName = incharge || warden || '';
        const inchargePhone = inchargeContact || wardenContact || '';

        const newBlock = new HostelBlock({
            name,
            block,
            warden: inchargeName,
            wardenContact: inchargePhone,
            incharge: inchargeName,
            inchargeContact: inchargePhone,
            officeHours: officeHours || '',
            address: address || '',
            capacityPerRoom,
            floors
        });

        await newBlock.save();
        emitBlockUpdate();
        res.status(201).json({ message: 'Block added successfully', block: newBlock });
    } catch (error) {
        console.error('Error adding block:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

exports.getBlocks = async (req, res) => {
    try {
        const blocks = await HostelBlock.find().sort({ name: 1 });
        res.status(200).json(blocks);
    } catch (error) {
        console.error('Error fetching blocks:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

exports.deleteBlock = async (req, res) => {
    try {
        const { id } = req.params;
        const deletedBlock = await HostelBlock.findByIdAndDelete(id);
        
        if (!deletedBlock) {
            return res.status(404).json({ message: 'Block not found' });
        }

        emitBlockUpdate();
        res.status(200).json({ message: 'Block deleted successfully' });
    } catch (error) {
        console.error('Error deleting block:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

exports.updateBlock = async (req, res) => {
    try {
        const { id } = req.params;
        const allowedFields = ['name', 'block', 'warden', 'wardenContact', 'incharge', 'inchargeContact', 'officeHours', 'address', 'capacityPerRoom', 'floors'];
        const updateData = {};
        for (const field of allowedFields) {
            if (req.body[field] !== undefined) {
                updateData[field] = req.body[field];
            }
        }
        if (updateData.warden !== undefined && updateData.incharge === undefined) {
            updateData.incharge = updateData.warden;
        } else if (updateData.incharge !== undefined && updateData.warden === undefined) {
            updateData.warden = updateData.incharge;
        }
        if (updateData.wardenContact !== undefined && updateData.inchargeContact === undefined) {
            updateData.inchargeContact = updateData.wardenContact;
        } else if (updateData.inchargeContact !== undefined && updateData.wardenContact === undefined) {
            updateData.wardenContact = updateData.inchargeContact;
        }
        
        if (updateData.name) {
            const existing = await HostelBlock.findOne({ name: updateData.name, _id: { $ne: id } });
            if (existing) {
                return res.status(400).json({ message: 'A block with this name already exists' });
            }
        }
        
        const updatedBlock = await HostelBlock.findByIdAndUpdate(id, { $set: updateData }, { returnDocument: 'after', runValidators: true });
        if (!updatedBlock) {
             return res.status(404).json({ message: 'Block not found' });
        }
        emitBlockUpdate();
        res.json({ message: 'Block updated successfully', block: updatedBlock });
    } catch (error) {
        console.error('Error updating block:', error);
        res.status(500).json({ message: 'Server Error' });
    }
};

const HostelGuideline = require('../models/HostelGuideline');

const DEFAULT_GUIDELINES = [
    'Keep the room clean and maintain discipline.',
    'Any damage to property will be charged.',
    'Visitors are not allowed inside the hostel rooms.',
    'Follow hostel timings strictly.',
    'Report maintenance issues to the warden office.',
    'Ragging is strictly prohibited.'
];

exports.getGuidelines = async (req, res) => {
    try {
        let doc = await HostelGuideline.findOne().sort({ updatedAt: -1 });
        if (!doc) {
            doc = await HostelGuideline.create({ points: DEFAULT_GUIDELINES });
        }
        res.status(200).json({ points: doc.points || DEFAULT_GUIDELINES });
    } catch (error) {
        console.error('Error fetching guidelines:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

exports.updateGuidelines = async (req, res) => {
    try {
        const { points } = req.body;
        if (!Array.isArray(points)) {
            return res.status(400).json({ message: 'Points must be an array of strings' });
        }

        const cleanPoints = points.map(p => String(p).trim()).filter(Boolean);
        let doc = await HostelGuideline.findOne().sort({ updatedAt: -1 });
        if (doc) {
            doc.points = cleanPoints;
            await doc.save();
        } else {
            doc = await HostelGuideline.create({ points: cleanPoints });
        }

        try {
            const socket = require('../socket');
            socket.getIO().emit('accommodation_guidelines_updated', { points: doc.points });
        } catch (e) {
            // socket optional
        }

        res.status(200).json({ message: 'Guidelines updated successfully', points: doc.points });
    } catch (error) {
        console.error('Error updating guidelines:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const HostelCategory = require('../models/HostelCategory');

const DEFAULT_CATEGORIES = ['Boys Hostel', 'Girls Hostel', 'Staff Hostel', 'Guest House'];

// Metadata model to track one-time initial seed
const hostelCategoryMetaSchema = new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed
}, { collection: 'hostel_category_meta' });

const HostelCategoryMeta = mongoose.models.HostelCategoryMeta || mongoose.model('HostelCategoryMeta', hostelCategoryMetaSchema);

exports.initCategories = async () => {
    try {
        const meta = await HostelCategoryMeta.findOne({ key: 'categories_seeded' });
        if (!meta) {
            const count = await HostelCategory.countDocuments();
            if (count === 0) {
                const existingBlockCategories = await HostelBlock.distinct('block');
                const allDefaults = Array.from(new Set([...DEFAULT_CATEGORIES, ...existingBlockCategories.filter(Boolean)]));
                if (allDefaults.length > 0) {
                    const docs = allDefaults.map(name => ({ name }));
                    await HostelCategory.insertMany(docs, { ordered: false });
                }
            }
            await HostelCategoryMeta.create({ key: 'categories_seeded', value: true });
        }
    } catch (err) {
        console.error('Error initializing categories:', err.message);
    }
};

exports.getCategories = async (req, res) => {
    try {
        const categories = await HostelCategory.find().sort({ createdAt: 1 });
        res.status(200).json(categories);
    } catch (error) {
        console.error('Error fetching block categories:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

exports.addCategory = async (req, res) => {
    try {
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ message: 'Category name is required' });
        }
        const trimmedName = name.trim();

        const escaped = trimmedName.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
        const existing = await HostelCategory.findOne({
            name: { $regex: new RegExp(`^${escaped}$`, 'i') }
        });

        if (existing) {
            return res.status(400).json({ message: 'A category with this name already exists' });
        }

        const newCat = new HostelCategory({ name: trimmedName });
        await newCat.save();
        emitBlockUpdate();

        res.status(201).json({ message: 'Category added successfully', category: newCat });
    } catch (error) {
        console.error('Error adding category:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

exports.deleteCategory = async (req, res) => {
    try {
        const { id } = req.params;
        const category = await HostelCategory.findById(id);
        if (!category) {
            return res.status(404).json({ message: 'Category not found' });
        }

        await HostelCategory.findByIdAndDelete(id);
        emitBlockUpdate();
        res.status(200).json({ message: 'Category deleted successfully' });
    } catch (error) {
        console.error('Error deleting category:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

const normalizeHeaderKey = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const parseAllotmentRowsFromBuffer = (buffer) => {
    const workbook = xlsx.read(buffer, { type: 'buffer', cellDates: false });
    const sheetName = workbook.SheetNames[0];
    const matrix = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '', raw: true });
    if (!Array.isArray(matrix) || matrix.length < 2) return [];

    const headers = matrix[0].map(cleanCellText);
    const normHeaders = headers.map(normalizeHeaderKey);

    const findCol = (candidates) => normHeaders.findIndex(h => candidates.includes(h));
    const categoryIdx = findCol(['category', 'hostelcategory', 'hostel']);
    const blockIdx = findCol(['blockname', 'block', 'building', 'buildingname']);
    const floorIdx = findCol(['floor', 'floorname']);
    const roomIdx = findCol(['roomno', 'roomnumber', 'room']);
    const uniIdx = findCol(['university', 'universityname']);
    const capIdx = findCol(['individulroomcount', 'individualroomcount', 'roomcount', 'capacity', 'capacityperroom', 'roomcapacity']);
    let countIdx = findCol(['count', 'allotcount', 'allottedcount', 'playerscount', 'playercount', 'slots', 'beds', 'requiredcount']);

    // Support Excel sheets where column 5 (right after Room No and before University) has a blank header
    if (countIdx === -1 && roomIdx !== -1 && uniIdx === roomIdx + 2 && !normHeaders[roomIdx + 1]) {
        countIdx = roomIdx + 1;
    }

    const parsed = [];
    for (let i = 1; i < matrix.length; i++) {
        const arr = matrix[i];
        if (!Array.isArray(arr) || !arr.some(c => cleanCellText(c) !== '')) continue;
        parsed.push({
            row: i + 1,
            category: categoryIdx !== -1 ? cleanCellText(arr[categoryIdx]) : '',
            blockName: blockIdx !== -1 ? cleanCellText(arr[blockIdx]) : '',
            floor: floorIdx !== -1 ? cleanCellText(arr[floorIdx]) : '',
            roomNo: roomIdx !== -1 ? cleanCellText(arr[roomIdx]) : '',
            allotCount: countIdx !== -1 ? cleanCellText(arr[countIdx]) : '',
            university: uniIdx !== -1 ? cleanCellText(arr[uniIdx]) : '',
            individualRoomCount: capIdx !== -1 ? cleanCellText(arr[capIdx]) : ''
        });
    }
    return parsed;
};

exports.parseAllotmentRowsFromBuffer = parseAllotmentRowsFromBuffer;

/**
 * POST /api/blocks/import-allotments
 * Imports Excel block/floor/room rows, creates/updates HostelCategories & HostelBlocks,
 * matches University against PlayerMapping, saves RoomAllotmentPlan, and fills
 * roomAllocation for eligible registered players in Registration.
 */
exports.importBlockAllotments = async (req, res) => {
    try {
        let rows = [];
        if (req.body && Array.isArray(req.body.rows)) {
            rows = req.body.rows;
        } else if (req.body && req.body.fileData) {
            const buffer = Buffer.from(req.body.fileData, 'base64');
            rows = parseAllotmentRowsFromBuffer(buffer);
        } else {
            return res.status(400).json({ success: false, message: 'No rows or Excel file data provided.' });
        }

        if (!rows || rows.length === 0) {
            return res.status(400).json({ success: false, message: 'The uploaded file has no data rows.' });
        }

        const [mappings, masterUnis, regDocs, participantUsers, existingBlocks, existingCategories] = await Promise.all([
            PlayerMapping.find({}).lean(),
            University.find({}).lean(),
            Registration.find({}),
            User.find({ role: { $in: ['player', 'coach'] } }).select('participantId username mobile').lean(),
            HostelBlock.find({}),
            HostelCategory.find({})
        ]);

        // 1. Build PlayerMapping university lookup (loose & compact) + University Master alias fallback
        const mappingByLoose = new Map();
        const mappingByCompact = new Map();
        for (const m of mappings) {
            const loose = m.normalizedUniversityName || normalizeUniLoose(m.universityName);
            const compact = normalizeUniCompact(m.universityName);
            if (loose && !mappingByLoose.has(loose)) {
                mappingByLoose.set(loose, {
                    universityId: m.universityId || null,
                    registrationId: m.registrationId || null,
                    universityName: m.universityName,
                    normalizedUniversityName: loose
                });
            }
            if (compact && !mappingByCompact.has(compact)) {
                mappingByCompact.set(compact, {
                    universityId: m.universityId || null,
                    registrationId: m.registrationId || null,
                    universityName: m.universityName,
                    normalizedUniversityName: loose
                });
            }
        }

        const masterByAnyKey = new Map();
        for (const u of masterUnis) {
            const keys = [
                u.normalizedName,
                normalizeUniLoose(u.name),
                normalizeUniCompact(u.name),
                ...(Array.isArray(u.normalizedAliases) ? u.normalizedAliases : []),
                ...(Array.isArray(u.aliases) ? u.aliases.map(normalizeUniLoose) : []),
                ...(u.shortCode ? [normalizeUniLoose(u.shortCode)] : [])
            ].filter(Boolean);
            for (const k of keys) {
                if (!masterByAnyKey.has(k)) masterByAnyKey.set(k, u);
            }
        }

        const resolveInPlayerMapping = (rawUni) => {
            const loose = normalizeUniLoose(rawUni);
            const compact = normalizeUniCompact(rawUni);
            if (!loose) return null;

            const direct = mappingByLoose.get(loose) || mappingByCompact.get(compact);
            if (direct) return direct;

            const master = masterByAnyKey.get(loose) || masterByAnyKey.get(compact);
            if (master) {
                const mLoose = master.normalizedName || normalizeUniLoose(master.name);
                const mCompact = mLoose.replace(/\s+/g, '');
                const viaMaster = mappingByLoose.get(mLoose) || mappingByCompact.get(mCompact);
                if (viaMaster) {
                    return {
                        ...viaMaster,
                        universityId: viaMaster.universityId || master._id
                    };
                }
            }
            return null;
        };

        // 2. Build Registration & Credential lookup + Live room occupancy map
        const participantIdsWithCreds = new Set();
        const mobilesWithCreds = new Set();
        for (const u of participantUsers) {
            if (u.participantId) participantIdsWithCreds.add(String(u.participantId));
            if (u.username) mobilesWithCreds.add(String(u.username).trim());
            if (u.mobile) mobilesWithCreds.add(String(u.mobile).trim());
        }

        const isEligiblePlayerForRoom = (p) => {
            if (!p) return false;
            const mob = String(p.mobileNo || '').trim();
            if (!mob) return false;
            const hasFood = p.foodWilling === 'Yes' || p.foodWilling === 'No';
            if (!hasFood) return false;
            const hasCreds = participantIdsWithCreds.has(String(p._id)) || mobilesWithCreds.has(mob);
            return Boolean(hasCreds);
        };

        const regById = new Map();
        const regByLoose = new Map();
        const regByCompact = new Map();
        const roomOccupancy = new Map();

        const trackRoomOcc = (alloc, uniName) => {
            if (!alloc || !alloc.roomNumber || !alloc.building) return;
            const rk = makeRoomKey(alloc.building, alloc.floor, alloc.roomNumber);
            if (!roomOccupancy.has(rk)) {
                roomOccupancy.set(rk, { total: 0, byUni: new Map() });
            }
            const entry = roomOccupancy.get(rk);
            entry.total += 1;
            const uk = normalizeUniCompact(uniName);
            entry.byUni.set(uk, (entry.byUni.get(uk) || 0) + 1);
        };

        for (const reg of regDocs) {
            regById.set(String(reg._id), reg);
            const loose = normalizeUniLoose(reg.universityName);
            const compact = normalizeUniCompact(reg.universityName);
            if (loose && !regByLoose.has(loose)) regByLoose.set(loose, reg);
            if (compact && !regByCompact.has(compact)) regByCompact.set(compact, reg);

            for (const p of (reg.players || [])) trackRoomOcc(p.roomAllocation, reg.universityName);
            for (const c of (reg.coaches || [])) trackRoomOcc(c.roomAllocation, reg.universityName);
        }

        // 3. Block & Category maps
        const categorySet = new Set(existingCategories.map(c => cleanCellText(c.name).toLowerCase()));
        const blockMap = new Map();
        for (const b of existingBlocks) {
            blockMap.set(cleanCellText(b.name).toLowerCase(), b);
        }

        let blocksCreatedCount = 0;
        let blocksUpdatedCount = 0;
        let roomsConfiguredCount = 0;
        let matchedRowsCount = 0;
        let playersAllottedCount = 0;
        let coachesAllottedCount = 0;
        let plansSavedCount = 0;
        const reqPersonTypeRaw = cleanCellText(req.body.personType || 'Player').toLowerCase();
        const defaultPersonType = (reqPersonTypeRaw === 'coach' || reqPersonTypeRaw === 'coaches' || reqPersonTypeRaw === 'manager') ? 'Coach' : 'Player';
        const matchedUniversities = new Set();
        const unmatched = [];
        const errors = [];
        const touchedBlocks = new Map();
        const modifiedRegIds = new Set();
        const uploadedBy = req.user?.name || req.user?.username || 'Admin';
        const now = new Date();

        for (let i = 0; i < rows.length; i++) {
            const raw = rows[i] || {};
            const rowNum = Number(raw.row) || i + 2;
            const rawPersonType = cleanCellText(raw.personType || raw['Person Type'] || raw['Member Type'] || '').toLowerCase();
            const rowPersonType = rawPersonType
                ? ((rawPersonType.includes('coach') || rawPersonType.includes('manager')) ? 'Coach' : 'Player')
                : defaultPersonType;
            const category = cleanCellText(raw.category || raw.Category || 'Boys Hostel') || 'Boys Hostel';
            const blockName = cleanCellText(raw.blockName || raw['Block Name'] || raw.Block);
            const floor = cleanCellText(raw.floor || raw.Floor || raw['Floor Name']);
            const roomNo = cleanCellText(raw.roomNo || raw['Room No'] || raw['Room Number']);
            const rawUniversity = cleanCellText(raw.university || raw.University || raw['University Name']);

            const parsedCap = parseInt(cleanCellText(raw.individualRoomCount ?? raw['Individul room count'] ?? raw['Individual room count'] ?? raw.capacity ?? ''), 10);
            const parsedAllot = parseInt(cleanCellText(raw.allotCount ?? raw.count ?? ''), 10);
            const roomCapacity = Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : (Number.isFinite(parsedAllot) && parsedAllot > 0 ? parsedAllot : 4);
            const allotCount = Number.isFinite(parsedAllot) && parsedAllot > 0 ? parsedAllot : roomCapacity;

            if (!blockName && !floor && !roomNo && !rawUniversity) {
                continue;
            }

            if (!blockName || !floor || !roomNo) {
                errors.push({
                    row: rowNum,
                    category,
                    blockName,
                    floor,
                    roomNo,
                    allotCount: Number.isFinite(parsedAllot) ? parsedAllot : '',
                    university: rawUniversity,
                    individualRoomCount: Number.isFinite(parsedCap) ? parsedCap : '',
                    reason: 'Missing Block Name, Floor, or Room No.'
                });
                continue;
            }

            // Ensure category exists
            const catKey = category.toLowerCase();
            if (!categorySet.has(catKey)) {
                try {
                    await HostelCategory.create({ name: category });
                } catch (_) {
                    // ignore race/duplicate
                }
                categorySet.add(catKey);
            }

            // Ensure HostelBlock, floor, room, and roomCapacities exist
            const bKey = blockName.toLowerCase();
            let blockDoc = blockMap.get(bKey);
            if (!blockDoc) {
                blockDoc = new HostelBlock({
                    name: blockName,
                    block: category,
                    capacityPerRoom: roomCapacity,
                    roomCapacities: new Map([[roomNo, roomCapacity]]),
                    floors: [{
                        floorName: floor,
                        roomCount: 1,
                        rooms: [roomNo]
                    }]
                });
                blockDoc._isNewImport = true;
                blockMap.set(bKey, blockDoc);
                roomsConfiguredCount += 1;
            } else {
                if (!blockDoc.roomCapacities || typeof blockDoc.roomCapacities.set !== 'function') {
                    blockDoc.roomCapacities = new Map(Object.entries(blockDoc.roomCapacities || {}));
                }
                blockDoc.roomCapacities.set(roomNo, roomCapacity);

                let floorObj = (blockDoc.floors || []).find(f => cleanCellText(f.floorName).toLowerCase() === floor.toLowerCase());
                if (!floorObj) {
                    blockDoc.floors.push({
                        floorName: floor,
                        roomCount: 1,
                        rooms: [roomNo]
                    });
                    roomsConfiguredCount += 1;
                } else {
                    const hasRoom = (floorObj.rooms || []).some(r => cleanCellText(r).toLowerCase() === roomNo.toLowerCase());
                    if (!hasRoom) {
                        floorObj.rooms.push(roomNo);
                        floorObj.roomCount = floorObj.rooms.length;
                        roomsConfiguredCount += 1;
                    }
                }
                blockDoc.markModified('floors');
                blockDoc.markModified('roomCapacities');
            }
            touchedBlocks.set(bKey, blockDoc);

            if (!rawUniversity) {
                unmatched.push({
                    row: rowNum,
                    category,
                    blockName,
                    floor,
                    roomNo,
                    allotCount: Number.isFinite(parsedAllot) ? parsedAllot : '',
                    university: '',
                    individualRoomCount: Number.isFinite(parsedCap) ? parsedCap : roomCapacity,
                    reason: 'University name is missing'
                });
                continue;
            }

            const matchedUni = resolveInPlayerMapping(rawUniversity);
            if (!matchedUni) {
                unmatched.push({
                    row: rowNum,
                    category,
                    blockName,
                    floor,
                    roomNo,
                    allotCount: Number.isFinite(parsedAllot) ? parsedAllot : '',
                    university: rawUniversity,
                    individualRoomCount: Number.isFinite(parsedCap) ? parsedCap : roomCapacity,
                    reason: 'University not found in Player Mapping'
                });
                continue;
            }

            matchedRowsCount += 1;
            matchedUniversities.add(matchedUni.universityName);

            const regDoc =
                (matchedUni.registrationId && regById.get(String(matchedUni.registrationId))) ||
                regByLoose.get(matchedUni.normalizedUniversityName) ||
                regByCompact.get(normalizeUniCompact(matchedUni.universityName)) ||
                null;

            // Canonical block & floor casing from saved blockDoc
            const canonicalFloorObj = (blockDoc.floors || []).find(f => cleanCellText(f.floorName).toLowerCase() === floor.toLowerCase());
            const canonicalBlockName = blockDoc.name;
            const canonicalFloorName = canonicalFloorObj ? canonicalFloorObj.floorName : floor;

            await RoomAllotmentPlan.findOneAndUpdate(
                {
                    normalizedUniversityName: matchedUni.normalizedUniversityName,
                    blockName: canonicalBlockName,
                    floor: canonicalFloorName,
                    roomNumber: roomNo
                },
                {
                    $set: {
                        universityId: matchedUni.universityId || null,
                        registrationId: regDoc?._id || matchedUni.registrationId || null,
                        universityName: matchedUni.universityName,
                        normalizedUniversityName: matchedUni.normalizedUniversityName,
                        category,
                        blockName: canonicalBlockName,
                        floor: canonicalFloorName,
                        roomNumber: roomNo,
                        allotCount,
                        roomCapacity,
                        personType: rowPersonType,
                        uploadedBy
                    }
                },
                { upsert: true, returnDocument: 'after' }
            );
            plansSavedCount += 1;

            // Immediately fill roomAllocation for eligible unallotted members matching rowPersonType
            if (regDoc) {
                const rk = makeRoomKey(canonicalBlockName, canonicalFloorName, roomNo);
                if (!roomOccupancy.has(rk)) {
                    roomOccupancy.set(rk, { total: 0, byUni: new Map() });
                }
                const occ = roomOccupancy.get(rk);
                const uniCompactKey = normalizeUniCompact(regDoc.universityName);
                const effectiveCap = Math.max(roomCapacity, getEffectiveRoomCapacity(blockDoc, roomNo));

                if (rowPersonType === 'Player' && Array.isArray(regDoc.players) && regDoc.players.length > 0) {
                    for (const player of regDoc.players) {
                        if (occ.total >= effectiveCap) break;
                        const uniUsed = occ.byUni.get(uniCompactKey) || 0;
                        if (allotCount > 0 && uniUsed >= allotCount) break;

                        if (player.roomAllocation?.roomNumber) continue;
                        if (player.accommodation !== 'Yes') continue;
                        if (!isEligiblePlayerForRoom(player)) continue;
                        if (!isGenderCompatibleWithCategory(player.gender, category)) continue;

                        player.roomAllocation = {
                            building: canonicalBlockName,
                            floor: canonicalFloorName,
                            roomNumber: roomNo,
                            allocatedAt: now
                        };
                        occ.total += 1;
                        occ.byUni.set(uniCompactKey, uniUsed + 1);
                        playersAllottedCount += 1;
                        modifiedRegIds.add(String(regDoc._id));
                    }
                } else if (rowPersonType === 'Coach' && Array.isArray(regDoc.coaches) && regDoc.coaches.length > 0) {
                    for (const coach of regDoc.coaches) {
                        if (occ.total >= effectiveCap) break;
                        const uniUsed = occ.byUni.get(uniCompactKey) || 0;
                        if (allotCount > 0 && uniUsed >= allotCount) break;

                        if (coach.roomAllocation?.roomNumber) continue;
                        if (coach.accommodation !== 'Yes') continue;
                        if (!isGenderCompatibleWithCategory(coach.gender, category)) continue;

                        coach.roomAllocation = {
                            building: canonicalBlockName,
                            floor: canonicalFloorName,
                            roomNumber: roomNo,
                            allocatedAt: now
                        };
                        occ.total += 1;
                        occ.byUni.set(uniCompactKey, uniUsed + 1);
                        coachesAllottedCount += 1;
                        modifiedRegIds.add(String(regDoc._id));
                    }
                }
            }
        }

        // Persist blocks
        for (const blockDoc of touchedBlocks.values()) {
            const isNew = Boolean(blockDoc._isNewImport);
            delete blockDoc._isNewImport;
            await blockDoc.save();
            if (isNew) blocksCreatedCount += 1;
            else blocksUpdatedCount += 1;
        }

        // Persist modified registrations
        for (const regId of modifiedRegIds) {
            const regDoc = regById.get(regId);
            if (regDoc) {
                regDoc.markModified('players');
                regDoc.markModified('coaches');
                await regDoc.save();
            }
        }

        emitBlockUpdate();

        res.status(200).json({
            success: true,
            message: `Processed ${rows.length} row(s): ${matchedUniversities.size} matched university(ies), ${playersAllottedCount} player(s) & ${coachesAllottedCount} coach(es) allotted, ${unmatched.length} unmatched row(s).`,
            summary: {
                blocksCreatedCount,
                blocksUpdatedCount,
                roomsConfiguredCount,
                matchedRowsCount,
                matchedUniversitiesCount: matchedUniversities.size,
                matchedUniversities: Array.from(matchedUniversities),
                playersAllottedCount,
                coachesAllottedCount,
                plansSavedCount,
                unmatchedCount: unmatched.length,
                errorCount: errors.length,
                unmatched,
                errors
            }
        });
    } catch (error) {
        console.error('Error importing block allotments:', error);
        res.status(500).json({ success: false, message: 'Failed to import block allotments', error: error.message });
    }
};

/**
 * GET /api/blocks/room-plans
 * Returns all RoomAllotmentPlan rows enriched with live allotted player count
 */
exports.getRoomAllotmentPlans = async (req, res) => {
    try {
        const [plans, registrations] = await Promise.all([
            RoomAllotmentPlan.find({}).sort({ blockName: 1, floor: 1, roomNumber: 1 }).lean(),
            Registration.find({}, {
                universityName: 1,
                'players._id': 1,
                'players.playerName': 1,
                'players.roomAllocation': 1,
                'coaches._id': 1,
                'coaches.name': 1,
                'coaches.role': 1,
                'coaches.roomAllocation': 1
            }).lean()
        ]);

        const roomUniPlayersMap = new Map();
        for (const reg of registrations) {
            const uniKey = normalizeUniCompact(reg.universityName);
            for (const p of (reg.players || [])) {
                if (!p.roomAllocation?.roomNumber || !p.roomAllocation?.building) continue;
                const rk = `${makeRoomKey(p.roomAllocation.building, p.roomAllocation.floor, p.roomAllocation.roomNumber)}::${uniKey}`;
                if (!roomUniPlayersMap.has(rk)) roomUniPlayersMap.set(rk, []);
                roomUniPlayersMap.get(rk).push(p.playerName || 'Player');
            }
            for (const c of (reg.coaches || [])) {
                if (!c.roomAllocation?.roomNumber || !c.roomAllocation?.building) continue;
                const rk = `${makeRoomKey(c.roomAllocation.building, c.roomAllocation.floor, c.roomAllocation.roomNumber)}::${uniKey}`;
                if (!roomUniPlayersMap.has(rk)) roomUniPlayersMap.set(rk, []);
                roomUniPlayersMap.get(rk).push(`${c.name || 'Coach'} (${c.role || 'Coach'})`);
            }
        }

        const enriched = plans.map(plan => {
            const rk = `${makeRoomKey(plan.blockName, plan.floor, plan.roomNumber)}::${normalizeUniCompact(plan.universityName)}`;
            const allottedNames = roomUniPlayersMap.get(rk) || [];
            return {
                ...plan,
                allottedPlayersCount: allottedNames.length,
                allottedPlayerNames: allottedNames
            };
        });

        res.status(200).json({ success: true, plans: enriched });
    } catch (error) {
        console.error('Error fetching room allotment plans:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch room allotment plans', error: error.message });
    }
};

/**
 * Scans all registrations and auto-allots rooms for unallotted players
 * who requested accommodation, matching them against saved RoomAllotmentPlans.
 */
exports.syncRoomAllotments = async (req, res) => {
    try {
        const result = await autoAllotAllUnallottedMembers();
        emitBlockUpdate();

        return res.status(200).json({
            success: true,
            message: `Room sync complete: ${result.totalAllotted} member(s) allotted (${result.playersAllotted} player(s), ${result.coachesAllotted} coach/manager(s)).`,
            ...result
        });
    } catch (err) {
        console.error('Error during room allotment sync:', err);
        return res.status(500).json({
            success: false,
            message: err.message || 'Failed to sync room allotments'
        });
    }
};


