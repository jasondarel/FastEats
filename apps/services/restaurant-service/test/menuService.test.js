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

const { searchMenusService } = await import(toServiceUrl("src/service/menuService.js"));

beforeEach(() => {
  queryCalls.length = 0;
});

test("searchMenusService joins restaurants, defaults to available/open, and binds filters", async () => {
  await searchMenusService(undefined, {
    q: "burger",
    category: "Foods",
    maxPrice: 50000,
    city: "Bandung",
    limit: 99,
  });

  assert.equal(queryCalls.length, 1);
  const { sql, params } = queryCalls[0];
  assert.match(sql, /INNER JOIN restaurants r ON m\.restaurant_id = r\.restaurant_id/);
  assert.doesNotMatch(sql, /r\.owner_id !=/);
  assert.match(sql, /m\.is_available = true/);
  assert.match(sql, /r\.is_open = true/);
  assert.match(sql, /m\.menu_name ILIKE \$1 OR COALESCE\(m\.menu_description, ''\) ILIKE \$1/);
  assert.match(sql, /m\.menu_category ILIKE \$2/);
  assert.match(sql, /m\.menu_price <= \$3/);
  assert.match(sql, /r\.restaurant_city ILIKE \$4/);
  assert.match(sql, /LIMIT \$5/);
  assert.deepEqual(params, ["%burger%", "%Foods%", 50000, "Bandung", 50]);
});
