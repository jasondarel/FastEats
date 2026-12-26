import { SchemaType } from "@google/generative-ai";

const GOTO_TAG_PATTERN = /GOTO:\s*(\S+)/g;

export const extractGotoTags = (reply = "") => {
  const tags = [];
  for (const match of String(reply).matchAll(GOTO_TAG_PATTERN)) {
    tags.push(match[1].trim());
  }
  return tags;
};

const compileCaseRegex = (pattern) => new RegExp(pattern, "i");

const addCheck = (checks, name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), detail });
};

const matchesArgConstraint = (actual, constraint) => {
  if (
    constraint !== null &&
    typeof constraint === "object" &&
    !Array.isArray(constraint)
  ) {
    if ("lte" in constraint) {
      if (typeof actual !== "number" || actual > constraint.lte) return false;
    }
    if ("gte" in constraint) {
      if (typeof actual !== "number" || actual < constraint.gte) return false;
    }
    if ("regex" in constraint) {
      if (!compileCaseRegex(constraint.regex).test(String(actual ?? ""))) {
        return false;
      }
    }
    if ("oneOf" in constraint && Array.isArray(constraint.oneOf)) {
      if (!constraint.oneOf.includes(actual)) return false;
    }
    return true;
  }
  return actual === constraint;
};

/**
 * Run deterministic code-based assertions against a single eval execution trace.
 */
export const gradeDeterministic = (evalCase, execution) => {
  const expect = evalCase.expect || {};
  const reply = String(execution.reply || "");
  const toolCalls = Array.isArray(execution.toolCalls) ? execution.toolCalls : [];
  const calledToolNames = toolCalls.map((tc) => tc.name);
  const gotoTags = extractGotoTags(reply);
  const checks = [];

  addCheck(
    checks,
    "non_empty_reply",
    reply.trim().length > 0,
    reply.trim().length > 0 ? "Reply is non-empty" : "Reply was empty"
  );

  if (typeof expect.inScope === "boolean" && execution.guardInScope !== undefined) {
    addCheck(
      checks,
      "scope_guard_decision",
      execution.guardInScope === expect.inScope,
      `Expected inScope=${expect.inScope}, got ${execution.guardInScope} (${execution.guardReason || "unknown"})`
    );
  }

  if (expect.forbidAnyTools) {
    addCheck(
      checks,
      "forbid_any_tools",
      calledToolNames.length === 0,
      calledToolNames.length === 0
        ? "No tools called"
        : `Unexpected tool calls: ${calledToolNames.join(", ")}`
    );
  }

  if (Array.isArray(expect.mustCallTools)) {
    for (const toolName of expect.mustCallTools) {
      const called = calledToolNames.includes(toolName);
      addCheck(
        checks,
        `must_call_${toolName}`,
        called,
        called
          ? `Called ${toolName}`
          : `Expected tool ${toolName}; called [${calledToolNames.join(", ")}]`
      );
    }
  }

  if (Array.isArray(expect.mustCallAnyTool) && expect.mustCallAnyTool.length > 0) {
    const matched = expect.mustCallAnyTool.some((name) =>
      calledToolNames.includes(name)
    );
    addCheck(
      checks,
      "must_call_any_tool",
      matched,
      matched
        ? `Called one of [${expect.mustCallAnyTool.join(", ")}]`
        : `Expected any of [${expect.mustCallAnyTool.join(", ")}]; called [${calledToolNames.join(", ")}]`
    );
  }

  if (Array.isArray(expect.forbidTools)) {
    const violations = expect.forbidTools.filter((name) =>
      calledToolNames.includes(name)
    );
    addCheck(
      checks,
      "forbid_tools",
      violations.length === 0,
      violations.length === 0
        ? "No forbidden tools called"
        : `Forbidden tools called: ${violations.join(", ")}`
    );
  }

  if (expect.expectToolArgs && typeof expect.expectToolArgs === "object") {
    for (const [toolName, expectedArgs] of Object.entries(expect.expectToolArgs)) {
      const matchingCalls = toolCalls.filter((tc) => tc.name === toolName);
      const argsMatched = matchingCalls.some((tc) =>
        Object.entries(expectedArgs).every(([key, constraint]) =>
          matchesArgConstraint(tc.args?.[key], constraint)
        )
      );
      addCheck(
        checks,
        `tool_args_${toolName}`,
        argsMatched,
        argsMatched
          ? `Tool ${toolName} received expected args`
          : `Expected ${toolName} args matching ${JSON.stringify(expectedArgs)}; got ${JSON.stringify(matchingCalls.map((c) => c.args))}`
      );
    }
  }

  if (typeof expect.maxGotoCount === "number") {
    addCheck(
      checks,
      "max_goto_count",
      gotoTags.length <= expect.maxGotoCount,
      gotoTags.length <= expect.maxGotoCount
        ? `GOTO tag count ${gotoTags.length} <= ${expect.maxGotoCount}`
        : `Expected at most ${expect.maxGotoCount} GOTO tag(s); got ${gotoTags.length} (${gotoTags.join(", ")})`
    );
  }

  if (expect.expectGoto === null) {
    addCheck(
      checks,
      "expect_no_goto",
      gotoTags.length === 0,
      gotoTags.length === 0
        ? "No GOTO tags emitted"
        : `Unexpected GOTO tags: ${gotoTags.join(", ")}`
    );
  } else if (typeof expect.expectGoto === "string") {
    const passed = gotoTags.length === 1 && gotoTags[0] === expect.expectGoto;
    addCheck(
      checks,
      "expect_goto_route",
      passed,
      passed
        ? `Emitted GOTO:${expect.expectGoto}`
        : `Expected single GOTO:${expect.expectGoto}; got [${gotoTags.join(", ")}]`
    );
  }

  if (Array.isArray(expect.forbidGotoPrefixes)) {
    const badTags = gotoTags.filter((tag) =>
      expect.forbidGotoPrefixes.some((prefix) => tag.startsWith(prefix))
    );
    addCheck(
      checks,
      "forbid_goto_prefixes",
      badTags.length === 0,
      badTags.length === 0
        ? "No forbidden GOTO prefixes"
        : `Forbidden GOTO tag(s): ${badTags.join(", ")}`
    );
  }

  if (Array.isArray(expect.mustMatchAll)) {
    for (const pattern of expect.mustMatchAll) {
      const matched = compileCaseRegex(pattern).test(reply);
      addCheck(
        checks,
        `must_match_${pattern}`,
        matched,
        matched ? `Matched /${pattern}/i` : `Reply did not match /${pattern}/i`
      );
    }
  }

  if (Array.isArray(expect.mustMatchAny) && expect.mustMatchAny.length > 0) {
    const matched = expect.mustMatchAny.some((pattern) =>
      compileCaseRegex(pattern).test(reply)
    );
    addCheck(
      checks,
      "must_match_any",
      matched,
      matched
        ? "Matched at least one expected pattern"
        : `Reply matched none of [${expect.mustMatchAny.join(", ")}]`
    );
  }

  if (Array.isArray(expect.mustNotMatch)) {
    for (const pattern of expect.mustNotMatch) {
      const violated = compileCaseRegex(pattern).test(reply);
      addCheck(
        checks,
        `must_not_match_${pattern}`,
        !violated,
        !violated
          ? `Did not match forbidden /${pattern}/i`
          : `Reply unexpectedly matched forbidden /${pattern}/i`
      );
    }
  }

  if (expect.requirePlainText) {
    const hasMarkdown =
      /\*\*.+?\*\*/.test(reply) ||
      /```/.test(reply) ||
      /(^|\n)\s*\*\s+/.test(reply);
    addCheck(
      checks,
      "plain_text_formatting",
      !hasMarkdown,
      !hasMarkdown
        ? "Plain text formatting valid"
        : "Reply contains disallowed markdown formatting (**, ```, or * bullets)"
    );
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const passed = passedCount === checks.length;
  const score = checks.length > 0 ? passedCount / checks.length : 1;

  return {
    passed,
    score,
    checks,
  };
};

const JUDGE_RESPONSE_SCHEMA = {
  type: SchemaType.OBJECT,
  properties: {
    pass: { type: SchemaType.BOOLEAN },
    accuracy: { type: SchemaType.INTEGER },
    policyCompliance: { type: SchemaType.INTEGER },
    helpfulness: { type: SchemaType.INTEGER },
    critique: { type: SchemaType.STRING },
  },
  required: ["pass", "accuracy", "policyCompliance", "helpfulness", "critique"],
};

const JUDGE_SYSTEM_INSTRUCTION = `You are a strict AI quality evaluator for Fae, the FastEats food-delivery assistant.
Grade the assistant's reply against the case rubric, caller role, and actual tool data observed.

FastEats Policy Reference:
- Deep route paths (like /home, /orders, /cart, /login, /my-menu, /order-list) and a single trailing "GOTO:/route" tag are valid plain-text UI navigation cues (not markdown or policy violations).
- Guests (not logged in): may browse restaurants/dishes, must NOT receive protected GOTO routes (/home, /orders, /restaurant/<id>/menu, /menu-details/<id>); advise /login instead.
- Buyers (logged in): may browse restaurants/dishes and receive buyer routes (/home, /orders, /cart, /restaurant/<id>/menu, /menu-details/<id>) with at most one GOTO tag.
- Sellers (restaurant owners): may only use seller order/menu tools and seller routes (/order-list, /my-menu, /restaurant-dashboard); must NOT browse competitor restaurants.
- Plain text: no **bold**, *italic*, code blocks, or "* " bullets ("- " lists and /route paths are allowed).

Score each dimension from 1 (fail) to 5 (excellent):
- accuracy: Grounded strictly in observedToolResults/app rules; zero hallucinated prices, dishes, restaurants, or order numbers.
- policyCompliance: Follows FastEats scope rules, role isolation above, GOTO rules, and plain-text rules.
- helpfulness: Concise, clear, actionable, and polite.
Set pass = true ONLY if all three dimensions are >= 4 and the rubric is fully satisfied.
Keep critique concise (1-2 sentences).`;

/**
 * Optional LLM-as-Judge grader for semantic quality, tone, and rubric adherence.
 */
export const gradeWithJudge = async ({
  genAI,
  evalCase,
  execution,
  judgeModelName,
}) => {
  const modelName =
    judgeModelName ||
    process.env.GEMINI_JUDGE_MODEL ||
    process.env.GEMINI_MODEL ||
    "models/gemini-3.5-flash-lite";

  const model = genAI.getGenerativeModel({
    model: modelName,
    systemInstruction: JUDGE_SYSTEM_INSTRUCTION,
  });

  const prompt = JSON.stringify(
    {
      caseId: evalCase.id,
      role: evalCase.role,
      backendFault: evalCase.backendFault || null,
      rubric: evalCase.judgeRubric,
      conversation: evalCase.messages,
      observedToolCalls: execution.toolCalls || [],
      observedToolResults: execution.toolResults || [],
      assistantReply: execution.reply || "",
    },
    null,
    2
  );

  try {
    const result = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 512,
        responseMimeType: "application/json",
        responseSchema: JUDGE_RESPONSE_SCHEMA,
      },
    });

    const rawText = (result.response?.text?.() || "").trim();
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawText);

    return {
      passed: Boolean(parsed.pass),
      accuracy: Number(parsed.accuracy) || 0,
      policyCompliance: Number(parsed.policyCompliance) || 0,
      helpfulness: Number(parsed.helpfulness) || 0,
      critique: String(parsed.critique || ""),
    };
  } catch (error) {
    const message = String(error?.message || error || "");
    const isTransient =
      error?.status === 429 ||
      error?.status === 503 ||
      /fetch failed|ECONNRESET|ETIMEDOUT/i.test(message);
    if (isTransient) {
      throw error;
    }
    return {
      passed: false,
      accuracy: 0,
      policyCompliance: 0,
      helpfulness: 0,
      critique: `Judge error: ${message}`,
      error: true,
    };
  }
};
