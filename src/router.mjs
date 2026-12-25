import { getProviderLadder } from "./config.mjs";

function normalizeToken(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "");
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
  for (const [key, prov] of Object.entries(config.providers || {})) {
    if (key.toLowerCase() === token) return key;
    if (prov.providerInstanceId?.toLowerCase() === token) return key;
    if (Array.isArray(prov.aliases) && prov.aliases.some((a) => a.toLowerCase() === token)) {
      return key;
    }
  }
  return null;
}

/**
 * Parses a compact shorthand string such as:
 *   "@frontend claude +1 drain"
 *   "acemi-player x3 spread -1"
 *   "@advisor cross +1"
 */
export function parseSpec(config, spec) {
  const parsed = {
    role: null,
    provider: null,
    shift: 0,
    drain: false,
    spread: false,
    cross: false,
    count: 1,
    unknownTokens: [],
  };
  if (!spec || typeof spec !== "string") return parsed;

  const tokens = spec.trim().split(/\s+/).filter(Boolean);
  for (const raw of tokens) {
    const t = raw.toLowerCase();
    if (t === "drain" || t === "--drain") {
      parsed.drain = true;
      continue;
    }
    if (t === "spread" || t === "--spread") {
      parsed.spread = true;
      continue;
    }
    if (t === "cross" || t === "--cross") {
      parsed.cross = true;
      continue;
    }
    if (/^[+-]\d+$/.test(t)) {
      parsed.shift += Number.parseInt(t, 10);
      continue;
    }
    if (/^x(\d+)$/.test(t)) {
      parsed.count = Math.max(1, Number.parseInt(t.slice(1), 10));
      continue;
    }
    if (t === "mod" || t === "mod1" || t === "mod2" || t === "auto") {
      continue;
    }
    if (!parsed.role) {
      const roleKey = resolveRoleKey(config, raw);
      if (roleKey) {
        parsed.role = roleKey;
        continue;
      }
    }
    if (!parsed.provider) {
      const provKey = resolveProviderKey(config, raw);
      if (provKey) {
        parsed.provider = provKey;
        continue;
      }
    }
    parsed.unknownTokens.push(raw);
  }
  return parsed;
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

function buildTarget(config, providerKey, role, shift) {
  const prov = config.providers[providerKey];
  const ladder = getProviderLadder(config, providerKey);
  const baseIndex = role.defaults[providerKey];
  const rawIndex = baseIndex + shift;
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
    shiftApplied: targetIndex - baseIndex,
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
  const rawProvider = request.provider ?? fromSpec?.provider ?? null;
  let pinnedProvider = null;
  if (rawProvider) {
    pinnedProvider = resolveProviderKey(config, rawProvider);
    if (!pinnedProvider) {
      return {
        ok: false,
        blocked: true,
        error: `Unknown provider '${rawProvider}'. Available providers: ${Object.keys(config.providers).join(", ")}`,
      };
    }
    if (role.defaults[pinnedProvider] === undefined) {
      return {
        ok: false,
        blocked: true,
        error: `Role '${roleKey}' has no default rung configured for provider '${pinnedProvider}'.`,
      };
    }
  }

  const shift = Number.isInteger(request.shift) ? request.shift : (fromSpec?.shift ?? 0);
  const drain = Boolean(request.drain ?? fromSpec?.drain ?? false);
  const spread = Boolean(request.spread ?? fromSpec?.spread ?? false);
  const count = Math.max(1, Number.isInteger(request.count) ? request.count : (fromSpec?.count ?? 1));
  const excludeFamilies = new Set(
    (request.excludeFamilies || []).map((f) => normalizeToken(f)).filter(Boolean),
  );
  if (request.previousFamily) {
    excludeFamilies.add(normalizeToken(request.previousFamily));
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

  // Mode 2: Pinned provider
  if (pinnedProvider) {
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
            ? " Threshold'u geçmek için 'drain' kullanabilirsiniz."
            : ""),
        candidates: [{ providerKey: pinnedProvider, ...evalRes }],
        warnings,
      };
    }

    const built = buildTarget(config, pinnedProvider, role, shift);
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

  // Mode 1: Auto (preferred + margin vs highest remaining weekly)
  const candidateKeys = Object.keys(role.defaults).filter((provKey) => {
    const prov = config.providers[provKey];
    if (!prov || prov.optInOnly) return false;
    const family = normalizeToken(prov.family || provKey);
    if (excludeFamilies.has(family) || excludeFamilies.has(normalizeToken(provKey))) {
      return false;
    }
    return true;
  });

  const evaluated = candidateKeys.map((providerKey) => ({
    providerKey,
    ...evaluateCandidate(config, providerKey, snapshots[providerKey], {
      minRemaining,
      drain,
      sessionHardBlockAtUsed,
    }),
  }));

  const eligible = evaluated.filter((c) => c.eligible);
  if (eligible.length === 0) {
    const resetTimes = evaluated
      .map((c) => c.resetsAt)
      .filter(Boolean)
      .sort();
    const summary = evaluated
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
      message: `Uygun aday yok (eşik >= %${minRemaining}, drain=${drain}). ${summary}. Alt ajan başlatmayın, kullanıcıya bildirin.`,
      candidates: evaluated,
      warnings,
    };
  }

  eligible.sort((a, b) => compareEligible(a, b, tieBreakerOrder));

  const maxKnown = eligible.find((c) => c.weeklyRemaining !== null)?.weeklyRemaining ?? null;

  // Preferred matching: if `preferred` matches a shared family name (e.g. "gpt" covering
  // both "gpt" and "gpt-sci"), select the highest-remaining eligible account in that family.
  // If `preferred` is an account-specific key (e.g. "gpt-sci"), match only that exact key.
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

  const assignments = Array.from({ length: count }, (_, idx) => {
    const chosen = spread ? ordered[idx % ordered.length] : ordered[0];
    const built = buildTarget(config, chosen.providerKey, role, shift);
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
