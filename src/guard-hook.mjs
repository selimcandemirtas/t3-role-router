#!/usr/bin/env node
/**
 * Zero-switcheroo guard hook for Claude Code (PreToolUse + UserPromptSubmit).
 *
 * Opt-in by `@role`:
 * - NEVER modifies delegate_task inputs.
 * - On UserPromptSubmit:
 *     - Ignores T3 internal wake/system messages (`Delegated task `, `[T3 Code:`, `<task-notification>`).
 *     - If user prompt starts with `#elle` or `#manual` -> disables guard (classic T3 flow).
 *     - If user prompt contains `@<role>` matching any configured role/alias -> enables guard for this turn.
 *     - Otherwise (no `@role`) -> disables guard (classic T3 flow).
 * - On PreToolUse (delegate_task):
 *     - If guard is NOT active for this session -> allows classic T3 flow untouched.
 *     - If guard IS active -> allows only if a valid unconsumed ticket from `route_resolve` matches the target;
 *       otherwise denies with a clear instruction to call `route_resolve` first.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { consumeMatchingTicket, isSessionEnforced, setSessionEnforced } from "./tickets.mjs";

const SYSTEM_PREFIXES = [
  "Delegated task ",
  "[T3 Code:",
  "<task-notification>",
];

const BYPASS_RE = /^#(elle|manual)\b/i;
const AT_TOKEN_RE = /(?:^|[\s([{"'])@([a-z0-9_-]+)/gi;

const FALLBACK_ROLE_TOKENS = new Set([
  "acemi-player", "acemi", "novice", "novice-tester",
  "pro-player", "deneyimli-player", "deneyimli", "expert-tester",
  "frontend", "onyuz", "ui", "fe",
  "backend", "arkauc", "api", "be",
  "advisor", "danisman", "proje-danismani", "consultant",
]);

function getKnownRoleTokens(configPath) {
  try {
    const { config } = loadConfig(configPath);
    const set = new Set();
    for (const [key, role] of Object.entries(config.roles || {})) {
      set.add(key.toLowerCase());
      for (const alias of role.aliases || []) {
        set.add(String(alias).toLowerCase());
      }
    }
    return set.size > 0 ? set : FALLBACK_ROLE_TOKENS;
  } catch {
    return FALLBACK_ROLE_TOKENS;
  }
}

export function promptHasRoleTag(prompt, configPath) {
  const known = getKnownRoleTokens(configPath);
  AT_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = AT_TOKEN_RE.exec(prompt)) !== null) {
    if (known.has(m[1].toLowerCase())) {
      return true;
    }
  }
  return false;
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
      setSessionEnforced(sessionId, false, options);
      return { action: "guard_disabled_manual" };
    }
    if (promptHasRoleTag(prompt, options.configPath)) {
      setSessionEnforced(sessionId, true, options);
      return { action: "guard_enabled" };
    }
    setSessionEnforced(sessionId, false, options);
    return { action: "guard_disabled_classic" };
  }

  if (eventName === "PreToolUse") {
    const toolName = String(payload?.tool_name || "");
    if (!/delegate_task$/i.test(toolName)) {
      return { action: "pass_other_tool" };
    }

    if (!isSessionEnforced(sessionId, options)) {
      return { action: "allow_classic_t3" };
    }

    const target = payload?.tool_input?.target;
    const check = consumeMatchingTicket(target, options);
    if (check.matched) {
      return { action: "allow_ticket", ticketId: check.ticketId };
    }

    return {
      action: "deny",
      output: {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            "t3-role-router guard: Kullanıcı @rol etiketi kullandı. Doğrudan delegate_task çağırma; önce t3_role_router MCP'deki route_resolve aracını çağır ve dönen target (providerInstanceId, driverKind, model, options) değerini aynen kullan.",
        },
      },
    };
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
