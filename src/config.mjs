import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_HOME_DIR = path.join(os.homedir(), ".t3-router");

export function resolveConfigPath() {
  if (process.env.T3_ROUTER_CONFIG) return process.env.T3_ROUTER_CONFIG;
  const homeConfig = path.join(DEFAULT_HOME_DIR, "config.json");
  if (fs.existsSync(homeConfig)) return homeConfig;
  const localConfig = path.join(PACKAGE_ROOT, "config.json");
  if (fs.existsSync(localConfig)) return localConfig;
  return path.join(PACKAGE_ROOT, "config.default.json");
}

export function validateConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== "object") {
    return ["Config must be a JSON object."];
  }
  if (!cfg.providers || typeof cfg.providers !== "object") {
    errors.push("Missing 'providers' map.");
  }
  if (!cfg.roles || typeof cfg.roles !== "object") {
    errors.push("Missing 'roles' map.");
  }
  if (errors.length > 0) return errors;

  for (const [key, p] of Object.entries(cfg.providers)) {
    if (!p.providerInstanceId || !p.driverKind || !p.optionKey) {
      errors.push(`Provider '${key}' must define providerInstanceId, driverKind, and optionKey.`);
    }
    const ladder = getProviderLadder(cfg, key);
    if (!Array.isArray(ladder) || ladder.length === 0) {
      errors.push(`Provider '${key}' must define a non-empty ladder (or valid ladderFrom).`);
    }
  }

  const knownFamilies = new Set(
    Object.values(cfg.providers)
      .map((p) => p?.family)
      .filter(Boolean),
  );

  for (const [roleKey, role] of Object.entries(cfg.roles)) {
    if (!role.defaults || typeof role.defaults !== "object") {
      errors.push(`Role '${roleKey}' missing 'defaults' map.`);
      continue;
    }
    if (
      role.preferred !== null
      && role.preferred !== undefined
      && !cfg.providers[role.preferred]
      && !knownFamilies.has(role.preferred)
    ) {
      errors.push(`Role '${roleKey}' preferred '${role.preferred}' is not a known provider or family.`);
    }
    for (const [provKey, idx] of Object.entries(role.defaults)) {
      if (!cfg.providers[provKey]) {
        errors.push(`Role '${roleKey}' references unknown provider '${provKey}'.`);
        continue;
      }
      const ladder = getProviderLadder(cfg, provKey);
      if (!Number.isInteger(idx) || idx < 0 || idx >= ladder.length) {
        errors.push(`Role '${roleKey}' default index ${idx} for '${provKey}' is out of bounds (0..${ladder.length - 1}).`);
      }
    }
  }

  if (Array.isArray(cfg.defaults?.freeFallbackOrder)) {
    for (const provKey of cfg.defaults.freeFallbackOrder) {
      if (!cfg.providers[provKey]) {
        errors.push(`defaults.freeFallbackOrder references unknown provider '${provKey}'.`);
      }
    }
  }

  return errors;
}

export function getProviderLadder(cfg, providerKey) {
  const p = cfg.providers?.[providerKey];
  if (!p) return null;
  if (Array.isArray(p.ladder)) return p.ladder;
  if (p.ladderFrom && cfg.providers?.[p.ladderFrom]?.ladder) {
    return cfg.providers[p.ladderFrom].ladder;
  }
  return null;
}

export function loadConfig(explicitPath) {
  const configPath = explicitPath || resolveConfigPath();
  const raw = fs.readFileSync(configPath, "utf8");
  const cfg = JSON.parse(raw);
  const errors = validateConfig(cfg);
  if (errors.length > 0) {
    throw new Error(`Invalid router config (${configPath}):\n- ${errors.join("\n- ")}`);
  }
  return { config: cfg, configPath };
}

export async function syncRemoteConfig(explicitPath) {
  const { config, configPath } = loadConfig(explicitPath);
  const url = config.remoteConfigUrl;
  if (!url) {
    return {
      ok: false,
      message: "remoteConfigUrl is not configured in config.json.",
      configPath,
    };
  }
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    return {
      ok: false,
      message: `Failed to fetch remote config (${res.status} ${res.statusText}).`,
      url,
      configPath,
    };
  }
  const text = await res.text();
  let nextCfg;
  try {
    nextCfg = JSON.parse(text);
  } catch (err) {
    return { ok: false, message: `Remote config is not valid JSON: ${err.message}`, url, configPath };
  }
  if (!nextCfg.remoteConfigUrl) {
    nextCfg.remoteConfigUrl = url;
  }
  const errors = validateConfig(nextCfg);
  if (errors.length > 0) {
    return {
      ok: false,
      message: `Remote config failed validation:\n- ${errors.join("\n- ")}`,
      url,
      configPath,
    };
  }
  const targetPath = configPath.endsWith("config.default.json")
    ? path.join(DEFAULT_HOME_DIR, "config.json")
    : configPath;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(nextCfg, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, targetPath);
  return {
    ok: true,
    message: `Config synced from ${url}`,
    configPath: targetPath,
    roleCount: Object.keys(nextCfg.roles).length,
    providerCount: Object.keys(nextCfg.providers).length,
  };
}
