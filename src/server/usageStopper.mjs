// usageStopper.mjs — the "was this conversation stopped by a plan-usage limit?"
// classifier + the pure enrolment decision. BET-1047 stage 1, box-side only.
//
// Given a failed turn's provider (a usage-engine adapter id: "claude" | "codex"
// | "kimi"), the error's name and the error's message, this answers whether the
// conversation was stopped by a subscription plan-usage limit, and — when the
// wording names one — which reset window to wait for.
//
// The refusal wordings live in ONE table, as data (STOP_STRINGS, spec §4.2), so
// adding a wording a vendor rewrote is a one-line edit. Matching is
// case-insensitive substring, against both the error name and the error message.
//
// Two signals feed the enrolment path (spec §4); this module owns the FIRST
// (the refusal match) and the pure decision that combines both. The second
// (meter correlation — provider already at its limit) is computed by the usage
// engine and passed in as a boolean.
//
// Pure. No I/O. Tests in src/server/usageStopper.test.mjs.

import { isClaudeCredentialError } from "./claudeAuth.mjs";

/**
 * @typedef {"claude"|"codex"|"kimi"|"opencode-go"} StoppedProvider
 *   The usage-engine adapter id. Only the three subscription providers are in
 *   scope (spec §3); a pay-as-you-go API-key provider never appears here.
 */

/**
 * @typedef {"session"|"weekly"|"monthly"} UsageWindowKind
 *   The reset window the refusal wording named, when it named one.
 */

/**
 * Every positive refusal wording per provider, with the window it implies.
 * The `match` is matched case-insensitively as a substring of the error's
 * name OR message. `window` is the reset window when the wording names one,
 * else null (enrol with no window — the meter correlation still lands it).
 *
 * Source: docs/usage-resume.md §4.2. Keep every wording here; do not scatter
 * refusal strings through call sites.
 *
 * @type {Record<StoppedProvider, { positive: Array<{match:string, window:UsageWindowKind|null}>, negative: string[] }>}
 */
export const STOP_STRINGS = {
  claude: {
    positive: [
      { match: "usage limit reached", window: null },
      { match: "you've hit your session limit", window: "session" },
      { match: "you've hit your weekly limit", window: "weekly" },
      { match: "you've hit your Opus limit", window: "weekly" },
    ],
    // "temporarily limiting requests" / "not your usage limit" are throttles or
    // explicit denials; "usage credits are required" is a credit/overage refusal
    // (spec §4.1) — none is a plan window, none may enrol.
    negative: [
      "temporarily limiting requests",
      "not your usage limit",
      "usage credits are required",
    ],
  },
  // Codex is the ONLY provider with a structural marker: error type
  // `usage_limit_reached` / stream code `insufficient_quota`. The negative list
  // guards the momentary-throttle / overload wordings that share status codes.
  codex: {
    positive: [{ match: "usage_limit_reached", window: null }, { match: "insufficient_quota", window: null }],
    negative: ["rate_limit_exceeded", "server_is_overloaded", "slow_down"],
  },
  kimi: {
    positive: [
      { match: "reached your usage limit for this billing cycle", window: "weekly" },
      { match: "reached your usage limit for this period", window: "session" },
      { match: "reached kimi monthly usage limit", window: "monthly" },
    ],
    // "engine is currently overloaded" / "receiving too many requests" are
    // momentary throttle wordings; "does not have access to" is a tier-
    // entitlement denial, not quota.
    negative: [
      "engine is currently overloaded",
      "receiving too many requests",
      "does not have access to",
    ],
  },
  // OpenCode Go. The 429 cap error is {"error":{"type":"GoUsageLimitError",
  // "message":"Go usage limit exceeded"}, "metadata":{"limitName":"weekly"}}, but
  // reports differ on where `metadata` sits and opencode keeps the body apart from
  // its own message — so `inBody` also matches the response body (and metadata),
  // and `limitNameWindow` names the window from `limitName`. A plain 429 matches
  // nothing here. The negatives are the two refusals that look like a cap but
  // aren't: the free-model limit and a missing Go entitlement.
  "opencode-go": {
    inBody: true,
    limitNameWindow: true,
    positive: [
      { match: "gousagelimiterror", window: null },
      { match: "go usage limit", window: null },
    ],
    negative: ["freeusagelimiterror", "free usage limit", "entitlementerror", "subscription required", "overloaded"],
  },
};

const KNOWN_PROVIDERS = new Set(Object.keys(STOP_STRINGS));

// Structural "definitely NOT a plan-limit stop" error names (spec §4.1's
// "Never enrol" rows that are identifiable by name rather than wording):
// a user abort (incl. the queued-message drain abort) and a context overflow.
// Unlike the positive/negative wording table these are provider-agnostic and
// must suppress BOTH signals — a context overflow or abort that happens to
// occur while a meter reads at 100% must still not land a stopped record.
export const NON_LIMIT_ERROR_NAMES = new Set(["MessageAbortedError", "ContextOverflowError"]);

/**
 * Is a failure structurally excluded from ever being a plan-limit stop (a user
 * abort, or a context overflow)? Provider-agnostic; suppresses both signals.
 * @param {unknown} errorName
 * @returns {boolean}
 */
export function isNonLimitFailure(errorName) {
  return typeof errorName === "string" && NON_LIMIT_ERROR_NAMES.has(errorName);
}

/**
 * Is this provider one the usage-stopped feature covers? Only the three
 * subscription providers (spec §3). Anything else (a pay-as-you-go key, an
 * unlisted provider) is out of scope and never enrols.
 *
 * @param {string|undefined} provider  usage-engine adapter id
 * @returns {boolean}
 */
export function isStoppedProvider(provider) {
  return typeof provider === "string" && KNOWN_PROVIDERS.has(provider);
}

function asString(v) {
  return typeof v === "string" ? v : "";
}

// The raw provider response of a failed turn, as text: the HTTP body opencode
// keeps next to its own message, plus any `metadata` the error carries.
function bodyText(error) {
  const parts = [error?.data?.responseBody, error?.response?.body];
  for (const meta of [error?.data?.metadata, error?.metadata]) {
    if (meta && typeof meta === "object") parts.push(JSON.stringify(meta));
  }
  return parts.filter((p) => typeof p === "string").join("\n");
}

// The reset window a Go `limitName` ("monthly", "weekly", "rolling" / "5-hour" …)
// names, or null when it names none we know.
function windowFromLimitName(text) {
  const m = /limitname"?\s*[:=]\s*"?([a-z0-9_ -]+)/i.exec(text);
  const name = m?.[1]?.toLowerCase() ?? "";
  if (name.includes("month")) return "monthly";
  if (name.includes("week")) return "weekly";
  if (/rolling|hour|\b5h|session/.test(name)) return "session";
  return null;
}

/**
 * Classify a failed turn. Pure.
 *
 * The result distinguishes TWO kinds of "not a match", because they feed the
 * correlation signal differently:
 *   { enrolled:true, window }                 — a refusal wording matched; this is a plan-limit stop.
 *   { enrolled:false, neverEnrol:true }       — an EXPLICIT never-enrol: an auth/credential
 *                                                failure, an abort or context overflow, or an
 *                                                affirmative NOT-quota phrase (throttle/overload/
 *                                                tier/credits). These are load-bearing (spec §4.1):
 *                                                they suppress BOTH signals, so the meter
 *                                                correlation must NOT over-enrol them.
 *   { enrolled:false }                        — nothing matched and nothing opposed: not a limit
 *                                                by wording, but the meter correlation may still
 *                                                enrol (spec §4 signal 2).
 *
 * @param {object} input
 * @param {string|undefined} input.provider       usage-engine adapter id ("claude"|"codex"|"kimi"|"opencode-go")
 * @param {unknown} [input.errorName]             the typed error name (e.g. `usage_limit_reached`, `ApiError`)
 * @param {unknown} [input.errorMessage]          the human/immediate error message (spec §4.2 "body")
 * @param {unknown} [input.error]                 the full error object, when available (used to reuse the
 *                                                existing auth-error predicate for exclusion)
 * @returns {{ enrolled: true, window: UsageWindowKind|null } | { enrolled: false, neverEnrol?: true }}
 */
export function classifyUsageStopped({ provider, errorName, errorMessage, error }) {
  // Unknown provider → out of scope by construction (spec §3).
  if (!isStoppedProvider(provider)) return { enrolled: false, neverEnrol: true };

  const name = asString(errorName).toLowerCase();
  const msg = asString(errorMessage).toLowerCase();

  // A user abort or a context overflow is structurally never a plan-limit stop,
  // by name (spec §4.1) — neverEnrol so the correlation cannot over-enrol it.
  if (isNonLimitFailure(errorName)) return { enrolled: false, neverEnrol: true };

  // Auth/credential failures must NEVER enrol. Reuse the existing auth-error
  // predicate rather than writing a second one (spec §4.1, issue Build §1).
  // It only matches Claude credential errors and returns false harmlessly for
  // everything else. neverEnrol so the correlation cannot over-enrol it.
  if (isClaudeCredentialError(error ?? { name: errorName, data: { message: errorMessage } })) {
    return { enrolled: false, neverEnrol: true };
  }

  const table = STOP_STRINGS[provider];
  const body = table.inBody ? bodyText(error).toLowerCase() : "";
  const hay = name + "\n" + msg + (body ? "\n" + body : "");

  // The negative list is as load-bearing as the positive one — momentary
  // throttles / overload / tier / credit refusals share tokens and status codes
  // with real limits and must never enrol (spec §4.1). A negative ALWAYS wins —
  // including against the meter correlation, which is why it sets neverEnrol.
  for (const neg of table.negative) {
    if (hay.includes(neg)) return { enrolled: false, neverEnrol: true };
  }

  for (const entry of table.positive) {
    if (hay.includes(String(entry.match).toLowerCase())) {
      const window = entry.window ?? (table.limitNameWindow ? windowFromLimitName(body) : null);
      return { enrolled: true, window };
    }
  }

  return { enrolled: false };
}

/**
 * Is a provider's usage already at its limit? Pure — used by the meter-
 * correlation signal (spec §4 signal 2). Accepts an array of normalised
 * UsageWindow (from the usage engine / an adapter fetch).
 *
 * "At its limit" = any window is exhausted: percentage at/over 100, or the
 * absolute used count at/over the limit.
 *
 * @param {Array<{pct?:number, used?:number, limit?:number}>|undefined} windows
 * @returns {boolean}
 */
export function isUsageAtLimit(windows) {
  if (!Array.isArray(windows)) return false;
  // An inactive window (a model-scoped cap on a model not in force) never
  // makes the provider refuse work.
  return windows.some(
    (w) =>
      w?.active !== false &&
      ((typeof w?.pct === "number" && w.pct >= 100) ||
      (typeof w?.used === "number" && typeof w?.limit === "number" && w.limit > 0 && w.used >= w.limit)),
  );
}

/**
 * Is this a model whose failures the provider's plan meter cannot explain? OpenCode Go's free
 * models (ids ending `-free`) keep working when the plan is at its cap, so a failure on one while
 * the meter reads 100% is something else. (A zero-cost marking in the catalogue would also count,
 * but the stream does not carry it.)
 *
 * @param {string|undefined} provider  usage-engine adapter id
 * @param {string|undefined} modelID
 * @returns {boolean}
 */
export function isMeterExemptModel(provider, modelID) {
  return provider === "opencode-go" && typeof modelID === "string" && modelID.endsWith("-free");
}

/**
 * The pure enrolment decision (spec §4): EITHER signal enrols. They fail in
 * opposite directions — the match is precise but only knows seen wordings; the
 * correlation is fuzzy but catches everything.
 *
 * One override: an EXPLICIT never-enrol in the classifier (`match.neverEnrol`
 * — an auth failure, an abort/context overflow, or an affirmative NOT-quota
 * phrase) suppresses enrolment even when the meter reads at its limit. Without
 * this, a throttle or credit refusal that happens to fire while a provider sits
 * at 100% would be mislabelled a plan-limit stop (spec §4.1: "must not enrol").
 *
 * @param {object} input
 * @param {{enrolled:boolean, window:UsageWindowKind|null, neverEnrol?:boolean}} input.match   classifier result
 * @param {boolean} input.atLimit   provider's meter re-checked on the failure
 * @param {boolean} [input.meterApplies]  false when the provider's meter says nothing about the model that
 *        failed (a Go free model: it keeps working at the cap), so the meter alone never enrols it
 * @returns {{ enrol: false } | { enrol: true, window: UsageWindowKind|null }}
 */
export function decideUsageEnrolment({ match, atLimit, meterApplies = true }) {
  if (match?.enrolled) {
    return { enrol: true, window: match.window ?? null };
  }
  // An explicit never-enrol wins against the correlation signal too.
  if (match?.neverEnrol) {
    return { enrol: false };
  }
  if (atLimit && meterApplies) {
    return { enrol: true, window: null };
  }
  return { enrol: false };
}

// ---------------------------------------------------------------------------
// Limit SIGNAL (multi-account): "did this failed turn hit a rate/usage limit?"
// ---------------------------------------------------------------------------
//
// Broader and cheaper than the stop classifier above: it does not decide whether
// to ENROL a conversation, only whether the seat the conversation is on should
// be treated as limited right now (so it is re-placed before its next request).
// A momentary rate limit counts — the 429 is the provider saying "not this
// seat, not now". Overload (529 / "overloaded") is the provider being busy for
// everyone: moving seats cannot help and must never trigger.

const RATE_LIMIT_WORDS = ["rate_limit", "rate limit", "ratelimit", "too many requests", "usage_limit", "usage limit", "insufficient_quota"];
const OVERLOAD_WORDS = ["overloaded", "server_is_overloaded", "slow_down"];

/** Is a failed turn the provider being overloaded (529 / "overloaded")? Never a limit signal. */
export function isOverloadFailure({ errorName, errorMessage, error } = {}) {
  if (error?.httpStatus === 529) return true;
  const hay = (asString(errorName) + "\n" + asString(errorMessage)).toLowerCase();
  return OVERLOAD_WORDS.some((w) => hay.includes(w));
}

/**
 * @param {object} input
 * @param {string|undefined} input.provider  usage-engine adapter id
 * @param {unknown} [input.errorName]
 * @param {unknown} [input.errorMessage]
 * @param {object} [input.error]  the (enriched) error object; its `httpStatus` is honoured
 * @returns {null | { kind: "refusal" | "rate-limit" }}
 */
export function classifyLimitSignal({ provider, errorName, errorMessage, error }) {
  if (!isStoppedProvider(provider)) return null;
  if (isNonLimitFailure(errorName)) return null;
  const status = Number.isFinite(error?.httpStatus) ? error.httpStatus : null;
  if (status === 401 || status === 403 || (status !== null && status >= 500)) return null;
  if (isClaudeCredentialError(error ?? { name: errorName, data: { message: errorMessage } })) return null;
  if (isOverloadFailure({ errorName, errorMessage, error })) return null;
  const hay = (asString(errorName) + "\n" + asString(errorMessage)).toLowerCase();
  if (classifyUsageStopped({ provider, errorName, errorMessage, error }).enrolled) return { kind: "refusal" };
  if (status === 429 || RATE_LIMIT_WORDS.some((w) => hay.includes(w))) return { kind: "rate-limit" };
  return null;
}
