import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Duplex } from "node:stream";
import http from "node:http";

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
  replyText: "Try the spicy ramen.",
  generateError: null,
  lastModelConfig: null,
  lastGenerateInput: null,
};

const resetState = () => {
  process.env.GEMINI_API_KEY = "test-gemini-key";
  state.replyText = "Try the spicy ramen.";
  state.generateError = null;
  state.lastModelConfig = null;
  state.lastGenerateInput = null;
};

await mock.module("@google/generative-ai", {
  namedExports: {
    GoogleGenerativeAI: class {
      getGenerativeModel(config) {
        state.lastModelConfig = config;
        return {
          generateContent: async (input) => {
            state.lastGenerateInput = input;
            if (state.generateError) throw state.generateError;
            return {
              response: {
                text: () => state.replyText,
              },
            };
          },
        };
      }
    },
  },
});

const { createApp } = await import(toServiceUrl("app.js"));
const app = createApp();

beforeEach(() => {
  resetState();
});

test("GET /api/ai/health returns ok status", async () => {
  const res = await injectRequest(app, { method: "GET", url: "/api/ai/health" });
  assert.equal(res.status, 200);
  assert.equal(res.json.status, "ok");
  assert.ok(res.json.timestamp);
});

test("POST /api/ai/chat validates API key and message payloads", async () => {
  delete process.env.GEMINI_API_KEY;
  const noKey = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/chat",
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(noKey.status, 500);

  process.env.GEMINI_API_KEY = "test-gemini-key";
  const badArray = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/chat",
    body: { messages: "not-array" },
  });
  assert.equal(badArray.status, 400);

  const badRole = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/chat",
    body: { messages: [{ role: "admin", content: "hi" }] },
  });
  assert.equal(badRole.status, 400);

  const onlySystem = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/chat",
    body: { messages: [{ role: "system", content: "be nice" }] },
  });
  assert.equal(onlySystem.status, 400);

  const tooLong = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/chat",
    body: { messages: [{ role: "user", content: "a".repeat(2001) }] },
  });
  assert.equal(tooLong.status, 400);
});

test("POST /api/ai/chat forwards system overlays and history and maps 429 errors", async () => {
  const okRes = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/chat",
    body: {
      messages: [
        { role: "system", content: "Focus on vegetarian meals" },
        { role: "user", content: "What should I eat?" },
        { role: "assistant", content: "Salad bowl?" },
        { role: "user", content: "Something warm." },
      ],
    },
  });

  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.reply, "Try the spicy ramen.");
  assert.match(state.lastModelConfig.systemInstruction, /Focus on vegetarian meals/);
  assert.equal(state.lastGenerateInput.contents.length, 3);
  assert.equal(state.lastGenerateInput.contents[1].role, "model");

  state.generateError = Object.assign(new Error("Quota exceeded"), { status: 429 });
  const quotaRes = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/chat",
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(quotaRes.status, 429);
  assert.match(quotaRes.json.error, /quota exceeded/i);
});

test("POST /api/ai/stream streams SSE chunks and done event", async () => {
  state.replyText = "First sentence. Second sentence!";
  const res = await injectRequest(app, {
    method: "POST",
    url: "/api/ai/stream",
    body: { messages: [{ role: "user", content: "Recommend lunch" }] },
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "text/event-stream");
  assert.match(res.text, /data: First sentence\./);
  assert.match(res.text, /data: Second sentence!/);
  assert.match(res.text, /event: done\ndata: end/);
});
