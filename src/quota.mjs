import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProviderLadder } from "./config.mjs";

export function defaultCacheDir() {
  if (process.env.T3_CACHE_DIR) return process.env.T3_CACHE_DIR;
  return path.join(os.homedir(), ".t3", "caches");
}

function parseIsoMs(value) {
  if (!value || typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function readWindow(windows, windowId, nowMs) {
  if (!Array.isArray(windows) || !windowId) {
    return { found: false, usedPercent: null, remainingPercent: null, resetsAt: null, resetPassed: false };
  }
  const win = windows.find((w) => w && w.id === windowId);
  if (!win) {
    return { found: false, usedPercent: null, remainingPercent: null, resetsAt: null, resetPassed: false };
  }
  const resetsAtMs = parseIsoMs(win.resetsAt);
  const resetPassed = resetsAtMs !== null && resetsAtMs <= nowMs;
  const rawUsed = typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)
    ? win.usedPercent
    : null;
  if (rawUsed === null || rawUsed < 0 || rawUsed > 100) {
    return { found: true, usedPercent: null, remainingPercent: null, resetsAt: win.resetsAt ?? null, resetPassed };
  }
  if (resetPassed) {
    return {
      found: true,
      usedPercent: null,
      remainingPercent: null,
      staleUsedPercent: rawUsed,
      resetsAt: win.resetsAt ?? null,
      resetPassed: true,
    };
  }
  const used = Math.max(0, Math.min(100, rawUsed));
  const remaining = Math.round((100 - used) * 100) / 100;
  return {
    found: true,
    usedPercent: Math.round(used * 100) / 100,
    remainingPercent: remaining,
    resetsAt: win.resetsAt ?? null,
    resetPassed: false,
  };
}

function checkCatalogModels(config, providerKey, cacheData) {
  if (!Array.isArray(cacheData?.models)) return { ok: true, missing: [] };
  const ladder = getProviderLadder(config, providerKey) || [];
  const availableSlugs = new Set(cacheData.models.map((m) => m?.slug).filter(Boolean));
  const requiredSlugs = [...new Set(ladder.map((r) => r?.model).filter(Boolean))];
  if (requiredSlugs.length === 0) return { ok: true, missing: [] };
  const missing = requiredSlugs.filter((slug) => !availableSlugs.has(slug));
  return {
    ok: missing.length < requiredSlugs.length,
    missing,
  };
}

/**
 * Reads quota and readiness snapshots from local T3 caches for all configured providers.
 */
export function readQuotaSnapshots(config, options = {}) {
  const cacheDir = options.cacheDir || defaultCacheDir();
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const maxAgeMins = config?.defaults?.cacheMaxAgeMinutes ?? 30;
  const maxAgeMs = maxAgeMins * 60 * 1000;

  const snapshots = {};
  const warnings = [];
  const parsedCacheFiles = new Map();

  for (const [providerKey, prov] of Object.entries(config.providers || {})) {
    const filePath = path.join(cacheDir, `${prov.providerInstanceId}.json`);
    if (!fs.existsSync(filePath)) {
      snapshots[providerKey] = {
        providerKey,
        providerInstanceId: prov.providerInstanceId,
        ready: false,
        reason: `cache missing (${prov.providerInstanceId}.json)`,
        tracked: Boolean(prov.quota?.tracked),
        checkedAt: null,
        ageMinutes: null,
        stale: false,
        session: null,
        weekly: null,
      };
      continue;
    }

    let data;
    if (parsedCacheFiles.has(filePath)) {
      data = parsedCacheFiles.get(filePath);
    } else {
      try {
        data = JSON.parse(fs.readFileSync(filePath, "utf8"));
        parsedCacheFiles.set(filePath, data);
      } catch (err) {
        parsedCacheFiles.set(filePath, { __parseError: err.message });
        data = { __parseError: err.message };
      }
    }

    if (data.__parseError) {
      warnings.push(`${providerKey}: cache JSON parse error (${data.__parseError})`);
      snapshots[providerKey] = {
        providerKey,
        providerInstanceId: prov.providerInstanceId,
        ready: false,
        reason: "corrupt cache JSON",
        tracked: Boolean(prov.quota?.tracked),
        checkedAt: null,
        ageMinutes: null,
        stale: true,
        session: null,
        weekly: null,
      };
      continue;
    }

    let ready = data.enabled !== false && data.installed !== false && data.status === "ready";
    let readyReason = !ready
      ? `provider not ready (status=${data.status ?? "unknown"}, enabled=${data.enabled})`
      : null;

    const tracked = Boolean(prov.quota?.tracked);
    if (!tracked) {
      if (ready) {
        const catalogCheck = checkCatalogModels(config, providerKey, data);
        if (!catalogCheck.ok) {
          ready = false;
          readyReason = `model not found in ${prov.providerInstanceId} catalog (${catalogCheck.missing.join(", ")})`;
        }
      }
      snapshots[providerKey] = {
        providerKey,
        providerInstanceId: prov.providerInstanceId,
        ready,
        reason: readyReason,
        tracked: false,
        checkedAt: data.checkedAt ?? null,
        ageMinutes: null,
        stale: false,
        session: null,
        weekly: null,
      };
      continue;
    }

    const usageLimits = data.usageLimits || null;
    const checkedAt = usageLimits?.checkedAt || data.checkedAt || null;
    const checkedAtMs = parseIsoMs(checkedAt);
    const ageMs = checkedAtMs !== null ? Math.max(0, nowMs - checkedAtMs) : null;
    const ageMinutes = ageMs !== null ? Math.round((ageMs / 60000) * 10) / 10 : null;
    const stale = ageMs === null || ageMs > maxAgeMs;

    const windows = usageLimits?.windows;
    if (!Array.isArray(windows)) {
      warnings.push(`${providerKey}: usageLimits.windows missing or changed format`);
    }

    const session = readWindow(windows, prov.quota.sessionWindowId, nowMs);
    const weekly = readWindow(windows, prov.quota.weeklyWindowId, nowMs);

    if (ready && !weekly.found) {
      warnings.push(`${providerKey}: weekly window '${prov.quota.weeklyWindowId}' not found in cache`);
    }
    if (ready && stale) {
      warnings.push(`${providerKey}: quota cache is stale (${ageMinutes ?? "unknown"}m old)`);
    }

    snapshots[providerKey] = {
      providerKey,
      providerInstanceId: prov.providerInstanceId,
      ready,
      reason: readyReason,
      tracked: true,
      checkedAt,
      ageMinutes,
      stale,
      session,
      weekly,
    };
  }

  return { snapshots, warnings, cacheDir, checkedAtIso: new Date(nowMs).toISOString() };
}
