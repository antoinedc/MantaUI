// Making a model call survive a bad moment, and not hammering a box that has one (lead's run of 2026-11-30: 525 calls at concurrency 3 knocked
// manta-server over, and the 503s that followed were scored as wrong answers). Pure over an injected `sleep`, so it is tested without waiting.
//
// - `retrying(generate)`: a call that throws, or answers nothing, is tried again after a wait that grows. An ordinary failure gets 5 tries over about
//   two minutes; Manta's seat-service outage ("could not reach its seat service … retrying", a 503) gets 8 over about five, because it clears on its own
//   when the server comes back. A refusal that can never succeed (400, 404, 422) is not retried. A call that still fails throws a `ModelCallError`: the
//   caller records the RUN as errored — it is not an answer, right or wrong.
// - `createPacer`: at most `concurrency` calls in flight (default 1) and a pause after each, so a long run is a trickle, not a burst.

export class ModelCallError extends Error {
  /** @param {string} message why the last try failed  @param {number} attempts how many tries were made */
  constructor(message, attempts) {
    super(message);
    this.name = "ModelCallError";
    this.attempts = attempts;
  }
}

/** Waits (ms) before try 2, 3, … of an ordinary failure: 5 tries, ~2 minutes in all. */
export const ORDINARY_WAITS_MS = [5_000, 15_000, 30_000, 60_000];
/** Waits before try 2, 3, … of a seat-service outage: 8 tries, ~5 minutes in all. */
export const SEAT_WAITS_MS = [10_000, 20_000, 30_000, 45_000, 60_000, 60_000, 60_000];
const NEVER_RETRY = new Set([400, 404, 422]);
const EMPTY = Symbol("empty");

/** Is this Manta's "could not reach its seat service" 503 (the server restarting)? */
export const isSeatOutage = (e) => /seat service/i.test(String(e?.message ?? e));

const reasonOf = (e) => String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 240);
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {(prompt: string) => Promise<string>} generate
 * @param {{sleep?: (ms: number) => Promise<void>, ordinaryWaits?: number[], seatWaits?: number[]}} [opts]
 * @returns {(prompt: string) => Promise<string>} resolves a non-empty answer; rejects with a ModelCallError once the tries are used up
 */
export function retrying(generate, { sleep = realSleep, ordinaryWaits = ORDINARY_WAITS_MS, seatWaits = SEAT_WAITS_MS } = {}) {
  return async function call(prompt) {
    let ordinary = 0;
    let seat = 0;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      let failure;
      try {
        const text = await generate(prompt);
        if (typeof text === "string" && text.trim() !== "") return text;
        failure = EMPTY;
      } catch (e) {
        failure = e;
      }
      const message = failure === EMPTY ? "the model returned nothing" : reasonOf(failure);
      if (failure !== EMPTY && NEVER_RETRY.has(failure?.status)) throw new ModelCallError(message, attempts);
      const outage = failure !== EMPTY && isSeatOutage(failure);
      const waits = outage ? seatWaits : ordinaryWaits;
      const k = outage ? seat++ : ordinary++;
      if (k >= waits.length) throw new ModelCallError(message, attempts);
      await sleep(waits[k]);
    }
  };
}

/**
 * At most `concurrency` calls at once; after each call (it succeeded or not) the slot is held for `pauseMs` more before the next may start.
 * @param {{concurrency?: number, pauseMs?: number, sleep?: (ms: number) => Promise<void>}} [opts]
 */
export function createPacer({ concurrency = 1, pauseMs = 1500, sleep = realSleep } = {}) {
  let free = Math.max(1, Math.floor(concurrency));
  const queue = [];
  const release = async () => {
    if (pauseMs > 0) await sleep(pauseMs);
    const next = queue.shift();
    if (next) next();
    else free += 1;
  };
  const acquire = () => (free > 0 ? ((free -= 1), Promise.resolve()) : new Promise((r) => queue.push(r)));
  return {
    settings: { concurrency: Math.max(1, Math.floor(concurrency)), pauseMs },
    wrap: (fn) => async (...args) => {
      await acquire();
      try {
        return await fn(...args);
      } finally {
        await release();
      }
    },
  };
}

/** The pacer the real run uses: concurrency 1 and a 1.5 s pause; `SUMMARY_EVAL_CONCURRENCY` / `SUMMARY_EVAL_PAUSE_MS` override (nonsense is ignored). */
export function pacerFromEnv(env = process.env, sleep) {
  const c = Number(env.SUMMARY_EVAL_CONCURRENCY);
  const p = env.SUMMARY_EVAL_PAUSE_MS === undefined || env.SUMMARY_EVAL_PAUSE_MS === "" ? NaN : Number(env.SUMMARY_EVAL_PAUSE_MS);
  return createPacer({ concurrency: Number.isInteger(c) && c >= 1 ? c : 1, pauseMs: Number.isFinite(p) && p >= 0 ? p : 1500, ...(sleep ? { sleep } : {}) });
}
