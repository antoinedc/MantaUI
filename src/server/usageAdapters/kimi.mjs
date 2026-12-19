// kimi.mjs — usage adapter for Kimi For Coding (BET-737).
//
// Credential: the SAME key the user already pasted into the Kimi connect
// card. That flow (`opencode:provider-auth` "key" action, src/server/
// rpc.mjs) stores it in opencode's OWN credential store under the region's
// integration (src/server/opencode.mjs `setProviderApiKey`). This adapter is a READER
// of that connection, not a second place to enter it — no config field, no
// secrets-store entry, no new file (`readProviderApiKeyOrThrow`, also in
// opencode.mjs, returns "" for a missing entry and throws when the store
// cannot be read). If the user hasn't connected Kimi, `detect()` is simply
// false: a silent, correct inactive state, not an error. An unreadable store
// throws, so the poller carries the last reading instead of dropping it.
//
// Absolutes ARE available here (unlike claude/codex) — `used`/`limit` are
// populated so the popover can show "139 / 200 requests"; normalizeWindow
// derives `pct` from them. Counts may arrive as strings, and some plans send
// only `remaining` — normalizeWindow already handles both, so the raw fields
// are passed straight through.
//
// providerIDs: opencode 2.0.30 has one Kimi For Coding provider per region —
// `kimi-code-plan-global` (kimi.ai) and `kimi-code-plan-cn` (kimi.com) — the ids
// this repo uses everywhere else (src/server/kimiRegion.mjs,
// src/shared/streamInterpretation.mjs AUTH_PROVIDER_LABELS). `kimi-for-coding`
// is only a MODEL id there. A key works only on its own region's endpoint, and
// connecting (`connectKimiKey`) leaves exactly one credential, so the adapter
// reads the region that HOLDS the key — never a fixed one. (A box that somehow
// holds both, e.g. one filled by hand in opencode, reads kimi.ai's first, the
// same order a key is tried at connect.)

import { readProviderApiKey, readProviderApiKeyOrThrow } from "../opencode.mjs";
import { normalizeWindow, usageWindowLabel } from "./normalizeWindow.mjs";
import { httpError } from "./httpError.mjs";
import { isUsageAtLimit } from "../usageStopper.mjs";
import { KIMI_REGIONS } from "../kimiRegion.mjs";

// Default I/O — overridable per-call so tests never touch opencode's real
// auth store or the network. Throws when the credential store cannot be read:
// that is a failed poll (the poller keeps the last reading), not "no key"
// (which drops it).
async function defaultReadKey(providerID) {
  return readProviderApiKeyOrThrow(providerID);
}

// The first region with a non-empty key, or null.
async function connectedRegion(readKey) {
  for (const region of KIMI_REGIONS) {
    const key = await readKey(region.providerID);
    if (typeof key === "string" && key.length > 0) return { ...region, key };
  }
  return null;
}

// `limits[]` entries carry a `window.duration` + `window.timeUnit` pair —
// normalize to minutes so a provider-side unit change (e.g. "hour" instead of
// "minute") degrades to "no session window found" instead of throwing.
function minutesOf(window) {
  const duration = Number(window?.duration);
  if (!Number.isFinite(duration)) return null;
  const unit = String(window?.timeUnit ?? "").toLowerCase();
  if (unit.startsWith("min")) return duration;
  if (unit.startsWith("hour") || unit.startsWith("hr")) return duration * 60;
  if (unit.startsWith("day")) return duration * 60 * 24;
  return null;
}

function windowFromDetail(detail, kind, label) {
  if (!detail || typeof detail !== "object") return null;
  return normalizeWindow({
    kind,
    label,
    used: detail.used,
    limit: detail.limit,
    remaining: detail.remaining,
    resetsAt: detail.resetTime,
  });
}

export const kimiAdapter = {
  id: "kimi",
  providerIDs: KIMI_REGIONS.map((r) => r.providerID),
  // BET-1400 (§11.2): has plan windows (5h session + weekly) — reserve applies.
  windowed: true,

  // The opencode providerID that currently holds the key (what a "Keep going"
  // resume must pin its model to), or null when Kimi isn't connected. Not a
  // poll, so it keeps the reader that answers "" on a failed read: the server
  // calls this from places that do not catch.
  async connectedProviderID({ readKey = readProviderApiKey } = {}) {
    return (await connectedRegion(readKey))?.providerID ?? null;
  },

  async detect({ readKey = defaultReadKey } = {}) {
    return (await connectedRegion(readKey)) !== null;
  },

  async fetch({ readKey = defaultReadKey, fetchImpl = fetch } = {}) {
    const region = await connectedRegion(readKey);
    if (!region) throw new Error("no Kimi Code API key available");

    const res = await fetchImpl(region.usageUrl, {
      headers: { Authorization: `Bearer ${region.key}` },
    });
    if (!res.ok) throw httpError(res, "kimi usage");
    const data = await res.json();

    // Windows are emitted SHORTEST-FIRST (session before weekly) — the
    // ordering contract on UsageSnapshot.windows: the composer dial reports
    // windows[0] and must never show a weekly number as "right now".
    const windows = [];

    // `limits[]` entries carry `window` + `detail`; the 300-minute (5h) entry
    // is the session window.
    const limitsArr = Array.isArray(data?.limits) ? data.limits : [];
    const sessionEntry = limitsArr.find((l) => minutesOf(l?.window) === 300);
    const session = windowFromDetail(sessionEntry?.detail, "session", usageWindowLabel(300 * 60));
    if (session) windows.push(session);

    // `usage` is the WEEKLY window.
    const weekly = windowFromDetail(data?.usage, "weekly", usageWindowLabel(7 * 86400));
    if (weekly) windows.push(weekly);

    // No planLabel on this endpoint — it needs a cookie-auth web API, out of
    // scope per the issue spec.
    const exhausted = isUsageAtLimit(windows);
    return { provider: "kimi", kind: "subscription", windows, ...(exhausted ? { exhausted: true } : {}) };
  },
};
