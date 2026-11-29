const xlsx = require('xlsx');
const PlayerMapping = require('../models/PlayerMapping');
const University = require('../models/University');
const Registration = require('../models/Registration');
const User = require('../models/User');

const emitMappingUpdate = (alsoDataUpdated = false) => {
    try {
        const io = require('../socket').getIO();
        io.emit('playerMappingUpdated');
        io.emit('universityUpdated');
        if (alsoDataUpdated) {
            io.emit('dataUpdated');
        }
    } catch (_) {
        // Socket may not be initialized in tests
    }
};

const cleanCellText = (val) => {
    if (val === undefined || val === null) return '';
    return String(val)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
};

const cleanAiuId = (val) => {
    if (val === undefined || val === null) return '';
    return String(val)
        .replace(/-\s*[\r\n]+\s*/g, '-')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
};

const normalizeAiuId = (val) => cleanAiuId(val).toUpperCase().replace(/[^A-Z0-9]/g, '');

const normalizePersonName = (name) => cleanCellText(name).toLowerCase().replace(/[^a-z0-9]/g, '');

const normalizeUniLoose = (name) => University.normalize(cleanCellText(name));

const normalizeUniCompact = (name) => normalizeUniLoose(name).replace(/\s+/g, '');

/**
 * Normalizes DOB from DD-MM-YYYY, DD/MM/YYYY, YYYY-MM-DD, Date, or Excel serial to YYYY-MM-DD
 */
const normalizeDob = (raw) => {
    if (raw === undefined || raw === null || raw === '') return '';

    if (raw instanceof Date && !isNaN(raw.getTime())) {
        const y = raw.getFullYear();
        const m = String(raw.getMonth() + 1).padStart(2, '0');
        const d = String(raw.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }

    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const parsed = xlsx.SSF.parse_date_code(raw);
        if (parsed && parsed.y && parsed.m && parsed.d) {
            return `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
        }
    }

    const str = cleanCellText(raw);
    if (!str) return '';

    // Numeric Excel serial as string (e.g. "38914")
    if (/^\d{5}$/.test(str)) {
        const parsed = xlsx.SSF.parse_date_code(Number(str));
        if (parsed && parsed.y && parsed.m && parsed.d) {
            return `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
        }
    }

    // YYYY-MM-DD or YYYY/MM/DD
    let m = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) {
        return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }

    // DD-MM-YYYY or DD/MM/YYYY
    m = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
    if (m) {
        return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }

    return str;
};

/**
 * Build lookup maps for all existing universities from both University Master and Registration
 */
const buildUniversityLookup = async () => {
    const [masterUnis, registrations] = await Promise.all([
        University.find({}).lean(),
        Registration.find({}).lean()
    ]);

    const regByLoose = new Map();
    const regByCompact = new Map();
    for (const reg of registrations) {
        const loose = normalizeUniLoose(reg.universityName);
        const compact = normalizeUniCompact(reg.universityName);
        if (loose && !regByLoose.has(loose)) regByLoose.set(loose, reg);
        if (compact && !regByCompact.has(compact)) regByCompact.set(compact, reg);
    }

    const masterByLoose = new Map();
    const masterByCompact = new Map();
    for (const u of masterUnis) {
        const loose = u.normalizedName || normalizeUniLoose(u.name);
        const compact = loose.replace(/\s+/g, '');
        if (loose && !masterByLoose.has(loose)) masterByLoose.set(loose, u);
        if (compact && !masterByCompact.has(compact)) masterByCompact.set(compact, u);
    }

    const resolveUniversity = (rawUniName) => {
        const loose = normalizeUniLoose(rawUniName);
        const compact = normalizeUniCompact(rawUniName);
        if (!loose) return null;

        const master = masterByLoose.get(loose) || masterByCompact.get(compact) || null;
        const reg = regByLoose.get(loose) || regByCompact.get(compact) || null;

        if (!master && !reg) return null;

        const canonicalName = master?.name || reg?.universityName || cleanCellText(rawUniName);
        return {
            universityId: master?._id || null,
            registrationId: reg?._id || null,
            universityName: canonicalName,
            normalizedUniversityName: master?.normalizedName || normalizeUniLoose(canonicalName),
            registrationDoc: reg
        };
    };

    return { resolveUniversity, registrations };
};

/**
 * Finds and updates a matching player inside a Registration document with aiuId (and dob if missing)
 */
const syncMappingIntoRegistrationDoc = (regDoc, mapping) => {
    if (!regDoc || !Array.isArray(regDoc.players) || regDoc.players.length === 0) {
        return null;
    }

    const targetAiu = mapping.normalizedAiuId;
    const targetName = normalizePersonName(mapping.playerName);
    const targetDob = mapping.dob || '';

    // 1. Exact AIU ID match
    let matched = regDoc.players.find(p => p.aiuId && normalizeAiuId(p.aiuId) === targetAiu);

    // 2. Name + DOB match
    if (!matched && targetName && targetDob) {
        matched = regDoc.players.find(
            p => normalizePersonName(p.playerName) === targetName && p.dob === targetDob
        );
    }

    // 3. Unambiguous Name-only match
    if (!matched && targetName) {
        const nameMatches = regDoc.players.filter(p => normalizePersonName(p.playerName) === targetName);
        if (nameMatches.length === 1) {
            matched = nameMatches[0];
        }
    }

    if (!matched) return null;

    let changed = false;
    if (matched.aiuId !== mapping.aiuId) {
        matched.aiuId = mapping.aiuId;
        changed = true;
    }
    if (!matched.dob && targetDob) {
        matched.dob = targetDob;
        changed = true;
    }

    return { playerId: matched._id, changed };
};

/**
 * GET /api/player-mapping
 * Fetch all mapped players and summary stats
 */
exports.getMappings = async (req, res) => {
    try {
        const [mappings, registrations, participantUsers] = await Promise.all([
            PlayerMapping.find({}).sort({ universityName: 1, createdAt: 1 }).lean(),
            Registration.find({}, {
                _id: 1,
                universityName: 1,
                'players._id': 1,
                'players.playerName': 1,
                'players.aiuId': 1,
                'players.mobileNo': 1,
                'players.foodWilling': 1
            }).lean(),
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

        const isPlayerActuallyRegistered = (p) => {
            if (!p) return false;
            const mob = String(p.mobileNo || '').trim();
            if (!mob) return false;
            const hasCreds = participantIdsWithCreds.has(String(p._id)) || mobilesWithCreds.has(mob);
            const hasFood = p.foodWilling === 'Yes' || p.foodWilling === 'No';
            return Boolean(hasCreds || hasFood);
        };

        const regMapById = new Map();
        const regMapByNorm = new Map();
        const playerByIdMap = new Map();

        for (const r of registrations) {
            regMapById.set(String(r._id), r);
            regMapByNorm.set(normalizeUniLoose(r.universityName), r);
            if (Array.isArray(r.players)) {
                for (const p of r.players) {
                    playerByIdMap.set(String(p._id), {
                        ...p,
                        isRegistered: isPlayerActuallyRegistered(p),
                        universityName: r.universityName
                    });
                }
            }
        }

        const universitySet = new Set();
        let syncedCount = 0;
        let registeredCount = 0;

        const enriched = mappings.map(m => {
            universitySet.add(m.normalizedUniversityName);
            const reg = (m.registrationId && regMapById.get(String(m.registrationId))) ||
                regMapByNorm.get(m.normalizedUniversityName) ||
                null;

            // 1. Match by syncedRegistrationPlayerId
            let regPlayer = null;
            if (m.syncedRegistrationPlayerId) {
                regPlayer = playerByIdMap.get(String(m.syncedRegistrationPlayerId)) || null;
            }

            // 2. Fallback match inside regDoc if syncedRegistrationPlayerId was not assigned yet
            if (!regPlayer && reg && Array.isArray(reg.players)) {
                const targetAiu = m.normalizedAiuId;
                const targetName = normalizePersonName(m.playerName);
                regPlayer = reg.players.find(p => p.aiuId && normalizeAiuId(p.aiuId) === targetAiu)
                    || reg.players.find(p => normalizePersonName(p.playerName) === targetName)
                    || null;
                if (regPlayer) {
                    regPlayer = {
                        ...regPlayer,
                        isRegistered: isPlayerActuallyRegistered(regPlayer)
                    };
                }
            }

            const isSynced = Boolean(m.syncedRegistrationPlayerId || (regPlayer && regPlayer._id));
            const isRegistered = Boolean(regPlayer && regPlayer.isRegistered);

            if (isSynced) syncedCount++;
            if (isRegistered) registeredCount++;

            let statusLabel = 'Not Register / Pending Sync';
            if (isRegistered && isSynced) {
                statusLabel = 'Register / Sync';
            } else if (isRegistered && !isSynced) {
                statusLabel = 'Register / Pending Sync';
            } else if (!isRegistered && isSynced) {
                statusLabel = 'Not Register / Sync';
            }

            return {
                ...m,
                hasRegistration: Boolean(reg),
                isSynced,
                isRegistered,
                statusLabel,
                playerMobile: regPlayer?.mobileNo || '',
                foodWilling: regPlayer?.foodWilling || ''
            };
        });

        res.status(200).json({
            success: true,
            mappings: enriched,
            stats: {
                totalMappedPlayers: enriched.length,
                mappedUniversitiesCount: universitySet.size,
                registeredPlayersCount: registeredCount,
                syncedPlayersCount: syncedCount,
                pendingSyncCount: enriched.length - syncedCount
            }
        });
    } catch (error) {
        console.error('Error fetching player mappings:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch player mappings', error: error.message });
    }
};

/**
 * POST /api/player-mapping/import
 * Bulk import & map players from Excel / CSV into existing universities
 */
exports.bulkImportMappings = async (req, res) => {
    try {
        let rows = [];

        if (req.body && Array.isArray(req.body.rows)) {
            rows = req.body.rows;
        } else if (req.body && req.body.fileData) {
            const buffer = Buffer.from(req.body.fileData, 'base64');
            const workbook = xlsx.read(buffer, { type: 'buffer', cellDates: false });
            const sheetName = workbook.SheetNames[0];
            rows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '', raw: true });
        } else {
            return res.status(400).json({ success: false, message: 'No file data or rows provided.' });
        }

        if (!rows || rows.length === 0) {
            return res.status(400).json({ success: false, message: 'The uploaded file is empty.' });
        }

        const { resolveUniversity } = await buildUniversityLookup();

        // Load Registration mongoose docs for updating matching player AIU IDs
        const regDocs = await Registration.find({});
        const regDocById = new Map(regDocs.map(r => [String(r._id), r]));
        const modifiedRegIds = new Set();

        const existingMappings = await PlayerMapping.find({});
        const existingMapByKey = new Map(
            existingMappings.map(m => [`${m.normalizedUniversityName}::${m.normalizedAiuId}`, m])
        );

        let addedCount = 0;
        let updatedCount = 0;
        let syncedCount = 0;
        const unmatched = [];
        const errors = [];
        const skipped = [];
        const seenInBatch = new Set();
        const matchedUniversityNames = new Set();
        const mappedBy = req.user?.name || req.user?.username || 'Admin';

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const rowNum = i + 2;

            // Normalize header keys
            const normRow = {};
            for (const [k, v] of Object.entries(row)) {
                const cleanKey = String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                normRow[cleanKey] = v;
            }

            const rawUniversity = cleanCellText(
                row['University'] ?? row['University Name'] ?? row['university'] ?? row['universityName'] ??
                normRow['university'] ?? normRow['universityname'] ?? ''
            );

            const playerName = cleanCellText(
                row['Name'] ?? row['Player Name'] ?? row['name'] ?? row['playerName'] ??
                normRow['name'] ?? normRow['playername'] ?? ''
            );

            const aiuId = cleanAiuId(
                row['AIU_ID'] ?? row['AIU - ID'] ?? row['AIU ID'] ?? row['aiuId'] ?? row['AIUID'] ??
                normRow['aiuid'] ?? normRow['aiu'] ?? ''
            );

            const rawDob =
                row['DOB'] ?? row['dob'] ?? row['Date of Birth'] ??
                normRow['dob'] ?? normRow['dateofbirth'] ?? '';
            const dob = normalizeDob(rawDob);

            // Skip completely blank trailing rows
            if (!rawUniversity && !playerName && !aiuId && !dob) {
                continue;
            }

            if (!rawUniversity) {
                errors.push({ row: rowNum, reason: 'University name is missing.' });
                continue;
            }
            if (!playerName) {
                errors.push({ row: rowNum, university: rawUniversity, reason: 'Player Name is missing.' });
                continue;
            }
            if (!aiuId) {
                errors.push({ row: rowNum, university: rawUniversity, name: playerName, reason: 'AIU_ID is missing.' });
                continue;
            }

            const resolvedUni = resolveUniversity(rawUniversity);
            if (!resolvedUni) {
                unmatched.push({
                    row: rowNum,
                    university: rawUniversity,
                    name: playerName,
                    aiuId,
                    dob: dob || (rawDob ? String(rawDob) : ''),
                    reason: 'University not found in existing database'
                });
                continue;
            }

            const normAiu = normalizeAiuId(aiuId);
            const key = `${resolvedUni.normalizedUniversityName}::${normAiu}`;

            if (seenInBatch.has(key)) {
                skipped.push({
                    row: rowNum,
                    university: resolvedUni.universityName,
                    name: playerName,
                    aiuId,
                    reason: 'Duplicate AIU_ID for this university in uploaded file'
                });
                continue;
            }
            seenInBatch.add(key);
            matchedUniversityNames.add(resolvedUni.universityName);

            const regDoc = resolvedUni.registrationId ? regDocById.get(String(resolvedUni.registrationId)) : null;

            let mappingDoc = existingMapByKey.get(key);
            let isNew = false;
            if (!mappingDoc) {
                mappingDoc = new PlayerMapping({
                    universityId: resolvedUni.universityId,
                    registrationId: resolvedUni.registrationId,
                    universityName: resolvedUni.universityName,
                    normalizedUniversityName: resolvedUni.normalizedUniversityName,
                    playerName,
                    aiuId,
                    normalizedAiuId: normAiu,
                    dob,
                    mappedBy
                });
                isNew = true;
            } else {
                mappingDoc.universityId = resolvedUni.universityId || mappingDoc.universityId;
                mappingDoc.registrationId = resolvedUni.registrationId || mappingDoc.registrationId;
                mappingDoc.universityName = resolvedUni.universityName;
                mappingDoc.playerName = playerName;
                mappingDoc.aiuId = aiuId;
                if (dob) mappingDoc.dob = dob;
                mappingDoc.mappedBy = mappedBy;
            }

            if (regDoc) {
                const syncResult = syncMappingIntoRegistrationDoc(regDoc, mappingDoc);
                if (syncResult) {
                    mappingDoc.syncedRegistrationPlayerId = syncResult.playerId;
                    syncedCount++;
                    if (syncResult.changed) {
                        modifiedRegIds.add(String(regDoc._id));
                    }
                }
            }

            await mappingDoc.save();
            existingMapByKey.set(key, mappingDoc);

            if (isNew) {
                addedCount++;
            } else {
                updatedCount++;
            }
        }

        // Persist any synced Registration documents
        for (const regId of modifiedRegIds) {
            const doc = regDocById.get(regId);
            if (doc) {
                await doc.save();
            }
        }

        emitMappingUpdate(modifiedRegIds.size > 0);

        res.status(200).json({
            success: true,
            message: `Mapped ${addedCount + updatedCount} player(s) across ${matchedUniversityNames.size} university(ies).`,
            summary: {
                addedCount,
                updatedCount,
                syncedCount,
                unmatchedCount: unmatched.length,
                skippedCount: skipped.length,
                errorCount: errors.length,
                matchedUniversities: Array.from(matchedUniversityNames),
                unmatched,
                skipped,
                errors
            }
        });
    } catch (error) {
        console.error('Error importing player mappings:', error);
        res.status(500).json({ success: false, message: 'Failed to import player mappings', error: error.message });
    }
};

/**
 * POST /api/player-mapping/sync
 * Sync all stored PlayerMapping records with Registration documents (updates Registration IDs & player AIU_IDs)
 */
exports.syncWithRegistrations = async (req, res) => {
    try {
        const [mappings, regDocs] = await Promise.all([
            PlayerMapping.find({}),
            Registration.find({})
        ]);

        const regByNorm = new Map();
        for (const r of regDocs) {
            regByNorm.set(normalizeUniLoose(r.universityName), r);
        }

        const modifiedRegIds = new Set();
        let syncedCount = 0;

        for (const mapping of mappings) {
            const regDoc = regByNorm.get(mapping.normalizedUniversityName) ||
                regByNorm.get(normalizeUniCompact(mapping.universityName));

            if (!regDoc) continue;

            let mappingChanged = false;
            if (!mapping.registrationId || String(mapping.registrationId) !== String(regDoc._id)) {
                mapping.registrationId = regDoc._id;
                mappingChanged = true;
            }

            const syncResult = syncMappingIntoRegistrationDoc(regDoc, mapping);
            if (syncResult) {
                syncedCount++;
                if (!mapping.syncedRegistrationPlayerId || String(mapping.syncedRegistrationPlayerId) !== String(syncResult.playerId)) {
                    mapping.syncedRegistrationPlayerId = syncResult.playerId;
                    mappingChanged = true;
                }
                if (syncResult.changed) {
                    modifiedRegIds.add(String(regDoc._id));
                }
            }

            if (mappingChanged) {
                await mapping.save();
            }
        }

        for (const regId of modifiedRegIds) {
            const doc = regDocs.find(r => String(r._id) === regId);
            if (doc) await doc.save();
        }

        emitMappingUpdate(modifiedRegIds.size > 0);

        res.status(200).json({
            success: true,
            message: `Synced ${syncedCount} player(s) with registered teams.`,
            syncedCount
        });
    } catch (error) {
        console.error('Error syncing player mappings:', error);
        res.status(500).json({ success: false, message: 'Failed to sync player mappings', error: error.message });
    }
};

/**
 * DELETE /api/player-mapping/:id
 */
exports.deleteMapping = async (req, res) => {
    try {
        const deleted = await PlayerMapping.findByIdAndDelete(req.params.id);
        if (!deleted) {
            return res.status(404).json({ success: false, message: 'Mapped player not found' });
        }
        emitMappingUpdate(false);
        res.status(200).json({ success: true, message: 'Mapped player removed' });
    } catch (error) {
        console.error('Error deleting mapping:', error);
        res.status(500).json({ success: false, message: 'Failed to delete mapping', error: error.message });
    }
};

/**
 * DELETE /api/player-mapping/university/:normalizedName
 */
exports.deleteUniversityMappings = async (req, res) => {
    try {
        const normName = normalizeUniLoose(decodeURIComponent(req.params.normalizedName || ''));
        if (!normName) {
            return res.status(400).json({ success: false, message: 'University name is required' });
        }
        const result = await PlayerMapping.deleteMany({ normalizedUniversityName: normName });
        emitMappingUpdate(false);
        res.status(200).json({
            success: true,
            message: `Removed ${result.deletedCount} mapped player(s).`,
            deletedCount: result.deletedCount
        });
    } catch (error) {
        console.error('Error deleting university mappings:', error);
        res.status(500).json({ success: false, message: 'Failed to remove university mappings', error: error.message });
    }
};

/**
 * GET /api/player-mapping/template
 * Downloads sample Excel template matching the exact columns: University, Name, AIU_ID, DOB
 */
exports.getSampleTemplate = (req, res) => {
    try {
        const sampleRows = [
            {
                University: 'A P J Abdul Kalam Technological University',
                Name: 'ARON ROSE',
                AIU_ID: 'AIU-26-06 0021209',
                DOB: '16-07-2006'
            },
            {
                University: 'A P J Abdul Kalam Technological University',
                Name: 'Rahul VS',
                AIU_ID: 'AIU-26-05 0027571',
                DOB: '30-11-2005'
            }
        ];

        const ws = xlsx.utils.json_to_sheet(sampleRows);
        ws['!cols'] = [
            { wch: 45 },
            { wch: 24 },
            { wch: 24 },
            { wch: 15 }
        ];
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'Player Mapping');
        const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

        res.setHeader('Content-Disposition', 'attachment; filename="player_mapping_template.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (error) {
        console.error('Error generating player mapping template:', error);
        res.status(500).json({ success: false, message: 'Failed to generate template' });
    }
};
