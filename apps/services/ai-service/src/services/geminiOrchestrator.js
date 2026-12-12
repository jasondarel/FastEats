import { GoogleGenerativeAI, FunctionCallingMode } from "@google/generative-ai";
import systemPrompt from "../../ai/systemPrompt.js";
import { RESTAURANT_TOOLS, executeRestaurantTool } from "../ai/tools.js";
import {
  evaluateScopeGuard,
  OFF_TOPIC_REFUSAL,
  sanitizeReplyNavigation,
} from "./scopeGuard.js";

const MAX_MESSAGES = 12;
const MAX_TOTAL_CHARS = 8000;
const MAX_SINGLE_MESSAGE = 2000;
const MAX_TOOL_ROUNDS = 4;

const generationConfig = {
  temperature: 0.15,
  topP: 0.8,
  maxOutputTokens: 1024,
};

export const getGeminiClient = () => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    return null;
  }
  return new GoogleGenerativeAI(key);
};

const asGeminiRole = (role) => (role === "assistant" ? "model" : "user");

export const sanitizeMessages = (messages = []) => {
  if (!Array.isArray(messages)) {
    return { error: "messages must be an array" };
  }

  const normalized = [];

  for (const entry of messages) {
    if (!entry || typeof entry !== "object") {
      return { error: "each message must be an object" };
    }

    const { role, content } = entry;
    if (!role || !["user", "assistant", "system"].includes(role)) {
      return { error: "invalid message role" };
    }
    if (typeof content !== "string") {
      return { error: "message content must be a string" };
    }
    if (!content.trim()) {
      continue;
    }
    if (content.length > MAX_SINGLE_MESSAGE) {
      return {
        error: `message content exceeds ${MAX_SINGLE_MESSAGE} characters`,
      };
    }
    normalized.push({ role, content: content.trim() });
  }

  return { messages: normalized };
};

export const trimMessages = (messages) => {
  let totalChars = 0;
  const trimmed = [];

  for (
    let i = messages.length - 1;
    i >= 0 && trimmed.length < MAX_MESSAGES;
    i -= 1
  ) {
    const msg = messages[i];
    const nextTotal = totalChars + msg.content.length;
    if (nextTotal > MAX_TOTAL_CHARS) {
      break;
    }
    trimmed.unshift(msg);
    totalChars = nextTotal;
  }

  return trimmed;
};

const buildSystemInstruction = (callerContext) => {
  const parts = [systemPrompt];

  if (callerContext?.isSeller) {
    parts.push(
      "Access rule: This user is logged in as a restaurant owner (seller). Restaurant and menu discovery tools for browsing other restaurants are disabled for seller accounts. Focus strictly on seller management routes and site help."
    );
  } else if (callerContext?.isGuest) {
    parts.push(
      "Access rule: This user is not logged in (guest). You may look up and share restaurant and menu recommendations, but do not emit GOTO:/restaurant/<id>/menu, GOTO:/menu-details/<id>, or GOTO:/home because those routes require login—advise them to sign in at /login if they want to open a menu or order."
    );
  } else {
    parts.push(
      "Access rule: This user is logged in as a buyer. You may use restaurant and menu tools and buyer routes such as /home, /restaurant/<id>/menu, /menu-details/<id>, /cart, /orders, and /order-summary/<id>."
    );
  }

  return parts.filter(Boolean).join("\n\n");
};

export const generateAssistantReply = async ({
  genAI,
  trimmedMessages,
  callerContext,
}) => {
  const contents = trimmedMessages
    .filter((msg) => msg.role !== "system")
    .map((msg) => ({
      role: asGeminiRole(msg.role),
      parts: [{ text: msg.content }],
    }));

  if (!contents.length) {
    const err = new Error("user or assistant messages required");
    err.statusCode = 400;
    throw err;
  }

  const guardResult = await evaluateScopeGuard({
    genAI,
    contents,
    callerContext,
  });
  if (!guardResult.inScope) {
    return OFF_TOPIC_REFUSAL;
  }

  const allowRestaurantTools = Boolean(callerContext?.canBrowseRestaurants);
  const modelName = process.env.GEMINI_MODEL || "models/gemini-flash-latest";

  const modelConfig = {
    model: modelName,
    systemInstruction: buildSystemInstruction(callerContext),
  };

  if (allowRestaurantTools) {
    modelConfig.tools = RESTAURANT_TOOLS;
  }

  const model = genAI.getGenerativeModel(modelConfig);

  if (!allowRestaurantTools) {
    const result = await model.generateContent({ contents, generationConfig });
    return sanitizeReplyNavigation(result.response?.text?.() || "", callerContext);
  }

  const conversation = [...contents];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const result = await model.generateContent({
      contents: conversation,
      generationConfig,
    });

    const functionCalls = result.response?.functionCalls?.() || [];
    if (!functionCalls.length) {
      return sanitizeReplyNavigation(result.response?.text?.() || "", callerContext);
    }

    const modelContent = result.response?.candidates?.[0]?.content || {
      role: "model",
      parts: functionCalls.map((fc) => ({ functionCall: fc })),
    };
    conversation.push(modelContent);

    const toolResponses = await Promise.all(
      functionCalls.map(async (fc) => ({
        functionResponse: {
          name: fc.name,
          response: await executeRestaurantTool(fc.name, fc.args),
        },
      }))
    );

    conversation.push({
      role: "user",
      parts: toolResponses,
    });
  }

  const finalResult = await model.generateContent({
    contents: conversation,
    generationConfig,
    toolConfig: {
      functionCallingConfig: { mode: FunctionCallingMode.NONE },
    },
  });

  return sanitizeReplyNavigation(
    finalResult.response?.text?.() || "",
    callerContext
  );
};
