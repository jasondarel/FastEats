import test, { after, before, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Duplex } from "node:stream";
import http from "node:http";

import jwt from "jsonwebtoken";

const injectRequest = (app, { method = "GET", url = "/", headers = {}, body = null }) =>
  new Promise((resolve, reject) => {
    const rawBody =
      body === null || body === undefined
        ? null
        : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));

    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, cb) {
        cb();
      },
    });
    socket.remoteAddress = "127.0.0.1";

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    if (rawBody) {
      req.headers["content-length"] = String(rawBody.length);
      if (!req.headers["content-type"]) {
        req.headers["content-type"] = "application/json";
      }
    }

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.write = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve({ status: res.statusCode, headers: res.getHeaders(), text, json });
      return res;
    };

    res.on("error", reject);
    app.handle(req, res, reject);

    if (rawBody) req.push(rawBody);
    req.push(null);
  });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serviceRoot, "../../..");
const toServiceUrl = (rel) => pathToFileURL(path.join(serviceRoot, rel)).href;
const sharedApiUrl = pathToFileURL(
  path.join(serviceRoot, "../packages/shared/apiService.js")
).href;
const axiosUrl = pathToFileURL(path.join(repoRoot, "node_modules/axios/index.js")).href;

const state = {
  nextOrderId: 100,
  orders: new Map(),
  orderItems: [],
  jobs: [],
  transactions: [],
  redisStore: new Map(),
  redisDeleted: [],
  redisPublished: [],
};

const resetState = () => {
  state.nextOrderId = 100;
  state.orders.clear();
  state.orderItems = [];
  state.jobs = [];
  state.transactions = [];
  state.redisStore.clear();
  state.redisDeleted = [];
  state.redisPublished = [];
};

const makeClient = () => ({
  async query(sql, params = []) {
    const norm = sql.replace(/\s+/g, " ").trim();

    if (norm === "BEGIN" || norm === "COMMIT" || norm === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("SELECT * FROM orders WHERE idempotency_key = $1 AND user_id = $2")) {
      const found = [...state.orders.values()].find(
        (o) => o.idempotency_key === params[0] && o.user_id === Number(params[1])
      );
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("SELECT * FROM order_items WHERE order_id = $1")) {
      const items = state.orderItems.filter((i) => i.order_id === Number(params[0]));
      return { rows: items, rowCount: items.length };
    }

    if (norm.startsWith("INSERT INTO orders")) {
      const orderId = ++state.nextOrderId;
      const order = {
        order_id: orderId,
        user_id: Number(params[0]),
        restaurant_id: Number(params[1]),
        item_quantity: Number(params[2]),
        order_type: params[3],
        restaurant_name: params[4],
        seller_id: Number(params[10]),
        idempotency_key: params[12] ?? null,
        status: "Waiting",
        updated_at: "2026-12-12T10:00:00.000Z",
      };
      state.orders.set(orderId, order);
      return { rows: [{ ...order }], rowCount: 1 };
    }

    if (norm.startsWith("INSERT INTO order_items")) {
      const item = {
        order_item_id: state.orderItems.length + 1,
        order_id: Number(params[0]),
        menu_id: Number(params[1]),
        item_quantity: Number(params[2]),
        menu_name: params[3],
        menu_price: params[5],
      };
      state.orderItems.push(item);
      return { rows: [item], rowCount: 1 };
    }

    if (norm.startsWith("SELECT * FROM orders WHERE order_id = $1")) {
      const order = state.orders.get(Number(params[0]));
      return order ? { rows: [{ ...order }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("SELECT o.*, COALESCE")) {
      const order = state.orders.get(Number(params[0]));
      if (!order) return { rows: [], rowCount: 0 };
      const items = state.orderItems.filter((i) => i.order_id === order.order_id);
      return { rows: [{ ...order, items }], rowCount: 1 };
    }

    if (norm.startsWith("SELECT status FROM orders WHERE order_id = $1 FOR UPDATE")) {
      const order = state.orders.get(Number(params[0]));
      return order ? { rows: [{ status: order.status }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("UPDATE orders SET status = 'Cancelled', updated_at = NOW() WHERE order_id = $1 AND status IN ('Waiting', 'Pending') RETURNING *")) {
      const order = state.orders.get(Number(params[0]));
      if (!order || !["Waiting", "Pending"].includes(order.status)) {
        return { rows: [], rowCount: 0 };
      }
      order.status = "Cancelled";
      order.updated_at = "2026-12-12T10:05:00.000Z";
      return { rows: [{ ...order }], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE orders SET status = 'Pending', updated_at = NOW() WHERE order_id = $1 AND status = 'Waiting' RETURNING *")) {
      const order = state.orders.get(Number(params[0]));
      if (!order || order.status !== "Waiting") {
        return { rows: [], rowCount: 0 };
      }
      order.status = "Pending";
      order.updated_at = "2026-12-12T10:01:00.000Z";
      return { rows: [{ ...order }], rowCount: 1 };
    }

    if (norm.startsWith("SELECT * FROM transactions WHERE order_id = $1")) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("INSERT INTO transactions")) {
      const tx = { transaction_id: state.transactions.length + 1, order_id: params[0] };
      state.transactions.push(tx);
      return { rows: [tx], rowCount: 1 };
    }

    if (norm.startsWith("INSERT INTO order_jobs")) {
      const job = {
        id: state.jobs.length + 1,
        order_id: Number(params[0]),
        payload: params[1],
        routing_key: params[2],
        status: "pending",
      };
      state.jobs.push(job);
      return { rows: [job], rowCount: 1 };
    }

    if (norm.startsWith("SELECT COUNT(*)::int AS total_orders")) {
      const sellerId = Number(params[0]);
      const matching = [...state.orders.values()].filter((o) => {
        if (o.seller_id !== sellerId) return false;
        const ts = new Date(
          norm.includes("o.updated_at") ? o.updated_at : o.created_at
        ).getTime();
        if (params[1] && ts < new Date(params[1]).getTime()) return false;
        if (params[2] && ts >= new Date(params[2]).getTime()) return false;
        return true;
      });
      const countStatus = (s) => matching.filter((o) => o.status === s).length;
      const paid = matching.filter(
        (o) => !["Waiting", "Pending", "Cancelled"].includes(o.status)
      );
      const netRevenue = paid.reduce((sum, o) => {
        const tx = state.transactions.find((t) => t.order_id === o.order_id);
        return sum + Number(tx?.transaction_net || 0);
      }, 0);
      return {
        rows: [
          {
            total_orders: matching.length,
            waiting: countStatus("Waiting"),
            pending: countStatus("Pending"),
            preparing: countStatus("Preparing"),
            delivering: countStatus("Delivering"),
            completed: countStatus("Completed"),
            cancelled: countStatus("Cancelled"),
            active_orders: countStatus("Preparing") + countStatus("Delivering"),
            paid_orders: paid.length,
            total_items_sold: paid.reduce(
              (sum, o) => sum + Number(o.item_quantity || 0),
              0
            ),
            net_revenue: netRevenue,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.startsWith("SELECT COUNT(*) FILTER (WHERE status = 'Waiting')::int AS waiting")) {
      const sellerId = Number(params[0]);
      const sellerOrders = [...state.orders.values()].filter(
        (o) => o.seller_id === sellerId
      );
      const countStatus = (s) => sellerOrders.filter((o) => o.status === s).length;
      return {
        rows: [
          {
            waiting: countStatus("Waiting"),
            pending: countStatus("Pending"),
            preparing: countStatus("Preparing"),
            delivering: countStatus("Delivering"),
            active_total: countStatus("Preparing") + countStatus("Delivering"),
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.startsWith("SELECT o.order_id, o.status, o.order_type, o.item_quantity")) {
      const sellerId = Number(params[0]);
      const limit = Number(params[params.length - 1] || 10);
      let rows = [...state.orders.values()].filter((o) => o.seller_id === sellerId);
      if (norm.includes("o.status IN ('Preparing', 'Delivering')")) {
        rows = rows.filter((o) => ["Preparing", "Delivering"].includes(o.status));
      } else if (norm.includes("o.status = $")) {
        const statusParam = params[params.length - 2];
        rows = rows.filter((o) => o.status === statusParam);
      }
      rows = rows.slice(0, limit).map((o) => ({
        order_id: o.order_id,
        status: o.status,
        order_type: o.order_type || "CART",
        item_quantity: o.item_quantity || 1,
        created_at: o.created_at || "2026-12-14T10:00:00.000Z",
        updated_at: o.updated_at || "2026-12-14T10:00:00.000Z",
        net_amount: 0,
        items: state.orderItems.filter((i) => i.order_id === o.order_id),
      }));
      return { rows, rowCount: rows.length };
    }

    throw new Error(`Unexpected SQL in mock: ${norm}`);
  },
  release() {},
});

const mockPool = {
  async query(sql, params) {
    return makeClient().query(sql, params);
  },
  async connect() {
    return makeClient();
  },
};

const mockRedisClient = {
  async set(key, value, mode, ttl) {
    state.redisStore.set(key, { value, mode, ttl });
    return "OK";
  },
  async del(key) {
    state.redisDeleted.push(key);
    state.redisStore.delete(key);
    return 1;
  },
  async publish(channel, message) {
    state.redisPublished.push({ channel, message: JSON.parse(message) });
    return 1;
  },
};

process.env.JWT_SECRET = "test-jwt-secret";
process.env.MIDTRANS_SERVER_KEY = "test-midtrans-key";
process.env.INTERNAL_API_KEY = "test-internal-key";
process.env.GLOBAL_SERVICE_URL = "http://mock-gateway.local";

await mock.module(toServiceUrl("src/config/envInit.js"), { exports: { default: () => {} } });
await mock.module(toServiceUrl("src/config/loggerInit.js"), {
  exports: { default: { info() {}, warn() {}, error() {} } },
});
await mock.module(toServiceUrl("src/config/dbInit.js"), {
  exports: {
    default: mockPool,
    createDatabase: async () => {},
    testDatabase: async () => {},
  },
});
await mock.module(toServiceUrl("src/config/redisInit.js"), {
  exports: { redisInit: async () => {}, getRedisClient: () => mockRedisClient },
});
await mock.module(toServiceUrl("src/config/rabbitMQInit.js"), {
  exports: {
    COMPLETED_ORDER_ROUTING_KEY: "completed_order",
    ORDER_COMPLETED_ROUTING_KEY: "order.completed",
    ORDER_DELIVERING_ROUTING_KEY: "order.delivering",
    ORDER_CANCEL_MIDTRANS_ROUTING_KEY: "order.cancel.midtrans",
    PAYMENT_CREATE_ROUTING_KEY: "payment.create",
    PAYMENT_SETTLED_ROUTING_KEY: "order.payment.settled",
    PREPARING_ORDER_ROUTING_KEY: "preparing_order",
  },
});
await mock.module(sharedApiUrl, {
  exports: {
    getMenuInformation: async () => ({ menu: { menu_id: 1 } }),
    getRestaurantInformation: async (_url, restaurantId) => ({
      restaurant: { restaurant_id: Number(restaurantId), owner_id: 99 },
    }),
    getUserInformation: async (_url, userId) => ({
      user: { user_id: Number(userId), name: "Test Customer", email: "cust@test.dev" },
    }),
  },
});
await mock.module(axiosUrl, {
  exports: {
    default: {
      async get(url) {
        if (url.includes("/restaurant/menu-by-Id/")) {
          return {
            data: {
              menu: {
                menu_id: 10,
                restaurant_id: 50,
                menu_name: "Nasi Goreng",
                menu_description: "Special",
                menu_price: 25000,
                menu_image: "img.png",
                menu_category: "Main",
              },
            },
          };
        }
        if (url.includes("/restaurant/restaurant/")) {
          return {
            data: {
              restaurant: {
                restaurant_id: 50,
                owner_id: 99,
                restaurant_name: "Warung Test",
                restaurant_province: "DKI",
                restaurant_city: "Jakarta",
                restaurant_district: "Menteng",
                restaurant_village: "Gondangdia",
                restaurant_address: "Jl. Test 1",
                restaurant_image: "resto.png",
              },
            },
          };
        }
        throw new Error(`Unexpected axios.get: ${url}`);
      },
      async post() {
        throw new Error("Unexpected axios.post");
      },
    },
  },
});

const { createApp } = await import(toServiceUrl("src/app.js"));

const app = createApp();

const makeToken = (userId, role = "customer") =>
  jwt.sign({ userId, role }, process.env.JWT_SECRET, { expiresIn: "1h" });

const signMidtrans = (orderId, statusCode, grossAmount) =>
  crypto
    .createHash("sha512")
    .update(`${orderId}${statusCode}${grossAmount}${process.env.MIDTRANS_SERVER_KEY}`)
    .digest("hex");

beforeEach(() => {
  resetState();
});

test("REST authMiddleware rejects missing (401) and invalid (403) tokens", async () => {
  const resNoAuth = await injectRequest(app, { method: "PATCH", url: "/cancel-order/1" });
  assert.equal(resNoAuth.status, 401);

  const resBadAuth = await injectRequest(app, {
    method: "PATCH",
    url: "/cancel-order/1",
    headers: { Authorization: "Bearer invalid-token" },
  });
  assert.equal(resBadAuth.status, 403);
});

test("POST /order creates order, queues payment.create, arms Redis TTL, and honors Idempotency-Key", async () => {
  const token = makeToken(7);
  const body = {
    menuId: 10,
    quantity: 2,
    shipping_province: "DKI",
    shipping_city: "Jakarta",
    shipping_district: "Menteng",
    shipping_village: "Gondangdia",
    shipping_address: "Jl. Test 1",
    shipping_phone: "08123456789",
    shipping_name: "Budi",
  };

  const res1 = await injectRequest(app, {
    method: "POST",
    url: "/order",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "idem-order-1",
    },
    body,
  });

  assert.equal(res1.status, 202);
  assert.equal(res1.json.order.order_id, 101);
  assert.equal(state.jobs.length, 1);
  assert.equal(state.jobs[0].routing_key, "payment.create");
  assert.equal(state.redisStore.get("order:101").ttl, 1800);

  const res2 = await injectRequest(app, {
    method: "POST",
    url: "/order",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "idem-order-1",
    },
    body,
  });

  assert.equal(res2.status, 200);
  assert.equal(res2.json.order.order_id, 101);
  assert.equal(res2.json.order.idempotent, true);
  assert.equal(state.jobs.length, 1);
});

test("PATCH /cancel-order/:order_id enforces ownership/status and cancels Pending order with outbox + Redis event", async () => {
  state.orders.set(201, { order_id: 201, user_id: 7, status: "Pending" });
  state.redisStore.set("order:201", { value: "{}", ttl: 1800 });

  const otherRes = await injectRequest(app, {
    method: "PATCH",
    url: "/cancel-order/201",
    headers: { Authorization: `Bearer ${makeToken(8)}` },
  });
  assert.equal(otherRes.status, 403);

  const okRes = await injectRequest(app, {
    method: "PATCH",
    url: "/cancel-order/201",
    headers: { Authorization: `Bearer ${makeToken(7)}` },
  });
  assert.equal(okRes.status, 200);
  assert.equal(state.orders.get(201).status, "Cancelled");
  assert.deepEqual(state.redisDeleted, ["order:201"]);
  assert.equal(state.jobs[0].routing_key, "order.cancel.midtrans");
  assert.equal(state.redisPublished[0].message.event, "order.status_changed");
  assert.equal(state.redisPublished[0].message.data.status, "Cancelled");

  const dupRes = await injectRequest(app, {
    method: "PATCH",
    url: "/cancel-order/201",
    headers: { Authorization: `Bearer ${makeToken(7)}` },
  });
  assert.equal(dupRes.status, 400);
});

test("PATCH /deliver-order and /complete-order enforce roles and queue transitions (202)", async () => {
  state.orders.set(301, { order_id: 301, user_id: 7, restaurant_id: 50, status: "Preparing" });

  const badSeller = await injectRequest(app, {
    method: "PATCH",
    url: "/deliver-order/301",
    headers: { Authorization: `Bearer ${makeToken(7)}` },
  });
  assert.equal(badSeller.status, 403);

  const okSeller = await injectRequest(app, {
    method: "PATCH",
    url: "/deliver-order/301",
    headers: { Authorization: `Bearer ${makeToken(99, "seller")}` },
  });
  assert.equal(okSeller.status, 202);
  assert.equal(state.jobs[0].routing_key, "order.delivering");

  state.orders.get(301).status = "Delivering";
  const okBuyer = await injectRequest(app, {
    method: "PATCH",
    url: "/complete-order/301",
    headers: { Authorization: `Bearer ${makeToken(7)}` },
  });
  assert.equal(okBuyer.status, 202);
  assert.equal(state.jobs[1].routing_key, "order.completed");
});

test("POST /pay-order handles signature check, expire/cancel, deny, settlement, and late pending", async () => {
  state.orders.set(401, { order_id: 401, user_id: 7, status: "Pending" });
  state.redisStore.set("order:401", { value: "{}", ttl: 600 });

  const badSig = await injectRequest(app, {
    method: "POST",
    url: "/pay-order",
    body: {
      order_id: "401",
      transaction_status: "expire",
      status_code: "202",
      gross_amount: "50000.00",
      signature_key: "bad",
      custom_field1: "{not-json",
    },
  });
  assert.equal(badSig.status, 403);

  const expireRes = await injectRequest(app, {
    method: "POST",
    url: "/pay-order",
    body: {
      order_id: "401",
      transaction_status: "expire",
      status_code: "202",
      gross_amount: "50000.00",
      signature_key: signMidtrans("401", "202", "50000.00"),
    },
  });
  assert.equal(expireRes.status, 200);
  assert.equal(state.orders.get(401).status, "Cancelled");
  assert.equal(state.jobs.length, 0);
  assert.deepEqual(state.redisDeleted, ["order:401"]);

  const latePending = await injectRequest(app, {
    method: "POST",
    url: "/pay-order",
    body: {
      order_id: "401",
      transaction_status: "pending",
      status_code: "201",
      gross_amount: "50000.00",
      payment_type: "qris",
      signature_key: signMidtrans("401", "201", "50000.00"),
    },
  });
  assert.equal(latePending.status, 200);
  assert.equal(state.orders.get(401).status, "Cancelled");
  assert.equal(state.redisStore.has("order:401"), false);

  state.orders.set(402, { order_id: 402, user_id: 7, restaurant_id: 50, status: "Pending" });
  const settleRes = await injectRequest(app, {
    method: "POST",
    url: "/pay-order",
    body: {
      order_id: "402",
      transaction_status: "settlement",
      status_code: "200",
      gross_amount: "50000.00",
      payment_type: "qris",
      signature_key: signMidtrans("402", "200", "50000.00"),
    },
  });
  assert.equal(settleRes.status, 200);
  assert.equal(state.jobs.length, 1);
  assert.equal(state.jobs[0].routing_key, "order.payment.settled");
});

test("internal seller order-stats and orders endpoints enforce internal_service auth and return live/windowed counts", async () => {
  const sellerToken = jwt.sign({ userId: 77, role: "seller" }, process.env.JWT_SECRET);

  // Non-internal caller is rejected
  const forbidden = await injectRequest(app, {
    method: "GET",
    url: "/internal/seller/77/order-stats",
    headers: { Authorization: `Bearer ${sellerToken}` },
  });
  assert.equal(forbidden.status, 403);

  // Empty seller returns 200 with zero counts (not 404)
  const emptyStats = await injectRequest(app, {
    method: "GET",
    url: "/internal/seller/77/order-stats",
    headers: { Authorization: `Bearer ${process.env.INTERNAL_API_KEY}` },
  });
  assert.equal(emptyStats.status, 200);
  assert.equal(emptyStats.json.stats.totalOrders, 0);
  assert.equal(emptyStats.json.stats.liveQueue.preparing, 0);

  state.orders.set(501, {
    order_id: 501,
    seller_id: 77,
    status: "Preparing",
    item_quantity: 2,
    created_at: "2026-12-14T08:00:00.000Z",
    updated_at: "2026-12-14T08:05:00.000Z",
  });
  state.orders.set(502, {
    order_id: 502,
    seller_id: 77,
    status: "Completed",
    item_quantity: 3,
    created_at: "2026-12-14T09:00:00.000Z",
    updated_at: "2026-12-14T09:30:00.000Z",
  });
  state.transactions.push({ order_id: 501, transaction_net: 40000 });
  state.transactions.push({ order_id: 502, transaction_net: 60000 });

  const statsRes = await injectRequest(app, {
    method: "GET",
    url: "/internal/seller/77/order-stats?startDate=2026-12-14T00:00:00.000Z&endDate=2026-12-15T00:00:00.000Z",
    headers: { Authorization: `Bearer ${process.env.INTERNAL_API_KEY}` },
  });
  assert.equal(statsRes.status, 200);
  assert.equal(statsRes.json.stats.totalOrders, 2);
  assert.equal(statsRes.json.stats.statusBreakdown.preparing, 1);
  assert.equal(statsRes.json.stats.statusBreakdown.completed, 1);
  assert.equal(statsRes.json.stats.totalItemsSold, 5);
  assert.equal(statsRes.json.stats.netRevenue, 100000);
  assert.equal(statsRes.json.stats.liveQueue.preparing, 1);

  const listRes = await injectRequest(app, {
    method: "GET",
    url: "/internal/seller/77/orders?status=Preparing&limit=5",
    headers: { Authorization: `Bearer ${process.env.INTERNAL_API_KEY}` },
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.orders.length, 1);
  assert.equal(listRes.json.orders[0].orderId, 501);
});
