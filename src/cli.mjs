#!/usr/bin/env node
import { getProviderLadder, loadConfig, syncRemoteConfig } from "./config.mjs";
import { readQuotaSnapshots } from "./quota.mjs";
import { extractRoleSpecsFromPrompt, resolveRoute } from "./router.mjs";

const args = process.argv.slice(2);
const cmd = args[0] || "help";

function printHelp() {
  console.log(`t3-route — Deterministic Role Model Router CLI

Usage:
  node src/cli.mjs status
  node src/cli.mjs roles
  node src/cli.mjs resolve <spec...>     e.g. resolve "@acemi-player x5 claude gemini +2 drain"
  node src/cli.mjs extract <prompt...>   test deterministic @role spec extraction from raw prompt
  node src/cli.mjs sync                  sync config from remoteConfigUrl
`);
}

async function main() {
  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "sync") {
    const res = await syncRemoteConfig();
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  const { config, configPath } = loadConfig();

  if (cmd === "status") {
    const quota = readQuotaSnapshots(config);
    const threshold = config.defaults.weeklyMinRemaining ?? 20;
    const fallbackChain = (config.defaults.freeFallbackOrder || ["deepseek", "glm"]).join(" -> ");
    console.log(`Config: ${configPath}`);
    console.log(`Caches: ${quota.cacheDir} (threshold >= ${threshold}%, default margin = ${config.defaults.margin ?? 10}%, free fallback: ${fallbackChain})\n`);
    for (const [key, s] of Object.entries(quota.snapshots)) {
      const rem = s.weekly?.remainingPercent != null ? `${s.weekly.remainingPercent}% left` : (s.tracked ? "unknown" : "untracked");
      const ses = s.session?.usedPercent != null ? `${s.session.usedPercent}% 5h used` : "-";
      const age = s.ageMinutes != null ? `${s.ageMinutes}m ago` : "-";
      const state = s.ready ? "READY" : `OFF (${s.reason})`;
      console.log(`  ${key.padEnd(10)} | ${state.padEnd(28)} | weekly: ${rem.padEnd(14)} | session: ${ses.padEnd(14)} | cache: ${age}`);
    }
    if (quota.warnings.length > 0) {
      console.log("\nWarnings:");
      for (const w of quota.warnings) console.log(`  - ${w}`);
    }
    return;
  }

  if (cmd === "roles") {
    console.log(`Config: ${configPath}\n`);
    for (const [roleKey, role] of Object.entries(config.roles)) {
      console.log(`@${roleKey} (preferred=${role.preferred ?? "none"}, margin=${role.margin ?? config.defaults.margin}%)`);
      for (const [provKey, idx] of Object.entries(role.defaults)) {
        const ladder = getProviderLadder(config, provKey);
        const rung = ladder?.[idx];
        console.log(`  ${provKey.padEnd(10)} -> [${idx}] ${rung?.model} (${rung?.effort})`);
      }
    }
    return;
  }

  if (cmd === "extract") {
    const prompt = args.slice(1).join(" ").trim();
    const extracted = extractRoleSpecsFromPrompt(config, prompt);
    console.log(JSON.stringify(extracted, null, 2));
    return;
  }

  if (cmd === "resolve") {
    const spec = args.slice(1).join(" ").trim();
    if (!spec) {
      console.error("Provide a role or spec, e.g.: resolve \"@acemi-player x5 claude gemini +2 drain\"");
      process.exit(1);
    }
    const quota = readQuotaSnapshots(config);
    const result = resolveRoute(config, quota, { spec });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exit(2);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
