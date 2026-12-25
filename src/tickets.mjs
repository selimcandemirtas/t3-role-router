import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_TICKET_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_ENFORCE_TTL_MS = 30 * 60 * 1000; // 30 minutes

export function defaultStateDir() {
  if (process.env.T3_ROUTER_STATE_DIR) return process.env.T3_ROUTER_STATE_DIR;
  if (process.env.T3_ROUTER_HOME) return process.env.T3_ROUTER_HOME;
  return path.join(os.homedir(), ".t3-router");
}

function stateFilePath(stateDir) {
  return path.join(stateDir || defaultStateDir(), "guard-state.json");
}

function normalizeEnforcedEntry(entry, nowMs) {
  if (typeof entry === "number") {
    return entry > nowMs ? { expiresAt: entry, expectedSpecs: [] } : null;
  }
  if (entry && typeof entry === "object" && typeof entry.expiresAt === "number" && entry.expiresAt > nowMs) {
    return {
      expiresAt: entry.expiresAt,
      expectedSpecs: Array.isArray(entry.expectedSpecs) ? entry.expectedSpecs : [],
    };
  }
  return null;
}

function loadState(filePath, nowMs) {
  let state = { tickets: [], enforced: {} };
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object") {
        state.tickets = Array.isArray(parsed.tickets) ? parsed.tickets : [];
        state.enforced = parsed.enforced && typeof parsed.enforced === "object" ? parsed.enforced : {};
      }
    }
  } catch {
    state = { tickets: [], enforced: {} };
  }
  state.tickets = state.tickets.filter((t) => t && t.expiresAt > nowMs && t.remainingUses > 0);
  for (const [sid, entry] of Object.entries(state.enforced)) {
    const normalized = normalizeEnforcedEntry(entry, nowMs);
    if (normalized) {
      state.enforced[sid] = normalized;
    } else {
      delete state.enforced[sid];
    }
  }
  return state;
}

function saveState(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Records resolved target slots as short-lived tickets so the guard hook can verify
 * that delegate_task uses the exact target issued by route_resolve (zero switcheroo).
 */
export function issueTickets(assignments, options = {}) {
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const ttlMs = typeof options.ttlMs === "number" ? options.ttlMs : DEFAULT_TICKET_TTL_MS;
  const filePath = stateFilePath(options.stateDir);
  const state = loadState(filePath, nowMs);

  const grouped = new Map();
  for (const a of assignments || []) {
    if (!a?.target?.providerInstanceId || !a?.target?.model) continue;
    const key = JSON.stringify({
      providerInstanceId: a.target.providerInstanceId,
      driverKind: a.target.driverKind || null,
      model: a.target.model,
      options: a.target.options || {},
    });
    const prev = grouped.get(key);
    if (prev) {
      prev.remainingUses += 1;
    } else {
      grouped.set(key, {
        id: crypto.randomUUID(),
        issuedAt: nowMs,
        expiresAt: nowMs + ttlMs,
        remainingUses: 1,
        target: {
          providerInstanceId: a.target.providerInstanceId,
          driverKind: a.target.driverKind || null,
          model: a.target.model,
          options: a.target.options || {},
        },
      });
    }
  }

  for (const ticket of grouped.values()) {
    state.tickets.push(ticket);
  }
  if (state.tickets.length > 50) {
    state.tickets = state.tickets.slice(-50);
  }
  saveState(filePath, state);
  return Array.from(grouped.values()).map((t) => t.id);
}

function optionsMatch(ticketOptions, callOptions) {
  const req = ticketOptions || {};
  const actual = callOptions || {};
  for (const [k, v] of Object.entries(req)) {
    if (actual[k] !== v) return false;
  }
  return true;
}

/**
 * Checks whether a delegate_task call's target matches an active ticket, consuming 1 use if so.
 */
export function consumeMatchingTicket(target, options = {}) {
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const filePath = stateFilePath(options.stateDir);
  const state = loadState(filePath, nowMs);

  if (!target || typeof target !== "object" || !target.model) {
    return { matched: false, reason: "delegate_task target missing model" };
  }

  const idx = state.tickets.findIndex((t) => {
    const tk = t.target;
    if (tk.model !== target.model) return false;
    if (target.providerInstanceId && tk.providerInstanceId !== target.providerInstanceId) return false;
    if (!target.providerInstanceId && target.driverKind && tk.driverKind && tk.driverKind !== target.driverKind) {
      return false;
    }
    if (!optionsMatch(tk.options, target.options)) return false;
    return true;
  });

  if (idx === -1) {
    return {
      matched: false,
      reason: "no active route_resolve ticket matches this delegate_task target",
    };
  }

  const ticket = state.tickets[idx];
  ticket.remainingUses -= 1;
  if (ticket.remainingUses <= 0) {
    state.tickets.splice(idx, 1);
  }
  saveState(filePath, state);
  return { matched: true, ticketId: ticket.id };
}

export function setSessionGuard(sessionId, enabled, expectedSpecs = [], options = {}) {
  if (!sessionId) return;
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const ttlMs = typeof options.ttlMs === "number" ? options.ttlMs : DEFAULT_ENFORCE_TTL_MS;
  const filePath = stateFilePath(options.stateDir);
  const state = loadState(filePath, nowMs);
  if (enabled) {
    state.enforced[sessionId] = {
      expiresAt: nowMs + ttlMs,
      expectedSpecs: Array.isArray(expectedSpecs) ? expectedSpecs : [],
    };
  } else {
    delete state.enforced[sessionId];
  }
  saveState(filePath, state);
}

export function getSessionGuard(sessionId, options = {}) {
  if (!sessionId) return { enforced: false, expectedSpecs: [] };
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const filePath = stateFilePath(options.stateDir);
  const state = loadState(filePath, nowMs);
  const entry = state.enforced[sessionId];
  if (!entry) return { enforced: false, expectedSpecs: [] };
  return {
    enforced: true,
    expiresAt: entry.expiresAt,
    expectedSpecs: entry.expectedSpecs || [],
  };
}

// Backward-compatible helpers
export function setSessionEnforced(sessionId, enabled, options = {}) {
  setSessionGuard(sessionId, enabled, [], options);
}

export function isSessionEnforced(sessionId, options = {}) {
  return getSessionGuard(sessionId, options).enforced;
}
