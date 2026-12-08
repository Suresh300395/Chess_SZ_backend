const mongoose = require('mongoose');
const { MEAL_TYPES } = require('../config/mealConfig');

const eventMealCouponSchema = new mongoose.Schema({
    code: {
        type: String,
        required: true,
        uppercase: true,
        trim: true
    },
    mealConfigId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'MealConfig',
        required: true
    },
    eventName: {
        type: String,
        required: true,
        trim: true
    },
    participantName: {
        type: String,
        required: true,
        trim: true
    },
    mobileNo: {
        type: String,
        default: '',
        trim: true
    },
    organization: {
        type: String,
        default: '',
        trim: true
    },
    mealDate: {
        type: String, // YYYY-MM-DD
        required: true
    },
    mealType: {
        type: String,
        enum: MEAL_TYPES,
        required: true
    },
    price: {
        type: Number,
        default: 0,
        min: 0
    },
    status: {
        type: String,
        enum: ['ISSUED', 'REDEEMED', 'CANCELLED'],
        default: 'ISSUED'
    },
    issuedBy: {
        type: String,
        required: true
    },
    issuedAt: {
        type: Date,
        default: Date.now
    },
    redeemedBy: {
        type: String,
        default: null
    },
    redeemedAt: {
        type: Date,
        default: null
    },
    cancelledBy: {
        type: String,
        default: null
    },
    cancelledAt: {
        type: Date,
        default: null
    },
    cancelReason: {
        type: String,
        default: null
    }
}, { timestamps: true });

eventMealCouponSchema.index({ code: 1 }, { unique: true });
eventMealCouponSchema.index({ mealConfigId: 1, mealDate: 1, mealType: 1 });
eventMealCouponSchema.index({ createdAt: -1 });

module.exports = mongoose.model('EventMealCoupon', eventMealCouponSchema);
