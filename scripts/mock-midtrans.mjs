import http from "node:http";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.MOCK_MIDTRANS_PORT || 4090);
const DELAY_MS = Number(process.env.MOCK_DELAY_MS || 20);
const FAIL_RATE = Number(process.env.MOCK_FAIL_RATE || 0);

const stats = {
  snapCreated: 0,
  cancelled: 0,
  statusChecks: 0,
  injectedFailures: 0,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readJsonBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
  });

const sendJson = (res, status, payload) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
};

const server = http.createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];

  if (req.method === "GET" && url === "/health") {
    return sendJson(res, 200, { status: "OK", delayMs: DELAY_MS, failRate: FAIL_RATE });
  }

  if (req.method === "GET" && url === "/stats") {
    return sendJson(res, 200, stats);
  }

  if (DELAY_MS > 0) {
    await sleep(DELAY_MS);
  }

  if (FAIL_RATE > 0 && Math.random() < FAIL_RATE) {
    stats.injectedFailures += 1;
    return sendJson(res, 500, {
      status_code: "500",
      status_message: "Simulated Midtrans transient failure",
    });
  }

  if (req.method === "POST" && url === "/snap/v1/transactions") {
    const body = await readJsonBody(req);
    const orderId = body?.transaction_details?.order_id || "unknown";
    const token = `mock-snap-${orderId}-${randomUUID().slice(0, 8)}`;
    stats.snapCreated += 1;

    return sendJson(res, 201, {
      token,
      redirect_url: `http://localhost:${PORT}/snap/v2/vtweb/${token}`,
    });
  }

  const cancelMatch = url.match(/^\/v2\/([^/]+)\/cancel$/);
  if (req.method === "POST" && cancelMatch) {
    stats.cancelled += 1;
    return sendJson(res, 200, {
      status_code: "200",
      status_message: "Success, transaction is canceled",
      order_id: cancelMatch[1],
      transaction_status: "cancel",
    });
  }

  const statusMatch = url.match(/^\/v2\/([^/]+)\/status$/);
  if (req.method === "GET" && statusMatch) {
    stats.statusChecks += 1;
    return sendJson(res, 200, {
      status_code: "200",
      order_id: statusMatch[1],
      transaction_status: "pending",
    });
  }

  return sendJson(res, 404, { error: "Not found", path: url });
});

server.listen(PORT, () => {
  console.log(
    `Mock Midtrans listening on http://localhost:${PORT} (delay=${DELAY_MS}ms, failRate=${FAIL_RATE})`
  );
});
