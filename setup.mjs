#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const flags = new Set(process.argv.slice(2));
const forceConfig = flags.has("--force-config");
const skipRegister = flags.has("--no-register");
const skipRules = flags.has("--no-rules");
const skipGuard = flags.has("--no-guard");
const uninstallGuard = flags.has("--uninstall-guard");

const homeDir = os.homedir();
const installDir = process.env.T3_ROUTER_HOME || path.join(homeDir, ".t3-router");
const srcDir = path.join(installDir, "src");

const RULE_START = "<!-- t3-role-router:start -->";
const RULE_END = "<!-- t3-role-router:end -->";
const GUARD_MARKER = "guard-hook.mjs";

const RULES_BODY = `## Deterministic Role Routing (t3-role-router)

- **Sadece kullanıcı \`@rol\` etiketi yazdığında** (\`@acemi-player\`, \`@pro-player\`, \`@frontend\`, \`@backend\`, \`@advisor\` veya kısaltmaları; ör. \`@frontend +1\`, \`@backend claude drain\`, \`@acemi-player x5 claude gemini +2 drain\`, \`@acemi-player x3 spread !gpt\`, \`@frontend claude =5\`, \`@backend deepseek\`):
  1. Modeli kendin seçme; kullanıcının yazdığı \`@rol ...\` ifadesini değiştirmeden \`t3_role_router\` MCP aracındaki \`route_resolve\` içine \`spec\` olarak geçir.
  2. \`route_resolve\` sonucu \`blocked: true\` ise \`delegate_task\` ÇAĞIRMA; dönen mesajı ve kalan kotaları kullanıcıya bildir.
  3. \`route_resolve\` sonucu \`ok: true\` ise dönen \`assignments[i].target\` nesnesini (\`providerInstanceId\`, \`driverKind\`, \`model\`, \`options\`) değiştirmeden doğrudan \`delegate_task\` içine ver.
  4. \`mode: "auto_free_fallback"\` veya \`"free"\` seçildiyse ve ilk ücretsiz model (\`deepseek\`) çalışma anında hata/rate-limit verirse, aynı \`spec\` ile \`failedProviders: ["deepseek"]\` ekleyip \`route_resolve\` çağırarak yedek ücretsiz modele (\`glm\`) geç.
- **Kullanıcı \`@rol\` yazmadıysa** (veya mesajın başında \`#elle\` / \`#manual\` varsa) \`route_resolve\` çağırma; klasik T3 Code subagent akışını normal şekilde kullan.`;

function upsertManagedBlock(filePath, content) {
  const block = `${RULE_START}\n${content.trim()}\n${RULE_END}`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let existing = "";
  if (fs.existsSync(filePath)) {
    existing = fs.readFileSync(filePath, "utf8");
  }
  const startIdx = existing.indexOf(RULE_START);
  const endIdx = existing.indexOf(RULE_END);
  let next;
  let action;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    next = existing.slice(0, startIdx) + block + existing.slice(endIdx + RULE_END.length);
    action = "updated";
  } else {
    const trimmed = existing.trimEnd();
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    action = existing ? "appended" : "created";
  }
  fs.writeFileSync(filePath, next, "utf8");
  return action;
}

function isOurGuardEntry(entry) {
  return Array.isArray(entry?.hooks) && entry.hooks.some(
    (h) => typeof h?.command === "string" && h.command.includes(GUARD_MARKER),
  );
}

function updateClaudeGuardHooks(settingsPath, guardScriptPath, removeOnly) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  }
  if (!settings.hooks || typeof settings.hooks !== "object") {
    settings.hooks = {};
  }

  for (const eventName of ["PreToolUse", "UserPromptSubmit"]) {
    const current = Array.isArray(settings.hooks[eventName]) ? settings.hooks[eventName] : [];
    const cleaned = current.filter((entry) => !isOurGuardEntry(entry));
    if (!removeOnly) {
      const normalized = guardScriptPath.replace(/\\/g, "/");
      const hookDef = {
        type: "command",
        command: `node "${normalized}" --event ${eventName}`,
        timeout: 5,
      };
      if (eventName === "PreToolUse") {
        cleaned.push({
          matcher: "mcp__t3-code__delegate_task|mcp__t3_role_router__route_resolve|mcp__t3-role-router__route_resolve",
          hooks: [hookDef],
        });
      } else {
        cleaned.push({
          hooks: [hookDef],
        });
      }
    }
    settings.hooks[eventName] = cleaned;
  }

  const tmp = `${settingsPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, settingsPath);
}

// 1. Copy runtime files cleanly (idempotent)
fs.mkdirSync(srcDir, { recursive: true });
for (const file of ["package.json", "config.default.json"]) {
  fs.copyFileSync(path.join(__dirname, file), path.join(installDir, file));
}
for (const file of [
  "config.mjs",
  "quota.mjs",
  "router.mjs",
  "tickets.mjs",
  "guard-hook.mjs",
  "mcp-server.mjs",
  "cli.mjs",
]) {
  fs.copyFileSync(path.join(__dirname, "src", file), path.join(srcDir, file));
}

// 2. Preserve or create config.json
const configPath = path.join(installDir, "config.json");
let configAction = "kept existing";
if (forceConfig || !fs.existsSync(configPath)) {
  fs.copyFileSync(path.join(__dirname, "config.default.json"), configPath);
  configAction = forceConfig ? "overwritten from default" : "created from default";
}

const rulesPath = path.join(installDir, "ORCHESTRATOR_RULES.md");
fs.writeFileSync(rulesPath, RULES_BODY + "\n", "utf8");

const mcpEntry = path.join(srcDir, "mcp-server.mjs");
const guardEntry = path.join(srcDir, "guard-hook.mjs");

console.log(`Installed t3-role-router into: ${installDir}`);
console.log(`- Config: ${configPath} (${configAction})`);
console.log(`- MCP entrypoint: node ${mcpEntry}`);

// 3. Inject global orchestrator rules into Claude, Codex (+ SCI), and Gemini/Antigravity
if (!skipRules) {
  const ruleTargets = [
    path.join(homeDir, ".claude", "CLAUDE.md"),
    path.join(homeDir, ".codex", "AGENTS.md"),
    path.join(homeDir, ".gemini", "GEMINI.md"),
  ];
  const codexSciDir = path.join(homeDir, ".codex-sci");
  if (fs.existsSync(codexSciDir)) {
    ruleTargets.push(path.join(codexSciDir, "AGENTS.md"));
  }
  for (const target of ruleTargets) {
    const action = upsertManagedBlock(target, RULES_BODY);
    console.log(`- Global rules (${action}): ${target}`);
  }
}

// 4. Configure zero-switcheroo guard hook for Claude Code (preserving Orca, Hindsight, and other hooks)
const claudeSettingsPath = path.join(homeDir, ".claude", "settings.json");
if (uninstallGuard) {
  if (fs.existsSync(claudeSettingsPath)) {
    updateClaudeGuardHooks(claudeSettingsPath, guardEntry, true);
    console.log(`- Removed guard hooks from: ${claudeSettingsPath}`);
  }
} else if (!skipGuard) {
  updateClaudeGuardHooks(claudeSettingsPath, guardEntry, false);
  console.log(`- Installed Claude guard hooks (PreToolUse[delegate_task + route_resolve] + UserPromptSubmit) in: ${claudeSettingsPath}`);
}

// 5. Register MCP in T3 Code automatically when run inside T3 shell
let registered = false;
if (!skipRegister && process.env.T3_ACP_MCP_CALL) {
  const payload = JSON.stringify({
    name: "t3_role_router",
    server: {
      enabled: true,
      command: "node",
      args: [mcpEntry],
      env: { T3_ROUTER_CONFIG: configPath },
    },
  });
  const res = spawnSync(process.env.T3_ACP_MCP_CALL, ["t3_mcp_server_update", "-"], {
    input: payload,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (res.status === 0) {
    registered = true;
    console.log("- Registered MCP server 't3_role_router' in T3 Code automatically.");
  } else {
    console.log("- Auto-registration via T3_ACP_MCP_CALL did not succeed; register manually in T3 Code:");
    if (res.stderr) console.log(`  ${res.stderr.trim()}`);
  }
}

if (!registered) {
  console.log("\nT3 Code MCP registration (run once per device inside T3 Code, or via Settings -> MCP):");
  console.log(JSON.stringify({
    name: "t3_role_router",
    server: {
      enabled: true,
      command: "node",
      args: [mcpEntry],
      env: { T3_ROUTER_CONFIG: configPath },
    },
  }, null, 2));
}

console.log("\nVerify anytime with:");
console.log(`  node "${path.join(srcDir, "cli.mjs")}" status`);
