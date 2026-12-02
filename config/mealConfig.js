const MEAL_TYPES = ['Breakfast', 'Lunch', 'Dinner'];
const MEAL_PRICES = {
    breakfast: 50,
    lunch: 100,
    dinner: 100
};
const ORGANIZATION_NAME = 'Aditya University';
const EVENT_NAME = 'South Zone Inter-University Chess (Men) Tournament';
const DEFAULT_PAPER_WIDTH = '80mm';

// Expiration cutoff times for each meal
// Breakfast: 10:00 AM
// Lunch: 2:00 PM (14:00)
// Dinner: 9:00 PM (21:00)
const MEAL_EXPIRY_TIMES = {
    'Breakfast': { hour: 11, minute: 0, label: '11:00 AM' },
    'Lunch': { hour: 15, minute: 0, label: '3:00 PM' },
    'Dinner': { hour: 22, minute: 0, label: '10:00 PM' }
};

/**
 * Parses mealDate string and mealType into an exact local Date object representing expiration cutoff.
 * Handles YYYY-MM-DD, DD-MM-YYYY, DD/MM/YYYY, ISO strings.
 */
const parseMealExpiryDateTime = (mealDateStr, mealType) => {
    if (!mealDateStr || typeof mealDateStr !== 'string') return null;
    const trimmed = mealDateStr.trim();
    let y, m, d;

    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
        const datePart = trimmed.split('T')[0];
        const parts = datePart.split('-');
        y = parseInt(parts[0], 10);
        m = parseInt(parts[1], 10) - 1;
        d = parseInt(parts[2], 10);
    } else if (/^\d{2}[-/]\d{2}[-/]\d{4}/.test(trimmed)) {
        const datePart = trimmed.split('T')[0];
        const parts = datePart.split(/[-/]/);
        d = parseInt(parts[0], 10);
        m = parseInt(parts[1], 10) - 1;
        y = parseInt(parts[2], 10);
    } else {
        const dt = new Date(trimmed);
        if (isNaN(dt.getTime())) return null;
        y = dt.getFullYear();
        m = dt.getMonth();
        d = dt.getDate();
    }

    const typeLower = (mealType || '').trim().toLowerCase();
    const cutoff = typeLower.includes('breakfast') ? { hour: 11, minute: 0 }
        : typeLower.includes('lunch') ? { hour: 15, minute: 0 }
            : typeLower.includes('dinner') ? { hour: 22, minute: 0 }
                : { hour: 23, minute: 59 };

    return new Date(y, m, d, cutoff.hour, cutoff.minute, 0, 0);
};

/**
 * Checks if a meal token has expired based on its mealDate and mealType cutoff time.
 */
const isMealTokenExpired = (mealDateStr, mealType) => {
    const expiry = parseMealExpiryDateTime(mealDateStr, mealType);
    if (!expiry) return false;
    return Date.now() > expiry.getTime();
};

/**
 * Helper to get local date string YYYY-MM-DD
 */
const getTodayString = () => {
    const dt = new Date();
    const year = dt.getFullYear();
    const month = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const buildDateRange = (arrivalDate, departureDate) => {
    if (!arrivalDate || !departureDate) return [];
    const parseYmd = (str) => {
        const parts = String(str).trim().split('-');
        if (parts.length !== 3) return null;
        const y = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10) - 1;
        const d = parseInt(parts[2], 10);
        if (isNaN(y) || isNaN(m) || isNaN(d)) return null;
        return new Date(y, m, d);
    };
    const start = parseYmd(arrivalDate);
    const end = parseYmd(departureDate);
    if (!start || !end || start > end) return [];

    const dates = [];
    const curr = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    let guard = 0;
    while (curr <= end && guard < 31) {
        const y = curr.getFullYear();
        const m = String(curr.getMonth() + 1).padStart(2, '0');
        const d = String(curr.getDate()).padStart(2, '0');
        dates.push(`${y}-${m}-${d}`);
        curr.setDate(curr.getDate() + 1);
        guard++;
    }
    return dates;
};

/**
 * Authoritative backend meal pricing calculation:
 * Breakfast = 50, Lunch = 100, Dinner = 100 (250/day if all 3 checked)
 */
const calculateMealPlanPricing = (mealPlan = [], foodWilling = 'Yes', arrivalDate = '', departureDate = '') => {
    if (foodWilling !== 'Yes') {
        return { mealPlan: [], totalAmount: 0 };
    }

    const inputList = Array.isArray(mealPlan) ? mealPlan : [];
    const existingByDate = new Map(
        inputList
            .filter(item => item && item.date)
            .map(item => [String(item.date).trim(), item])
    );

    const dates = (arrivalDate && departureDate)
        ? buildDateRange(arrivalDate, departureDate)
        : inputList.filter(item => item && item.date).map(item => String(item.date).trim());

    let totalAmount = 0;
    const pricedPlan = dates.map(date => {
        const item = existingByDate.get(date);
        const breakfast = item ? item.breakfast !== false : true;
        const lunch = item ? item.lunch !== false : true;
        const dinner = item ? item.dinner !== false : true;
        const amount =
            (breakfast ? MEAL_PRICES.breakfast : 0) +
            (lunch ? MEAL_PRICES.lunch : 0) +
            (dinner ? MEAL_PRICES.dinner : 0);
        totalAmount += amount;
        return {
            date,
            breakfast,
            lunch,
            dinner,
            amount
        };
    });

    return { mealPlan: pricedPlan, totalAmount };
};

const getMealKeyPrice = (mealKey) => {
    if (!mealKey || typeof mealKey !== 'string') return 0;
    const lastIdx = mealKey.lastIndexOf('_');
    const type = (lastIdx >= 0 ? mealKey.substring(lastIdx + 1) : mealKey).trim().toLowerCase();
    return MEAL_PRICES[type] || 0;
};

const sumMealKeysAmount = (mealKeys = []) => {
    if (!Array.isArray(mealKeys) || mealKeys.length === 0) return 0;
    let total = 0;
    const seen = new Set();
    for (const rawKey of mealKeys) {
        const key = String(rawKey || '').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        total += getMealKeyPrice(key);
    }
    return total;
};

module.exports = {
    MEAL_TYPES,
    MEAL_PRICES,
    ORGANIZATION_NAME,
    EVENT_NAME,
    DEFAULT_PAPER_WIDTH,
    MEAL_EXPIRY_TIMES,
    parseMealExpiryDateTime,
    isMealTokenExpired,
    getTodayString,
    calculateMealPlanPricing,
    getMealKeyPrice,
    sumMealKeysAmount
};
