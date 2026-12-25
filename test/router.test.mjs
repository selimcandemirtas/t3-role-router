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
import { parseSpec, resolveRoute } from "../src/router.mjs";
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
    free: {
      providerKey: "free",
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

test("Mode 1: acemi-player picks highest remaining weekly (90% claude > 80% gpt > 60% gemini)", () => {
  const res = resolveRoute(config, makeQuota(), { role: "acemi-player" });
  assert.equal(res.ok, true);
  assert.equal(res.target.providerInstanceId, "claudeAgent");
  assert.equal(res.target.model, "claude-sonnet-5-6");
  assert.deepEqual(res.target.options, { effort: "medium" });
});

test("Mode 1: blocks when all tracked candidates are below 20% remaining", () => {
  const q = makeQuota({
    claude: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
    gemini: { weekly: { found: true, usedPercent: 90, remainingPercent: 10, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  const res = resolveRoute(config, q, { role: "acemi-player" });
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(res.earliestResetAt, "2099-01-07T00:00:00Z");
});

test("Mode 1 + drain: allows usage below 20% threshold, but still blocks 5h 100% session or 0% weekly", () => {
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

test("Preferred + margin: preferred wins within margin (pro-player margin 10%: gpt 65% vs claude 72%)", () => {
  const q = makeQuota({
    claude: { weekly: { found: true, usedPercent: 28, remainingPercent: 72, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 35, remainingPercent: 65, resetsAt: "2099-01-07T00:00:00Z" } },
    gemini: { weekly: { found: true, usedPercent: 50, remainingPercent: 50, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  const res = resolveRoute(config, q, { role: "pro-player" });
  assert.equal(res.ok, true);
  assert.equal(res.target.providerInstanceId, "codex");
  assert.match(res.assignments[0].selectedBy, /preferred_within_margin/);
});

test("Preferred + margin: spills over to highest remaining when gap exceeds margin", () => {
  const q = makeQuota({
    claude: { weekly: { found: true, usedPercent: 20, remainingPercent: 80, resetsAt: "2099-01-07T00:00:00Z" } },
    gpt: { weekly: { found: true, usedPercent: 35, remainingPercent: 65, resetsAt: "2099-01-07T00:00:00Z" } },
  });
  // pro-player margin is 10%, gap is 15% -> claude wins
  const resPro = resolveRoute(config, q, { role: "pro-player" });
  assert.equal(resPro.target.providerInstanceId, "claudeAgent");

  // frontend margin is 15%, gap is 15% (65 >= 80 - 15) -> preferred gpt still wins
  const resFe = resolveRoute(config, q, { role: "frontend" });
  assert.equal(resFe.target.providerInstanceId, "codex");
});

test("Mode 2 pin + ladder shift (+1, +2, -1, -2, clamp) matches Claude ladder exactly", () => {
  const q = makeQuota();
  const down1 = resolveRoute(config, q, { spec: "@acemi-player claude -1" });
  assert.equal(down1.target.model, "claude-sonnet-5-6");
  assert.deepEqual(down1.target.options, { effort: "low" });

  const down2 = resolveRoute(config, q, { spec: "@acemi-player claude -2" });
  assert.equal(down2.target.model, "claude-haiku-5-5");
  assert.deepEqual(down2.target.options, { effort: "medium" });

  const up1 = resolveRoute(config, q, { spec: "@acemi-player claude +1" });
  assert.equal(up1.target.model, "claude-opus-5-6");
  assert.deepEqual(up1.target.options, { effort: "low" });

  const up2 = resolveRoute(config, q, { spec: "@acemi-player claude +2" });
  assert.equal(up2.target.model, "claude-opus-5-6");
  assert.deepEqual(up2.target.options, { effort: "medium" });

  const clamped = resolveRoute(config, q, { spec: "@acemi-player claude +9" });
  assert.equal(clamped.target.model, "claude-opus-5-6");
  assert.deepEqual(clamped.target.options, { effort: "high" });
  assert.equal(clamped.assignments[0].clamped, true);
});

test("Mode 2 pin blocks below threshold unless drain is set", () => {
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

test("Parallel spread distributes N slots across eligible providers and cross excludes family", () => {
  const q = makeQuota();
  const spreadRes = resolveRoute(config, q, { spec: "@acemi-player x3 spread" });
  assert.equal(spreadRes.ok, true);
  assert.equal(spreadRes.assignments.length, 3);
  const providers = spreadRes.assignments.map((a) => a.providerKey);
  assert.deepEqual(providers, ["claude", "gpt", "gemini"]);

  const crossRes = resolveRoute(config, q, { role: "advisor", previousFamily: "claude" });
  assert.equal(crossRes.ok, true);
  assert.notEqual(crossRes.assignments[0].family, "claude");
  assert.equal(crossRes.target.providerInstanceId, "codex");
});

test("Free provider is opt-in only and never chosen in Mode 1", () => {
  const q = makeQuota({
    claude: { ready: false, reason: "offline" },
    gpt: { ready: false, reason: "offline" },
    gemini: { ready: false, reason: "offline" },
  });
  const autoRes = resolveRoute(config, q, { role: "acemi-player" });
  assert.equal(autoRes.ok, false);

  const freeRes = resolveRoute(config, q, { spec: "@acemi-player free" });
  assert.equal(freeRes.ok, true);
  assert.equal(freeRes.target.providerInstanceId, "opencode");
  assert.equal(freeRes.target.model, "opencode/deepseek-v4.1-flash-free");
});

test("Quota reader ignores 3p/fable windows and handles passed resetsAt cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-router-test-"));
  try {
    const now = Date.parse("2026-12-25T12:00:00Z");
    fs.writeFileSync(
      path.join(tmpDir, "claudeAgent.json"),
      JSON.stringify({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        status: "ready",
        usageLimits: {
          checkedAt: "2026-12-25T11:55:00Z",
          windows: [
            { id: "five_hour", kind: "session", usedPercent: 100, resetsAt: "2026-12-25T11:00:00Z" },
            { id: "seven_day", kind: "weekly", usedPercent: 10, resetsAt: "2026-12-31T15:00:00Z" },
            { id: "seven_day_fable", kind: "weekly", usedPercent: 100, resetsAt: "2026-12-31T15:00:00Z" },
          ],
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "antigravity.json"),
      JSON.stringify({
        instanceId: "antigravity",
        driver: "antigravity",
        enabled: true,
        installed: true,
        status: "ready",
        usageLimits: {
          checkedAt: "2026-12-25T11:55:00Z",
          windows: [
            { id: "gemini-5h", kind: "session", usedPercent: 5, resetsAt: "2026-12-25T15:00:00Z" },
            { id: "gemini-weekly", kind: "weekly", usedPercent: 20, resetsAt: "2026-12-30T15:00:00Z" },
            { id: "3p-weekly", kind: "weekly", usedPercent: 100, resetsAt: "2026-12-30T15:00:00Z" },
          ],
        },
      }),
    );
    const snap = readQuotaSnapshots(config, { cacheDir: tmpDir, nowMs: now });
    assert.equal(snap.snapshots.claude.session.resetPassed, true);
    assert.equal(snap.snapshots.claude.session.usedPercent, null);
    assert.equal(snap.snapshots.claude.weekly.remainingPercent, 90);
    assert.equal(snap.snapshots.gemini.weekly.remainingPercent, 80);

    const res = resolveRoute(config, snap, { role: "acemi-player" });
    assert.equal(res.ok, true);
    assert.equal(res.target.providerInstanceId, "claudeAgent");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
    params: { name: "route_resolve", arguments: { spec: "@acemi-player +1" } },
  });

  const deadline = Date.now() + 5000;
  while (responses.length < 3 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill();

  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.name, "t3-role-router");
  const toolNames = responses[1].result.tools.map((t) => t.name);
  assert.deepEqual(toolNames, ["route_resolve", "route_status", "route_list_roles", "route_sync_config"]);

  const payload = JSON.parse(responses[2].result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.role, "acemi-player");
  assert.equal(payload.shift, 1);
  assert.ok(payload.target.providerInstanceId);
  assert.ok(payload.target.model);
});

test("Family preferred: preferred 'gpt' picks gpt-sci (100%) when personal gpt is 53% and claude is 100%", () => {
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

test("Guard hook: classic T3 flow without @role, enforces ticket only when @role is present", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-guard-test-"));
  try {
    const opts = { stateDir, nowMs: 1_700_000_000_000 };

    // 1. Default / normal prompt (no @role) -> classic T3 delegate_task passes untouched
    const classicPrompt = processHookEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "s1",
      prompt: "Bunu normal bir alt ajanla incele (mail: test@frontend.com)",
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

    // 2. Prompt with @frontend -> guard enabled; un-ticketed delegate_task DENIED (zero switcheroo)
    const enable = processHookEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "s1",
      prompt: "@frontend +1 ile şu bileşeni yap",
    }, opts);
    assert.equal(enable.action, "guard_enabled");

    const denied = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "do work",
        target: { providerInstanceId: "claudeAgent", model: "claude-opus-5-6", options: { effort: "high" } },
      },
    }, opts);
    assert.equal(denied.action, "deny");
    assert.equal(denied.output.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(denied.output.hookSpecificOutput.updatedInput, undefined);

    // 3. Issue 1 ticket -> tampered target denied, exact target allowed once, 2nd call denied
    issueTickets([
      { target: { providerInstanceId: "codex_sci", driverKind: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "medium" } } },
    ], opts);

    const tampered = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "do work",
        target: { providerInstanceId: "codex_sci", model: "gpt-6.3-astra", options: { reasoningEffort: "xhigh" } },
      },
    }, opts);
    assert.equal(tampered.action, "deny");

    const allowed = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "do work",
        target: { providerInstanceId: "codex_sci", driverKind: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "medium" } },
      },
    }, opts);
    assert.equal(allowed.action, "allow_ticket");

    // Child completion wake does NOT disable enforcement during an @role turn
    const wake = processHookEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "s1",
      prompt: "Delegated task abc completed cleanly.",
    }, opts);
    assert.equal(wake.action, "ignored_system_message");

    const reused = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: {
        task: "do work again",
        target: { providerInstanceId: "codex_sci", driverKind: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "medium" } },
      },
    }, opts);
    assert.equal(reused.action, "deny");

    // 4. Next normal prompt (no @role) or #elle returns to classic T3 flow
    const backToClassic = processHookEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "s1",
      prompt: "Şimdi normal bir iş yapalım",
    }, opts);
    assert.equal(backToClassic.action, "guard_disabled_classic");

    const allowedAgain = processHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: { task: "normal", target: { providerInstanceId: "claudeAgent", model: "claude-opus-5-6" } },
    }, opts);
    assert.equal(allowedAgain.action, "allow_classic_t3");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
