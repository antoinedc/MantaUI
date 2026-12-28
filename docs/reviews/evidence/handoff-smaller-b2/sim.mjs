// Discrete-event simulation of the REAL handoff engine + REAL clear/delete RPCs over a small OpenCode model.
// TREE=<worktree> node --import $TREE/scripts/testSandbox.mjs sim.mjs
const TREE = process.env.TREE;
const { createHandoffEngine } = await import(`${TREE}/src/server/handoff/engine.mjs`);
const { buildHandlers } = await import(`${TREE}/src/server/rpc.mjs`);
const { stubRpcDeps } = await import(`${TREE}/src/server/fixtures/rpcStubDeps.mjs`);
const { TEMPLATE_HEADINGS } = await import(`${TREE}/src/server/handoff/text.mjs`);
const BODY = TEMPLATE_HEADINGS.map((h) => `## ${h}\nabout ${h}`).join("\n\n");
export function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// Time limits run on the simulated clock too: with a real timer a simulated hour ends before the limit fires.
let clock = null;
AbortSignal.timeout = (ms) => { const ac = new AbortController(); clock.at(ms, () => ac.abort(new DOMException("timed out", "TimeoutError"))); return ac.signal; };
const http = (s) => Object.assign(new Error(`opencode ${s}`), { status: s });

export function createSim({ seed = 1, lat = [5, 300], write = [20_000, 90_000], turn = [5_000, 120_000], pLost = 0, pHang = 0, over = 250_000 } = {}) {
  const r = rng(seed);
  const between = ([a, b]) => a + r() * (b - a);
  const S = { t: 1_000_000, q: [], n: 0, sessions: new Map(), landed: new Map(), opening: new Set(), window: { sid: "ses_p" }, restamps: [], disk: null, held: [], gen: 0, creates: [], deletes: [], r, between, cleared: [], log: [] };
  S.at = (ms, fn) => { S.q.push({ at: S.t + ms, n: S.n++, fn }); };
  clock = S;
  S.wait = (ms) => new Promise((res) => S.at(ms, res));
  S.settle = async () => { for (let i = 0; i < 12; i++) await new Promise((x) => setImmediate(x)); };
  S.run = async (until) => { await S.settle(); while (S.q.length) { let bi = 0; for (let i = 1; i < S.q.length; i++) { const a = S.q[i], b = S.q[bi]; if (a.at < b.at || (a.at === b.at && a.n < b.n)) bi = i; } if (S.q[bi].at > until) break; const [e] = S.q.splice(bi, 1); S.t = Math.max(S.t, e.at); e.fn(); await S.settle(); } S.t = Math.max(S.t, until); };
  S.addSession = (id) => (S.sessions.set(id, { id, timeline: [], inbox: [], active: false, ids: new Set() }), { id });
  S.addSession("ses_p");
  const emit = (type, sid, extra = {}) => S.life?.engine.observeEvent({ type, properties: { sessionID: sid, ...extra } });
  let rn = 0;
  function startTurn(s, item) {
    s.active = true; s.timeline.push({ id: `rec${++rn}`, type: item.kind === "prompt" ? "user" : "synthetic", mid: item.id });
    emit("session.status", s.id, { status: { type: "busy" } });
    S.at(between(turn), () => {
      if (!S.sessions.has(s.id)) return;
      s.timeline.push({ id: `rec${++rn}`, type: "assistant" });
      emit("session.next.step.ended", s.id, { tokens: { input: s.id === "ses_p" ? over : 20_000 }, providerID: "a", modelID: "m" });
      s.active = false;
      const next = s.inbox.shift();
      if (next) { emit("session.idle", s.id); startTurn(s, next); } else emit("session.idle", s.id);
    });
  }
  S.accept = (sid, id, kind) => {
    const s = S.sessions.get(sid); if (!s) throw http(404);
    if (s.ids.has(id)) return; s.ids.add(id);
    (S.landed.get(id) ?? S.landed.set(id, []).get(id)).push(sid);
    if (s.active) s.inbox.push({ id, kind }); else startTurn(s, { id, kind });
  };
  function boot() {
    const life = { alive: true }; const never = new Promise(() => {});
    const L = async (fn, { hang = 0, signal } = {}) => { if (!life.alive) return never; if (hang && r() < hang) { return new Promise((_, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true })); } await S.wait(between(lat)); if (!life.alive) return never; return fn(); };
    const post = async (sid, id, kind) => { const lost = r() < pLost ? (r() < 0.5 ? "land" : "drop") : null; return L(async () => { if (lost === "drop") throw new Error("reset"); S.accept(sid, id, kind); if (lost) throw new Error("reset"); }); };
    const oc = {
      readSession: (id) => L(() => S.sessions.has(id) ? { state: "found", session: { id, directory: "/p", title: "t", location: { directory: "/p" } } } : { state: "missing" }),
      createSession: (i) => L(() => { if (!S.sessions.has(i.id)) { S.addSession(i.id); S.creates.push(i.id); } return { id: i.id }; }),
      deleteSession: (id) => L(() => { if (!S.sessions.delete(id)) throw http(404); S.deletes.push(id); }),
      generate: async (id, p, o) => { S.gen++; await S.wait(between(write)); if (!life.alive) return never; if (o?.signal?.aborted) throw new Error("aborted"); return BODY; },
      sendPrompt: (a) => post(a.sessionId, a.messageID, "prompt"), postSynthetic: (sid, b) => post(sid, b.id, "synthetic"),
      listInbox: (id, o) => L(() => S.sessions.has(id) ? [...S.sessions.get(id).inbox] : (() => { throw http(404); })(), { hang: pHang, signal: o?.signal }),
      readMessage: (sid, mid) => L(() => ({ state: S.sessions.get(sid)?.ids.has(mid) ? "found" : "missing" })),
      getMessage: async () => null, cancelInboxItem: async () => {},
      listRawTimeline: (sid, o) => L(() => [...(S.sessions.get(sid)?.timeline ?? [])], { hang: pHang, signal: o?.signal }),
      listActive: () => L(() => [...S.sessions.values()].filter((s) => s.active).map((s) => s.id)),
      interrupt: async () => {},
    };
    const tmux = { findWindow: (sid) => L(() => S.window?.sid === sid ? { sessionName: "proj", windowIndex: 3, name: "w", cwd: "/p" } : null), restamp: (_a, _b, sid) => L(() => { S.restamps.push(sid); if (S.window) S.window.sid = sid; }), findWindowByName: async () => null, rename: async () => {}, createStampedWindow: async () => 9 };
    const T = { setTimeout: (fn, ms) => { S.at(Math.max(1, ms), () => life.alive && fn()); return { unref() {} }; } };
    let recN = 0;
    life.engine = createHandoffEngine({ load: () => (S.disk ? JSON.parse(S.disk) : null), save: async (x) => { const j = JSON.stringify(x); await S.wait(between([1, 15])); if (!life.alive) return never; S.disk = j; }, now: () => S.t, getMode: () => S.mode ?? "auto", publish: () => {}, warn: () => {}, log: () => {}, oc, tmux, ownership: { repoint: async () => {} }, onPendingSendCleared: () => {}, onHeldFailure: (f) => S.held.push(f.item.id), contextLimitFor: () => 400_000, gather: { facts: async () => null, measureContext: async () => null, messages: (sid, o) => L(() => [], { hang: pHang, signal: o?.signal }) }, timers: T, pauseTimers: T, sleep: (ms) => S.wait(ms), cacheTtlMs: async () => 300_000, summaryModel: async () => null });
    const rpcOc = { createSession: () => L(() => S.addSession("ses_fresh")), deleteSessionRaw: (id) => L(() => { if (!S.sessions.delete(id)) throw http(404); S.life.engine.observeEvent({ type: "session.deleted", properties: { info: { id } } }); }), readSession: oc.readSession };
    life.rpc = buildHandlers({ ...stubRpcDeps(), oc: rpcOc, handoff: life.engine, tmux: { listProjects: () => L(() => [{ tmuxSession: "proj", windows: S.window ? [{ index: 3, name: "w", opencodeSessionId: S.window.sid }] : [] }]), restampSessionId: (_a, _b, sid) => L(() => { S.window.sid = sid; }), killWindow: () => L(() => { S.window = null; }) } });
    return life;
  }
  S.boot = () => { if (S.life) S.life.alive = false; S.life = boot(); };
  S.live = () => { let t = "ses_p"; const l = S.life.engine._state.links; while (l[t]?.replacedBy) t = l[t].replacedBy; return t; };
  S.boot();
  return S;
}
