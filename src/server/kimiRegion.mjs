// Kimi For Coding region handling (BET-72).
//
// opencode 2.0.30 has no single Kimi provider: `kimi-for-coding` is a 404
// there and the plan is one integration per site — `kimi-code-plan-global`
// (kimi.ai) and `kimi-code-plan-cn` (kimi.com). A key only works on the site
// that issued it. The user sees ONE "Kimi" row and never picks a site; the box
// decides here, authoritatively, which integration the key belongs to.
//
// opencode's own `POST /api/integration/{id}/connect/key` does NOT validate: it
// answers 204 for any string (checked on 2.0.30 with a made-up key), so "try
// connecting and see who rejects it" tells nothing. The key is checked against
// Kimi's own API instead — the same `GET {base}/usages` the usage meter calls
// every poll — and the integration whose site accepts it is where it is stored.
// opencode's credential store is the only record of the region: the connected
// integration IS the stored region, and `connectKimiKey` keeps at most one.
//
// SECURITY: the key is sent only to Kimi's two documented hosts (kimi.ai first;
// kimi.com only after kimi.ai rejected it) and is never logged or returned.

/** The ONE row id the connect UI, the wire and the iOS app use for Kimi. Not an opencode provider id. */
export const KIMI_ROW_ID = "kimi-for-coding";

/**
 * The two regions, in the order a pasted key is tried. kimi.ai first: Kimi
 * accepts at least some kimi.ai keys on api.kimi.com too (undocumented), so
 * trying kimi.com first could file a global key under the wrong region; the
 * reverse is harmless — a kimi.com key is rejected by kimi.ai or, if accepted,
 * works there too.
 */
// What was and was not verified (2026-12-17): both hosts answer a made-up key on
// `/coding/v1/usages` with 401 JSON. A 2xx for a real key is verified only for
// api.kimi.com (the usage meter has relied on it since BET-737); for api.kimi.ai
// it rests on a third-party report of a live kimi.ai account — no real Kimi key
// was available here, so "wrong-region key → 401" is likewise unverified.
export const KIMI_REGIONS = Object.freeze([
  Object.freeze({ providerID: "kimi-code-plan-global", usageUrl: "https://api.kimi.ai/coding/v1/usages" }),
  Object.freeze({ providerID: "kimi-code-plan-cn", usageUrl: "https://api.kimi.com/coding/v1/usages" }),
]);

export const KIMI_REGION_IDS = Object.freeze(KIMI_REGIONS.map((r) => r.providerID));

const PROBE_TIMEOUT_MS = 10_000;

/** True for the Kimi row id or either region's opencode provider id. */
export const isKimiId = (id) => id === KIMI_ROW_ID || KIMI_REGION_IDS.includes(id);

/**
 * Ask ONE region whether it accepts `key`.
 * "accepted" (2xx), "rejected" (401 / 403: the region does not know this key),
 * "unknown" (anything else: a 5xx, a 429, a timeout, no network — no verdict).
 * @param {string} key
 * @param {{usageUrl:string}} region
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [deps]
 * @returns {Promise<"accepted"|"rejected"|"unknown">}
 */
export async function probeKimiKey(key, region, { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const res = await fetchImpl(region.usageUrl, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return "accepted";
    if (res.status === 401 || res.status === 403) return "rejected";
    return "unknown";
  } catch (e) {
    // No verdict, and the caller says so ("unreachable"); the log names the region, never the key.
    console.warn(`[kimi-region] ${region.providerID}: key check failed (${e?.name ?? "error"})`);
    return "unknown";
  }
}

/**
 * Connect a pasted Kimi key: find the region that accepts it, store it under
 * that region's integration, drop any credential left under the other region.
 *
 * Failure vocabulary is the provider-auth one (`unauthorized` | `unreachable` |
 * `bad_response`): `unauthorized` only when EVERY region rejected the key;
 * `unreachable` when no region accepted it but at least one gave no verdict (so
 * a Kimi outage never reads as "your key is wrong").
 *
 * @param {string} key
 * @param {object} deps
 * @param {(providerID:string, key:string)=>Promise<{ok:boolean,error?:string,detail?:string}>} deps.setKey  store a key
 * @param {(providerID:string)=>Promise<{ok:boolean,error?:string,detail?:string}>} deps.removeAuth  drop a region's credential
 * @param {()=>Promise<string[]>} deps.authedIds  integrations that hold a credential
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {number} [deps.timeoutMs]
 * @returns {Promise<{ok:true, providerID:string} | {ok:false, error:string, detail?:string}>}
 */
export async function connectKimiKey(key, { setKey, removeAuth, authedIds, fetchImpl, timeoutMs }) {
  let region = null;
  let sawNoVerdict = false;
  for (const candidate of KIMI_REGIONS) {
    const verdict = await probeKimiKey(key, candidate, { fetchImpl, timeoutMs });
    if (verdict === "accepted") {
      region = candidate;
      break;
    }
    if (verdict === "unknown") sawNoVerdict = true;
  }
  if (!region) {
    return sawNoVerdict
      ? { ok: false, error: "unreachable", detail: "Couldn't reach Kimi to check the key." }
      : { ok: false, error: "unauthorized", detail: "Kimi didn't accept this key." };
  }

  const stored = await setKey(region.providerID, key);
  if (!stored?.ok) return stored ?? { ok: false, error: "bad_response" };

  // A key replaced from the other region: leave exactly one credential, so the
  // usage meter and the resume action have one unambiguous region.
  const held = new Set(await authedIds());
  for (const other of KIMI_REGIONS) {
    if (other.providerID === region.providerID || !held.has(other.providerID)) continue;
    const removed = await removeAuth(other.providerID);
    if (!removed?.ok) return removed ?? { ok: false, error: "bad_response" };
  }
  return { ok: true, providerID: region.providerID };
}

/**
 * Drop the Kimi credential, whichever region holds it.
 * @param {(providerID:string)=>Promise<{ok:boolean,error?:string,detail?:string}>} removeAuth
 */
export async function disconnectKimi(removeAuth) {
  for (const region of KIMI_REGIONS) {
    const r = await removeAuth(region.providerID);
    if (!r?.ok) return r ?? { ok: false, error: "bad_response" };
  }
  return { ok: true };
}
