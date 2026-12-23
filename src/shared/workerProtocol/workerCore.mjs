// The worker's engine room: every rule about ORDER lives here, so the daemon only does I/O.
//
//   reduce → one journal commit (frames + checkpoints) → send → act
//
// Nothing is sent or done that a crash could forget, and whatever a crash interrupts is done again by `recover`. Events that arrive
// while a commit is on its way to disk share the next one, so a busy conversation costs one fsync per batch, not one per part.
//
// The daemon provides:
//   transmit(frame)     put a frame on the socket (the core only calls it while online, after `welcome`)
//   perform(action)     { step, jobId, attempt, epoch, params, signal } for a task (return a promise that ends with the step; stop
//                       soon after `signal` aborts), { op, convId, …, signal? } for a conversation (the same promise
//                       and signal when it belongs to a task). The daemon
//                       answers with `job(key, cmd)` / `delivered(convId, …)`. Every action may come twice and must be idempotent.
//                       { op: "resync", convId, after }: read the engine's records with a place > after and emit their parts again.
//   request(frame)      an RPC of the coordinator (exec, fs.*, pty.*) or a frame the core has no rule for
//   fatal(error)        the journal can't be written: exit; the service manager restarts the daemon and `recover` takes over
import { TIMERS } from "./constants.mjs";
import { initialWorkerConv, reduceWorkerConv } from "./conversationReducer.mjs";
import { draft, stamp } from "./frames.mjs";
import { createUlid } from "./ids.mjs";
import { JournalFull } from "./journal.mjs";
import { helloEntry, holdsSlot, jobKey, reduceJob, respondToOffer, supersededBy } from "./workerJobReducer.mjs";

const MAX_BATCH = 256;

export function createWorkerCore({ journal, identity, slots, transmit, perform, request = () => {}, fatal, setTimer, clearTimer, now = Date.now, ulid = createUlid({ now }), log = () => {} }) {
  /** @type {Map<string, any>} job key → reducer state */
  const jobs = new Map();
  /** @type {Map<string, {state:any, job:string|null}>} */
  const convs = new Map();
  const params = new Map();
  const watched = new Set();
  const versions = new Map(); // conversation → how many messages it was given (see `messageVersion`)
  /** @type {Map<string, {frame:any, sent:boolean, done:(r:any)=>void}>} */
  const calls = new Map();
  // Conversation frames that found the journal full wait here, in order, and their `emit` stays unresolved: the daemon reads the engine at
  // the pace the coordinator takes it, and nothing is dropped.
  let waiting = [];
  let boot = 0; // how many times this profile's daemon started: see `nextRev`
  let rev = 0;
  let online = false;
  let dead = null; // the error that made the journal unusable: nothing is accepted after it

  // ---- the commit loop ----
  let queue = [];
  let draining = false;
  const op = (fn) => {
    const p = new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      queue.push({ fn, resolve, reject });
      void drain();
    });
    p.catch(() => {}); // `fatal` already says it; a caller that awaits still gets the rejection
    return p;
  };

  async function drain() {
    if (draining || dead) return;
    draining = true;
    let batch = [];
    try {
      while (queue.length) {
        batch = queue.splice(0, MAX_BATCH);
        /** @type {{frames:{draft:any, onSeq?:(n:number)=>void}[], dirty:Set<string>, after:(()=>void)[]}} */
        const tx = { frames: [], dirty: new Set(), after: [] };
        for (const item of batch) item.value = item.fn(tx);
        await commit(tx);
        for (const f of tx.after) f();
        for (const item of batch) item.resolve(item.value);
      }
    } catch (e) {
      dead = e;
      for (const item of [...batch, ...queue]) item.reject(e);
      queue = [];
      online = false;
      fatal(e);
    } finally {
      draining = false;
    }
  }

  async function commit(tx) {
    const write = (list) => {
      const stamped = list.map((f) => stamp(f.draft, { id: ulid() }));
      return journal.commit({
        frames: stamped,
        state: (seqs) => {
          list.forEach((f, i) => f.onSeq?.(seqs[i]));
          for (const f of list) readThrough(f.draft);
          return tx.dirty.size ? Object.fromEntries([...tx.dirty].map((k) => [k, checkpoint(k)])) : null;
        },
      });
    };
    let frames;
    const before = new Map(convs);
    try {
      frames = await write(tx.frames);
    } catch (e) {
      if (!(e instanceof JournalFull)) throw e;
      // No room for conversation frames. They exist in the engine's own history, a task's frames exist nowhere else: keep those.
      const kept = tx.frames.filter((f) => !f.draft.type.startsWith("conv."));
      const late = tx.frames.filter((f) => f.draft.type.startsWith("conv."));
      late.forEach((f) => (f.late = true));
      waiting.push(...late);
      for (const [id, c] of before) convs.set(id, c); // the attempt had counted them as read
      frames = await write(kept);
    }
    if (online) for (const f of frames) transmit(f);
  }

  /**
   * How far a conversation is safely journalled (`through`): the last record before which nothing is unfinished. A record is finished
   * when its head (ordinal 0) went in as final; the daemon sends its blocks first, and starts records in their order. One still being
   * written holds the mark back even when a later one is finished (a message steered into a running turn). After a restart the daemon
   * reads the engine from the mark on.
   */
  const closesRecord = (b) => b.ordinal === 0 && b.final && (b.of ?? 1) === (b.chunk ?? 0) + 1;
  function readThrough({ type, body: b }) {
    const c = type === "conv.part" && convs.get(b.convId);
    if (!c || b.messageSeq <= (c.through ?? -1)) return;
    const unfinished = (c.unfinished ?? []).filter((n) => n !== b.messageSeq);
    if (!closesRecord(b)) unfinished.push(b.messageSeq);
    const top = Math.max(c.top ?? -1, b.messageSeq);
    convs.set(b.convId, { ...c, top, unfinished, through: unfinished.length ? Math.min(...unfinished) - 1 : top });
  }
  const push = (tx, f) => {
    tx.frames.push(f);
    if (f.draft.type === "conv.part" && convs.has(f.draft.body.convId)) tx.dirty.add(`conv:${f.draft.body.convId}`);
  };

  function checkpoint(k) {
    if (k === "boot") return boot;
    const i = k.indexOf(":");
    const id = k.slice(i + 1);
    const v = { job: jobs, conv: convs, params }[k.slice(0, i)].get(id);
    return v === undefined ? null : v;
  }

  /**
   * A task does one thing at a time. A new step (stop while packages install, finish after an abort) aborts the `signal` of the one before
   * and starts once that one has returned: a late launch can never put a message into a task that is already over.
   */
  const steps = new Map(); // job key → { stop, done }
  /** The same for messages on their way into a running task: when it stops running, those not yet taken are called back and waited for. */
  const inbound = new Map(); // job key → { stop, all: Set<Promise> }
  function deliver(action, key) {
    if (!key) return void perform(action);
    if (jobs.get(key)?.status !== "running") return; // it ended while this was being written down
    if (!inbound.has(key)) inbound.set(key, { stop: new AbortController(), all: new Set() });
    const { stop, all } = inbound.get(key);
    const p = Promise.resolve(perform({ ...action, signal: stop.signal })).catch((e) => log("error", `task ${key}: ${action.op} threw: ${e?.message ?? e}`)).then(() => void all.delete(p));
    all.add(p);
  }
  function step(action, key) {
    const prev = steps.get(key);
    if (action.step === "setLimits") return void perform(action);
    prev?.stop.abort();
    const messages = inbound.get(key);
    messages?.stop.abort();
    inbound.delete(key);
    const stop = new AbortController();
    const done = Promise.all([prev?.done, ...(messages?.all ?? [])]).then(() => {
      if (!dead && !stop.signal.aborted) return perform({ ...action, signal: stop.signal });
    }).catch((e) => log("error", `task ${key}: step ${action.step} threw: ${e?.message ?? e}`));
    steps.set(key, { stop, done });
    void done.then(() => steps.get(key)?.done === done && steps.delete(key));
  }

  // ---- reducers ----
  function job(tx, key, event) {
    const cur = jobs.get(key);
    if (!cur) return;
    const { state, effects } = reduceJob(cur, { now: now(), ...event });
    jobs.set(key, state);
    tx.dirty.add(`job:${key}`);
    if (state.status === "gone" || state.status === "discarded") {
      jobs.delete(key);
      params.delete(key);
      tx.dirty.add(`params:${key}`);
      for (const [id, c] of convs) {
        if (c.job !== key) continue;
        convs.delete(id);
        tx.dirty.add(`conv:${id}`);
      }
    }
    for (const e of effects) {
      if (e.send) {
        tx.frames.push({
          draft: e.send,
          onSeq: e.send.type === "job.result" ? (seq) => jobs.set(key, reduceJob(jobs.get(key), { kind: "cmd", name: "journaled", frameType: "job.result", seq }).state) : undefined,
        });
      } else if (e.run) tx.after.push(() => step({ ...e.run, params: params.get(key) }, key));
      else if (e.setTimer) tx.after.push(() => setTimer(`job/${key}/${e.setTimer.name}`, e.setTimer.ms, () => op((t) => job(t, key, { kind: "timer", name: e.setTimer.name }))));
      else if (e.clearTimer) tx.after.push(() => clearTimer(`job/${key}/${e.clearTimer}`));
      else if (e.log) log(e.log.level, e.log.msg);
    }
    if (holdsSlot(cur) && !holdsSlot(state)) tx.after.push(claim);
    if (cur.status !== "running" && state.status === "running") for (const [id, c] of convs) if (c.job === key) conv(tx, id, { kind: "cmd", name: "recover" }); // messages that came before the session existed
  }

  /**
   * A task takes messages only while it runs: before, its session doesn't exist yet and they wait; after, it is on its way out and they stay
   * undelivered, so the coordinator (which never sees them reported) hands them to the next round instead of losing them in this one.
   */
  const ready = (c) => !c.job || jobs.get(c.job)?.status === "running";
  function conv(tx, id, event) {
    const cur = convs.get(id) ?? { state: initialWorkerConv({ convId: id }), job: null };
    const { state, effects } = reduceWorkerConv(cur.state, event);
    const next = { ...cur, state };
    if (state.prompts.length !== cur.state.prompts.length) versions.set(id, (versions.get(id) ?? 0) + 1);
    convs.set(id, next);
    tx.dirty.add(`conv:${id}`);
    for (const e of effects) {
      if (e.toOpencode) {
        const skip = !ready(next) || (next.job && e.toOpencode.op === "open"); // a task's session is opened by its launch step
        if (!skip) tx.after.push(() => deliver(e.toOpencode.op === "resync" ? { ...e.toOpencode, after: -1 } : e.toOpencode, next.job));
      } else if (e.log) log(e.log.level, e.log.msg);
    }
  }

  const free = () => slots - [...jobs.values()].filter(holdsSlot).length;
  const sendNow = (d, extra = {}) => online && transmit(stamp(d, { id: ulid(), ...extra }));
  const claim = () => free() > 0 && sendNow(draft("claim", { free: free() }));
  const pendingCalls = () => [...calls.values()].forEach((c) => {
    c.sent = true;
    transmit(c.frame);
  });

  function onFrame(f) {
    const b = f.body;
    return op((tx) => {
      if (f.ack > journal.ackedSeq()) {
        const upTo = Math.min(f.ack, journal.lastSeq());
        void journal.trim(upTo).then(() => waiting.length && op(admitWaiting), (e) => void op(() => { throw e; }));
        for (const [key, j] of jobs) if (j.status === "reported") job(tx, key, { kind: "cmd", name: "ack", ack: upTo });
      }
      if (f.type === "tool.call" && f.re) {
        calls.get(f.re)?.done(b);
        return;
      }
      switch (f.type) {
        case "ack":
        case "pong":
          return;
        case "ping":
          tx.after.push(() => sendNow(draft("pong", b.t === undefined ? {} : { t: b.t })));
          return;
        case "welcome":
          for (const key of [...jobs.keys()]) job(tx, key, { kind: "frame", frame: f });
          // after this batch is on disk: everything still owed, in order; then live
          tx.after.unshift(() => {
            online = true;
            for (const p of journal.pending()) transmit(p);
            pendingCalls();
            claim();
          });
          return;
        case "offer": {
          const key = jobKey(b);
          if (jobs.has(key)) return; // its accept is in the journal: stored with the job itself
          for (const x of supersededBy(b, Object.fromEntries(jobs))) job(tx, x.key, x.event);
          const { state, effects } = respondToOffer(b, { free: free() });
          for (const e of effects) tx.frames.push({ draft: e.send });
          if (!state) return;
          jobs.set(key, state);
          params.set(key, b.params);
          const c = initialWorkerConv({ convId: b.params.convId });
          c.open = { convId: b.params.convId, sessionId: b.params.session.id };
          convs.set(b.params.convId, { state: c, job: key });
          tx.dirty.add(`job:${key}`).add(`params:${key}`).add(`conv:${b.params.convId}`);
          return;
        }
        case "start":
        case "withdraw":
        case "job.cancel":
        case "job.limits":
          job(tx, jobKey(b), { kind: "frame", frame: f });
          return;
        case "conv.open":
        case "conv.prompt":
        case "conv.abort":
        case "conv.answer":
        case "conv.resync":
          conv(tx, b.convId, { kind: "frame", frame: f });
          return;
        case "watch":
          b.convIds.forEach((id) => watched.add(id));
          return;
        case "unwatch":
          b.convIds.forEach((id) => watched.delete(id));
          return;
        default:
          tx.after.push(() => request(f));
      }
    });
  }

  /**
   * Room again after an ack: as many of the waiting frames as fit go first, in order. One that fits in an empty journal always gets through,
   * so this ends.
   */
  function admitWaiting(tx) {
    let room = journal.room();
    const next = [];
    while (waiting.length && (room -= Buffer.byteLength(JSON.stringify(waiting[0].draft)) + 200) > 0) next.push(waiting.shift());
    if (!next.length) return;
    const newer = tx.frames.splice(0);
    for (const f of next) push(tx, f); // ahead of anything this batch already carries: these are older
    tx.frames.push(...newer);
    tx.after.push(() => next.forEach((f) => f.taken()));
  }

  return {
    /** After `journal.load()`, before connecting. `engine`: did the engine survive ("alive": the daemon found it and attached) or not? */
    recover({ engine }) {
      for (const [k, v] of Object.entries(journal.state())) {
        if (k === "boot") boot = v;
        else {
          const i = k.indexOf(":");
          ({ job: jobs, conv: convs, params })[k.slice(0, i)].set(k.slice(i + 1), v);
        }
      }
      return op((tx) => {
        for (const key of [...jobs.keys()]) job(tx, key, { kind: "cmd", name: "recover", engine });
        for (const id of [...convs.keys()]) conv(tx, id, { kind: "cmd", name: "recover" });
        boot += 1;
        rev = boot * 1e6;
        tx.dirty.add("boot");
        // what the engine wrote while nobody was reading, or was read and lost with the process
        for (const [convId, c] of convs) if (c.state.open && ready(c)) tx.after.push(() => deliver({ op: "resync", convId, after: c.through ?? -1 }, c.job));
      });
    },
    /** The first frame of a new connection. Until its `welcome` nothing else is sent. */
    hello({ ptys = [] } = {}) {
      online = false;
      watched.clear(); // the coordinator asks again
      return stamp(draft("hello", {
        ...identity,
        capacity: { slots, ptys: identity.capacity?.ptys ?? 0 },
        lastAck: journal.ackedSeq(),
        runs: [...jobs.values()].map(helloEntry).filter(Boolean),
        convs: [...convs].map(([convId, c]) => ({ convId, sessionId: c.state.open?.sessionId ?? "", state: c.state.open ? "open" : "new" })),
        ptys,
      }), { id: ulid() });
    },
    offline() {
      online = false;
    },
    onFrame,
    /** The daemon's answer about a task: prepared, launched, outcome, limit, aborted, boundary, opencodeLost, finished. */
    job: (key, name, args = {}) => op((tx) => {
      if (name === "outcome" && args.version !== undefined && args.version !== (versions.get(params.get(key)?.convId) ?? 0)) return false;
      job(tx, key, { kind: "cmd", name, ...args });
      return true;
    }),
    /**
     * Read this BEFORE looking whether a task is over, and pass it as `version` with the outcome: a message that came in between makes the
     * core refuse the outcome (`false`), and the daemon looks again. Without it a message could land in a task that is already ending.
     */
    messageVersion: (convId) => versions.get(convId) ?? 0,
    /** The engine took a message or an answer. */
    delivered: (convId, which) => op((tx) => conv(tx, convId, { kind: "cmd", name: "delivered", ...which })),
    /**
     * A durable report: conv.part, conv.status, conv.ask, job.progress, job.usage. Resolves once it is on disk; for a conversation frame
     * that can take until the coordinator is back. Await it before reading more from the engine.
     */
    emit: (type, body) => new Promise((resolve, reject) => {
      const f = { draft: draft(type, body), late: false, taken: () => resolve(true) };
      op((tx) => {
        // never overtake a frame of the same kind that is still waiting
        if (waiting.length && type.startsWith("conv.")) {
          waiting.push(f);
          f.late = true;
        } else push(tx, f);
      }).then(() => f.late || resolve(true), reject);
    }),
    /** An engine event, sent only while someone watches; never stored. */
    event(convId, event) {
      if (watched.has(convId)) sendNow(draft("conv.event", { convId, event }));
    },
    reply: (re, type, body) => sendNow(draft(type, body), { re }),
    claim,
    /**
     * Run an agent's Manta tool at the coordinator. Asked again after a reconnect with the same id, so it runs once. Never hangs:
     * at the deadline the answer is `unreachable` (it never left) or `outcome_unknown` (it may have happened).
     */
    toolCall({ callId, convId, method, path, payload }, { deadlineMs = 2 * TIMERS.rpcTimeoutMs } = {}) {
      return new Promise((resolve) => {
        const id = ulid();
        const frame = stamp(draft("tool.call", { callId, convId, afterSeq: journal.lastSeq(), method, path, ...(payload === undefined ? {} : { payload }) }), { id });
        const done = (r) => {
          calls.delete(id);
          clearTimer(`call/${id}`);
          resolve(r);
        };
        const entry = { frame, sent: false, done };
        calls.set(id, entry);
        setTimer(`call/${id}`, deadlineMs, () => done({ error: entry.sent ? "outcome_unknown" : "unreachable" }));
        if (online) {
          entry.sent = true;
          transmit(frame);
        }
      });
    },
    free,
    /**
     * The revision for the next conversation part this daemon sends, whatever the part. Always higher than any used before, in this process
     * or an earlier one, so what is sent last wins, also when it is sent again.
     */
    nextRev: () => (rev += 1),
    /** Frames that found no room yet. */
    backlog: () => waiting.length,
    jobs: () => Object.fromEntries(jobs),
    /** Resolves when nothing is waiting for the disk. */
    settled: () => op(() => {}),
  };
}
