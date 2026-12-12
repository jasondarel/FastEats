import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workersRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(workersRoot, "../../..");
const toWorkersUrl = (rel) => pathToFileURL(path.join(workersRoot, rel)).href;
const axiosUrl = pathToFileURL(path.join(repoRoot, "node_modules/axios/index.js")).href;

const state = {
  orders: new Map(),
  snaps: new Map(),
  jobs: [],
  transactions: [],
  redisDeleted: [],
  redisPublished: [],
  axiosCalls: [],
  axiosHandler: null,
  loggerErrors: [],
};

const resetState = () => {
  state.orders.clear();
  state.snaps.clear();
  state.jobs = [];
  state.transactions = [];
  state.redisDeleted = [];
  state.redisPublished = [];
  state.axiosCalls = [];
  state.axiosHandler = null;
  state.loggerErrors = [];
};

const makeClient = () => ({
  async query(sql, params = []) {
    const norm = sql.replace(/\s+/g, " ").trim();

    if (norm === "BEGIN" || norm === "COMMIT" || norm === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("SELECT status FROM orders WHERE order_id = $1 FOR UPDATE")) {
      const order = state.orders.get(Number(params[0]));
      return order ? { rows: [{ status: order.status }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("SELECT * FROM orders WHERE order_id = $1")) {
      const order = state.orders.get(Number(params[0]));
      return order ? { rows: [{ ...order }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("UPDATE orders SET status = 'Cancelled', updated_at = NOW() WHERE order_id = $1 AND status IN ('Waiting', 'Pending') RETURNING *")) {
      const order = state.orders.get(Number(params[0]));
      if (!order || !["Waiting", "Pending"].includes(order.status)) {
        return { rows: [], rowCount: 0 };
      }
      order.status = "Cancelled";
      order.updated_at = "2026-12-12T10:00:00.000Z";
      return { rows: [{ ...order }], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE orders SET status = 'Preparing', updated_at = NOW() WHERE order_id = $1 AND status IN ('Pending', 'Waiting') RETURNING *")) {
      const order = state.orders.get(Number(params[0]));
      if (!order || !["Waiting", "Pending"].includes(order.status)) {
        return { rows: [], rowCount: 0 };
      }
      order.status = "Preparing";
      order.updated_at = "2026-12-12T10:00:00.000Z";
      return { rows: [{ ...order }], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE orders SET status = 'Delivering', updated_at = NOW() WHERE order_id = $1 AND status = 'Preparing' RETURNING *")) {
      const order = state.orders.get(Number(params[0]));
      if (!order || order.status !== "Preparing") {
        return { rows: [], rowCount: 0 };
      }
      order.status = "Delivering";
      order.updated_at = "2026-12-12T10:00:00.000Z";
      return { rows: [{ ...order }], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE orders SET status = 'Completed', updated_at = NOW() WHERE order_id = $1 AND status = 'Delivering' RETURNING *")) {
      const order = state.orders.get(Number(params[0]));
      if (!order || order.status !== "Delivering") {
        return { rows: [], rowCount: 0 };
      }
      order.status = "Completed";
      order.updated_at = "2026-12-12T10:00:00.000Z";
      return { rows: [{ ...order }], rowCount: 1 };
    }

    if (norm.startsWith("SELECT * FROM snaps WHERE order_id = $1")) {
      const snap = state.snaps.get(Number(params[0]));
      return snap ? { rows: [{ ...snap }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith("INSERT INTO snaps")) {
      const snap = {
        order_id: Number(params[0]),
        snap_token: params[1],
        redirect_url: params[2],
      };
      state.snaps.set(snap.order_id, snap);
      return { rows: [{ ...snap }], rowCount: 1 };
    }

    if (norm.startsWith("SELECT transaction_id FROM transactions WHERE order_id = $1")) {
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
        event_id: `evt-${state.jobs.length + 1}`,
        order_id: Number(params[0]),
        payload: params[1],
        routing_key: params[2],
        status: "pending",
        attempts: 0,
        last_error: null,
      };
      state.jobs.push(job);
      return { rows: [job], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE order_jobs SET status = 'processing'")) {
      const job = state.jobs.find(
        (j) => j.event_id === params[0] && ["pending", "published"].includes(j.status)
      );
      if (!job) return { rows: [], rowCount: 0 };
      job.status = "processing";
      job.attempts += 1;
      return { rows: [{ ...job }], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE order_jobs SET status = 'completed'")) {
      const job = state.jobs.find((j) => j.id === params[0]);
      if (job) {
        job.status = "completed";
        job.last_error = null;
      }
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE order_jobs SET status = $2, last_error = $3")) {
      const job = state.jobs.find((j) => j.id === params[0]);
      if (job) {
        job.status = params[1];
        job.last_error = params[2];
      }
      return { rows: [], rowCount: 1 };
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
  async del(key) {
    state.redisDeleted.push(key);
    return 1;
  },
  async publish(channel, message) {
    state.redisPublished.push({ channel, message: JSON.parse(message) });
    return 1;
  },
};

const mockLogger = {
  info() {},
  warn() {},
  error(...args) {
    state.loggerErrors.push(args.map((a) => String(a)).join(" "));
  },
};

process.env.MIDTRANS_SERVER_KEY = "test-server-key";
process.env.MIDTRANS_SNAP_URL = "https://app.sandbox.midtrans.com/snap/v1/transactions";
process.env.PAYMENT_WORKER_RETRY_DELAY_MS = "1";
process.env.PAYMENT_SETTLED_WORKER_RETRY_DELAY_MS = "1";
process.env.ORDER_DELIVERING_WORKER_RETRY_DELAY_MS = "1";
process.env.ORDER_COMPLETED_WORKER_RETRY_DELAY_MS = "1";
process.env.MIDTRANS_CANCEL_WORKER_RETRY_DELAY_MS = "1";

await mock.module(toWorkersUrl("config/envInit.js"), { exports: { default: () => {} } });
await mock.module(toWorkersUrl("config/loggerInit.js"), { exports: { default: mockLogger } });
await mock.module(toWorkersUrl("config/dbInit.js"), { exports: { default: mockPool } });
await mock.module(toWorkersUrl("config/redisInit.js"), {
  exports: { redisInit: async () => {}, getRedisClient: () => mockRedisClient },
});
await mock.module(toWorkersUrl("config/rabbitMQInit.js"), {
  exports: {
    getChannel: async () => null,
    ORDER_ROUTING_KEYS: {
      PAYMENT_CREATE: "payment.create",
      PAYMENT_SETTLED: "order.payment.settled",
      DELIVERING: "order.delivering",
      COMPLETED: "order.completed",
      CANCEL_MIDTRANS: "order.cancel.midtrans",
    },
    NOTIFICATION_ROUTING_KEYS: {
      PREPARING: "preparing_order",
      COMPLETED: "completed_order",
    },
    ORDER_QUEUES: [
      { name: "order_payment_create_queue", routingKey: "payment.create" },
      { name: "order_payment_settled_queue", routingKey: "order.payment.settled" },
      { name: "order_delivering_queue", routingKey: "order.delivering" },
      { name: "order_completed_queue", routingKey: "order.completed" },
      { name: "order_cancel_midtrans_queue", routingKey: "order.cancel.midtrans" },
    ],
  },
});
await mock.module(axiosUrl, {
  exports: {
    default: {
      async post(url, body, config) {
        state.axiosCalls.push({ method: "POST", url, body, config });
        return state.axiosHandler("POST", url, body, config);
      },
      async get(url, config) {
        state.axiosCalls.push({ method: "GET", url, config });
        return state.axiosHandler("GET", url, null, config);
      },
    },
  },
});

const paymentCreateWorker = await import(toWorkersUrl("rabbitmq/order-service/paymentCreateWorker.js"));
const paymentSettledWorker = await import(toWorkersUrl("rabbitmq/order-service/paymentSettledWorker.js"));
const orderDeliveringWorker = await import(toWorkersUrl("rabbitmq/order-service/orderDeliveringWorker.js"));
const orderCompletedWorker = await import(toWorkersUrl("rabbitmq/order-service/orderCompletedWorker.js"));
const midtransCancelWorker = await import(toWorkersUrl("rabbitmq/order-service/midtransCancelWorker.js"));
const orderExpiry = await import(toWorkersUrl("redis/order-service/orderExpiry.js"));

const makeMsg = (job) => ({
  content: Buffer.from(
    JSON.stringify({
      event_id: job.event_id,
      event: job.routing_key,
      order_id: job.order_id,
      payload: job.payload,
    })
  ),
});

const makeChannel = () => {
  const acks = [];
  const nacks = [];
  let consumeCount = 0;
  let cancelCount = 0;
  return {
    acks,
    nacks,
    get consumeCount() {
      return consumeCount;
    },
    get cancelCount() {
      return cancelCount;
    },
    async prefetch() {},
    async consume(queue, handler) {
      consumeCount += 1;
      return { consumerTag: `tag-${consumeCount}`, queue, handler };
    },
    async cancel() {
      cancelCount += 1;
    },
    ack(msg) {
      acks.push(msg);
    },
    nack(msg, allUpTo, requeue) {
      nacks.push({ msg, allUpTo, requeue });
    },
  };
};

beforeEach(() => {
  resetState();
});

test("paymentCreateWorker creates Snap token, persists snaps row, publishes payment.ready, and completes job", async () => {
  state.jobs.push({
    id: 1,
    event_id: "evt-create-1",
    order_id: 101,
    routing_key: "payment.create",
    payload: { gross_amount: 52000, item_price: 50000, tax: 2000, shipping: {} },
    status: "pending",
    attempts: 0,
  });
  state.axiosHandler = async () => ({
    data: { token: "snap-tok-101", redirect_url: "https://snap.test/101" },
  });

  const ch = makeChannel();
  await paymentCreateWorker.handlePaymentCreateMessage(ch, makeMsg(state.jobs[0]));

  assert.equal(state.snaps.get(101).snap_token, "snap-tok-101");
  assert.equal(state.jobs[0].status, "completed");
  assert.equal(ch.acks.length, 1);
  assert.equal(state.redisPublished[0].message.event, "payment.ready");
  assert.equal(state.redisPublished[0].message.data.snap_token, "snap-tok-101");
});

test("paymentSettledWorker transitions Waiting/Pending to Preparing, deletes Redis TTL, and queues preparing_order", async () => {
  state.orders.set(102, { order_id: 102, status: "Pending" });
  state.jobs.push({
    id: 1,
    event_id: "evt-settle-1",
    order_id: 102,
    routing_key: "order.payment.settled",
    payload: { transaction: { gross_amount: 50000 }, order_details: { order_id: 102 } },
    status: "published",
    attempts: 0,
  });

  const ch = makeChannel();
  await paymentSettledWorker.handlePaymentSettledMessage(ch, makeMsg(state.jobs[0]));

  assert.equal(state.orders.get(102).status, "Preparing");
  assert.deepEqual(state.redisDeleted, ["order:102"]);
  assert.equal(state.jobs.length, 2);
  assert.equal(state.jobs[1].routing_key, "preparing_order");
  assert.equal(state.jobs[0].status, "completed");
  assert.equal(ch.acks.length, 1);
});

test("paymentSettledWorker skips Cancelled orders without creating notification jobs", async () => {
  state.orders.set(103, { order_id: 103, status: "Cancelled" });
  state.jobs.push({
    id: 1,
    event_id: "evt-settle-2",
    order_id: 103,
    routing_key: "order.payment.settled",
    payload: { transaction: { gross_amount: 50000 }, order_details: { order_id: 103 } },
    status: "published",
    attempts: 0,
  });

  const ch = makeChannel();
  await paymentSettledWorker.handlePaymentSettledMessage(ch, makeMsg(state.jobs[0]));

  assert.equal(state.orders.get(103).status, "Cancelled");
  assert.equal(state.jobs.length, 1);
  assert.equal(state.jobs[0].status, "completed");
  assert.equal(ch.acks.length, 1);
});

test("orderDeliveringWorker and orderCompletedWorker enforce Preparing -> Delivering -> Completed", async () => {
  state.orders.set(104, { order_id: 104, status: "Preparing" });
  state.jobs.push({
    id: 1,
    event_id: "evt-deliv-1",
    order_id: 104,
    routing_key: "order.delivering",
    payload: {},
    status: "published",
    attempts: 0,
  });

  const ch = makeChannel();
  await orderDeliveringWorker.handleOrderDeliveringMessage(ch, makeMsg(state.jobs[0]));
  assert.equal(state.orders.get(104).status, "Delivering");

  state.jobs.push({
    id: 2,
    event_id: "evt-comp-1",
    order_id: 104,
    routing_key: "order.completed",
    payload: { order_details: { order: { order_id: 104 } } },
    status: "published",
    attempts: 0,
  });

  await orderCompletedWorker.handleOrderCompletedMessage(ch, makeMsg(state.jobs[1]));
  assert.equal(state.orders.get(104).status, "Completed");
  assert.equal(state.jobs.length, 3);
  assert.equal(state.jobs[2].routing_key, "completed_order");
});

test("orderExpiry cancels Waiting/Pending, enqueues order.cancel.midtrans, cleans Redis, and skips Preparing", async () => {
  state.orders.set(201, { order_id: 201, status: "Pending" });
  state.orders.set(202, { order_id: 202, status: "Preparing" });

  const cancelled = await orderExpiry.cancelExpiredOrder(201, "ttl_expired");
  assert.equal(cancelled.status, "Cancelled");
  assert.equal(state.jobs.length, 1);
  assert.equal(state.jobs[0].routing_key, "order.cancel.midtrans");
  assert.deepEqual(state.redisDeleted, ["order:201"]);

  const skipped = await orderExpiry.cancelExpiredOrder(202, "cron_expired");
  assert.equal(skipped, null);
  assert.equal(state.jobs.length, 1);
});

test("midtransCancelWorker handles 200, 404, and 412 (with settlement alert) and retries 500 to DLQ", async () => {
  state.jobs.push(
    {
      id: 1,
      event_id: "evt-mc-200",
      order_id: 301,
      routing_key: "order.cancel.midtrans",
      payload: { order_id: 301 },
      status: "published",
      attempts: 0,
    },
    {
      id: 2,
      event_id: "evt-mc-404",
      order_id: 302,
      routing_key: "order.cancel.midtrans",
      payload: { order_id: 302 },
      status: "published",
      attempts: 0,
    },
    {
      id: 3,
      event_id: "evt-mc-412",
      order_id: 303,
      routing_key: "order.cancel.midtrans",
      payload: { order_id: 303 },
      status: "published",
      attempts: 0,
    },
    {
      id: 4,
      event_id: "evt-mc-500",
      order_id: 304,
      routing_key: "order.cancel.midtrans",
      payload: { order_id: 304 },
      status: "published",
      attempts: 0,
    }
  );

  const ch = makeChannel();

  state.axiosHandler = async () => ({ data: { status_code: "200" } });
  await midtransCancelWorker.handleMidtransCancelMessage(ch, makeMsg(state.jobs[0]));
  assert.equal(state.jobs[0].status, "completed");

  state.axiosHandler = async () => {
    const err = new Error("Not found");
    err.response = { status: 404, data: { status_code: "404" } };
    throw err;
  };
  await midtransCancelWorker.handleMidtransCancelMessage(ch, makeMsg(state.jobs[1]));
  assert.equal(state.jobs[1].status, "completed");

  state.axiosHandler = async (method) => {
    if (method === "POST") {
      const err = new Error("Precondition failed");
      err.response = { status: 412, data: { status_code: "412" } };
      throw err;
    }
    return { data: { transaction_status: "settlement" } };
  };
  await midtransCancelWorker.handleMidtransCancelMessage(ch, makeMsg(state.jobs[2]));
  assert.equal(state.jobs[2].status, "completed");
  assert.ok(state.loggerErrors.some((msg) => msg.includes("manual refund review required")));

  state.axiosHandler = async () => ({ data: { status_code: "500", status_message: "Server error" } });
  const msg500 = makeMsg(state.jobs[3]);
  await midtransCancelWorker.handleMidtransCancelMessage(ch, msg500);
  await midtransCancelWorker.handleMidtransCancelMessage(ch, msg500);
  await midtransCancelWorker.handleMidtransCancelMessage(ch, msg500);
  assert.equal(state.jobs[3].status, "failed");
  assert.equal(ch.nacks.at(-1).requeue, false);
});

test("startMidtransCancelWorker registers once per channel and stops cleanly", async () => {
  const ch1 = makeChannel();
  const tag1 = await midtransCancelWorker.startMidtransCancelWorker(ch1);
  const tag2 = await midtransCancelWorker.startMidtransCancelWorker(ch1);
  assert.equal(tag1, tag2);
  assert.equal(ch1.consumeCount, 1);

  await midtransCancelWorker.stopMidtransCancelWorker();
  assert.equal(ch1.cancelCount, 1);
});
