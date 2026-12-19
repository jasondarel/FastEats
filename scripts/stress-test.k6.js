import http from "k6/http";
import { check, sleep } from "k6";
import { sha512 } from "k6/crypto";
import { Counter, Rate, Trend } from "k6/metrics";

const BASE_URL = (__ENV.BASE_URL || "http://localhost:5000").replace(/\/+$/, "");
const MOCK_MIDTRANS_URL = (__ENV.MOCK_MIDTRANS_URL || "").replace(/\/+$/, "");
const MENU_ID = Number(__ENV.MENU_ID || 1);
const BUYER_JWT = __ENV.BUYER_JWT || "";
const SELLER_JWT = __ENV.SELLER_JWT || "";
const MIDTRANS_SERVER_KEY = __ENV.MIDTRANS_SERVER_KEY || "";

const SCENARIO = (__ENV.SCENARIO || "burst").toLowerCase();
const IDEMPOTENCY_PREFIX = __ENV.IDEMPOTENCY_PREFIX || "stress-";

const PEAK_VUS = Number(__ENV.PEAK_VUS || 50);
const RAMP_UP = __ENV.RAMP_UP || "10s";
const HOLD_DURATION = __ENV.HOLD_DURATION || "20s";
const RAMP_DOWN = __ENV.RAMP_DOWN || "10s";

const IDEM_VUS = Number(__ENV.IDEM_VUS || 15);
const IDEM_ITERATIONS = Number(__ENV.IDEM_ITERATIONS || 5);

const LIFECYCLE_VUS = Number(__ENV.LIFECYCLE_VUS || 20);
const LIFECYCLE_RAMP_UP = __ENV.LIFECYCLE_RAMP_UP || "10s";
const LIFECYCLE_HOLD = __ENV.LIFECYCLE_HOLD || "20s";
const LIFECYCLE_RAMP_DOWN = __ENV.LIFECYCLE_RAMP_DOWN || "10s";

const ASYNC_STEP_TIMEOUT_SEC = Number(__ENV.ASYNC_STEP_TIMEOUT_SEC || 15);
const ASYNC_POLL_INTERVAL_SEC = Number(__ENV.ASYNC_POLL_INTERVAL_SEC || 0.25);

const CHAOS_VUS = Number(__ENV.CHAOS_VUS || 20);
const CHAOS_DURATION = __ENV.CHAOS_DURATION || "30s";
const CHAOS_SNAP_TIMEOUT_SEC = Number(__ENV.CHAOS_SNAP_TIMEOUT_SEC || 12);

const EXPIRY_VUS = Number(__ENV.EXPIRY_VUS || 20);
const EXPIRY_ITERATIONS = Number(__ENV.EXPIRY_ITERATIONS || 5);
const EXPIRE_VIA_WEBHOOK = __ENV.EXPIRE_VIA_WEBHOOK === "1";

const RPS_START = Number(__ENV.RPS_START || 100);
const RPS_STEP1 = Number(__ENV.RPS_STEP1 || 250);
const RPS_STEP2 = Number(__ENV.RPS_STEP2 || 500);
const RPS_TARGET = Number(__ENV.RPS_TARGET || 1000);
const RPS_STAGE_DURATION = __ENV.RPS_STAGE_DURATION || "5s";
const RPS_PREALLOCATED_VUS = Number(__ENV.RPS_PREALLOCATED_VUS || 150);
const RPS_MAX_VUS = Number(__ENV.RPS_MAX_VUS || 500);
const SPIKE_RPS = Number(__ENV.SPIKE_RPS || 1000);
const SPIKE_DURATION = __ENV.SPIKE_DURATION || "5s";

const DRAIN_TIMEOUT_SEC = Number(__ENV.DRAIN_TIMEOUT_SEC || 30);

export const createOrderDuration = new Trend("create_order_duration", true);
export const snapWaitDuration = new Trend("snap_wait_duration", true);
export const lifecycleDuration = new Trend("lifecycle_duration", true);
export const createOrder5xxRate = new Rate("create_order_5xx_rate");
export const idempotencyMismatchRate = new Rate("idempotency_mismatch_rate");
export const lifecycleFailureRate = new Rate("lifecycle_failure_rate");
export const expiryFailureRate = new Rate("expiry_failure_rate");
export const ordersCreated = new Counter("orders_created");
export const ordersDeduplicated = new Counter("orders_deduplicated");
export const ordersCompleted = new Counter("orders_completed");
export const chaosSnapRecovered = new Counter("chaos_snap_recovered");
export const chaosSnapDeadlettered = new Counter("chaos_snap_deadlettered");
export const expiryOrdersArmed = new Counter("expiry_orders_armed");
export const expiryOrdersWebhookExpired = new Counter(
  "expiry_orders_webhook_expired"
);

const ALL_SCENARIOS = {
  create_burst: {
    executor: "ramping-vus",
    exec: "createBurst",
    startVUs: 0,
    stages: [
      { duration: RAMP_UP, target: PEAK_VUS },
      { duration: HOLD_DURATION, target: PEAK_VUS },
      { duration: RAMP_DOWN, target: 0 },
    ],
    gracefulRampDown: "5s",
  },
  idempotency_storm: {
    executor: "per-vu-iterations",
    exec: "idempotencyStorm",
    vus: IDEM_VUS,
    iterations: IDEM_ITERATIONS,
    startTime: "2s",
    maxDuration: "2m",
  },
  full_lifecycle: {
    executor: "ramping-vus",
    exec: "fullLifecycle",
    startVUs: 0,
    stages: [
      { duration: LIFECYCLE_RAMP_UP, target: LIFECYCLE_VUS },
      { duration: LIFECYCLE_HOLD, target: LIFECYCLE_VUS },
      { duration: LIFECYCLE_RAMP_DOWN, target: 0 },
    ],
    gracefulRampDown: "10s",
  },
  chaos_retry: {
    executor: "constant-vus",
    exec: "chaosRetry",
    vus: CHAOS_VUS,
    duration: CHAOS_DURATION,
    gracefulStop: "10s",
  },
  expiry_wave: {
    executor: "per-vu-iterations",
    exec: "expiryWave",
    vus: EXPIRY_VUS,
    iterations: EXPIRY_ITERATIONS,
    maxDuration: "3m",
  },
  throughput_ramp: {
    executor: "ramping-arrival-rate",
    exec: "throughputBurst",
    startRate: RPS_START,
    timeUnit: "1s",
    preAllocatedVUs: RPS_PREALLOCATED_VUS,
    maxVUs: RPS_MAX_VUS,
    stages: [
      { duration: RPS_STAGE_DURATION, target: RPS_STEP1 },
      { duration: RPS_STAGE_DURATION, target: RPS_STEP2 },
      { duration: RPS_STAGE_DURATION, target: RPS_TARGET },
      { duration: RPS_STAGE_DURATION, target: 0 },
    ],
    gracefulStop: "10s",
  },
  spike_rps: {
    executor: "constant-arrival-rate",
    exec: "throughputBurst",
    rate: SPIKE_RPS,
    timeUnit: "1s",
    duration: SPIKE_DURATION,
    preAllocatedVUs: RPS_PREALLOCATED_VUS,
    maxVUs: RPS_MAX_VUS,
    gracefulStop: "10s",
  },
};

const selectScenarios = () => {
  if (SCENARIO === "create_burst") {
    return { create_burst: ALL_SCENARIOS.create_burst };
  }
  if (SCENARIO === "idempotency" || SCENARIO === "idempotency_storm") {
    return { idempotency_storm: ALL_SCENARIOS.idempotency_storm };
  }
  if (SCENARIO === "burst") {
    return {
      create_burst: ALL_SCENARIOS.create_burst,
      idempotency_storm: ALL_SCENARIOS.idempotency_storm,
    };
  }
  if (SCENARIO === "lifecycle" || SCENARIO === "full_lifecycle") {
    return { full_lifecycle: ALL_SCENARIOS.full_lifecycle };
  }
  if (SCENARIO === "chaos" || SCENARIO === "chaos_retry") {
    return { chaos_retry: ALL_SCENARIOS.chaos_retry };
  }
  if (SCENARIO === "expiry" || SCENARIO === "expiry_wave") {
    return { expiry_wave: ALL_SCENARIOS.expiry_wave };
  }
  if (SCENARIO === "throughput" || SCENARIO === "throughput_ramp") {
    return { throughput_ramp: ALL_SCENARIOS.throughput_ramp };
  }
  if (SCENARIO === "spike" || SCENARIO === "spike_rps") {
    return { spike_rps: ALL_SCENARIOS.spike_rps };
  }
  if (SCENARIO === "all") {
    return {
      create_burst: ALL_SCENARIOS.create_burst,
      idempotency_storm: ALL_SCENARIOS.idempotency_storm,
      full_lifecycle: ALL_SCENARIOS.full_lifecycle,
      expiry_wave: ALL_SCENARIOS.expiry_wave,
    };
  }
  throw new Error(
    `Unknown SCENARIO="${SCENARIO}". Supported: burst, create_burst, idempotency, lifecycle, chaos, expiry, throughput, spike, all`
  );
};

const activeScenarios = selectScenarios();

export const options = {
  scenarios: activeScenarios,
  thresholds: {
    http_req_failed: ["rate<0.01"],
    create_order_5xx_rate: ["rate==0"],
    idempotency_mismatch_rate: ["rate==0"],
    lifecycle_failure_rate: ["rate==0"],
    expiry_failure_rate: ["rate==0"],
    create_order_duration: ["p(95)<2000"],
    lifecycle_duration: ["p(95)<15000"],
  },
};

export const parseJsonSafe = (res) => {
  try {
    return res.json();
  } catch {
    return null;
  }
};

export const authHeaders = (jwt, extraHeaders = {}) => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${jwt}`,
  ...extraHeaders,
});

export const buildOrderPayload = (menuId = MENU_ID, quantity = 1) => ({
  menuId,
  quantity,
  shipping_province: "DKI Jakarta",
  shipping_city: "Jakarta Selatan",
  shipping_district: "Setiabudi",
  shipping_village: "Karet",
  shipping_address: "Jl. Stress Test No. 1",
  shipping_phone: "081234567890",
  shipping_name: "k6 Stress Tester",
  orderType: "CHECKOUT",
});

export const signMidtransWebhook = (orderId, statusCode, grossAmount) => {
  if (!MIDTRANS_SERVER_KEY) {
    throw new Error("MIDTRANS_SERVER_KEY is required to sign Midtrans webhooks");
  }
  return sha512(
    `${orderId}${statusCode}${grossAmount}${MIDTRANS_SERVER_KEY}`,
    "hex"
  );
};

export const createOrderRequest = (idempotencyKey, tags = {}) => {
  const res = http.post(
    `${BASE_URL}/order/order`,
    JSON.stringify(buildOrderPayload()),
    {
      headers: authHeaders(BUYER_JWT, { "Idempotency-Key": idempotencyKey }),
      tags: { name: "POST /order/order", ...tags },
    }
  );
  createOrderDuration.add(res.timings.duration);
  createOrder5xxRate.add(res.status >= 500 || res.status === 0);
  return res;
};

const SNAP_EXPECTED_STATUSES = http.expectedStatuses(200, 404);

const formatMidtransTimestamp = (date) => {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
};

export const pollUntil = (
  fn,
  timeoutSec = ASYNC_STEP_TIMEOUT_SEC,
  intervalSec = ASYNC_POLL_INTERVAL_SEC
) => {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() <= deadline) {
    const result = fn();
    if (result) return result;
    sleep(intervalSec);
  }
  return null;
};

export const waitForSnapToken = (
  orderId,
  timeoutSec = ASYNC_STEP_TIMEOUT_SEC
) => {
  const startedAt = Date.now();
  const snapRes = pollUntil(() => {
    const res = http.get(`${BASE_URL}/order/snap/${orderId}`, {
      headers: authHeaders(BUYER_JWT),
      responseCallback: SNAP_EXPECTED_STATUSES,
      tags: { name: "GET /order/snap/:id" },
    });
    const body = parseJsonSafe(res);
    if (res.status === 200 && body?.snap_token) {
      return { res, snapToken: body.snap_token };
    }
    return null;
  }, timeoutSec);
  if (snapRes) {
    snapWaitDuration.add(Date.now() - startedAt);
  }
  return snapRes;
};

export const sendMidtransWebhook = (
  orderId,
  transactionStatus,
  grossAmount = "27000.00",
  tags = {}
) => {
  const statusCode = transactionStatus === "pending" ? "201" : "200";
  const now = new Date();
  const expiry = new Date(now.getTime() + 30 * 60 * 1000);
  const payload = {
    order_id: String(orderId),
    transaction_status: transactionStatus,
    status_code: statusCode,
    gross_amount: String(grossAmount),
    signature_key: signMidtransWebhook(orderId, statusCode, grossAmount),
    transaction_time: formatMidtransTimestamp(now),
    expiry_time: formatMidtransTimestamp(expiry),
    transaction_id: `stress-tx-${orderId}-${transactionStatus}`,
    payment_type: "qris",
    currency: "IDR",
    custom_field1: JSON.stringify([
      "DKI Jakarta",
      "Jakarta Selatan",
      "Setiabudi",
      "Karet",
      "Jl. Stress Test No. 1",
      "081234567890",
      "k6 Stress Tester",
    ]),
    custom_field2: JSON.stringify([2000, Number(grossAmount) - 2000]),
  };

  return http.post(`${BASE_URL}/order/pay-order`, JSON.stringify(payload), {
    headers: { "Content-Type": "application/json" },
    tags: {
      name: `POST /order/pay-order (${transactionStatus})`,
      ...tags,
    },
  });
};

export const waitForOrderStatus = (orderId, targetStatuses) => {
  const allowed = new Set(targetStatuses);
  return pollUntil(() => {
    const res = http.get(`${BASE_URL}/order/order/${orderId}`, {
      headers: authHeaders(BUYER_JWT),
      tags: { name: "GET /order/order/:id" },
    });
    const body = parseJsonSafe(res);
    const status = body?.order?.status;
    if (res.status === 200 && status && allowed.has(status)) {
      return body.order;
    }
    return null;
  });
};

export const fetchOrderHealth = () => {
  const res = http.get(`${BASE_URL}/order/health`, {
    tags: { name: "GET /order/health" },
  });
  return { res, body: parseJsonSafe(res) };
};

export function setup() {
  if (!BUYER_JWT) {
    throw new Error(
      "BUYER_JWT is required. Run `node scripts/stress-helper.mjs env` first."
    );
  }
  if (activeScenarios.full_lifecycle) {
    if (!SELLER_JWT) {
      throw new Error("SELLER_JWT is required for the full_lifecycle scenario.");
    }
  }
  if (
    (activeScenarios.full_lifecycle || activeScenarios.expiry_wave) &&
    !MIDTRANS_SERVER_KEY
  ) {
    throw new Error(
      "MIDTRANS_SERVER_KEY is required for signed webhook scenarios."
    );
  }
  if (!Number.isInteger(MENU_ID) || MENU_ID <= 0) {
    throw new Error(`Invalid MENU_ID: ${__ENV.MENU_ID}`);
  }

  const { res, body } = fetchOrderHealth();
  if (res.status !== 200 || body?.status !== "OK") {
    throw new Error(
      `Pre-run /order/health check failed: status=${res.status}, body=${res.body}`
    );
  }

  const runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  console.log(
    `[setup] runTag=${runTag} scenario=${SCENARIO} baseUrl=${BASE_URL} menuId=${MENU_ID} peakVUs=${PEAK_VUS} initialPool=${JSON.stringify(body.dbPool)} initialJobs=${JSON.stringify(body.orderJobs)}`
  );

  return {
    runTag,
    initialJobs: body.orderJobs || {},
  };
}

export function createBurst(data) {
  const idempotencyKey = `${IDEMPOTENCY_PREFIX}burst-${data.runTag}-${__VU}-${__ITER}`;
  const res = createOrderRequest(idempotencyKey, { scenario: "create_burst" });
  const body = parseJsonSafe(res);

  const ok = check(res, {
    "create_burst status is 202": (r) => r.status === 202,
    "create_burst returns order_id": () => Boolean(body?.order?.order_id),
  });

  if (ok) {
    ordersCreated.add(1);
  }

  sleep(0.1);
}

export function throughputBurst(data) {
  const idempotencyKey = `${IDEMPOTENCY_PREFIX}rps-${data.runTag}-${__VU}-${__ITER}`;
  const res = createOrderRequest(idempotencyKey, {
    scenario: "throughput_burst",
  });
  const body = parseJsonSafe(res);

  const ok = check(res, {
    "throughput status is 202": (r) => r.status === 202,
    "throughput returns order_id": () => Boolean(body?.order?.order_id),
  });

  if (ok) {
    ordersCreated.add(1);
  }
}

export function idempotencyStorm(data) {
  // All VUs in the same iteration share one key to test concurrent duplicate-key races,
  // followed by an immediate sequential replay to verify identical order_id resolution.
  const sharedKey = `${IDEMPOTENCY_PREFIX}idem-${data.runTag}-wave-${__ITER}`;

  const firstRes = createOrderRequest(sharedKey, {
    scenario: "idempotency_storm",
    phase: "race",
  });
  const firstBody = parseJsonSafe(firstRes);
  const firstOrderId = firstBody?.order?.order_id ?? null;

  if (firstRes.status === 202) {
    ordersCreated.add(1);
  } else if (firstRes.status === 200) {
    ordersDeduplicated.add(1);
  }

  const replayRes = createOrderRequest(sharedKey, {
    scenario: "idempotency_storm",
    phase: "replay",
  });
  const replayBody = parseJsonSafe(replayRes);
  const replayOrderId = replayBody?.order?.order_id ?? null;

  if (replayRes.status === 200) {
    ordersDeduplicated.add(1);
  }

  const sameOrder =
    firstOrderId !== null &&
    replayOrderId !== null &&
    firstOrderId === replayOrderId;

  idempotencyMismatchRate.add(!sameOrder);

  check(firstRes, {
    "idempotency race status is 200 or 202": (r) =>
      r.status === 200 || r.status === 202,
    "idempotency race returns order_id": () => firstOrderId !== null,
  });

  check(replayRes, {
    "idempotency replay status is 200": (r) => r.status === 200,
    "idempotency replay flagged idempotent": () =>
      replayBody?.order?.idempotent === true,
    "idempotency replay returns identical order_id": () => sameOrder,
  });

  sleep(0.1);
}

export function fullLifecycle(data) {
  const startedAt = Date.now();
  const idempotencyKey = `${IDEMPOTENCY_PREFIX}lc-${data.runTag}-${__VU}-${__ITER}`;

  const createRes = createOrderRequest(idempotencyKey, {
    scenario: "full_lifecycle",
  });
  const createBody = parseJsonSafe(createRes);
  const orderId = createBody?.order?.order_id ?? null;

  const createdOk = check(createRes, {
    "lifecycle create status is 202": (r) => r.status === 202,
    "lifecycle create returns order_id": () => orderId !== null,
  });

  if (!createdOk) {
    lifecycleFailureRate.add(1);
    return;
  }
  ordersCreated.add(1);

  const grossAmount = Number(createBody?.order?.total_price || 27000).toFixed(2);

  const snapResult = waitForSnapToken(orderId);
  const snapOk = check(snapResult, {
    "lifecycle snap token created": (s) => Boolean(s?.snapToken),
  });
  if (!snapOk) {
    lifecycleFailureRate.add(1);
    return;
  }

  const pendingRes = sendMidtransWebhook(orderId, "pending", grossAmount, {
    scenario: "full_lifecycle",
  });
  const pendingOk = check(pendingRes, {
    "lifecycle pending webhook is 200": (r) => r.status === 200,
  });
  if (!pendingOk) {
    lifecycleFailureRate.add(1);
    return;
  }

  const settleRes = sendMidtransWebhook(orderId, "settlement", grossAmount, {
    scenario: "full_lifecycle",
  });
  const duplicateSettleRes = sendMidtransWebhook(
    orderId,
    "settlement",
    grossAmount,
    { scenario: "full_lifecycle", phase: "duplicate_webhook" }
  );
  const settleOk =
    check(settleRes, {
      "lifecycle settlement webhook is 200": (r) => r.status === 200,
    }) &&
    check(duplicateSettleRes, {
      "lifecycle duplicate settlement webhook is 200": (r) => r.status === 200,
    });
  if (!settleOk) {
    lifecycleFailureRate.add(1);
    return;
  }

  const preparingOrder = waitForOrderStatus(orderId, ["Preparing"]);
  if (!check(preparingOrder, { "lifecycle reached Preparing": (o) => Boolean(o) })) {
    lifecycleFailureRate.add(1);
    return;
  }

  const deliverRes = http.patch(
    `${BASE_URL}/order/deliver-order/${orderId}`,
    null,
    {
      headers: authHeaders(SELLER_JWT),
      tags: { name: "PATCH /order/deliver-order/:id", scenario: "full_lifecycle" },
    }
  );
  if (
    !check(deliverRes, {
      "lifecycle deliver-order is 202": (r) => r.status === 202,
    })
  ) {
    lifecycleFailureRate.add(1);
    return;
  }

  const deliveringOrder = waitForOrderStatus(orderId, ["Delivering"]);
  if (
    !check(deliveringOrder, {
      "lifecycle reached Delivering": (o) => Boolean(o),
    })
  ) {
    lifecycleFailureRate.add(1);
    return;
  }

  const completeRes = http.patch(
    `${BASE_URL}/order/complete-order/${orderId}`,
    null,
    {
      headers: authHeaders(BUYER_JWT),
      tags: {
        name: "PATCH /order/complete-order/:id",
        scenario: "full_lifecycle",
      },
    }
  );
  if (
    !check(completeRes, {
      "lifecycle complete-order is 202": (r) => r.status === 202,
    })
  ) {
    lifecycleFailureRate.add(1);
    return;
  }

  const completedOrder = waitForOrderStatus(orderId, ["Completed"]);
  const completedOk = check(completedOrder, {
    "lifecycle reached Completed": (o) => Boolean(o),
  });

  if (completedOk) {
    ordersCompleted.add(1);
    lifecycleDuration.add(Date.now() - startedAt);
    lifecycleFailureRate.add(0);
  } else {
    lifecycleFailureRate.add(1);
  }

  sleep(0.1);
}

export function chaosRetry(data) {
  const idempotencyKey = `${IDEMPOTENCY_PREFIX}chaos-${data.runTag}-${__VU}-${__ITER}`;
  const createRes = createOrderRequest(idempotencyKey, {
    scenario: "chaos_retry",
  });
  const createBody = parseJsonSafe(createRes);
  const orderId = createBody?.order?.order_id ?? null;

  const createdOk = check(createRes, {
    "chaos create status is 202": (r) => r.status === 202,
    "chaos create returns order_id": () => orderId !== null,
  });

  if (!createdOk) {
    return;
  }
  ordersCreated.add(1);

  const snapResult = waitForSnapToken(orderId, CHAOS_SNAP_TIMEOUT_SEC);
  if (snapResult?.snapToken) {
    chaosSnapRecovered.add(1);
  } else {
    chaosSnapDeadlettered.add(1);
  }

  sleep(0.1);
}

export function expiryWave(data) {
  const idempotencyKey = `${IDEMPOTENCY_PREFIX}exp-${data.runTag}-${__VU}-${__ITER}`;
  const createRes = createOrderRequest(idempotencyKey, {
    scenario: "expiry_wave",
  });
  const createBody = parseJsonSafe(createRes);
  const orderId = createBody?.order?.order_id ?? null;

  if (
    !check(createRes, {
      "expiry create status is 202": (r) => r.status === 202,
      "expiry create returns order_id": () => orderId !== null,
    })
  ) {
    expiryFailureRate.add(1);
    return;
  }
  ordersCreated.add(1);

  const grossAmount = Number(createBody?.order?.total_price || 27000).toFixed(2);
  const pendingRes = sendMidtransWebhook(orderId, "pending", grossAmount, {
    scenario: "expiry_wave",
  });
  if (
    !check(pendingRes, {
      "expiry pending webhook is 200": (r) => r.status === 200,
    })
  ) {
    expiryFailureRate.add(1);
    return;
  }

  const ttlRes = http.get(`${BASE_URL}/order/ttl-order/${orderId}`, {
    headers: authHeaders(BUYER_JWT),
    tags: { name: "GET /order/ttl-order/:id", scenario: "expiry_wave" },
  });
  const ttlBody = parseJsonSafe(ttlRes);
  const ttlArmed = check(ttlRes, {
    "expiry Redis TTL armed (200)": (r) => r.status === 200,
    "expiry Redis TTL > 0": () => Number(ttlBody?.ttl || 0) > 0,
  });
  if (!ttlArmed) {
    expiryFailureRate.add(1);
    return;
  }
  expiryOrdersArmed.add(1);

  if (EXPIRE_VIA_WEBHOOK) {
    const expireRes = sendMidtransWebhook(orderId, "expire", grossAmount, {
      scenario: "expiry_wave",
    });
    const cancelled = waitForOrderStatus(orderId, ["Cancelled"]);
    const ttlClearedRes = http.get(`${BASE_URL}/order/ttl-order/${orderId}`, {
      headers: authHeaders(BUYER_JWT),
      responseCallback: SNAP_EXPECTED_STATUSES,
      tags: {
        name: "GET /order/ttl-order/:id (disarmed)",
        scenario: "expiry_wave",
      },
    });

    const expiredOk =
      check(expireRes, {
        "expiry webhook is 200": (r) => r.status === 200,
      }) &&
      check(cancelled, {
        "expiry webhook transitioned to Cancelled": (o) => Boolean(o),
      }) &&
      check(ttlClearedRes, {
        "expiry Redis TTL disarmed (404)": (r) => r.status === 404,
      });

    if (!expiredOk) {
      expiryFailureRate.add(1);
      return;
    }
    expiryOrdersWebhookExpired.add(1);
  }

  expiryFailureRate.add(0);
  sleep(0.1);
}

const logMockMidtransStats = (runTag) => {
  if (!MOCK_MIDTRANS_URL) return;
  const res = http.get(`${MOCK_MIDTRANS_URL}/stats`, {
    tags: { name: "GET mock-midtrans /stats" },
  });
  const stats = parseJsonSafe(res);
  if (res.status === 200 && stats) {
    console.log(
      `[teardown] runTag=${runTag} mockMidtransStats=${JSON.stringify(stats)}`
    );
  }
};

export function teardown(data) {
  const deadline = Date.now() + DRAIN_TIMEOUT_SEC * 1000;
  const initialPending = Number(data.initialJobs?.pending || 0);
  let latest = null;

  while (Date.now() <= deadline) {
    const { res, body } = fetchOrderHealth();
    if (res.status === 200 && body) {
      latest = body;
      const pending = Number(body.orderJobs?.pending || 0);
      const processing = Number(body.orderJobs?.processing || 0);
      const waiting = Number(body.dbPool?.waitingCount || 0);

      if (
        pending <= initialPending &&
        processing === 0 &&
        waiting === 0
      ) {
        console.log(
          `[teardown] runTag=${data.runTag} drained cleanly: dbPool=${JSON.stringify(body.dbPool)} orderJobs=${JSON.stringify(body.orderJobs)}`
        );
        logMockMidtransStats(data.runTag);
        return;
      }
    }
    sleep(1);
  }

  console.warn(
    `[teardown] runTag=${data.runTag} drain timeout after ${DRAIN_TIMEOUT_SEC}s: latest=${JSON.stringify(latest)}`
  );
  logMockMidtransStats(data.runTag);
}
