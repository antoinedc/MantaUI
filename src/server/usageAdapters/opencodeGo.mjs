// opencodeGo.mjs — usage adapter for the OpenCode Go subscription.
//
// Credential: the key the user pasted into the connect card. That flow
// (`opencode:provider-auth` "key" action) hands it to opencode's OWN credential
// store; this adapter only READS it back (`readProviderApiKeyOrThrow`: "" when no
// key is stored, a throw when the store cannot be read). No Manta config field,
// no secrets-store entry. With no key, `detect()` is false: a silent inactive
// state, not an error. A failed read throws, so the poller carries the last
// reading instead of treating Go as disconnected.
//
// SECURITY: the key goes into one request header and nowhere else — never into
// an error message, a log line or a returned snapshot.
//
// Endpoint (live-checked 2026-12-17): GET https://opencode.ai/inference/go/v1/usage
//   200 {"usage":{"rolling":{status,percent,resetsAt},"weekly":{…},"monthly":{…}}}
//   401 {"type":"error","error":{"type":"AuthError","message":"Unauthorized"}}
//   403 {"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}
// `status` is "ok" | "rate-limited"; `percent` is 0–100; `resetsAt` an ISO string.
//
// providerIDs: `"opencode-go"` is the exact opencode provider id (live-checked on
// the pinned opencode), and the adapter id is the same string — no short alias.

import { readProviderApiKeyOrThrow } from "../opencode.mjs";
import { normalizeWindow, usageWindowLabel } from "./normalizeWindow.mjs";
import { httpError } from "./httpError.mjs";
import { isUsageAtLimit } from "../usageStopper.mjs";

const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const PROVIDER_ID = "opencode-go";

// Throws when the credential store cannot be read: that is a failed poll (the
// poller keeps the last reading), not "no key" (which drops it).
async function defaultReadKey() {
  return readProviderApiKeyOrThrow(PROVIDER_ID);
}

// Shortest first — the composer dial reports windows[0] as "right now".
const METERS = [
  { field: "rolling", kind: "session", label: usageWindowLabel(5 * 3600) },
  { field: "weekly", kind: "weekly", label: usageWindowLabel(7 * 86400) },
  // A billing month, not a fixed length: no "30d" to guess.
  { field: "monthly", kind: "monthly", label: "monthly" },
];

// The provider's own sentence from an error body, or "" (a body that is not the
// documented envelope is simply not quoted).
async function providerMessage(res) {
  try {
    const body = await res.json();
    const msg = body?.error?.message;
    return typeof msg === "string" ? msg.slice(0, 200) : "";
  } catch {
    return "";
  }
}

export const opencodeGoAdapter = {
  id: PROVIDER_ID,
  providerIDs: [PROVIDER_ID],
  // Has plan windows (5 h, weekly, monthly): the budget reserve applies.
  windowed: true,
  // A 401 / 403 on the usage call is reported to the provider's account health (the
  // Accounts row and launches read it), and a good reading clears it. Go only: Kimi's
  // usage endpoint is a separate web API whose 403 does not mean its models refuse.
  reportsHealth: true,

  async detect({ readKey = defaultReadKey } = {}) {
    const key = await readKey();
    return typeof key === "string" && key.length > 0;
  },

  async fetch({ readKey = defaultReadKey, fetchImpl = fetch } = {}) {
    const key = await readKey();
    if (!key) throw new Error("no OpenCode Go API key available");

    const res = await fetchImpl(USAGE_URL, { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) {
      const err = httpError(res, "opencode-go usage");
      const why = await providerMessage(res);
      if (why) {
        err.message = `${err.message} — ${why}`;
        err.providerMessage = why;
      }
      throw err;
    }
    const data = await res.json();
    const usage = data?.usage;

    const windows = [];
    let rateLimited = false;
    for (const m of METERS) {
      const meter = usage?.[m.field];
      if (!meter || typeof meter !== "object") continue;
      // A window Go reports as rate-limited refuses work whatever its percent
      // says; the resume engine gates on percent, so it must read 100 here or a
      // stopped conversation would "recover" while Go still blocks it.
      const blocked = meter.status === "rate-limited";
      if (blocked) rateLimited = true;
      const w = normalizeWindow({
        kind: m.kind,
        label: m.label,
        pct: blocked ? 100 : meter.percent,
        resetsAt: meter.resetsAt,
      });
      if (w) windows.push(w);
    }
    // A 200 with none of the three meters is a payload we don't understand:
    // fail loudly so the poller carries the last reading forward (stale), never
    // an empty or 0% one.
    if (windows.length === 0) throw new Error("opencode-go usage: no usage meters in the response");

    const exhausted = rateLimited || isUsageAtLimit(windows);
    return { provider: PROVIDER_ID, kind: "subscription", windows, ...(exhausted ? { exhausted: true } : {}) };
  },
};
