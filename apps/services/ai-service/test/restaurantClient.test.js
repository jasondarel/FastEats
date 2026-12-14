import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const clientUrl = pathToFileURL(
  path.join(serviceRoot, "src/services/restaurantClient.js")
).href;

const {
  clearRestaurantCache,
  getRestaurantById,
  getSellerMenuStats,
  searchMenuItems,
  searchSellerMenus,
} = await import(clientUrl);

const state = {
  calls: 0,
  handler: null,
};

globalThis.fetch = async (url, options) => {
  state.calls += 1;
  return state.handler(url, options);
};

beforeEach(() => {
  clearRestaurantCache();
  state.calls = 0;
  process.env.RESTAURANT_SERVICE_URL = "http://restaurant-service.local";
  process.env.INTERNAL_API_KEY = "test-internal-key";
  process.env.AI_CACHE_TTL_MS = "30000";
  process.env.AI_CACHE_MAX_ENTRIES = "100";
  state.handler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      menus: [
        {
          menu_id: 1,
          menu_name: "Classic Burger",
          menu_price: "35000.00",
          is_available: true,
          restaurant_id: 2,
          restaurant_name: "Burger Barn",
          is_open: true,
        },
      ],
    }),
  });
});

test("restaurantClient caches successful responses within TTL and expires after TTL", async () => {
  process.env.AI_CACHE_TTL_MS = "50";

  const first = await searchMenuItems({ query: "burger" });
  const second = await searchMenuItems({ query: "burger" });

  assert.equal(first.count, 1);
  assert.equal(second.count, 1);
  assert.equal(state.calls, 1);

  await new Promise((resolve) => setTimeout(resolve, 70));

  const third = await searchMenuItems({ query: "burger" });
  assert.equal(third.count, 1);
  assert.equal(state.calls, 2);
});

test("restaurantClient does not cache failed responses", async () => {
  let attempt = 0;
  state.handler = async () => {
    attempt += 1;
    if (attempt === 1) {
      return {
        ok: false,
        status: 503,
        json: async () => ({ message: "Temporary outage" }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        restaurant: { restaurant_id: 9, restaurant_name: "Recovered Resto", is_open: true },
      }),
    };
  };

  const first = await getRestaurantById({ restaurantId: 9 });
  assert.match(first.error, /Temporary outage/);

  const second = await getRestaurantById({ restaurantId: 9 });
  assert.equal(second.restaurant.name, "Recovered Resto");
  assert.equal(state.calls, 2);
});

test("restaurantClient deduplicates concurrent identical requests", async () => {
  let resolveFetch;
  state.handler = () =>
    new Promise((resolve) => {
      resolveFetch = resolve;
    });

  const p1 = searchMenuItems({ query: "ramen" });
  const p2 = searchMenuItems({ query: "ramen" });

  assert.equal(state.calls, 1);
  resolveFetch({
    ok: true,
    status: 200,
    json: async () => ({ menus: [] }),
  });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.count, 0);
  assert.equal(r2.count, 0);
  assert.equal(state.calls, 1);
});

test("restaurantClient evicts oldest entries when AI_CACHE_MAX_ENTRIES is exceeded", async () => {
  process.env.AI_CACHE_MAX_ENTRIES = "2";
  state.handler = async (url) => ({
    ok: true,
    status: 200,
    json: async () => ({
      restaurant: { restaurant_id: Number(url.split("/").pop()), restaurant_name: "R", is_open: true },
    }),
  });

  await getRestaurantById({ restaurantId: 1 });
  await getRestaurantById({ restaurantId: 2 });
  await getRestaurantById({ restaurantId: 3 }); // evicts 1
  assert.equal(state.calls, 3);

  await getRestaurantById({ restaurantId: 2 }); // still cached
  assert.equal(state.calls, 3);

  await getRestaurantById({ restaurantId: 1 }); // evicted -> re-fetches
  assert.equal(state.calls, 4);
});

test("getSellerMenuStats returns category breakdown, price summary, and handles missing restaurant", async () => {
  state.handler = async (url) => {
    if (url.endsWith("/restaurant-owner/77")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          restaurant: { restaurant_id: 5, restaurant_name: "Bistro", is_open: true },
        }),
      };
    }
    if (url.endsWith("/menu/5")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          menus: [
            { menu_id: 1, menu_name: "Chicken Rice", menu_category: "Foods", menu_price: "30000", is_available: true },
            { menu_id: 2, menu_name: "Lemon Tea", menu_category: "Drinks", menu_price: "12000", is_available: false },
          ],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ message: "Restaurant not found" }) };
  };

  const stats = await getSellerMenuStats({ ownerId: 77 });
  assert.equal(stats.totalMenus, 2);
  assert.equal(stats.availableCount, 1);
  assert.equal(stats.unavailableCount, 1);
  assert.deepEqual(stats.priceSummary, { minPrice: 12000, maxPrice: 30000, averagePrice: 21000 });
  assert.equal(stats.unavailableItems[0].name, "Lemon Tea");

  // Consecutive call bypasses cache so seller edits are always live
  await getSellerMenuStats({ ownerId: 77 });
  assert.equal(state.calls, 4);

  const missing = await getSellerMenuStats({ ownerId: 999 });
  assert.match(missing.error, /No restaurant found/);
});

test("searchSellerMenus filters by query, category, availability, and price", async () => {
  state.handler = async (url) => {
    if (url.endsWith("/restaurant-owner/77")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          restaurant: { restaurant_id: 5, restaurant_name: "Bistro", is_open: true },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        menus: [
          { menu_id: 1, menu_name: "Chicken Katsu", menu_description: "Crispy chicken", menu_category: "Foods", menu_price: "35000", is_available: true },
          { menu_id: 2, menu_name: "Chicken Soup", menu_description: "Warm broth", menu_category: "Foods", menu_price: "25000", is_available: false },
          { menu_id: 3, menu_name: "Matcha Latte", menu_description: "Cold drink", menu_category: "Drinks", menu_price: "22000", is_available: true },
        ],
      }),
    };
  };

  const chickenAvail = await searchSellerMenus({ ownerId: 77, query: "chicken", available: true });
  assert.equal(chickenAvail.count, 1);
  assert.equal(chickenAvail.items[0].name, "Chicken Katsu");

  const drinks = await searchSellerMenus({ ownerId: 77, category: "drinks", maxPrice: 25000 });
  assert.equal(drinks.count, 1);
  assert.equal(drinks.items[0].name, "Matcha Latte");
});
