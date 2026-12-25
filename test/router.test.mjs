import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { processHookEvent } from "../src/guard-hook.mjs";
import { readQuotaSnapshots } from "../src/quota.mjs";
import { extractRoleSpecsFromPrompt, parseSpec, resolveRoute } from "../src/router.mjs";
import { issueTickets } from "../src/tickets.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const { config } = loadConfig(path.join(pkgRoot, "config.default.json"));

function makeQuota(overrides = {}) {
  const base = {
    claude: {
      providerKey: "claude",
      providerInstanceId: "claudeAgent",
      ready: true,
      tracked: true,
      stale: false,
      session: { found: true, usedPercent: 5, remainingPercent: 95, resetsAt: "2099-01-01T00:00:00Z" },
      weekly: { found: true, usedPercent: 10, remainingPercent: 90, resetsAt: "2099-01-07T00:00:00Z" },
    },
    gpt: {
      providerKey: "gpt",
      providerInstanceId: "codex",
      ready: true,
      tracked: true,
      stale: false,
      session: { found: true, usedPercent: 10, remainingPercent: 90, resetsAt: "2099-01-01T00:00:00Z" },
      weekly: { found: true, usedPercent: 20, remainingPercent: 80, resetsAt: "2099-01-07T00:00:00Z" },
    },
    "gpt-sci": {
      providerKey: "gpt-sci",
      providerInstanceId: "codex_sci",
      ready: false,
      reason: "cache missing (codex_sci.json)",
      tracked: true,
      stale: false,
      session: null,
      weekly: null,
    },
    gemini: {
      providerKey: "gemini",
      providerInstanceId: "antigravity",
      ready: true,
      tracked: true,
      stale: false,
      session: { found: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2099-01-01T00:00:00Z" },
      weekly: { found: true, usedPercent: 40, remainingPercent: 60, resetsAt: "2099-01-07T00:00:00Z" },
    },
    deepseek: {
      providerKey: "deepseek",
      providerInstanceId: "opencode",
      ready: true,
      tracked: false,
      stale: false,
      session: null,
      weekly: null,
    },
    glm: {
      providerKey: "glm",
      providerInstanceId: "opencode",
      ready: true,
      tracked: false,
      stale: false,
      session: null,
      weekly: null,
    },
  };
  for (const [k, v] of Object.entries(overrides)) {
    base[k] = { ...base[k], ...v };
  }
  return { snapshots: base, warnings: [] };
}

test("Auto mode: acemi-player and pro-player share identical defaults, preferred, and margin", () => {
  const q = makeQuota();
  const acemi = resolveRoute(config, q, { role: "acemi-player" });
  const pro = resolveRoute(config, q, { role: "pro-player" });
  assert.equal(acemi.ok, true);
  assert.equal(pro.ok, true);
  assert.deepEqual(acemi.target, pro.target);
  assert.equal(acemi.target.providerInstanceId, "claudeAgent");
  assert.equal(acemi.target.model, "claude-sonnet-5-6");
  assert.deepEqual(acemi.target.options, { effort: "medium" });

  // Verify codex and gemini defaults match new ladders (0..4)
  const acemiGpt = resolveRoute(config, q, { spec: "@acemi-player gpt" });
  assert.equal(acemiGpt.target.model, "gpt-6.2-sol");
  assert.deepEqual(acemiGpt.target.options, { reasoningEffort: "medium" });

  const acemiGemini = resolveRoute(config, q, { spec: "@acemi-player gemini" });
  assert.equal(acemiGemini.target.model, "gemini-helium");
  assert.deepEqual(acemiGemini.target.options, { thought_level: "medium" });
});

test("Advisor Claude default is opus-5-6 high (rung 5) and Codex/Gemini ladders have 5 rungs (0..4)", () => {
  const q = makeQuota();
  const advClaude = resolveRoute(config, q, { spec: "@advisor claude" });
  assert.equal(advClaude.target.model, "claude-opus-5-6");
  assert.deepEqual(advClaude.target.options, { effort: "high" });
  assert.equal(advClaude.assignments[0].ladderIndex, 5);

  const codexMax = resolveRoute(config, q, { spec: "@advisor gpt +9" });
  assert.equal(codexMax.target.model, "gpt-6.3-astra");
  assert.deepEqual(codexMax.target.options, { reasoningEffort: "high" });
  assert.equal(codexMax.assignments[0].ladderIndex, 4);

  const geminiMin = resolveRoute(config, q, { spec: "@acemi-player gemini -9" });
  assert.equal(geminiMin.target.model, "gemini-helium");
  assert.deepEqual(geminiMin.target.options, { thought_level: "low" });
  assert.equal(geminiMin.assignments[0].ladderIndex, 0);

  const geminiMax = resolveRoute(config, q, { spec: "@advisor gemini +9" });
  assert.equal(geminiMax.target.model, "gemini-4-neon");
  assert.deepEqual(geminiMax.target.options, { thought_level: "xhigh" });
  assert.equal(geminiMax.assignments[0].ladderIndex, 4);
});

test("Auto free fallback: below 20% threshold falls back to deepseek first, then glm if deepseek unavailable", () => {
  const allLow = makeQuota({
    claude: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    gemini: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
  });

  // 1. DeepSeek ready -> selects deepseek and advertises glm as fallbackTarget
  const resDs = resolveRoute(config, allLow, { role: "frontend" });
  assert.equal(resDs.ok, true);
  assert.equal(resDs.mode, "auto_free_fallback");
  assert.equal(resDs.target.providerInstanceId, "opencode");
  assert.equal(resDs.target.model, "opencode/deepseek-v4.1-flash-free");
  assert.deepEqual(resDs.target.options, { variant: "high" });
  assert.equal(resDs.fallbackProvider, "glm");
  assert.equal(resDs.fallbackTarget.model, "openrouter/z-ai/glm-5.3:free");

  // 2. DeepSeek unavailable (or failedProviders: ["deepseek"]) -> selects glm
  const dsDown = makeQuota({
    claude: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    gemini: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    deepseek: { ready: false, reason: "model missing in opencode catalog" },
  });
  const resGlm = resolveRoute(config, dsDown, { role: "frontend" });
  assert.equal(resGlm.ok, true);
  assert.equal(resGlm.mode, "auto_free_fallback");
  assert.equal(resGlm.target.model, "openrouter/z-ai/glm-5.3:free");
  assert.deepEqual(resGlm.target.options, { variant: "high" });

  // Runtime retry with failedProviders: ["deepseek"]
  const resRetry = resolveRoute(config, allLow, { role: "frontend", failedProviders: ["deepseek"] });
  assert.equal(resRetry.ok, true);
  assert.equal(resRetry.target.model, "openrouter/z-ai/glm-5.3:free");

  // 3. Both deepseek and glm unavailable (or !free specified) -> blocked
  const noFree = resolveRoute(config, allLow, { spec: "@frontend !free" });
  assert.equal(noFree.ok, false);
  assert.equal(noFree.blocked, true);
  assert.equal(noFree.earliestResetAt, "2099-01-07T00:00:00Z");
});

test("Auto + drain: allows usage below 20% threshold on paid providers, still blocks 5h 100% session or 0% weekly", () => {
  const q = makeQuota({
    claude: {
      session: { found: true, usedPercent: 100, remainingPercent: 0, resetsAt: "2099-01-01T01:00:00Z" },
      weekly: { found: true, usedPercent: 85, remainingPercent: 15, resetsAt: "2099-01-07T00:00:00Z" },
    },
    gpt: { weekly: { found: true, usedPercent: 100, remainingPercent: 0, resetsAt: "2099-01-07T00:00:00Z" } },
    gemini: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  const res = resolveRoute(config, q, { role: "acemi-player", drain: true });
  assert.equal(res.ok, true);
  assert.equal(res.target.providerInstanceId, "antigravity");
  assert.equal(res.target.model, "gemini-helium");
});

test("Preferred + margin: frontend (margin 15%) vs backend (margin 10%)", () => {
  const q = makeQuota({
    claude: { weekly: { found: true, usedPercent: 20, remainingPercent: 80, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 35, remainingPercent: 65, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  // frontend margin is 15%, gap is 15% (65 >= 80 - 15) -> preferred gpt wins
  const resFe = resolveRoute(config, q, { role: "frontend" });
  assert.equal(resFe.target.providerInstanceId, "codex");
  assert.match(resFe.assignments[0].selectedBy, /preferred_within_margin/);

  // backend prefers claude (margin 10%): claude 65% vs gpt 80% -> gap 15% > 10% -> gpt wins
  const q2 = makeQuota({
    claude: { weekly: { found: true, usedPercent: 35, remainingPercent: 65, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 20, remainingPercent: 80, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  const resBe = resolveRoute(config, q2, { role: "backend" });
  assert.equal(resBe.target.providerInstanceId, "codex");
});

test("Multi-provider pool (@acemi-player x5 claude gemini +2 drain), exclusions (!gpt), exact rung (=5), and explicit counts (2:claude 3:gemini)", () => {
  const q = makeQuota({
    claude: { weekly: { found: true, usedPercent: 85, remainingPercent: 15, resetsAt: "2099-01-07T00:00:00Z" } },
    gemini: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 5, remainingPercent: 95, resetsAt: "2099-01-07T00:00:00Z" } },
  });

  // 1. Multi-provider pool ignores gpt (even though gpt has 95%) and spreads 5 slots across claude+gemini with +2 and drain
  const poolRes = resolveRoute(config, q, { spec: "@acemi-player x5 claude gemini +2 drain" });
  assert.equal(poolRes.ok, true);
  assert.equal(poolRes.mode, "pool_spread");
  assert.equal(poolRes.assignments.length, 5);
  assert.deepEqual(
    poolRes.assignments.map((a) => a.providerKey),
    ["claude", "gemini", "claude", "gemini", "claude"],
  );
  assert.equal(poolRes.assignments[0].target.model, "claude-opus-5-6"); // 2 + 2 = 4 (opus medium)
  assert.deepEqual(poolRes.assignments[0].target.options, { effort: "medium" });
  assert.equal(poolRes.assignments[1].target.model, "gemini-4-neon"); // 1 + 2 = 3 (neon high)
  assert.deepEqual(poolRes.assignments[1].target.options, { thought_level: "high" });

  // 2. Family exclusion !gpt excludes both gpt and gpt-sci
  const qBothGpt = makeQuota({
    "gpt-sci": {
      ready: true,
      reason: null,
      session: { found: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2099-01-01T00:00:00Z" },
      weekly: { found: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2099-01-07T00:00:00Z" },
    },
  });
  const noGpt = resolveRoute(config, qBothGpt, { spec: "@acemi-player x4 spread !gpt" });
  assert.equal(noGpt.ok, true);
  assert.deepEqual(noGpt.assignments.map((a) => a.providerKey), ["claude", "gemini", "claude", "gemini"]);

  // 3. Exact rung override =5 / =2
  const exactClaude = resolveRoute(config, makeQuota(), { spec: "@frontend claude =5" });
  assert.equal(exactClaude.ok, true);
  assert.equal(exactClaude.target.model, "claude-opus-5-6");
  assert.deepEqual(exactClaude.target.options, { effort: "high" });

  const exactDs = resolveRoute(config, makeQuota(), { spec: "@acemi-player deepseek =2" });
  assert.equal(exactDs.ok, true);
  assert.equal(exactDs.target.model, "opencode/deepseek-v4.1-flash-free");
  assert.deepEqual(exactDs.target.options, { variant: "max" });

  // 4. Explicit per-provider counts: 2:claude 3:gemini +1 drain
  const exactCounts = resolveRoute(config, q, { spec: "@acemi-player 2:claude 3:gemini +1 drain" });
  assert.equal(exactCounts.ok, true);
  assert.equal(exactCounts.mode, "explicit_counts");
  assert.deepEqual(
    exactCounts.assignments.map((a) => a.providerKey),
    ["claude", "claude", "gemini", "gemini", "gemini"],
  );
});

test("Explicit pin blocks below threshold unless drain is set (does NOT silently jump to free)", () => {
  const q = makeQuota({
    gpt: { weekly: { found: true, usedPercent: 88, remainingPercent: 12, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  const blocked = resolveRoute(config, q, { spec: "@frontend gpt" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);

  const drained = resolveRoute(config, q, { spec: "@frontend gpt drain" });
  assert.equal(drained.ok, true);
  assert.equal(drained.target.providerInstanceId, "codex");
});

test("Explicit free, deepseek, and glm ladders work cleanly", () => {
  const q = makeQuota();
  const ds = resolveRoute(config, q, { spec: "@acemi-player deepseek +1" });
  assert.equal(ds.ok, true);
  assert.equal(ds.target.model, "opencode/deepseek-v4.1-flash-free");
  assert.deepEqual(ds.target.options, { variant: "high" });

  const glm = resolveRoute(config, q, { spec: "@acemi-player glm +2" });
  assert.equal(glm.ok, true);
  assert.equal(glm.target.model, "openrouter/z-ai/glm-5.3:free");
  assert.deepEqual(glm.target.options, { variant: "max" });

  const freePool = resolveRoute(config, q, { spec: "@acemi-player free" });
  assert.equal(freePool.ok, true);
  assert.equal(freePool.target.model, "opencode/deepseek-v4.1-flash-free");
  assert.equal(freePool.fallbackProvider, "glm");
});

test("Quota reader checks opencode catalog models for deepseek -> glm fallback and handles passed resetsAt", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-router-test-"));
  try {
    const now = Date.parse("2026-12-25T12:00:00Z");
    fs.writeFileSync(
      path.join(tmpDir, "claudeAgent.json"),
      JSON.stringify({
        enabled: true,
        installed: true,
        status: "ready",
        usageLimits: {
          checkedAt: "2026-12-25T11:55:00Z",
          windows: [
            { id: "five_hour", kind: "session", usedPercent: 100, resetsAt: "2026-12-25T11:00:00Z" },
            { id: "seven_day", kind: "weekly", usedPercent: 90, resetsAt: "2026-12-31T15:00:00Z" },
          ],
        },
      }),
    );
    // OpenCode cache contains ONLY glm-5.3:free (deepseek removed from Zen)
    fs.writeFileSync(
      path.join(tmpDir, "opencode.json"),
      JSON.stringify({
        enabled: true,
        installed: true,
        status: "ready",
        checkedAt: "2026-12-25T11:55:00Z",
        models: [
          { slug: "openrouter/z-ai/glm-5.3:free", name: "GLM 5.3 (free)" },
        ],
      }),
    );

    const snap = readQuotaSnapshots(config, { cacheDir: tmpDir, nowMs: now });
    assert.equal(snap.snapshots.claude.session.resetPassed, true);
    assert.equal(snap.snapshots.deepseek.ready, false);
    assert.equal(snap.snapshots.glm.ready, true);

    // Since claude is 10% (<20%) and deepseek is absent from opencode.json, auto falls back to glm
    const res = resolveRoute(config, snap, { role: "acemi-player" });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "auto_free_fallback");
    assert.equal(res.target.model, "openrouter/z-ai/glm-5.3:free");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Deterministic prompt extractor parses complex Turkish/English prompts accurately", () => {
  const s1 = extractRoleSpecsFromPrompt(
    config,
    "@acemi-player x5 claude gemini +2 drain ile şu oyunu test et",
  );
  assert.equal(s1.length, 1);
  assert.equal(s1[0].canonicalSpec, "@acemi-player x5 claude gemini +2 drain");

  const s2 = extractRoleSpecsFromPrompt(
    config,
    "@backend claude =5 drain. Sonra @advisor cross ile incele",
  );
  assert.equal(s2.length, 2);
  assert.equal(s2[0].canonicalSpec, "@backend claude =5 drain");
  assert.equal(s2[1].canonicalSpec, "@advisor cross");

  // Comma stops modifier capture so 'claude' after comma is NOT swallowed
  const s3 = extractRoleSpecsFromPrompt(
    config,
    "@frontend +1, claude kodunu incele",
  );
  assert.equal(s3.length, 1);
  assert.equal(s3[0].canonicalSpec, "@frontend +1");

  // Email is never treated as a role tag
  const s4 = extractRoleSpecsFromPrompt(
    config,
    "Bunu test@frontend.com adresine gönder",
  );
  assert.equal(s4.length, 0);
});

test("Guard hook deterministically cross-checks raw prompt against route_resolve AND enforces delegate_task ticket", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-guard-test-"));
  const cfgPath = path.join(pkgRoot, "config.default.json");
  try {
    const opts = { stateDir, configPath: cfgPath, nowMs: 1_700_000_000_000 };

    // 1. Classic flow without @role
    const classicPrompt = processHookEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "s1",
      prompt: "Bunu normal alt ajanla incele (mail: test@frontend.com)",
    }, opts);
    assert.equal(classicPrompt.action, "guard_disabled_classic");

    const classicAllow = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "classic work",
        target: { providerInstanceId: "claudeAgent", model: "claude-opus-5-6", options: { effort: "high" } },
      },
    }, opts);
    assert.equal(classicAllow.action, "allow_classic_t3");

    // 2. Prompt with complex deterministic @role spec
    const enable = processHookEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "s1",
      prompt: "@acemi-player x5 claude gemini +2 drain ile ekranı test et",
    }, opts);
    assert.equal(enable.action, "guard_enabled");
    assert.equal(enable.expectedSpecs[0].canonicalSpec, "@acemi-player x5 claude gemini +2 drain");

    // 3. LLM forgets '+2' and 'drain' when calling route_resolve -> DENIED deterministically!
    const routeMismatch = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3_role_router__route_resolve",
      tool_input: { spec: "@acemi-player x5 claude gemini" },
    }, opts);
    assert.equal(routeMismatch.action, "deny_route_mismatch");
    assert.equal(routeMismatch.output.hookSpecificOutput.permissionDecision, "deny");
    assert.match(routeMismatch.output.hookSpecificOutput.permissionDecisionReason, /\+2 drain/);

    // 4. LLM calls route_resolve with exact matching params -> ALLOWED!
    const routeOk = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3_role_router__route_resolve",
      tool_input: { spec: "@acemi-player x5 claude gemini +2 drain" },
    }, opts);
    assert.equal(routeOk.action, "allow_route_resolve_verified");

    // 5. Direct delegate_task without ticket -> DENIED
    const deniedDelegate = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "do work",
        target: { providerInstanceId: "claudeAgent", model: "claude-opus-5-6", options: { effort: "medium" } },
      },
    }, opts);
    assert.equal(deniedDelegate.action, "deny");

    // 6. Issue ticket -> tampered option denied, exact target allowed once
    issueTickets([
      { target: { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", model: "claude-opus-5-6", options: { effort: "medium" } } },
    ], opts);

    const tampered = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "do work",
        target: { providerInstanceId: "claudeAgent", model: "claude-opus-5-6", options: { effort: "high" } },
      },
    }, opts);
    assert.equal(tampered.action, "deny");

    const allowed = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "do work",
        target: { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", model: "claude-opus-5-6", options: { effort: "medium" } },
      },
    }, opts);
    assert.equal(allowed.action, "allow_ticket");

    // 7. Next normal prompt returns to classic T3 flow
    const backToClassic = processHookEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "s1",
      prompt: "Şimdi normal bir iş yapalım",
    }, opts);
    assert.equal(backToClassic.action, "guard_disabled_classic");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Family preferred: preferred 'gpt' picks gpt-sci (100%) over personal gpt (53%)", () => {
  const q = makeQuota({
    claude: { weekly: { found: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 47, remainingPercent: 53, resetsAt: "2099-01-07T00:00:00Z" } },
    "gpt-sci": {
      ready: true,
      reason: null,
      session: { found: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2099-01-01T00:00:00Z" },
      weekly: { found: true, usedPercent: 0, remainingPercent: 100, resetsAt: "2099-01-07T00:00:00Z" },
    },
    gemini: { weekly: { found: true, usedPercent: 4, remainingPercent: 96, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  const res = resolveRoute(config, q, { role: "frontend" });
  assert.equal(res.ok, true);
  assert.equal(res.target.providerInstanceId, "codex_sci");
  assert.equal(res.target.model, "gpt-6.3-astra");
  assert.deepEqual(res.target.options, { reasoningEffort: "medium" });
});

test("parseSpec rejects unknown tokens clearly", () => {
  const parsed = parseSpec(config, "@frontend nonexistent-flag");
  assert.deepEqual(parsed.unknownTokens, ["nonexistent-flag"]);
  const res = resolveRoute(config, makeQuota(), { spec: "@frontend nonexistent-flag" });
  assert.equal(res.ok, false);
});

test("MCP server responds cleanly to initialize, tools/list, and route_resolve over stdio", async () => {
  const child = spawn(process.execPath, [path.join(pkgRoot, "src", "mcp-server.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, T3_ROUTER_CONFIG: path.join(pkgRoot, "config.default.json") },
  });

  const responses = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  const sendReq = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  sendReq({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  sendReq({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  sendReq({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "route_resolve", arguments: { spec: "@acemi-player x5 claude gemini +2 drain" } },
  });

  const deadline = Date.now() + 5000;
  while (responses.length < 3 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill();

  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.name, "t3-role-router");
  assert.equal(responses[0].result.serverInfo.version, "2.0.0");
  const toolNames = responses[1].result.tools.map((t) => t.name);
  assert.deepEqual(toolNames, ["route_resolve", "route_status", "route_list_roles", "route_sync_config"]);

  const payload = JSON.parse(responses[2].result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.role, "acemi-player");
  assert.equal(payload.assignments.length, 5);
});
