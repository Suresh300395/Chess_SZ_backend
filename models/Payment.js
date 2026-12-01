const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema({
    orderId: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    paymentId: {
        type: String,
        default: ''
    },
    signatureVerified: {
        type: Boolean,
        default: false
    },
    registrationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Registration',
        default: null,
        index: true
    },
    universityName: {
        type: String,
        default: ''
    },
    playersSummary: [{
        playerName: { type: String, default: '' },
        aiuId: { type: String, default: '' },
        mobileNo: { type: String, default: '' },
        actualAmount: { type: Number, default: 0 },
        mealDaysCount: { type: Number, default: 0 },
        paidMealKeys: [{ type: String }]
    }],
    actualAmount: {
        type: Number,
        required: true
    },
    chargedAmount: {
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
    isTestingMode: {
        type: Boolean,
        default: false
    },
    status: {
        type: String,
        enum: ['CREATED', 'PAID', 'FAILED'],
        default: 'CREATED'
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
    paidAt: {
        type: Date,
        default: null
    }
}, { timestamps: true });

// Ensure one Razorpay paymentId can never be linked to multiple order documents
paymentSchema.index(
    { paymentId: 1 },
    {
        unique: true,
        partialFilterExpression: {
            paymentId: { $type: 'string', $gt: '' }
        }
    }
);

module.exports = mongoose.models.Payment || mongoose.model('Payment', paymentSchema);
