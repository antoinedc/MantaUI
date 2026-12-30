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
//   host.onWorker(name, workerId) · onRun(key, status) · onPart(body) · onStatus(body) · onAsk(body) · onChild(body) · onProgress(key, body) ·
//   onEvent(body)                  only told; what they throw is logged
//
// Nothing a worker sends may make this throw, and nothing is stored that can't be sent (D15): the caller's input is checked first (BadInput),
// a worker's bad frame closes its link (`bad`). What still throws is a store that can't write: the process must end.
import { ACK_AFTER_FRAMES, ACK_AFTER_MS, CLOSE, PROTOCOL, TIMERS } from "./constants.mjs";
import { createAckTracker } from "./ackTracker.mjs";
import { admitCall, finishCall } from "./callLedger.mjs";
import { eraOf, initialConv, reduceConv } from "./conversationReducer.mjs";
import { BadInput, CALL_METHODS, checkDraft, draft, FRAME_TYPES, isDurableType, stamp } from "./frames.mjs";
import { BadPart } from "./records.mjs";
import { createUlid } from "./ids.mjs";
import { initialRun, reconcileAction, reduceRun } from "./runReducer.mjs";
import { checkHello } from "./version.mjs";
import { canRun, notTakenOf, sentTo } from "./knows.mjs";
import { initialWorker, reduceWorker } from "./workerLinkReducer.mjs";

export const runKey = ({ jobId, attempt }) => `${jobId}:${attempt}`;
const CALL_KEEP_MS = 600000;
const RESULT_RETRY_MS = 5000;
const RUN_FRAMES = ["accept", "decline", "job.state", "job.progress", "job.usage", "job.result", "machine.health"];
const CONV_FRAMES = ["conv.part", "conv.status", "conv.ask"];
const LIVE = ["assigned", "running"];
/** The caller asked for something that can't travel: say so before a word of it is stored. */
function must(d) {
  const bad = checkDraft(d);
  if (bad) throw bad;
}
const ownId = (convId) => {
  if (typeof convId !== "string" || !convId || convId.includes("/")) throw new BadInput("invalid", `${convId}: not a conversation id ("/" is for subagents')`);
};

export function createCoordinatorCore({ store, transmit, close, host, accept, desired, kinds, setTimer, clearTimer, now = Date.now, ulid = createUlid({ now }), log = () => {} }) {
  /** @type {Map<string, {tracker:any, conn:object|null, badAt:number|null, welcomed:boolean, applied:number, waiters:Map<string,(b:any)=>void>}>} */
  const links = new Map();
  const running = new Map(); // callId → promise of a tool call in this process
  const link = (id) => {
    if (!links.has(id)) links.set(id, { tracker: createAckTracker(store.getWorker(id)?.applied ?? 0), conn: null, badAt: null, welcomed: false, applied: 0, waiters: new Map() });
    return links.get(id);
  };

  /** The host is told; it can't break what is already stored. */
  function tell(name, ...args) {
    const failed = (e) => log("error", `host.${name}: ${e?.stack ?? e}`);
    try {
      const r = host[name]?.(...args);
      if (typeof r?.then === "function") r.then(undefined, failed);
      return r;
    } catch (e) {
      failed(e);
    }
  }

  // ---- one unit of work: a transaction, then its effects ----
  let tx = null;
  function unit(fn) {
    if (tx) return fn(tx);
    const t = { out: [], after: [], links: new Map() };
    tx = t;
    let value;
    try {
      value = store.tx(() => fn(t));
    } catch (e) {
      // the store went back, and so must the link states: a revoke that only memory knew would never be stored
      for (const [id, link] of t.links) link ? memory.set(id, link) : memory.delete(id);
      throw e;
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
    if (!l?.conn) return false;
    if (!l.welcomed && !["welcome", "refuse", "revoke", "pong"].includes(d.type)) return false; // re-sent from desired state after the welcome
    const bad = checkDraft(d, extra); // checked before it was stored; throwing here would come again at every start
    if (bad) {
      log("error", `worker ${workerId}: not sent: ${bad.message}`);
      return false;
    }
    l.applied = 0;
    clearTimer(`ack/${workerId}`);
    transmit(workerId, stamp(d, { id: ulid(), ack: l.tracker.ack(), ...extra }));
    return true;
  }

  function takesLimits(key) {
    const r = store.getRun(key);
    if (!r || r.run.status === "terminal") return false;
    const l = links.get(r.run.workerId);
    // (a run no worker is at yet carries them in its offer)
    return !LIVE.includes(r.run.status) || Boolean(l?.conn && l.welcomed);
  }
  const sendLimits = (t, { run, params }) => send(t, run.workerId, draft("job.limits", { jobId: run.jobId, attempt: run.attempt, epoch: run.epoch, limits: params.limits }));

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
      else if (e.progress) t.after.push(() => tell("onProgress", key, e.progress));
      else if (e.log) log(e.log.level, e.log.msg);
    }
    if (state.status !== row.run.status) {
      // the task's conversation lives where the task runs
      if (state.status === "assigned") onConv(t, row.convId, { kind: "cmd", name: "rehome", workerId: state.workerId, sessionId: row.params.session.id });
      else if (state.status === "queued" || state.status === "terminal") {
        onConv(t, row.convId, { kind: "cmd", name: "workerLost" });
        for (const c of store.convsOf(to)) if (c.parent && c.runKey === key) onConv(t, c.id, { kind: "cmd", name: "workerLost" });
      }
      t.after.push(() => tell("onRun", key, state.status));
    }
  }

  function onConv(t, id, event) {
    const row = store.getConv(id);
    if (!row) return;
    const { state, effects } = reduceConv(row.conv, event);
    store.putConv({ ...row, conv: state });
    for (const e of effects) {
      if (e.send) {
        if ((row.runKey || row.parent) && e.send.type === "conv.open") continue; // a task's conversation is opened by its offer, a subagent's by the agent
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
    if (!t.links.has(workerId)) t.links.set(workerId, memory.get(workerId));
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
    t.after.push(() => tell("onWorker", name, workerId));
  }

  function hangUp(l) {
    l.conn = null;
    l.welcomed = false;
    for (const w of [...l.waiters.values()]) w({ error: "unreachable" });
    l.waiters.clear();
  }
  function drop(workerId, code, reason) {
    const l = links.get(workerId);
    if (!l) return;
    hangUp(l);
    close(workerId, code, reason);
  }

  /**
   * A frame that can't be one. The link closes; the worker dials again and replays. The same worker with another one before anything of it
   * was applied in between would do so for ever: its credential is revoked, which ends its task.
   */
  function bad(workerId, l, why) {
    log("warn", `worker ${workerId}: bad frame: ${why}`);
    const at = store.getWorker(workerId)?.applied ?? 0;
    l.tracker = createAckTracker(at); // it may have counted the frame whose transaction rolled back
    if (l.badAt === at) return unit((t) => onLink(t, workerId, { kind: "cmd", name: "revoke", reason: "bad frames" }));
    l.badAt = at;
    drop(workerId, CLOSE.badFrame, "bad frame");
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
      store.putWorker({ ...store.getWorker(workerId), applied: l.tracker.ack(), records: b.opencode.records, build: b.build, knows: b.knows ?? [] });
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
      t.out.unshift({ workerId, d: draft("welcome", { health: true, ack: l.tracker.ack(), serverTime: now(), desired, accept, timers: { heartbeatMs: TIMERS.heartbeatMs, deadAfterMs: TIMERS.deadAfterMs, idleAfterMs: TIMERS.idleAfterMs }, reconcile }) });
      for (const row of store.runsOf(workerId)) {
        onRun(t, row.key, { kind: "cmd", name: "resync" });
        if (row.limitsChanged && row.run.status !== "terminal") sendLimits(t, row);
      }
      for (const c of store.convsOf(workerId)) {
        onConv(t, c.id, { kind: "cmd", name: "resync" });
        if (lost) send(t, workerId, draft("conv.resync", { convId: c.id }));
      }
    });
  }

  /**
   * Does this worker hold the conversation now? Everything that acts (a tool, a question, a status) needs this. A machine that was replaced,
   * or whose task ended, may still deliver history (D16).
   */
  function holdsNow(workerId, row) {
    if (row.conv.workerId !== workerId || !["open", "busy"].includes(row.conv.status)) return false;
    const run = row.runKey ? store.getRun(row.runKey) : null;
    return !row.runKey || (run?.workerId === workerId && LIVE.includes(run.run.status));
  }

  /** A subagent's session: a conversation under its parent's, on the same machine, for the same run. */
  function addChild(t, workerId, b) {
    const parent = store.getConv(b.parentConvId);
    const have = store.getConv(b.convId);
    const here = holdsNow(workerId, parent);
    if (!have) {
      const conv = initialConv({ ...parent.conv.open, convId: b.convId, sessionId: b.sessionId, ...(b.agent ? { agent: b.agent } : {}), workerId });
      store.putConv({ id: b.convId, runKey: parent.runKey, parent: b.parentConvId, title: b.title ?? "", conv });
      if (!here) onConv(t, b.convId, { kind: "cmd", name: "workerLost" }); // its history is still welcome
    } else if (here) {
      store.putConv({ ...have, runKey: parent.runKey }); // the next round goes on with it
      if (have.conv.status === "detached") onConv(t, b.convId, { kind: "cmd", name: "rehome", workerId });
    }
    t.after.push(() => tell("onChild", b));
  }

  /** A worker may speak only about what it was given. Unknown to this store: ignored (a restored store). Someone else's: `foreign`. */
  function standing(workerId, f) {
    const b = f.body;
    if (RUN_FRAMES.includes(f.type)) {
      const row = store.getRun(runKey(b));
      return !row ? "unknown" : Object.values(row.run.holders).includes(workerId) ? "ok" : "foreign";
    }
    if (CONV_FRAMES.includes(f.type) || ["conv.child", "conv.event", "tool.call"].includes(f.type)) {
      const row = store.getConv(f.type === "conv.child" ? b.parentConvId : b.convId);
      return !row ? "unknown" : row.conv.holders.includes(workerId) ? "ok" : "foreign";
    }
    return "ok";
  }

  function onFrame(conn, f) {
    const { workerId } = conn;
    const l = link(workerId);
    if (l.conn !== conn) return; // what an old socket still had
    if (f.type === "hello") return hello(workerId, f);
    if (!l.welcomed) return bad(workerId, l, "hello first");
    const kind = FRAME_TYPES[f.type];
    if (!kind) return Number.isInteger(f.seq) ? durable(workerId, l, f, "unread") : undefined; // from a newer worker: counted, not read (D18)
    if (f.re ? !(kind.rpc && kind.dir === "C2W") : kind.dir === "C2W") return bad(workerId, l, `${f.type} is not a worker's to send`);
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
    else if (f.type === "conv.event") {
      if (s === "ok" && holdsNow(workerId, store.getConv(f.body.convId))) tell("onEvent", f.body);
    }
    else if (f.type === "machine.health") {
      // only the machine that has the task now
      const run = s === "ok" && store.getRun(runKey(f.body)).run;
      if (run && run.epoch === f.body.epoch && run.holders[run.epoch] === workerId) tell("onHealth", runKey(f.body), f.body.health);
    }
    else if (f.type === "tool.call") toolCall(workerId, l, f, s).catch((e) => log("error", `tool call ${f.body.path}: ${e?.stack ?? e}`));
  }

  function durable(workerId, l, f, s) {
    const verdict = l.tracker.offer(f.seq, f.prev);
    if (verdict === "duplicate") return void ackSoon(workerId, l);
    if (verdict === "gap") return drop(workerId, CLOSE.gap, `gap before ${f.seq}`);
    try {
      apply(workerId, l, f, s);
    } catch (e) {
      if (e instanceof BadPart && !tx) return bad(workerId, l, e.message);
      throw e;
    }
    ackSoon(workerId, l);
  }

  /**
   * Frames that came together, stored in one transaction: with a store that waits for the disk, one wait for all of them instead of one
   * each. Same rules and same order; nothing is answered before all are stored. Only durable frames share one.
   */
  function onFrames(conn, frames) {
    for (let i = 0; i < frames.length; ) {
      let n = i;
      while (n < frames.length && FRAME_TYPES[frames[n].type]?.durable) n += 1;
      if (n - i < 2) {
        onFrame(conn, frames[i++]);
        continue;
      }
      const batch = frames.slice(i, n);
      try {
        unit(() => batch.forEach((f) => onFrame(conn, f)));
      } catch (e) {
        if (!(e instanceof BadPart)) throw e;
        link(conn.workerId).tracker = createAckTracker(store.getWorker(conn.workerId).applied); // nothing of it was stored: one by one, up to the bad one
        batch.forEach((f) => onFrame(conn, f));
      }
      i = n;
    }
  }

  function apply(workerId, l, f, s) {
    unit((t) => {
      onLink(t, workerId, { kind: "frame", frame: f });
      const w = store.getWorker(workerId);
      if (s === "ok") {
        const b = f.body;
        const ev = { kind: "frame", frame: f, workerId };
        if (RUN_FRAMES.includes(f.type)) onRun(t, runKey(b), ev);
        else if (f.type === "conv.child") addChild(t, workerId, b);
        else if (f.type === "conv.part") {
          const era = eraOf(store.getConv(b.convId).conv, workerId, b.sessionId);
          if (era < 0) log("warn", `worker ${workerId}: a part of session ${b.sessionId}, which is not one of ${b.convId}, skipped`);
          else {
            if (store.putPart(b, { workerId, seq: f.seq, records: w.records, era })) t.after.push(() => tell("onPart", b));
            onConv(t, b.convId, ev);
          }
        } else if (CONV_FRAMES.includes(f.type)) {
          if (holdsNow(workerId, store.getConv(b.convId))) {
            onConv(t, b.convId, ev);
            t.after.push(() => tell(f.type === "conv.status" ? "onStatus" : "onAsk", b));
          } else log("info", `worker ${workerId}: ${f.type} of ${b.convId}, which it no longer holds, skipped`);
        }
      } else if (s === "unread") log("info", `worker ${workerId}: ${f.type} is not known here, skipped`);
      else log("warn", `worker ${workerId}: ${f.type} about something this store doesn't know, skipped`);
      store.putWorker({ ...store.getWorker(workerId), applied: l.tracker.ack() });
    });
  }

  function ackSoon(workerId, l) {
    if (tx) return void tx.after.push(() => ackSoon(workerId, l)); // in a batch: not before it is stored
    l.applied += 1;
    if (l.applied >= ACK_AFTER_FRAMES) sendNow(workerId, draft("ack", {}));
    else if (l.applied === 1) setTimer(`ack/${workerId}`, ACK_AFTER_MS, () => sendNow(workerId, draft("ack", {})));
  }

  function offer(workerId, free) {
    for (const key of (tell("pick", workerId, free) ?? []).slice(0, free)) offerRun(key, workerId);
  }
  /** → was it offered? A machine made for one task never gets another, whatever the host picks. */
  function offerRun(key, workerId) {
    return unit((t) => {
      const row = store.getRun(key);
      const { jobId, knows } = store.getWorker(workerId) ?? {};
      if (!["queued", "waking"].includes(row?.run.status)) return false;
      if (jobId && jobId !== row.run.jobId) {
        log("warn", `run ${key} is not offered to ${workerId}, which was made for ${jobId}`);
        return false;
      }
      if (!canRun(row.params, knows, row.fresh === false)) {
        log("warn", `run ${key} is not offered to ${workerId}, whose version of Manta can't run it`);
        return false;
      }
      const params = sentTo(row.params, knows);
      // `keptThere`: the folder this run goes back to already has the saved files, so there is nothing to apply in it
      const { kept, ...workdir } = (row.keptThere && params.workdir) || {};
      onRun(t, key, { kind: "cmd", name: "offer", workerId, params: kept ? { ...params, workdir } : params });
      // told with the result; of the latest offer only
      const notTaken = notTakenOf(row.params, params);
      if (notTaken.length || row.notTaken) store.putRun({ ...store.getRun(key), notTaken });
      return true;
    });
  }

  async function toolCall(workerId, l, f, standing) {
    const b = f.body;
    const answer = (r) => sendNow(workerId, draft("tool.call", r), { re: f.id });
    if (l.tracker.ack() < b.afterSeq) return drop(workerId, CLOSE.gap, "a call ahead of its frames"); // comes again after the replay
    if (!CALL_METHODS.includes(b.method)) return answer({ error: "unsupported", message: `this server doesn't know ${b.method}` }); // from a newer worker
    if (standing !== "ok") return answer({ error: "not_found" });
    const conv = store.getConv(b.convId);
    const run = conv.runKey ? store.getRun(conv.runKey).run : null;
    if (!holdsNow(workerId, conv) || (run && !(b.run && runKey(b.run) === conv.runKey && b.run.epoch === run.epoch))) return answer({ error: "denied", message: "this machine no longer holds a running task here" });
    const live = running.get(b.callId);
    const v = admitCall(store.getCall(b.callId), { callId: b.callId, convId: b.convId, what: `${b.method} ${b.path}`, readOnly: b.method === "GET", live: !!live, now: now() });
    if (v.do === "answer") return answer(v.response);
    if (v.do === "wait") return answer(await live);
    store.tx(() => {
      store.dropCalls(now() - CALL_KEEP_MS);
      store.putCall(v.row);
    });
    const p = Promise.resolve()
      .then(() => host.callTool({ workerId, runKey: conv.runKey, convId: b.convId, method: b.method, path: b.path, payload: b.payload }))
      .then((r) => ({ status: r.status, body: r.body ?? null }), (e) => ({ error: "failed", message: String(e?.message ?? e).slice(0, 500) }))
      .then((r) => {
        const e = checkDraft(draft("tool.call", r), { re: f.id });
        return !e ? r : { error: e.code === "too_large" ? "too_large" : "failed", message: e.message.slice(0, 500) };
      });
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
    /** `jobId`: the one task (all its attempts) a task machine is for. Called by whoever makes the machine; again: nothing changes. */
    addWorker({ id, kind, jobId = null, lostAfterMs, status = "booting" }) {
      if ((kind === "freestyle-task" || kind === "byo") && !jobId) throw new BadInput("invalid", "a task machine is made for one task: its jobId is needed");
      if (store.getWorker(id)) return; // whoever comes second (an enrol code, a retry) never resets what is known
      store.tx(() => store.putWorker({ id, jobId, link: initialWorker({ workerId: id, kind, status, ...(lostAfterMs ? { lostAfterMs } : {}) }), applied: 0, records: null, build: null }));
    },
    /**
     * The gateway proved the credential and accepted a socket. A second one replaces the first. The returned connection goes with everything
     * that socket says from now on; what comes with a replaced one is ignored, so an old socket's late close can't cut the new link.
     */
    connected(workerId) {
      const l = link(workerId);
      hangUp(l);
      l.conn = Object.freeze({ workerId });
      l.applied = 0;
      return l.conn;
    },
    disconnected(conn) {
      const l = links.get(conn.workerId);
      if (l?.conn === conn) hangUp(l);
    },
    /** A decoded frame, also of a type `decode` calls unknown. */
    onFrame,
    /** The same for all that a link has ready (in its order): the cheap way for a store on a disk. */
    onFrames,
    /** What `decode` (or the gateway's own checks) refused: closes the link, or revokes. */
    bad(conn, why) {
      const l = link(conn.workerId);
      if (l.conn === conn) bad(conn.workerId, l, why);
    },
    /** Every second. */
    tick() {
      for (const row of store.workers()) if (["online", "idle", "unreachable"].includes(row.link.status)) unit((t) => onLink(t, row.id, { kind: "tick" }));
    },
    /** Throws BadInput, with nothing stored, when these params could never be offered. */
    submit({ jobId, attempt, params }) {
      const key = runKey({ jobId, attempt });
      must(draft("offer", { jobId, attempt, epoch: 1, params }));
      ownId(params.convId);
      store.tx(() => {
        if (store.getRun(key)) return; // the same submission again
        store.putRun({ key, run: initialRun({ jobId, attempt }), params, convId: params.convId, workerId: null, startedAt: null });
        const prev = store.getConv(params.convId); // a continuation goes on in the same conversation
        if (!prev) store.putConv({ id: params.convId, runKey: key, conv: initialConv({ convId: params.convId, sessionId: params.session.id, projectId: params.projectId, workdir: params.workdir, agent: params.session.agent, model: params.session.model, ruleset: params.session.ruleset, workerId: null }) });
        else store.putConv({ ...prev, runKey: key });
      });
      return key;
    },
    /** → was it offered? */
    offer: offerRun,
    /** stop | pause */
    command: (key, name) => unit((t) => onRun(t, key, { kind: "cmd", name })),
    /** A silent machine is given up: its run ends as `machine-lost` and its worker's credential is revoked, in one step. */
    giveUp: (key, workerId, reason) =>
      unit((t) => {
        onLink(t, workerId, { kind: "cmd", name: "gone", reason });
        onRun(t, key, { kind: "cmd", name: "machineLost", reason: `worker ${reason}` });
      }),
    /** Would `limits` reach the run: it is not over, and a worker that is at it is connected. */
    takesLimits,
    /**
     * Kept with the run: a later offer carries them, and a worker that dials again is told. → false, with nothing changed, when
     * the run is over or the worker at it can't be told now.
     */
    limits(key, limits) {
      if (!takesLimits(key)) return false;
      unit((t) => {
        const r = store.getRun(key);
        const row = { ...r, params: { ...r.params, limits: { ...r.params.limits, ...limits } }, limitsChanged: true };
        store.putRun(row);
        if (row.run.workerId) sendLimits(t, row);
      });
      return true;
    },
    openConv({ workerId, ...open }) {
      must(draft("conv.open", open));
      ownId(open.convId);
      unit((t) => {
        store.putConv({ id: open.convId, runKey: null, conv: initialConv({ ...open, workerId }) });
        onConv(t, open.convId, { kind: "cmd", name: "resync" });
      });
    },
    /**
     * prompt { messageId, parts, attachments? } | answer { askId, answer } | abort | rehome { workerId, sessionId? }
     * Throws BadInput, with nothing stored: `too_large` for a message over 1 MiB (put its files into `attachments`), `invalid` for one to a subagent.
     */
    conv(convId, name, args = {}) {
      if (name === "prompt") {
        must(draft("conv.prompt", { convId, ...args }));
        if (store.getConv(convId)?.parent) throw new BadInput("invalid", "a subagent takes no messages");
      }
      if (name === "answer") must(draft("conv.answer", { convId, ...args }));
      return unit((t) => onConv(t, convId, { kind: "cmd", name, ...args }));
    },
    /**
     * Messages no worker has reported: ask after a result (and when a message comes for a task that has ended). One that came while the task
     * was ending is here; whoever runs tasks starts the next round with it.
     */
    waitingMessages: (convId) => (store.getConv(convId)?.conv.prompts ?? []).filter((p) => !p.reported).map((p) => p.messageId),
    /** The attachments a run's machine may fetch, `[{ sha256, bytes, mime?, name? }]`. */
    attachments(key) {
      const r = store.getRun(key);
      return r ? [r.params.session.prompt, ...(store.getConv(r.convId)?.conv.prompts ?? [])].flatMap((p) => p.attachments ?? []) : [];
    },
    watch: (workerId, convIds, on = true) => sendNow(workerId, draft(on ? "watch" : "unwatch", { convIds })),
    /**
     * revoke { reason }: before a machine is deleted | gone { reason }: its provider says it doesn't exist. Either ends its task and its
     * credential. A paused machine keeps its credential for the next round; it opens nothing meanwhile, because everything needs a live run.
     */
    worker: (workerId, name, args = {}) => unit((t) => onLink(t, workerId, { kind: "cmd", name, ...args })),
    /** exec, fs.*, pty.open, pty.attach. Always answers: the result, or `{ error }` with a code of RPC_ERRORS. */
    request(workerId, type, body, { timeoutMs = TIMERS.rpcTimeoutMs } = {}) {
      return new Promise((resolve) => {
        const wrong = checkDraft(draft(type, body));
        if (wrong) return resolve({ error: wrong.code === "too_large" ? "too_large" : "failed", message: wrong.message });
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
