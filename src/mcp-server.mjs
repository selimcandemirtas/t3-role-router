#!/usr/bin/env node
import readline from "node:readline";
import { getProviderLadder, loadConfig, syncRemoteConfig } from "./config.mjs";
import { readQuotaSnapshots } from "./quota.mjs";
import { resolveRoute } from "./router.mjs";
import { issueTickets } from "./tickets.mjs";

const SERVER_INFO = {
  name: "t3-role-router",
  version: "1.0.0",
};

const TOOLS = [
  {
    name: "route_resolve",
    description:
      "Deterministically resolve one or more T3 delegate_task target(s) for a role (acemi-player, pro-player, frontend, backend, advisor) using local T3 quota caches, preferred+margin rules, ladder shifts (+N/-N), drain override, and optional spread/cross modes. Pass the returned `target` directly to T3 `delegate_task`. If `blocked` is true, do NOT call delegate_task; report `message` to the user.",
    inputSchema: {
      type: "object",
      properties: {
        spec: {
          type: "string",
          description:
            "Optional compact shorthand, e.g. '@frontend claude +1 drain' or '@acemi-player x3 spread'. Structured fields below override spec.",
        },
        role: {
          type: "string",
          description: "Role name or alias (acemi-player, pro-player, frontend, backend, advisor).",
        },
        provider: {
          type: "string",
          description:
            "Optional Mode 2 provider pin (claude, gpt, gpt-sci, gemini, free). Omit for Mode 1 (auto).",
        },
        shift: {
          type: "integer",
          description: "Ladder step offset: +1/+2 upgrades model, -1/-2 downgrades model. Default 0.",
        },
        drain: {
          type: "boolean",
          description: "Override the weekly remaining % threshold (still blocks at 0% or 100% 5h session).",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Number of parallel agent targets to resolve. Default 1.",
        },
        spread: {
          type: "boolean",
          description: "When count > 1 in Mode 1, distribute across eligible providers round-robin.",
        },
        previousFamily: {
          type: "string",
          description: "For cross-family review/testing: exclude this provider family (e.g. 'claude', 'gpt', 'gemini').",
        },
        excludeFamilies: {
          type: "array",
          items: { type: "string" },
          description: "Provider families to exclude from Mode 1 selection.",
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
      "Inspect live local T3 quota cache status (remaining weekly %, 5h session used %, staleness, readiness) for all configured providers.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "route_list_roles",
    description:
      "List all configured roles, aliases, preferred providers, margins, and each provider's ordered capability ladder.",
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

  // Notifications have no id and require no response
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
