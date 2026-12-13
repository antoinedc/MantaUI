// testWorld.mjs — a small fake world for the background engine: conversations, a transcript, an idle gate, a handoff
// chain, a clock and every injectable failure. Used by the engine, fault and replay tests (and the offline replay).

import { createBackgroundEngine } from "./engine.mjs";
import { createBackgroundStore } from "./store.mjs";

export function createWorld(opts = {}) {
  const clock = { t: opts.start ?? 1_800_000_000_000 };
  const w = {
    clock,
    now: () => clock.t,
    advance: (ms) => {
      clock.t += ms;
    },
    kinds: new Map(), // session → "led" | "not-led" | "unknown" | Error
    transcript: new Map(), // session → Map(id → {kind, text})
    inbox: new Map(), // session → Set(id)
    busy: new Set(),
    gone: new Set(), // sessions that answer 404
    replacedBy: new Map(),
    replaces: new Map(),
    held: new Set(),
    sends: [], // every send attempt: {sessionId, messageID, text, origin, delivery}
    legacy: [], // every legacy deliver
    published: [],
    notices: [],
    topicRows: [],
    noteSent: [],
    // faults: functions (args, n) → undefined (ok) | "lost" (admit then throw) | "throw" | {status} | "hold" | "inbox-only" | "swallow"
    sendFault: null,
    readFault: null, // (sessionId, id) → "unknown"|undefined
    classifyFault: null,
    persistFault: null,
    access: new Map(),
    topicOf: new Map(), // key → {topicId, project}
  };
  const chainRootOf = (sid) => {
    let t = sid;
    while (w.replaces.get(t)) t = w.replaces.get(t);
    return t;
  };
  const target = (sid) => {
    let t = sid;
    const seen = new Set();
    while (w.replacedBy.get(t) && !seen.has(t)) {
      seen.add(t);
      t = w.replacedBy.get(t);
    }
    return t;
  };
  const chainOf = (sid) => {
    const out = [];
    let t = chainRootOf(sid);
    while (t && !out.includes(t)) {
      out.push(t);
      t = w.replacedBy.get(t);
    }
    return out;
  };
  const put = (sid, id, kind, text) => {
    if (!w.transcript.has(sid)) w.transcript.set(sid, new Map());
    w.transcript.get(sid).set(id, { kind, text });
  };
  w.link = (a, b) => {
    w.replacedBy.set(a, b);
    w.replaces.set(b, a);
  };
  w.led = (sid) => w.kinds.set(sid, "led");

  let n = 0;
  const store = opts.store ?? createBackgroundStore({ path: ":memory:", now: w.now, warn: () => {} });
  w.store = store;
  const topicsOn = opts.topics !== false;
  const engine = createBackgroundEngine({
    store,
    now: w.now,
    warn: opts.warn ?? (() => {}),
    uuid: () => `id-${++n}`,
    mint: () => `msg_${++n}`,
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    classify: async (sid) => {
      const f = w.classifyFault?.(sid);
      if (f) throw f instanceof Error ? f : new Error("classify failed");
      const k = w.kinds.get(sid) ?? "led";
      if (k instanceof Error) throw k;
      return k;
    },
    resolveTarget: (sid) => ({ target: target(sid), fenced: false }),
    rootOf: (sid) => chainRootOf(sid),
    chainOf,
    isBusy: (sid) => w.busy.has(sid),
    noteSent: (sid) => w.noteSent.push(sid),
    heldHas: (id) => w.held.has(id),
    send: async (args) => doSend("prompt", args.sessionId, args),
    sendSynthetic: async (sid, body) => doSend("synthetic", sid, { ...body, sessionId: sid, messageID: body.id }),
    readMessage: async (sid, id) => {
      if (w.readFault?.(sid, id) === "unknown") return { state: "unknown" };
      const m = w.transcript.get(sid)?.get(id);
      if (m) return { state: "found", kind: m.kind, text: m.text };
      if (w.inbox.get(sid)?.has(id)) return { state: "inbox" };
      return { state: "missing" };
    },
    legacyDeliver: async (args) => {
      w.legacy.push(args);
      return { delivered: true, queued: false };
    },
    topics: topicsOn
      ? {
          resolve: async ({ schedule, sessionId, origin }) => w.topicOf.get(schedule?.id ?? `${origin}:${sessionId}`) ?? null,
          assign: (row) => w.topicRows.push(row),
          topicOf: (sid, mid) => w.topicRows.find((r) => r.messageId === mid)?.topicId ?? null,
        }
      : {},
    publish: (e) => w.published.push(e),
    notifyFailure: async (row) => {
      w.notices.push(row.id);
    },
    sessionAccess: async (sid) => (w.access.has(sid) ? w.access.get(sid) : w.gone.has(sid) ? "no" : "yes"),
    failAfterMs: opts.failAfterMs,
  });
  w.engine = engine;

  let sendCount = 0;
  async function doSend(kind, sid, args) {
    sendCount++;
    const rec = { kind, sessionId: sid, messageID: args.messageID, text: args.text, origin: args.origin, delivery: args.delivery };
    w.sends.push(rec);
    if (w.gone.has(sid)) throw Object.assign(new Error("gone"), { status: 404 });
    const fault = w.sendFault?.(rec, sendCount);
    const land = () => put(sid, args.messageID, kind === "synthetic" ? "synthetic" : "user", args.text);
    if (fault === "throw") throw new Error("network");
    if (fault && typeof fault === "object" && fault.status) throw Object.assign(new Error(`refused ${fault.status}`), { status: fault.status });
    if (fault === "lost") {
      land();
      throw new Error("response lost");
    }
    if (fault === "hold") {
      w.held.add(args.messageID);
      return { deliveredTo: sid, held: true, messageId: args.messageID };
    }
    if (fault === "inbox-only") {
      if (!w.inbox.has(sid)) w.inbox.set(sid, new Set());
      w.inbox.get(sid).add(args.messageID);
      return { deliveredTo: sid };
    }
    if (fault === "swallow") return { deliveredTo: sid }; // says fine, nothing landed
    land();
    return { deliveredTo: sid };
  }
  w.sendCount = () => sendCount;
  /** Run every chain's drain once, then settle (tests have no real timers). */
  w.pump = async (chains) => {
    for (const root of chains ?? store.pendingChains()) await engine.drainChain(root);
  };
  w.row = (id) => store.get(id);
  w.states = () => Object.fromEntries(store.page({ chainRoot: undefined, orphan: false, limit: 1 }) && []);
  return w;
}

export const schedEnv = (sessionId, jobId, minute, text, extra = {}) => ({
  sessionId,
  origin: "schedule",
  sourceRef: jobId,
  eventKey: `${jobId}:1:${minute}`,
  text,
  schedule: { id: jobId, createdAt: 1, minute, recurring: true },
  ...extra,
});
