// The running-sessions list the backstop sweeps start from (the missed-question capture sweep, the foreign-resume sweep).
//
// Both are safety nets for what the event stream dropped, and both begin with ONE read of opencode's running set. On a saturated box that read
// waits in the pool's queue and times out, and with it the whole tick failed: 72 of 120 ticks in the bad hours (live, 17–20 Dec). The net was
// off exactly when the box was busiest. So a read that fails right after a good one does not fail the tick: the sweep goes on with
//   the sessions of the last good read (still running, or just ended: reading the forms or records of an ended session finds nothing), plus
//   the sessions the event stream knows are running (those that began since).
// That stand-in is only used while the last good read is younger than `maxAgeMs`; a failure with no good read to lean on (boot) or an old one
// is thrown, as before, and the first fallback and every tenth minute after it are warned.

const WARN_EVERY_MS = 10 * 60_000;

/**
 * @param {object} deps
 * @param {() => Promise<string[]>} deps.read  opencode's running set (`oc.listActiveSessionIds`)
 * @param {() => Iterable<string>} [deps.alsoRunning]  what the box knows is running without asking opencode (only asked when `read` failed)
 * @param {() => number} [deps.now]
 * @param {number} [deps.maxAgeMs]  how old the last good read may be and still stand in
 * @param {(...a: any[]) => void} [deps.warn]
 * @returns {() => Promise<string[]>}
 */
export function createActiveSessionsList({ read, alsoRunning = () => [], now = Date.now, maxAgeMs = 10 * 60_000, warn = (...a) => console.warn(...a) }) {
  let good = null; // { ids, at } of the last read that worked
  let lastWarnAt = -Infinity;
  return async function list() {
    try {
      const ids = await read();
      good = { ids, at: now() };
      lastWarnAt = -Infinity;
      return ids;
    } catch (e) {
      const age = good ? now() - good.at : Infinity;
      if (age > maxAgeMs) throw e;
      if (now() - lastWarnAt >= WARN_EVERY_MS) {
        lastWarnAt = now();
        warn(`[supervise] the running-sessions read failed (${e?.message ?? e}); the backstop sweeps use the list from ${Math.round(age / 1000)}s ago plus the sessions the event stream knows`);
      }
      return [...new Set([...good.ids, ...alsoRunning()])];
    }
  };
}
