import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Duplex } from "node:stream";
import http from "node:http";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const toServiceUrl = (rel) => pathToFileURL(path.join(serviceRoot, rel)).href;

process.env.EMAIL_USER = "noreply@fasteats.test";
process.env.EMAIL_PASSWORD = "test-app-password";
process.env.CLIENT_URL = "http://localhost:5173";

const injectRequest = (app, { method = "GET", url = "/" }) =>
  new Promise((resolve, reject) => {
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, cb) {
        cb();
      },
    });
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = {};

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.write = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") });
      return res;
    };
    res.on("error", reject);
    app.handle(req, res, reject);
    req.push(null);
  });

const state = {
  sentMails: [],
  sendMailError: null,
  consumeHandlers: new Map(),
  acked: [],
  nacked: [],
  boundQueues: [],
};

const resetState = () => {
  state.sentMails = [];
  state.sendMailError = null;
  state.consumeHandlers.clear();
  state.acked = [];
  state.nacked = [];
  state.boundQueues = [];
};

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

await mock.module("nodemailer", {
  defaultExport: {
    createTransport: () => ({
      sendMail: async (mailOptions) => {
        if (state.sendMailError) throw state.sendMailError;
        state.sentMails.push(mailOptions);
        return { messageId: "msg-123" };
      },
    }),
  },
});

await mock.module("amqplib", {
  defaultExport: {
    connect: async () => ({
      on: () => {},
      close: async () => {},
      createChannel: async () => ({
        assertExchange: async () => {},
        assertQueue: async () => {},
        bindQueue: async (queue, exchange, routingKey) => {
          state.boundQueues.push({ queue, exchange, routingKey });
        },
        consume: (queue, handler) => {
          state.consumeHandlers.set(queue, handler);
        },
        ack: (msg) => state.acked.push(msg),
        nack: (msg, allUpTo, requeue) => state.nacked.push({ msg, allUpTo, requeue }),
        close: async () => {},
      }),
    }),
  },
});

const { createApp } = await import(toServiceUrl("src/app.js"));
const { default: startEmailVerificationConsumer } = await import(
  toServiceUrl("src/service/user-service/emailValidationConsumer.js")
);
const { default: startResetPasswordConsumer } = await import(
  toServiceUrl("src/service/user-service/emailResetPasswordConsumer.js")
);
const { default: startOrderPreparingConsumer } = await import(
  toServiceUrl("src/service/order-service/orderPreparingConsumer.js")
);
const { default: startOrderCompletedConsumer } = await import(
  toServiceUrl("src/service/order-service/orderCompletedConsumer.js")
);

beforeEach(() => {
  resetState();
});

test("GET / returns service status text", async () => {
  const app = createApp();
  const res = await injectRequest(app, { method: "GET", url: "/" });
  assert.equal(res.status, 200);
  assert.match(res.text, /Email Verification Consumer Running/);
});

test("emailValidationConsumer sends verification OTP email and acks message", async () => {
  await startEmailVerificationConsumer();
  const handler = state.consumeHandlers.get("email_verification_queue");
  assert.ok(handler);

  const msg = {
    content: Buffer.from(JSON.stringify({ email: "user@test.com", token: "tok-1", otp: "123456" })),
  };
  await handler(msg);

  assert.equal(state.sentMails.length, 1);
  assert.equal(state.sentMails[0].to, "user@test.com");
  assert.match(state.sentMails[0].html, /123456/);
  assert.match(state.sentMails[0].html, /tok-1/);
  assert.equal(state.acked.length, 1);

  state.sendMailError = new Error("SMTP down");
  await handler(msg);
  assert.equal(state.acked.length, 1);
});

test("emailResetPasswordConsumer sends reset password link and acks message", async () => {
  await startResetPasswordConsumer();
  const handler = state.consumeHandlers.get("email_verification_queue");
  assert.ok(handler);

  const msg = {
    content: Buffer.from(JSON.stringify({ email: "user@test.com", token: "reset-tok" })),
  };
  await handler(msg);

  assert.equal(state.sentMails.length, 1);
  assert.equal(state.sentMails[0].to, "user@test.com");
  assert.match(state.sentMails[0].html, /reset-tok/);
  assert.equal(state.acked.length, 1);
});

test("orderPreparingConsumer emails customer and owner, acks success, and nacks failures", async () => {
  await startOrderPreparingConsumer();
  const handler = state.consumeHandlers.get("order_preparing_notification_queue");
  assert.ok(handler);

  const msg = {
    content: Buffer.from(
      JSON.stringify({
        order_id: 77,
        status: "Preparing",
        customerEmail: "cust@test.com",
        customerName: "Alice",
        ownerEmail: "owner@test.com",
        ownerName: "Bob",
        restaurant: { restaurant_name: "Burger Spot", restaurant_address: "123 Main St" },
        items: [{ menu_name: "Fries", quantity: 2, menu_price: 15000 }],
        order_type: "delivery",
      })
    ),
  };

  await handler(msg);
  assert.equal(state.sentMails.length, 2);
  assert.deepEqual(
    state.sentMails.map((m) => m.to).sort(),
    ["cust@test.com", "owner@test.com"]
  );
  assert.equal(state.acked.length, 1);
  assert.equal(state.nacked.length, 0);

  state.sendMailError = new Error("SMTP error");
  await handler(msg);
  assert.equal(state.nacked.length, 1);
  assert.equal(state.nacked[0].requeue, false);
});

test("orderCompletedConsumer emails customer and owner, acks success, and nacks failures", async () => {
  await startOrderCompletedConsumer();
  const handler = state.consumeHandlers.get("order_completed_notification_queue");
  assert.ok(handler);

  const msg = {
    content: Buffer.from(
      JSON.stringify({
        order_id: 88,
        status: "Completed",
        customerEmail: "cust@test.com",
        customerName: "Alice",
        ownerEmail: "owner@test.com",
        ownerName: "Bob",
        restaurant: { restaurant_name: "Burger Spot" },
        items: [{ menu_name: "Burger", quantity: 1, menu_price: 35000 }],
      })
    ),
  };

  await handler(msg);
  assert.equal(state.sentMails.length, 2);
  assert.equal(state.acked.length, 1);

  const badMsg = { content: Buffer.from("not-json") };
  await handler(badMsg);
  assert.equal(state.nacked.length, 1);
  assert.equal(state.nacked[0].requeue, false);
});
