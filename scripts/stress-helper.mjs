import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import Redis from "ioredis";
import jwt from "jsonwebtoken";

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const loadEnvFiles = () => {
  const candidates = [
    process.env.STRESS_ENV_FILE,
    path.join(ROOT_DIR, ".env"),
    path.join(ROOT_DIR, "apps", "services", "order-service", ".env.dev"),
  ].filter(Boolean);

  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath, override: false });
    }
  }
};

loadEnvFiles();

const GATEWAY_URL = (process.env.GATEWAY_URL || "http://localhost:5000").replace(
  /\/+$/,
  ""
);
const MOCK_MIDTRANS_URL = (
  process.env.MOCK_MIDTRANS_URL ||
  `http://localhost:${process.env.MOCK_MIDTRANS_PORT || 4090}`
).replace(/\/+$/, "");

const DATABASE_URL =
  process.env.DATABASE_URL ||
  `postgresql://${process.env.DB_USER || "postgres"}:${process.env.DB_PASSWORD || "postgres"}@${process.env.DB_HOST || "127.0.0.1"}:${process.env.DB_PORT || "5432"}/${process.env.DB_NAME || "fasteats"}`;

const REDIS_HOST = process.env.REDIS_HOST || "127.0.0.1";
const REDIS_PORT = Number(process.env.REDIS_PORT || 6381);

const parseArgs = (argv) => {
  const [command = "preflight", ...rest] = argv;
  const flags = {};

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) continue;
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      flags[token.slice(2, eqIndex)] = token.slice(eqIndex + 1);
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }

  return { command, flags };
};

const formatError = (error) => {
  if (!error) return "Unknown error";
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.map((e) => e.message || e.code || String(e)).join("; ");
  }
  return error.message || error.code || String(error);
};

const fetchJson = async (url, timeoutMs = 5000) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  } catch (error) {
    return { ok: false, status: 0, error: error.message };
  }
};

const detectK6Runner = () => {
  try {
    const binary = execFileSync("k6", ["version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { mode: "native", detail: binary };
  } catch {
    try {
      execFileSync("docker", ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return {
        mode: "docker",
        detail: "native k6 not found; Docker available for grafana/k6",
      };
    } catch {
      return {
        mode: "missing",
        detail: "neither k6 nor docker found on PATH",
      };
    }
  }
};

const createServicePool = (serviceName, overrideEnvVar) => {
  if (process.env[overrideEnvVar]) {
    return new Pool({ connectionString: process.env[overrideEnvVar] });
  }

  const envSuffix = process.env.NODE_ENV === "production" ? "prod" : "dev";
  const serviceEnvPath = path.join(
    ROOT_DIR,
    "apps",
    "services",
    serviceName,
    `.env.${envSuffix}`
  );

  if (fs.existsSync(serviceEnvPath)) {
    const parsed = dotenv.parse(fs.readFileSync(serviceEnvPath));
    if (parsed.DATABASE_URL) {
      return new Pool({ connectionString: parsed.DATABASE_URL });
    }
    if (parsed.DB_NAME) {
      const user = parsed.DB_USER || process.env.DB_USER || "postgres";
      const pass = parsed.DB_PASSWORD || process.env.DB_PASSWORD || "postgres";
      const host = parsed.DB_HOST || process.env.DB_HOST || "127.0.0.1";
      const port = parsed.DB_PORT || process.env.DB_PORT || "5432";
      return new Pool({
        connectionString: `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}/${parsed.DB_NAME}`,
      });
    }
  }

  return new Pool({ connectionString: DATABASE_URL });
};

const createRedisClient = () => {
  const client = new Redis({
    host: REDIS_HOST,
    port: REDIS_PORT,
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    retryStrategy: () => null,
  });
  client.on("error", () => {});
  return client;
};

const resolveMenuAndUsers = async (restaurantPool, userPool) => {
  const requestedMenuId = process.env.STRESS_MENU_ID
    ? Number.parseInt(process.env.STRESS_MENU_ID, 10)
    : null;

  const menuQuery = requestedMenuId
    ? await restaurantPool.query(
        `SELECT m.menu_id, m.menu_name, m.menu_price, m.is_available,
                r.restaurant_id, r.restaurant_name, r.owner_id
         FROM menu_item m
         JOIN restaurants r ON r.restaurant_id = m.restaurant_id
         WHERE m.menu_id = $1
         LIMIT 1`,
        [requestedMenuId]
      )
    : await restaurantPool.query(
        `SELECT m.menu_id, m.menu_name, m.menu_price, m.is_available,
                r.restaurant_id, r.restaurant_name, r.owner_id
         FROM menu_item m
         JOIN restaurants r ON r.restaurant_id = m.restaurant_id
         ORDER BY m.is_available DESC, m.menu_id ASC
         LIMIT 1`
      );

  if (menuQuery.rowCount === 0) {
    throw new Error(
      requestedMenuId
        ? `STRESS_MENU_ID=${requestedMenuId} not found in menu_item/restaurants`
        : "No menu items found in Postgres (seed a restaurant and menu_item first)"
    );
  }

  const fixture = menuQuery.rows[0];
  const sellerId = Number(fixture.owner_id);

  let buyer;
  if (process.env.STRESS_BUYER_ID) {
    const requestedBuyerId = Number.parseInt(process.env.STRESS_BUYER_ID, 10);
    if (requestedBuyerId === sellerId) {
      throw new Error(
        `STRESS_BUYER_ID (${requestedBuyerId}) cannot equal restaurant owner_id (${sellerId})`
      );
    }
    const userRes = await userPool.query(
      "SELECT id, role FROM users WHERE id = $1 LIMIT 1",
      [requestedBuyerId]
    );
    buyer = userRes.rows[0] || { id: requestedBuyerId, role: "user" };
  } else {
    const userRes = await userPool.query(
      `SELECT id, role
       FROM users
       WHERE id <> $1
       ORDER BY (role = 'user') DESC, id ASC
       LIMIT 1`,
      [sellerId]
    );
    if (userRes.rowCount === 0) {
      throw new Error(
        `No user found with id <> ${sellerId} to act as buyer (set STRESS_BUYER_ID or seed a buyer user)`
      );
    }
    buyer = userRes.rows[0];
  }

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error("JWT_SECRET is required to mint BUYER_JWT and SELLER_JWT");
  }

  const buyerJwt = jwt.sign(
    { userId: Number(buyer.id), role: buyer.role || "user" },
    jwtSecret,
    { expiresIn: "2h" }
  );
  const sellerJwt = jwt.sign(
    { userId: sellerId, role: "seller" },
    jwtSecret,
    { expiresIn: "2h" }
  );

  return {
    menuId: Number(fixture.menu_id),
    menuName: fixture.menu_name,
    menuPrice: Number(fixture.menu_price),
    isAvailable: Boolean(fixture.is_available),
    restaurantId: Number(fixture.restaurant_id),
    restaurantName: fixture.restaurant_name,
    sellerId,
    buyerId: Number(buyer.id),
    buyerJwt,
    sellerJwt,
  };
};

const toDockerHostUrl = (rawUrl) =>
  rawUrl.replace(/\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/i, "//host.docker.internal");

const runPreflight = async (flags) => {
  const k6Info = detectK6Runner();
  const [gatewayHealth, orderHealth, mockHealth] = await Promise.all([
    fetchJson(`${GATEWAY_URL}/health`),
    fetchJson(`${GATEWAY_URL}/order/health`),
    fetchJson(`${MOCK_MIDTRANS_URL}/health`),
  ]);

  console.log("=== FastEats Stress Test Preflight ===");
  console.log(`k6 runner        : ${k6Info.mode} (${k6Info.detail})`);
  console.log(
    `API Gateway      : ${gatewayHealth.ok ? "OK" : `DOWN (${gatewayHealth.status || gatewayHealth.error})`} [${GATEWAY_URL}/health]`
  );
  console.log(
    `Order Health     : ${orderHealth.ok ? "OK" : `DOWN (${orderHealth.status || orderHealth.error})`} [${GATEWAY_URL}/order/health]`
  );
  if (orderHealth.ok && orderHealth.body) {
    console.log(`  dbPool         : ${JSON.stringify(orderHealth.body.dbPool)}`);
    console.log(`  orderJobs      : ${JSON.stringify(orderHealth.body.orderJobs)}`);
  }
  console.log(
    `Mock Midtrans    : ${mockHealth.ok ? "OK" : `DOWN (${mockHealth.status || mockHealth.error})`} [${MOCK_MIDTRANS_URL}/health]`
  );
  if (mockHealth.ok && mockHealth.body) {
    console.log(
      `  mock config    : delayMs=${mockHealth.body.delayMs}, failRate=${mockHealth.body.failRate}`
    );
  }

  const orderPool = createServicePool("order-service", "ORDER_DATABASE_URL");
  const restaurantPool = createServicePool(
    "restaurant-service",
    "RESTAURANT_DATABASE_URL"
  );
  const userPool = createServicePool("user-service", "USER_DATABASE_URL");
  const redis = createRedisClient();
  let dbReady = false;
  let redisReady = false;
  let fixturesReady = false;

  try {
    try {
      await Promise.all([
        orderPool.query("SELECT 1"),
        restaurantPool.query("SELECT 1"),
        userPool.query("SELECT 1"),
      ]);
      dbReady = true;
      console.log(`Postgres         : OK (orders, restaurants, users)`);
    } catch (error) {
      console.log(`Postgres         : DOWN (${formatError(error)})`);
    }

    try {
      await redis.connect();
      const pong = await redis.ping();
      redisReady = true;
      console.log(`Redis            : ${pong}`);
    } catch (error) {
      console.log(`Redis            : DOWN (${formatError(error)})`);
    }

    if (dbReady) {
      try {
        const fixtures = await resolveMenuAndUsers(restaurantPool, userPool);
        fixturesReady = true;
        console.log(
          `Fixture menu     : menu_id=${fixtures.menuId} ("${fixtures.menuName}", price=${fixtures.menuPrice}, available=${fixtures.isAvailable})`
        );
        console.log(
          `Fixture actors   : restaurant_id=${fixtures.restaurantId} ("${fixtures.restaurantName}"), sellerId=${fixtures.sellerId}, buyerId=${fixtures.buyerId}`
        );
      } catch (error) {
        console.log(`Fixtures         : ERROR (${formatError(error)})`);
      }
    }

    console.log(
      `Midtrans key     : ${process.env.MIDTRANS_SERVER_KEY ? "present" : "MISSING"}`
    );

    if (!dbReady || !redisReady || !fixturesReady) {
      process.exitCode = 1;
    }
    if (flags["require-gateway"] && (!gatewayHealth.ok || !orderHealth.ok)) {
      process.exitCode = 1;
    }
    if (flags["require-mock"] && !mockHealth.ok) {
      process.exitCode = 1;
    }
  } finally {
    await redis.quit().catch(() => {});
    await Promise.all([
      orderPool.end().catch(() => {}),
      restaurantPool.end().catch(() => {}),
      userPool.end().catch(() => {}),
    ]);
  }
};

const runEnv = async (flags) => {
  const format = String(flags.format || "powershell").toLowerCase();
  const useDockerHost = Boolean(flags["docker-host"]);
  const baseUrl = useDockerHost ? toDockerHostUrl(GATEWAY_URL) : GATEWAY_URL;
  const mockUrl = useDockerHost
    ? toDockerHostUrl(MOCK_MIDTRANS_URL)
    : MOCK_MIDTRANS_URL;

  const restaurantPool = createServicePool(
    "restaurant-service",
    "RESTAURANT_DATABASE_URL"
  );
  const userPool = createServicePool("user-service", "USER_DATABASE_URL");
  try {
    const fixtures = await resolveMenuAndUsers(restaurantPool, userPool);
    const vars = {
      BASE_URL: baseUrl,
      MOCK_MIDTRANS_URL: mockUrl,
      MENU_ID: String(fixtures.menuId),
      BUYER_ID: String(fixtures.buyerId),
      SELLER_ID: String(fixtures.sellerId),
      BUYER_JWT: fixtures.buyerJwt,
      SELLER_JWT: fixtures.sellerJwt,
      MIDTRANS_SERVER_KEY: process.env.MIDTRANS_SERVER_KEY || "",
    };

    if (!vars.MIDTRANS_SERVER_KEY) {
      throw new Error("MIDTRANS_SERVER_KEY is required for signed webhook tests");
    }

    if (format === "json") {
      console.log(JSON.stringify(vars, null, 2));
    } else if (format === "dotenv") {
      for (const [k, v] of Object.entries(vars)) {
        console.log(`${k}=${v}`);
      }
    } else if (format === "bash") {
      for (const [k, v] of Object.entries(vars)) {
        const escaped = v.replace(/'/g, "'\\''");
        console.log(`export ${k}='${escaped}'`);
      }
    } else {
      for (const [k, v] of Object.entries(vars)) {
        const escaped = v.replace(/'/g, "''");
        console.log(`$env:${k} = '${escaped}'`);
      }
    }
  } finally {
    await Promise.all([
      restaurantPool.end().catch(() => {}),
      userPool.end().catch(() => {}),
    ]);
  }
};

const runHealth = async () => {
  const [orderHealth, mockStats] = await Promise.all([
    fetchJson(`${GATEWAY_URL}/order/health`),
    fetchJson(`${MOCK_MIDTRANS_URL}/stats`),
  ]);

  console.log(
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        orderHealth: orderHealth.ok
          ? orderHealth.body
          : { error: orderHealth.error || `HTTP ${orderHealth.status}` },
        mockMidtransStats: mockStats.ok
          ? mockStats.body
          : { error: mockStats.error || `HTTP ${mockStats.status}` },
      },
      null,
      2
    )
  );
};

const runCleanup = async (flags) => {
  const prefix = String(flags.prefix || "stress-");
  const dryRun = Boolean(flags["dry-run"]);
  const since = typeof flags.since === "string" ? new Date(flags.since) : null;

  if (since && Number.isNaN(since.getTime())) {
    throw new Error(`Invalid --since timestamp: ${flags.since}`);
  }

  const pool = createServicePool("order-service", "ORDER_DATABASE_URL");
  const redis = createRedisClient();

  try {
    const params = [`${prefix}%`];
    let whereSql = "WHERE idempotency_key LIKE $1";
    if (since) {
      params.push(since.toISOString());
      whereSql += ` AND created_at >= $${params.length}`;
    }

    const matching = await pool.query(
      `SELECT order_id FROM orders ${whereSql} ORDER BY order_id ASC`,
      params
    );
    const orderIds = matching.rows.map((row) => Number(row.order_id));

    if (orderIds.length === 0) {
      console.log(`No orders found matching prefix "${prefix}".`);
      return;
    }

    if (dryRun) {
      console.log(
        `[dry-run] Would delete ${orderIds.length} orders (prefix="${prefix}") and their order_jobs/order_items/snaps/transactions/Redis keys.`
      );
      return;
    }

    const client = await pool.connect();
    let deletedCounts;
    try {
      await client.query("BEGIN");

      const addOnItemsRes = await client.query(
        `DELETE FROM order_items_adds_on_item
         WHERE category_id IN (
           SELECT c.category_id
           FROM order_items_adds_on_category c
           JOIN order_items oi ON oi.order_item_id = c.order_item_id
           WHERE oi.order_id = ANY($1::int[])
         )`,
        [orderIds]
      );
      const addOnCategoriesRes = await client.query(
        `DELETE FROM order_items_adds_on_category
         WHERE order_item_id IN (
           SELECT order_item_id FROM order_items WHERE order_id = ANY($1::int[])
         )`,
        [orderIds]
      );
      const itemsRes = await client.query(
        "DELETE FROM order_items WHERE order_id = ANY($1::int[])",
        [orderIds]
      );
      const jobsRes = await client.query(
        "DELETE FROM order_jobs WHERE order_id = ANY($1::int[])",
        [orderIds]
      );
      const snapsRes = await client.query(
        "DELETE FROM snaps WHERE order_id = ANY($1::int[])",
        [orderIds]
      );
      const txRes = await client.query(
        "DELETE FROM transactions WHERE order_id = ANY($1::int[])",
        [orderIds]
      );
      const ordersRes = await client.query(
        "DELETE FROM orders WHERE order_id = ANY($1::int[])",
        [orderIds]
      );

      await client.query("COMMIT");
      deletedCounts = {
        orders: ordersRes.rowCount,
        orderItems: itemsRes.rowCount,
        orderItemAddOnCategories: addOnCategoriesRes.rowCount,
        orderItemAddOnItems: addOnItemsRes.rowCount,
        orderJobs: jobsRes.rowCount,
        snaps: snapsRes.rowCount,
        transactions: txRes.rowCount,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    await redis.connect();
    let redisDeleted = 0;
    const keys = orderIds.map((id) => `order:${id}`);
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      redisDeleted += await redis.del(...chunk);
    }

    console.log(
      `Cleanup complete (prefix="${prefix}"):`,
      JSON.stringify({ ...deletedCounts, redisKeysDeleted: redisDeleted })
    );
  } finally {
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
  }
};

const runTriggerExpiry = async (flags) => {
  const prefix = String(flags.prefix || "stress-exp-");
  const mode = String(flags.mode || "both").toLowerCase();
  const ttlSec = Math.max(1, Number(flags["ttl-sec"] || 2));
  const waitSec = Math.max(0, Number(flags["wait-sec"] || 15));

  if (!["redis", "cron", "both"].includes(mode)) {
    throw new Error(`Invalid --mode "${mode}". Use redis, cron, or both.`);
  }

  const pool = createServicePool("order-service", "ORDER_DATABASE_URL");
  const redis = createRedisClient();

  try {
    const candidatesRes = await pool.query(
      `SELECT order_id, status
       FROM orders
       WHERE idempotency_key LIKE $1
         AND status IN ('Waiting', 'Pending')
       ORDER BY order_id ASC`,
      [`${prefix}%`]
    );
    const orderIds = candidatesRes.rows.map((r) => Number(r.order_id));

    if (orderIds.length === 0) {
      console.log(
        `No Waiting/Pending orders found matching prefix "${prefix}".`
      );
      return;
    }

    if (mode === "cron" || mode === "both") {
      await pool.query(
        `UPDATE orders
         SET created_at = NOW() - INTERVAL '31 minutes'
         WHERE order_id = ANY($1::int[])`,
        [orderIds]
      );
    }

    if (mode === "redis" || mode === "both") {
      await redis.connect();
      const pipeline = redis.pipeline();
      for (const id of orderIds) {
        pipeline.set(
          `order:${id}`,
          JSON.stringify({ order_id: id, status: "pending" }),
          "EX",
          ttlSec
        );
      }
      await pipeline.exec();
    }

    console.log(
      `Triggered expiry (${mode}) for ${orderIds.length} orders (prefix="${prefix}", ttlSec=${ttlSec}).`
    );

    if (waitSec > 0) {
      const deadline = Date.now() + waitSec * 1000;
      while (Date.now() <= deadline) {
        const statusRes = await pool.query(
          `SELECT status, COUNT(*)::int AS count
           FROM orders
           WHERE order_id = ANY($1::int[])
           GROUP BY status`,
          [orderIds]
        );
        const counts = Object.fromEntries(
          statusRes.rows.map((r) => [r.status, r.count])
        );
        const remaining =
          Number(counts.Waiting || 0) + Number(counts.Pending || 0);
        if (remaining === 0) {
          console.log(
            `All ${orderIds.length} orders expired cleanly:`,
            JSON.stringify(counts)
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      const finalRes = await pool.query(
        `SELECT status, COUNT(*)::int AS count
         FROM orders
         WHERE order_id = ANY($1::int[])
         GROUP BY status`,
        [orderIds]
      );
      console.log(
        `Expiry status after ${waitSec}s wait:`,
        JSON.stringify(
          Object.fromEntries(finalRes.rows.map((r) => [r.status, r.count]))
        )
      );
    }
  } finally {
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
  }
};

const printHelp = () => {
  console.log(`Usage: node scripts/stress-helper.mjs <command> [options]

Commands:
  preflight       Verify k6 runner, Gateway/Order health, Mock Midtrans, Postgres, Redis, and fixtures
                  Options: --require-gateway  --require-mock
  env             Mint BUYER_JWT / SELLER_JWT and emit k6 environment variables
                  Options: --format powershell|bash|dotenv|json  --docker-host
  health          Print current GET /order/health and Mock Midtrans /stats snapshot
  trigger-expiry  Accelerate expiry on unpaid stress-exp-* orders for Redis TTL / cron testing
                  Options: --prefix <str> (default: stress-exp-)  --mode redis|cron|both  --ttl-sec <n>  --wait-sec <n>
  cleanup         Remove synthetic stress-test orders from Postgres and Redis
                  Options: --prefix <str> (default: stress-)  --since <ISO>  --dry-run
`);
};

const main = async () => {
  const { command, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case "preflight":
    case "prepare":
      await runPreflight(flags);
      break;
    case "env":
      await runEnv(flags);
      break;
    case "health":
      await runHealth();
      break;
    case "trigger-expiry":
      await runTriggerExpiry(flags);
      break;
    case "cleanup":
      await runCleanup(flags);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      printHelp();
      process.exitCode = 1;
  }
};

main().catch((error) => {
  console.error(`stress-helper failed: ${formatError(error)}`);
  process.exit(1);
});
