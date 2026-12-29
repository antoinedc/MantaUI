// modelUsability.mjs — "can this model take a turn right now?": the health registers that exclude a model and the plan's
// exhaustion check. Pure; time arrives as `nowMs`. No provider NAME appears here.

import { endpointKey } from "./endpointKey.mjs";
import { marginalCost, applicableLiveWindows } from "./marginalCost.mjs";

// Provider-keyed (account register) health states that EXCLUDE a provider
// from automatic routing. `failing` is soft and never excludes.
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

// "Is this model usable RIGHT NOW?" — the deterministic answer to "of X, Y,
// Z, which can take a turn?". Hard exclusions only: the
// account/endpoint health registers and subscription exhaustion (via
// marginalCost), never a soft preference. `resetsAt` (epoch
// ms) is the earliest instant an exhausted/rate-limited account recovers,
// when known. Pure.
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
  if (account && marginalCost({ model: candidate, account, nowMs }).exhausted) {
    const full = applicableLiveWindows(account, candidate)
      .filter((w) => isNum(w?.pct) && w.pct >= 100 && isNum(w?.resetsAt));
    // Usable again only once EVERY exhausted window has reset.
    const resetsAt = full.length ? Math.max(...full.map((w) => w.resetsAt)) : null;
    return { model: key, usable: false, reason: "plan usage limit reached", resetsAt };
  }
  return { model: key, usable: true, reason: null, resetsAt: null };
}
