import envInit from "../../config/envInit.js";
envInit();
import axios from "axios";
import pool from "../../config/dbInit.js";
import logger from "../../config/loggerInit.js";
import {
  getChannel,
  ORDER_QUEUES,
  ORDER_ROUTING_KEYS,
} from "../../config/rabbitMQInit.js";

const MAX_ATTEMPTS = process.env.MIDTRANS_CANCEL_WORKER_MAX_ATTEMPTS
  ? Number(process.env.MIDTRANS_CANCEL_WORKER_MAX_ATTEMPTS)
  : 3;
const RETRY_DELAY_MS = process.env.MIDTRANS_CANCEL_WORKER_RETRY_DELAY_MS
  ? Number(process.env.MIDTRANS_CANCEL_WORKER_RETRY_DELAY_MS)
  : 2000;

const QUEUE_NAME = ORDER_QUEUES.find(
  (queue) => queue.routingKey === ORDER_ROUTING_KEYS.CANCEL_MIDTRANS
).name;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getMidtransApiBaseUrl = () => {
  const configured =
    process.env.MIDTRANS_API_BASE_URL || process.env.MIDTRANS_CHECK_TRANSACTION_URL;
  if (configured) {
    return configured.replace(/\/+$/, "");
  }

  return process.env.IS_PRODUCTION === "true"
    ? "https://api.midtrans.com/v2"
    : "https://api.sandbox.midtrans.com/v2";
};

const getAuthHeader = () => {
  const serverKey = process.env.MIDTRANS_SERVER_KEY;
  if (!serverKey) {
    throw new Error("MIDTRANS_SERVER_KEY configuration missing");
  }
  return `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;
};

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

const fetchMidtransStatus = async (baseUrl, orderId, authHeader) => {
  try {
    const response = await axios.get(`${baseUrl}/${orderId}/status`, {
      headers: {
        Accept: "application/json",
        Authorization: authHeader,
      },
      timeout: 10000,
    });
    return response.data;
  } catch (error) {
    logger.warn(
      `⚠️ Could not fetch Midtrans status for order ${orderId} after 412:`,
      error?.response?.data || error.message
    );
    return null;
  }
};

const cancelMidtransTransaction = async (orderId) => {
  const baseUrl = getMidtransApiBaseUrl();
  const authHeader = getAuthHeader();

  try {
    const response = await axios.post(
      `${baseUrl}/${orderId}/cancel`,
      {},
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: authHeader,
        },
        timeout: 10000,
      }
    );

    const statusCode = String(response.data?.status_code ?? response.status);
    if (!["200", "201", "404", "412"].includes(statusCode)) {
      throw new Error(
        `Midtrans cancel returned status_code ${statusCode}: ${response.data?.status_message || "unexpected response"}`
      );
    }

    return { statusCode, data: response.data };
  } catch (error) {
    const httpStatus = error?.response?.status;
    const midtransStatusCode = error?.response?.data?.status_code
      ? String(error.response.data.status_code)
      : httpStatus
        ? String(httpStatus)
        : null;

    if (midtransStatusCode === "404" || midtransStatusCode === "412") {
      return {
        statusCode: midtransStatusCode,
        data: error.response?.data ?? null,
      };
    }

    throw error;
  }
};

const handleFailure = async (channel, msg, job, error) => {
  const attempts = job.attempts;
  const exhausted = attempts >= MAX_ATTEMPTS;

  await pool.query(
    `UPDATE order_jobs
     SET status = $2, last_error = $3, updated_at = NOW()
     WHERE id = $1`,
    [job.id, exhausted ? "failed" : "published", String(error?.message || error)]
  );

  if (exhausted) {
    logger.error(
      `☠️ order.cancel.midtrans exhausted ${attempts} attempts for job ${job.id}; sending to DLQ`
    );
    channel.nack(msg, false, false);
    return;
  }

  logger.warn(
    `🔁 order.cancel.midtrans attempt ${attempts}/${MAX_ATTEMPTS} failed for job ${job.id}; retrying`
  );
  await sleep(RETRY_DELAY_MS);
  channel.nack(msg, false, true);
};

export const handleMidtransCancelMessage = async (channel, msg) => {
  let envelope;

  try {
    envelope = JSON.parse(msg.content.toString());
  } catch (error) {
    logger.error(
      "❌ order.cancel.midtrans message is not valid JSON; sending to DLQ",
      error
    );
    channel.nack(msg, false, false);
    return;
  }

  const eventId = envelope?.event_id;
  const orderId = envelope?.order_id;

  if (!eventId || !orderId) {
    logger.error(
      "❌ order.cancel.midtrans message missing event_id or order_id; sending to DLQ",
      envelope
    );
    channel.nack(msg, false, false);
    return;
  }

  const job = await claimJob(eventId);

  if (!job) {
    logger.info(
      `↩️ Skipping order.cancel.midtrans event ${eventId}: already processing/completed or unknown`
    );
    channel.ack(msg);
    return;
  }

  const resolvedOrderId = Number(job.order_id ?? orderId);

  try {
    const result = await cancelMidtransTransaction(resolvedOrderId);

    if (result.statusCode === "404") {
      logger.info(
        `ℹ️ Midtrans transaction not found for cancelled order ${resolvedOrderId} (likely Waiting without payment method); marking job ${job.id} completed`
      );
    } else if (result.statusCode === "412") {
      const baseUrl = getMidtransApiBaseUrl();
      const authHeader = getAuthHeader();
      const statusData = await fetchMidtransStatus(baseUrl, resolvedOrderId, authHeader);
      const txStatus = statusData?.transaction_status ?? "unknown";

      if (txStatus === "settlement" || txStatus === "capture") {
        logger.error(
          `🚨 Midtrans reports "${txStatus}" for locally Cancelled order ${resolvedOrderId} (job ${job.id}) — manual refund review required`
        );
      } else {
        logger.info(
          `ℹ️ Midtrans transaction for order ${resolvedOrderId} already in terminal/unmodifiable state (${txStatus}); marking job ${job.id} completed`
        );
      }
    } else {
      logger.info(
        `✅ Midtrans transaction cancelled for order ${resolvedOrderId} (status_code: ${result.statusCode}, job ${job.id})`
      );
    }

    await markJobCompleted(job.id);
    channel.ack(msg);
  } catch (error) {
    logger.error(
      `❌ order.cancel.midtrans failed for order ${resolvedOrderId} (job ${job.id}, attempt ${job.attempts}):`,
      error?.response?.data || error
    );
    await handleFailure(channel, msg, job, error);
  }
};

let activeChannel = null;
let activeConsumerTag = null;

export const startMidtransCancelWorker = async (existingChannel) => {
  const channel = existingChannel ?? (await getChannel());
  if (!channel) {
    logger.warn(
      "⚠️ RabbitMQ channel unavailable; order.cancel.midtrans worker not started"
    );
    return null;
  }

  if (activeChannel === channel && activeConsumerTag) {
    return activeConsumerTag;
  }

  await channel.prefetch(1);

  const { consumerTag } = await channel.consume(QUEUE_NAME, (msg) => {
    if (!msg) return;

    handleMidtransCancelMessage(channel, msg).catch((error) => {
      logger.error("❌ Unhandled order.cancel.midtrans worker error:", error);
      try {
        channel.nack(msg, false, false);
      } catch (nackError) {
        logger.error("❌ Failed to nack message:", nackError);
      }
    });
  });

  activeChannel = channel;
  activeConsumerTag = consumerTag;

  logger.info(`✅ midtransCancelWorker consuming "${QUEUE_NAME}"`);
  return consumerTag;
};

export const stopMidtransCancelWorker = async (consumerTag = activeConsumerTag) => {
  if (!consumerTag) return;

  try {
    if (activeChannel) {
      await activeChannel.cancel(consumerTag);
      logger.info(`🛑 midtransCancelWorker stopped (${consumerTag})`);
    }
  } catch (error) {
    logger.error("❌ Failed to stop midtransCancelWorker:", error);
  } finally {
    if (activeConsumerTag === consumerTag) {
      activeConsumerTag = null;
      activeChannel = null;
    }
  }
};
