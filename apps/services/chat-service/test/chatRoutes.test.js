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

process.env.JWT_SECRET = "chat-rest-test-secret";
process.env.GLOBAL_SERVICE_URL = "http://gateway.local";
process.env.CLIENT_URL = "http://localhost:5173";
process.env.SERVICE_NAME = "Chat";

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
  chats: [],
  messages: [],
  restaurantByOwner: { restaurant: { restaurant_id: 20, restaurant_name: "Burger Spot" } },
};

const resetState = () => {
  state.chats = [];
  state.messages = [];
  state.restaurantByOwner = { restaurant: { restaurant_id: 20, restaurant_name: "Burger Spot" } };
};

const makeSortChain = (items) => ({
  sort: async () => items,
});

await mock.module(toServiceUrl("src/config/envInit.js"), {
  defaultExport: () => {},
});

await mock.module(toServiceUrl("src/config/loggerInit.js"), {
  defaultExport: {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  },
});

class MockChat {
  constructor(data) {
    Object.assign(this, {
      _id: `chat-${state.chats.length + 1}`,
      unreadCountUser: 0,
      unreadCountRestaurant: 0,
      ...data,
    });
  }
  async save() {
    state.chats.push(this);
    return this;
  }
  static find(query) {
    const filtered = state.chats.filter((c) => {
      if (query.userId !== undefined && c.userId !== query.userId) return false;
      if (query.restaurantId !== undefined && c.restaurantId !== query.restaurantId) return false;
      return true;
    });
    return makeSortChain(filtered);
  }
  static async findOne(query) {
    return (
      state.chats.find((c) => {
        if (query.orderId !== undefined && c.orderId !== query.orderId) return false;
        return true;
      }) || null
    );
  }
  static async findById(id) {
    return state.chats.find((c) => c._id === id) || null;
  }
  static async updateMany() {
    return { modifiedCount: 0 };
  }
  static async findByIdAndUpdate(id, update) {
    const chat = state.chats.find((c) => c._id === id);
    if (!chat) return null;
    if (update.$set) Object.assign(chat, update.$set);
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        chat[k] = (chat[k] || 0) + v;
      }
    }
    return chat;
  }
}

class MockMessage {
  constructor(data) {
    Object.assign(this, { _id: `msg-${state.messages.length + 1}`, ...data });
  }
  async save() {
    state.messages.push(this);
    return this;
  }
  static find(query) {
    const filtered = state.messages.filter((m) => m.chatId === query.chatId);
    return makeSortChain(filtered);
  }
}

await mock.module(toServiceUrl("src/config/schema.js"), {
  namedExports: {
    Chat: MockChat,
    Message: MockMessage,
  },
});

await mock.module("axios", {
  defaultExport: {
    get: async (url) => {
      if (url.includes("/order/order-items/")) {
        return {
          data: {
            success: true,
            order: {
              order_id: 500,
              restaurant_id: 20,
              user_id: 1,
              seller_id: 2,
              items: [{ menu_id: 11, quantity: 2 }],
            },
          },
        };
      }
      if (url.includes("/restaurant/menu-by-id/")) {
        return { data: { menu: { menu_id: 11, menu_name: "Cheese Burger" } } };
      }
      if (url.includes("/restaurant/restaurant-by-id/")) {
        return { data: { restaurant: { restaurant_id: 20, restaurant_name: "Burger Spot" } } };
      }
      if (url.includes("/restaurant/restaurant-owner/")) {
        return { data: { success: true, restaurant: { restaurant_id: 20 } } };
      }
      if (url.includes("/restaurant/restaurant/")) {
        return { data: { success: true, restaurant: { restaurant_id: 20, restaurant_name: "Burger Spot" } } };
      }
      if (url.includes("/user/user/")) {
        return { data: { user: { user_id: 1, name: "Alice" } } };
      }
      throw new Error(`Unexpected axios.get: ${url}`);
    },
  },
});

await mock.module(toServiceUrl("../packages/shared/apiService.js"), {
  namedExports: {
    getRestaurantByOwnerIdInformation: async () => state.restaurantByOwner,
  },
});

const { createApp } = await import(toServiceUrl("src/app.js"));
const app = createApp();

const makeToken = (payload) => jwt.sign(payload, process.env.JWT_SECRET);

beforeEach(() => {
  resetState();
});

test("GET / returns service welcome and protected routes enforce JWT auth", async () => {
  const rootRes = await injectRequest(app, { method: "GET", url: "/" });
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.text, /Welcome to Chat Service/);

  const noAuth = await injectRequest(app, { method: "GET", url: "/chats" });
  assert.equal(noAuth.status, 401);

  const badAuth = await injectRequest(app, {
    method: "GET",
    url: "/chats",
    headers: { Authorization: "Bearer bad-token" },
  });
  assert.equal(badAuth.status, 403);
});

test("POST /chat creates a chat and emits update_chat, and GET /chats returns user chats", async () => {
  const emitted = [];
  app.set("io", {
    to: (room) => ({
      emit: (event, payload) => emitted.push({ room, event, payload }),
    }),
  });

  const userToken = makeToken({ userId: 1, role: "user" });
  const createRes = await injectRequest(app, {
    method: "POST",
    url: "/chat",
    headers: { Authorization: `Bearer ${userToken}` },
    body: { orderId: 500 },
  });

  assert.equal(createRes.status, 200);
  assert.equal(createRes.json.success, true);
  assert.equal(state.chats.length, 1);
  assert.equal(emitted.some((e) => e.event === "update_chat" && e.room === "user_1"), true);

  const listRes = await injectRequest(app, {
    method: "GET",
    url: "/chats",
    headers: { Authorization: `Bearer ${userToken}` },
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.dataChats.length, 1);
  assert.equal(listRes.json.dataChats[0].restaurant.restaurant_name, "Burger Spot");
});

test("POST /message validates input, saves message, and emits new_message + update_chat", async () => {
  state.chats.push({
    _id: "chat-1",
    orderId: 500,
    restaurantId: 20,
    userId: 1,
    sellerId: 2,
    unreadCountUser: 0,
    unreadCountRestaurant: 0,
  });

  const emitted = [];
  app.set("io", {
    to: (room) => ({
      emit: (event, payload) => emitted.push({ room, event, payload }),
    }),
  });

  const userToken = makeToken({ userId: 1, role: "user" });
  const invalidRes = await injectRequest(app, {
    method: "POST",
    url: "/message",
    headers: { Authorization: `Bearer ${userToken}` },
    body: { chatId: "chat-1" },
  });
  assert.equal(invalidRes.status, 400);

  const validRes = await injectRequest(app, {
    method: "POST",
    url: "/message",
    headers: { Authorization: `Bearer ${userToken}` },
    body: { chatId: "chat-1", text: "Hello kitchen" },
  });
  assert.equal(validRes.status, 200);
  assert.equal(state.messages.length, 1);
  assert.equal(emitted.some((e) => e.room === "chat_chat-1" && e.event === "new_message"), true);
  assert.equal(emitted.some((e) => e.room === "user_2" && e.event === "update_chat"), true);
});

test("GET /message and POST /chat/:chat_id/read enforce participant access and update unread count", async () => {
  state.chats.push({
    _id: "chat-1",
    orderId: 500,
    restaurantId: 20,
    userId: 1,
    sellerId: 2,
    unreadCountUser: 3,
    unreadCountRestaurant: 0,
  });
  state.messages.push({ _id: "m1", chatId: "chat-1", text: "Order ready" });

  const otherUserToken = makeToken({ userId: 99, role: "user" });
  const forbiddenMsg = await injectRequest(app, {
    method: "GET",
    url: "/message?chatId=chat-1",
    headers: { Authorization: `Bearer ${otherUserToken}` },
  });
  assert.equal(forbiddenMsg.status, 403);

  const ownerToken = makeToken({ userId: 1, role: "user" });
  const okMsg = await injectRequest(app, {
    method: "GET",
    url: "/message?chatId=chat-1",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(okMsg.status, 200);
  assert.equal(okMsg.json.dataMessage.length, 1);

  const forbiddenRead = await injectRequest(app, {
    method: "POST",
    url: "/chat/chat-1/read",
    headers: { Authorization: `Bearer ${otherUserToken}` },
  });
  assert.equal(forbiddenRead.status, 403);

  const okRead = await injectRequest(app, {
    method: "POST",
    url: "/chat/chat-1/read",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(okRead.status, 200);
  assert.equal(okRead.json.dataChat.unreadCountUser, 0);
});
