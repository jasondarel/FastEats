import test, { mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workersRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(workersRoot, "../../..");
const toWorkersUrl = (rel) => pathToFileURL(path.join(workersRoot, rel)).href;
const amqplibUrl = pathToFileURL(path.join(repoRoot, "node_modules/amqplib/channel_api.js")).href;

const boundQueues = [];
const publishedMessages = [];
const updatedJobs = [];

const fakeChannel = {
  async assertExchange() {},
  async assertQueue() {},
  async bindQueue(queue, exchange, routingKey) {
    boundQueues.push({ queue, exchange, routingKey });
  },
  publish(exchange, routingKey, content, opts) {
    publishedMessages.push({
      exchange,
      routingKey,
      content: JSON.parse(content.toString()),
      opts,
    });
  },
  async waitForConfirms() {},
  on() {},
};

const fakeConnection = {
  async createConfirmChannel() {
    return fakeChannel;
  },
  on() {},
  async close() {},
};

await mock.module(amqplibUrl, {
  exports: {
    default: { connect: async () => fakeConnection },
    connect: async () => fakeConnection,
  },
});
await mock.module(toWorkersUrl("config/envInit.js"), { exports: { default: () => {} } });
await mock.module(toWorkersUrl("config/loggerInit.js"), {
  exports: { default: { info() {}, warn() {}, error() {} } },
});
await mock.module(toWorkersUrl("config/dbInit.js"), {
  exports: {
    default: {
      async connect() {
        return {
          async query(sql, params) {
            const norm = sql.replace(/\s+/g, " ").trim();
            if (norm === "BEGIN" || norm === "COMMIT" || norm === "ROLLBACK") {
              return { rows: [], rowCount: 0 };
            }
            if (norm.startsWith("SELECT * FROM order_jobs")) {
              assert.ok(params[0].includes("order.cancel.midtrans"));
              return {
                rows: [
                  {
                    id: 77,
                    event_id: "evt-77",
                    order_id: 999,
                    routing_key: "order.cancel.midtrans",
                    payload: { order_id: 999, reason: "user_cancelled" },
                  },
                ],
                rowCount: 1,
              };
            }
            if (norm.startsWith("UPDATE order_jobs SET status = 'published'")) {
              updatedJobs.push(params[0]);
              return { rows: [], rowCount: 1 };
            }
            throw new Error(`Unexpected SQL: ${norm}`);
          },
          release() {},
        };
      },
    },
  },
});

const rabbit = await import(toWorkersUrl("config/rabbitMQInit.js"));
const outbox = await import(toWorkersUrl("rabbitmq/order-service/outbox-publisher.js"));

test("RabbitMQ topology binds order_cancel_midtrans_queue and outbox publishes order.cancel.midtrans", async () => {
  await rabbit.rabbitMQInit();

  const cancelBinding = boundQueues.find(
    (b) => b.queue === "order_cancel_midtrans_queue" && b.routingKey === "order.cancel.midtrans"
  );
  assert.ok(cancelBinding);
  assert.equal(cancelBinding.exchange, "order_exchange");

  const count = await outbox.publishPendingJobs();
  assert.equal(count, 1);
  assert.equal(publishedMessages[0].exchange, "order_exchange");
  assert.equal(publishedMessages[0].routingKey, "order.cancel.midtrans");
  assert.equal(publishedMessages[0].content.order_id, 999);
  assert.deepEqual(updatedJobs, [77]);
});
