const mongoose = require('mongoose');

const mealDayToggleSchema = new mongoose.Schema({
    breakfast: { type: Boolean, default: true },
    lunch: { type: Boolean, default: true },
    dinner: { type: Boolean, default: true }
}, { _id: false });

const mealPricesSchema = new mongoose.Schema({
    breakfast: { type: Number, default: 50, min: 0 },
    lunch: { type: Number, default: 100, min: 0 },
    dinner: { type: Number, default: 100, min: 0 }
}, { _id: false });

const mealConfigSchema = new mongoose.Schema({
    eventName: { type: String, trim: true, default: '' },
    startDate: { type: String, trim: true, default: '' },
    endDate: { type: String, trim: true, default: '' },
    startDateMeals: {
        type: mealDayToggleSchema,
        default: () => ({ breakfast: true, lunch: true, dinner: true })
    },
    endDateMeals: {
        type: mealDayToggleSchema,
        default: () => ({ breakfast: true, lunch: true, dinner: true })
    },
    mealPrices: {
        type: mealPricesSchema,
        default: () => ({ breakfast: 50, lunch: 100, dinner: 100 })
    },
    assignedAdmins: [{
        type: String,
        trim: true
    }],
    updatedBy: { type: String, default: 'Admin' }
}, { timestamps: true });

module.exports = mongoose.model('MealConfig', mealConfigSchema);
