// modelUsability.mjs — "can this model take a turn right now?": the health registers that exclude a model, the plan's
// exhaustion check, and the builders of both from the box's readers. Pure; time arrives as `nowMs`. No provider NAME
// appears here.

import { endpointKey } from "./endpointKey.mjs";
import { windowAppliesToModel } from "./seatChoice.mjs";

// Provider-keyed (account register) health states that EXCLUDE a provider
// from work. `failing` is soft and never excludes.
export const HEALTH_EXCLUDED = {
  "out-of-credit": "out-of-credit",
  "unauthorized": "unauthorized",
  "rate-limited": "rate-limited",
};

// Endpoint-keyed (endpoint register, BET-1536/W4) health states that EXCLUDE
// one endpoint. `unproven`/`degraded` are soft and only deprioritise.
export const ENDPOINT_HEALTH_EXCLUDED = {
  "dead": "dead",
  "not-found": "not-found",
  "forbidden": "forbidden",
  "rate-limited": "rate-limited",
};

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === "object";

/**
 * The account's windows that limit a request for `candidate` right now: not stale (its reset passed and the provider has
 * not published new numbers), not inactive, and applicable to the candidate's model (a model-scoped cap never limits
 * another model). The model id is `modelID ?? id`, the field `endpointKey` reads; a candidate without one is an unknown
 * model, for which scoped windows do not apply. The ONE filter behind exhaustion and the "usable again at" time.
 */
export function applicableLiveWindows(account, candidate) {
  const windows = Array.isArray(account?.windows) ? account.windows : [];
  const modelId = candidate?.modelID ?? candidate?.id ?? null;
  return windows.filter((w) => w && w.stale !== true && w.active !== false && windowAppliesToModel(w, modelId));
}

/** True when this account would refuse a turn on `candidate`: flagged, an empty credit balance, or a full plan window. */
export function accountExhausted(account, candidate) {
  if (!account) return false;
  if (account.exhausted === true) return true;
  if (account.kind === "credit") return isNum(account.balance) && account.balance <= 0;
  return account.kind === "subscription" && applicableLiveWindows(account, candidate).some((w) => isNum(w.pct) && w.pct >= 100);
}

// "Is this model usable RIGHT NOW?" — the deterministic answer to "of X, Y,
// Z, which can take a turn?". Hard exclusions only: the
// account/endpoint health registers and plan exhaustion, never a soft
// preference. `resetsAt` (epoch ms) is the earliest instant an exhausted/
// rate-limited account recovers, when known. Pure.
export function modelUsability(candidate, services = {}, nowMs = 0) {
  const key = endpointKey(candidate);
  const pid = candidate?.providerID;
  const account = services.accounts?.[pid];
  const accountHealth = HEALTH_EXCLUDED[services.health?.[pid]];
  if (accountHealth) {
    return { model: key, usable: false, reason: `account ${accountHealth}`, resetsAt: services.healthUntil?.[pid] ?? null };
  }
  const endpointHealth = ENDPOINT_HEALTH_EXCLUDED[services.endpointHealth?.[key]];
  if (endpointHealth) return { model: key, usable: false, reason: `endpoint ${endpointHealth}`, resetsAt: null };
  if (accountExhausted(account, candidate)) {
    const full = applicableLiveWindows(account, candidate).filter((w) => isNum(w?.pct) && w.pct >= 100 && isNum(w?.resetsAt));
    // Usable again only once EVERY exhausted window has reset.
    const resetsAt = full.length ? Math.max(...full.map((w) => w.resetsAt)) : null;
    return { model: key, usable: false, reason: "plan usage limit reached", resetsAt };
  }
  return { model: key, usable: true, reason: null, resetsAt: null };
}

// Map usage snapshots (src/server/usage.mjs — adapter-shaped, keyed by the
// opencode providerIDs they cover) into the per-providerID account state
// `modelUsability` reads.
export function accountsFromSnapshots(snapshots) {
  const out = {};
  for (const s of Array.isArray(snapshots) ? snapshots : []) {
    if (!isObj(s)) continue;
    const providerIDs = Array.isArray(s.providerIDs) ? s.providerIDs : [];
    if (providerIDs.length === 0) continue;
    // Inactive windows (a model-scoped cap not in force) limit nothing.
    const windows = Array.isArray(s.windows) ? s.windows.filter((w) => w?.active !== false) : [];
    // The account kind is DECLARED by the adapter/descriptor, never inferred
    // from `balance` (BET-1269 5e): a subscription that also reports a credit
    // balance (codex) must not be read as prepaid credit. A snapshot with no
    // declared kind falls back to "credit" only when it is structurally a
    // balance-only account; otherwise the adapter is incomplete and must be
    // fixed, not guessed around.
    let kind =
      typeof s.kind === "string" && (s.kind === "subscription" || s.kind === "credit")
        ? s.kind
        : typeof s.balance === "number" && windows.length === 0
          ? "credit"
          : "subscription";
    const account = {
      kind,
      windows,
      ...(typeof s.balance === "number" ? { balance: s.balance } : {}),
      ...(typeof s.overagePrice === "number" ? { overagePrice: s.overagePrice } : {}),
      ...(s.exhausted === true ? { exhausted: true } : {}),
    };
    for (const pid of providerIDs) out[pid] = account;
  }
  return out;
}

// The per-provider health map (keyed by opencode providerID). Derived from the
// providerIDs present in the candidate catalogue (union with the snapshots'
// providerIDs) so every provider that might be considered carries a state.
export function healthFor(providerIDs, providerHealthState) {
  const stateFn =
    typeof providerHealthState === "function" ? providerHealthState : null;
  if (!stateFn) return {};
  const out = {};
  for (const pid of new Set(Array.isArray(providerIDs) ? providerIDs : [])) {
    if (typeof pid !== "string" || !pid) continue;
    try {
      const st = stateFn(pid);
      if (typeof st === "string" && st) out[pid] = st;
    } catch {
      // A throwing health reader must never break the build.
    }
  }
  return out;
}

// The per-ENDPOINT health map (W4/BET-1536, keyed by "providerID/modelID").
// Mirrors healthFor but over the candidate endpoints' own keys, resolved from
// the endpoint register's snapshot. An absent entry (or a throwing reader)
// stays permissive.
export function endpointHealthFor(endpoints, endpointHealthSnapshot) {
  const snapFn = typeof endpointHealthSnapshot === "function" ? endpointHealthSnapshot : null;
  if (!snapFn) return {};
  const out = {};
  for (const m of Array.isArray(endpoints) ? endpoints : []) {
    const key = endpointKey(m);
    if (!key) continue;
    try {
      const st = snapFn()?.[key];
      if (typeof st === "string" && st) out[key] = st;
    } catch {
      // A throwing health reader must never break the build.
    }
  }
  return out;
}
