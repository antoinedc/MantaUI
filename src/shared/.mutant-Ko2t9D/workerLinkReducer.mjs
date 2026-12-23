// Coordinator's view of one worker. Appendix B, "Worker".
//
//   creating → booting → online ↔ idle → pausing → paused → waking → online
//   online|idle ─45 s silence→ unreachable ─hello→ online
//   unreachable ─24 h (task VMs: ceiling + 30 min)→ lost
//   any ─revoke→ revoked
//
// Pure. `tick` events carry `now`; frames and timers may carry `now` too (the only clock).
// Effects beyond the common set:
//   { workerEvent: { name: "online"|"idle"|"unreachable"|"lost"|"revoked", workerId } }
//        the gateway turns these into run/conversation commands (workerUnreachable, workerGone, …)
//   { close: { code, reason } }   close the socket
// The `welcome` itself is built by the gateway (it needs ack, desired build and reconcile list).

import { CLOSE, LOST_AFTER_MS, TIMERS, WAKE_TIMEOUT_MS } from "./constants.mjs";
import { draft } from "./frames.mjs";

export function initialWorker({ workerId, kind, status = "creating", lostAfterMs = LOST_AFTER_MS }) {
  return {
    workerId,
    kind,
    status,
    lastFrameAt: null,
    lastPingAt: null,
    unreachableSince: null,
    lostAfterMs,
    capacity: null,
    build: null,
    timers: [],
  };
}

const log = (level, msg) => ({ log: { level, msg } });
const evt = (s, name) => ({ workerEvent: { name, workerId: s.workerId } });
const LIVE = ["online", "idle"];

function setTimer(s, fx, name, ms) {
  if (!s.timers.includes(name)) s.timers.push(name);
  fx.push({ setTimer: { name, ms } });
}
function clearTimer(s, fx, name) {
  if (!s.timers.includes(name)) return;
  s.timers = s.timers.filter((t) => t !== name);
  fx.push({ clearTimer: name });
}

function goUnreachable(s, fx, now) {
  s.status = "unreachable";
  s.unreachableSince = now;
  fx.push(evt(s, "unreachable"));
}

function onFrame(s, fx, ev) {
  const f = ev.frame;
  const now = typeof ev.now === "number" ? ev.now : s.lastFrameAt;
  if (s.status === "lost" && f.type !== "hello") return;
  if (s.status === "revoked") {
    // I5: a revoked credential gets nothing but a refusal.
    if (f.type === "hello") {
      fx.push({ send: draft("refuse", { reason: "revoked" }) });
      fx.push({ close: { code: CLOSE.refused, reason: "revoked" } });
    }
    return;
  }
  if (f.type === "hello") {
    if (f.body.workerId !== s.workerId) {
      fx.push({ send: draft("refuse", { reason: "unknown" }) });
      fx.push({ close: { code: CLOSE.refused, reason: "unknown" } });
      return;
    }
    clearTimer(s, fx, "wake");
    s.status = "online";
    s.unreachableSince = null;
    s.lastFrameAt = now;
    s.capacity = f.body.capacity;
    s.build = f.body.build;
    fx.push(evt(s, "online"));
    return;
  }
  if (!LIVE.includes(s.status) && s.status !== "pausing") {
    fx.push(log("warn", `worker ${s.workerId}: ${f.type} in ${s.status} before hello, ignored`));
    return;
  }
  s.lastFrameAt = now;
  switch (f.type) {
    case "ping":
      fx.push({ send: draft("pong", f.body.t === undefined ? {} : { t: f.body.t }) });
      return;
    case "worker.idle":
      if (s.status === "online") {
        s.status = "idle"; // stored; v1 takes no action on it
        fx.push(evt(s, "idle"));
      }
      return;
    case "pong":
      return;
    default:
      if (s.status === "idle") s.status = "online"; // any other traffic means it is working or wants work
  }
}

function onCmd(s, fx, ev) {
  switch (ev.name) {
    case "created":
      if (s.status === "creating") s.status = "booting";
      return;
    case "assigned":
      if (s.status === "idle") s.status = "online";
      return;
    case "pause":
      if (LIVE.includes(s.status)) s.status = "pausing";
      return;
    case "paused":
      if (s.status === "pausing") s.status = "paused";
      return;
    case "wake":
      if (s.status !== "paused") return void fx.push(log("warn", `worker ${s.workerId}: wake in ${s.status}`));
      s.status = "waking";
      setTimer(s, fx, "wake", WAKE_TIMEOUT_MS);
      return;
    case "gone":
      // the machine's provider says it no longer exists: no reason to wait for it (R1 D7)
      if (s.status === "revoked" || s.status === "lost") return;
      s.status = "lost";
      s.timers = [];
      fx.push({ ...evt(s, "lost"), reason: ev.reason });
      return;
    case "restore":
      // the coordinator restarted: no socket survived, and its silence starts now
      s.lastFrameAt = null;
      s.lastPingAt = null;
      return;
    case "revoke":
      if (s.status === "revoked") return;
      s.status = "revoked";
      s.timers = [];
      fx.push({ send: draft("revoke", ev.reason ? { reason: ev.reason } : {}) });
      fx.push(evt(s, "revoked"));
      return;
    default:
      fx.push(log("warn", `worker ${s.workerId}: unknown cmd ${ev.name}`));
  }
}

function onTick(s, fx, ev) {
  const now = ev.now;
  if (LIVE.includes(s.status)) {
    if (s.lastFrameAt === null) s.lastFrameAt = now;
    const silent = now - s.lastFrameAt;
    if (silent >= TIMERS.deadAfterMs) return void goUnreachable(s, fx, now);
    if (silent >= TIMERS.heartbeatMs && (s.lastPingAt === null || now - s.lastPingAt >= TIMERS.heartbeatMs)) {
      s.lastPingAt = now;
      fx.push({ send: draft("ping", { t: now }) });
    }
  } else if (s.status === "unreachable") {
    if (s.unreachableSince === null) s.unreachableSince = now; // entered without a clock reading
    else if (now - s.unreachableSince >= s.lostAfterMs) {
      s.status = "lost";
      fx.push(evt(s, "lost"));
    }
  }
}

/** @param {ReturnType<typeof initialWorker>} state */
export function reduceWorker(state, event) {
  const s = { ...state, timers: [...state.timers] };
  const fx = [];
  if (event.kind === "frame") onFrame(s, fx, event);
  else if (event.kind === "cmd") onCmd(s, fx, event);
  else if (event.kind === "tick") onTick(s, fx, event);
  else if (event.kind === "timer") {
    if (s.timers.includes(event.name)) {
      s.timers = s.timers.filter((t) => t !== event.name);
      if (event.name === "wake" && s.status === "waking") goUnreachable(s, fx, event.now ?? null);
    }
  } else fx.push(log("warn", `worker ${s.workerId}: unknown event kind ${event.kind}`));
  return { state: s, effects: fx };
}
