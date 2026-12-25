import { getProviderLadder } from "./config.mjs";

const FREE_POOL_TOKENS = new Set(["free", "ucretsiz", "ücretsiz", "opencode"]);

function normalizeToken(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "");
}

function getSharedProviderInstanceIds(config) {
  const counts = new Map();
  for (const prov of Object.values(config.providers || {})) {
    const id = prov?.providerInstanceId?.toLowerCase();
    if (!id) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const shared = new Set();
  for (const [id, c] of counts.entries()) {
    if (c > 1) shared.add(id);
  }
  return shared;
}

export function resolveRoleKey(config, input) {
  const token = normalizeToken(input);
  if (!token) return null;
  for (const [key, role] of Object.entries(config.roles || {})) {
    if (key.toLowerCase() === token) return key;
    if (Array.isArray(role.aliases) && role.aliases.some((a) => a.toLowerCase() === token)) {
      return key;
    }
  }
  return null;
}

export function resolveProviderKey(config, input) {
  const token = normalizeToken(input);
  if (!token) return null;
  const sharedIds = getSharedProviderInstanceIds(config);
  for (const [key, prov] of Object.entries(config.providers || {})) {
    if (key.toLowerCase() === token) return key;
    if (Array.isArray(prov.aliases) && prov.aliases.some((a) => a.toLowerCase() === token)) {
      return key;
    }
    const instId = prov.providerInstanceId?.toLowerCase();
    if (instId && !sharedIds.has(instId) && instId === token) {
      return key;
    }
  }
  return null;
}

export function isFreePoolToken(input) {
  return FREE_POOL_TOKENS.has(normalizeToken(input));
}

function resolveExclusionToken(config, rawToken) {
  const tok = normalizeToken(rawToken);
  if (!tok) return null;
  if (isFreePoolToken(tok)) return "free";
  const provKey = resolveProviderKey(config, tok);
  if (provKey) return provKey;
  for (const prov of Object.values(config.providers || {})) {
    if (normalizeToken(prov?.family) === tok) return tok;
  }
  return null;
}

function isProviderExcluded(config, providerKey, excludedTokens, excludeFamilies) {
  const prov = config.providers[providerKey];
  const keyNorm = normalizeToken(providerKey);
  const famNorm = normalizeToken(prov?.family || providerKey);
  if (excludeFamilies.has(famNorm) || excludeFamilies.has(keyNorm)) return true;

  for (const ex of excludedTokens) {
    const exNorm = normalizeToken(ex);
    if (!exNorm) continue;
    if (exNorm === "free" && prov?.optInOnly) return true;
    if (exNorm === keyNorm) return true;
    // If exclusion token matches a shared family (e.g. "!gpt" where gpt.family === "gpt"),
    // exclude every provider in that family (both "gpt" and "gpt-sci").
    // If exclusion is a sub-account key like "!gpt-sci" (key !== family), exclude only that key.
    const exProv = config.providers[ex];
    const exIsFamilyWide = !exProv || normalizeToken(exProv.family || ex) === exNorm;
    if (exIsFamilyWide && exNorm === famNorm) return true;
  }
  return false;
}

function classifyModifierToken(config, rawToken) {
  const t = String(rawToken || "").trim().toLowerCase();
  if (!t) return null;

  if (t === "drain" || t === "--drain") return { kind: "drain" };
  if (t === "spread" || t === "--spread") return { kind: "spread" };
  if (t === "cross" || t === "--cross") return { kind: "cross" };
  if (t === "mod" || t === "mod1" || t === "mod2" || t === "auto") return { kind: "noop" };
  if (isFreePoolToken(t)) return { kind: "free" };
  if (/^[+-]\d+$/.test(t)) return { kind: "shift", value: Number.parseInt(t, 10) };
  if (/^=(\d+)$/.test(t)) return { kind: "exactRung", value: Number.parseInt(t.slice(1), 10) };
  if (/^x(\d+)$/.test(t)) return { kind: "count", value: Math.max(1, Number.parseInt(t.slice(1), 10)) };

  const pairMatch = /^(\d+):([a-z0-9_-]+)$/i.exec(t);
  if (pairMatch) {
    const n = Math.max(1, Number.parseInt(pairMatch[1], 10));
    const right = pairMatch[2];
    if (isFreePoolToken(right)) {
      return { kind: "providerCount", provider: "free", count: n };
    }
    const provKey = resolveProviderKey(config, right);
    if (provKey) {
      return { kind: "providerCount", provider: provKey, count: n };
    }
    return null;
  }

  const exclMatch = /^!([a-z0-9_-]+)$/i.exec(t);
  if (exclMatch) {
    const resolved = resolveExclusionToken(config, exclMatch[1]);
    if (resolved) {
      return { kind: "exclude", value: resolved };
    }
    return null;
  }

  const provKey = resolveProviderKey(config, rawToken);
  if (provKey) {
    return { kind: "provider", value: provKey };
  }

  return null;
}

/**
 * Parses a compact shorthand string such as:
 *   "@frontend claude +1 drain"
 *   "@acemi-player x5 claude gemini +2 drain"
 *   "@acemi-player x3 spread !gpt"
 *   "@frontend claude =5"
 *   "@acemi-player 2:claude 3:gemini +1"
 *   "@advisor cross"
 */
export function parseSpec(config, spec) {
  const parsed = {
    role: null,
    provider: null,
    providers: [],
    providerCounts: [],
    excludeProviders: [],
    freeOnly: false,
    shift: 0,
    exactRung: null,
    drain: false,
    spread: false,
    cross: false,
    count: 1,
    explicit: {
      count: false,
      spread: false,
      shift: false,
      exactRung: false,
      drain: false,
      cross: false,
      providers: false,
      providerCounts: false,
      freeOnly: false,
      excludeProviders: false,
    },
    unknownTokens: [],
  };
  if (!spec || typeof spec !== "string") return parsed;

  const tokens = spec.trim().split(/\s+/).filter(Boolean);
  for (const raw of tokens) {
    if (!parsed.role) {
      const roleKey = resolveRoleKey(config, raw);
      if (roleKey) {
        parsed.role = roleKey;
        continue;
      }
    }

    const mod = classifyModifierToken(config, raw);
    if (!mod) {
      parsed.unknownTokens.push(raw);
      continue;
    }

    if (mod.kind === "noop") continue;
    if (mod.kind === "drain") {
      parsed.drain = true;
      parsed.explicit.drain = true;
    } else if (mod.kind === "spread") {
      parsed.spread = true;
      parsed.explicit.spread = true;
    } else if (mod.kind === "cross") {
      parsed.cross = true;
      parsed.explicit.cross = true;
    } else if (mod.kind === "free") {
      parsed.freeOnly = true;
      parsed.explicit.freeOnly = true;
    } else if (mod.kind === "shift") {
      parsed.shift += mod.value;
      parsed.explicit.shift = true;
    } else if (mod.kind === "exactRung") {
      parsed.exactRung = mod.value;
      parsed.explicit.exactRung = true;
    } else if (mod.kind === "count") {
      parsed.count = mod.value;
      parsed.explicit.count = true;
    } else if (mod.kind === "provider") {
      if (!parsed.providers.includes(mod.value)) {
        parsed.providers.push(mod.value);
      }
      parsed.provider = parsed.providers[0] ?? null;
      parsed.explicit.providers = true;
    } else if (mod.kind === "providerCount") {
      const existing = parsed.providerCounts.find((p) => p.provider === mod.provider);
      if (existing) {
        existing.count += mod.count;
      } else {
        parsed.providerCounts.push({ provider: mod.provider, count: mod.count });
      }
      parsed.explicit.providerCounts = true;
    } else if (mod.kind === "exclude") {
      if (!parsed.excludeProviders.includes(mod.value)) {
        parsed.excludeProviders.push(mod.value);
      }
      parsed.explicit.excludeProviders = true;
    }
  }

  if (parsed.providerCounts.length > 0) {
    parsed.count = parsed.providerCounts.reduce((acc, item) => acc + item.count, 0);
    parsed.explicit.count = true;
  }

  return parsed;
}

/**
 * Deterministically normalizes a route_resolve request (spec + structured fields)
 * into a canonical signature for comparison by guard-hook.
 */
export function normalizeRouteRequest(config, request = {}) {
  const fromSpec = request.spec ? parseSpec(config, request.spec) : null;

  const rawRole = request.role ?? fromSpec?.role ?? null;
  const role = resolveRoleKey(config, rawRole);

  let providers = [...(fromSpec?.providers || [])];
  if (Array.isArray(request.providers) && request.providers.length > 0) {
    providers = [];
    for (const p of request.providers) {
      if (isFreePoolToken(p)) continue;
      const key = resolveProviderKey(config, p);
      if (key && !providers.includes(key)) providers.push(key);
    }
  } else if (request.provider) {
    if (!isFreePoolToken(request.provider)) {
      const key = resolveProviderKey(config, request.provider);
      providers = key ? [key] : [];
    } else {
      providers = [];
    }
  }

  let freeOnly = Boolean(request.freeOnly ?? fromSpec?.freeOnly ?? false);
  if (request.provider && isFreePoolToken(request.provider)) {
    freeOnly = true;
  }
  if (Array.isArray(request.providers) && request.providers.some((p) => isFreePoolToken(p))) {
    freeOnly = true;
  }

  let providerCounts = [...(fromSpec?.providerCounts || [])];
  if (Array.isArray(request.providerCounts) && request.providerCounts.length > 0) {
    providerCounts = [];
    for (const entry of request.providerCounts) {
      if (!entry) continue;
      const prov = isFreePoolToken(entry.provider)
        ? "free"
        : resolveProviderKey(config, entry.provider);
      const cnt = Math.max(1, Number.parseInt(entry.count, 10) || 1);
      if (prov) {
        const existing = providerCounts.find((p) => p.provider === prov);
        if (existing) existing.count += cnt;
        else providerCounts.push({ provider: prov, count: cnt });
      }
    }
  }

  const excludeSet = new Set(fromSpec?.excludeProviders || []);
  for (const ex of request.excludeProviders || []) {
    const resolved = resolveExclusionToken(config, ex);
    if (resolved) excludeSet.add(resolved);
  }

  const failedSet = new Set();
  for (const fp of request.failedProviders || []) {
    const key = resolveProviderKey(config, fp);
    if (key) failedSet.add(key);
  }

  const shift = Number.isInteger(request.shift) ? request.shift : (fromSpec?.shift ?? 0);
  const exactRung = Number.isInteger(request.exactRung)
    ? request.exactRung
    : (fromSpec?.exactRung ?? null);
  const drain = Boolean(request.drain ?? fromSpec?.drain ?? false);
  const spread = Boolean(request.spread ?? fromSpec?.spread ?? false);
  const cross = Boolean(request.cross ?? fromSpec?.cross ?? false);
  const hasCrossExclusion = Boolean(
    request.previousFamily || (Array.isArray(request.excludeFamilies) && request.excludeFamilies.length > 0),
  );
  const count = providerCounts.length > 0
    ? providerCounts.reduce((acc, item) => acc + item.count, 0)
    : Math.max(1, Number.isInteger(request.count) ? request.count : (fromSpec?.count ?? 1));

  return {
    role,
    providers: [...new Set(providers)].sort(),
    providerCounts: [...providerCounts].sort((a, b) => a.provider.localeCompare(b.provider)),
    excludeProviders: [...excludeSet].sort(),
    failedProviders: [...failedSet].sort(),
    freeOnly,
    shift,
    exactRung,
    drain,
    spread,
    cross,
    hasCrossExclusion,
    count,
    explicit: fromSpec?.explicit || null,
  };
}

/**
 * Formats a normalized spec back into a crisp canonical shorthand string.
 */
export function formatCanonicalSpec(norm) {
  if (!norm?.role) return "";
  const parts = [`@${norm.role}`];
  if (norm.providerCounts?.length > 0) {
    for (const pc of norm.providerCounts) {
      parts.push(`${pc.count}:${pc.provider}`);
    }
  } else if (norm.count > 1) {
    parts.push(`x${norm.count}`);
  }
  if (norm.freeOnly) parts.push("free");
  for (const p of norm.providers || []) parts.push(p);
  for (const ex of norm.excludeProviders || []) parts.push(`!${ex}`);
  if (norm.spread) parts.push("spread");
  if (norm.cross) parts.push("cross");
  if (norm.exactRung !== null && norm.exactRung !== undefined) parts.push(`=${norm.exactRung}`);
  if (norm.shift > 0) parts.push(`+${norm.shift}`);
  else if (norm.shift < 0) parts.push(`${norm.shift}`);
  if (norm.drain) parts.push("drain");
  return parts.join(" ");
}

/**
 * Deterministically extracts all `@role ...` specs from a raw user prompt.
 * Never matches email addresses (e.g. test@frontend.com) and stops at natural language
 * words, newlines, or trailing sentence punctuation.
 */
export function extractRoleSpecsFromPrompt(config, prompt) {
  if (!prompt || typeof prompt !== "string") return [];
  const results = [];
  const roleRe = /(?:^|[\s([{"'`])(@([a-z0-9_-]+))/gi;
  let match;

  while ((match = roleRe.exec(prompt)) !== null) {
    const fullTag = match[1]; // e.g. "@acemi-player"
    const roleToken = match[2];
    const roleKey = resolveRoleKey(config, roleToken);
    if (!roleKey) continue;

    const afterIdx = match.index + match[0].length;
    const restOfLine = prompt.slice(afterIdx).split(/\r?\n/, 1)[0];

    // If the role tag itself was immediately followed by sentence punctuation (e.g. "@frontend, yap")
    if (restOfLine.length > 0 && /^[,.;:!?)\]}"'`]/.test(restOfLine)) {
      const rawSpec = fullTag;
      const parsed = parseSpec(config, rawSpec);
      const normalized = normalizeRouteRequest(config, { spec: rawSpec });
      results.push({ rawSpec, canonicalSpec: formatCanonicalSpec(normalized), parsed, normalized });
      continue;
    }

    const modTokens = [];
    const wordTokens = restOfLine.trimStart().split(/\s+/).filter(Boolean);
    for (const rawWord of wordTokens) {
      if (rawWord.startsWith("@") && resolveRoleKey(config, rawWord)) {
        break;
      }
      const punctMatch = /^(.*?)([,.;:!?)\]}"'`]+)$/.exec(rawWord);
      const core = punctMatch ? punctMatch[1] : rawWord;
      const hadTrailingPunct = Boolean(punctMatch);

      if (!core) break;
      const classified = classifyModifierToken(config, core);
      if (!classified) break;

      modTokens.push(core);
      if (hadTrailingPunct) break;
    }

    const rawSpec = [fullTag, ...modTokens].join(" ");
    const parsed = parseSpec(config, rawSpec);
    const normalized = normalizeRouteRequest(config, { spec: rawSpec });
    results.push({
      rawSpec,
      canonicalSpec: formatCanonicalSpec(normalized),
      parsed,
      normalized,
    });
  }

  return results;
}

/**
 * Checks whether an actual `route_resolve` call matches an expected spec extracted from
 * the user's raw prompt. Returns `{ matched: true }` or `{ matched: false, diffs: [...] }`.
 */
export function compareRouteRequestToExpected(expectedNorm, actualNorm, config = null) {
  const diffs = [];
  if (actualNorm.role !== expectedNorm.role) {
    diffs.push(`role=${expectedNorm.role} bekleniyordu, '${actualNorm.role ?? ""}' verildi`);
  }
  if (JSON.stringify(actualNorm.providers) !== JSON.stringify(expectedNorm.providers)) {
    diffs.push(`providers=[${expectedNorm.providers.join(",")}] bekleniyordu, [${actualNorm.providers.join(",")}] verildi`);
  }
  if (JSON.stringify(actualNorm.providerCounts) !== JSON.stringify(expectedNorm.providerCounts)) {
    const expStr = expectedNorm.providerCounts.map((p) => `${p.count}:${p.provider}`).join(",");
    const actStr = actualNorm.providerCounts.map((p) => `${p.count}:${p.provider}`).join(",");
    diffs.push(`providerCounts=[${expStr}] bekleniyordu, [${actStr}] verildi`);
  }
  if (actualNorm.freeOnly !== expectedNorm.freeOnly) {
    diffs.push(`free=${expectedNorm.freeOnly} bekleniyordu, ${actualNorm.freeOnly} verildi`);
  }
  if (actualNorm.shift !== expectedNorm.shift) {
    diffs.push(`shift=${expectedNorm.shift} bekleniyordu, ${actualNorm.shift} verildi`);
  }
  if (actualNorm.exactRung !== expectedNorm.exactRung) {
    diffs.push(`exactRung=${expectedNorm.exactRung ?? "none"} bekleniyordu, ${actualNorm.exactRung ?? "none"} verildi`);
  }
  if (actualNorm.drain !== expectedNorm.drain) {
    diffs.push(`drain=${expectedNorm.drain} bekleniyordu, ${actualNorm.drain} verildi`);
  }
  if (JSON.stringify(actualNorm.excludeProviders) !== JSON.stringify(expectedNorm.excludeProviders)) {
    diffs.push(`excludeProviders=[${expectedNorm.excludeProviders.join(",")}] bekleniyordu, [${actualNorm.excludeProviders.join(",")}] verildi`);
  }
  if (config && Array.isArray(actualNorm.failedProviders) && actualNorm.failedProviders.length > 0) {
    const disallowedFailed = actualNorm.failedProviders.filter((k) => !config.providers?.[k]?.optInOnly);
    if (disallowedFailed.length > 0) {
      diffs.push(`failedProviders yalnızca ücretsiz fallback yeniden denemesi için izinli (izinsiz: ${disallowedFailed.join(",")})`);
    }
  }

  const expFlags = expectedNorm.explicit || {};
  if (expFlags.count || expFlags.providerCounts) {
    if (actualNorm.count !== expectedNorm.count) {
      diffs.push(`count=${expectedNorm.count} bekleniyordu, ${actualNorm.count} verildi`);
    }
  }
  if (expFlags.spread && !actualNorm.spread) {
    diffs.push("spread=true bekleniyordu, false verildi");
  }
  if (!expFlags.spread && expFlags.count && expectedNorm.count > 1 && expectedNorm.providers.length <= 1 && actualNorm.spread) {
    diffs.push("spread=false bekleniyordu, true verildi");
  }
  if (expFlags.cross && !(actualNorm.cross || actualNorm.hasCrossExclusion)) {
    diffs.push("cross/previousFamily bekleniyordu, verilmedi");
  }

  return diffs.length === 0 ? { matched: true, diffs: [] } : { matched: false, diffs };
}

function evaluateCandidate(config, providerKey, snapshot, { minRemaining, drain, sessionHardBlockAtUsed }) {
  const prov = config.providers[providerKey];
  if (!prov) {
    return { eligible: false, reason: "provider not configured", weeklyRemaining: null };
  }
  if (!snapshot || !snapshot.ready) {
    return {
      eligible: false,
      reason: snapshot?.reason || "provider not ready",
      weeklyRemaining: null,
    };
  }
  if (!prov.quota?.tracked) {
    return {
      eligible: true,
      reason: "untracked (free)",
      weeklyRemaining: null,
      sessionUsed: null,
      resetsAt: null,
      stale: false,
    };
  }

  const sessionUsed = snapshot.session?.usedPercent ?? null;
  const sessionResetsAt = snapshot.session?.resetsAt ?? null;
  if (sessionUsed !== null && sessionUsed >= sessionHardBlockAtUsed) {
    return {
      eligible: false,
      reason: `5h session exhausted (${sessionUsed}% used)`,
      weeklyRemaining: snapshot.weekly?.remainingPercent ?? null,
      sessionUsed,
      resetsAt: sessionResetsAt,
      stale: snapshot.stale,
    };
  }

  const weeklyRemaining = snapshot.weekly?.remainingPercent ?? null;
  const weeklyResetsAt = snapshot.weekly?.resetsAt ?? null;

  if (weeklyRemaining !== null && weeklyRemaining <= 0) {
    return {
      eligible: false,
      reason: "weekly quota exhausted (0% remaining)",
      weeklyRemaining: 0,
      sessionUsed,
      resetsAt: weeklyResetsAt,
      stale: snapshot.stale,
    };
  }

  if (!drain && weeklyRemaining !== null && weeklyRemaining < minRemaining) {
    return {
      eligible: false,
      reason: `weekly remaining ${weeklyRemaining}% < threshold ${minRemaining}%`,
      weeklyRemaining,
      sessionUsed,
      resetsAt: weeklyResetsAt,
      stale: snapshot.stale,
    };
  }

  return {
    eligible: true,
    reason: weeklyRemaining === null
      ? "eligible (weekly quota unknown/reset)"
      : drain && weeklyRemaining < minRemaining
        ? `eligible via drain (${weeklyRemaining}% remaining)`
        : `eligible (${weeklyRemaining}% remaining)`,
    weeklyRemaining,
    sessionUsed,
    resetsAt: weeklyResetsAt,
    stale: snapshot.stale,
  };
}

function compareEligible(a, b, tieBreakerOrder) {
  const aKnown = a.weeklyRemaining !== null;
  const bKnown = b.weeklyRemaining !== null;
  if (aKnown && bKnown && a.weeklyRemaining !== b.weeklyRemaining) {
    return b.weeklyRemaining - a.weeklyRemaining;
  }
  if (aKnown !== bKnown) {
    return aKnown ? -1 : 1;
  }
  const aIdx = tieBreakerOrder.indexOf(a.providerKey);
  const bIdx = tieBreakerOrder.indexOf(b.providerKey);
  const aRank = aIdx === -1 ? Number.MAX_SAFE_INTEGER : aIdx;
  const bRank = bIdx === -1 ? Number.MAX_SAFE_INTEGER : bIdx;
  if (aRank !== bRank) return aRank - bRank;
  return a.providerKey.localeCompare(b.providerKey);
}

function buildTarget(config, providerKey, role, shift, exactRung = null) {
  const prov = config.providers[providerKey];
  const ladder = getProviderLadder(config, providerKey);
  const baseIndex = exactRung !== null && exactRung !== undefined
    ? exactRung
    : role.defaults[providerKey];
  const rawIndex = baseIndex + (exactRung !== null && exactRung !== undefined ? 0 : shift);
  const targetIndex = Math.max(0, Math.min(ladder.length - 1, rawIndex));
  const rung = ladder[targetIndex];
  const options = {};
  if (prov.optionKey && rung.effort !== undefined) {
    options[prov.optionKey] = rung.effort;
  }
  return {
    providerKey,
    family: prov.family || providerKey,
    ladderIndex: targetIndex,
    baseIndex,
    shiftApplied: exactRung !== null && exactRung !== undefined ? 0 : targetIndex - baseIndex,
    exactRungApplied: exactRung !== null && exactRung !== undefined ? targetIndex : null,
    clamped: rawIndex !== targetIndex,
    rungLabel: `${rung.model} (${rung.effort})`,
    target: {
      providerInstanceId: prov.providerInstanceId,
      driverKind: prov.driverKind,
      model: rung.model,
      options,
    },
  };
}

function getFreeFallbackOrder(config) {
  if (Array.isArray(config.defaults?.freeFallbackOrder) && config.defaults.freeFallbackOrder.length > 0) {
    return config.defaults.freeFallbackOrder;
  }
  return Object.entries(config.providers || {})
    .filter(([, p]) => p?.optInOnly)
    .map(([k]) => k);
}

function evaluateFreeChain(config, role, snapshots, { excludeProviders, excludeFamilies, failedProviders, minRemaining, drain, sessionHardBlockAtUsed }) {
  const chainKeys = getFreeFallbackOrder(config).filter((provKey) => {
    if (role.defaults[provKey] === undefined) return false;
    if (failedProviders.has(provKey)) return false;
    if (isProviderExcluded(config, provKey, excludeProviders, excludeFamilies)) return false;
    return true;
  });

  const evaluated = chainKeys.map((providerKey) => ({
    providerKey,
    ...evaluateCandidate(config, providerKey, snapshots[providerKey], {
      minRemaining,
      drain,
      sessionHardBlockAtUsed,
    }),
  }));
  const eligible = evaluated.filter((c) => c.eligible);
  return { evaluated, eligible };
}

function selectPreferredOrder(config, eligible, preferred, margin) {
  const maxKnown = eligible.find((c) => c.weeklyRemaining !== null)?.weeklyRemaining ?? null;

  let prefCandidate = null;
  if (preferred) {
    const prefNorm = normalizeToken(preferred);
    const isSharedFamily = Object.values(config.providers || {}).some(
      (p) => normalizeToken(p?.family) === prefNorm,
    ) && (
      !config.providers[preferred]
      || normalizeToken(config.providers[preferred].family || preferred) === prefNorm
    );
    prefCandidate = eligible.find((c) => {
      if (c.providerKey === preferred) return true;
      if (isSharedFamily) {
        const fam = normalizeToken(config.providers[c.providerKey]?.family || c.providerKey);
        return fam === prefNorm;
      }
      return false;
    }) || null;
  }

  let ordered = [...eligible];
  let primaryReason = "highest_remaining";

  if (prefCandidate) {
    const withinMargin = maxKnown === null
      ? true
      : prefCandidate.weeklyRemaining !== null && prefCandidate.weeklyRemaining >= maxKnown - margin;
    if (withinMargin) {
      ordered = [prefCandidate, ...eligible.filter((c) => c.providerKey !== prefCandidate.providerKey)];
      primaryReason = maxKnown !== null && prefCandidate.weeklyRemaining < maxKnown
        ? `preferred_within_margin (pref=${prefCandidate.providerKey}:${prefCandidate.weeklyRemaining}%, max=${maxKnown}%, margin=${margin}%)`
        : `preferred_and_highest (${prefCandidate.providerKey})`;
    }
  }

  return { ordered, primaryReason };
}

/**
 * Pure deterministic routing function.
 */
export function resolveRoute(config, quotaData, request = {}) {
  const fromSpec = request.spec ? parseSpec(config, request.spec) : null;
  if (fromSpec && fromSpec.unknownTokens.length > 0) {
    return {
      ok: false,
      blocked: true,
      error: `Unrecognized tokens in spec: ${fromSpec.unknownTokens.join(", ")}`,
    };
  }

  const rawRole = request.role ?? fromSpec?.role;
  const roleKey = resolveRoleKey(config, rawRole);
  if (!roleKey) {
    return {
      ok: false,
      blocked: true,
      error: `Unknown role '${rawRole ?? ""}'. Available roles: ${Object.keys(config.roles).join(", ")}`,
    };
  }

  const role = config.roles[roleKey];

  // Resolve requested providers / freeOnly / providerCounts
  let freeOnly = Boolean(request.freeOnly ?? fromSpec?.freeOnly ?? false);
  let requestedProviders = [...(fromSpec?.providers || [])];

  if (Array.isArray(request.providers) && request.providers.length > 0) {
    requestedProviders = [];
    for (const rawProv of request.providers) {
      if (isFreePoolToken(rawProv)) {
        freeOnly = true;
        continue;
      }
      const key = resolveProviderKey(config, rawProv);
      if (!key) {
        return {
          ok: false,
          blocked: true,
          error: `Unknown provider '${rawProv}'. Available providers: ${Object.keys(config.providers).join(", ")}, free`,
        };
      }
      if (!requestedProviders.includes(key)) requestedProviders.push(key);
    }
  } else if (request.provider) {
    if (isFreePoolToken(request.provider)) {
      freeOnly = true;
      requestedProviders = [];
    } else {
      const key = resolveProviderKey(config, request.provider);
      if (!key) {
        return {
          ok: false,
          blocked: true,
          error: `Unknown provider '${request.provider}'. Available providers: ${Object.keys(config.providers).join(", ")}, free`,
        };
      }
      requestedProviders = [key];
    }
  }

  let providerCounts = [...(fromSpec?.providerCounts || [])];
  if (Array.isArray(request.providerCounts) && request.providerCounts.length > 0) {
    providerCounts = [];
    for (const entry of request.providerCounts) {
      const prov = isFreePoolToken(entry?.provider)
        ? "free"
        : resolveProviderKey(config, entry?.provider);
      if (!prov) {
        return {
          ok: false,
          blocked: true,
          error: `Unknown provider '${entry?.provider}' in providerCounts.`,
        };
      }
      providerCounts.push({ provider: prov, count: Math.max(1, Number.parseInt(entry.count, 10) || 1) });
    }
  }

  for (const provKey of requestedProviders) {
    if (role.defaults[provKey] === undefined) {
      return {
        ok: false,
        blocked: true,
        error: `Role '${roleKey}' has no default rung configured for provider '${provKey}'.`,
      };
    }
  }
  for (const entry of providerCounts) {
    if (entry.provider !== "free" && role.defaults[entry.provider] === undefined) {
      return {
        ok: false,
        blocked: true,
        error: `Role '${roleKey}' has no default rung configured for provider '${entry.provider}'.`,
      };
    }
  }

  const shift = Number.isInteger(request.shift) ? request.shift : (fromSpec?.shift ?? 0);
  const exactRung = Number.isInteger(request.exactRung)
    ? request.exactRung
    : (fromSpec?.exactRung ?? null);
  const drain = Boolean(request.drain ?? fromSpec?.drain ?? false);
  const spread = Boolean(request.spread ?? fromSpec?.spread ?? false);
  const count = providerCounts.length > 0
    ? providerCounts.reduce((acc, p) => acc + p.count, 0)
    : Math.max(1, Number.isInteger(request.count) ? request.count : (fromSpec?.count ?? 1));

  const excludeProviders = [...(fromSpec?.excludeProviders || [])];
  for (const rawEx of request.excludeProviders || []) {
    const resolved = resolveExclusionToken(config, rawEx);
    if (resolved && !excludeProviders.includes(resolved)) excludeProviders.push(resolved);
  }

  const excludeFamilies = new Set(
    (request.excludeFamilies || []).map((f) => normalizeToken(f)).filter(Boolean),
  );
  if (request.previousFamily) {
    excludeFamilies.add(normalizeToken(request.previousFamily));
  }

  const failedProviders = new Set();
  for (const rawFailed of request.failedProviders || []) {
    const key = resolveProviderKey(config, rawFailed);
    if (key) failedProviders.add(key);
  }

  const projectOverride = request.projectId ? config.projectOverrides?.[request.projectId]?.[roleKey] : null;
  const minRemaining = projectOverride?.weeklyMinRemaining
    ?? role.weeklyMinRemaining
    ?? config.defaults.weeklyMinRemaining
    ?? 20;
  const margin = projectOverride?.margin
    ?? role.margin
    ?? config.defaults.margin
    ?? 10;
  const preferred = projectOverride?.preferred !== undefined
    ? projectOverride.preferred
    : (role.preferred ?? null);
  const sessionHardBlockAtUsed = config.defaults.sessionHardBlockAtUsed ?? 100;
  const tieBreakerOrder = config.defaults.tieBreakerOrder || [];

  const snapshots = quotaData?.snapshots || {};
  const warnings = [...(quotaData?.warnings || [])];

  // Path 1: Explicit per-provider counts (e.g. "2:claude 3:gemini +2 drain")
  if (providerCounts.length > 0) {
    const assignments = [];
    const candidates = [];
    const blockedReasons = [];
    let slot = 1;

    for (const entry of providerCounts) {
      let chosenKey = entry.provider;
      let evalRes;

      if (entry.provider === "free") {
        const freeChain = evaluateFreeChain(config, role, snapshots, {
          excludeProviders,
          excludeFamilies,
          failedProviders,
          minRemaining,
          drain,
          sessionHardBlockAtUsed,
        });
        candidates.push(...freeChain.evaluated);
        if (freeChain.eligible.length === 0) {
          blockedReasons.push("free: no ready free fallback provider (deepseek/glm)");
          continue;
        }
        chosenKey = freeChain.eligible[0].providerKey;
        evalRes = freeChain.eligible[0];
      } else {
        evalRes = evaluateCandidate(config, chosenKey, snapshots[chosenKey], {
          minRemaining,
          drain,
          sessionHardBlockAtUsed,
        });
        candidates.push({ providerKey: chosenKey, ...evalRes });
        if (!evalRes.eligible) {
          blockedReasons.push(`${chosenKey}: ${evalRes.reason}`);
          continue;
        }
      }

      const built = buildTarget(config, chosenKey, role, shift, exactRung);
      for (let i = 0; i < entry.count; i += 1) {
        assignments.push({
          slot: slot++,
          selectedBy: drain && evalRes.weeklyRemaining !== null && evalRes.weeklyRemaining < minRemaining
            ? "explicit_count_drain"
            : "explicit_count",
          weeklyRemaining: evalRes.weeklyRemaining,
          sessionUsed: evalRes.sessionUsed,
          ...built,
        });
      }
    }

    if (blockedReasons.length > 0) {
      return {
        ok: false,
        blocked: true,
        mode: "explicit_counts",
        role: roleKey,
        t3Role: role.t3Role || "general",
        threshold: minRemaining,
        drain,
        message: `Blocked (explicit counts): ${blockedReasons.join(" | ")}.`,
        candidates,
        warnings,
      };
    }

    return {
      ok: true,
      blocked: false,
      mode: "explicit_counts",
      role: roleKey,
      t3Role: role.t3Role || "general",
      shift,
      exactRung,
      drain,
      threshold: minRemaining,
      margin,
      preferred,
      target: assignments[0].target,
      assignments,
      candidates,
      warnings,
    };
  }

  // Path 2: Explicit free pool ("@rol free") -> deepseek first, glm fallback
  if (freeOnly && requestedProviders.length === 0) {
    const freeChain = evaluateFreeChain(config, role, snapshots, {
      excludeProviders,
      excludeFamilies,
      failedProviders,
      minRemaining,
      drain,
      sessionHardBlockAtUsed,
    });

    if (freeChain.eligible.length === 0) {
      const summary = freeChain.evaluated.map((c) => `${c.providerKey}: ${c.reason}`).join(" | ");
      return {
        ok: false,
        blocked: true,
        mode: "free",
        role: roleKey,
        t3Role: role.t3Role || "general",
        message: `Uygun ücretsiz model bulunamadı (${summary || "deepseek/glm yapılandırılmamış"}).`,
        candidates: freeChain.evaluated,
        warnings,
      };
    }

    const useSpread = spread && freeChain.eligible.length > 1 && count > 1;
    const assignments = Array.from({ length: count }, (_, idx) => {
      const chosen = useSpread
        ? freeChain.eligible[idx % freeChain.eligible.length]
        : freeChain.eligible[0];
      const built = buildTarget(config, chosen.providerKey, role, shift, exactRung);
      return {
        slot: idx + 1,
        selectedBy: useSpread
          ? `free_spread[${idx % freeChain.eligible.length}]`
          : `free_priority (${chosen.providerKey})`,
        weeklyRemaining: null,
        sessionUsed: null,
        ...built,
      };
    });

    const fallbackNext = freeChain.eligible.length > 1
      ? buildTarget(config, freeChain.eligible[1].providerKey, role, shift, exactRung)
      : null;

    return {
      ok: true,
      blocked: false,
      mode: useSpread ? "free_spread" : "free",
      role: roleKey,
      t3Role: role.t3Role || "general",
      shift,
      exactRung,
      drain,
      spread: useSpread,
      target: assignments[0].target,
      fallbackTarget: fallbackNext ? fallbackNext.target : null,
      fallbackProvider: fallbackNext ? fallbackNext.providerKey : null,
      assignments,
      candidates: freeChain.evaluated,
      warnings,
    };
  }

  // Path 3: Single explicit provider pin (e.g. "@frontend claude +1", "@acemi-player deepseek")
  if (requestedProviders.length === 1) {
    const pinnedProvider = requestedProviders[0];
    const evalRes = evaluateCandidate(config, pinnedProvider, snapshots[pinnedProvider], {
      minRemaining,
      drain,
      sessionHardBlockAtUsed,
    });
    if (!evalRes.eligible) {
      return {
        ok: false,
        blocked: true,
        mode: "pin",
        role: roleKey,
        t3Role: role.t3Role || "general",
        threshold: minRemaining,
        drain,
        message: `Blocked (pin ${pinnedProvider}): ${evalRes.reason}.` +
          (!drain && evalRes.weeklyRemaining !== null && evalRes.weeklyRemaining > 0
            ? " Threshold'u geçmek için 'drain' kullanabilir veya ücretsiz için 'deepseek'/'glm' seçebilirsiniz."
            : ""),
        candidates: [{ providerKey: pinnedProvider, ...evalRes }],
        warnings,
      };
    }

    const built = buildTarget(config, pinnedProvider, role, shift, exactRung);
    const assignments = Array.from({ length: count }, (_, idx) => ({
      slot: idx + 1,
      selectedBy: drain && evalRes.weeklyRemaining !== null && evalRes.weeklyRemaining < minRemaining
        ? "pinned_drain"
        : "pinned",
      weeklyRemaining: evalRes.weeklyRemaining,
      sessionUsed: evalRes.sessionUsed,
      ...built,
    }));

    return {
      ok: true,
      blocked: false,
      mode: "pin",
      role: roleKey,
      t3Role: role.t3Role || "general",
      shift,
      exactRung,
      drain,
      threshold: minRemaining,
      margin,
      preferred,
      target: assignments[0].target,
      assignments,
      candidates: [{ providerKey: pinnedProvider, ...evalRes }],
      warnings,
    };
  }

  // Path 4: Multi-provider explicit pool (e.g. "@acemi-player x5 claude gemini +2 drain")
  if (requestedProviders.length > 1) {
    const poolKeys = requestedProviders.filter(
      (k) => !failedProviders.has(k) && !isProviderExcluded(config, k, excludeProviders, excludeFamilies),
    );
    const evaluated = poolKeys.map((providerKey) => ({
      providerKey,
      ...evaluateCandidate(config, providerKey, snapshots[providerKey], {
        minRemaining,
        drain,
        sessionHardBlockAtUsed,
      }),
    }));
    const eligible = evaluated.filter((c) => c.eligible);

    if (eligible.length === 0) {
      const summary = evaluated.map((c) => `${c.providerKey}: ${c.reason}`).join(" | ");
      return {
        ok: false,
        blocked: true,
        mode: "pool",
        role: roleKey,
        t3Role: role.t3Role || "general",
        threshold: minRemaining,
        drain,
        message: `Blocked (pool [${requestedProviders.join(", ")}]): ${summary}.`,
        candidates: evaluated,
        warnings,
      };
    }

    eligible.sort((a, b) => compareEligible(a, b, tieBreakerOrder));
    const { ordered, primaryReason } = selectPreferredOrder(config, eligible, preferred, margin);
    const useSpread = spread || count > 1;

    const assignments = Array.from({ length: count }, (_, idx) => {
      const chosen = useSpread ? ordered[idx % ordered.length] : ordered[0];
      const built = buildTarget(config, chosen.providerKey, role, shift, exactRung);
      return {
        slot: idx + 1,
        selectedBy: useSpread
          ? `pool_spread[${idx % ordered.length}] (${idx % ordered.length === 0 ? primaryReason : "next_in_pool"})`
          : `pool (${primaryReason})`,
        weeklyRemaining: chosen.weeklyRemaining,
        sessionUsed: chosen.sessionUsed,
        ...built,
      };
    });

    return {
      ok: true,
      blocked: false,
      mode: useSpread ? "pool_spread" : "pool",
      role: roleKey,
      t3Role: role.t3Role || "general",
      shift,
      exactRung,
      drain,
      spread: useSpread,
      threshold: minRemaining,
      margin,
      preferred,
      target: assignments[0].target,
      assignments,
      candidates: evaluated,
      warnings,
    };
  }

  // Path 5: Auto mode (paid providers -> preferred+margin vs highest remaining -> auto free fallback deepseek -> glm)
  const paidCandidateKeys = Object.keys(role.defaults).filter((provKey) => {
    const prov = config.providers[provKey];
    if (!prov || prov.optInOnly) return false;
    if (failedProviders.has(provKey)) return false;
    if (isProviderExcluded(config, provKey, excludeProviders, excludeFamilies)) return false;
    return true;
  });

  const evaluated = paidCandidateKeys.map((providerKey) => ({
    providerKey,
    ...evaluateCandidate(config, providerKey, snapshots[providerKey], {
      minRemaining,
      drain,
      sessionHardBlockAtUsed,
    }),
  }));

  const eligible = evaluated.filter((c) => c.eligible);
  if (eligible.length === 0) {
    // Automatic free fallback: try deepseek first, then glm (unless user excluded !free)
    const freeChain = evaluateFreeChain(config, role, snapshots, {
      excludeProviders,
      excludeFamilies,
      failedProviders,
      minRemaining,
      drain,
      sessionHardBlockAtUsed,
    });

    if (freeChain.eligible.length > 0) {
      const chosenFree = freeChain.eligible[0];
      const built = buildTarget(config, chosenFree.providerKey, role, shift, exactRung);
      const fallbackNext = freeChain.eligible.length > 1
        ? buildTarget(config, freeChain.eligible[1].providerKey, role, shift, exactRung)
        : null;

      const assignments = Array.from({ length: count }, (_, idx) => ({
        slot: idx + 1,
        selectedBy: `auto_free_fallback (${chosenFree.providerKey})`,
        weeklyRemaining: null,
        sessionUsed: null,
        ...built,
      }));

      const paidSummary = evaluated.map((c) => `${c.providerKey}: ${c.reason}`).join(" | ");
      return {
        ok: true,
        blocked: false,
        mode: "auto_free_fallback",
        role: roleKey,
        t3Role: role.t3Role || "general",
        shift,
        exactRung,
        drain,
        spread,
        threshold: minRemaining,
        margin,
        preferred,
        target: assignments[0].target,
        fallbackTarget: fallbackNext ? fallbackNext.target : null,
        fallbackProvider: fallbackNext ? fallbackNext.providerKey : null,
        message: `Tüm ücretli sağlayıcılar eşik altında (%${minRemaining}) veya uygun değil (${paidSummary}). Otomatik ücretsiz fallback seçildi: ${chosenFree.providerKey}` +
          (fallbackNext ? ` (çalışma anında hata verirse yedek: ${fallbackNext.providerKey}).` : "."),
        assignments,
        candidates: [...evaluated, ...freeChain.evaluated],
        warnings,
      };
    }

    const resetTimes = evaluated
      .map((c) => c.resetsAt)
      .filter(Boolean)
      .sort();
    const summary = [...evaluated, ...freeChain.evaluated]
      .map((c) => `${c.providerKey}: ${c.reason}`)
      .join(" | ");
    return {
      ok: false,
      blocked: true,
      mode: "auto",
      role: roleKey,
      t3Role: role.t3Role || "general",
      threshold: minRemaining,
      margin,
      drain,
      earliestResetAt: resetTimes[0] ?? null,
      message: `Uygun aday yok (eşik >= %${minRemaining}, drain=${drain}, ücretsiz fallback da müsait değil). ${summary}. Alt ajan başlatmayın, kullanıcıya bildirin.`,
      candidates: [...evaluated, ...freeChain.evaluated],
      warnings,
    };
  }

  eligible.sort((a, b) => compareEligible(a, b, tieBreakerOrder));
  const { ordered, primaryReason } = selectPreferredOrder(config, eligible, preferred, margin);

  const assignments = Array.from({ length: count }, (_, idx) => {
    const chosen = spread ? ordered[idx % ordered.length] : ordered[0];
    const built = buildTarget(config, chosen.providerKey, role, shift, exactRung);
    return {
      slot: idx + 1,
      selectedBy: spread
        ? `spread[${idx % ordered.length}] (${idx % ordered.length === 0 ? primaryReason : "next_highest"})`
        : primaryReason,
      weeklyRemaining: chosen.weeklyRemaining,
      sessionUsed: chosen.sessionUsed,
      ...built,
    };
  });

  return {
    ok: true,
    blocked: false,
    mode: spread ? "auto_spread" : "auto",
    role: roleKey,
    t3Role: role.t3Role || "general",
    shift,
    exactRung,
    drain,
    spread,
    threshold: minRemaining,
    margin,
    preferred,
    target: assignments[0].target,
    assignments,
    candidates: evaluated,
    warnings,
  };
}
