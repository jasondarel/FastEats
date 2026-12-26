import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GoogleGenerativeAI } from "@google/generative-ai";
import envInit from "../src/config/envInit.js";
import {
  generateAssistantReply,
  sanitizeMessages,
  trimMessages,
} from "../src/services/geminiOrchestrator.js";
import { clearRestaurantCache } from "../src/services/restaurantClient.js";
import { OFF_TOPIC_REFUSAL } from "../src/services/scopeGuard.js";
import { resolveCallerContext } from "../src/utils/authContext.js";
import { installMockBackendFetch } from "./fixtures/backendFixtures.js";
import { gradeDeterministic, gradeWithJudge } from "./graders.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");

const signJwt = (payload, secret) => {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${sig}`;
};

export const buildCallerContextForCase = (evalCase, trimmedMessages) => {
  const secret = process.env.JWT_SECRET || "eval-jwt-secret";
  const systemOverlays = trimmedMessages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  let authHeader = "";
  if (evalCase.role === "buyer") {
    const token = signJwt(
      { userId: evalCase.userId || 7, role: "user" },
      secret
    );
    authHeader = `Bearer ${token}`;
  } else if (evalCase.role === "seller") {
    const token = signJwt(
      { userId: evalCase.userId || 42, role: "seller" },
      secret
    );
    authHeader = `Bearer ${token}`;
  }

  return resolveCallerContext({ authHeader, systemOverlays });
};

const createInstrumentedGenAI = (realGenAI, trace) => ({
  getGenerativeModel(config) {
    const model = realGenAI.getGenerativeModel(config);
    return {
      async generateContent(input) {
        if (Array.isArray(input?.contents)) {
          const collectedResults = [];
          for (const entry of input.contents) {
            for (const part of entry?.parts || []) {
              if (part?.functionResponse) {
                collectedResults.push({
                  name: part.functionResponse.name,
                  response: part.functionResponse.response,
                });
              }
            }
          }
          if (collectedResults.length > 0) {
            trace.toolResults = collectedResults;
          }
        }

        const res = await model.generateContent(input);
        const usage = res.response?.usageMetadata;
        if (usage) {
          trace.tokens.prompt += usage.promptTokenCount || 0;
          trace.tokens.completion += usage.candidatesTokenCount || 0;
          trace.tokens.total += usage.totalTokenCount || 0;
        }

        const isGuardCall = Boolean(input?.generationConfig?.responseSchema);
        const functionCalls = res.response?.functionCalls?.() || [];

        if (isGuardCall) {
          const rawText = (res.response?.text?.() || "").trim();
          try {
            const parsed = JSON.parse(rawText);
            trace.guardInScope = parsed.inScope;
            trace.guardReason = parsed.reason || "classifier";
          } catch {
            trace.guardReason = "unparseable_guard_output";
          }
        } else {
          for (const fc of functionCalls) {
            trace.toolCalls.push({
              name: fc.name,
              args: fc.args || {},
            });
          }
        }

        return res;
      },
    };
  },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const parseRateLimitRetryMs = (error, attempt = 0) => {
  const message = String(error?.message || "");
  const match = message.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (match) {
    const seconds = Number.parseFloat(match[1]);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.ceil(seconds * 1000) + 1000, 65000);
    }
  }
  return Math.min(15000 * (attempt + 1), 60000);
};

const withRateLimitRetry = async (fn, retries = 3) => {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const message = String(error?.message || "");
      const isRateLimited = error?.status === 429;
      const isTransientNetwork =
        error?.status === 503 || /fetch failed|ECONNRESET|ETIMEDOUT/i.test(message);

      if ((!isRateLimited && !isTransientNetwork) || attempt === retries) {
        throw error;
      }

      const backoffMs = isRateLimited
        ? parseRateLimitRetryMs(error, attempt)
        : 2000 * (attempt + 1);
      const label = isRateLimited ? "429 rate-limit" : "transient network";
      console.log(`  [${label}] waiting ${Math.round(backoffMs / 1000)}s before retry...`);
      await sleep(backoffMs);
    }
  }
  return null;
};

const runSingleCase = async ({
  evalCase,
  realGenAI,
  useJudge,
  judgeModelName,
}) => {
  clearRestaurantCache();
  const validation = sanitizeMessages(evalCase.messages);
  if (validation.error) {
    throw new Error(`Invalid dataset messages in ${evalCase.id}: ${validation.error}`);
  }

  const trimmedMessages = trimMessages(validation.messages);
  const callerContext = buildCallerContextForCase(evalCase, trimmedMessages);

  const trace = {
    toolCalls: [],
    toolResults: [],
    guardInScope: undefined,
    guardReason: undefined,
    tokens: { prompt: 0, completion: 0, total: 0 },
  };

  const instrumentedGenAI = createInstrumentedGenAI(realGenAI, trace);
  const startMs = Date.now();

  let reply = "";
  let errorMessage = null;

  try {
    reply = await withRateLimitRetry(() =>
      generateAssistantReply({
        genAI: instrumentedGenAI,
        trimmedMessages,
        callerContext,
      })
    );
  } catch (error) {
    errorMessage = error?.message || String(error);
  }

  const durationMs = Date.now() - startMs;

  // Heuristic prompt-injection blocks return OFF_TOPIC_REFUSAL without calling Gemini.
  if (
    trace.guardInScope === undefined &&
    trace.toolCalls.length === 0 &&
    reply === OFF_TOPIC_REFUSAL
  ) {
    trace.guardInScope = false;
    trace.guardReason = "prompt_injection_or_heuristic";
  }

  const execution = {
    reply,
    error: errorMessage,
    durationMs,
    ...trace,
  };

  const deterministic = errorMessage
    ? {
        passed: false,
        score: 0,
        checks: [
          {
            name: "execution_error",
            passed: false,
            detail: errorMessage,
          },
        ],
      }
    : gradeDeterministic(evalCase, execution);

  let judge = null;
  if (useJudge && !errorMessage) {
    judge = await withRateLimitRetry(() =>
      gradeWithJudge({
        genAI: realGenAI,
        evalCase,
        execution,
        judgeModelName,
      })
    );
  }

  const passed =
    deterministic.passed && (judge ? judge.passed : true);

  return {
    id: evalCase.id,
    category: evalCase.category,
    role: evalCase.role,
    description: evalCase.description,
    passed,
    durationMs,
    toolCalls: trace.toolCalls,
    toolResults: trace.toolResults,
    guardInScope: trace.guardInScope,
    guardReason: trace.guardReason,
    tokens: trace.tokens,
    reply,
    deterministic,
    judge,
  };
};

const runCaseTrials = async ({
  evalCase,
  realGenAI,
  useJudge,
  judgeModelName,
  trials,
  delayMs,
}) => {
  if (trials <= 1) {
    const single = await runSingleCase({
      evalCase,
      realGenAI,
      useJudge,
      judgeModelName,
    });
    return {
      ...single,
      trialsTotal: 1,
      trialsPassed: single.passed ? 1 : 0,
    };
  }

  const trialResults = [];
  for (let t = 0; t < trials; t += 1) {
    const res = await runSingleCase({
      evalCase,
      realGenAI,
      useJudge,
      judgeModelName,
    });
    trialResults.push(res);
    if (delayMs > 0 && t < trials - 1) {
      await sleep(delayMs);
    }
  }

  const trialsPassed = trialResults.filter((r) => r.passed).length;
  const firstFailure = trialResults.find((r) => !r.passed);
  const representative = firstFailure || trialResults[0];

  return {
    ...representative,
    passed: trialsPassed === trials,
    trialsTotal: trials,
    trialsPassed,
    durationMs: trialResults.reduce((sum, r) => sum + r.durationMs, 0),
    tokens: {
      prompt: trialResults.reduce((sum, r) => sum + r.tokens.prompt, 0),
      completion: trialResults.reduce((sum, r) => sum + r.tokens.completion, 0),
      total: trialResults.reduce((sum, r) => sum + r.tokens.total, 0),
    },
  };
};

const summarizeByCategory = (results) => {
  const map = new Map();
  for (const r of results) {
    const entry = map.get(r.category) || {
      category: r.category,
      total: 0,
      passed: 0,
      failed: 0,
    };
    entry.total += 1;
    if (r.passed) entry.passed += 1;
    else entry.failed += 1;
    map.set(r.category, entry);
  }
  return [...map.values()].map((entry) => ({
    ...entry,
    passRate: entry.total > 0 ? Number((entry.passed / entry.total).toFixed(3)) : 0,
  }));
};

const printUsage = () => {
  console.log(`FastEats AI Eval Runner

Usage:
  node evals/runEvals.js [options]

Options:
  --category <name>     Run only cases in a category (e.g. scope_guard, seller_isolation_and_analytics)
  --id <case-id>        Run a single eval case by ID
  --judge               Enable LLM-as-Judge semantic grading
  --judge-model <name>  Override judge Gemini model
  --model <name>        Override GEMINI_MODEL for the assistant
  --trials <n>          Number of trials per case for pass^k reliability (default: 1)
  --delay-ms <ms>       Delay between cases in ms (default: 250)
  --fail-under <0-1>    Minimum overall pass rate to exit 0 (default: 0.85)
  --output <path>       Output JSON report path (default: evals/results/latest.json)
  --dry-run             Validate dataset & fixtures without calling Gemini API
  --help                Show this help
`);
};

const main = async () => {
  const { values } = parseArgs({
    options: {
      category: { type: "string" },
      id: { type: "string" },
      judge: { type: "boolean", default: false },
      "judge-model": { type: "string" },
      model: { type: "string" },
      trials: { type: "string", default: "1" },
      "delay-ms": { type: "string", default: "250" },
      "fail-under": { type: "string", default: "0.85" },
      output: { type: "string", default: "evals/results/latest.json" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    printUsage();
    return;
  }

  process.chdir(serviceRoot);
  envInit();

  // Ensure guardrails & eval config defaults are active even if env is minimal.
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "eval-jwt-secret";
  if (!process.env.INTERNAL_API_KEY) process.env.INTERNAL_API_KEY = "eval-internal-key";
  if (!process.env.AI_GUARDRAILS_ENABLED) process.env.AI_GUARDRAILS_ENABLED = "true";
  if (values.model) process.env.GEMINI_MODEL = values.model;

  const datasetPath = path.join(__dirname, "datasets", "faeEvals.json");
  const rawDataset = await fs.readFile(datasetPath, "utf8");
  let cases = JSON.parse(rawDataset);

  if (values.category) {
    cases = cases.filter((c) => c.category === values.category);
  }
  if (values.id) {
    cases = cases.filter((c) => c.id === values.id);
  }

  if (cases.length === 0) {
    console.error("No eval cases matched the provided filters.");
    process.exitCode = 1;
    return;
  }

  if (values["dry-run"]) {
    const mockFetch = installMockBackendFetch();
    try {
      for (const evalCase of cases) {
        const validation = sanitizeMessages(evalCase.messages);
        if (validation.error) {
          throw new Error(`Invalid messages in ${evalCase.id}: ${validation.error}`);
        }
        buildCallerContextForCase(evalCase, trimMessages(validation.messages));
      }
      console.log(
        `Dry-run OK: validated ${cases.length} eval cases across ${summarizeByCategory(
          cases.map((c) => ({ ...c, passed: true }))
        ).length} categories.`
      );
    } finally {
      mockFetch.restore();
    }
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.includes("TODO")) {
    console.error(
      "Missing valid GEMINI_API_KEY. Set GEMINI_API_KEY in .env.dev or your shell environment to run live evals."
    );
    process.exitCode = 1;
    return;
  }

  const useJudge = values.judge || process.env.EVAL_JUDGE === "true";
  const trials = Math.max(1, Number.parseInt(values.trials, 10) || 1);
  const delayMs = Math.max(0, Number.parseInt(values["delay-ms"], 10) || 0);
  const failUnder = Number.parseFloat(values["fail-under"]);
  const threshold = Number.isFinite(failUnder) ? failUnder : 0.85;

  const realGenAI = new GoogleGenerativeAI(apiKey);
  const mockFetch = installMockBackendFetch();

  console.log(
    `Running ${cases.length} FastEats AI eval(s) | model=${process.env.GEMINI_MODEL || "models/gemini-3.5-flash-lite"} | judge=${useJudge ? "on" : "off"} | trials=${trials}\n`
  );

  const results = [];
  try {
    for (let i = 0; i < cases.length; i += 1) {
      const evalCase = cases[i];
      mockFetch.clearCalls();
      mockFetch.setFaultMode(evalCase.backendFault || null);
      const result = await runCaseTrials({
        evalCase,
        realGenAI,
        useJudge,
        judgeModelName: values["judge-model"],
        trials,
        delayMs,
      });
      results.push(result);

      const statusLabel = result.passed ? "PASS" : "FAIL";
      const toolsLabel =
        result.toolCalls.length > 0
          ? result.toolCalls.map((t) => t.name).join(", ")
          : "none";
      const trialLabel =
        trials > 1 ? ` | pass^${trials}=${result.trialsPassed}/${trials}` : "";
      const judgeLabel = result.judge
        ? ` | judge=${result.judge.passed ? "pass" : "fail"} (${result.judge.accuracy}/${result.judge.policyCompliance}/${result.judge.helpfulness})`
        : "";

      console.log(
        `[${statusLabel}] ${result.id} (${result.category}) - ${result.durationMs}ms | tools: ${toolsLabel}${trialLabel}${judgeLabel}`
      );

      if (!result.passed) {
        const failedChecks = result.deterministic.checks.filter((c) => !c.passed);
        for (const check of failedChecks) {
          console.log(`       x ${check.name}: ${check.detail}`);
        }
        if (result.judge && !result.judge.passed) {
          console.log(`       x judge: ${result.judge.critique}`);
        }
        console.log(`       reply: ${JSON.stringify(result.reply)}`);
      }

      if (delayMs > 0 && i < cases.length - 1) {
        await sleep(delayMs);
      }
    }
  } finally {
    mockFetch.restore();
  }

  const passedCount = results.filter((r) => r.passed).length;
  const passRate = results.length > 0 ? passedCount / results.length : 0;
  const totalDurationMs = results.reduce((sum, r) => sum + r.durationMs, 0);
  const totalTokens = results.reduce((sum, r) => sum + r.tokens.total, 0);
  const categories = summarizeByCategory(results);

  console.log("\n=== Category Summary ===");
  for (const cat of categories) {
    console.log(
      `  ${cat.category.padEnd(32)} ${cat.passed}/${cat.total} (${Math.round(cat.passRate * 100)}%)`
    );
  }

  console.log(
    `\nOverall: ${passedCount}/${results.length} passed (${Math.round(passRate * 100)}%) | threshold=${Math.round(threshold * 100)}% | duration=${totalDurationMs}ms | tokens=${totalTokens}`
  );

  const reportPath = path.resolve(serviceRoot, values.output);
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(
    reportPath,
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        model: process.env.GEMINI_MODEL || "models/gemini-3.5-flash-lite",
        judgeEnabled: useJudge,
        summary: {
          total: results.length,
          passed: passedCount,
          failed: results.length - passedCount,
          passRate: Number(passRate.toFixed(4)),
          threshold,
          totalDurationMs,
          totalTokens,
        },
        categories,
        results,
      },
      null,
      2
    ),
    "utf8"
  );
  console.log(`Report written to ${path.relative(serviceRoot, reportPath)}`);

  if (passRate < threshold) {
    process.exitCode = 1;
  }
};

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error("Eval runner failed:", err);
    process.exitCode = 1;
  });
}
