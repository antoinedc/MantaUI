// providerHealth.mjs — the provider-health COMPATIBILITY facade (BET-1536).
//
// S4 replaced the in-memory provider-keyed event tracker this module used to
// be (BET-1240) with the two health registers in endpointHealth.mjs: the
// account register (providerID → out-of-credit/unauthorized) and the endpoint
// register (endpointKey → unproven/dead/degraded/not-found/forbidden/
// rate-limited). The old content moved there — this file is the thin read
// surface the Accounts channels and the router's provider-keyed
// `services.health` consume, so their callers do not change. There is nothing
// here to keep in sync: every method delegates to the engine, and the
// provider-level view (account state first, then the endpoint rollup —
// rate-limited → "rate-limited", dead → "failing") lives in the engine.
//
// What was DELETED (W4/BET-1536): `observeEvent` and `attributedProvider`
// (the per-session {adapterId, model} cache reuse from usageStopEnroll.mjs) —
// attribution belongs to the attempts pipeline now. The engine consumes S2's
// provider attempts only, fed by the attempts recorder's post-persist hook
// (wired in index.mjs). Health-eligible classification (BET-1230) lives in
// the attempts pipeline, not here.

import { createEndpointHealth } from "./endpointHealth.mjs";
import { endpointAttempts } from "./endpointAttempts.mjs";
import { providerAttentionMessage } from "./accountsCopy.mjs";

export { PROVIDER_HEALTH_STATE } from "./endpointHealth.mjs";

// Kept exported for compatibility with the pre-S4 export (tests of the old
// tracker asserted it); the engine's `dead` streak replaced it as the
// deprioritisation threshold.
export const MIN_FAILURES_TO_DEPRIORITIZE = 2;

export const PROVIDER_NOTICE_EVERY_MS = 12 * 3_600_000;

/**
 * The automatic provider notification (notify by judgment §3.6): signed out, out of credit, or the plan used up, at most once per provider and state in
 * 12 hours, kept across restarts (`work_meta`). A short rate limit and "failing" push nothing: a chat that stops for them is the supervisor's.
 * `send({title, message})` is `fireNotify`; a send that reached nobody isn't counted.
 */
export function createProviderNotice({ handle, send, now = Date.now, log = console.log }) {
  return async function notice(payload) {
    const { providerID, state, hold } = payload ?? {};
    const kind = state === "rate-limited" ? (hold ? "plan-used-up" : null) : state === "out-of-credit" || state === "unauthorized" ? state : null;
    const message = providerAttentionMessage(payload ?? {});
    if (!message) return;
    if (!kind) return void log(`[push] not-sent reason=provider-state source=provider provider=${providerID} state=${state}`);
    const key = `notice:provider:${providerID}:${kind}`;
    const t = now();
    const last = Number(handle.get("SELECT value FROM work_meta WHERE key=?", key)?.value ?? 0);
    if (last && t - last < PROVIDER_NOTICE_EVERY_MS) return void log(`[push] not-sent reason=provider-repeat source=provider provider=${providerID} state=${kind}`);
    // (written before the send: a second report of it while this one goes out is a repeat)
    const keep = (at) => handle.run("INSERT OR REPLACE INTO work_meta(key,value,at) VALUES (?,?,?)", key, String(at), t);
    keep(t);
    let out;
    try {
      out = await send({ title: "Provider needs attention", message });
    } catch (e) {
      keep(last);
      throw e;
    }
    if (out?.unreached) keep(last);
  };
}

/**
 * The Accounts/router-facing health surface over the endpoint-health engine.
 *
 * @param {object} deps
 * @param {() => number} [deps.now]
 * @param {(evt: {kind:string, payload:object}) => void} [deps.publish]  bus publish
 *   (a `provider-health.needs-attention` event fires ONCE per transition)
 * @param {(adapterId: string) => Promise<boolean>|boolean} [deps.recheckAtLimit]
 *   wire to recheckAdapterAtLimit — a cheap metadata fetch, ZERO model calls
 * @param {(adapterId: string) => string|null|Promise<string|null>} [deps.providerIDForAdapter]
 *   adapter id -> opencode providerID (usage.mjs)
 * @param {(providerID: string) => string|null} [deps.adapterForProvider]
 *   opencode providerID -> its usage adapter id, for the meter recheck
 * @param {({providerID: string, modelID: string, kind: string}) =>
 *   Promise<{outcome: string, code?: string|null}|null>} [deps.probeRun]
 *   ONE bounded real probe (W8) — a pinned runSynchronousSession with
 *   probe:true. Absent → the manual reset clears without a probe.
 * @param {() => number|null} [deps.lastRecoverySuccessAt]  the timestamp of
 *   the last SUCCESSFUL credential recovery, in SECONDS (§4.5a), exposed by
 *   opencode.mjs. Reserved for the recovery evidence path.
 * @param {object} [deps.engine]  test seam — a pre-built engine to delegate to
 * @returns {{ state, all, retry, retryIn, holdOf, deliverSnapshots, engine }}
 */
export function createProviderHealth({
  now = Date.now,
  publish = () => {},
  recheckAtLimit = async () => false,
  providerIDForAdapter = () => null,
  adapterForProvider = () => null,
  probeRun = null,
  lastRecoverySuccessAt = () => null,
  attempts = endpointAttempts,
  engine = null,
} = {}) {
  const health = engine ?? createEndpointHealth({
    now,
    publish,
    attempts,
    meterAtLimit: recheckAtLimit,
    adapterForProvider,
    providerIDForAdapter,
    probeRun,
    lastRecoverySuccessAt,
  });

  return {
    engine: health,
    /** The provider-keyed compatibility view (account precedence + rollup). */
    state: (providerID) => health.providerState(providerID),
    /** Every known provider mapped to its current state. */
    all: () => health.all(),
    /** The Accounts "Try again" action (W8 manual reset + bounded probe). */
    retry: (providerID) => health.retry(providerID),
    /** Remaining ms of the provider's longest active rate-limit deadline. */
    retryIn: (providerID) => health.retryIn(providerID),
    /** #108: `{window, resetInMs}` while the provider's whole plan is held until its stated reset, else null. */
    holdOf: (providerID) => health.holdOf(providerID),
    /** Recovery path #4: a supported provider's reader reporting funds. */
    deliverSnapshots: (snapshots) => health.deliverSnapshots(snapshots),
    /** A 401 / 403 (or a good reading) on a provider's usage call, as account evidence. */
    noteUsageRead: (reading) => health.noteUsageRead(reading),
  };
}
