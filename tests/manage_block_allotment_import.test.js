const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const xlsx = require('xlsx');

const HostelBlock = require('../models/HostelBlock');
const HostelCategory = require('../models/HostelCategory');
const PlayerMapping = require('../models/PlayerMapping');
const University = require('../models/University');
const Registration = require('../models/Registration');
const User = require('../models/User');
const RoomAllotmentPlan = require('../models/RoomAllotmentPlan');
const blockController = require('../controllers/blockController');
const { autoAllotPlayersFromPlans } = require('../utils/roomAllotmentHelper');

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

describe('Manage Block Excel Upload -> PlayerMapping Match -> Accommodation Allotment', () => {
    let savedPlans = [];
    let savedBlocks = [];
    let regDoc;
    let playerIds;

    before(() => {
        playerIds = [
            new mongoose.Types.ObjectId(),
            new mongoose.Types.ObjectId(),
            new mongoose.Types.ObjectId(),
            new mongoose.Types.ObjectId()
        ];

        regDoc = {
            _id: new mongoose.Types.ObjectId(),
            universityName: 'Aditya University',
            players: [
                {
                    _id: playerIds[0],
                    playerName: 'Player One',
                    mobileNo: '9876543210',
                    gender: 'Male',
                    foodWilling: 'Yes',
                    accommodation: 'Yes',
                    roomAllocation: {}
                },
                {
                    _id: playerIds[1],
                    playerName: 'Player Two',
                    mobileNo: '9876543211',
                    gender: 'Male',
                    foodWilling: 'No',
                    accommodation: 'Yes',
                    roomAllocation: {}
                },
                {
                    _id: playerIds[2],
                    playerName: 'Player Three',
                    mobileNo: '9876543212',
                    gender: 'Male',
                    foodWilling: 'Yes',
                    accommodation: 'Yes',
                    roomAllocation: {}
                },
                {
                    _id: playerIds[3],
                    playerName: 'Player Four',
                    mobileNo: '9876543213',
                    gender: 'Male',
                    foodWilling: 'Yes',
                    accommodation: 'Yes',
                    roomAllocation: {}
                }
            ],
            coaches: [],
            markModified: () => {},
            save: async function () {
                return this;
            }
        };

        PlayerMapping.find = () => ({
            lean: async () => [
                {
                    universityName: 'Aditya University',
                    normalizedUniversityName: University.normalize('Aditya University'),
                    universityId: new mongoose.Types.ObjectId(),
                    registrationId: regDoc._id
                },
                {
                    universityName: 'A P J Abdul Kalam Technological University',
                    normalizedUniversityName: University.normalize('A P J Abdul Kalam Technological University'),
                    universityId: new mongoose.Types.ObjectId(),
                    registrationId: null
                }
            ]
        });

        University.find = () => ({ lean: async () => [] });

        Registration.find = (filter, proj) => {
            if (proj) {
                return { lean: async () => [regDoc] };
            }
            return Promise.resolve([regDoc]);
        };

        User.find = () => ({
            select: () => ({
                lean: async () => playerIds.map((id, idx) => ({
                    participantId: id,
                    username: `987654321${idx}`,
                    mobile: `987654321${idx}`
                }))
            })
        });

        HostelBlock.find = () => {
            const q = Promise.resolve(savedBlocks);
            q.lean = async () => savedBlocks;
            return q;
        };
        HostelBlock.prototype.save = async function () {
            if (!savedBlocks.includes(this)) savedBlocks.push(this);
            return this;
        };

        HostelCategory.find = async () => [{ name: 'Boys Hostel' }];
        HostelCategory.create = async (doc) => doc;

        savedPlans = [];
        RoomAllotmentPlan.findOneAndUpdate = async (filter, update) => {
            const doc = { ...filter, ...update.$set };
            const idx = savedPlans.findIndex(
                p => p.normalizedUniversityName === doc.normalizedUniversityName &&
                    p.blockName === doc.blockName &&
                    p.floor === doc.floor &&
                    p.roomNumber === doc.roomNumber
            );
            if (idx >= 0) savedPlans[idx] = doc;
            else savedPlans.push(doc);
            return doc;
        };

        RoomAllotmentPlan.find = () => ({
            sort: () => ({
                lean: async () => savedPlans
            })
        });
    });

    test('Parses Excel with unnamed column 5 between Room No and University', () => {
        const aoa = [
            ['Category', 'Block Name', 'Floor', 'Room No', '', 'University', 'Individul room count'],
            ['Boys Hostel', 'Block-F', 'First floor', '101', 4, 'Adikavi Sri Maharshi Valmiki University', 5],
            ['Boys Hostel', 'Block-F', 'First floor', '109', 3, 'Aditya University', 3]
        ];
        const ws = xlsx.utils.aoa_to_sheet(aoa);
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'Sheet1');
        const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

        const rows = blockController.parseAllotmentRowsFromBuffer(buf);
        assert.equal(rows.length, 2);
        assert.equal(rows[0].blockName, 'Block-F');
        assert.equal(rows[0].roomNo, '101');
        assert.equal(rows[0].allotCount, '4');
        assert.equal(rows[0].individualRoomCount, '5');
        assert.equal(rows[1].university, 'Aditya University');
        assert.equal(rows[1].allotCount, '3');
    });

    test('Matches PlayerMapping universities, allots eligible players, and returns unmatched rows for Excel export', async () => {
        const req = {
            user: { name: 'Test Admin' },
            body: {
                rows: [
                    {
                        row: 2,
                        category: 'Boys Hostel',
                        blockName: 'Block-F',
                        floor: 'First floor',
                        roomNo: '109',
                        allotCount: '3',
                        university: 'Aditya University',
                        individualRoomCount: '3'
                    },
                    {
                        row: 3,
                        category: 'Boys Hostel',
                        blockName: 'Block-F',
                        floor: 'First floor',
                        roomNo: '110',
                        allotCount: '3',
                        university: 'Aditya University',
                        individualRoomCount: '3'
                    },
                    {
                        row: 4,
                        category: 'Boys Hostel',
                        blockName: 'Block-F',
                        floor: 'First floor',
                        roomNo: '102',
                        allotCount: '3',
                        university: 'A P J Abdul  Kalam Technological University', // double space
                        individualRoomCount: '3'
                    },
                    {
                        row: 5,
                        category: 'Boys Hostel',
                        blockName: 'Block-F',
                        floor: 'First floor',
                        roomNo: '199',
                        allotCount: '4',
                        university: 'Unknown Nonexistent University',
                        individualRoomCount: '5'
                    }
                ]
            }
        };

        const res = createMockRes();
        await blockController.importBlockAllotments(req, res);

        assert.equal(res.getStatus(), 200);
        const body = res.getBody();
        assert.equal(body.success, true);
        assert.equal(body.summary.matchedUniversitiesCount, 2);
        assert.equal(body.summary.plansSavedCount, 3);
        assert.equal(body.summary.playersAllottedCount, 4);
        assert.equal(body.summary.unmatchedCount, 1);

        // Verify unmatched row retains original columns for Excel export
        assert.equal(body.summary.unmatched[0].university, 'Unknown Nonexistent University');
        assert.equal(body.summary.unmatched[0].blockName, 'Block-F');
        assert.equal(body.summary.unmatched[0].roomNo, '199');
        assert.equal(body.summary.unmatched[0].allotCount, 4);
        assert.equal(body.summary.unmatched[0].individualRoomCount, 5);
        assert.match(body.summary.unmatched[0].reason, /Player Mapping/i);

        // Verify first 3 players got Room 109 and 4th player got Room 110
        assert.equal(regDoc.players[0].roomAllocation.roomNumber, '109');
        assert.equal(regDoc.players[1].roomAllocation.roomNumber, '109');
        assert.equal(regDoc.players[2].roomAllocation.roomNumber, '109');
        assert.equal(regDoc.players[3].roomAllocation.roomNumber, '110');
    });

    test('autoAllotPlayersFromPlans auto-allots newly registered players into reserved rooms', async () => {
        const latePlayerId = new mongoose.Types.ObjectId();
        const lateRegDoc = {
            _id: regDoc._id,
            universityName: 'Aditya University',
            players: [
                ...regDoc.players,
                {
                    _id: latePlayerId,
                    playerName: 'Late Player Five',
                    mobileNo: '9876543214',
                    gender: 'Male',
                    foodWilling: 'Yes',
                    accommodation: 'Yes',
                    roomAllocation: {}
                }
            ],
            markModified: () => {},
            save: async function () {
                return this;
            }
        };

        const count = await autoAllotPlayersFromPlans(lateRegDoc, () => true);
        assert.equal(count, 1);
        assert.equal(lateRegDoc.players[4].roomAllocation.building, 'Block-F');
        assert.equal(lateRegDoc.players[4].roomAllocation.floor, 'First floor');
        assert.equal(lateRegDoc.players[4].roomAllocation.roomNumber, '110');
    });
});
