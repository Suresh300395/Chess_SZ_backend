const University = require('../models/University');
const Registration = require('../models/Registration');
const PlayerMapping = require('../models/PlayerMapping');
const Payment = require('../models/Payment');
const xlsx = require('xlsx');

// Safe Socket emission
const emitUniversityUpdate = (alsoMapping = false) => {
    try {
        const io = require('../socket').getIO();
        io.emit('universityUpdated');
        if (alsoMapping) {
            io.emit('playerMappingUpdated');
        }
    } catch (err) {
        // Socket might not be initialized in test environments
    }
};

// Levenshtein Distance for similarity check
const levenshteinDistance = (a, b) => {
    const matrix = [];
    for (let i = 0; i <= b.length; i++) matrix[i] = [i];
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(
                    matrix[i - 1][j - 1] + 1,
                    matrix[i][j - 1] + 1,
                    matrix[i - 1][j] + 1
                );
            }
        }
    }
    return matrix[b.length][a.length];
};

const getSimilarityScore = (s1, s2) => {
    if (!s1 || !s2) return 0;
    const longer = s1.length > s2.length ? s1 : s2;
    const shorter = s1.length > s2.length ? s2 : s1;
    if (longer.length === 0) return 1.0;
    return (longer.length - levenshteinDistance(longer, shorter)) / parseFloat(longer.length);
};

/**
 * 1. GET /api/universities
 * Paginated list with search, status filter, and registered player/team count sync
 */
exports.getUniversities = async (req, res) => {
    try {
        // Automatically remove empty/deprecated fields from existing database documents
        University.collection.updateMany(
            {
                $or: [
                    { shortCode: { $exists: true } },
                    { aliases: { $exists: true } },
                    { normalizedAliases: { $exists: true } },
                    { state: { $exists: true } },
                    { city: { $exists: true } },
                    { contactPerson: { $exists: true } },
                    { email: { $exists: true } },
                    { notes: { $exists: true } }
                ]
            },
            {
                $unset: {
                    shortCode: 1,
                    aliases: 1,
                    normalizedAliases: 1,
                    state: 1,
                    city: 1,
                    contactPerson: 1,
                    email: 1,
                    notes: 1
                }
            }
        ).catch(() => {});

        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
        const skip = (page - 1) * limit;

        const { q, status, sortBy, sortOrder } = req.query;

        const query = {};

        // Status Filter
        if (status && status !== 'ALL') {
            query.status = status.toUpperCase();
        }

        // Search Filter (name, phone, email, mail)
        if (q && q.trim()) {
            const trimmed = q.trim();
            const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(escaped, 'i');
            query.$or = [
                { name: regex },
                { phone: regex },
                { email: regex },
                { mail: regex }
            ];
        }

        // Sorting
        const sortOptions = {};
        const order = sortOrder === 'asc' ? 1 : -1;
        if (sortBy === 'name') sortOptions.name = order;
        else if (sortBy === 'status') sortOptions.status = order;
        else if (sortBy === 'registeredTeamCount') sortOptions.registeredTeamCount = order;
        else sortOptions.createdAt = -1;

        const [universities, total] = await Promise.all([
            University.find(query).sort(sortOptions).skip(skip).limit(limit).lean(),
            University.countDocuments(query)
        ]);

        // Sync registered team count, registered player count, and mapped player count dynamically
        const [registrationsList, mappedAgg] = await Promise.all([
            Registration.find({}, { universityName: 1, players: 1 }).lean(),
            PlayerMapping.aggregate([
                {
                    $group: {
                        _id: {
                            universityId: '$universityId',
                            normName: '$normalizedUniversityName'
                        },
                        total: { $sum: 1 },
                        unsynced: {
                            $sum: {
                                $cond: [{ $eq: ['$syncedRegistrationPlayerId', null] }, 1, 0]
                            }
                        }
                    }
                }
            ])
        ]);

        const countMap = {};
        const regPlayerMap = {};
        registrationsList.forEach(r => {
            const normKey = University.normalize(r.universityName || '');
            if (normKey) {
                countMap[normKey] = (countMap[normKey] || 0) + 1;
                regPlayerMap[normKey] = (regPlayerMap[normKey] || 0) + (r.players?.length || 0);
            }
        });

        const mappedById = {};
        const mappedByNorm = {};
        mappedAgg.forEach(m => {
            const uid = m._id?.universityId ? String(m._id.universityId) : '';
            const norm = m._id?.normName || '';
            const totalMapped = m.total || 0;
            const unsyncedMapped = m.unsynced || 0;

            if (uid) {
                mappedById[uid] = {
                    total: (mappedById[uid]?.total || 0) + totalMapped,
                    unsynced: (mappedById[uid]?.unsynced || 0) + unsyncedMapped
                };
            }
            if (norm) {
                mappedByNorm[norm] = {
                    total: (mappedByNorm[norm]?.total || 0) + totalMapped,
                    unsynced: (mappedByNorm[norm]?.unsynced || 0) + unsyncedMapped
                };
            }
        });

        const enriched = universities.map(u => {
            const norm = u.normalizedName || University.normalize(u.name || '');
            const actualTeamCount = countMap[norm] || 0;
            const regPlayers = regPlayerMap[norm] || 0;
            const mappedInfo = mappedById[String(u._id)] || mappedByNorm[norm] || { total: 0, unsynced: 0 };
            const totalUniquePlayers = regPlayers + mappedInfo.unsynced;
            const emailVal = u.email || u.mail || (u.address && u.address.includes('@') ? u.address : '') || '';
            return {
                ...u,
                email: emailVal,
                mail: emailVal,
                registeredPlayerCount: totalUniquePlayers,
                mappedPlayerCount: mappedInfo.total,
                actualRegisteredPlayerCount: regPlayers,
                registeredTeamCount: actualTeamCount
            };
        });

        res.status(200).json({
            success: true,
            universities: enriched,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit)
        });
    } catch (error) {
        console.error('Error fetching universities:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch universities', error: error.message });
    }
};

/**
 * 2. GET /api/universities/stats
 * Aggregate metrics
 */
exports.getStats = async (req, res) => {
    try {
        const [total, active, inactive, regUnivs, playersAgg, unsyncedMappedCount] = await Promise.all([
            University.countDocuments(),
            University.countDocuments({ status: 'ACTIVE' }),
            University.countDocuments({ status: 'INACTIVE' }),
            Registration.distinct('universityName'),
            Registration.aggregate([
                { $group: { _id: null, totalPlayers: { $sum: { $size: { $ifNull: ['$players', []] } } } } }
            ]),
            PlayerMapping.countDocuments({ syncedRegistrationPlayerId: null })
        ]);

        const registeredPlayersCount = (playersAgg[0]?.totalPlayers || 0) + (unsyncedMappedCount || 0);

        res.status(200).json({
            success: true,
            stats: {
                total,
                active,
                inactive,
                registeredCount: regUnivs.length,
                registeredPlayersCount
            }
        });
    } catch (error) {
        console.error('Error fetching university stats:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch stats', error: error.message });
    }
};

/**
 * 3. GET /api/universities/search-active
 * Public / fast search for Registration page Autocomplete
 */
exports.searchActiveUniversities = async (req, res) => {
    try {
        const q = (req.query.q || req.query.query || '').trim();
        if (!q || q.length < 2) {
            return res.status(200).json([]);
        }

        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escaped, 'i');
        const normQ = University.normalize(q);

        // Find active universities matching name or normalizedName
        const universities = await University.find({
            status: 'ACTIVE',
            $or: [
                { name: regex },
                { normalizedName: { $regex: normQ, $options: 'i' } }
            ]
        }).limit(20).lean();

        // Also cross-reference with existing Registrations so that existing team data can load
        const registeredTeams = await Registration.find({
            universityName: { $regex: escaped, $options: 'i' }
        }).sort({ createdAt: -1 }).limit(20).lean();

        const registeredMap = new Map();
        registeredTeams.forEach(r => {
            registeredMap.set(University.normalize(r.universityName || ''), r);
        });

        // Preload PlayerMapping rows for any matched Master or Registered universities
        const masterIds = universities.map(u => u._id);
        const allNormNames = Array.from(new Set([
            ...universities.map(u => u.normalizedName || University.normalize(u.name || '')),
            ...registeredTeams.map(r => University.normalize(r.universityName || ''))
        ].filter(Boolean)));

        const mappingDocs = (masterIds.length > 0 || allNormNames.length > 0)
            ? await PlayerMapping.find({
                $or: [
                    ...(masterIds.length > 0 ? [{ universityId: { $in: masterIds } }] : []),
                    ...(allNormNames.length > 0 ? [{ normalizedUniversityName: { $in: allNormNames } }] : [])
                ]
            }).sort({ createdAt: 1 }).lean()
            : [];

        const mappedById = new Map();
        const mappedByNorm = new Map();
        for (const mp of mappingDocs) {
            if (mp.universityId) {
                const uid = String(mp.universityId);
                if (!mappedById.has(uid)) mappedById.set(uid, []);
                mappedById.get(uid).push(mp);
            }
            if (mp.normalizedUniversityName) {
                if (!mappedByNorm.has(mp.normalizedUniversityName)) mappedByNorm.set(mp.normalizedUniversityName, []);
                mappedByNorm.get(mp.normalizedUniversityName).push(mp);
            }
        }

        // Cross-check PAID online Payment records by normalized AIU-ID
        const normAiuCode = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const paidByAiuId = new Map();
        const mappedAiuList = mappingDocs.map(mp => mp.aiuId).filter(Boolean);
        if (mappedAiuList.length > 0 || registeredTeams.length > 0) {
            const paidDocs = await Payment.find({ status: 'PAID' })
                .select('orderId paymentId paidAt playersSummary')
                .lean();
            for (const pd of paidDocs) {
                for (const ps of (pd.playersSummary || [])) {
                    const normId = normAiuCode(ps?.aiuId);
                    if (normId && !paidByAiuId.has(normId)) {
                        paidByAiuId.set(normId, {
                            mobileNo: ps.mobileNo || '',
                            actualAmount: Number(ps.actualAmount || 0),
                            orderId: pd.orderId || '',
                            paymentId: pd.paymentId || '',
                            paidAt: pd.paidAt || null
                        });
                    }
                }
            }
        }

        const filterPendingMappedPlayers = (rawMappedList, regDoc) => {
            if (!Array.isArray(rawMappedList) || rawMappedList.length === 0) return [];
            const existingPlayers = regDoc?.players || [];
            const existingIds = new Set(existingPlayers.map(p => String(p._id)));
            const existingAius = new Set(
                existingPlayers.map(p => normAiuCode(p.aiuId)).filter(Boolean)
            );
            const existingNames = new Set(
                existingPlayers.map(p => String(p.playerName || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean)
            );

            return rawMappedList
                .filter(mp => {
                    if (mp.syncedRegistrationPlayerId && existingIds.has(String(mp.syncedRegistrationPlayerId))) {
                        return false;
                    }
                    if (mp.normalizedAiuId && existingAius.has(mp.normalizedAiuId)) {
                        return false;
                    }
                    const mpNameNorm = String(mp.playerName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                    if (mpNameNorm && existingNames.has(mpNameNorm)) {
                        return false;
                    }
                    return true;
                })
                .map(mp => {
                    const paidInfo = paidByAiuId.get(mp.normalizedAiuId || normAiuCode(mp.aiuId));
                    return {
                        _id: mp._id,
                        playerName: mp.playerName || '',
                        aiuId: mp.aiuId || '',
                        dob: mp.dob || '',
                        ...(paidInfo ? {
                            mobileNo: paidInfo.mobileNo || '',
                            foodWilling: 'Yes',
                            mealPaymentMode: 'Online',
                            mealPaymentStatus: 'Paid',
                            mealTotalAmount: paidInfo.actualAmount || 0,
                            mealOrderId: paidInfo.orderId || '',
                            mealPaymentId: paidInfo.paymentId || ''
                        } : {})
                    };
                });
        };

        // Combine into unified results
        const results = [];
        const seenNames = new Set();

        // Add matching Master Universities
        universities.forEach(u => {
            const norm = u.normalizedName || University.normalize(u.name || '');
            seenNames.add(norm);
            const regDoc = registeredMap.get(norm);
            const rawMapped = mappedById.get(String(u._id)) || mappedByNorm.get(norm) || [];
            const mappedPlayers = filterPendingMappedPlayers(rawMapped, regDoc);

            // Resolve Email / Mail (find field with '@')
            let rawEmail = '';
            for (const f of [regDoc?.universityEmail, u.mail, u.email, regDoc?.address, u.address, u.phone]) {
                if (f && typeof f === 'string' && f.includes('@')) {
                    rawEmail = f.trim();
                    break;
                }
            }

            // Resolve Contact (find field with valid phone digits)
            let rawContact = '';
            for (const f of [regDoc?.universityContact, u.phone, u.mail, u.address]) {
                if (f && typeof f === 'string' && !f.includes('@')) {
                    const match = f.match(/[6-9]\d{9}/);
                    if (match) {
                        rawContact = match[0];
                        break;
                    } else if (/^\d{10}$/.test(f.trim())) {
                        rawContact = f.trim();
                        break;
                    }
                }
            }
            if (!rawContact && u.phone && !u.phone.includes('@')) {
                rawContact = u.phone.trim();
            }

            results.push({
                _id: u._id,
                isMaster: true,
                universityName: u.name,
                name: u.name,
                phone: rawContact,
                mail: rawEmail,
                email: rawEmail,
                address: rawEmail,
                universityEmail: rawEmail,
                universityContact: rawContact,
                isExistingUniversity: Boolean(regDoc),
                registrationId: regDoc ? regDoc._id : null,
                players: regDoc ? (regDoc.players || []) : [],
                coaches: regDoc ? (regDoc.coaches || []) : [],
                mappedPlayers
            });
        });

        // Add registered universities that are not yet in University Master
        registeredTeams.forEach(r => {
            const norm = University.normalize(r.universityName || '');
            if (!seenNames.has(norm)) {
                seenNames.add(norm);
                const rawMapped = mappedByNorm.get(norm) || [];
                const mappedPlayers = filterPendingMappedPlayers(rawMapped, r);

                let rawEmail = '';
                for (const f of [r.universityEmail, r.address, r.universityContact]) {
                    if (f && typeof f === 'string' && f.includes('@')) {
                        rawEmail = f.trim();
                        break;
                    }
                }

                let rawContact = '';
                for (const f of [r.universityContact, r.address]) {
                    if (f && typeof f === 'string' && !f.includes('@')) {
                        const match = f.match(/[6-9]\d{9}/);
                        if (match) {
                            rawContact = match[0];
                            break;
                        } else if (/^\d{10}$/.test(f.trim())) {
                            rawContact = f.trim();
                            break;
                        }
                    }
                }
                if (!rawContact && r.universityContact && !r.universityContact.includes('@')) {
                    rawContact = r.universityContact.trim();
                }

                results.push({
                    _id: r._id,
                    isMaster: false,
                    universityName: r.universityName,
                    name: r.universityName,
                    phone: rawContact,
                    mail: rawEmail,
                    email: rawEmail,
                    address: rawEmail,
                    universityEmail: rawEmail,
                    universityContact: rawContact,
                    isExistingUniversity: true,
                    registrationId: r._id,
                    players: r.players || [],
                    coaches: r.coaches || [],
                    mappedPlayers
                });
            }
        });

        res.status(200).json(results);
    } catch (error) {
        console.error('Error in searchActiveUniversities:', error);
        res.status(500).json({ success: false, message: 'Search failed', error: error.message });
    }
};

/**
 * 4. GET /api/universities/check-duplicate
 * Real-time validation for duplicate names
 */
exports.checkDuplicate = async (req, res) => {
    try {
        const { name, excludeId } = req.query;
        if (!name || !name.trim()) {
            return res.status(200).json({ isDuplicate: false });
        }

        const normName = University.normalize(name);

        const filter = {
            ...(excludeId ? { _id: { $ne: excludeId } } : {})
        };

        // 1. Exact match on normalized name
        const exactNameMatch = await University.findOne({
            ...filter,
            normalizedName: normName
        }).lean();

        if (exactNameMatch) {
            return res.status(200).json({
                isDuplicate: true,
                type: 'EXACT_NAME',
                message: `University "${exactNameMatch.name}" already exists!`,
                matchedUniversity: exactNameMatch
            });
        }

        // 2. Similarity fuzzy check for typos
        const allUnivs = await University.find(filter, { name: 1, normalizedName: 1 }).lean();
        const similarMatches = [];
        for (const u of allUnivs) {
            const score = getSimilarityScore(normName, u.normalizedName);
            if (score >= 0.82 && score < 1.0) {
                similarMatches.push({
                    name: u.name,
                    score: Math.round(score * 100)
                });
            }
        }

        if (similarMatches.length > 0) {
            return res.status(200).json({
                isDuplicate: false,
                isSimilar: true,
                message: `Found similar university: "${similarMatches[0].name}" (${similarMatches[0].score}% match). Please ensure this is not a duplicate.`,
                similar: similarMatches[0]
            });
        }

        return res.status(200).json({ isDuplicate: false, isSimilar: false });
    } catch (error) {
        console.error('Error in checkDuplicate:', error);
        res.status(500).json({ success: false, message: 'Check failed', error: error.message });
    }
};

/**
 * 5. POST /api/universities
 * Create single university (Name, Contact, Address, Status only)
 */
exports.createUniversity = async (req, res) => {
    try {
        const { name, address, phone, email, mail, status } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: 'University name is required' });
        }

        const normName = University.normalize(name);

        // Check duplicate name
        const existing = await University.findOne({ normalizedName: normName });
        if (existing) {
            return res.status(409).json({
                success: false,
                message: `University "${existing.name}" already exists.`
            });
        }

        const emailVal = (email || mail || address || '').trim();
        const university = new University({
            name: name.trim(),
            email: emailVal,
            mail: emailVal,
            phone: (phone || '').trim(),
            status: status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
            createdSource: 'MANUAL',
            createdBy: req.user?.username || req.user?.name || 'Admin'
        });

        await university.save();
        emitUniversityUpdate();

        res.status(201).json({
            success: true,
            message: 'University added successfully',
            university
        });
    } catch (error) {
        console.error('Error creating university:', error);
        res.status(500).json({ success: false, message: 'Failed to add university', error: error.message });
    }
};

/**
 * 6. PUT /api/universities/:id
 * Edit university (Name, Contact, Address, Status only)
 */
exports.updateUniversity = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, address, phone, email, mail, status } = req.body;

        const university = await University.findById(id);
        if (!university) {
            return res.status(404).json({ success: false, message: 'University not found' });
        }

        const oldNorm = university.normalizedName;
        let nameChanged = false;

        if (name && name.trim()) {
            const normName = University.normalize(name);
            const duplicate = await University.findOne({
                _id: { $ne: id },
                normalizedName: normName
            });
            if (duplicate) {
                return res.status(409).json({
                    success: false,
                    message: `Another university with name "${duplicate.name}" already exists.`
                });
            }
            nameChanged = university.name !== name.trim() || oldNorm !== normName;
            university.name = name.trim();
            university.normalizedName = normName;
        }

        if (email !== undefined || mail !== undefined || address !== undefined) {
            const eVal = (email !== undefined ? email : (mail !== undefined ? mail : address || '')).trim();
            university.email = eVal;
            university.mail = eVal;
        }
        if (phone !== undefined) university.phone = phone.trim();
        if (status !== undefined) university.status = status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';

        await university.save();

        if (nameChanged) {
            await PlayerMapping.updateMany(
                { $or: [{ universityId: id }, { normalizedUniversityName: oldNorm }] },
                {
                    $set: {
                        universityId: university._id,
                        universityName: university.name,
                        normalizedUniversityName: university.normalizedName
                    }
                }
            );
        }

        emitUniversityUpdate(nameChanged);

        res.status(200).json({
            success: true,
            message: 'University updated successfully',
            university
        });
    } catch (error) {
        console.error('Error updating university:', error);
        res.status(500).json({ success: false, message: 'Failed to update university', error: error.message });
    }
};

/**
 * 7. PATCH /api/universities/:id/status
 * Toggle Active / Inactive
 */
exports.toggleStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const university = await University.findById(id);
        if (!university) {
            return res.status(404).json({ success: false, message: 'University not found' });
        }

        const newStatus = university.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
        const updated = await University.findByIdAndUpdate(
            id,
            { $set: { status: newStatus } },
            { new: true, runValidators: true }
        );
        emitUniversityUpdate();

        res.status(200).json({
            success: true,
            message: `University status updated to ${updated.status}`,
            university: updated
        });
    } catch (error) {
        console.error('Error toggling status:', error);
        res.status(500).json({ success: false, message: 'Failed to toggle status', error: error.message });
    }
};

/**
 * 8. DELETE /api/universities/:id
 * Delete university
 */
exports.deleteUniversity = async (req, res) => {
    try {
        const { id } = req.params;
        const university = await University.findById(id);
        if (!university) {
            return res.status(404).json({ success: false, message: 'University not found' });
        }

        // Check if teams or mapped players are linked to this university
        const [regCount, mappedCount] = await Promise.all([
            Registration.countDocuments({
                universityName: { $regex: new RegExp(`^${university.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
            }),
            PlayerMapping.countDocuments({
                $or: [{ universityId: id }, { normalizedUniversityName: university.normalizedName }]
            })
        ]);

        if (regCount > 0 || mappedCount > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete "${university.name}" because ${regCount} team(s) and ${mappedCount} mapped player(s) are linked to this university. You can set its status to INACTIVE instead.`
            });
        }

        await University.findByIdAndDelete(id);
        emitUniversityUpdate();

        res.status(200).json({
            success: true,
            message: `University "${university.name}" deleted successfully.`
        });
    } catch (error) {
        console.error('Error deleting university:', error);
        res.status(500).json({ success: false, message: 'Failed to delete university', error: error.message });
    }
};

/**
 * 9. POST /api/universities/bulk-import
 * Excel / CSV bulk import (Name, Contact, Address, Status only)
 */
exports.bulkImport = async (req, res) => {
    try {
        let rows = [];

        // Check if rows array was sent directly in body
        if (req.body && Array.isArray(req.body.rows)) {
            rows = req.body.rows;
        } else if (req.body && req.body.fileData) {
            // Base64 file sent in body
            const buffer = Buffer.from(req.body.fileData, 'base64');
            const workbook = xlsx.read(buffer, { type: 'buffer' });
            const sheetName = workbook.SheetNames[0];
            rows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });
        } else {
            return res.status(400).json({ success: false, message: 'No file data or rows provided for import.' });
        }

        if (!rows || rows.length === 0) {
            return res.status(400).json({ success: false, message: 'The uploaded file is empty.' });
        }

        // Preload all existing normalized names into Set for ultra-fast collision detection
        const allExisting = await University.find({}, { name: 1, normalizedName: 1 }).lean();
        const existingNamesSet = new Set(allExisting.map(u => u.normalizedName));

        const batchAdded = [];
        const skipped = [];
        const errors = [];
        const batchNamesSeen = new Set();

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const rowNum = i + 2; // considering 1-based header row

            // Build normalized key map for case-insensitive & whitespace-resilient matching
            const normRow = {};
            for (const [k, v] of Object.entries(row)) {
                const cleanKey = String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                normRow[cleanKey] = v;
            }

            // Flexible column mapping (supports various casing and common header names)
            const name = (
                row['University Name'] || row['Name'] || row['universityName'] || row['name'] ||
                normRow['universityname'] || normRow['name'] || ''
            ).toString().trim();

            let rawContact = (
                row['University Contact'] || row['universityContact'] || row['Phone'] || row['Mobile'] || row['phone'] || row['mobileNo'] ||
                normRow['universitycontact'] || normRow['contact'] || normRow['phone'] || normRow['mobile'] || normRow['mobileno'] || ''
            ).toString().trim();

            let rawEmail = (
                row['University Mail'] || row['University Email'] || row['Mail'] || row['mail'] || row['Mail ID'] || row['mailId'] || row['MailId'] || row['Email'] || row['email'] || row['Email ID'] || row['emailId'] || row['Address'] || row['address'] ||
                normRow['universitymail'] || normRow['mail'] || normRow['mailid'] || normRow['universityemail'] || normRow['email'] || normRow['emailid'] || normRow['address'] || normRow['mailaddress'] || normRow['emailaddress'] || ''
            ).toString().trim();

            // Detect if contact had email and email had contact
            if (rawContact.includes('@') && !rawEmail.includes('@')) {
                const temp = rawContact;
                rawContact = rawEmail;
                rawEmail = temp;
            }

            // Fallback: scan all cells in row if rawEmail is still empty or does NOT contain '@'
            if (!rawEmail || !rawEmail.includes('@')) {
                for (const val of Object.values(row)) {
                    const str = String(val || '').trim();
                    if (str.includes('@')) {
                        rawEmail = str;
                        break;
                    }
                }
            }

            // Fallback: scan all cells in row if rawContact is still empty
            if (!rawContact) {
                for (const val of Object.values(row)) {
                    const str = String(val || '').trim();
                    if (!str.includes('@')) {
                        const m = str.match(/[6-9]\d{9}/);
                        if (m) {
                            rawContact = m[0];
                            break;
                        }
                    }
                }
            }

            let phone = rawContact;
            const match = rawContact.match(/[6-9]\d{9}/);
            if (match) phone = match[0];
            const mail = rawEmail;
            const statusRaw = (row['Status'] || row['status'] || normRow['status'] || 'ACTIVE').toString().trim().toUpperCase();

            if (!name) {
                errors.push({ row: rowNum, reason: 'University name is missing.' });
                continue;
            }

            const normName = University.normalize(name);

            // Check if duplicate in Database
            if (existingNamesSet.has(normName)) {
                skipped.push({ row: rowNum, name, reason: 'Already exists in database' });
                continue;
            }

            // Check if duplicate in this batch itself
            if (batchNamesSeen.has(normName)) {
                skipped.push({ row: rowNum, name, reason: 'Duplicate entry within the same import file' });
                continue;
            }

            batchNamesSeen.add(normName);
            existingNamesSet.add(normName);

            // Push into email and mail (address removed completely from DB)
            batchAdded.push({
                name,
                normalizedName: normName,
                email: mail,
                mail,
                phone,
                status: statusRaw === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
                createdSource: 'BULK_IMPORT',
                createdBy: req.user?.username || req.user?.name || 'Bulk Import'
            });
        }

        if (batchAdded.length > 0) {
            await University.insertMany(batchAdded, { ordered: false });
            emitUniversityUpdate();
        }

        res.status(200).json({
            success: true,
            message: `Bulk import completed: ${batchAdded.length} added, ${skipped.length} skipped duplicates.`,
            summary: {
                totalRows: rows.length,
                addedCount: batchAdded.length,
                skippedCount: skipped.length,
                errorCount: errors.length,
                skipped,
                errors
            }
        });
    } catch (error) {
        console.error('Error during bulk import:', error);
        res.status(500).json({ success: false, message: 'Bulk import failed', error: error.message });
    }
};

/**
 * 10. GET /api/universities/template
 * Download sample Excel template (University Name, University Contact, Address, Status only)
 */
exports.getSampleTemplate = (req, res) => {
    try {
        const sampleData = [
            {
                'University Name': 'Aditya University',
                'University Contact': '9876543210',
                'University Email': 'sports@adityauniversity.in',
                'Status': 'ACTIVE'
            },
            {
                'University Name': 'Andhra University',
                'University Contact': '9848012345',
                'University Email': 'sports@andhrauniversity.edu.in',
                'Status': 'ACTIVE'
            },
            {
                'University Name': 'Osmania University',
                'University Contact': '9849012345',
                'University Email': 'sports@osmania.ac.in',
                'Status': 'ACTIVE'
            }
        ];

        const workbook = xlsx.utils.book_new();
        const worksheet = xlsx.utils.json_to_sheet(sampleData);
        xlsx.utils.book_append_sheet(workbook, worksheet, 'Universities');

        const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });

        res.setHeader('Content-Disposition', 'attachment; filename="university_import_template.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (error) {
        console.error('Error generating sample template:', error);
        res.status(500).json({ success: false, message: 'Failed to generate template', error: error.message });
    }
};

/**
 * 11. GET /api/universities/export
 * Export all universities to Excel
 */
exports.exportUniversities = async (req, res) => {
    try {
        const { status } = req.query;
        const query = {};
        if (status && status !== 'ALL') query.status = status;

        const [universities, regCounts] = await Promise.all([
            University.find(query).sort({ name: 1 }).lean(),
            Registration.aggregate([
                {
                    $group: {
                        _id: { $toLower: '$universityName' },
                        playerCount: { $sum: { $size: { $ifNull: ['$players', []] } } }
                    }
                }
            ])
        ]);

        const playerMap = {};
        regCounts.forEach(r => {
            if (r._id) playerMap[r._id.trim()] = r.playerCount || 0;
        });

        const dataToExport = universities.map((u, idx) => {
            const norm = (u.name || '').toLowerCase().trim();
            const players = playerMap[norm] ?? u.registeredPlayerCount ?? u.registeredTeamCount ?? 0;
            return {
                'S.No': idx + 1,
                'University Name': u.name,
                'University Contact': u.phone || '',
                'University Email': u.email || u.mail || '',
                'Registered Players': players,
                'Status': u.status,
                'Created Date': u.createdAt ? new Date(u.createdAt).toLocaleDateString('en-IN') : ''
            };
        });

        const workbook = xlsx.utils.book_new();
        const worksheet = xlsx.utils.json_to_sheet(dataToExport);
        xlsx.utils.book_append_sheet(workbook, worksheet, 'Universities');

        const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });

        res.setHeader('Content-Disposition', 'attachment; filename="universities_master_export.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (error) {
        console.error('Error exporting universities:', error);
        res.status(500).json({ success: false, message: 'Failed to export universities', error: error.message });
    }
};
