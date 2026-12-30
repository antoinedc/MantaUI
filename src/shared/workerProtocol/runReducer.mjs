// Coordinator run machine for one (jobId, attempt). Appendix B, "Coordinator run".
//
//   queued ─offer→ offered(w,e) ─accept(e)→ assigned [start] ─job.state(running)→ running
//   offered ─decline | 30 s | w gone→ queued (epoch+1)
//   assigned|running ─job.result(e)→ terminal [one deliverResult]
//   assigned|running ─unreachable > remaining ceiling + 30 min→ terminal(failed "machine unreachable")
//   assigned|running ─stop/pause→ same + cancelRequested [job.cancel until result]
//   any ─frame with epoch < current→ ignore, send job.cancel
//   terminal ─late result→ storeLate only
//   queued ─wake→ waking ─offer→ offered | ─5 min→ queued
//
// `state.holders` remembers which worker each epoch was offered to. A frame counts only from the holder of its epoch: a worker can never
// report on, end or even disturb a task it was not given (R1 D6).
//
// Pure: state in, event in, { state, effects } out. State is JSON-serialisable.
//
// `state.epoch` is the epoch the NEXT or CURRENT offer uses. Leaving `offered` for `queued`
// bumps it at once, so a late accept of the old offer is stale the moment the offer lapses.
//
// Frames emitted are drafts (see frames.mjs `draft`): the sender stamps id and ack.

import { TIMERS, UNREACHABLE_GRACE_MS, WAKE_TIMEOUT_MS } from "./constants.mjs";
import { clearTimer, log, setTimer } from "./effects.mjs";
import { draft } from "./frames.mjs";

/** @typedef {"queued"|"waking"|"offered"|"assigned"|"running"|"terminal"} RunStatus */

export function initialRun({ jobId, attempt }) {
  return {
    jobId,
    attempt,
    status: "queued",
    epoch: 1,
    workerId: null,
    params: null,
    cancelRequested: null,
    holders: {},
    usageSeq: 0, // highest usage booked: frames arrive in order, so everything up to it is booked
    timers: [],
    unreachable: false,
    lastActivityAt: null,
    lastProgressAt: null,
    outcome: null,
    resultDelivered: false,
    lateReports: 0,
  };
}

const idsOf = (s, epoch = s.epoch) => ({ jobId: s.jobId, attempt: s.attempt, epoch });
const at = (ev) => (typeof ev.now === "number" ? ev.now : null);

function clearAllTimers(s, fx) {
  for (const t of [...s.timers]) clearTimer(s, fx, t);
}

function cancelFrame(s, epoch, mode, reason) {
  return { send: draft("job.cancel", { ...idsOf(s, epoch), mode, reason }) };
}

function bookUsage(s, fx, b) {
  if (b.usageSeq <= s.usageSeq) return;
  s.usageSeq = b.usageSeq;
  fx.push({
    bookUsage: {
      jobId: s.jobId,
      attempt: s.attempt,
      epoch: b.epoch,
      workerId: s.workerId,
      usageSeq: b.usageSeq,
      model: b.model,
      tokens: b.tokens,
      usd: b.usd ?? null,
    },
  });
}

/** Move to terminal and deliver the one result of this attempt. */
function finish(s, fx, { outcome, endCode, endReason = null, resultText = "", git = null, at: when = null, synthetic = false, complete = !synthetic, stoppedCommands = [], machine }) {
  clearAllTimers(s, fx);
  s.status = "terminal";
  s.outcome = outcome;
  s.unreachable = false;
  if (s.resultDelivered) throw new Error(`runReducer invariant: second result for ${s.jobId}#${s.attempt}`);
  s.resultDelivered = true;
  fx.push({
    deliverResult: {
      jobId: s.jobId,
      attempt: s.attempt,
      epoch: s.epoch,
      workerId: s.workerId,
      outcome,
      endCode,
      endReason,
      resultText,
      git,
      at: when,
      synthetic, // made by the coordinator: the worker never said how it ended
      complete,
      ...(machine ? { machine } : {}),
      stoppedCommands,
    },
  });
}

function backToQueued(s, fx, { withdraw }) {
  clearTimer(s, fx, "offer");
  clearTimer(s, fx, "wake");
  if (withdraw && s.status === "offered") fx.push({ send: draft("withdraw", idsOf(s)) });
  if (s.status === "offered") s.epoch += 1; // the lapsed offer's epoch is now stale
  s.status = "queued";
  s.workerId = null;
}

function onFrame(s, fx, ev) {
  const f = ev.frame;
  const b = f.body ?? {};
  const handled = ["accept", "decline", "job.state", "job.progress", "job.usage", "job.result"];
  if (!handled.includes(f.type)) {
    fx.push(log("warn", `run ${s.jobId}#${s.attempt}: unexpected frame ${f.type}`));
    return;
  }
  if (b.jobId !== s.jobId || b.attempt !== s.attempt) {
    fx.push(log("warn", `run ${s.jobId}#${s.attempt}: frame ${f.type} for ${b.jobId}#${b.attempt}`));
    return;
  }

  if (!ev.workerId || s.holders[b.epoch] !== ev.workerId) {
    fx.push(log("error", `run ${s.jobId}#${s.attempt}: ${f.type} for epoch ${b.epoch} from ${ev.workerId}, which never held it`));
    return;
  }

  // A result after the attempt ended is kept as a late report and never delivered.
  if (f.type === "job.result" && s.status === "terminal") {
    s.lateReports += 1;
    fx.push({ storeLate: { ...b, workerId: ev.workerId ?? null } });
    return;
  }

  if (b.epoch < s.epoch) {
    fx.push(cancelFrame(s, b.epoch, "stop", "stale epoch"));
    fx.push(log("info", `run ${s.jobId}#${s.attempt}: ignored ${f.type} for stale epoch ${b.epoch} (current ${s.epoch})`));
    return;
  }

  switch (s.status) {
    case "terminal":
      if (f.type === "job.usage") bookUsage(s, fx, b);
      else if (f.type !== "decline") fx.push(cancelFrame(s, b.epoch, "stop", "run finished"));
      return;
    case "queued":
    case "waking":
      fx.push(log("error", `run ${s.jobId}#${s.attempt}: ${f.type} for epoch ${b.epoch} that was never offered`));
      return;
    case "offered":
      if (f.type === "accept") {
        clearTimer(s, fx, "offer");
        s.status = "assigned";
        fx.push({ send: draft("start", idsOf(s)) });
      } else if (f.type === "decline") {
        backToQueued(s, fx, { withdraw: false });
      } else {
        fx.push(log("warn", `run ${s.jobId}#${s.attempt}: ${f.type} before accept`));
      }
      return;
    default: // assigned | running
      switch (f.type) {
        case "accept":
        case "decline":
          return;
        case "job.state":
          if (b.state === "running" && s.status === "assigned") s.status = "running";
          s.lastActivityAt = Math.max(s.lastActivityAt ?? 0, b.at);
          return;
        case "job.progress":
          if (s.lastProgressAt === null || b.at >= s.lastProgressAt) {
            s.lastProgressAt = b.at;
            s.lastActivityAt = Math.max(s.lastActivityAt ?? 0, b.lastActivityAt);
            fx.push({ progress: b });
          }
          return;
        case "job.usage":
          bookUsage(s, fx, b);
          return;
        case "job.result":
          finish(s, fx, { outcome: b.outcome, endCode: b.endCode, endReason: b.endReason ?? null, resultText: b.resultText, git: b.git, at: b.at, complete: b.complete ?? true, stoppedCommands: b.stoppedCommands ?? [], ...(b.machine ? { machine: b.machine } : {}) });
          return;
      }
  }
}

function onCmd(s, fx, ev) {
  switch (ev.name) {
    case "wake":
      if (s.status !== "queued") return void fx.push(log("warn", `run ${s.jobId}: wake in ${s.status}`));
      s.status = "waking";
      s.workerId = ev.workerId;
      setTimer(s, fx, "wake", WAKE_TIMEOUT_MS);
      return;
    case "offer":
      if (s.status !== "queued" && s.status !== "waking") return void fx.push(log("warn", `run ${s.jobId}: offer in ${s.status}`));
      clearTimer(s, fx, "wake");
      s.status = "offered";
      s.workerId = ev.workerId;
      s.holders = { ...s.holders, [s.epoch]: ev.workerId };
      s.params = ev.params;
      fx.push({ send: draft("offer", { ...idsOf(s), params: ev.params }) });
      setTimer(s, fx, "offer", TIMERS.offerTimeoutMs);
      return;
    case "stop":
    case "pause": {
      const mode = ev.name;
      const outcome = mode === "stop" ? "stopped" : "paused";
      if (s.status === "terminal") return;
      if (s.status === "queued" || s.status === "waking") {
        finish(s, fx, { outcome, endCode: "cancelled-before-start", endReason: `${mode} before start`, at: at(ev), synthetic: true });
      } else if (s.status === "offered") {
        fx.push({ send: draft("withdraw", idsOf(s)) });
        finish(s, fx, { outcome, endCode: "cancelled-before-start", endReason: `${mode} before start`, at: at(ev), synthetic: true });
      } else if (s.cancelRequested !== "stop" && s.cancelRequested !== mode) {
        s.cancelRequested = mode;
        fx.push(cancelFrame(s, s.epoch, mode, "requested"));
      }
      return;
    }
    case "workerGone":
    case "workerUnreachable":
      if (s.status === "offered" || s.status === "waking") {
        backToQueued(s, fx, { withdraw: false });
      } else if (s.status === "assigned" || s.status === "running") {
        if (ev.name === "workerGone") {
          // A stop or pause the user asked for is what they get, also when the machine went before it could answer.
          const asked = { stop: "stopped", pause: "paused" }[s.cancelRequested];
          finish(s, fx, { outcome: asked ?? "failed", endCode: ev.reason === "revoked" ? "worker-revoked" : "machine-lost", endReason: `worker ${ev.reason ?? "lost"}`, at: at(ev), synthetic: true });
        } else {
          s.unreachable = true;
          s.unreachableMs = (ev.remainingCeilingMs ?? 0) + UNREACHABLE_GRACE_MS;
          setTimer(s, fx, "unreachable", s.unreachableMs);
        }
      }
      return;
    case "machineLost":
      // its machine was given up for good (the core's `giveUp`): also a run no worker has taken yet must end, for nothing else will run it
      if (s.status !== "terminal") finish(s, fx, { outcome: "failed", endCode: "machine-lost", endReason: ev.reason, at: at(ev), synthetic: true });
      return;
    case "workerReachable":
      s.unreachable = false;
      clearTimer(s, fx, "unreachable");
      return;
    case "restore":
      // The coordinator restarted: timers lived in memory. Each starts over in full, so a restart can only make it more patient.
      for (const name of s.timers) {
        fx.push({ setTimer: { name, ms: name === "offer" ? TIMERS.offerTimeoutMs : name === "wake" ? WAKE_TIMEOUT_MS : (s.unreachableMs ?? UNREACHABLE_GRACE_MS) } });
      }
      return;
    case "resync":
      // The worker said hello and got its welcome: re-send commands from desired state.
      if (s.status === "offered") fx.push({ send: draft("offer", { ...idsOf(s), params: s.params }) });
      if (s.status === "assigned") fx.push({ send: draft("start", idsOf(s)) });
      if ((s.status === "assigned" || s.status === "running") && s.cancelRequested) {
        fx.push(cancelFrame(s, s.epoch, s.cancelRequested, "requested"));
      }
      return;
    case "helloReport":
      // `reported` is what the worker's hello.runs said about this run, or null.
      if (ev.reported) return;
      if (s.status === "running") {
        finish(s, fx, { outcome: "failed", endCode: "worker-forgot", endReason: "job lost on worker", at: at(ev), synthetic: true });
      } else if (s.status === "assigned") {
        // Never reached running and the worker has no record of it: safe to offer again.
        clearAllTimers(s, fx);
        s.epoch += 1; // frames of the lost assignment are stale from now on
        s.status = "queued";
        s.workerId = null;
        fx.push(log("warn", `run ${s.jobId}#${s.attempt}: worker has no record of assigned run, re-queued`));
      }
      return;
    default:
      fx.push(log("warn", `run ${s.jobId}: unknown cmd ${ev.name}`));
  }
}

/** A line of `git.uncommitted.paths` that counts commits of another branch or stash entries (`stranded` in the worker's git.mjs), not a file. */
export const isStranded = (path) => /^\d+ (commits? on (branch |a detached HEAD$)|stash (entry|entries)$)/.test(path);

/** What the saver found it can't save (files, submodules), whether or not the box then took the save (an older worker says it in `kept`). */
export const leftOut = (git) => git?.kept?.left ?? git?.left;

/** `git.uncommitted` with each path once (`git rm --cached` lists one twice) and the commits of other branches apart from the files. */
export function uncommittedFiles(git) {
  const paths = git?.uncommitted?.paths ?? [];
  const once = [...new Set(paths)];
  const stranded = once.filter(isStranded);
  return { count: (git?.uncommitted?.count ?? 0) - (paths.length - once.length) - stranded.length, files: once.filter((p) => !isStranded(p)), stranded };
}

/**
 * Does the box hold every file the task left in no commit? A `git.kept` is one the box confirmed (the gateway drops any other claim),
 * whole when nothing was left out. Not when commits of other branches are in no delivery, or the task's branch could not be read.
 */
const filesSaved = (git) => Boolean(git.kept?.sha && !leftOut(git) && git.uncommitted && (git.delivered || git.headSha) && !git.uncommitted.paths?.some(isStranded));

/** The folder was opened on the task's branch, and at the end that branch could not be read: what was on it is not known. */
export const branchUnread = (git) => Boolean(git.branch && !git.delivered && !git.headSha);

/**
 * Is there work on the machine that exists nowhere else? Commits the coordinator doesn't have (also when a save carries them: nothing can
 * start from those yet), files the box has no save of, or nobody could look. Such a machine is kept, never deleted with the others, and
 * nothing is ever committed for the agent (D16).
 */
export const workLeftOn = (git) =>
  !git || (git.commits > 0 && !git.delivered) || branchUnread(git) || Boolean(leftOut(git)) || (git.uncommitted?.count !== 0 && !filesSaved(git));

function onTimer(s, fx, ev) {
  if (!s.timers.includes(ev.name)) return; // stale timer, already cleared
  s.timers = s.timers.filter((t) => t !== ev.name);
  if (ev.name === "offer" && s.status === "offered") {
    backToQueued(s, fx, { withdraw: true });
  } else if (ev.name === "wake" && s.status === "waking") {
    s.status = "queued";
    s.workerId = null;
    fx.push(log("warn", `run ${s.jobId}#${s.attempt}: worker did not come up in time, back to queued`));
  } else if (ev.name === "unreachable" && (s.status === "assigned" || s.status === "running")) {
    finish(s, fx, { outcome: "failed", endCode: "machine-lost", endReason: "machine unreachable", at: at(ev), synthetic: true });
  }
}

/**
 * @param {ReturnType<typeof initialRun>} state
 * @param {{kind:"frame",frame:any,workerId?:string,now?:number}|{kind:"timer",name:string,now?:number}|{kind:"cmd",name:string,[k:string]:any}|{kind:"tick",now:number}} event
 */
export function reduceRun(state, event) {
  const s = { ...state, timers: [...state.timers] };
  const fx = [];
  switch (event.kind) {
    case "frame":
      onFrame(s, fx, event);
      break;
    case "cmd":
      onCmd(s, fx, event);
      break;
    case "timer":
      onTimer(s, fx, event);
      break;
    case "tick":
      break;
    default:
      fx.push(log("warn", `run ${s.jobId}: unknown event kind ${event.kind}`));
  }
  return { state: s, effects: fx };
}

/**
 * What `welcome.reconcile` should say about one run the worker listed in `hello.runs`.
 * @param {ReturnType<typeof initialRun>} run
 * @param {{epoch:number,state:string}} reported
 * "report": it ended and forgot nothing, but this store never got the result (it was restored from an older copy, or lost its last
 * writes in a power cut): the worker sends the result again.
 * @returns {"continue"|"start"|"cancel"|"withdraw"|"report"}
 */
export function reconcileAction(run, reported) {
  const pendingResult = reported.state === "reported" || reported.state === "retained";
  if (run.status === "terminal") return pendingResult ? "continue" : "cancel";
  if (reported.epoch < run.epoch) return pendingResult ? "continue" : reported.state === "accepted" ? "withdraw" : "cancel";
  if (reported.epoch > run.epoch) return "cancel";
  if (reported.state === "retained") return "report";
  if (run.status === "assigned" && reported.state === "accepted") return "start";
  if (run.status === "offered" || run.status === "assigned" || run.status === "running") return "continue";
  return "cancel";
}
