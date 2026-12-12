import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const toServiceUrl = (rel) => pathToFileURL(path.join(serviceRoot, rel)).href;

const queryCalls = [];

await mock.module(toServiceUrl("src/config/dbInit.js"), {
  exports: {
    default: {
      async query(sql, params) {
        queryCalls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  },
});

const { getRestaurantsService } = await import(toServiceUrl("src/service/restaurantService.js"));

beforeEach(() => {
  queryCalls.length = 0;
});

test("getRestaurantsService omits owner_id exclusion for internal calls and applies filters", async () => {
  await getRestaurantsService(undefined, {
    q: "Burger",
    city: "Bandung",
    isOpen: true,
    limit: 120,
  });

  assert.equal(queryCalls.length, 1);
  assert.doesNotMatch(queryCalls[0].sql, /owner_id !=/);
  assert.match(queryCalls[0].sql, /restaurant_city = \$1/);
  assert.match(queryCalls[0].sql, /restaurant_name ILIKE \$2/);
  assert.match(queryCalls[0].sql, /is_open = \$3/);
  assert.match(queryCalls[0].sql, /ORDER BY is_open DESC, restaurant_name ASC LIMIT \$4/);
  assert.deepEqual(queryCalls[0].params, ["Bandung", "%Burger%", true, 50]);
});

test("getRestaurantsService keeps owner_id exclusion when ownerId is provided", async () => {
  await getRestaurantsService(7, {});

  assert.equal(queryCalls.length, 1);
  assert.match(queryCalls[0].sql, /WHERE owner_id != \$1 ORDER BY is_open DESC, restaurant_name ASC$/);
  assert.deepEqual(queryCalls[0].params, [7]);
});
