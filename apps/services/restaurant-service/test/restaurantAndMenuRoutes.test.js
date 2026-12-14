import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Duplex } from "node:stream";
import http from "node:http";
import jwt from "jsonwebtoken";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const toServiceUrl = (rel) => pathToFileURL(path.join(serviceRoot, rel)).href;
const sharedApiUrl = pathToFileURL(
  path.join(serviceRoot, "../packages/shared/apiService.js")
).href;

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

const state = {
  restaurants: [],
  menus: [],
  lastGetRestaurantsCall: null,
  lastSearchMenusCall: null,
};

const resetState = () => {
  state.restaurants = [];
  state.menus = [];
  state.lastGetRestaurantsCall = null;
  state.lastSearchMenusCall = null;
};

process.env.JWT_SECRET = "test-resto-jwt-secret";
process.env.INTERNAL_API_KEY = "test-internal-key";

await mock.module(toServiceUrl("src/config/envInit.js"), { exports: { default: () => {} } });
await mock.module(toServiceUrl("src/config/loggerInit.js"), {
  exports: { default: { info() {}, warn() {}, error() {} } },
});
await mock.module(toServiceUrl("src/config/dbInit.js"), {
  exports: {
    default: {
      async connect() {
        return {
          async query() {
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
      },
      async query() {
        return { rows: [], rowCount: 0 };
      },
    },
    createDatabase: async () => {},
    testDatabase: async () => {},
  },
});
await mock.module(toServiceUrl("src/config/multerInit.js"), {
  exports: {
    default: () => ({
      single: () => (_req, _res, next) => next(),
    }),
  },
});
await mock.module(sharedApiUrl, {
  exports: {
    getOrderInformation: async () => null,
    getUserInformation: async () => null,
  },
});
await mock.module(toServiceUrl("src/service/restaurantService.js"), {
  exports: {
    isRestaurantAvailableByName: async (name) =>
      state.restaurants.some((r) => r.restaurant_name === name),
    isRestaurantAvailableByNameId: async (name, id) =>
      state.restaurants.some((r) => r.restaurant_name === name && r.restaurant_id !== Number(id)),
    createRestaurantService: async (reqBody) => {
      const r = {
        restaurant_id: state.restaurants.length + 1,
        owner_id: reqBody.ownerId,
        restaurant_name: reqBody.restaurantName,
        restaurant_address: reqBody.restaurantAddress,
        is_open: true,
      };
      state.restaurants.push(r);
      return r;
    },
    getRestaurantsService: async (ownerId, filters) => {
      state.lastGetRestaurantsCall = { ownerId, filters };
      return state.restaurants;
    },
    getRestaurantByRestaurantIdService: async (id) =>
      state.restaurants.find((r) => r.restaurant_id === Number(id)) ?? null,
    getRestaurantByOwnerIdService: async (ownerId) =>
      state.restaurants.find((r) => r.owner_id === Number(ownerId)) ?? null,
    updateRestaurantService: async () => null,
    deleteRestaurantService: async () => null,
    updateOpenRestaurantService: async (id, isOpen) => {
      const r = state.restaurants.find((x) => x.restaurant_id === Number(id));
      if (!r) return null;
      r.is_open = isOpen;
      return r;
    },
    createRestaurantRateService: async () => null,
    getRestaurantRateService: async () => [],
    getAllRestaurantRateService: async () => [],
  },
});
await mock.module(toServiceUrl("src/service/menuService.js"), {
  exports: {
    isMenuAvailable: async (name) => state.menus.some((m) => m.menu_name === name),
    createMenuService: async (_client, menuReq) => {
      const m = {
        menu_id: state.menus.length + 1,
        restaurant_id: menuReq.restaurantId,
        menu_name: menuReq.menuName,
        menu_category: menuReq.menuCategory,
        menu_price: menuReq.menuPrice,
        is_available: true,
      };
      state.menus.push(m);
      return m;
    },
    getMenusService: async () => state.menus,
    searchMenusService: async (ownerId, filters) => {
      state.lastSearchMenusCall = { ownerId, filters };
      return state.menus;
    },
    getMenuByRestaurantIdService: async (restaurantId) =>
      state.menus.filter((m) => m.restaurant_id === Number(restaurantId)),
    getMenuByMenuIdService: async (id) =>
      state.menus.find((m) => m.menu_id === Number(id)) ?? null,
    updateMenuService: async () => null,
    deleteMenuService: async (id) => {
      const idx = state.menus.findIndex((m) => m.menu_id === Number(id));
      if (idx === -1) return null;
      return state.menus.splice(idx, 1)[0];
    },
    updateAvailableMenuService: async (id, isAvailable) => {
      const m = state.menus.find((x) => x.menu_id === Number(id));
      if (!m) return null;
      m.is_available = isAvailable;
      return m;
    },
    createAddsOnCategoryService: async () => null,
    createAddsOnItemService: async () => null,
    getAddsOnCategoriesService: async () => [],
    getAddsOnItemsService: async () => [],
    updateAddsOnCategoryService: async () => null,
    updateAddsOnItemService: async () => null,
    deleteAddsOnCategoryService: async () => null,
    deleteAddsOnItemService: async () => null,
  },
});

const { createApp } = await import(toServiceUrl("src/app.js"));
const app = createApp();

const makeToken = (userId, role = "customer") =>
  jwt.sign({ userId, role }, process.env.JWT_SECRET, { expiresIn: "1h" });

beforeEach(() => {
  resetState();
});

test("POST /restaurant enforces auth, validates input, and creates restaurant (201)", async () => {
  const noAuth = await injectRequest(app, {
    method: "POST",
    url: "/restaurant",
    body: { ownerId: 10, restaurantName: "Sate Khas", restaurantAddress: "Jl. Merdeka No. 99, Jakarta" },
  });
  assert.equal(noAuth.status, 401);

  const authHeader = { Authorization: `Bearer ${makeToken(10)}` };
  const badRes = await injectRequest(app, {
    method: "POST",
    url: "/restaurant",
    headers: authHeader,
    body: { ownerId: 10, restaurantName: "", restaurantAddress: "short" },
  });
  assert.equal(badRes.status, 400);

  const okRes = await injectRequest(app, {
    method: "POST",
    url: "/restaurant",
    headers: authHeader,
    body: {
      ownerId: 10,
      restaurantName: "Sate Khas",
      restaurantAddress: "Jl. Merdeka No. 99, Jakarta",
    },
  });
  assert.equal(okRes.status, 201);
  assert.equal(okRes.json.dataRestaurant.restaurant_name, "Sate Khas");
});

test("GET /restaurants enforces authMiddleware (401/403) and returns restaurants (200)", async () => {
  state.restaurants.push({ restaurant_id: 1, owner_id: 10, restaurant_name: "Sate Khas" });

  const noAuth = await injectRequest(app, { method: "GET", url: "/restaurants" });
  assert.equal(noAuth.status, 401);

  const okRes = await injectRequest(app, {
    method: "GET",
    url: "/restaurants",
    headers: { Authorization: `Bearer ${makeToken(5)}` },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.restaurants.length, 1);
});

test("GET /restaurants supports INTERNAL_API_KEY and passes search/open/limit filters", async () => {
  state.restaurants.push({ restaurant_id: 1, owner_id: 10, restaurant_name: "Burger House", is_open: true });

  const res = await injectRequest(app, {
    method: "GET",
    url: "/restaurants?q=%20Burger%20&isOpen=true&city=Bandung&limit=999",
    headers: { Authorization: "Bearer test-internal-key" },
  });

  assert.equal(res.status, 200);
  assert.equal(res.json.restaurants.length, 1);
  assert.deepEqual(state.lastGetRestaurantsCall, {
    ownerId: undefined,
    filters: {
      city: "Bandung",
      q: "Burger",
      isOpen: true,
      limit: 50,
    },
  });
});

test("POST /menu enforces seller role (403), creates menu (201), and PUT /update-available toggles availability", async () => {
  state.restaurants.push({ restaurant_id: 1, owner_id: 10, restaurant_name: "Sate Khas" });

  const customerRes = await injectRequest(app, {
    method: "POST",
    url: "/menu",
    headers: { Authorization: `Bearer ${makeToken(5, "customer")}` },
    body: { menuName: "Sate Ayam", menuCategory: "Food", menuPrice: 30000, menuImage: "sate.png" },
  });
  assert.equal(customerRes.status, 403);

  const sellerRes = await injectRequest(app, {
    method: "POST",
    url: "/menu",
    headers: { Authorization: `Bearer ${makeToken(10, "seller")}` },
    body: { menuName: "Sate Ayam", menuCategory: "Food", menuPrice: 30000, menuImage: "sate.png" },
  });
  assert.equal(sellerRes.status, 201);
  assert.equal(state.menus.length, 1);

  const availRes = await injectRequest(app, {
    method: "PUT",
    url: "/update-available/1",
    headers: { Authorization: `Bearer ${makeToken(10, "seller")}` },
    body: { isAvailable: false },
  });
  assert.equal(availRes.status, 200);
  assert.equal(state.menus[0].is_available, false);
});

test("GET /menus/search validates filters, supports INTERNAL_API_KEY, and returns matching menus", async () => {
  state.menus.push({
    menu_id: 2,
    menu_name: "Classic Beef Burger",
    menu_category: "Foods",
    menu_price: "42000.00",
    is_available: true,
    restaurant_id: 1,
    restaurant_name: "Burger Barn",
    is_open: true,
  });

  const badPrice = await injectRequest(app, {
    method: "GET",
    url: "/menus/search?maxPrice=-10",
    headers: { Authorization: "Bearer test-internal-key" },
  });
  assert.equal(badPrice.status, 400);

  const okRes = await injectRequest(app, {
    method: "GET",
    url: "/menus/search?q=%20burger%20&category=Foods&maxPrice=50000&city=Bandung&onlyAvailable=true&onlyOpenRestaurants=false&limit=15",
    headers: { Authorization: "Bearer test-internal-key" },
  });

  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.menus.length, 1);
  assert.deepEqual(state.lastSearchMenusCall, {
    ownerId: undefined,
    filters: {
      q: "burger",
      category: "Foods",
      maxPrice: 50000,
      city: "Bandung",
      onlyAvailable: true,
      onlyOpenRestaurants: false,
      limit: 15,
    },
  });
});
