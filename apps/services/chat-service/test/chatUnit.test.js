import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import jwt from "jsonwebtoken";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const toServiceUrl = (rel) => pathToFileURL(path.join(serviceRoot, rel)).href;

process.env.JWT_SECRET = "chat-unit-test-secret";
process.env.GLOBAL_SERVICE_URL = "http://gateway.local";

const state = {
  chatById: null,
  updatedSellerCalls: [],
  restaurantByOwner: null,
};

const loggerMock = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

await mock.module(toServiceUrl("src/config/loggerInit.js"), {
  defaultExport: loggerMock,
});

await mock.module(toServiceUrl("src/config/schema.js"), {
  namedExports: {
    Chat: {
      findById: async (id) => (state.chatById && String(state.chatById._id) === String(id) ? state.chatById : null),
      updateOne: async (filter, update) => {
        state.updatedSellerCalls.push({ filter, update });
        return { modifiedCount: 1 };
      },
    },
    Message: {},
  },
});

await mock.module(toServiceUrl("../packages/shared/apiService.js"), {
  namedExports: {
    getRestaurantByOwnerIdInformation: async () => state.restaurantByOwner,
  },
});

const { default: socketAuthMiddleware } = await import(toServiceUrl("src/middleware/socketAuthMiddleware.js"));
const { authorizeChatParticipantService } = await import(toServiceUrl("src/service/chatService.js"));
const { getUserRoom, getChatRooms, emitChatUpdate } = await import(toServiceUrl("src/util/chatRealtime.js"));

beforeEach(() => {
  state.chatById = null;
  state.updatedSellerCalls = [];
  state.restaurantByOwner = null;
});

test("socketAuthMiddleware rejects missing, invalid, or malformed tokens", () => {
  const run = (token) =>
    new Promise((resolve) => {
      const socket = { id: "sock-1", handshake: { auth: token === undefined ? {} : { token } }, data: {} };
      socketAuthMiddleware(socket, (err) => resolve({ err, socket }));
    });

  return Promise.all([
    run(undefined).then(({ err }) => assert.equal(err?.message, "Unauthorized")),
    run("invalid.jwt.token").then(({ err }) => assert.equal(err?.message, "Unauthorized")),
    run(jwt.sign({ userId: 0, role: "user" }, process.env.JWT_SECRET)).then(({ err }) =>
      assert.equal(err?.message, "Unauthorized")
    ),
    run(jwt.sign({ userId: 10, role: "admin" }, process.env.JWT_SECRET)).then(({ err }) =>
      assert.equal(err?.message, "Unauthorized")
    ),
  ]);
});

test("socketAuthMiddleware attaches userId, role, and authToken for valid user and seller tokens", async () => {
  const token = jwt.sign({ userId: 42, role: "seller" }, process.env.JWT_SECRET);
  const socket = { id: "sock-2", handshake: { auth: { token: `Bearer ${token}` } }, data: {} };

  const err = await new Promise((resolve) => socketAuthMiddleware(socket, resolve));
  assert.equal(err, undefined);
  assert.deepEqual(socket.data.user, { userId: 42, role: "seller" });
  assert.equal(socket.data.authToken, `Bearer ${token}`);
});

test("authorizeChatParticipantService validates ObjectId, user ownership, and seller backfill", async () => {
  const invalidId = await authorizeChatParticipantService({
    chatId: "not-an-object-id",
    userId: 1,
    role: "user",
  });
  assert.equal(invalidId.success, false);

  const validId = "507f1f77bcf86cd799439011";
  const missing = await authorizeChatParticipantService({
    chatId: validId,
    userId: 1,
    role: "user",
  });
  assert.equal(missing.success, false);
  assert.equal(missing.error, "Chat not found");

  state.chatById = { _id: validId, userId: 7, restaurantId: 55, sellerId: null };

  const wrongUser = await authorizeChatParticipantService({ chatId: validId, userId: 8, role: "user" });
  assert.equal(wrongUser.success, false);

  const rightUser = await authorizeChatParticipantService({ chatId: validId, userId: 7, role: "user" });
  assert.equal(rightUser.success, true);

  state.restaurantByOwner = { restaurant: { restaurant_id: 55 } };
  const sellerBackfill = await authorizeChatParticipantService({
    chatId: validId,
    userId: 99,
    role: "seller",
    token: "tok",
  });
  assert.equal(sellerBackfill.success, true);
  assert.equal(sellerBackfill.chat.sellerId, 99);
  assert.equal(state.updatedSellerCalls.length, 1);

  const wrongSeller = await authorizeChatParticipantService({
    chatId: validId,
    userId: 100,
    role: "seller",
  });
  assert.equal(wrongSeller.success, false);
});

test("chatRealtime helpers compute rooms and emit update_chat", () => {
  assert.equal(getUserRoom(null), null);
  assert.equal(getUserRoom(12), "user_12");
  assert.deepEqual(getChatRooms({ _id: "c1", userId: 12, sellerId: 34 }), ["user_12", "user_34"]);
  assert.deepEqual(getChatRooms({ _id: "c2", userId: 12, sellerId: null }), ["user_12"]);

  const emitted = [];
  const fakeIo = {
    to: (room) => ({
      emit: (event, payload) => emitted.push({ room, event, payload }),
    }),
  };

  emitChatUpdate(fakeIo, { _id: "c1", userId: 12, sellerId: 34, lastMessage: "hi" });
  assert.equal(emitted.length, 2);
  assert.deepEqual(
    emitted.map((e) => [e.room, e.event]),
    [
      ["user_12", "update_chat"],
      ["user_34", "update_chat"],
    ]
  );
});
