const mongoose = require('mongoose');

const playerMappingSchema = new mongoose.Schema({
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
    playerName: {
        type: String,
        required: true,
        trim: true
    },
    aiuId: {
        type: String,
        required: true,
        trim: true
    },
    normalizedAiuId: {
        type: String,
        required: true,
        trim: true,
        index: true
    },
    dob: {
        type: String,
        default: '',
        trim: true
    },
    syncedRegistrationPlayerId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    mappedBy: {
        type: String,
        default: 'Admin'
    }
}, {
    timestamps: true
});

playerMappingSchema.index(
    { normalizedUniversityName: 1, normalizedAiuId: 1 },
    { unique: true }
);

module.exports = mongoose.models.PlayerMapping || mongoose.model('PlayerMapping', playerMappingSchema);
