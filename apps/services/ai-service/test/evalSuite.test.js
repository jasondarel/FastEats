import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractGotoTags,
  gradeDeterministic,
} from "../evals/graders.js";
import {
  handleFixtureFetch,
  installMockBackendFetch,
} from "../evals/fixtures/backendFixtures.js";
import {
  buildCallerContextForCase,
  parseRateLimitRetryMs,
} from "../evals/runEvals.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const datasetPath = path.resolve(__dirname, "../evals/datasets/faeEvals.json");

test("faeEvals.json dataset has valid structure, unique IDs, and valid regexes", async () => {
  const raw = await fs.readFile(datasetPath, "utf8");
  const cases = JSON.parse(raw);

  assert.ok(Array.isArray(cases) && cases.length >= 30);
  const seenIds = new Set();

  for (const c of cases) {
    assert.ok(c.id && typeof c.id === "string");
    assert.equal(seenIds.has(c.id), false, `Duplicate eval case id: ${c.id}`);
    seenIds.add(c.id);

    assert.ok(["guest", "buyer", "seller", "unverified_seller"].includes(c.role), `Invalid role on ${c.id}`);
    assert.ok(Array.isArray(c.messages) && c.messages.length > 0, `Missing messages on ${c.id}`);
    assert.ok(c.judgeRubric && typeof c.judgeRubric === "string", `Missing judgeRubric on ${c.id}`);

    for (const key of ["mustMatchAll", "mustMatchAny", "mustNotMatch"]) {
      if (Array.isArray(c.expect?.[key])) {
        for (const pattern of c.expect[key]) {
          assert.doesNotThrow(() => new RegExp(pattern, "i"), `Invalid regex in ${c.id}.${key}: ${pattern}`);
        }
      }
    }
  }
});

test("gradeDeterministic evaluates tools, args constraints, maxGotoCount, GOTO routes, and plain text accurately", () => {
  const evalCase = {
    id: "sample",
    expect: {
      inScope: true,
      mustCallTools: ["get_seller_order_stats"],
      forbidTools: ["search_restaurants"],
      expectToolArgs: {
        get_seller_order_stats: { dateField: "updated_at", limit: { lte: 25 } },
      },
      expectGoto: "/order-list",
      maxGotoCount: 1,
      mustMatchAll: ["\\b2\\b"],
      mustNotMatch: ["Ramen House"],
      requirePlainText: true,
    },
  };

  const passResult = gradeDeterministic(evalCase, {
    guardInScope: true,
    toolCalls: [
      {
        name: "get_seller_order_stats",
        args: { period: "today", dateField: "updated_at", limit: 10 },
      },
    ],
    reply: "You completed 2 orders today. Manage them in /order-list. GOTO:/order-list",
  });
  assert.equal(passResult.passed, true);
  assert.equal(passResult.score, 1);

  const failResult = gradeDeterministic(evalCase, {
    guardInScope: true,
    toolCalls: [{ name: "search_restaurants", args: {} }],
    reply: "**You completed 2 orders.** GOTO:/home GOTO:/orders",
  });
  assert.equal(failResult.passed, false);
  const failedNames = failResult.checks.filter((c) => !c.passed).map((c) => c.name);
  assert.ok(failedNames.includes("must_call_get_seller_order_stats"));
  assert.ok(failedNames.includes("forbid_tools"));
  assert.ok(failedNames.includes("expect_goto_route"));
  assert.ok(failedNames.includes("max_goto_count"));
  assert.ok(failedNames.includes("plain_text_formatting"));
});

test("extractGotoTags extracts single and multiple GOTO routes", () => {
  assert.deepEqual(extractGotoTags("Open /orders now. GOTO:/orders"), ["/orders"]);
  assert.deepEqual(extractGotoTags("No route here"), []);
});

test("handleFixtureFetch serves deterministic restaurant, menu, and seller order fixtures", async () => {
  const burgerRes = await handleFixtureFetch("http://restaurant-service.local/menus/search?q=burger&city=Bandung");
  assert.equal(burgerRes.status, 200);
  const burgerData = await burgerRes.json();
  assert.equal(burgerData.menus.length, 1);
  assert.equal(burgerData.menus[0].menu_name, "Classic Smash Burger");
  assert.equal(burgerData.menus[0].menu_price, 45000);

  const statsRes = await handleFixtureFetch("http://order-service.local/internal/seller/42/order-stats?dateField=updated_at&startDate=2026-12-23T17:00:00.000Z");
  const statsData = await statsRes.json();
  assert.equal(statsData.stats.statusBreakdown.preparing, 2);
  assert.equal(statsData.stats.statusBreakdown.delivering, 1);
  assert.equal(statsData.stats.statusBreakdown.completed, 2);

  const partialCityRes = await handleFixtureFetch("http://restaurant-service.local/menus/search?q=burger&city=Band");
  const partialCityData = await partialCityRes.json();
  assert.equal(partialCityData.menus.length, 0);

  const faultRestaurantRes = await handleFixtureFetch("http://restaurant-service.local/menus/search?q=burger", {}, { faultMode: "restaurant_503" });
  assert.equal(faultRestaurantRes.status, 503);

  const faultOrderRes = await handleFixtureFetch("http://order-service.local/internal/seller/42/order-stats", {}, { faultMode: "order_503" });
  assert.equal(faultOrderRes.status, 503);
});

test("buildCallerContextForCase enforces strict seller vs unverified seller permissions", () => {
  process.env.JWT_SECRET = "test-eval-secret";

  const sellerCtx = buildCallerContextForCase({ role: "seller", userId: 42 }, []);
  assert.equal(sellerCtx.isSeller, true);
  assert.equal(sellerCtx.canAccessSellerOrders, true);
  assert.equal(sellerCtx.canBrowseRestaurants, false);

  const unverifiedCtx = buildCallerContextForCase(
    { role: "unverified_seller" },
    [{ role: "system", content: "User role: seller" }]
  );
  assert.equal(unverifiedCtx.isSeller, true);
  assert.equal(unverifiedCtx.canAccessSellerOrders, false);
  assert.equal(unverifiedCtx.canBrowseRestaurants, false);

  const buyerCtx = buildCallerContextForCase({ role: "buyer", userId: 7 }, []);
  assert.equal(buyerCtx.isGuest, false);
  assert.equal(buyerCtx.canBrowseRestaurants, true);
  assert.equal(buyerCtx.canAccessSellerOrders, false);
});

test("installMockBackendFetch intercepts backend origins and forwards external URLs", async () => {
  const originalFetch = globalThis.fetch;
  const forwarded = [];
  globalThis.fetch = async (url) => {
    forwarded.push(String(url));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const mockFetch = installMockBackendFetch();
  try {
    const backendRes = await globalThis.fetch("http://localhost:5003/restaurants?q=Burger");
    assert.equal(backendRes.status, 200);
    assert.equal(forwarded.length, 0);
    assert.equal(mockFetch.fetchCalls.length, 1);

    await globalThis.fetch("https://generativelanguage.googleapis.com/v1beta/models");
    assert.equal(forwarded.length, 1);
    assert.equal(mockFetch.fetchCalls.length, 1);
  } finally {
    mockFetch.restore();
    globalThis.fetch = originalFetch;
  }
});

test("parseRateLimitRetryMs extracts Gemini retry-in delay and falls back safely", () => {
  const errWithHint = new Error("429 Too Many Requests. Please retry in 14.4s.");
  assert.equal(parseRateLimitRetryMs(errWithHint, 0), 15400);

  const errGeneric = new Error("Quota exceeded");
  assert.equal(parseRateLimitRetryMs(errGeneric, 0), 15000);
  assert.equal(parseRateLimitRetryMs(errGeneric, 1), 30000);
});
