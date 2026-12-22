// blockWatchdog.mjs — the decision logic of the freeze profiler, with every outside thing injected (the inspector `send`, the clock, the disk
// checks, the log), so it runs under a fake clock in tests. blockWatchdog.worker.mjs wires the real ones inside a worker thread.
//
// NO BUDGET (owner decision 2026-12-20: "if we need a profile and if we need some tracing, we should be able to do it"). Nothing here refuses
// a profile for how often or how much: no cooldown, no start gap, no daily cap. Only the disk can say no, and then only to the FILE (see
// cpuProfile.mjs); the sampling and the summary line still happen. What it does instead is count: starting the profiler costs the main thread
// 1.1–2.4 s each time (measured on the prod box), and when those costs pass 5% of an hour, one warning line per hour says so.
//
// The main thread stamps a heartbeat into shared memory every few hundred ms; `tick()` (called every `pollMs` by the worker) reads it.
//   * stamp older than START_AFTER_MS (1.5 s): the main thread is stuck in synchronous work -> start the profiler on it, through the inspector
//     session (V8 runs the command in an interrupt, in the middle of the frozen JS). One episode at a time: a freeze is one episode, from the
//     first stale tick until the stamp moves again.
//   * stamp moves again: the freeze is over. Its length is the stamp gap MINUS what starting the profiler cost (that time was added to the
//     freeze by us). Under `thresholdMs` (2 s) the profile is thrown away; otherwise it is summarised, logged, and written unless there is no
//     room (then the summary line is all there is: the sampling already happened).
//   * still frozen after `maxWindowMs`: take what there is.
// `capture({id, seconds, intervalUs})` is the on-demand twin: start now, sample for `seconds`, stop, summarise, write, post `captured`. The
// worker owns the only inspector session, so a capture never runs next to an episode (answered `busy`), and a freeze that begins during a
// capture is not profiled a second time: it is noted in the capture's line.

import { estimateStartCostMs, formatCaptureLine, formatProfileLine, mayProfile, summarizeProfile, writeProfile } from "./cpuProfile.mjs";

/** The heartbeat must be this stale before the profiler is started. */
export const START_AFTER_MS = 1500;
/** More than this share of an hour spent starting the profiler earns one warning line per hour. Never a refusal. */
export const START_COST_WARN_SHARE = 0.05;

const HOUR_MS = 3600_000;
const ms = (ns) => Number(ns) / 1e6;

export function createWatchdog({
  beat,
  dir,
  thresholdMs,
  startAfterMs = START_AFTER_MS,
  maxWindowMs,
  samplingIntervalUs,
  limits,
  send,
  post,
  nowNs = () => process.hrtime.bigint(),
  nowMs = () => Date.now(),
  sleep = (waitMs) => new Promise((resolve) => setTimeout(resolve, waitMs)),
  may = mayProfile,
  write = writeProfile,
}) {
  /** The freeze being handled: { from (the stamp it froze at), closing, started: Promise<boolean>, noFile, postedNs, ackNs, capture (the capture it began inside, or null) }. */
  let episode = null;
  /** The capture being taken: { startedAt, freezes (lengths in ms of freezes seen while it ran), counting (false while the capture's own start and stop cost the thread time) }. */
  let active = null;
  /** What starting the profiler cost the main thread, per start, for the last hour. */
  const startCosts = [];
  let lastCostWarnAt = null;
  const pending = new Set();
  const track = (p) => {
    pending.add(p);
    const done = () => pending.delete(p);
    p.then(done, done);
    return p;
  };
  const warn = (line) => post({ type: "log", level: "warn", line });

  function noteStartCost(costMs) {
    const t = nowMs();
    startCosts.push({ at: t, costMs });
    while (startCosts.length && t - startCosts[0].at > HOUR_MS) startCosts.shift();
    const spent = startCosts.reduce((sum, c) => sum + c.costMs, 0);
    if (spent > HOUR_MS * START_COST_WARN_SHARE && (lastCostWarnAt === null || t - lastCostWarnAt >= HOUR_MS)) {
      lastCostWarnAt = t;
      warn(`[cpu-profile] starting the profiler cost the main thread ${(spent / 1000).toFixed(0)}s in the last hour (${((100 * spent) / HOUR_MS).toFixed(1)}% of it; warning above ${START_COST_WARN_SHARE * 100}%); profiling is never refused for that`);
    }
  }

  /** Enable the profiler at `intervalUs` and start it, in one batch (see begin). Returns when the profiler is running. */
  async function startProfiler(ep, intervalUs) {
    // One batch, not three round trips: inside a native-heavy freeze (JSON.parse, a big sqlite read) V8 can take most of a second to serve the
    // inspector queue, and each awaited step would cost that again. The messages run in order.
    ep.postedNs = nowNs();
    await Promise.all([send("Profiler.enable"), send("Profiler.setSamplingInterval", { interval: intervalUs }), send("Profiler.start")]);
    ep.ackNs = nowNs();
  }

  async function begin(ep) {
    const verdict = await may({ dir, limits });
    // no room (or no usable directory): still sample and log, only the file is skipped
    ep.noFile = verdict.ok ? null : `${verdict.reason === "no-room" ? "no room" : "directory unusable"}: ${verdict.detail}`;
    try {
      await startProfiler(ep, samplingIntervalUs);
      return true;
    } catch (e) {
      warn(`[cpu-profile] could not start the profiler: ${e?.message ?? e}`);
      return false;
    }
  }

  /** Stop the profiler; the profile and what starting it cost the main thread (recorded in the hour's sum). */
  async function stopProfiler(ep) {
    const profile = (await send("Profiler.stop")).profile;
    await send("Profiler.disable");
    const startCostMs = estimateStartCostMs({ postedNs: ep.postedNs, ackNs: ep.ackNs, startTimeUs: profile?.startTime });
    noteStartCost(startCostMs);
    return { profile, startCostMs };
  }

  async function finish(ep, observedMs) {
    if (!(await ep.started)) {
      // no profiler of ours ran for this freeze: it began inside a capture (the capture's line tells), or the start failed (already warned)
      if (ep.capture && observedMs >= thresholdMs) ep.capture.freezes.push(observedMs);
      return;
    }
    let stopped;
    try {
      stopped = await stopProfiler(ep);
    } catch (e) {
      warn(`[cpu-profile] could not stop the profiler: ${e?.message ?? e}`);
      return;
    }
    const { profile, startCostMs } = stopped;
    const blockedMs = Math.max(0, observedMs - startCostMs);
    if (blockedMs < thresholdMs) return; // a short freeze: nothing is kept
    const summary = summarizeProfile(profile, 10);
    if (summary.totalMs <= 0 || summary.idleMs / summary.totalMs > 0.5) {
      // the machine slept, or the thread was not busy during the window: nothing worth keeping, but say so once per freeze
      post({ type: "log", level: "log", line: `[cpu-profile] main thread silent for ${(blockedMs / 1000).toFixed(1)}s but the profile is ${Math.round((100 * summary.idleMs) / Math.max(summary.totalMs, 1))}% idle over ${summary.samples} samples; not kept` });
      return;
    }
    const written = ep.noFile ? { file: null, bytes: 0, why: ep.noFile } : await write({ dir, profile, blockedMs, limits });
    post({ type: "log", level: "log", line: formatProfileLine({ blockedMs, startCostMs, summary, file: written.file, bytes: written.bytes, why: written.why }) });
  }

  /**
   * An on-demand capture. Answers with ONE `captured` message: `{id, busy, current}` when an episode or another capture is running,
   * `{id, error}` when it could not run, else `{id, file, bytes, line}` (`file` null when the disk said no: the line says why).
   */
  async function capture({ id, seconds, intervalUs }) {
    if (episode || active || pending.size) {
      const current = active ? { kind: "capture", forMs: nowMs() - active.startedAt } : { kind: "freeze", forMs: episode ? Math.round(ms(nowNs() - episode.from)) : 0 };
      post({ type: "captured", id, busy: true, current });
      return;
    }
    const cap = (active = { startedAt: nowMs(), freezes: [], counting: false });
    const ep = { postedNs: 0n, ackNs: 0n };
    let running = false;
    try {
      const verdict = await may({ dir, limits });
      const noFile = verdict.ok ? null : `${verdict.reason === "no-room" ? "no room" : "directory unusable"}: ${verdict.detail}`;
      await startProfiler(ep, intervalUs);
      running = true;
      cap.counting = true; // from here a freeze is the server's own, not our start cost
      await sleep(seconds * 1000);
      cap.counting = false; // stopping serialises the profile on the main thread
      const { profile, startCostMs } = await stopProfiler(ep);
      running = false;
      const summary = summarizeProfile(profile, 10);
      const freezes = [...cap.freezes];
      if (episode?.capture === cap) freezes.push(Math.round(ms(nowNs() - episode.from))); // a freeze still going as the capture ends
      const written = noFile ? { file: null, bytes: 0, why: noFile } : await write({ dir, profile, blockedMs: seconds * 1000, limits });
      post({
        type: "captured",
        id,
        file: written.file,
        bytes: written.bytes,
        line: formatCaptureLine({ seconds, intervalUs, startCostMs, summary, file: written.file, bytes: written.bytes, why: written.why, freezes }),
      });
    } catch (e) {
      if (running) await send("Profiler.stop").catch(() => {}); // do not leave the profiler running on the main thread
      post({ type: "captured", id, error: String(e?.message ?? e) });
    } finally {
      active = null;
    }
  }

  const failed = (e) => warn(`[cpu-profile] failed: ${e?.message ?? e}`);

  function tick() {
    const stamped = Atomics.load(beat, 0);
    if (stamped === 0n) return;
    const staleMs = ms(nowNs() - stamped);
    if (!episode) {
      if (staleMs < startAfterMs) return;
      const ep = { from: stamped, closing: false, started: null, noFile: null, postedNs: 0n, ackNs: 0n, capture: active?.counting ? active : null };
      // while a capture runs the profiler is already running: this freeze is noted in the capture's line, not profiled again
      ep.started = active ? Promise.resolve(false) : track(begin(ep));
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

  return { tick, capture, idle: () => Promise.allSettled([...pending]) };
}
