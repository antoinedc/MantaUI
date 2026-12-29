// quotaRefusal.mjs — "this refusal means the whole plan is used up until a
// stated reset" (#98). Pure: no I/O, no clock.
//
// A provider's quota refusal is an ACCOUNT fact, not a per-model rate limit:
// every model on the plan draws from the same allowance, and the refusal says
// when it comes back. The health register used to keep it as a 2-minute limit
// on the one model that was refused, so the plan read as usable again two
// minutes later. This module reads the refusal so the register can hold the account
// until the reset the provider itself stated.
//
// WHERE A METER HOLDS THE PLAN, THE METER DECIDES (#109). Claude, Codex and
// Kimi have a usage meter: a refusal of theirs forces a meter refresh (seatLimitSignal.mjs) and the router
// holds the plan until the reset the meter reports, per seat and per model. This register
// is keyed by providerID, and Claude seats share "anthropic" while Codex seats share
// "openai" (a Claude model-scoped cap is not an account fact either), so a hold here
// would park seats that still have room. The refusal text holds a plan only for Go,
// whose refusal states its reset (Go has a meter too since #1942, and it agrees; the refusal
// also refreshes it). Do not add a Claude, Codex or Kimi recogniser below.
//
// Only refusals whose wording we KNOW carry a reset are recognised. Today that
// is OpenCode Go (HTTP 429, body `error.type` GoUsageLimitError, text
// "OpenCode Go usage limit reached (<weekly|monthly|5-hour>, resets in <time>)";
// a Retry-After in seconds is read when the error carries headers). A provider whose refusal is not listed
// here keeps the old behaviour (a short per-model rate limit) — in particular
// Claude seats, which are separate accounts behind one provider id and must
// never be parked as one. Add a provider by adding its recogniser below.

export const MAX_QUOTA_RESET_MS = 35 * 24 * 3_600_000; // a billing month and a bit

const UNIT_MS = [
  [/^d(ays?)?$/i, 86_400_000],
  [/^(h|hrs?|hours?)$/i, 3_600_000],
  [/^(m|mins?|minutes?)$/i, 60_000],
  [/^(s|secs?|seconds?)$/i, 1_000],
];

/**
 * "2d 14h" / "2 days" / "5hr 56min" / "12min" → milliseconds; null when the
 * text holds no duration.
 * @param {unknown} text
 * @returns {number|null}
 */
export function parseResetDurationMs(text) {
  if (typeof text !== "string") return null;
  let total = 0;
  let found = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
    const unit = UNIT_MS.find(([re]) => re.test(m[2]));
    if (!unit) continue;
    total += Number(m[1]) * unit[1];
    found = true;
  }
  return found ? Math.round(total) : null;
}

// The text the gateway sends today: "OpenCode Go usage limit reached (weekly,
// resets in 2d 22h). To keep going now, …" — and the older "Weekly usage limit
// reached. Resets in 2 days." Group 1 or 2 is the window.
const GO_WINDOW = "(5[- ]hour|\\d+[- ]hours?|weekly|monthly)";
const GO_WORDING = new RegExp(
  `^\\s*(?:OpenCode Go\\s+usage limit reached\\s*\\(\\s*${GO_WINDOW}\\b|${GO_WINDOW}\\s+usage limit reached\\b)`,
  "i",
);

function normalizeWindow(w) {
  return String(w).toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ").trim();
}

function parseBody(body) {
  if (typeof body !== "string" || !body) return null;
  try {
    const v = JSON.parse(body);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/**
 * Does this failed assistant turn's error say "the plan is used up until <a
 * stated time>"? Takes the error as the box sees it (`{name, data:{message,
 * statusCode, responseBody?, responseHeaders?}}`, the V1 shape both the event
 * stream and a session's message rows are normalised to).
 *
 * @param {any} error
 * @returns {{ resetInMs: number, window: string|null } | null}
 */
export function quotaRefusalOf(error) {
  const data = error?.data;
  if (!data || data.statusCode !== 429) return null;
  const body = parseBody(data.responseBody);
  const message = typeof data.message === "string" && data.message
    ? data.message
    : typeof body?.error?.message === "string" ? body.error.message : "";
  const isGo = body?.error?.type === "GoUsageLimitError" || GO_WORDING.test(message);
  if (!isGo) return null;

  const headerSeconds = Number(data.responseHeaders?.["retry-after"]);
  const stated = /\bresets?\s+in\s+([^.]*)/i.exec(message)?.[1];
  const fromText = parseResetDurationMs(stated);
  const resetInMs = Number.isFinite(headerSeconds) && headerSeconds > 0 ? Math.round(headerSeconds * 1000) : fromText;
  if (resetInMs == null || resetInMs <= 0) return null;

  const limitName = body?.metadata?.limitName;
  const wordingMatch = GO_WORDING.exec(message);
  const wording = wordingMatch?.[1] ?? wordingMatch?.[2];
  const window = typeof limitName === "string" && limitName ? normalizeWindow(limitName) : wording ? normalizeWindow(wording) : null;
  return { resetInMs: Math.min(resetInMs, MAX_QUOTA_RESET_MS), window };
}
