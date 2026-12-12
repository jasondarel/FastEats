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
  users: [],
  redisHashes: new Map(),
  publishedEmails: [],
  blacklistedTokens: new Set(),
};

const resetState = () => {
  state.users = [];
  state.redisHashes.clear();
  state.publishedEmails = [];
  state.blacklistedTokens.clear();
};

const mockRedis = {
  async del(key) {
    state.redisHashes.delete(key);
    return 1;
  },
  async hset(key, obj) {
    state.redisHashes.set(key, obj);
    return 1;
  },
  async expire() {
    return 1;
  },
  async get(key) {
    return state.blacklistedTokens.has(key) ? "1" : null;
  },
  async set(key) {
    state.blacklistedTokens.add(key);
    return "OK";
  },
};

process.env.JWT_SECRET = "test-user-jwt-secret";
process.env.SESSION_SECRET = "test-session-secret";
process.env.INTERNAL_API_KEY = "test-internal-key";

await mock.module(toServiceUrl("src/config/envInit.js"), { exports: { default: () => {} } });
await mock.module(toServiceUrl("src/config/loggerInit.js"), {
  exports: { default: { info() {}, warn() {}, error() {} } },
});
await mock.module(toServiceUrl("src/config/dbInit.js"), {
  exports: {
    default: { async query() { return { rows: [], rowCount: 0 }; } },
    createDatabase: async () => {},
    testDatabase: async () => {},
  },
});
await mock.module(toServiceUrl("src/config/redisInit.js"), {
  exports: { redisInit: async () => {}, getRedisClient: () => mockRedis },
});
await mock.module(toServiceUrl("src/config/rabbitMQInit.js"), {
  exports: {
    EXCHANGE_NAME: "notification_exchange",
    USER_VERIFICATION_QUEUE: "email_verification_queue",
    EMAIL_VERIFICATION_ROUTING_KEY: "email.verification.user",
    USER_RESET_QUEUE: "email_reset_queue",
    EMAIL_RESET_PASSWORD_ROUTING_KEY: "email.reset.password",
    rabbitMQInit: async () => {},
    getChannel: async () => null,
  },
});
await mock.module(toServiceUrl("src/config/passportInit.js"), {
  exports: {
    default: {
      initialize: () => (_req, _res, next) => next(),
      session: () => (_req, _res, next) => next(),
      authenticate: () => (_req, _res, next) => next(),
    },
  },
});
await mock.module(toServiceUrl("src/config/multerInit.js"), {
  exports: {
    default: () => ({
      single: () => (_req, _res, next) => next(),
    }),
  },
});

const userUtil = await import(toServiceUrl("src/util/userUtil.js"));

await mock.module(toServiceUrl("src/util/userUtil.js"), {
  exports: {
    ...userUtil,
    publishVerificationEmailMessage: async (email, token, otp) => {
      state.publishedEmails.push({ type: "verify", email, token, otp });
    },
    publishResetPasswordEmailMessage: async (email, token) => {
      state.publishedEmails.push({ type: "reset", email, token });
    },
  },
});

await mock.module(toServiceUrl("src/service/userService.js"), {
  exports: {
    getUserByEmailService: async (email) =>
      state.users.find((u) => u.email === email) ?? null,
    getUserByIdService: async (id) =>
      state.users.find((u) => u.id === Number(id)) ?? null,
    getCurrentUserService: async (id) =>
      state.users.find((u) => u.id === Number(id)) ?? null,
    getUserDetailsByIdService: async (id) =>
      state.users.find((u) => u.id === Number(id)) ?? null,
    getPasswordHashByIdService: async (id) => {
      const u = state.users.find((x) => x.id === Number(id));
      return u ? { password_hash: u.password_hash } : null;
    },
    registerService: async (reqBody) => {
      const user = {
        id: state.users.length + 1,
        name: reqBody.name,
        email: reqBody.email,
        password_hash: reqBody.password,
        role: "customer",
        is_verified: false,
      };
      state.users.push(user);
      return { id: user.id, message: "User registered successfully" };
    },
    registerSellerService: async () => null,
    becomeSellerService: async () => null,
    changePasswordService: async () => null,
    createUserDetailsService: async () => null,
    createUserPaymentService: async () => null,
    getUserPaymentByIdService: async () => null,
    getUsersService: async () => state.users,
    updateUserDetailsService: async () => null,
    updateUserPaymentService: async () => null,
    validateUserService: async () => null,
    logoutService: async (token) => {
      state.blacklistedTokens.add(`blacklist:${token}`);
    },
  },
});

const { createApp } = await import(toServiceUrl("src/app.js"));
const app = createApp();

beforeEach(() => {
  resetState();
});

test("POST /register validates input, creates user (201), stores OTP in Redis, and queues verification email", async () => {
  const badRes = await injectRequest(app, {
    method: "POST",
    url: "/register",
    body: { name: "No", email: "bad", password: "123", confirmPassword: "456" },
  });
  assert.equal(badRes.status, 400);

  const okRes = await injectRequest(app, {
    method: "POST",
    url: "/register",
    body: {
      name: "Alice Smith",
      email: "alice@example.com",
      password: "Password123",
      confirmPassword: "Password123",
    },
  });
  assert.equal(okRes.status, 201);
  assert.ok(okRes.json.token);
  assert.equal(state.users.length, 1);
  assert.equal(state.publishedEmails.length, 1);
  assert.equal(state.publishedEmails[0].email, "alice@example.com");
  assert.ok(state.redisHashes.has("email_verification:alice@example.com"));
});

test("POST /login rejects unverified (401) and returns JWT (200) for verified user", async () => {
  state.users.push({
    id: 1,
    name: "Alice Smith",
    email: "alice@example.com",
    password_hash: userUtil.hashPassword("Password123"),
    role: "customer",
    is_verified: false,
  });

  const unverifiedRes = await injectRequest(app, {
    method: "POST",
    url: "/login",
    body: { email: "alice@example.com", password: "Password123" },
  });
  assert.equal(unverifiedRes.status, 401);

  state.users[0].is_verified = true;
  const okRes = await injectRequest(app, {
    method: "POST",
    url: "/login",
    body: { email: "alice@example.com", password: "Password123" },
  });
  assert.equal(okRes.status, 200);
  assert.ok(okRes.json.user.token);
  const decoded = jwt.verify(okRes.json.user.token, process.env.JWT_SECRET);
  assert.equal(decoded.userId, 1);
});

test("GET /profile enforces authMiddleware (401/403) and returns user profile (200)", async () => {
  state.users.push({ id: 2, name: "Bob", email: "bob@example.com", role: "customer" });

  const noAuth = await injectRequest(app, { method: "GET", url: "/profile" });
  assert.equal(noAuth.status, 401);

  const badAuth = await injectRequest(app, {
    method: "GET",
    url: "/profile",
    headers: { Authorization: "Bearer invalid" },
  });
  assert.equal(badAuth.status, 403);

  const token = jwt.sign({ userId: 2, email: "bob@example.com", role: "customer" }, process.env.JWT_SECRET);
  const okRes = await injectRequest(app, {
    method: "GET",
    url: "/profile",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.user.email, "bob@example.com");
});
