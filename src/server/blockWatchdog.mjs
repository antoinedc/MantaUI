// blockWatchdog.mjs — the decision logic of the freeze profiler, with every outside thing injected (the inspector `send`, the clock, the disk
// checks, the log), so it runs under a fake clock in tests. blockWatchdog.worker.mjs wires the real ones inside a worker thread.
//
// The main thread stamps a heartbeat into shared memory every few hundred ms; `tick()` (called every `pollMs` by the worker) reads it.
//   * stamp older than START_AFTER_MS (1.5 s): the main thread is stuck in synchronous work -> start the profiler on it, through the inspector
//     session (V8 runs the command in an interrupt, in the middle of the frozen JS), unless the last START was under START_GAP_MS (5 min) ago.
//     Every start counts, kept or thrown away: starting the profiler is itself main-thread work (measured 0.5 s at a 470 MB heap: it walks the
//     code and heap of the process), so it must stay rare, and it is never started for a freeze that is only just over a second.
//   * stamp moves again: the freeze is over. Its length is the stamp gap MINUS what starting the profiler cost (that time was added to the
//     freeze by us). Under `thresholdMs` (2 s) the profile is thrown away; otherwise it is summarised, logged, and written unless there is no
//     room (then the summary line is all there is: the sampling already happened).
//   * still frozen after `maxWindowMs`: take what there is.
// A kept or logged profile starts the cooldown (cpuProfile.mjs); a discarded one does not.

import { estimateStartCostMs, formatProfileLine, mayProfile, summarizeProfile, writeProfile } from "./cpuProfile.mjs";

/** The heartbeat must be this stale before the profiler is started. */
export const START_AFTER_MS = 1500;
/** At least this long between two profiler starts, whatever became of the first. */
export const START_GAP_MS = 5 * 60_000;

const ms = (ns) => Number(ns) / 1e6;

export function createWatchdog({
  beat,
  dir,
  thresholdMs,
  startAfterMs = START_AFTER_MS,
  minGapMs = START_GAP_MS,
  maxWindowMs,
  samplingIntervalUs,
  limits,
  send,
  post,
  nowNs = () => process.hrtime.bigint(),
  nowMs = () => Date.now(),
  may = mayProfile,
  write = writeProfile,
}) {
  let lastAttemptAt = 0;
  let lastStartAt = null;
  /** The daily cap has been said (once) since a profile was last allowed: a refusal repeats every few minutes of a bad day, and the line would too. */
  let capSaid = false;
  /** When a freeze that was not profiled was last logged: at most one such line a minute. */
  let lastSkipLineAt = null;
  /** Why the last profile was refused, while that is still the reason (a freeze inside the start gap that follows a refusal is refused for it too). */
  let lastRefusal = null;
  /** The freeze being handled: { from (the stamp it froze at), closing, started: Promise<boolean>, skipped (why no profile was started, or null), noFile, postedNs, ackNs }. */
  let episode = null;
  const pending = new Set();
  const track = (p) => {
    pending.add(p);
    const done = () => pending.delete(p);
    p.then(done, done);
    return p;
  };
  const warn = (line) => post({ type: "log", level: "warn", line });

  async function begin(ep) {
    if (lastStartAt !== null && nowMs() - lastStartAt < minGapMs) { ep.skipped = lastRefusal ?? "too soon after the last profile"; return false; }
    lastStartAt = nowMs();
    const verdict = await may({ dir, now: nowMs(), lastAttemptAt, limits });
    lastRefusal = !verdict.ok && verdict.reason === "daily-cap" ? "daily cap" : !verdict.ok && verdict.reason === "cooldown" ? "cooldown" : null;
    if (!verdict.ok && verdict.reason === "daily-cap") {
      ep.skipped = "daily cap";
      // (box saturation 2026-12-19, F5) This refusal used to be silent: a day of freezes left no profile and no line saying why.
      if (!capSaid) {
        capSaid = true;
        warn(`[cpu-profile] a freeze was not profiled: the daily cap is reached (${verdict.detail}); freezes are profiled again once the oldest profile is 24h old`);
      }
      return false;
    }
    if (verdict.ok || verdict.reason !== "cooldown") capSaid = false;
    if (!verdict.ok && verdict.reason === "cooldown") { ep.skipped = "cooldown"; return false; }
    // no room (or no usable directory): still sample and log, only the file is skipped
    ep.noFile = verdict.ok ? null : `${verdict.reason === "no-room" ? "no room" : "directory unusable"}: ${verdict.detail}`;
    // One batch, not three round trips: inside a native-heavy freeze (JSON.parse, a big sqlite read) V8 can take most of a second to serve the
    // inspector queue, and each awaited step would cost that again. The messages run in order.
    try {
      ep.postedNs = nowNs();
      await Promise.all([
        send("Profiler.enable"),
        send("Profiler.setSamplingInterval", { interval: samplingIntervalUs }),
        send("Profiler.start"),
      ]);
      ep.ackNs = nowNs();
      return true;
    } catch (e) {
      warn(`[cpu-profile] could not start the profiler: ${e?.message ?? e}`);
      return false;
    }
  }

  async function finish(ep, observedMs) {
    if (!(await ep.started)) {
      // No profile, but the freeze itself is still a fact worth a line (a capped day used to leave nothing): its length and why, at most one a minute
      if (ep.skipped && observedMs >= thresholdMs && (lastSkipLineAt === null || nowMs() - lastSkipLineAt >= 60_000)) {
        lastSkipLineAt = nowMs();
        post({ type: "log", level: "log", line: `[cpu-profile] main thread frozen ${(observedMs / 1000).toFixed(1)}s (not profiled: ${ep.skipped})` });
      }
      return;
    }
    let profile;
    try {
      profile = (await send("Profiler.stop")).profile;
      await send("Profiler.disable");
    } catch (e) {
      warn(`[cpu-profile] could not stop the profiler: ${e?.message ?? e}`);
      return;
    }
    const startCostMs = estimateStartCostMs({ postedNs: ep.postedNs, ackNs: ep.ackNs, startTimeUs: profile?.startTime });
    const blockedMs = Math.max(0, observedMs - startCostMs);
    if (blockedMs < thresholdMs) return; // a short freeze: nothing is kept and the cooldown is not used
    lastAttemptAt = nowMs();
    const summary = summarizeProfile(profile, 10);
    if (summary.totalMs <= 0 || summary.idleMs / summary.totalMs > 0.5) {
      // the machine slept, or the thread was not busy during the window: nothing worth keeping, but say so once per freeze
      post({ type: "log", level: "log", line: `[cpu-profile] main thread silent for ${(blockedMs / 1000).toFixed(1)}s but the profile is ${Math.round((100 * summary.idleMs) / Math.max(summary.totalMs, 1))}% idle over ${summary.samples} samples; not kept` });
      return;
    }
    const written = ep.noFile ? { file: null, bytes: 0, why: ep.noFile } : await write({ dir, profile, blockedMs, limits });
    post({ type: "log", level: "log", line: formatProfileLine({ blockedMs, startCostMs, summary, file: written.file, bytes: written.bytes, why: written.why }) });
  }

  const failed = (e) => warn(`[cpu-profile] failed: ${e?.message ?? e}`);

  function tick() {
    const stamped = Atomics.load(beat, 0);
    if (stamped === 0n) return;
    const staleMs = ms(nowNs() - stamped);
    if (!episode) {
      if (staleMs < startAfterMs) return;
      const ep = { from: stamped, closing: false, started: null, skipped: null, noFile: null, postedNs: 0n, ackNs: 0n };
      ep.started = track(begin(ep));
      ep.started.catch(failed);
      episode = ep;
      return;
    }
    const ep = episode;
    if (stamped !== ep.from) {
      // the main thread is back: the freeze lasted from its last heartbeat to this one
      episode = null;
      if (!ep.closing) track(finish(ep, ms(stamped - ep.from))).catch(failed);
      return;
    }
    if (staleMs >= maxWindowMs && !ep.closing) {
      // still frozen after the longest window we sample: take what we have, then wait for the thread to come back before looking again
      ep.closing = true;
      track(finish(ep, staleMs)).catch(failed);
    }
  }

  return { tick, idle: () => Promise.allSettled([...pending]) };
}
