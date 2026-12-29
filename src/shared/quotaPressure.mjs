// quotaPressure.mjs — the pure deficit-queue / eco math behind the optimizer's
// pacing controller (Optimizer P2.3, BET-1345).
//
// PURE: no node:* imports, no Date.now(), no I/O — everything arrives as an
// argument. This is the shared "src/shared" half of the pacing controller;
// the stateful observation/persistence half lives in
// src/server/optimizer/pacing.mjs.
//
// MODEL — a deficit queue per quota window, tracked in PCT-POINTS (absolute
// quota is not derivable: UsageWindow.limit is optional and absent for the
// claude adapter, plan totals are unpublished and vary by tier). Q_w grows
// while a window burns above pace (the drift-plus-penalty step in
// advanceDeficit), is clamped to [0,100], and is closed-form-seeded on a
// cold start / reset (seedDeficit) so a box that restarts at 90% through a
// window does not believe Q = 0.

export const MIN_TOKENS_PER_PCT_SAMPLE = 5; // pct-points of movement before tokensPerPct is trusted
export const ECO_THRESHOLDS = [10, 25, 40]; // deficit pct-points -> eco level 1/2/3

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * PURE. The cold-start deficit: `max(0, pct - 100 * elapsed / span)`, the
 * closed form of the queue integrated at a constant drain rate. `elapsed` is
 * the fraction of the window already gone at `now`. Returns 0 when
 * `startedAt`/`resetsAt` are unusable (no window start → cannot compute
 * elapsed — never guess).
 *
 * @returns {number}
 */
export function seedDeficit({ pct, startedAt, resetsAt, now } = {}) {
  if (!isNum(startedAt) || !isNum(resetsAt) || !isNum(now)) return 0;
  const span = resetsAt - startedAt;
  if (!(span > 0)) return 0;
  const elapsed = Math.max(0, Math.min(1, (now - startedAt) / span));
  return Math.max(0, (isNum(pct) ? pct : 0) - 100 * elapsed);
}

/**
 * PURE. The accumulator step, faithful to the drift-plus-penalty form:
 *   Q += (pct - prevPct) - rate * dt
 * where `rate = (100 - prevPct) / max(1, resetsAt - prevNow)` per ms and
 * `dt = now - prevNow`. The second term drains the queue at the window's
 * average burn-to-full rate, so a window that stays exactly on pace neither
 * over- nor under-accumulates. Result clamped to [0, 100].
 *
 * A window RESET is detected by the CALLER (`pct < prevPct - 10` — the same
 * boundary rule forecast.mjs uses); on reset the accumulator is discarded and
 * the caller re-seeds (seedDeficit). This only advances a live window.
 *
 * @param {object} args { prev, pct, prevPct, resetsAt, now, prevNow }
 * @returns {number}
 */
export function advanceDeficit({ prev, pct, prevPct, resetsAt, now, prevNow } = {}) {
  if (!isNum(resetsAt) || !isNum(now) || !isNum(prevNow)) return isNum(prev) ? prev : 0;
  const span = Math.max(1, resetsAt - prevNow);
  const rate = (100 - (isNum(prevPct) ? prevPct : 0)) / span;
  const dt = now - prevNow;
  const next = (isNum(prev) ? prev : 0) + ((isNum(pct) ? pct : 0) - (isNum(prevPct) ? prevPct : 0)) - rate * dt;
  return Math.min(100, Math.max(0, next));
}

/**
 * PURE. Eco level from the max deficit across a provider's windows: 0 below
 * 10, 1 below 25, 2 below 40, else 3. Monotonic non-decreasing — a test
 * asserts that over a swept range.
 *
 * @returns {0|1|2|3}
 */
export function ecoLevel(maxDeficit) {
  const d = isNum(maxDeficit) ? maxDeficit : 0;
  if (d < ECO_THRESHOLDS[0]) return 0;
  if (d < ECO_THRESHOLDS[1]) return 1;
  if (d < ECO_THRESHOLDS[2]) return 2;
  return 3;
}
