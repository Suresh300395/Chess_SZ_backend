const mongoose = require('mongoose');

const roomAllotmentPlanSchema = new mongoose.Schema({
    universityId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'University',
        default: null,
        index: true
    },
    registrationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Registration',
        default: null,
        index: true
    },
    universityName: {
        type: String,
        required: true,
        trim: true
    },
    normalizedUniversityName: {
        type: String,
        required: true,
        trim: true,
        index: true
    },
    category: {
        type: String,
        required: true,
        trim: true
    },
    blockName: {
        type: String,
        required: true,
        trim: true
    },
    floor: {
        type: String,
        required: true,
        trim: true
    },
    roomNumber: {
        type: String,
        required: true,
        trim: true
    },
    allotCount: {
        type: Number,
        default: 0
    },
    roomCapacity: {
        type: Number,
        default: 4
    },
    personType: {
        type: String,
        enum: ['Player', 'Coach'],
        default: 'Player',
        index: true
    },
    uploadedBy: {
        type: String,
        default: 'Admin'
    }
}, {
    timestamps: true
});

roomAllotmentPlanSchema.index(
    { normalizedUniversityName: 1, blockName: 1, floor: 1, roomNumber: 1 },
    { unique: true }
);

module.exports = mongoose.models.RoomAllotmentPlan || mongoose.model('RoomAllotmentPlan', roomAllotmentPlanSchema);
