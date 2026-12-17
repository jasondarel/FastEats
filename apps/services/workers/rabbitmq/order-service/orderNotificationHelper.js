import axios from "axios";
import pool from "../../config/dbInit.js";
import logger from "../../config/loggerInit.js";

const INTERNAL_HTTP_TIMEOUT_MS = Number(
  process.env.INTERNAL_HTTP_TIMEOUT_MS || 3000
);

const getUserServiceBaseUrl = () => {
  if (process.env.USER_SERVICE_URL) {
    return process.env.USER_SERVICE_URL.replace(/\/+$/, "");
  }
  if (process.env.GLOBAL_SERVICE_URL) {
    return `${process.env.GLOBAL_SERVICE_URL.replace(/\/+$/, "")}/user`;
  }
  return "http://localhost:5002";
};

const fetchUserBestEffort = async (userId) => {
  if (!userId) return null;
  const apiKey = process.env.INTERNAL_API_KEY;
  if (!apiKey) return null;

  try {
    const res = await axios.get(`${getUserServiceBaseUrl()}/user/${userId}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      timeout: INTERNAL_HTTP_TIMEOUT_MS,
    });
    return res.data?.user ?? null;
  } catch (error) {
    logger.warn(
      `⚠️ Best-effort user lookup failed for user ${userId}: ${error.message}`
    );
    return null;
  }
};

/**
 * Builds notification data from the order snapshot in Postgres plus best-effort
 * user/owner email lookups, avoiding synchronous HTTP fan-out on API/webhook paths.
 */
export const buildOrderSnapshotForNotification = async (order) => {
  const [itemsResult, owner, customer] = await Promise.all([
    pool.query("SELECT * FROM order_items WHERE order_id = $1", [order.order_id]),
    fetchUserBestEffort(order.seller_id),
    fetchUserBestEffort(order.user_id),
  ]);

  return {
    ...order,
    items: itemsResult.rows || [],
    restaurant: {
      restaurant_id: order.restaurant_id,
      restaurant_name: order.restaurant_name,
      restaurant_address: order.restaurant_address,
      owner_id: order.seller_id,
    },
    ownerName: owner?.name ?? null,
    ownerEmail: owner?.email ?? null,
    customerName: customer?.name ?? null,
    customerEmail: customer?.email ?? null,
  };
};
