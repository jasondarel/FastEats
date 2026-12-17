import envInit from "../../config/envInit.js";
envInit();
import cron from "node-cron";
import pool from "../../config/dbInit.js";
import logger from "../../config/loggerInit.js";
import { cancelExpiredOrder } from "./orderExpiry.js";

const BATCH_SIZE = process.env.EXPIRY_CRON_BATCH_SIZE
  ? Number(process.env.EXPIRY_CRON_BATCH_SIZE)
  : 100;

let isRunning = false;

const setupOrderExpiryCron = () => {
  // Run every minute to check for expired orders
  cron.schedule("* * * * *", async () => {
    if (isRunning) {
      logger.warn("⏳ Order expiry cron skipped: previous run still in progress");
      return;
    }

    isRunning = true;
    try {
      logger.info("🔄 Running order expiry check...");

      const query = `
                SELECT order_id, created_at
                FROM orders
                WHERE status IN ('Waiting', 'Pending')
                AND created_at < NOW() - INTERVAL '30 minutes'
                ORDER BY created_at ASC
                LIMIT $1
            `;

      const result = await pool.query(query, [BATCH_SIZE]);

      if (result.rowCount === 0) {
        logger.info("✅ No expired pending orders found");
        return;
      }

      let cancelledCount = 0;

      for (const candidate of result.rows) {
        try {
          const order = await cancelExpiredOrder(candidate.order_id, "cron_expired");
          if (!order) continue;

          cancelledCount += 1;
          const age = Math.floor(
            (new Date() - new Date(candidate.created_at)) / 1000 / 60
          );
          logger.info(
            `   - Order #${candidate.order_id} (age: ${age} minutes)`
          );
        } catch (error) {
          logger.error(
            `❌ Failed to cancel expired order #${candidate.order_id}:`,
            error
          );
        }
      }

      logger.info(`✅ Cancelled ${cancelledCount} expired order(s)`);
    } catch (error) {
      logger.error("❌ Error in order expiry cron job:", error);
    } finally {
      isRunning = false;
    }
  });

  logger.info("✅ Order expiry cron job scheduled (runs every minute)");
  logger.info(
    "   Will cancel orders with status 'Waiting' or 'Pending' older than 30 minutes"
  );
};

export default setupOrderExpiryCron;
