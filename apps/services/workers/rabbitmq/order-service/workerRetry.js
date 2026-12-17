import pool from "../../config/dbInit.js";
import logger from "../../config/loggerInit.js";

/**
 * Persists failure state on `order_jobs` and routes the message either to
 * the per-queue TTL retry queue (non-blocking) or to the DLQ on exhaustion.
 */
export const retryOrDeadLetter = async ({
  channel,
  msg,
  job,
  error,
  maxAttempts,
  retryQueue,
  label,
}) => {
  const attempts = job.attempts;
  const exhausted = attempts >= maxAttempts;

  await pool.query(
    `UPDATE order_jobs
     SET status = $2, last_error = $3, updated_at = NOW()
     WHERE id = $1`,
    [job.id, exhausted ? "failed" : "published", String(error?.message || error)]
  );

  if (exhausted) {
    logger.error(
      `☠️ ${label} exhausted ${attempts} attempts for job ${job.id}; sending to DLQ`
    );
    channel.nack(msg, false, false);
    return;
  }

  logger.warn(
    `🔁 ${label} attempt ${attempts}/${maxAttempts} failed for job ${job.id}; queueing retry`
  );

  if (retryQueue && typeof channel.sendToQueue === "function") {
    channel.sendToQueue(retryQueue, msg.content, {
      persistent: true,
      contentType: "application/json",
      messageId: job.event_id,
    });
    channel.ack(msg);
    return;
  }

  channel.nack(msg, false, true);
};
