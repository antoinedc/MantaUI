// The coordinator's side of every worker link: what a frame may do, in which order, and what is stored before anything is answered.
//
//   may this worker say this? → seq applied once → reducers + store in ONE transaction → send → tell the host
//
// The ack a worker trims its journal by is only ever read from the store after the transaction, so nothing is acknowledged that a crash
// could lose. The host (today's server) provides:
//   transmit(workerId, frame) · close(workerId, code, reason)
//   host.pick(workerId, free)      → keys of queued runs this worker may be offered now
//   host.onResult({ key, ...result })   deliver to the parent; a promise. Repeated until it resolves, so it must be idempotent by key
//   host.callTool({ workerId, runKey, convId, method, path, payload }) → { status, body }   the allowlist is the host's
//   host.onWorker(name, workerId) · onRun(key, status) · onPart(body) · onStatus(body) · onAsk(body) · onProgress(key, body) · onEvent(body)
import { ACK_AFTER_FRAMES, ACK_AFTER_MS, CLOSE, PROTOCOL, TIMERS } from "./constants.mjs";
import { createAckTracker } from "./ackTracker.mjs";
import { admitCall, finishCall } from "./callLedger.mjs";
import { initialConv, reduceConv } from "./conversationReducer.mjs";
import { draft, isDurableType, stamp, validate } from "./frames.mjs";
import { createUlid } from "./ids.mjs";
import { initialRun, reconcileAction, reduceRun } from "./runReducer.mjs";
import { checkHello } from "./version.mjs";
import { initialWorker, reduceWorker } from "./workerLinkReducer.mjs";

export const runKey = ({ jobId, attempt }) => `${jobId}:${attempt}`;
const CALL_KEEP_MS = 600000;
const RESULT_RETRY_MS = 5000;
const RUN_FRAMES = ["accept", "decline", "job.state", "job.progress", "job.usage", "job.result"];
const CONV_FRAMES = ["conv.part", "conv.status", "conv.ask"];

export function createCoordinatorCore({ store, transmit, close, host, accept, desired, kinds, setTimer, clearTimer, now = Date.now, ulid = createUlid({ now }), log = () => {} }) {
  /** @type {Map<string, {tracker:any, connected:boolean, welcomed:boolean, applied:number, waiters:Map<string,(b:any)=>void>}>} */
  const links = new Map();
  const running = new Map(); // callId → promise of a tool call in this process
  const link = (id) => {
    if (!links.has(id)) links.set(id, { tracker: createAckTracker(store.getWorker(id)?.applied ?? 0), connected: false, welcomed: false, applied: 0, waiters: new Map() });
    return links.get(id);
  };

  // ---- one unit of work: a transaction, then its effects ----
  let tx = null;
  function unit(fn) {
    if (tx) return fn(tx);
    const t = { out: [], after: [] };
    tx = t;
    let value;
    try {
      value = store.tx(() => fn(t));
    } finally {
      tx = null;
    }
    for (const o of t.out) sendNow(o.workerId, o.d, o.extra);
    for (const f of t.after) f();
    return value;
  }
  const send = (t, workerId, d, extra) => t.out.push({ workerId, d, extra });

  function sendNow(workerId, d, extra = {}) {
    const l = links.get(workerId);
    if (!l?.connected) return false;
    if (!l.welcomed && !["welcome", "refuse", "revoke", "pong"].includes(d.type)) return false; // re-sent from desired state after the welcome
    const v = validate(extra.re ? { ...d, re: extra.re } : d, { draft: true }); // an answer has its own shape
    if (!v.ok) throw new TypeError(`coordinator: ${v.error}`);
    l.applied = 0;
    clearTimer(`ack/${workerId}`);
    transmit(workerId, stamp(d, { id: ulid(), ack: l.tracker.ack(), ...extra }));
    return true;
  }

  // ---- reducers over the store ----
  function onRun(t, key, event) {
    const row = store.getRun(key);
    if (!row) return;
    const { state, effects } = reduceRun(row.run, { now: now(), ...event });
    const next = { ...row, run: state, workerId: state.workerId ?? row.workerId };
    if (state.status === "assigned" && row.run.status !== "assigned") next.startedAt = now();
    store.putRun(next);
    const to = state.workerId ?? row.run.workerId;
    for (const e of effects) {
      if (e.send) send(t, e.send.type === "job.cancel" ? (state.holders[e.send.body.epoch] ?? to) : to, e.send);
      else if (e.setTimer) t.after.push(() => setTimer(`run/${key}/${e.setTimer.name}`, e.setTimer.ms, () => unit((u) => onRun(u, key, { kind: "timer", name: e.setTimer.name }))));
      else if (e.clearTimer) t.after.push(() => clearTimer(`run/${key}/${e.clearTimer}`));
      else if (e.deliverResult) {
        store.putResult(key, e.deliverResult);
        t.after.push(() => deliver(key));
      } else if (e.bookUsage) store.putUsage(e.bookUsage);
      else if (e.storeLate) store.putLate({ key, ...e.storeLate });
      else if (e.progress) t.after.push(() => host.onProgress?.(key, e.progress));
      else if (e.log) log(e.log.level, e.log.msg);
    }
    if (state.status !== row.run.status) {
      // the task's conversation lives where the task runs
      if (state.status === "assigned") onConv(t, row.convId, { kind: "cmd", name: "rehome", workerId: state.workerId });
      else if (state.status === "queued" || state.status === "terminal") onConv(t, row.convId, { kind: "cmd", name: "workerLost" });
      t.after.push(() => host.onRun?.(key, state.status));
    }
  }

  function onConv(t, id, event) {
    const row = store.getConv(id);
    if (!row) return;
    const { state, effects } = reduceConv(row.conv, event);
    store.putConv({ ...row, conv: state });
    for (const e of effects) {
      if (e.send) {
        if (row.runKey && e.send.type === "conv.open") continue; // a task's conversation is opened by its offer
        send(t, state.workerId, e.send);
      } else if (e.log) log(e.log.level, e.log.msg);
    }
  }

  function onLink(t, workerId, event) {
    const row = store.getWorker(workerId);
    if (!row) return;
    const link = memory.get(workerId) ?? row.link;
    const { state, effects } = reduceWorker(link, { now: now(), ...event });
    // (the time of the last frame alone is not worth a write per frame: it starts over with the process anyway)
    memory.set(workerId, state);
    if (state.status !== link.status || event.name === "restore") store.putWorker({ ...row, link: state });
    for (const e of effects) {
      if (e.send) send(t, workerId, e.send);
      else if (e.close) t.after.push(() => drop(workerId, e.close.code, e.close.reason));
      else if (e.workerEvent) workerEvent(t, workerId, e.workerEvent.name, e.reason);
      else if (e.log) log(e.log.level, e.log.msg);
    }
  }
  /** Link states with their clocks, newer than the store's. */
  const memory = new Map();

  function workerEvent(t, workerId, name, reason) {
    if (name === "unreachable") t.after.push(() => drop(workerId, 1001, "silent"));
    for (const r of store.runsOf(workerId)) {
      if (name === "online") onRun(t, r.key, { kind: "cmd", name: "workerReachable" });
      else if (name === "unreachable") onRun(t, r.key, { kind: "cmd", name: "workerUnreachable", remainingCeilingMs: Math.max(0, (r.startedAt ?? now()) + r.params.limits.ceilingMs - now()) });
      else if (name === "lost" || name === "revoked") onRun(t, r.key, { kind: "cmd", name: "workerGone", reason: name === "revoked" ? "revoked" : (reason ?? "lost") });
    }
    if (name === "lost" || name === "revoked") {
      for (const c of store.convsOf(workerId)) onConv(t, c.id, { kind: "cmd", name: "workerLost" });
      t.after.push(() => drop(workerId, CLOSE.refused, name));
    }
    t.after.push(() => host.onWorker?.(name, workerId));
  }

  function drop(workerId, code, reason) {
    const l = links.get(workerId);
    if (!l) return;
    l.connected = l.welcomed = false;
    for (const w of l.waiters.values()) w({ error: "unreachable" });
    l.waiters.clear();
    close(workerId, code, reason);
  }

  // ---- results to the parent ----
  const delivering = new Set();
  function deliver(key) {
    if (delivering.has(key)) return;
    const r = store.undelivered().find((x) => x.key === key);
    if (!r) return;
    delivering.add(key);
    Promise.resolve()
      .then(() => host.onResult({ key, ...r.row }))
      .then(
        () => {
          delivering.delete(key);
          store.tx(() => store.markDelivered(key));
        },
        (e) => {
          delivering.delete(key);
          log("warn", `run ${key}: its result was not taken (${e?.message ?? e}), tried again`);
          setTimer(`deliver/${key}`, RESULT_RETRY_MS, () => deliver(key));
        },
      );
  }

  // ---- frames ----
  function hello(workerId, f) {
    const l = link(workerId);
    const b = f.body;
    unit((t) => {
      const v = checkHello(b, { accept, protocol: PROTOCOL });
      const refuse = (reason, code) => {
        send(t, workerId, draft("refuse", { reason }));
        t.after.push(() => drop(workerId, code, reason));
      };
      if (!kinds.includes(b.kind)) return refuse("unknown", CLOSE.refused);
      if (!v.ok) return refuse("version", v.close);
      onLink(t, workerId, { kind: "frame", frame: f });
      if (memory.get(workerId)?.status !== "online") return;
      // The worker trimmed frames we no longer have: this store was restored from an older copy. Go on from there and read the rest again.
      const lost = b.lastAck > l.tracker.ack();
      if (lost) {
        log("error", `worker ${workerId}: the store is behind (${l.tracker.ack()} < ${b.lastAck}), reading its conversations again`);
        l.tracker = createAckTracker(b.lastAck);
      }
      store.putWorker({ ...store.getWorker(workerId), applied: l.tracker.ack(), records: b.opencode.records, build: b.build });
      const mine = (r) => {
        const row = store.getRun(runKey(r));
        return row && row.run.holders[r.epoch] === workerId ? row : null;
      };
      for (const row of store.runsOf(workerId)) {
        const reported = b.runs.find((r) => runKey(r) === row.key && r.epoch === row.run.epoch) ?? null;
        onRun(t, row.key, { kind: "cmd", name: "helloReport", reported });
      }
      const reconcile = b.runs.map((r) => ({ jobId: r.jobId, attempt: r.attempt, epoch: r.epoch, action: mine(r) ? reconcileAction(store.getRun(runKey(r)).run, r) : "cancel" }));
      l.welcomed = true;
      t.out.unshift({ workerId, d: draft("welcome", { ack: l.tracker.ack(), serverTime: now(), desired, accept, timers: { heartbeatMs: TIMERS.heartbeatMs, deadAfterMs: TIMERS.deadAfterMs, idleAfterMs: TIMERS.idleAfterMs }, reconcile }) });
      for (const row of store.runsOf(workerId)) onRun(t, row.key, { kind: "cmd", name: "resync" });
      for (const c of store.convsOf(workerId)) {
        onConv(t, c.id, { kind: "cmd", name: "resync" });
        if (lost) send(t, workerId, draft("conv.resync", { convId: c.id }));
      }
    });
  }

  /** A worker may speak only about what it was given. Unknown to this store: ignored (a restored store). Someone else's: `foreign`. */
  function standing(workerId, f) {
    const b = f.body;
    if (RUN_FRAMES.includes(f.type)) {
      const row = store.getRun(runKey(b));
      return !row ? "unknown" : Object.values(row.run.holders).includes(workerId) ? "ok" : "foreign";
    }
    if (CONV_FRAMES.includes(f.type) || f.type === "conv.event" || f.type === "tool.call") {
      const row = store.getConv(b.convId);
      return !row ? "unknown" : row.conv.holders.includes(workerId) ? "ok" : "foreign";
    }
    return "ok";
  }

  function onFrame(workerId, f) {
    const l = link(workerId);
    if (!l.connected) return;
    if (f.type === "hello") return hello(workerId, f);
    if (!l.welcomed) return drop(workerId, CLOSE.badFrame, "hello first");
    const s = f.re ? "ok" : standing(workerId, f);
    if (s === "foreign") {
      log("error", `worker ${workerId}: ${f.type} about something it was never given; its credential is revoked`);
      unit((t) => onLink(t, workerId, { kind: "cmd", name: "revoke", reason: "foreign" }));
      return;
    }
    if (isDurableType(f.type)) return durable(workerId, l, f, s);
    unit((t) => onLink(t, workerId, { kind: "frame", frame: f }));
    if (f.re) {
      l.waiters.get(f.re)?.(f.body);
      l.waiters.delete(f.re);
    } else if (f.type === "claim") offer(workerId, f.body.free);
    else if (f.type === "conv.event") host.onEvent?.(f.body);
    else if (f.type === "tool.call") toolCall(workerId, l, f, s).catch((e) => log("error", `tool call ${f.body.path}: ${e?.stack ?? e}`));
  }

  function durable(workerId, l, f, s) {
    const verdict = l.tracker.offer(f.seq, f.prev);
    if (verdict === "duplicate") return void ackSoon(workerId, l);
    if (verdict === "gap") return drop(workerId, CLOSE.gap, `gap before ${f.seq}`);
    unit((t) => {
      onLink(t, workerId, { kind: "frame", frame: f });
      const w = store.getWorker(workerId);
      if (s === "ok") {
        const b = f.body;
        const ev = { kind: "frame", frame: f, workerId };
        if (RUN_FRAMES.includes(f.type)) onRun(t, runKey(b), ev);
        else if (CONV_FRAMES.includes(f.type)) {
          if (f.type === "conv.part" && store.putPart(b, { workerId, seq: f.seq, records: w.records })) t.after.push(() => host.onPart?.(b));
          onConv(t, b.convId, ev);
          if (f.type === "conv.status") t.after.push(() => host.onStatus?.(b));
          if (f.type === "conv.ask") t.after.push(() => host.onAsk?.(b));
        }
      } else log("warn", `worker ${workerId}: ${f.type} about something this store doesn't know, skipped`);
      store.putWorker({ ...store.getWorker(workerId), applied: l.tracker.ack() });
    });
    ackSoon(workerId, l);
  }

  function ackSoon(workerId, l) {
    l.applied += 1;
    if (l.applied >= ACK_AFTER_FRAMES) sendNow(workerId, draft("ack", {}));
    else if (l.applied === 1) setTimer(`ack/${workerId}`, ACK_AFTER_MS, () => sendNow(workerId, draft("ack", {})));
  }

  function offer(workerId, free) {
    for (const key of host.pick(workerId, free).slice(0, free)) {
      unit((t) => {
        const row = store.getRun(key);
        if (row?.run.status === "queued" || row?.run.status === "waking") onRun(t, key, { kind: "cmd", name: "offer", workerId, params: row.params });
      });
    }
  }

  async function toolCall(workerId, l, f, standing) {
    const b = f.body;
    const answer = (r) => sendNow(workerId, draft("tool.call", r), { re: f.id });
    if (standing !== "ok") return answer({ error: "not_found" });
    if (l.tracker.ack() < b.afterSeq) return drop(workerId, CLOSE.gap, "a call ahead of its frames"); // comes again after the replay
    const live = running.get(b.callId);
    const v = admitCall(store.getCall(b.callId), { callId: b.callId, convId: b.convId, readOnly: b.method === "GET", live: !!live, now: now() });
    if (v.do === "answer") return answer(v.response);
    if (v.do === "wait") return answer(await live);
    store.tx(() => {
      store.dropCalls(now() - CALL_KEEP_MS);
      store.putCall(v.row);
    });
    const p = Promise.resolve()
      .then(() => host.callTool({ workerId, runKey: store.getConv(b.convId).runKey, convId: b.convId, method: b.method, path: b.path, payload: b.payload }))
      .then((r) => ({ status: r.status, body: r.body ?? null }), (e) => ({ error: "failed", message: String(e?.message ?? e).slice(0, 500) }))
      .then((r) => (Buffer.byteLength(JSON.stringify(r)) > 900 * 1024 ? { error: "too_large" } : r));
    running.set(b.callId, p);
    const r = await p;
    store.tx(() => store.putCall(finishCall(v.row, r)));
    running.delete(b.callId);
    answer(r);
  }

  return {
    /** Once, after the store is open: every timer starts over, every undelivered result goes out again. */
    restore() {
      unit((t) => {
        for (const w of store.workers()) onLink(t, w.id, { kind: "cmd", name: "restore" });
        for (const r of store.liveRuns()) onRun(t, r.key, { kind: "cmd", name: "restore" });
      });
      for (const r of store.undelivered()) deliver(r.key);
    },
    addWorker: ({ id, kind, lostAfterMs, status = "booting" }) => store.tx(() => store.putWorker({ id, link: initialWorker({ workerId: id, kind, status, ...(lostAfterMs ? { lostAfterMs } : {}) }), applied: 0, records: null, build: null })),
    /** The gateway proved the credential and accepted a socket. A second one replaces the first. */
    connected(workerId) {
      const l = link(workerId);
      l.connected = true;
      l.welcomed = false;
      l.applied = 0;
    },
    disconnected(workerId) {
      const l = links.get(workerId);
      if (!l) return;
      l.connected = l.welcomed = false;
      for (const w of l.waiters.values()) w({ error: "unreachable" });
      l.waiters.clear();
    },
    onFrame,
    /** Every second. */
    tick() {
      for (const row of store.workers()) if (["online", "idle", "unreachable"].includes(row.link.status)) unit((t) => onLink(t, row.id, { kind: "tick" }));
    },
    submit({ jobId, attempt, params }) {
      const key = runKey({ jobId, attempt });
      store.tx(() => {
        if (store.getRun(key)) return; // the same submission again
        store.putRun({ key, run: initialRun({ jobId, attempt }), params, convId: params.convId, workerId: null, startedAt: null });
        const prev = store.getConv(params.convId); // a continuation goes on in the same conversation
        if (!prev) store.putConv({ id: params.convId, runKey: key, conv: initialConv({ convId: params.convId, sessionId: params.session.id, projectId: params.projectId, workdir: params.workdir, agent: params.session.agent, model: params.session.model, ruleset: params.session.ruleset, workerId: null }) });
        else store.putConv({ ...prev, runKey: key });
      });
      return key;
    },
    offer: (key, workerId) => unit((t) => onRun(t, key, { kind: "cmd", name: "offer", workerId, params: store.getRun(key).params })),
    /** stop | pause */
    command: (key, name) => unit((t) => onRun(t, key, { kind: "cmd", name })),
    limits(key, limits) {
      const r = store.getRun(key);
      if (!r || !["assigned", "running"].includes(r.run.status)) return false;
      return sendNow(r.run.workerId, draft("job.limits", { jobId: r.run.jobId, attempt: r.run.attempt, epoch: r.run.epoch, limits }));
    },
    openConv: ({ workerId, ...open }) => unit((t) => {
      store.putConv({ id: open.convId, runKey: null, conv: initialConv({ ...open, workerId }) });
      onConv(t, open.convId, { kind: "cmd", name: "resync" });
    }),
    /** prompt { messageId, parts } | answer { askId, answer } | abort | rehome { workerId, sessionId? } */
    conv: (convId, name, args = {}) => unit((t) => onConv(t, convId, { kind: "cmd", name, ...args })),
    watch: (workerId, convIds, on = true) => sendNow(workerId, draft(on ? "watch" : "unwatch", { convIds })),
    /** revoke { reason } | gone { reason }: the machine's provider says it is deleted */
    worker: (workerId, name, args = {}) => unit((t) => onLink(t, workerId, { kind: "cmd", name, ...args })),
    /** exec, fs.*, pty.open, pty.attach. Always answers: the result, or `{ error }` with a code of RPC_ERRORS. */
    request(workerId, type, body, { timeoutMs = TIMERS.rpcTimeoutMs } = {}) {
      return new Promise((resolve) => {
        const l = link(workerId);
        const id = ulid();
        const done = (r) => {
          clearTimer(`rpc/${id}`);
          l.waiters.delete(id);
          resolve(r);
        };
        l.waiters.set(id, done);
        setTimer(`rpc/${id}`, timeoutMs, () => done({ error: "timeout" }));
        if (!sendNow(workerId, draft(type, body), { id })) done({ error: "unreachable" });
      });
    },
    send: (workerId, type, body) => sendNow(workerId, draft(type, body)),
    linkState: (workerId) => (memory.get(workerId) ?? store.getWorker(workerId)?.link)?.status,
  };
}
