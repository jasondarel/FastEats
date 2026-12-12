import express from "express";
import rateLimit from "express-rate-limit";
import {
  generateAssistantReply,
  getGeminiClient,
  sanitizeMessages,
  trimMessages,
} from "../src/services/geminiOrchestrator.js";
import { resolveCallerContext } from "../src/utils/authContext.js";

const aiRouter = express.Router();

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number.parseInt(process.env.AI_RATE_LIMIT_MAX || "", 10) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || "global",
});

aiRouter.post("/chat", limiter, async (req, res) => {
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
    return res
      .status(400)
      .json({ error: "user or assistant messages required" });
  }

  const callerContext = resolveCallerContext({
    authHeader: req.headers.authorization,
    systemOverlays,
  });

  try {
    const reply = await generateAssistantReply({
      genAI,
      trimmedMessages,
      callerContext,
    });

    if (!reply.trim()) {
      return res.status(500).json({ error: "empty response from model" });
    }

    return res.json({ reply });
  } catch (error) {
    console.error("/api/ai/chat error", error);
    const status = error?.statusCode === 400 ? 400 : error?.status === 429 ? 429 : 500;
    const message =
      status === 400
        ? error.message
        : status === 429
          ? "Assistant is temporarily unavailable (AI quota exceeded). Please retry shortly."
          : "Something went wrong. Please try again.";
    return res.status(status).json({ error: message });
  }
});

export default aiRouter;
