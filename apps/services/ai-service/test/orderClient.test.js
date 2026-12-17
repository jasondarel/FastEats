import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const clientUrl = pathToFileURL(
  path.join(serviceRoot, "src/services/orderClient.js")
).href;

const {
  resolvePeriodBounds,
  getSellerOrderStats,
  listSellerOrders,
} = await import(clientUrl);

const state = {
  calls: 0,
  lastUrl: null,
  handler: null,
};

globalThis.fetch = async (url, options) => {
  state.calls += 1;
  state.lastUrl = url;
  return state.handler(url, options);
};

beforeEach(() => {
  state.calls = 0;
  state.lastUrl = null;
  process.env.ORDER_SERVICE_URL = "http://order-service.local";
  process.env.INTERNAL_API_KEY = "test-internal-key";
  process.env.AI_DEFAULT_TIMEZONE = "Asia/Jakarta";
  state.handler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      stats: {
        totalOrders: 5,
        activeOrders: 2,
        paidOrders: 4,
        totalItemsSold: 9,
        netRevenue: 150000,
        statusBreakdown: {
          waiting: 0,
          pending: 1,
          preparing: 2,
          delivering: 0,
          completed: 2,
          cancelled: 0,
        },
        liveQueue: {
          waiting: 0,
          pending: 1,
          preparing: 2,
          delivering: 0,
          activeTotal: 2,
        },
      },
    }),
  });
});

test("resolvePeriodBounds converts Asia/Jakarta boundaries accurately including near-midnight UTC", () => {
  // 2026-12-14T18:00:00Z is 2026-12-15 01:00:00 in Asia/Jakarta (+07:00)
  const now = new Date("2026-12-14T18:00:00.000Z");

  const todayBounds = resolvePeriodBounds({
    period: "today",
    timeZone: "Asia/Jakarta",
    now,
  });
  assert.equal(todayBounds.periodLabel, "today (2026-12-15)");
  assert.equal(todayBounds.startDate, "2026-12-14T17:00:00.000Z");
  assert.equal(todayBounds.endDate, "2026-12-15T17:00:00.000Z");

  const thisMonthBounds = resolvePeriodBounds({
    period: "this_month",
    timeZone: "Asia/Jakarta",
    now,
  });
  assert.equal(thisMonthBounds.periodLabel, "2026-12");
  assert.equal(thisMonthBounds.startDate, "2026-11-30T17:00:00.000Z");
  assert.equal(thisMonthBounds.endDate, "2026-12-31T17:00:00.000Z");

  const lastMonthBounds = resolvePeriodBounds({
    period: "last_month",
    timeZone: "Asia/Jakarta",
    now,
  });
  assert.equal(lastMonthBounds.periodLabel, "2026-11");
  assert.equal(lastMonthBounds.startDate, "2026-10-31T17:00:00.000Z");
  assert.equal(lastMonthBounds.endDate, "2026-11-30T17:00:00.000Z");

  const explicitMonth = resolvePeriodBounds({
    month: "2026-10",
    timeZone: "Asia/Jakarta",
    now,
  });
  assert.equal(explicitMonth.periodLabel, "2026-10");
  assert.equal(explicitMonth.startDate, "2026-09-30T17:00:00.000Z");
  assert.equal(explicitMonth.endDate, "2026-10-31T17:00:00.000Z");
});

test("resolvePeriodBounds rejects invalid month or inverted date ranges", () => {
  assert.match(resolvePeriodBounds({ month: "2026-13" }).error, /between 01 and 12/);
  assert.match(
    resolvePeriodBounds({ startDate: "2026-12-15", endDate: "2026-12-10" }).error,
    /on or before endDate/
  );
});

test("getSellerOrderStats does not cache stale live counts across consecutive calls", async () => {
  const first = await getSellerOrderStats({ sellerId: 10, period: "today" });
  const second = await getSellerOrderStats({ sellerId: 10, period: "today" });

  assert.equal(first.liveQueue.preparing, 2);
  assert.equal(second.liveQueue.preparing, 2);
  assert.equal(state.calls, 2);
});

test("listSellerOrders returns empty list cleanly and respects limit clamping", async () => {
  state.handler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ orders: [] }),
  });

  const res = await listSellerOrders({ sellerId: 10, status: "Preparing", limit: 99 });
  assert.equal(res.count, 0);
  assert.deepEqual(res.orders, []);
  assert.match(state.lastUrl, /limit=25/);
});
