#!/usr/bin/env node
import readline from "node:readline";
import { getProviderLadder, loadConfig, syncRemoteConfig } from "./config.mjs";
import { readQuotaSnapshots } from "./quota.mjs";
import { resolveRoute } from "./router.mjs";
import { issueTickets } from "./tickets.mjs";

const SERVER_INFO = {
  name: "t3-role-router",
  version: "2.0.0",
};

const TOOLS = [
  {
    name: "route_resolve",
    description:
      "Deterministically resolve one or more T3 delegate_task target(s) for a role (acemi-player, pro-player, frontend, backend, advisor). Supports auto quota+preferred+margin routing with automatic free fallback (deepseek -> glm when all paid providers are below threshold), single/multi-provider pools (e.g. 'claude gemini'), exclusions ('!gpt'), exact ladder rung ('=5'), relative shift ('+1'/'-2'), exact counts ('2:claude 3:gemini'), drain, spread, cross, and explicit free/deepseek/glm selection. Pass returned `assignments[i].target` directly to T3 `delegate_task`. If `blocked` is true, do NOT call delegate_task; report `message` to the user.",
    inputSchema: {
      type: "object",
      properties: {
        spec: {
          type: "string",
          description:
            "Compact shorthand from user's prompt, e.g. '@acemi-player x5 claude gemini +2 drain', '@frontend claude =5', '@acemi-player x3 spread !gpt', '@backend deepseek', '@acemi-player 2:claude 3:gemini'. Structured fields below override spec.",
        },
        role: {
          type: "string",
          description: "Role name or alias (acemi-player, pro-player, frontend, backend, advisor).",
        },
        provider: {
          type: "string",
          description:
            "Optional single provider pin (claude, gpt, gpt-sci, gemini, deepseek, glm, free). Omit for auto mode.",
        },
        providers: {
          type: "array",
          items: { type: "string" },
          description: "Optional multi-provider subset pool (e.g. ['claude', 'gemini']).",
        },
        providerCounts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              provider: { type: "string" },
              count: { type: "integer", minimum: 1 },
            },
            required: ["provider", "count"],
          },
          description: "Optional explicit per-provider allocation (e.g. [{provider:'claude',count:2},{provider:'gemini',count:3}]).",
        },
        excludeProviders: {
          type: "array",
          items: { type: "string" },
          description: "Providers/families to exclude (e.g. ['gpt'], ['gpt-sci'], ['free']).",
        },
        freeOnly: {
          type: "boolean",
          description: "Pin to free fallback pool (deepseek first, then glm).",
        },
        failedProviders: {
          type: "array",
          items: { type: "string" },
          description: "Runtime-failed providers to skip on retry (e.g. ['deepseek'] to fall back to glm).",
        },
        shift: {
          type: "integer",
          description: "Relative ladder step offset (+1/+2 upgrades, -1/-2 downgrades). Default 0.",
        },
        exactRung: {
          type: "integer",
          minimum: 0,
          description: "Absolute ladder index override (e.g. 0..5), equivalent to '=N' in spec.",
        },
        drain: {
          type: "boolean",
          description: "Override the weekly remaining % threshold (still blocks at 0% weekly or 100% 5h session).",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Number of parallel agent targets to resolve. Default 1.",
        },
        spread: {
          type: "boolean",
          description: "When count > 1, distribute across eligible providers round-robin.",
        },
        previousFamily: {
          type: "string",
          description: "For cross-family review/testing: exclude this provider family (e.g. 'claude', 'gpt', 'gemini').",
        },
        excludeFamilies: {
          type: "array",
          items: { type: "string" },
          description: "Provider families to exclude from selection.",
        },
        projectId: {
          type: "string",
          description: "Optional project identifier for projectOverrides lookup.",
        },
      },
    },
  },
  {
    name: "route_status",
    description:
      "Inspect live local T3 quota cache status (remaining weekly %, 5h session used %, staleness, readiness) for all configured providers including deepseek and glm catalog readiness.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "route_list_roles",
    description:
      "List all configured roles, aliases, preferred providers, margins, free fallback order, and each provider's ordered capability ladder.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "route_sync_config",
    description:
      "Fetch and validate updated router config.json from remoteConfigUrl (e.g. GitHub raw URL) if configured.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolJson(data, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function handleToolCall(name, args = {}) {
  if (name === "route_resolve") {
    const { config, configPath } = loadConfig();
    const quota = readQuotaSnapshots(config);
    const result = resolveRoute(config, quota, args);
    let ticketIds = [];
    if (result.ok && Array.isArray(result.assignments) && result.assignments.length > 0) {
      try {
        ticketIds = issueTickets(result.assignments);
      } catch {
        // Non-fatal if ticket ledger is read-only
      }
    }
    return toolJson({ ...result, ticketIds, configPath }, false);
  }

  if (name === "route_status") {
    const { config, configPath } = loadConfig();
    const quota = readQuotaSnapshots(config);
    const threshold = config.defaults.weeklyMinRemaining ?? 20;
    const providers = Object.entries(quota.snapshots).map(([key, s]) => ({
      provider: key,
      providerInstanceId: s.providerInstanceId,
      ready: s.ready,
      reason: s.reason,
      tracked: s.tracked,
      weeklyRemainingPercent: s.weekly?.remainingPercent ?? null,
      weeklyResetsAt: s.weekly?.resetsAt ?? null,
      aboveThreshold: s.weekly?.remainingPercent != null ? s.weekly.remainingPercent >= threshold : null,
      sessionUsedPercent: s.session?.usedPercent ?? null,
      sessionResetsAt: s.session?.resetsAt ?? null,
      cacheAgeMinutes: s.ageMinutes,
      stale: s.stale,
    }));
    return toolJson({
      configPath,
      cacheDir: quota.cacheDir,
      checkedAt: quota.checkedAtIso,
      defaultThreshold: threshold,
      defaultMargin: config.defaults.margin ?? 10,
      freeFallbackOrder: config.defaults.freeFallbackOrder || ["deepseek", "glm"],
      providers,
      warnings: quota.warnings,
    });
  }

  if (name === "route_list_roles") {
    const { config, configPath } = loadConfig();
    const roles = {};
    for (const [roleKey, role] of Object.entries(config.roles)) {
      const defaults = {};
      for (const [provKey, idx] of Object.entries(role.defaults)) {
        const ladder = getProviderLadder(config, provKey);
        const rung = ladder?.[idx];
        defaults[provKey] = rung ? `[${idx}] ${rung.model} (${rung.effort})` : `[${idx}]`;
      }
      roles[roleKey] = {
        aliases: role.aliases || [],
        description: role.description || "",
        t3Role: role.t3Role || "general",
        preferred: role.preferred ?? null,
        margin: role.margin ?? config.defaults.margin ?? 10,
        weeklyMinRemaining: role.weeklyMinRemaining ?? config.defaults.weeklyMinRemaining ?? 20,
        defaults,
      };
    }
    const ladders = {};
    for (const provKey of Object.keys(config.providers)) {
      const ladder = getProviderLadder(config, provKey) || [];
      ladders[provKey] = ladder.map((r, i) => `[${i}] ${r.model} (${r.effort})`);
    }
    return toolJson({ configPath, defaults: config.defaults, roles, ladders });
  }

  if (name === "route_sync_config") {
    const res = await syncRemoteConfig();
    return toolJson(res, !res.ok);
  }

  throw new Error(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id === undefined || msg.id === null) {
    return;
  }

  try {
    if (msg.method === "initialize") {
      sendResult(msg.id, {
        protocolVersion: msg.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    } else if (msg.method === "ping") {
      sendResult(msg.id, {});
    } else if (msg.method === "tools/list") {
      sendResult(msg.id, { tools: TOOLS });
    } else if (msg.method === "tools/call") {
      const result = await handleToolCall(msg.params?.name, msg.params?.arguments || {});
      sendResult(msg.id, result);
    } else {
      sendError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    sendError(msg.id, -32000, err instanceof Error ? err.message : String(err));
  }
});
