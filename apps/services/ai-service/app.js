import express from "express";
import cors from "cors";
import envInit from "./src/config/envInit.js";
import aiRouter from "./routes/ai.js";
import aiStreamRouter from "./routes/aiStream.js";

envInit();

export const createApp = () => {
  const app = express();

  const allowedOrigins = (process.env.CLIENT_URL || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: allowedOrigins.length ? allowedOrigins : undefined,
      credentials: true,
    })
  );

  app.use(express.json({ limit: "1mb" }));

  app.use("/api/ai", aiRouter);
  app.use("/ai", aiRouter);
  app.use("/api/ai", aiStreamRouter);
  app.use("/ai", aiStreamRouter);
  app.use(aiRouter);
  app.use(aiStreamRouter);

  app.get("/api/ai/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  return app;
};

const app = createApp();
export default app;
