const mongoose = require('mongoose');

const mealsPaymentSchema = new mongoose.Schema({
    orderId: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    paymentId: {
        type: String,
        default: '',
        index: true
    },
    signatureVerified: {
        type: Boolean,
        default: false
    },
    mealConfigId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'MealConfig',
        required: true,
        index: true
    },
    eventName: {
        type: String,
        default: '',
        trim: true
    },
    mobileNo: {
        type: String,
        required: true,
        trim: true,
        index: true
    },
    participantName: {
        type: String,
        default: '',
        trim: true
    },
    organization: {
        type: String,
        default: '',
        trim: true
    },
    paidMealKeys: [{
        type: String,
        trim: true
    }],
    selections: [{
        mealDate: { type: String, required: true },
        mealType: { type: String, required: true },
        price: { type: Number, default: 0 }
    }],
    amount: {
        type: Number,
        required: true
    },
    amountPaise: {
        type: Number,
        required: true
    },
    currency: {
        type: String,
        default: 'INR'
    },
    status: {
        type: String,
        enum: ['CREATED', 'PAID', 'FAILED'],
        default: 'CREATED',
        index: true
    },
    gateway: {
        type: String,
        default: 'RAZORPAY'
    },
    gatewayPayload: {
        method: { type: String, default: '' },
        email: { type: String, default: '' },
        contact: { type: String, default: '' },
        status: { type: String, default: '' }
    },
    issuedCouponCodes: [{
        type: String,
        trim: true
    }],
    createdBy: {
        type: String,
        default: 'Admin'
    },
    confirmedVia: {
        type: String,
        enum: ['DIRECT', 'SYNC'],
        default: 'DIRECT'
    },
    syncedAt: {
        type: Date,
        default: null
    },
    syncedBy: {
        type: String,
        default: ''
    },
    printed: {
        type: Boolean,
        default: false
    },
    printedAt: {
        type: Date,
        default: null
    },
    printedBy: {
        type: String,
        default: ''
    },
    printCount: {
        type: Number,
        default: 0
    },
    paidAt: {
        type: Date,
        default: null
    }
}, { timestamps: true });

mealsPaymentSchema.index({ mealConfigId: 1, mobileNo: 1, status: 1 });

module.exports = mongoose.models.MealsPayment || mongoose.model('MealsPayment', mealsPaymentSchema);
