#!/usr/bin/env node
/**
 * Zero-switcheroo deterministic guard hook for Claude Code (PreToolUse + UserPromptSubmit).
 *
 * Opt-in by `@role`:
 * - NEVER modifies tool inputs (zero switcheroo).
 * - On UserPromptSubmit (completely silent — prints nothing to stdout):
 *     - Ignores T3 internal wake/system messages (`Delegated task `, `[T3 Code:`, `<task-notification>`).
 *     - If user prompt starts with `#elle` or `#manual` -> disables guard (classic T3 flow).
 *     - Deterministically extracts all `@<role> <args...>` specs from the raw prompt via regex+parser.
 *     - If at least one `@<role>` spec is found -> enables guard and saves the exact normalized specs.
 *     - Otherwise (no `@role`) -> disables guard (classic T3 flow).
 * - On PreToolUse (`route_resolve`):
 *     - If guard IS active with extracted prompt specs -> verifies that `route_resolve` arguments
 *       match one of the user's raw prompt specs deterministically; denies with exact canonical spec
 *       if the LLM dropped or altered flags (`+2`, `drain`, `x5`, `claude gemini`, `!gpt`, `=5`, etc.).
 * - On PreToolUse (`delegate_task`):
 *     - If guard is NOT active for this session -> allows classic T3 flow untouched.
 *     - If guard IS active -> allows only if a valid unconsumed ticket from `route_resolve` matches
 *       the exact target; otherwise denies with instruction to call `route_resolve` first.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import {
  compareRouteRequestToExpected,
  extractRoleSpecsFromPrompt,
  normalizeRouteRequest,
} from "./router.mjs";
import {
  consumeMatchingTicket,
  getSessionGuard,
  setSessionGuard,
} from "./tickets.mjs";

const SYSTEM_PREFIXES = [
  "Delegated task ",
  "[T3 Code:",
  "<task-notification>",
];

const BYPASS_RE = /^#(elle|manual)\b/i;

function safeLoadConfig(configPath) {
  try {
    return loadConfig(configPath).config;
  } catch {
    return null;
  }
}

export function promptHasRoleTag(prompt, configPath) {
  const config = safeLoadConfig(configPath);
  if (!config) return false;
  return extractRoleSpecsFromPrompt(config, prompt).length > 0;
}

export function processHookEvent(payload, options = {}) {
  const eventName = payload?.hook_event_name || options.event || "";
  const sessionId = payload?.session_id || "default";

  if (eventName === "UserPromptSubmit") {
    const prompt = String(payload?.prompt ?? "").trimStart();
    if (!prompt) return { action: "noop" };
    if (SYSTEM_PREFIXES.some((prefix) => prompt.startsWith(prefix))) {
      return { action: "ignored_system_message" };
    }
    if (BYPASS_RE.test(prompt)) {
      setSessionGuard(sessionId, false, [], options);
      return { action: "guard_disabled_manual" };
    }

    const config = safeLoadConfig(options.configPath);
    if (!config) {
      setSessionGuard(sessionId, false, [], options);
      return { action: "guard_config_missing" };
    }

    const extracted = extractRoleSpecsFromPrompt(config, prompt);
    if (extracted.length > 0) {
      const expectedSpecs = extracted.map((item) => ({
        rawSpec: item.rawSpec,
        canonicalSpec: item.canonicalSpec,
        normalized: item.normalized,
      }));
      setSessionGuard(sessionId, true, expectedSpecs, options);
      return { action: "guard_enabled", expectedSpecs };
    }

    setSessionGuard(sessionId, false, [], options);
    return { action: "guard_disabled_classic" };
  }

  if (eventName === "PreToolUse") {
    const toolName = String(payload?.tool_name || "");

    // 1. Cross-check route_resolve args against raw prompt @role specs
    if (/route_resolve$/i.test(toolName)) {
      const guard = getSessionGuard(sessionId, options);
      if (!guard.enforced || guard.expectedSpecs.length === 0) {
        return { action: "allow_route_resolve_unconstrained" };
      }

      const config = safeLoadConfig(options.configPath);
      if (!config) return { action: "allow_route_resolve_unconstrained" };

      const actualNorm = normalizeRouteRequest(config, payload?.tool_input || {});

      // Check against every extracted prompt spec
      let bestMismatch = null;
      for (const expected of guard.expectedSpecs) {
        const cmp = compareRouteRequestToExpected(expected.normalized, actualNorm, config);
        if (cmp.matched) {
          return { action: "allow_route_resolve_verified", matchedSpec: expected.canonicalSpec };
        }
        if (!bestMismatch || cmp.diffs.length < bestMismatch.diffs.length) {
          bestMismatch = { expected, diffs: cmp.diffs };
        }
      }

      const expectedList = guard.expectedSpecs.map((s) => `'${s.canonicalSpec}'`).join(" veya ");
      const diffSummary = bestMismatch?.diffs?.join("; ") || "parametre uyuşmazlığı";
      return {
        action: "deny_route_mismatch",
        diffs: bestMismatch?.diffs || [],
        output: {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              `t3-role-router guard: route_resolve parametreleri kullanıcının ham mesajındaki @rol ifadesiyle uyuşmuyor (${diffSummary}). Tam olarak şu spec ile tekrar çağır: ${expectedList}.`,
          },
        },
      };
    }

    // 2. Verify delegate_task target against an unconsumed ticket
    if (/delegate_task$/i.test(toolName)) {
      const guard = getSessionGuard(sessionId, options);
      if (!guard.enforced) {
        return { action: "allow_classic_t3" };
      }

      const target = payload?.tool_input?.target;
      const check = consumeMatchingTicket(target, options);
      if (check.matched) {
        return { action: "allow_ticket", ticketId: check.ticketId };
      }

      const expectedHint = guard.expectedSpecs.length > 0
        ? ` Beklenen spec: ${guard.expectedSpecs.map((s) => `'${s.canonicalSpec}'`).join(", ")}.`
        : "";
      return {
        action: "deny",
        output: {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              `t3-role-router guard: Kullanıcı @rol etiketi kullandı. Doğrudan delegate_task çağırma; önce t3_role_router MCP'deki route_resolve aracını çağır ve dönen target (providerInstanceId, driverKind, model, options) değerini aynen kullan.${expectedHint}`,
          },
        },
      };
    }

    return { action: "pass_other_tool" };
  }

  return { action: "noop" };
}

function isMainModule() {
  try {
    const scriptPath = process.argv[1] ? fs.realpathSync(process.argv[1]) : "";
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? scriptPath.toLowerCase() === selfPath.toLowerCase()
      : scriptPath === selfPath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    process.exit(0);
  }
  if (!raw.trim()) process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const eventFlagIdx = process.argv.indexOf("--event");
  const eventOverride = eventFlagIdx !== -1 ? process.argv[eventFlagIdx + 1] : undefined;

  const res = processHookEvent(payload, { event: eventOverride });
  if (res.output) {
    process.stdout.write(JSON.stringify(res.output) + "\n");
  }
  process.exit(0);
}
