import envInit from "../../config/envInit.js";
envInit();
import pool from "../../config/dbInit.js";
import logger from "../../config/loggerInit.js";
import { getRedisClient } from "../../config/redisInit.js";
import { ORDER_ROUTING_KEYS } from "../../config/rabbitMQInit.js";
import { publishStatusChanged } from "./orderEvents.js";

export const cancelExpiredOrder = async (orderId, reason = "expired") => {
  const client = await pool.connect();
  let order = null;

  try {
    await client.query("BEGIN");

    const existingResult = await client.query(
      `SELECT status
       FROM orders
       WHERE order_id = $1
       FOR UPDATE`,
      [orderId]
    );
    const existingOrder = existingResult.rows[0];
    if (!existingOrder || !["Waiting", "Pending"].includes(existingOrder.status)) {
      await client.query("ROLLBACK");
      return null;
    }

    const result = await client.query(
      `UPDATE orders
       SET status = 'Cancelled', updated_at = NOW()
       WHERE order_id = $1 AND status IN ('Waiting', 'Pending')
       RETURNING *`,
      [orderId]
    );

    order = result.rows[0] ?? null;
    if (!order) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query(
      `INSERT INTO order_jobs (order_id, payload, routing_key)
       VALUES ($1, $2, $3)`,
      [
        order.order_id,
        {
          order_id: order.order_id,
          previous_status: existingOrder.status,
          reason,
        },
        ORDER_ROUTING_KEYS.CANCEL_MIDTRANS,
      ]
    );

    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      logger.error(
        `❌ Failed to rollback expiry cancellation for order ${orderId}:`,
        rollbackError
      );
    }
    throw error;
  } finally {
    client.release();
  }

  try {
    const redis = getRedisClient();
    if (redis) {
      await redis.del(`order:${order.order_id}`);
    }
  } catch (error) {
    logger.warn(
      `⚠️ Failed to delete Redis expiry key for order ${orderId}:`,
      error
    );
  }

  try {
    await publishStatusChanged(order);
  } catch (error) {
    logger.error(
      `❌ Failed to publish cancellation for order ${orderId}:`,
      error
    );
  }

  return order;
};
