// seatLimitSignal.mjs — a failed turn that hit a rate/usage limit re-places its
// conversation immediately (multi-account §5.3 follow-up).
//
// The usage poller runs every 10 minutes, so a seat can jump from <95% straight
// to its limit between polls and the 95% move never happens. On a limit signal
// we (1) mark the conversation's seat limited, (2) force one fresh usage poll —
// debounced per provider so a burst of failures costs one refresh — and (3) ask
// the seat assigner to re-decide the conversation. The conversation's NEXT
// request then resolves to the seat it was moved to.
//
// Any provider with a usage meter gets the refresh (step 2), seats or not: a
// refusal arrives before the next 10-minute reading, and the meter is what
// holds the plan until its stated reset. Only seat providers get steps 1 and 3.
//
// Pure + dependency-injected; wired in index.mjs.

/** At most one forced usage refresh per provider per this long. */
export const LIMIT_REFRESH_DEBOUNCE_MS = 30_000;

/** Seats exist for these providers only (usage-adapter id === account provider). */
const SEAT_PROVIDERS = new Set(["claude", "codex"]);

/**
 * @param {object} deps
 * @param {() => Promise<unknown>} deps.refreshUsage  the usage poller's tick
 * @param {{markLimited: Function, reconsider: Function}} deps.assigner
 * @param {() => number} [deps.now]
 * @param {number} [deps.debounceMs]
 * @param {Iterable<string>} [deps.meteredProviders]  usage-adapter ids whose meter a limit signal refreshes
 *        (default: the seat providers). Seat steps stay seat-only whatever this holds.
 * @param {{warn?: Function}} [deps.log]
 * @returns {((signal: {sessionId: string, adapterId: string, kind?: string}) => Promise<{moved:boolean, from?: string, to?: string}|null>) & {refreshInBackground: (provider: string) => void}}
 *          `refreshInBackground(provider)` kicks the SAME debounced refresh without awaiting it
 *          (the /api/accounts/limit route must answer inside the plugin's 10 s timeout).
 */
export function createLimitSignalHandler({ refreshUsage, assigner, now = () => Date.now(), debounceMs = LIMIT_REFRESH_DEBOUNCE_MS, log = console, meteredProviders = SEAT_PROVIDERS }) {
  const metered = new Set([...meteredProviders, ...SEAT_PROVIDERS]);
  /** @type {Map<string, {at: number, run: Promise<unknown>}>} */
  const refreshes = new Map();

  function refresh(provider) {
    const prev = refreshes.get(provider);
    const t = now();
    if (prev && t - prev.at < debounceMs) return prev.run; // joins the in-flight / recent refresh
    const run = Promise.resolve()
      .then(() => refreshUsage())
      .catch((e) => log.warn?.("[seat-limit] usage refresh failed:", e?.message ?? e));
    refreshes.set(provider, { at: t, run });
    return run;
  }

  async function onLimitSignal({ sessionId, adapterId, kind } = {}) {
    if (!metered.has(adapterId)) return null;
    if (!SEAT_PROVIDERS.has(adapterId)) {
      // No seats: the refreshed meter alone holds the plan (router reads it); nothing to mark or re-place.
      await refresh(adapterId);
      return { moved: false };
    }
    if (!sessionId) return null;
    try {
      // Mark first: requests arriving while the poll is in flight already avoid the seat.
      assigner.markLimited(adapterId, sessionId);
      await refresh(adapterId);
      const res = await assigner.reconsider(adapterId, sessionId);
      if (res?.moved) log.warn?.(`[seat-limit] ${adapterId} conversation re-placed after ${kind ?? "limit"} signal: ${res.from} -> ${res.to}`);
      return res ?? { moved: false };
    } catch (e) {
      log.warn?.("[seat-limit] re-placement failed:", e?.message ?? e);
      return null;
    }
  }

  /** Fire-and-forget: shares the per-provider debounce and never rejects. */
  onLimitSignal.refreshInBackground = (provider) => {
    if (metered.has(provider)) void refresh(provider);
  };
  return onLimitSignal;
}
