const mongoose = require('mongoose');

const playerSchema = new mongoose.Schema({
    playerName: { type: String, default: '' },
    fideId: { type: String, default: '' },
    aiuId: { type: String, default: '' },
    mobileNo: { type: String, default: '' },
    gender: { type: String, default: '' },
    dob: { type: String, default: '' },
    foodWilling: { type: String, default: '' },
    mealPlan: [{
        date: { type: String, default: '' },
        breakfast: { type: Boolean, default: true },
        lunch: { type: Boolean, default: true },
        dinner: { type: Boolean, default: true },
        amount: { type: Number, default: 0 }
    }],
    mealTotalAmount: { type: Number, default: 0 },
    mealPaidAmount: { type: Number, default: 0 },
    paidMealKeys: [{ type: String }],
    mealOrderId: { type: String, default: '' },
    mealOrderIds: [{ type: String }],
    mealPaymentId: { type: String, default: '' },
    mealPaymentMode: { type: String, default: '' },
    mealPaymentStatus: { type: String, default: '' },
    mealPaidAt: { type: Date, default: null },
    mealCollectedBy: { type: String, default: '' },
    transportMode: { type: String, default: '' },
    transportNumber: { type: String, default: '' },
    arrivalDate: { type: String, default: '' },
    arrivalTime: { type: String, default: '' },
    departureDate: { type: String, default: '' },
    departureTime: { type: String, default: '' },
    accommodation: { type: String, default: '' },
    roomAllocation: {
        building: { type: String },
        floor: { type: String },
        roomNumber: { type: String },
        allocatedAt: { type: Date }
    },
    photo: { type: String, default: '' }
});

const cautionDepositSchema = new mongoose.Schema({
    paid: { type: Boolean, default: false },
    paidByName: { type: String, default: '' },
    depositId: { type: mongoose.Schema.Types.ObjectId, ref: 'CautionDeposit', default: null },
    amount: { type: Number, default: 0 },
    paidBy: {
        personId: { type: String, default: '' },
        name: { type: String, default: '' },
        role: { type: String, default: '' },
        phone: { type: String, default: '' },
        roomNumber: { type: String, default: '' }
    },
    paymentMode: { type: String, default: 'Cash' },
    receiptNo: { type: String, default: '' },
    paidAt: { type: Date },
    collectedBy: { type: String, default: 'Admin' },
    notes: { type: String, default: '' },
    refundStatus: { type: String, enum: ['N/A', 'Refund Pending', 'Refunded'], default: 'N/A' },
    refundedAt: { type: Date },
    refundedAmount: { type: Number, default: 0 },
    refundOtpHash: { type: String, default: null },
    refundOtpExpires: { type: Date, default: null },
    refundOtpSentTo: { type: String, default: '' },
    refundOtpSentName: { type: String, default: '' }
}, { _id: false });

const coachSchema = new mongoose.Schema({
    role: { type: String, default: 'Coach' },
    name: { type: String, default: '' },
    mobileNo: { type: String, default: '' },
    mailId: { type: String, default: '' },
    gender: { type: String, default: '' },
    foodType: { type: String, default: '' },
    accommodation: { type: String, default: '' },
    roomAllocation: {
        building: { type: String },
        floor: { type: String },
        roomNumber: { type: String },
        allocatedAt: { type: Date }
    },
    cautionDeposit: {
        type: cautionDepositSchema,
        default: () => ({
            paid: false,
            amount: 0,
            refundStatus: 'N/A'
        })
    },
    photo: { type: String, default: '' }
});

const registrationSchema = new mongoose.Schema({
    universityName: { type: String, required: true },
    universityContact: { type: String, default: '' },
    universityEmail: { type: String, default: '' },
    address: { type: String, default: '' },
    players: [playerSchema],
    coaches: [coachSchema],
    cautionDeposit: {
        type: cautionDepositSchema,
        default: () => ({
            paid: false,
            amount: 0,
            refundStatus: 'N/A'
        })
    }
}, { timestamps: true });

// Case-insensitive unique index to prevent duplicate universities
registrationSchema.index({ universityName: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

module.exports = mongoose.models.Registration || mongoose.model('Registration', registrationSchema);
