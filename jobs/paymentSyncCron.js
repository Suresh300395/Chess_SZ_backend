const mongoose = require('mongoose');
const { runRazorpayPendingSync } = require('../controllers/paymentController');

let paymentSyncTimer = null;

/**
 * Starts the periodic Razorpay pending payment sync job if CRON_PAYMENTS_ENABLE=true.
 * Runs every CRON_JOB_MINUTES (default: 5) and only queries Razorpay when non-PAID
 * Razorpay records exist.
 */
const startPaymentSyncCron = () => {
    const enabled = String(process.env.CRON_PAYMENTS_ENABLE || '').trim().toLowerCase() === 'true';
    if (!enabled) {
        console.log('[PaymentSyncCron] Disabled (CRON_PAYMENTS_ENABLE is not true).');
        return;
    }

    const parsedMinutes = Number(process.env.CRON_JOB_MINUTES);
    const intervalMinutes = Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? parsedMinutes : 5;
    const intervalMs = Math.round(intervalMinutes * 60 * 1000);

    if (paymentSyncTimer) {
        clearInterval(paymentSyncTimer);
    }

    const executeTick = async () => {
        if (mongoose.connection.readyState !== 1) return;
        try {
            const result = await runRazorpayPendingSync({
                actor: 'Razorpay Auto-Sync Cron',
                onlyIfPending: true
            });
            if (!result.skipped && (result.updatedOrders > 0 || result.updatedPlayers > 0)) {
                console.log(`[PaymentSyncCron] ${result.message}`);
            }
        } catch (err) {
            console.error('[PaymentSyncCron] Sync tick failed:', err.message);
        }
    };

    paymentSyncTimer = setInterval(executeTick, intervalMs);
    if (typeof paymentSyncTimer.unref === 'function') {
        paymentSyncTimer.unref();
    }

    console.log(`[PaymentSyncCron] Enabled — syncing pending Razorpay payments every ${intervalMinutes} minute(s).`);
};

module.exports = { startPaymentSyncCron };
