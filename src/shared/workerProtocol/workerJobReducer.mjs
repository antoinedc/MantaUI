// Worker-side job machine for one (jobId, attempt, epoch). Appendix B, "Worker job".
//
//   accepted ─start→ preparing → launching → running ─outcome|limit→ finishing ─finished→ reported ─ack→ retained → gone
//   job.cancel(stop)  → stopping ─aborted→ finishing(stopped)
//   job.cancel(pause) → pausing  ─boundary→ finishing(paused)       (next tool boundary)
//                       pausing  ─outcome→ finishing(that outcome)   the turn ended by itself first: there is nothing left to pause
//                       pausing  ─limit→ stopping ─aborted→ finishing(paused, endReason limit:…)   the pause was asked for, so it is one
//   no `start` within 120 s of a welcome that doesn't list it → discarded
//   the engine died under a running task → finishing(failed, engine-lost); under one being stopped or paused → that stop or pause
//
// Stopping has one road, whoever asks (coordinator, time limit, budget): `stopping` with the outcome already decided, the abort, then
// `finishing`. So the branch is never delivered while the engine still writes to it.
//
// RECOVERY (R1 D1). The caller stores the state a reducer returns in the SAME journal commit as the frames it emits, and only then
// performs `run` steps. After a restart it loads the states and sends each a `recover` event; every step may therefore run twice and
// must be idempotent (same folder, same session id, same message id, same branch).
//
// Pure. The daemon performs the real work named by `{ run: { step } }` effects and feeds
// the answer back as a `cmd` event (prepared, launched, outcome, limit, aborted, boundary,
// opencodeLost, recover, finished). Every event may carry `now` (ms) which stamps `at` on emitted frames.
// Durable frames (accept, decline, job.state, job.result) are journalled by the caller before sending.

import { JOB_RETAIN_MS, RESULT_TEXT_BYTES, TIMERS } from "./constants.mjs";
import { clearTimer, log, reduceWith, setTimer } from "./effects.mjs";
import { draft } from "./frames.mjs";

export const HELD_STATUSES = ["accepted", "preparing", "launching", "running", "pausing", "stopping", "finishing"];
const ACTIVE = ["preparing", "launching", "running", "pausing", "stopping"];
const EMPTY_GIT = { branch: null, baseSha: null, headSha: null, delivered: false, commits: 0 };
const NOTHING_LEFT = { count: 0, paths: [] };

export const jobKey = (b) => `${b.jobId}:${b.attempt}:${b.epoch}`;

/** Does this job occupy one of the worker's slots? (I4) */
export const holdsSlot = (state) => HELD_STATUSES.includes(state.status);

/** One entry of `hello.runs`; null for jobs the coordinator no longer needs to hear about. */
export function helloEntry(state) {
  if (state.status === "discarded" || state.status === "gone") return null;
  return { jobId: state.jobId, attempt: state.attempt, epoch: state.epoch, state: state.status };
}

export function initialJob({ jobId, attempt, epoch }) {
  return { jobId, attempt, epoch, status: "accepted", pending: null, result: null, resultSeq: null, timers: [] };
}

/**
 * Decide on an `offer`. `free` = slots the worker has left. Returns the new job state (or null
 * when declined) and the durable frame to journal and send.
 */
export function respondToOffer(offerBody, { free }) {
  const ids = { jobId: offerBody.jobId, attempt: offerBody.attempt, epoch: offerBody.epoch };
  if (free > 0) return { state: initialJob(ids), effects: [{ send: draft("accept", ids) }] };
  return { state: null, effects: [{ send: draft("decline", { ...ids, reason: "busy" }) }] };
}

/**
 * A new offer for (jobId, attempt) at a higher epoch supersedes accepted-but-unstarted entries
 * of lower epochs: the caller feeds each returned event to that entry's reducer.
 */
export function supersededBy(offerBody, jobs) {
  return Object.values(jobs)
    .filter((j) => j.jobId === offerBody.jobId && j.attempt === offerBody.attempt && j.epoch < offerBody.epoch && j.status === "accepted")
    .map((j) => ({ key: jobKey(j), event: { kind: "frame", frame: draft("withdraw", { jobId: j.jobId, attempt: j.attempt, epoch: j.epoch }) } }));
}

const ids = (s) => ({ jobId: s.jobId, attempt: s.attempt, epoch: s.epoch });
const nowOf = (ev) => (typeof ev.now === "number" ? ev.now : 0);

function stateFrame(s, fx, ev) {
  fx.push({ send: draft("job.state", { ...ids(s), state: s.status, at: nowOf(ev) }) });
}

function toFinishing(s, fx, ev, pending) {
  s.status = "finishing";
  s.pending = pending;
  stateFrame(s, fx, ev);
  fx.push({ run: { step: "finish", ...ids(s) } }); // push the branch, flush the last parts
}

/** `text` in at most `max` bytes of JSON. */
function clip(text, max) {
  const size = (t) => Buffer.byteLength(JSON.stringify(t), "utf8");
  if (typeof text !== "string" || size(text) <= max) return text;
  const note = "\n[cut here: the whole text is in the conversation]";
  let n = Math.floor((text.length * max) / size(text));
  while (n > 0 && size(text.slice(0, n) + note) > max) n = Math.floor(n * 0.9);
  return text.slice(0, n) + note;
}

/** What was saved beside the branch, its names and lists held to what a frame takes. */
const clipLeft = ({ count, files }) => ({ count, files: files.slice(0, 20).map((f) => ({ ...f, path: clip(f.path, 1024) })) });

function clipKept({ sha, left, setAside, notes }) {
  const texts = (list) => list.slice(0, 20).map((t) => clip(t, 1024));
  return {
    sha,
    ...(left ? { left: clipLeft(left) } : {}),
    ...(setAside ? { setAside: texts(setAside) } : {}),
    ...(notes ? { notes: texts(notes) } : {}),
  };
}

/** The result as it travels. Whatever the engine or git said, it fits one frame (D15). */
export function resultFrame(s, { outcome, endCode, endReason, resultText, git, at, complete, stoppedCommands, machine }) {
  const g = git ?? EMPTY_GIT;
  const left = g.uncommitted;
  const sent = {
    ...g,
    ...(Array.isArray(left?.paths) ? { uncommitted: { ...left, paths: left.paths.slice(0, 100).map((p) => clip(p, 1024)) } } : {}),
    ...(g.kept ? { kept: clipKept(g.kept) } : {}),
    ...(g.left ? { left: clipLeft(g.left) } : {}),
  };
  return draft("job.result", {
    ...ids(s),
    outcome,
    endCode,
    ...(endReason ? { endReason: clip(endReason, 4096) } : {}),
    resultText: clip(resultText ?? "", RESULT_TEXT_BYTES),
    git: sent,
    at,
    ...(machine ? { machine } : {}),
    ...(complete === false ? { complete } : {}),
    ...(stoppedCommands?.length ? { stoppedCommands: stoppedCommands.slice(0, 50).map((c) => ({ ...c, command: clip(c.command, 1024) })) } : {}),
  });
}

function report(s, fx, ev, { outcome, endCode, endReason, resultText, git, complete, stoppedCommands, machine }) {
  s.status = "reported";
  s.pending = null;
  s.result = resultFrame(s, { outcome, endCode, endReason, resultText, git, at: nowOf(ev), complete, stoppedCommands, machine }).body;
  fx.push({ send: draft("job.result", s.result) });
}

/** Stop the engine first; what the attempt will end as is decided now. */
function toStopping(s, fx, ev, pending) {
  s.status = "stopping";
  s.pending = pending;
  stateFrame(s, fx, ev);
  fx.push({ run: { step: "abort", ...ids(s) } });
}

function onFrame(s, fx, ev) {
  const f = ev.frame;
  const b = f.body ?? {};
  if (f.type === "welcome") {
    const entry = (b.reconcile ?? []).find((r) => r.jobId === s.jobId && r.attempt === s.attempt && r.epoch === s.epoch);
    if (s.status !== "accepted") {
      // Anything past `accepted` only cares about being told to stop.
      if (entry && entry.action === "cancel") cancelJob(s, fx, ev, "stop");
      if (entry && entry.action === "report" && s.status === "retained") {
        clearTimer(s, fx, "gc");
        s.status = "reported";
        s.resultSeq = null;
        fx.push({ send: draft("job.result", s.result) });
      }
      return;
    }
    if (!entry) {
      setTimer(s, fx, "start", TIMERS.startAfterWelcomeMs);
      return;
    }
    clearTimer(s, fx, "start");
    if (entry.action === "start") startJob(s, fx, ev);
    else if (entry.action === "withdraw") discard(s, fx, "withdrawn by reconcile");
    else if (entry.action === "cancel") cancelJob(s, fx, ev, "stop");
    return;
  }
  if (!["start", "withdraw", "job.cancel", "job.limits"].includes(f.type)) return;
  if (b.jobId !== s.jobId || b.attempt !== s.attempt || b.epoch !== s.epoch) {
    fx.push(log("info", `job ${jobKey(s)}: ignored ${f.type} for ${b.jobId}:${b.attempt}:${b.epoch}`));
    return;
  }
  if (f.type === "start") startJob(s, fx, ev);
  else if (f.type === "withdraw") discard(s, fx, "withdrawn");
  else if (f.type === "job.cancel") cancelJob(s, fx, ev, b.mode);
  else fx.push({ run: { step: "setLimits", ...ids(s), limits: b.limits } });
}

function startJob(s, fx, ev) {
  if (s.status !== "accepted") return; // duplicate start
  clearTimer(s, fx, "start");
  s.status = "preparing";
  stateFrame(s, fx, ev);
  fx.push({ run: { step: "prepare", ...ids(s) } });
}

function discard(s, fx, why) {
  if (s.status !== "accepted") return;
  clearTimer(s, fx, "start");
  s.status = "discarded";
  fx.push(log("info", `job ${jobKey(s)}: discarded (${why})`));
}

function cancelJob(s, fx, ev, mode) {
  if (s.status === "accepted") {
    // Never started: nothing to push. Answer with the result the coordinator is waiting for.
    clearTimer(s, fx, "start");
    report(s, fx, ev, {
      outcome: mode === "pause" ? "paused" : "stopped",
      endCode: "cancelled-before-start",
      git: { ...EMPTY_GIT, uncommitted: NOTHING_LEFT },
    });
    return;
  }
  if (!ACTIVE.includes(s.status)) return; // finishing, reported, …: already on its way out
  if (mode === "stop" && s.status !== "stopping") toStopping(s, fx, ev, { outcome: "stopped", endCode: "stopped" });
  else if (mode === "pause" && (s.status === "launching" || s.status === "running")) {
    s.status = "pausing";
    s.pending = { outcome: "paused", endCode: "paused" };
    stateFrame(s, fx, ev);
    fx.push({ run: { step: "pauseAtBoundary", ...ids(s) } });
  } else if (mode === "pause" && s.status === "preparing") toStopping(s, fx, ev, { outcome: "paused", endCode: "paused" }); // no tool boundary to wait for
}

const LIMITS = {
  ceiling: { outcome: "timed_out", endCode: "time-limit" },
  stall: { outcome: "timed_out", endCode: "stalled" },
  tokens: { outcome: "stopped", endCode: "token-limit" },
  usd: { outcome: "stopped", endCode: "usd-limit" },
};
const DEFAULT_CODE = { done: "completed", failed: "agent-failed", blocked: "question" };
/** What each status owes after the daemon restarted while the engine kept running. */
const RESUME_STEP = { preparing: "prepare", launching: "launch", running: "observe", pausing: "pauseAtBoundary", stopping: "abort", finishing: "finish" };

function engineLost(s, fx, ev) {
  if (s.status === "launching" || s.status === "running") toFinishing(s, fx, ev, { outcome: "failed", endCode: "engine-lost", endReason: "cut off" });
  else if (s.status === "stopping" || s.status === "pausing") toFinishing(s, fx, ev, s.pending);
  // accepted, preparing: the engine had no part in it yet; finishing and later: it is no longer needed
}

function onCmd(s, fx, ev) {
  switch (ev.name) {
    case "prepared":
      if (s.status !== "preparing") return;
      s.status = "launching";
      stateFrame(s, fx, ev);
      fx.push({ run: { step: "launch", ...ids(s) } });
      return;
    case "launched":
      if (s.status !== "launching") return;
      s.status = "running";
      stateFrame(s, fx, ev);
      return;
    case "outcome":
      // The turn ended and nothing it started still runs (or preparation / launch failed): the daemon decided the task is over.
      if (!["preparing", "launching", "running", "pausing"].includes(s.status)) return;
      toFinishing(s, fx, ev, { outcome: ev.outcome, endCode: ev.endCode ?? DEFAULT_CODE[ev.outcome], endReason: ev.endReason ?? null, resultText: ev.resultText ?? "", ...(ev.stoppedCommands ? { stoppedCommands: ev.stoppedCommands } : {}) });
      return;
    case "limit":
      if (!LIMITS[ev.which] || !["preparing", "launching", "running", "pausing"].includes(s.status)) return;
      toStopping(s, fx, ev, { ...(s.status === "pausing" ? s.pending : LIMITS[ev.which]), endReason: `limit:${ev.which}` });
      return;
    case "aborted":
    case "boundary":
      if (s.status !== (ev.name === "aborted" ? "stopping" : "pausing")) return;
      toFinishing(s, fx, ev, { ...s.pending, resultText: ev.resultText ?? "", ...(ev.stoppedCommands ? { stoppedCommands: ev.stoppedCommands } : {}) });
      return;
    case "opencodeLost":
      engineLost(s, fx, ev);
      return;
    case "recover":
      if (ev.engine === "lost") engineLost(s, fx, ev);
      if (s.status === "retained") setTimer(s, fx, "gc", JOB_RETAIN_MS);
      // (a lost engine moved a running job to finishing, which already asked for its step)
      if (RESUME_STEP[s.status] && !fx.some((e) => e.run)) fx.push({ run: { step: RESUME_STEP[s.status], ...ids(s) } });
      return;
    case "finished":
      if (s.status !== "finishing") return;
      report(s, fx, ev, {
        ...s.pending,
        resultText: ev.resultText ?? s.pending.resultText,
        git: ev.git,
        complete: ev.complete,
        machine: ev.machine,
      });
      return;
    case "journaled":
      if (ev.frameType === "job.result" && s.status === "reported") s.resultSeq = ev.seq;
      return;
    case "ack":
      if (s.status === "reported" && s.resultSeq !== null && ev.ack >= s.resultSeq) {
        s.status = "retained";
        setTimer(s, fx, "gc", JOB_RETAIN_MS);
      }
      return;
    default:
      fx.push(log("warn", `job ${jobKey(s)}: unknown cmd ${ev.name}`));
  }
}

function onTimer(s, fx, ev) {
  if (!s.timers.includes(ev.name)) return;
  s.timers = s.timers.filter((t) => t !== ev.name);
  if (ev.name === "start" && s.status === "accepted") discard(s, fx, "no start after welcome");
  else if (ev.name === "gc" && s.status === "retained") {
    s.status = "gone";
    s.result = null;
  }
}

/** @param {ReturnType<typeof initialJob>} state */
export const reduceJob = (state, event) => reduceWith({ frame: onFrame, cmd: onCmd, timer: onTimer, tick: () => {} }, `job ${jobKey(state)}`, state, event);
