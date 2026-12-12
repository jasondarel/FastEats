import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import Redis from "ioredis";
import amqp from "amqplib";
import jwt from "jsonwebtoken";

const { Pool } = pg;

const GATEWAY_URL = (process.env.GATEWAY_URL || "http://localhost:5000").replace(/\/+$/, "");
const DATABASE_URL =
  process.env.DATABASE_URL ||
  `postgresql://${process.env.DB_USER || "postgres"}:${process.env.DB_PASSWORD || "postgres"}@${process.env.DB_HOST || "127.0.0.1"}:${process.env.DB_PORT || "5432"}/${process.env.DB_NAME || "fasteats"}`;
const REDIS_HOST = process.env.REDIS_HOST || "127.0.0.1";
const REDIS_PORT = Number(process.env.REDIS_PORT || 6381);
const RABBITMQ_URL = process.env.RABBITMQ_URL || "amqp://guest:guest@127.0.0.1:5673";

const step = async (name, fn) => {
  process.stdout.write(`• ${name}... `);
  const result = await fn();
  console.log("OK");
  return result;
};

const checkGateway = async () => {
  const res = await fetch(`${GATEWAY_URL}/health`);
  assert.equal(res.status, 200, `Expected /health 200, got ${res.status}`);
  const body = await res.json();
  assert.equal(body.status, "OK", `Unexpected gateway health status: ${body.status}`);
  return body;
};

const checkPostgres = async (pool) => {
  const ping = await pool.query("SELECT 1 AS ok");
  assert.equal(ping.rows[0]?.ok, 1);

  const tables = await pool.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN ('orders', 'order_items', 'order_jobs')
  `);
  const found = new Set(tables.rows.map((r) => r.table_name));
  for (const required of ["orders", "order_items", "order_jobs"]) {
    assert.ok(found.has(required), `Missing required Postgres table: ${required}`);
  }
};

const checkRedis = async (redis) => {
  const pong = await redis.ping();
  assert.equal(pong, "PONG");

  const config = await redis.config("GET", "notify-keyspace-events");
  const value = Array.isArray(config) ? config[1] || "" : "";
  assert.ok(
    value.includes("E") && value.includes("x"),
    `Redis notify-keyspace-events must include "Ex" for order expiry, got "${value}"`
  );
};

const checkRabbitMQ = async () => {
  const conn = await amqp.connect(RABBITMQ_URL);
  try {
    const ch = await conn.createChannel();
    await ch.checkExchange("order_exchange");
    await ch.checkQueue("payment_create_queue");
    await ch.checkQueue("order_cancel_midtrans_queue");
    await ch.close();
  } finally {
    await conn.close();
  }
};

const resolveAuthToken = () => {
  if (process.env.SMOKE_JWT) return process.env.SMOKE_JWT;
  if (!process.env.JWT_SECRET) return null;
  const userId = Number(process.env.SMOKE_USER_ID || 1);
  return jwt.sign({ userId, role: "user" }, process.env.JWT_SECRET, { expiresIn: "15m" });
};

const runOrderFlowSmoke = async ({ pool, redis }) => {
  const token = resolveAuthToken();
  const menuId = Number(process.env.SMOKE_MENU_ID || 0);

  if (!token || !menuId) {
    console.log(
      "• Order -> Postgres -> Redis -> Cancel flow... SKIPPED (set SMOKE_MENU_ID and SMOKE_JWT or JWT_SECRET to enable)"
    );
    return;
  }

  let createdOrderId = null;
  const idempotencyKey = `smoke-${randomUUID()}`;

  try {
    const createRes = await step("POST /order/order via api-gateway", async () => {
      const res = await fetch(`${GATEWAY_URL}/order/order`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          menuId,
          quantity: 1,
          shipping_province: "DKI Jakarta",
          shipping_city: "Jakarta Selatan",
          shipping_district: "Setiabudi",
          shipping_village: "Karet",
          shipping_address: "Smoke Test Street 1",
          shipping_phone: "081234567890",
          shipping_name: "Smoke Tester",
          orderType: "CHECKOUT",
        }),
      });
      const json = await res.json();
      assert.equal(res.status, 202, `Expected 202 from POST /order/order, got ${res.status}: ${JSON.stringify(json)}`);
      assert.ok(json.order?.order_id, "Missing order_id in response");
      createdOrderId = json.order.order_id;
      return json;
    });

    await step(`Verify Postgres order #${createdOrderId} and outbox job`, async () => {
      const orderRow = await pool.query("SELECT order_id, status FROM orders WHERE order_id = $1", [
        createdOrderId,
      ]);
      assert.equal(orderRow.rowCount, 1);

      const jobRow = await pool.query(
        "SELECT id, routing_key FROM order_jobs WHERE order_id = $1 AND routing_key = 'payment.create'",
        [createdOrderId]
      );
      assert.ok(jobRow.rowCount >= 1, "Expected payment.create job in order_jobs");
    });

    await step(`Verify Redis TTL key order:${createdOrderId}`, async () => {
      const ttl = await redis.ttl(`order:${createdOrderId}`);
      assert.ok(ttl > 0, `Expected positive TTL for order:${createdOrderId}, got ${ttl}`);
    });

    await step(`PATCH /order/cancel-order/${createdOrderId} via api-gateway`, async () => {
      const res = await fetch(`${GATEWAY_URL}/order/cancel-order/${createdOrderId}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      assert.equal(res.status, 200, `Expected 200 on cancel, got ${res.status}: ${JSON.stringify(json)}`);
    });

    await step(`Verify Postgres Cancelled status, cancel job, and Redis cleanup`, async () => {
      const orderRow = await pool.query("SELECT status FROM orders WHERE order_id = $1", [
        createdOrderId,
      ]);
      assert.equal(orderRow.rows[0]?.status, "Cancelled");

      const ttl = await redis.ttl(`order:${createdOrderId}`);
      assert.equal(ttl, -2, `Expected order:${createdOrderId} to be deleted from Redis`);

      const cancelJob = await pool.query(
        "SELECT id FROM order_jobs WHERE order_id = $1 AND routing_key = 'order.cancel.midtrans'",
        [createdOrderId]
      );
      assert.ok(cancelJob.rowCount >= 1, "Expected order.cancel.midtrans job in order_jobs");
    });

    return createRes;
  } finally {
    if (createdOrderId) {
      await pool.query("DELETE FROM order_jobs WHERE order_id = $1", [createdOrderId]).catch(() => {});
      await pool.query("DELETE FROM order_items WHERE order_id = $1", [createdOrderId]).catch(() => {});
      await pool.query("DELETE FROM orders WHERE order_id = $1", [createdOrderId]).catch(() => {});
      await redis.del(`order:${createdOrderId}`).catch(() => {});
    }
  }
};

const main = async () => {
  console.log(`Running FastEats integration smoke test against ${GATEWAY_URL}`);
  const pool = new Pool({ connectionString: DATABASE_URL });
  const redis = new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: true, maxRetriesPerRequest: 1 });

  try {
    await step("API Gateway /health", checkGateway);
    await step("Postgres connection & core order tables", () => checkPostgres(pool));
    await step("Redis connection & Ex keyspace notifications", async () => {
      await redis.connect();
      await checkRedis(redis);
    });
    await step("RabbitMQ order_exchange & worker queues", checkRabbitMQ);
    await runOrderFlowSmoke({ pool, redis });
    console.log("\nSmoke test passed.");
  } finally {
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
  }
};

main().catch((err) => {
  console.error(`\nSmoke test failed: ${err.message}`);
  process.exit(1);
});
