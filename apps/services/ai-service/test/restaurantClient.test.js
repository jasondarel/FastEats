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
  searchMenuItems,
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
