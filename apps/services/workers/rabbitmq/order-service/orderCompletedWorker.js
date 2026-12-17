import envInit from "../../config/envInit.js";
envInit();
import pool from "../../config/dbInit.js";
import logger from "../../config/loggerInit.js";
import { getRedisClient } from "../../config/redisInit.js";
import {
  getChannel,
  NOTIFICATION_ROUTING_KEYS,
  ORDER_QUEUES,
  ORDER_ROUTING_KEYS,
} from "../../config/rabbitMQInit.js";
import { retryOrDeadLetter } from "./workerRetry.js";
import { buildOrderSnapshotForNotification } from "./orderNotificationHelper.js";

const MAX_ATTEMPTS = process.env.ORDER_COMPLETED_WORKER_MAX_ATTEMPTS
  ? Number(process.env.ORDER_COMPLETED_WORKER_MAX_ATTEMPTS)
  : 3;
const PREFETCH = process.env.ORDER_COMPLETED_WORKER_PREFETCH
  ? Number(process.env.ORDER_COMPLETED_WORKER_PREFETCH)
  : 10;

const SOCKET_EVENTS_CHANNEL =
  process.env.SOCKET_EVENTS_CHANNEL || "fasteats:order:events";

const QUEUE_DEF = ORDER_QUEUES.find(
  (queue) => queue.routingKey === ORDER_ROUTING_KEYS.COMPLETED
);
const QUEUE_NAME = QUEUE_DEF.name;
const RETRY_QUEUE_NAME = QUEUE_DEF.retryQueue ?? `${QUEUE_NAME}_retry`;

const claimJob = async (eventId) => {
  const result = await pool.query(
    `UPDATE order_jobs
     SET status = 'processing', attempts = attempts + 1, updated_at = NOW()
     WHERE event_id = $1 AND status IN ('pending', 'published')
     RETURNING *`,
    [eventId]
  );

  return result.rowCount === 0 ? null : result.rows[0];
};

const markJobCompleted = async (jobId) => {
  await pool.query(
    `UPDATE order_jobs
     SET status = 'completed', last_error = NULL, updated_at = NOW()
     WHERE id = $1`,
    [jobId]
  );
};

const buildCompletedNotificationPayload = (payload, order) => {
  const details = payload.order_details;
  if (!details || typeof details !== "object") return null;

  return {
    ...details,
    completed_at: details.completed_at ?? payload.completed_at ?? order.updated_at,
    order: {
      ...(details.order || {}),
      status: "Completed",
      updated_at: order.updated_at,
    },
  };
};

const createCompletedNotificationJob = async (client, orderId, payload) => {
  const result = await client.query(
    `INSERT INTO order_jobs (order_id, payload, routing_key)
     VALUES ($1, $2, $3) RETURNING *`,
    [orderId, payload, NOTIFICATION_ROUTING_KEYS.COMPLETED]
  );
  return result.rows[0];
};

const publishStatusChanged = async (order) => {
  const redis = getRedisClient();
  if (!redis) {
    throw new Error("Redis client unavailable");
  }

  const statusData = {
    order_id: order.order_id,
    status: order.status,
    updated_at: order.updated_at,
  };

  await redis.publish(
    SOCKET_EVENTS_CHANNEL,
    JSON.stringify({
      room: `order:${order.order_id}`,
      event: "order.status_changed",
      data: statusData,
    })
  );

  await redis.publish(
    SOCKET_EVENTS_CHANNEL,
    JSON.stringify({
      room: `order:${order.order_id}`,
      event: "orderCompleted",
      data: { ...statusData, completed_at: order.updated_at },
    })
  );
};

const handleFailure = (channel, msg, job, error) =>
  retryOrDeadLetter({
    channel,
    msg,
    job,
    error,
    maxAttempts: MAX_ATTEMPTS,
    retryQueue: RETRY_QUEUE_NAME,
    label: "order.completed",
  });

export const handleOrderCompletedMessage = async (channel, msg) => {
  let envelope;

  try {
    envelope = JSON.parse(msg.content.toString());
  } catch (error) {
    logger.error(
      "❌ order.completed message is not valid JSON; sending to DLQ",
      error
    );
    channel.nack(msg, false, false);
    return;
  }

  const eventId = envelope?.event_id;
  const orderId = envelope?.order_id;

  if (!eventId || !orderId) {
    logger.error(
      "❌ order.completed message missing event_id or order_id; sending to DLQ",
      envelope
    );
    channel.nack(msg, false, false);
    return;
  }

  const job = await claimJob(eventId);

  if (!job) {
    logger.info(
      `↩️ Skipping order.completed event ${eventId}: already processing/completed or unknown`
    );
    channel.ack(msg);
    return;
  }

  const resolvedOrderId = Number(job.order_id ?? orderId);
  const payload = job.payload || envelope.payload || {};
  const client = await pool.connect();
  let updatedOrder = null;
  let alreadyTransitioned = false;

  try {
    await client.query("BEGIN");

    const transition = await client.query(
      `UPDATE orders
       SET status = 'Completed', updated_at = NOW()
       WHERE order_id = $1 AND status = 'Delivering'
       RETURNING *`,
      [resolvedOrderId]
    );

    updatedOrder = transition.rows[0] ?? null;

    if (!updatedOrder && job.attempts > 1) {
      const existing = await client.query(
        "SELECT * FROM orders WHERE order_id = $1",
        [resolvedOrderId]
      );
      const order = existing.rows[0];

      if (order?.status === "Completed") {
        updatedOrder = order;
        alreadyTransitioned = true;
      }
    }

    let notificationJob = null;

    if (updatedOrder && !alreadyTransitioned) {
      const notificationPayload = buildCompletedNotificationPayload(
        payload,
        updatedOrder
      );

      if (notificationPayload) {
        notificationJob = await createCompletedNotificationJob(
          client,
          resolvedOrderId,
          notificationPayload
        );
      }
    }

    await client.query("COMMIT");

    if (updatedOrder && !alreadyTransitioned && !notificationJob) {
      try {
        const snapshot = await buildOrderSnapshotForNotification(updatedOrder);
        if (snapshot.ownerEmail || snapshot.customerEmail) {
          notificationJob = await createCompletedNotificationJob(
            pool,
            resolvedOrderId,
            {
              order_id: updatedOrder.order_id,
              restaurant_name: snapshot.restaurant?.restaurant_name,
              customer_name: snapshot.customerName,
              owner_name: snapshot.ownerName,
              owner_email: snapshot.ownerEmail,
              customer_email: snapshot.customerEmail,
              completed_at: payload.completed_at ?? updatedOrder.updated_at,
              order: {
                ...updatedOrder,
                status: "Completed",
                items: snapshot.items,
              },
            }
          );
        }
      } catch (notifyErr) {
        logger.warn(
          `⚠️ Failed to enqueue completed notification for order ${resolvedOrderId}:`,
          notifyErr.message
        );
      }
    }

    if (updatedOrder) {
      await publishStatusChanged(updatedOrder);
      logger.info(
        `✅ order.completed transitioned order ${resolvedOrderId} to Completed (job ${job.id}, notification job ${notificationJob?.id ?? "none"}, retransition ${alreadyTransitioned})`
      );
    } else {
      logger.info(
        `↩️ order.completed skipped for order ${resolvedOrderId}: not in Delivering state (job ${job.id})`
      );
    }

    await markJobCompleted(job.id);
    channel.ack(msg);
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      logger.error(
        "❌ Failed to rollback completed transaction:",
        rollbackError
      );
    }
    logger.error(
      `❌ order.completed failed for order ${resolvedOrderId} (job ${job.id}, attempt ${job.attempts}):`,
      error
    );
    await handleFailure(channel, msg, job, error);
  } finally {
    client.release();
  }
};

let activeChannel = null;
let activeConsumerTag = null;

export const startOrderCompletedWorker = async (existingChannel) => {
  const channel = existingChannel ?? (await getChannel());
  if (!channel) {
    logger.warn(
      "⚠️ RabbitMQ channel unavailable; order.completed worker not started"
    );
    return null;
  }

  if (activeChannel === channel && activeConsumerTag) {
    return activeConsumerTag;
  }

  await channel.prefetch(PREFETCH);

  const { consumerTag } = await channel.consume(QUEUE_NAME, (msg) => {
    if (!msg) return;

    handleOrderCompletedMessage(channel, msg).catch((error) => {
      logger.error("❌ Unhandled order.completed worker error:", error);
      try {
        channel.nack(msg, false, false);
      } catch (nackError) {
        logger.error("❌ Failed to nack message:", nackError);
      }
    });
  });

  activeChannel = channel;
  activeConsumerTag = consumerTag;

  logger.info(`✅ orderCompletedWorker consuming "${QUEUE_NAME}"`);
  return consumerTag;
};

export const stopOrderCompletedWorker = async (consumerTag = activeConsumerTag) => {
  if (!consumerTag) return;

  try {
    if (activeChannel) {
      await activeChannel.cancel(consumerTag);
      logger.info(`🛑 orderCompletedWorker stopped (${consumerTag})`);
    }
  } catch (error) {
    logger.error("❌ Failed to stop orderCompletedWorker:", error);
  } finally {
    if (activeConsumerTag === consumerTag) {
      activeConsumerTag = null;
      activeChannel = null;
    }
  }
};
