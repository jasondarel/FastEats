import express from "express";
import rateLimit from "express-rate-limit";
import {
  generateAssistantReply,
  getGeminiClient,
  sanitizeMessages,
  trimMessages,
} from "../src/services/geminiOrchestrator.js";
import { resolveCallerContext } from "../src/utils/authContext.js";

const aiStreamRouter = express.Router();

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number.parseInt(process.env.AI_RATE_LIMIT_MAX || "", 10) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || "global",
});

aiStreamRouter.post("/stream", limiter, async (req, res) => {
  const genAI = getGeminiClient();

  if (!genAI) {
    return res.status(500).json({ error: "AI service unavailable" });
  }

  const validation = sanitizeMessages(req.body?.messages);
  if (validation.error) {
    return res.status(400).json({ error: validation.error });
  }

  const trimmedMessages = trimMessages(validation.messages);
  if (!trimmedMessages.length) {
    return res.status(400).json({ error: "at least one message is required" });
  }

  const systemOverlays = trimmedMessages
    .filter((msg) => msg.role === "system")
    .map((msg) => msg.content)
    .join("\n\n");

  const hasUserOrAssistant = trimmedMessages.some((msg) => msg.role !== "system");
  if (!hasUserOrAssistant) {
    return res.status(400).json({ error: "user or assistant messages required" });
  }

  const callerContext = resolveCallerContext({
    authHeader: req.headers.authorization,
    systemOverlays,
  });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, 15000);

  const closeStream = () => {
    clearInterval(heartbeat);
    res.end();
  };

  req.on("close", closeStream);

  try {
    const reply = await generateAssistantReply({
      genAI,
      trimmedMessages,
      callerContext,
    });

    if (!reply.trim()) {
      res.write("data: Unable to produce a response right now.\n\n");
      res.write("event: done\n");
      res.write("data: end\n\n");
      return closeStream();
    }

    const simulatedChunks = reply
      .split(/(?<=\.|!|\?|\n)\s+/)
      .map((chunk) => chunk.trim())
      .filter(Boolean);

    // TODO: replace simulated chunking with true SDK streaming once available.
    for (const chunk of simulatedChunks) {
      res.write(`data: ${chunk}\n\n`);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    res.write("event: done\n");
    res.write("data: end\n\n");
    return closeStream();
  } catch (error) {
    console.error("/api/ai/stream error", error);
    const isQuota = error?.status === 429;
    const message = isQuota
      ? "Assistant is temporarily unavailable (AI quota exceeded). Please retry shortly."
      : "Something went wrong. Please try again.";
    res.write(`data: ${message}\n\n`);
    res.write("event: done\n");
    res.write("data: end\n\n");
    return closeStream();
  }
});

export default aiStreamRouter;
