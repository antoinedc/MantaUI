// usage.mjs — subscription plan usage engine (BET-737).
//
// Polls each registered provider adapter (src/server/usageAdapters/) for its
// current rolling-5h + weekly plan usage and publishes a normalized
// UsageSnapshot[] on the bus, so the renderer (BET-USAGE-B: dial + popover)
// can show it without ever polling a provider itself. Mirrors
// src/server/delegate.mjs / src/server/capabilities.mjs: pure decision logic
// + injected I/O, no top-level side effects, an in-flight-guarded poller with
// timer.unref() so it never holds the process open.
//
// THIS IS NOT THE CONTEXT-WINDOW INDICATOR. Context % is per-conversation
// (SessionHeader.tsx ContextPill) and already exists; this engine is
// per-SUBSCRIPTION plan usage. Never share code, colour scale, or placement
// with the context pill — that's a hard boundary from the design spec.
//
// One code path: this file never branches on a provider name. Each adapter
// (claude.mjs / codex.mjs / kimi.mjs) is ~80 lines implementing the same
// `{id, providerIDs, detect(), fetch()}` shape; the only thing they share is
// normalizeWindow (usageAdapters/normalizeWindow.mjs), the one place a raw
// provider window becomes a UsageWindow. Adding a fourth provider is one new
// adapter file — zero changes here.
//
// Frozen types (JSDoc typedefs — this repo's server modules are `.mjs`, no
// `.d.ts`). BET-USAGE-B/C import `UsageSnapshot`/`UsageWindow` from
// src/shared/types.ts (the TS mirror of this shape), not from here.
//
/**
 * @typedef {Object} UsageWindow
 * @property {"session"|"weekly"|string} kind  Open set — a provider with a
 *   daily window works with no engine change.
 * @property {string} label      Human label, e.g. "5h".
 * @property {number} pct        0-100, ALWAYS present. Derived when the
 *                               provider reports only absolutes.
 * @property {number} [used]     Absolute count when the provider exposes one.
 * @property {number} [limit]    Absolute cap when the provider exposes one.
 * @property {number} [resetsAt] Epoch MILLISECONDS.
 * @property {number} [startedAt] Epoch ms when this window opened. Absent when
 *   the provider does not report a window start — consumers must NOT guess a
 *   start from `resetsAt` minus an assumed window length.
 * @property {number} [spanMs] The window's length in ms, when the provider reports it.
 * @property {boolean} [binding] The provider says this window bites first.
 * @property {string} [scope]   Model display name a model-scoped window applies
 *   to ("Fable"); absent for account-wide windows.
 * @property {string[]} [models] Model-name tokens (lowercase, alphanumeric) this
 *   window applies to; absent means all models. Derived from `scope` when the
 *   adapter reports only that (normalizeWindow); read by `windowAppliesToModel`.
 * @property {boolean} [active]  `false` when the provider says this window is
 *   not in force (shown greyed; never drives exhaustion, load or the dial).
 *   Absent means active.
 * @property {boolean} [stale] True when this reading describes a window whose
 *   reset instant has already passed: the provider has not published the new
 *   window's numbers yet, so `pct` still belongs to the window that just
 *   ended. Set by the poller (this module), never by an adapter. Consumers
 *   must not raise an alert from a stale window; the dial carries the last
 *   reading forward and labels it "resetting…" rather than blanking.
 */
/**
 * @typedef {Object} UsageSnapshot
 * @property {string} provider      Adapter id: "claude" | "codex" | "kimi" | "opencode-go".
 * @property {string[]} providerIDs opencode providerIDs this snapshot covers
 *                                  (copied verbatim from the adapter's own
 *                                  `providerIDs` — see UsageAdapter below).
 *                                  BET-USAGE-B matches the renderer's active
 *                                  model to a snapshot through THIS field, not
 *                                  `provider` — the adapter id ("claude") and
 *                                  opencode's providerID ("anthropic") are
 *                                  different namespaces on purpose (adapter id
 *                                  is this engine's registry key; providerID is
 *                                  opencode's), so a name-equality match would
 *                                  silently fail for every adapter.
 * @property {string} [planLabel]   "Max 20x", "Pro", "Allegretto".
 * @property {string} [kind]        "subscription" | "credit" — DECLARED by the
 *                                  adapter/descriptor, never inferred. A
 *                                  subscription that also reports a credit
 *                                  balance (codex) must not be priced as credit.
 * @property {UsageWindow[]} windows
 * @property {{label:string,value:string}[]} [extras]  Credits balance, model pools.
 * @property {number} [balance]    Account credit in dollars. May be NEGATIVE
 *                                 (overdrawn). Absent means *unknown*, never 0.
 * @property {number} [overagePrice] $ per unit beyond the included allowance,
 *                                 when the plan publishes one.
 * @property {boolean} [exhausted] The provider will refuse work now.
 * @property {number} fetchedAt     Epoch ms of the successful fetch.
 * @property {string} [accountId]    Multi-account: set on PER-SEAT snapshots only
 * @property {string} [accountLabel] (`seatSnapshots`); the provider aggregate in
 * @property {string} [seatId]       `snapshots` never carries them.
 * @property {string} [seatLabel]
 */
/**
 * @typedef {Object} UsageAdapter
 * @property {string} id
 * @property {string[]} providerIDs  opencode providerIDs this adapter covers,
 *                                   used by the renderer to match the active
 *                                   model to a snapshot.
 * @property {(deps?: object) => Promise<boolean>} detect  Is the credential present?
 * @property {(deps?: object) => Promise<Omit<UsageSnapshot,"fetchedAt">>} fetch
 */

import { normalizeWindow } from "./usageAdapters/normalizeWindow.mjs";
import { startPoller } from "./startPoller.mjs";
import { claudeAdapter } from "./usageAdapters/claude.mjs";
import { codexAdapter } from "./usageAdapters/codex.mjs";
import { kimiAdapter } from "./usageAdapters/kimi.mjs";
import { opencodeGoAdapter } from "./usageAdapters/opencodeGo.mjs";
import { isUsageAtLimit } from "./usageStopper.mjs";
import { loadAccountReaders } from "./accountReaders.mjs";
import { loadAuthFile, DEFAULT_AUTH_PATH } from "./gatewayRegister.mjs";
import { statePath } from "../shared/paths.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { appendObservation } from "./optimizer/forecast.mjs";
import { aggregateSnapshot } from "../shared/seatChoice.mjs";
import { aggregationPolicy, perConversationRoutingActive } from "./accounts.mjs";
import { decorateSnapshot } from "./usageWindowView.mjs";
import { createUsageAlerts } from "./usageAlerts.mjs";

export { normalizeWindow };

// The registry of built-in readers. Registry only — the engine below never
// branches on a provider name. Holds the code adapters AND the descriptor-
// backed readers (BET-1239): each descriptor in ./accountDescriptors/ becomes
// an ordinary reader with the SAME `{id, providerIDs, detect, fetch}` shape as
// the code adapters, so the engine cannot tell them apart. Growing the
// supported list is authoring one JSON file — no change here, no branch.
export const ADAPTERS = [
  claudeAdapter,
  codexAdapter,
  kimiAdapter,
  opencodeGoAdapter,
  ...loadAccountReaders(),
];

// Map an opencode providerID ("anthropic" | "openai" | "kimi-code-plan-cn" | "kimi-code-plan-global" | "opencode-go") to
// its usage adapter id ("claude" | "codex" | "kimi" | "opencode-go"). The two namespaces differ
// on purpose (see the UsageSnapshot.providerIDs note); the usage-stopped
// classifier keys on the ADAPTER id, so a session's providerID must be mapped
// before it reaches the classifier / the at-limit re-check. Returns null for an
// unlisted provider (out of scope — a pay-as-you-go key).
export function adapterForProviderID(providerID) {
  if (typeof providerID !== "string") return null;
  return ADAPTERS.find((a) => Array.isArray(a.providerIDs) && a.providerIDs.includes(providerID))?.id ?? null;
}

// The reverse mapping: usage adapter id ("claude" | "codex" | "kimi" | "opencode-go") -> the
// opencode providerID it covers. The resume engine needs this to send a "Keep
// going" continuation on the pinned model: the stopped record stores the model
// by its usage ADAPTER id, but opencode's prompt injector keys the model
// override by opencode providerID + modelID, and the two namespaces differ on
// purpose (see adapterForProviderID). An adapter covering one providerID answers
// it; one covering SEVERAL (Kimi: one per region) answers the providerID that
// holds the user's key, read from the credential store — so it is ASYNC.
// Returns null for an unlisted adapter (out of scope), or for a region-split
// adapter whose provider is not connected.
export async function providerIDForAdapter(adapterId, deps = {}) {
  if (typeof adapterId !== "string") return null;
  const adapter = ADAPTERS.find((a) => a.id === adapterId && Array.isArray(a.providerIDs) && a.providerIDs.length > 0);
  if (!adapter) return null;
  if (typeof adapter.connectedProviderID === "function") return adapter.connectedProviderID(deps);
  return adapter.providerIDs[0];
}

// Where `recheckAdapterAtLimit` finds a provider's seats: set by
// `startUsagePoller`, null otherwise (tests, the harness → single credential).
let activeSeatsFor = null;

// Re-check ONE adapter's usage immediately (spec §4, signal 2), reusing the
// existing adapter fetch rather than writing a second fetch. Returns true when
// that provider is currently at its limit. Best-effort: a missing credential,
// a failed fetch or an unlisted id all resolve to false (they must never
// over-enrol from a stale/absent reading). With several seats the answer
// follows the provider aggregate (multi-account §5.4): auto → at its limit only
// when EVERY seat is; manual → the active seat.
export async function recheckAdapterAtLimit(
  adapterId,
  { fetchImpl = fetch, now = () => Date.now(), seatsFor = activeSeatsFor, perConversationRouting = perConversationRoutingActive } = {},
) {
  const adapter = ADAPTERS.find((a) => a.id === adapterId);
  if (!adapter) return false;
  const atLimit = async (deps) => {
    try {
      if (!(await adapter.detect({ fetchImpl, now, ...deps }))) return null;
      const raw = await adapter.fetch({ fetchImpl, now, ...deps });
      return isUsageAtLimit(Array.isArray(raw?.windows) ? raw.windows.filter(Boolean) : []);
    } catch {
      return null;
    }
  };
  try {
    let plan = null;
    try {
      plan = (await seatsFor?.(adapterId)) ?? null;
    } catch {
      plan = null;
    }
    if (!plan) return (await atLimit({})) === true;
    const seats = [];
    for (const seat of plan.seats) {
      const limited = await atLimit(seat.deps);
      if (limited !== null) seats.push({ seatId: seat.seatId, limited });
    }
    if (seats.length === 0) return false;
    // The same decision the poller makes for the aggregate (aggregationPolicy).
    const { mode, activeSeatId } = aggregationPolicy({ plan, perConversationRouting: routingFlag(perConversationRouting, now()) });
    if (mode === "manual") return seats.find((s) => s.seatId === activeSeatId)?.limited ?? seats.every((s) => s.limited);
    return seats.every((s) => s.limited);
  } catch {
    return false;
  }
}

// The routing flag is either a plain boolean (tests pin both modes) or a clock
// function (production: "has the manta-accounts plugin called resolve lately").
// The pure aggregationPolicy only ever sees the resulting boolean.
function routingFlag(flag, nowMs) {
  return typeof flag === "function" ? Boolean(flag(nowMs)) : Boolean(flag);
}

// Cache TTL is the poll interval; there is no separate cache layer (per spec).
const POLL_MS = 600_000; // 10 minutes
// How long after a tick that first saw an expired window we re-poll, so the
// carried-forward reading is replaced in seconds rather than up to POLL_MS.
const STALE_RETRY_MS = 20_000;
// How many CONSECUTIVE fast re-polls a waiting window may trigger. Bounded on
// purpose: a provider only publishes the replacement numbers once there is
// activity, so an idle user's window can sit past its reset instant
// indefinitely and an unbounded retry-while-stale loop would hammer a
// rate-limited endpoint forever. Three attempts covers the ordinary case in
// about a minute, then we fall back to the normal poll.
const MAX_STALE_RETRIES = 3;
// A 429 backoff is always clamped into this band. The floor exists because
// Anthropic's usage endpoint answers with `retry-after: 0` — honouring that
// literally would hot-loop the endpoint — and the ceiling exists because a
// provider asking for an hour still must not blank the dial for an hour.
// Both ends collapse the old "header present / header absent" branch into one
// expression.
export const MIN_RATE_LIMIT_BACKOFF_MS = 2 * 60_000;  // 2 minutes
export const MAX_RATE_LIMIT_BACKOFF_MS = 15 * 60_000; // 15 minutes
// How long a snapshot may be carried forward across failed/backed-off ticks
// before it is dropped. Sits above the stale-warning threshold the popover
// uses, so a carried reading visibly ages into a warning before it disappears.
const MAX_CARRY_FORWARD_MS = 30 * 60_000; // 30 minutes

/**
 * Strip `fetchedAt` for the "did anything actually change" comparison — a
 * fresh fetch always has a new timestamp, so comparing the full object would
 * publish on every tick regardless of content, defeating the whole point of
 * the dedupe (BET-737 spec: "only when the serialized snapshot set actually
 * changed... a poller that republishes an identical payload every 10 minutes
 * wakes every connected client for nothing").
 */
function contentKey(results) {
  return JSON.stringify(results.map(({ fetchedAt, ...rest }) => rest));
}

/**
 * Clamp a provider's requested retry delay into the supported band. A missing
 * or non-finite value is treated as 0 and therefore lands on the floor — the
 * "no header" and "retry-after: 0" cases are deliberately the SAME case, which
 * is what lets the caller drop its ternary.
 * @param {number|undefined} retryAfterMs
 * @returns {number}
 */
export function rateLimitBackoffMs(retryAfterMs) {
  const ms = Number.isFinite(retryAfterMs) ? retryAfterMs : 0;
  return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(MIN_RATE_LIMIT_BACKOFF_MS, ms));
}

/**
 * The previous tick's snapshot for `adapterId`, if it is young enough to keep
 * showing. Returns the SAME object reference on purpose: an unchanged
 * contentKey is what keeps a failed tick off the bus entirely.
 * @param {UsageSnapshot[]} prevSnapshots
 * @param {string} adapterId
 * @param {number} nowMs
 * @param {number} [maxAgeMs]
 * @returns {UsageSnapshot | null}
 */
export function carryForward(prevSnapshots, adapterId, nowMs, maxAgeMs = MAX_CARRY_FORWARD_MS, seatId = null) {
  const prev = (prevSnapshots ?? []).find((s) => s.provider === adapterId && (seatId === null || s.seatId === seatId));
  return prev && isCarryable(prev, nowMs, maxAgeMs) ? prev : null;
}

/**
 * Is this reading still worth showing after `nowMs`? Young enough, OR it holds a
 * used-up window whose reset is still ahead: that window stays used up until
 * its reset whatever happens to the polls (#96 — a lost reading reads as "no
 * limit", and Auto then picks the very provider that refuses work).
 */
function isCarryable(snap, nowMs, maxAgeMs = MAX_CARRY_FORWARD_MS) {
  if (nowMs - snap.fetchedAt <= maxAgeMs) return true;
  return snap.windows.some((w) => isUsageAtLimit([w]) && typeof w.resetsAt === "number" && w.resetsAt > nowMs);
}

/**
 * The readings saved by an earlier run, reduced to what is still worth serving
 * at `nowMs`. The file is the box's own, but a damaged one must never throw at
 * boot: anything that is not a well-formed snapshot is skipped.
 * @param {unknown} list
 * @param {number} nowMs
 * @returns {UsageSnapshot[]}
 */
function seedReadings(list, nowMs) {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (s) =>
      s && typeof s.provider === "string" && Array.isArray(s.windows) && s.windows.every((w) => w && typeof w === "object") &&
      Number.isFinite(s.fetchedAt) && isCarryable(s, nowMs),
  );
}

/**
 * Build the published UsageSnapshot out of an adapter's raw fetch result. ONE
 * constructor for both the single-credential path and the per-seat path, so a
 * seat's snapshot has exactly the shape the provider's snapshot always had.
 */
function buildSnapshot(adapter, raw, nowMs) {
  const windows = Array.isArray(raw?.windows) ? raw.windows.filter(Boolean) : [];
  const hasBalance = typeof raw?.balance === "number";
  // A snapshot carrying a balance and no windows is VALID — an unfunded
  // credit account (e.g. OpenRouter with total_credits: 0) must be
  // distinguishable from "not connected", and a balance-only snapshot is
  // exactly the shape `accountDescriptor` was written to support
  // (BET-1269 5g). The throw applies only to a snapshot with neither.
  if (windows.length === 0 && !hasBalance) {
    throw new Error("adapter returned zero usable windows");
  }
  return {
    provider: adapter.id,
    providerIDs: adapter.providerIDs,
    ...(typeof raw.kind === "string" ? { kind: raw.kind } : {}),
    ...(raw.planLabel ? { planLabel: raw.planLabel } : {}),
    windows,
    ...(Array.isArray(raw.extras) && raw.extras.length > 0 ? { extras: raw.extras } : {}),
    // Carry the account-level fields through so a changed balance /
    // overage / exhausted flag lands in contentKey and actually
    // surfaces a usage.updated. (BET-1238: dropping these here would
    // make the balance read as frozen — the dial never learns it
    // moved because results is rebuilt each tick, not passed through.)
    ...(raw.balance !== undefined ? { balance: raw.balance } : {}),
    ...(raw.overagePrice !== undefined ? { overagePrice: raw.overagePrice } : {}),
    ...(raw.exhausted === true ? { exhausted: true } : {}),
    fetchedAt: nowMs,
  };
}

/**
 * @param {object} [opts]
 * @param {UsageAdapter[]} [opts.adapters]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => number} [opts.now]
 * @param {(evt: {kind:string, payload:object}) => void} [opts.publish]
 * @param {number} [opts.staleRetryMs]
 * @param {{ seatsFor: (adapterId: string) => Promise<null | {
 *   mode: "auto"|"manual", activeSeatId: string|null, servingSeatId?: string|null,
 *   seats: Array<{accountId:string, accountLabel:string, seatId:string, seatLabel:string, deps:object}>
 * }> }|null} [opts.seats]
 *   Multi-account (spec §6). For a provider with seats the poller makes ONE
 *   usage call per seat (the seat's `deps` are spread into the adapter's
 *   detect/fetch, so the adapter itself stays seat-unaware), publishes the
 *   per-seat snapshots as `seatSnapshots`, and reduces them to the provider
 *   AGGREGATE that `snapshots` has always carried. A provider with no seats
 *   (or no `seats` option) is polled exactly as before.
 * @returns {{ tick: () => Promise<void>, stop: () => void, snapshots: UsageSnapshot[], seatSnapshots: UsageSnapshot[] }}
 */
export function createUsagePoller({
  adapters = ADAPTERS,
  fetchImpl = fetch,
  now = () => Date.now(),
  publish,
  // BET-1336: observation tap at the publish point — called with the published
  // UsageSnapshot[] (and the per-seat snapshots) whenever the content actually
  // changes. Null in tests / direct users → no history recording.
  observe = null,
  // K calibration (spec 2026-11-03 §6): unlike `observe` (which only fires when
  // the published content changes) this fires after EVERY successful tick with
  // the per-seat snapshots that were actually fetched this tick — a reading
  // carried forward from an earlier tick (failed fetch, backoff) is left out, so
  // each snapshot's `fetchedAt` is the real time of its reading. Not called when
  // a tick fetched nothing. A throw never fails a poll.
  onPolled = null,
  seats = null,
  // Until requests are routed per conversation (the manta-accounts plugin has
  // not been seen) the aggregate follows the SERVING (live) seat. A boolean or
  // `(nowMs) => boolean`, evaluated once per tick; injectable so tests can pin
  // both modes.
  perConversationRouting = perConversationRoutingActive,
  // A usage fetch that answers 401 asks this to refresh the login and, when it
  // says `{ok:true}`, the fetch is retried ONCE in the same tick. Receives
  // `{adapterId, seatId, rejectedToken}`; null (tests, harness) = no recovery.
  onUnauthorized = null,
  // A SEAT whose usage call answered 401 and stayed unrecovered (recovery said
  // no — other than "debounced" — or the retry answered 401 again) is reported
  // here as `{adapterId, seatId}`; the owner decides what that means (Claude: the
  // seat is signed out). `onSeatOk` is the other direction: a seat just produced
  // a good reading. Both are best-effort — a throw never fails a poll. Null =
  // no bookkeeping (tests, harness).
  onSeatSignedOut = null,
  onSeatOk = null,
  // Account health from the usage read of an adapter that opts in (`reportsHealth`):
  // `{adapterId, ok:true}` after a good reading, `{adapterId, ok:false, status, message}`
  // after a failed one (`message`: the provider's own sentence, when it sent one).
  // Best-effort — a throw never fails a poll. Null = no bookkeeping (tests, harness).
  onReading = null,
  // The readings an earlier run saved, `{snapshots, seatSnapshots}`: served from
  // the start (those still worth serving, see `seedReadings`) so the minutes
  // before the first poll completes are not "no reading", which routing reads
  // as "no limit". Null = start empty (tests, harness).
  seed = null,
  // Called after every tick with `{snapshots, seatSnapshots}` to save them for
  // the next run's `seed`. A throw never fails a poll. Null = no saving.
  persist = null,
  staleRetryMs = STALE_RETRY_MS,
  // Retry scheduling is injectable (BET-1485): tests queue armed retries and
  // fire them manually, so the re-poll count doesn't depend on 5ms real
  // timers surviving parallel test load.
  timers = { setTimeout, clearTimeout },
} = {}) {
  let snapshots = seedReadings(seed?.snapshots, now());
  let seatSnapshots = seedReadings(seed?.seatSnapshots, now());
  let lastContentKey = null;
  let inFlight = false;
  let stopped = false;
  // Per-adapter 429 backoff state — NOT global. adapterId -> epoch ms until
  // which this adapter's fetch is skipped entirely. Per-SEAT polls key it
  // `<adapterId>:<seatId>` so one seat's 429 never silences its sibling.
  const backoffUntil = new Map();
  // Which adapters are CURRENTLY in a failing streak, so we warn once per
  // failure TRANSITION rather than once per tick while a provider stays
  // broken.
  const failing = new Set();
  // How many consecutive fast re-polls the current waiting streak has already
  // used. Reset to 0 the moment no window is waiting, so each reset boundary
  // gets its own budget.
  let staleRetries = 0;
  let staleRetry = null;
  // Seat snapshots `pollSeat` returned from an earlier tick instead of a fresh
  // fetch (a WeakSet, so nothing outlives the tick that used it).
  const carriedSeatSnaps = new WeakSet();

  function warnOnce(adapterId, e) {
    if (failing.has(adapterId)) return;
    failing.add(adapterId);
    console.warn(`[usage] adapter "${adapterId}" failed:`, e?.message ?? e);
  }

  // One adapter fetch with a single refresh-and-retry on 401. The token the
  // provider refused is read off the request's Authorization header (the adapter
  // owns the credential), so a recovery can tell "my token was rejected" from
  // "somebody already refreshed it".
  async function reportSignedOut(adapter, seatId) {
    if (!seatId || typeof onSeatSignedOut !== "function") return;
    try {
      await onSeatSignedOut({ adapterId: adapter.id, seatId });
    } catch (e) {
      console.warn("[usage] recording a signed-out seat failed:", e?.message ?? e);
    }
  }

  function reportReading(adapter, reading) {
    if (adapter.reportsHealth !== true || typeof onReading !== "function") return;
    Promise.resolve()
      .then(() => onReading({ adapterId: adapter.id, ...reading }))
      .catch((e) => console.warn("[usage] recording a reading's health failed:", e?.message ?? e));
  }

  async function fetchWithRefresh(adapter, deps, seatId) {
    let sent = "";
    const real = deps.fetchImpl;
    const tracked = {
      ...deps,
      fetchImpl: (url, init) => {
        const h = init?.headers;
        const auth = h?.Authorization ?? h?.authorization;
        if (typeof auth === "string") sent = auth.replace(/^Bearer\s+/i, "");
        return real(url, init);
      },
    };
    try {
      return await adapter.fetch(tracked);
    } catch (e) {
      if (e?.status !== 401 || typeof onUnauthorized !== "function") throw e;
      let r = null;
      let handlerThrew = false;
      try {
        r = await onUnauthorized({ adapterId: adapter.id, seatId, rejectedToken: sent });
      } catch {
        handlerThrew = true;
      }
      if (!r?.ok) {
        // "debounced" = recovery was not even attempted this time, and a handler
        // that threw told us nothing: neither says anything about the login.
        if (!handlerThrew && r?.reason !== "debounced") await reportSignedOut(adapter, seatId);
        throw e;
      }
      try {
        return await adapter.fetch(tracked);
      } catch (e2) {
        // Refreshed and still refused: the login is dead.
        if (e2?.status === 401) await reportSignedOut(adapter, seatId);
        throw e2;
      }
    }
  }

  // One seat's usage call, with the same detect / backoff / carry-forward
  // discipline as a whole adapter. Returns the seat's snapshot or null.
  async function pollSeat(adapter, seat, nowMs) {
    const key = `${adapter.id}:${seat.seatId}`;
    const identity = {
      accountId: seat.accountId,
      accountLabel: seat.accountLabel,
      seatId: seat.seatId,
      seatLabel: seat.seatLabel,
    };
    const carried = () => {
      const prev = carryForward(seatSnapshots, adapter.id, nowMs, undefined, seat.seatId);
      // Re-label: the user may have renamed the seat since the carried reading.
      if (!prev) return null;
      const relabelled = { ...prev, ...identity, windows: prev.windows };
      carriedSeatSnaps.add(relabelled);
      return relabelled;
    };
    const until = backoffUntil.get(key);
    if (until != null && nowMs < until) return carried();

    const deps = { fetchImpl, now, ...seat.deps };
    let detected = false;
    try {
      detected = await adapter.detect(deps);
    } catch (e) {
      // The credential could not be READ: a failed poll, not "not connected".
      warnOnce(key, e);
      return carried();
    }
    if (!detected) {
      failing.delete(key);
      backoffUntil.delete(key);
      return null;
    }
    try {
      const snap = { ...buildSnapshot(adapter, await fetchWithRefresh(adapter, deps, seat.seatId), nowMs), ...identity };
      backoffUntil.delete(key);
      failing.delete(key);
      if (typeof onSeatOk === "function") {
        try {
          await onSeatOk({ adapterId: adapter.id, seatId: seat.seatId });
        } catch (e) {
          console.warn("[usage] recording a good seat reading failed:", e?.message ?? e);
        }
      }
      return snap;
    } catch (e) {
      if (e?.status === 429) backoffUntil.set(key, nowMs + rateLimitBackoffMs(e.retryAfterMs));
      warnOnce(key, e);
      return carried();
    }
  }

  // A tick asked for while one is running (e.g. "a seat just signed back in")
  // must not be dropped: the running poll may have read that seat before the new
  // login landed. It runs ONCE more right after the current one (several requests
  // coalesce), and the caller's promise settles when that re-run has.
  let current = null;
  let rerun = null;
  function tick() {
    if (stopped) return Promise.resolve();
    if (current) {
      rerun ??= current.then(() => {
        rerun = null;
        return tick();
      });
      return rerun;
    }
    current = pollOnce().finally(() => {
      current = null;
    });
    return current;
  }

  async function pollOnce() {
    if (inFlight || stopped) return;
    inFlight = true;
    try {
      const nowMs = now();
      // One entry per adapter, in adapter order. Either a single-credential
      // snapshot (`snap`) or, for a provider with seats, its per-seat snapshots.
      const entries = [];

      for (const adapter of adapters) {
        let plan = null;
        if (seats) {
          try {
            plan = await seats.seatsFor(adapter.id);
          } catch (e) {
            // Seat lookup must never take the provider down: fall back to the
            // single-credential path below.
            warnOnce(`${adapter.id}:seats`, e);
          }
        }
        if (plan && Array.isArray(plan.seats) && plan.seats.length > 0) {
          const perSeat = [];
          for (const seat of plan.seats) {
            const snap = await pollSeat(adapter, seat, nowMs);
            if (snap) perSeat.push(snap);
          }
          if (perSeat.length > 0) entries.push({ plan, perSeat });
          continue;
        }

        const until = backoffUntil.get(adapter.id);
        if (until != null && nowMs < until) {
          const carried = carryForward(snapshots, adapter.id, nowMs);
          if (carried) entries.push({ snap: carried });
          continue; // still backed off
        }

        let detected = false;
        try {
          detected = await adapter.detect({ fetchImpl, now });
        } catch (e) {
          // detect() must never throw out of the tick either. A throw means the
          // credential could not be READ: a failed poll, so the last reading is
          // carried (only `detect() === false`, no credential, drops it).
          warnOnce(adapter.id, e);
          const carried = carryForward(snapshots, adapter.id, nowMs);
          if (carried) entries.push({ snap: carried });
          continue;
        }
        if (!detected) {
          // No credential — not a failure. Skip, ensure no snapshot for it.
          failing.delete(adapter.id);
          backoffUntil.delete(adapter.id);
          continue;
        }

        try {
          entries.push({ snap: buildSnapshot(adapter, await fetchWithRefresh(adapter, { fetchImpl, now }, null), nowMs) });
          backoffUntil.delete(adapter.id);
          failing.delete(adapter.id);
          reportReading(adapter, { ok: true });
        } catch (e) {
          reportReading(adapter, { ok: false, status: e?.status ?? null, message: e?.providerMessage ?? null });
          // A throw, a non-2xx, or zero usable windows: carry the previous
          // reading forward so a transient failure doesn't blank the dial
          // (visually indistinguishable from "this plan has no limits"). The
          // SAME object reference keeps contentKey unchanged, so a failed
          // tick publishes nothing.
          if (e?.status === 429) {
            backoffUntil.set(adapter.id, nowMs + rateLimitBackoffMs(e.retryAfterMs));
          }
          warnOnce(adapter.id, e);
          const carried = carryForward(snapshots, adapter.id, nowMs);
          if (carried) entries.push({ snap: carried });
        }
      }

      if (stopped) return;

      // `fetchedAt` means "epoch ms of the successful fetch" (the frozen
      // typedef, mirrored verbatim into shared/types.ts) — so `snapshots`
      // is replaced on EVERY tick, unconditionally, even when the content is
      // identical to last time. Reviewer Block (cycle 1): freezing snapshots
      // on a content-identical tick silently repurposed fetchedAt into
      // "when the numbers last changed", which left `usage:list` reporting
      // an arbitrarily stale timestamp for a perfectly healthy poller — the
      // one thing a usage dial needs to tell "fresh, unchanged" apart from
      // "poller is dead". The dedupe rule from the issue only governs the
      // BUS PUBLISH ("publish … only when the serialized snapshot set
      // actually changed") — it says nothing about the cache, so gating only
      // the publish call below satisfies both with no trade-off.
      // A window whose reset instant has passed is reporting the OLD window's
      // numbers. Flag it rather than dropping it — the dial carries the last
      // reading forward — and never let it drive an alert downstream. This
      // runs BEFORE the seat aggregate is chosen, so a stale reading never
      // counts toward a seat's load.
      let anyStale = false;
      for (const e of entries) {
        for (const snap of e.perSeat ?? [e.snap]) {
          for (const w of snap.windows) {
            if (w.resetsAt != null && w.resetsAt <= nowMs) {
              w.stale = true;
              anyStale = true;
            }
          }
        }
      }
      if (!anyStale) {
        staleRetries = 0;
        timers.clearTimeout(staleRetry);
      } else if (staleRetries < MAX_STALE_RETRIES) {
        staleRetries += 1;
        console.log(
          `[usage] window past its reset instant — re-polling in ${staleRetryMs}ms ` +
            `(${staleRetries}/${MAX_STALE_RETRIES})`,
        );
        timers.clearTimeout(staleRetry);
        staleRetry = timers.setTimeout(() => void tick(), staleRetryMs);
        staleRetry?.unref?.();
      }

      // The provider-level snapshot downstream consumers read: a plain snapshot
      // as before, or — with seats — the aggregate of its seats (§5.4).
      const results = [];
      const seatResults = [];
      const routing = routingFlag(perConversationRouting, nowMs);
      for (const e of entries) {
        if (e.perSeat) {
          seatResults.push(...e.perSeat);
          const policy = aggregationPolicy({ plan: e.plan, perConversationRouting: routing });
          // Until requests are routed per conversation, the provider IS the
          // serving seat: with no reading for it, publish nothing for the
          // provider rather than another seat's headroom it cannot use.
          const pinned = !routing && e.plan?.servingSeatId;
          if (pinned && !e.perSeat.some((s) => s.seatId === e.plan.servingSeatId)) continue;
          const agg = aggregateSnapshot(e.perSeat, policy);
          if (agg) results.push(agg);
        } else {
          results.push(e.snap);
        }
      }

      // WS09 SF-M18: decorate the SOURCE arrays once with the box-computed
      // window `tone`, before anything reads them — the caches behind
      // `usage:list` / `usage:list-seats`, the content key, `observe` and the
      // `usage.updated` frame all carry the same tones.
      const decorated = results.map(decorateSnapshot);
      const decoratedSeats = seatResults.map(decorateSnapshot);
      snapshots = decorated;
      seatSnapshots = decoratedSeats;
      // The per-seat set only widens the key when there are seats, so a box
      // without seats dedupes exactly as it always did.
      const key =
        decoratedSeats.length > 0
          ? `${contentKey(decorated)}|${contentKey(decoratedSeats)}`
          : contentKey(decorated);
      if (key !== lastContentKey) {
        lastContentKey = key;
        observe?.(decorated, decoratedSeats);
        publish?.({ kind: "usage.updated", payload: { snapshots: decorated, seatSnapshots: decoratedSeats } });
      }
      if (typeof onPolled === "function") {
        const fresh = decoratedSeats.filter((_, i) => !carriedSeatSnaps.has(seatResults[i]));
        if (fresh.length > 0) {
          try {
            onPolled(fresh);
          } catch (e) {
            console.warn("[usage] onPolled failed:", e?.message ?? e);
          }
        }
      }
      if (typeof persist === "function") {
        try {
          persist({ snapshots: decorated, seatSnapshots: decoratedSeats });
        } catch (e) {
          console.warn("[usage] saving the readings failed:", e?.message ?? e);
        }
      }
    } finally {
      inFlight = false;
    }
  }

  return {
    tick,
    stop() {
      timers.clearTimeout(staleRetry);
      stopped = true;
    },
    get snapshots() {
      return snapshots;
    },
    get seatSnapshots() {
      return seatSnapshots;
    },
  };
}

// ---------------------------------------------------------------------------
// Wired entry point (src/server/index.mjs) + the read side of the RPC channel
// ---------------------------------------------------------------------------
//
// The poller's state is an in-memory cache (the cache TTL IS the poll
// interval — no separate cache layer; the last readings are saved only to seed
// the next boot, see READINGS_PATH), so unlike
// schedule.mjs/capabilities.mjs there is no `load()` for the RPC handler to
// call. `listSnapshots()` reads the ONE poller instance `startUsagePoller`
// creates in production; `usage.test.mjs` never touches it — it exercises
// `createUsagePoller` directly with injected deps.

let activePoller = null;
let activeAlerts = null;

// The poller's last readings, saved after every tick and read back at boot as
// its `seed` (#96): after a restart the router would otherwise see no reading
// for any provider until the first poll finishes, and "no reading" means "no
// limit". One small file, overwritten each tick — nothing accumulates.
const READINGS_PATH = statePath("usage-readings.json");

/**
 * @param {{ publish: (evt: object) => void }} bus
 * @param {{ intervalMs?: number, pacing?: object, calibration?: { onPolled: (seatSnapshots: UsageSnapshot[]) => void } }} [opts]
 *   `pacing` is the optimizer pacing state (src/server/optimizer/pacing.mjs),
 *   observed from the SAME tap as recordWindowObservations — no second poller,
 *   no adapter change.
 * @returns {{ stop: () => void }}
 */
export function startUsagePoller(
  bus,
  { intervalMs = POLL_MS, pacing = null, seats = null, onUnauthorized = null, onSeatSignedOut = null, onSeatOk = null, onReading = null, calibration = null } = {},
) {
  // WS09 SF-M16: the 90% / limit alerts live on the box. They are fed from the
  // SAME observe tap (no second poller) and published as raw `usage.alert`
  // frames; in-app only, no push.
  const alerts = createUsageAlerts({ now: Date.now, publish: (evt) => bus.publish(evt) });
  const poller = createUsagePoller({
    publish: (evt) => bus.publish(evt),
    seats,
    onUnauthorized,
    onSeatSignedOut,
    onSeatOk,
    onReading,
    seed: readJsonSync(READINGS_PATH, null),
    persist: (state) =>
      writeJsonAtomic(READINGS_PATH, JSON.stringify(state)).catch((e) =>
        console.warn("[usage] saving the readings failed:", e?.message ?? e),
      ),
    // K calibration: one paired observation per fresh seat reading, every tick.
    onPolled: calibration ? (fresh) => calibration.onPolled(fresh) : null,
    observe: (results, seatResults) => {
      recordWindowObservations(results, seatResults);
      pacing?.observe?.(results);
      alerts.observe(results);
    },
  });
  activePoller = poller;
  activeAlerts = alerts;
  activeSeatsFor = seats ? (id) => seats.seatsFor(id) : null;
  const p = startPoller(() => poller.tick(), { intervalMs, label: "usage" });
  return {
    stop() {
      p.stop();
      poller.stop();
      alerts.stop();
      if (activePoller === poller) {
        activePoller = null;
        activeSeatsFor = null;
        activeAlerts = null;
      }
    },
    // The resume engine reuses THIS poller to force one immediate re-check at
    // a provider's expected reset instant (BET-1048) instead of running a
    // second polling loop. Exposing the underlying tick lets a caller
    // re-fetch usage on demand; the engine is the only caller today.
    tick: () => poller.tick(),
  };
}

/**
 * The running usage-alert engine (`usage:alerts` / `usage:remind-at-reset`), or
 * null before `startUsagePoller` has run (tests / early boot).
 * @returns {ReturnType<typeof createUsageAlerts> | null}
 */
export function getUsageAlerts() {
  return activeAlerts;
}

/** @returns {UsageSnapshot[]} */
export function listSnapshots() {
  return activePoller ? activePoller.snapshots : [];
}

/**
 * Per-seat snapshots (multi-account §6) — one per signed-in seat of every
 * provider that has seats, each carrying `{accountId, seatId, seatLabel,
 * accountLabel}`. Empty on a box without seats. `usage:list` keeps returning the
 * provider aggregates only; this is the separate read for the seat detail.
 * @returns {UsageSnapshot[]}
 */
export function listSeatSnapshots() {
  return activePoller ? activePoller.seatSnapshots : [];
}

// ---------------------------------------------------------------------------
// Quota-window observation history + forecast-at-reset (BET-1336, P1.4)
// ---------------------------------------------------------------------------
//
// Pure OBSERVATION — the dashboard's fuel gauges show a tick at the forecasted
// pct at the current window's reset. Nothing here paces or routes work (that
// is phase 2). The single observation tap is at the poller's publish point
// (createUsagePoller's `observe` hook — wired to `recordWindowObservations` in
// startUsagePoller below), so there is no second poller and no adapter change.
// History is persisted at `statePath("usage-history.json")` via the shared
// jsonStore atomic writer; loaded once lazily and saved on a single debounced
// 30s timer so the poll loop never hammers the disk.
const HISTORY_PATH = statePath("usage-history.json");
const HISTORY_SAVE_DEBOUNCE_MS = 30_000;

// Lazily loaded `{[key]: [{ts, pct}]}` (key = "<provider>:<window.kind>").
let usageHistory = null;
let historySaveTimer = null;

/** @returns {Record<string, Array<{ts:number, pct:number}>>} */
export function getUsageHistory() {
  if (usageHistory === null) usageHistory = readJsonSync(HISTORY_PATH, {});
  return usageHistory;
}

// One debounced 30s save timer (single timer, unref'd so it never holds the
// process open). Writing the current in-memory state is idempotent and tiny.
function scheduleHistorySave() {
  if (historySaveTimer) return;
  historySaveTimer = setTimeout(() => {
    historySaveTimer = null;
    const snapshot = usageHistory;
    if (snapshot == null) return;
    writeJsonAtomic(HISTORY_PATH, JSON.stringify(snapshot, null, 2)).catch((e) =>
      console.warn("[usage] history save failed:", e?.message ?? e),
    );
  }, HISTORY_SAVE_DEBOUNCE_MS);
  historySaveTimer?.unref?.();
}

/**
 * Tap the poller's publish point: record one observation per snapshot window
 * with `key = "<provider>:<window.kind>"` (the provider aggregate — today's
 * keys, unchanged) and, per seat, `"<provider>:<seatId>:<window.kind>"`. Pure
 * appendObservation handles the min-interval dedupe + max-age prune; this is
 * only the iteration + persistence glue. Inactive windows are not history.
 * @param {UsageSnapshot[]} snapshots
 * @param {UsageSnapshot[]} [seatSnapshots]
 */
export function recordWindowObservations(snapshots, seatSnapshots = []) {
  const aggregates = Array.isArray(snapshots) ? snapshots : [];
  const perSeat = Array.isArray(seatSnapshots) ? seatSnapshots : [];
  if (aggregates.length === 0 && perSeat.length === 0) return;
  const history = getUsageHistory();
  const record = (snap, prefix) => {
    for (const w of snap.windows ?? []) {
      if (w?.active === false) continue;
      appendObservation(history, { ts: snap.fetchedAt, key: `${prefix}:${w.kind}`, pct: w.pct });
    }
  };
  for (const snap of aggregates) record(snap, snap.provider);
  for (const snap of perSeat) record(snap, `${snap.provider}:${snap.seatId}`);
  scheduleHistorySave();
}

// ---------------------------------------------------------------------------
// Live read for the deck harness (BET-1299) — the running server's poller
// ---------------------------------------------------------------------------
//
// `listSnapshots()` reads the ONE poller instance `startUsagePoller` creates in
// the running manta-server process. A separate process — the routing replay
// harness (scripts/routing/deck-a.mjs) — has no poller of its own, so its
// `listSnapshots()` is always `[]` and every priced endpoint would report a
// false `cost.basis: unknown` even though production routing prices correctly.
// This function fetches the SAME in-process cache from the live server over its
// `usage:list` RPC, so deck checks reflect production truth. Never throws and
// returns `[]` on any failure — the services contract (a missing account bag
// must never break a decision) applies identically here.

// The local binding is the direct server process (no Caddy/DNS/TLS hop) — the
// same box the deck runs on. Same default + env override as index.mjs.
function localServerBaseUrl() {
  const port = Number(process.env.MANTA_MOBILE_PORT ?? 8787);
  return `http://127.0.0.1:${port}`;
}

/**
 * Read the live server's polled usage snapshots over its `usage:list` RPC.
 * @param {{ fetchImpl?: typeof fetch, authPath?: string, baseUrl?: string }} [opts]
 * @returns {Promise<UsageSnapshot[]>}
 */
export async function listLiveSnapshots({
  fetchImpl = fetch,
  authPath = DEFAULT_AUTH_PATH,
  baseUrl = localServerBaseUrl(),
} = {}) {
  try {
    const token = loadAuthFile(authPath)?.box_token;
    if (!token) return [];
    const res = await fetchImpl(`${baseUrl}/rpc/${encodeURIComponent("usage:list")}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ args: [] }),
    });
    if (!res.ok) return [];
    const json = await res.json().catch(() => null);
    const snapshots = json?.result;
    return Array.isArray(snapshots) ? snapshots : [];
  } catch {
    return [];
  }
}
