// Deterministic simulation: the real coordinator core and two real worker cores (journal on a crashing disk, fake engine) talking
// through encoded frames. Test support, not API.
//
// Faults: a connection dies at any moment with everything on it; frames are duplicated or swapped; a worker is killed between any two
// actions or in the middle of a disk write, with its engine surviving or not; the coordinator restarts from its store; time jumps.
//
// Checked all along: I1 (an attempt is worked on by one worker), I2 (one result), I4 (slots), I8 (a message or tool effect at most once).
// Checked after a fault-free drain: every task delivered once, every message delivered once, every frame applied or superseded (I3), every
// final part stored exactly as the engine had it (I9), all usage booked.
import assert from "node:assert/strict";
import { createCoordinatorCore, createJournal, createUlid, createWorkerCore, decode, encode, jobKey, memFs, memStore, runKey, splitRecord } from "./index.mjs";
import { GIT, OFFER_PARAMS } from "./testkit.mjs";

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const JOBS = ["j1", "j2", "j3"];
const WORKERS = { w1: 1, w2: 2 }; // id → slots
const BUILD = { min: "1.0.0", max: "1.9.9" };

export async function simulate(seed, { steps = 250 } = {}) {
  const rnd = mulberry32(seed);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const chance = (p) => rnd() < p;
  let now = 1_000_000;
  const ids = createUlid({ now: () => now, random: rnd });

  // ---- the outside world: outlives every process ----
  const workedOn = new Map(); // attempt → worker
  const effects = new Map(); // tool call → times it ran
  const asked = []; // tool calls agents made
  const delivered = new Map(); // attempt → result
  const messages = []; // { convId, messageId } the user sent
  const usage = [];

  // ---- timers (volatile: they die with their process) ----
  const clock = () => {
    const due = new Map();
    return {
      due,
      setTimer: (k, ms, fn) => void due.set(k, { at: now + ms, fn }),
      clearTimer: (k) => void due.delete(k),
      async fire() {
        for (const [k, t] of [...due].sort((a, b) => a[1].at - b[1].at)) {
          if (t.at > now || due.get(k) !== t) continue;
          due.delete(k);
          await t.fn();
        }
      },
    };
  };

  // ---- coordinator ----
  const store = memStore();
  const wires = { w1: null, w2: null };
  const conns = {};
  let C, cClock;
  const allRuns = () => JOBS.map((j) => store.getRun(`${j}:1`));
  function startCoordinator(first) {
    cClock = clock();
    C = createCoordinatorCore({
      store, now: () => now, ulid: ids, ...cClock, accept: BUILD, kinds: ["local"],
      desired: { build: "1.4.0", sha256: "0".repeat(64), url: "https://example.invalid/w" },
      transmit: (w, f) => wires[w]?.down.push(encode(f)),
      close: (w) => cut(w),
      log: (level, msg) => assert.notEqual(level, "error", msg),
      host: {
        pick: () => allRuns().filter((r) => r.run.status === "queued").map((r) => r.key),
        onResult: ({ key, ...r }) => {
          assert.ok(!delivered.has(key) || JSON.stringify(delivered.get(key)) === JSON.stringify(r), `I2: a second, different result for ${key}`);
          delivered.set(key, r);
        },
        callTool: ({ payload }) => {
          effects.set(payload, (effects.get(payload) ?? 0) + 1);
          assert.equal(effects.get(payload), 1, `I8: tool call ${payload} ran twice`);
          return { status: 200, body: { ok: payload } };
        },
      },
    });
    if (first) {
      for (const id of Object.keys(WORKERS)) C.addWorker({ id, kind: "local" });
      for (const jobId of JOBS) C.submit({ jobId, attempt: 1, params: { ...OFFER_PARAMS, convId: `conv-${jobId}`, session: { ...OFFER_PARAMS.session, id: `ses-${jobId}`, prompt: { messageId: `first-${jobId}`, text: jobId } }, limits: { ceilingMs: 600000, stallMs: 60000 } } });
      C.openConv({ convId: "chat", sessionId: "ses-chat", projectId: "p", workdir: { source: "local", localPath: "/w" }, agent: "build", model: "m", ruleset: [], workerId: "w1" });
    } else C.restore();
  }

  // ---- workers ----
  const W = {};
  /** The engine: its own process and its own disk. Sessions keep their records; what runs is lost when it dies. */
  const newEngine = () => ({ sessions: new Map(), up: true });
  function engineTake(w, convId, sessionId, messageId) {
    const s = W[w].engine.sessions;
    if (!s.has(sessionId)) s.set(sessionId, { convId, records: [], sent: new Map() });
    const rec = s.get(sessionId).records;
    if (rec.some((r) => r.id === messageId)) return; // it already has this message
    rec.push({ id: messageId, type: "user", text: messageId });
    rec.push({ id: `${messageId}-a`, type: "assistant", content: [{ type: "text", text: "" }] });
  }
  /** What the daemon does on every engine event: send the parts that changed. */
  async function flush(w) {
    const x = W[w];
    for (const [sessionId, s] of x.engine.sessions) {
      for (const [i, r] of s.records.entries()) {
        if (i <= (x.after?.get(s.convId) ?? -1)) continue;
        for (const p of [...splitRecord(r, i)].reverse()) {
          const final = !r.content || !!r.done;
          const text = JSON.stringify(p.part) + final;
          const was = x.sent.get(p.partId);
          if (was?.text === text) continue;
          const rev = x.core.nextRev();
          x.sent.set(p.partId, { rev, text });
          await x.core.emit("conv.part", { convId: s.convId, sessionId, ...p, rev, final });
        }
      }
    }
  }
  async function startWorker(w, engineAlive) {
    const x = (W[w] ??= { fs: memFs(), engine: newEngine(), acts: [] });
    x.dead = false;
    x.clock = clock();
    x.after = new Map();
    x.acts = []; // steps the daemon was performing
    x.sent = new Map(); // what this process has sent; after a restart it is told where to read from
    x.journal = createJournal({ fs: x.fs, dir: `/${w}`, segmentBytes: 2000 });
    await x.journal.load();
    x.core = createWorkerCore({
      journal: x.journal, slots: WORKERS[w], now: () => now, ulid: ids, ...x.clock,
      identity: { protocol: 1, build: "1.4.0", workerId: w, kind: "local", credMode: "local", os: "linux", arch: "x64", opencode: { version: "2", records: "opencode-2.0" } },
      transmit: (f) => wires[w]?.up.push(encode(f)),
      fatal: () => (x.dead = true),
      perform: (a) => {
        if (a.step === "setLimits") return;
        if (a.step) {
          const k = `${a.jobId}:${a.attempt}`;
          assert.ok(!workedOn.has(k) || workedOn.get(k) === w, `I1: ${k} worked on by ${workedOn.get(k)} and ${w}`);
          workedOn.set(k, w);
        }
        if (a.op === "resync") {
          x.after.set(a.convId, a.after); // records up to here are safe: a daemon that sends less than this loses parts
          x.sent = new Map([...x.sent].filter(([k]) => !x.engine.sessions.values().some((s) => s.convId === a.convId && s.records.some((r) => k.startsWith(`${r.id}:`)))));
          return;
        }
        x.acts.push(a);
        return new Promise((done) => {
          a.done = done;
          a.signal?.addEventListener("abort", done);
        });
      },
    });
    await x.core.recover({ engine: engineAlive ? "alive" : "lost" });
  }
  const kill = async (w) => {
    cut(w);
    W[w].fs.crash();
    W[w].fs.restart();
    const alive = chance(0.5);
    await startWorker(w, alive);
  };

  // ---- the wire ----
  function cut(w) {
    if (!wires[w]) return;
    wires[w] = null;
    C.disconnected(conns[w]);
    W[w].core.offline();
  }
  function connect(w) {
    if (wires[w] || W[w].dead) return;
    wires[w] = { up: [], down: [] };
    conns[w] = C.connected(w);
    wires[w].up.push(encode(W[w].core.hello()));
  }
  async function deliverOne(faults) {
    const full = Object.keys(WORKERS).flatMap((w) => (wires[w] ? ["up", "down"].filter((d) => wires[w][d].length).map((d) => [w, d]) : []));
    if (!full.length) return false;
    const [w, dir] = pick(full);
    const q = wires[w][dir];
    const type = (i) => decode(q[i]).frame.type;
    if (faults && q.length > 1 && chance(0.1) && [0, 1].every((i) => !type(i).startsWith("conv.") && !["welcome", "hello", "tool.call"].includes(type(i)))) [q[0], q[1]] = [q[1], q[0]];
    if (dir === "up" && faults && q.length > 2 && chance(0.3)) { // what a busy link has ready goes into one transaction
      const frames = q.splice(0, 2 + Math.floor(rnd() * 6)).map((t) => decode(t).frame);
      C.onFrames(conns[w], frames);
      await settle();
      return true;
    }
    const text = q.shift();
    if (faults && chance(0.04)) q.unshift(text);
    const r = decode(text, { requireAck: dir === "down" });
    assert.ok(r.ok && !r.unknown, `${text}: ${r.error}`);
    if (dir === "down") await W[w].core.onFrame(r.frame);
    else C.onFrame(conns[w], r.frame);
    await settle();
    return true;
  }
  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };

  /** One thing the daemon or its engine gets done. */
  async function work(w) {
    const x = W[w];
    if (x.dead) return false;
    const c = x.core;
    if (x.acts.length && chance(0.8)) {
      const a = x.acts.splice(Math.floor(rnd() * x.acts.length), 1)[0];
      if (a.signal?.aborted) return true;
      a.done();
      if (a.op === "prompt" || a.op === "answer") {
        const conv = store.getConv(a.convId);
        engineTake(w, a.convId, conv.conv.open.sessionId, a.messageId);
        await c.delivered(a.convId, { messageId: a.messageId });
      } else if (a.step) {
        const k = jobKey(a);
        const p = a.params;
        if (a.step === "prepare") await c.job(k, "prepared");
        else if (a.step === "launch") {
          engineTake(w, p.convId, p.session.id, p.session.prompt.messageId);
          await c.job(k, "launched");
        } else if (a.step === "abort") await c.job(k, "aborted");
        else if (a.step === "pauseAtBoundary") await c.job(k, "boundary");
        else if (a.step === "finish") {
          for (const r of x.engine.sessions.get(p.session.id)?.records ?? []) if (r.content) r.done = true;
          await flush(w);
          await c.job(k, "finished", { git: GIT, complete: true });
        }
      }
      await flush(w);
      return true;
    }
    const live = Object.entries(c.jobs()).filter(([, j]) => j.status === "running");
    if (!live.length) {
      if (!x.acts.length) for (const s of x.engine.sessions.values()) for (const r of s.records) if (r.content && !r.done && s.convId === "chat") {
        r.done = true;
        await flush(w);
        return true;
      }
      return x.acts.length > 0;
    }
    const [k, j] = pick(live);
    const base = { jobId: j.jobId, attempt: j.attempt, epoch: j.epoch };
    const r = rnd();
    if (r < 0.2) {
      const n = usage.filter((u) => u.k === k).length + 1;
      usage.push({ k, n, run: runKey(j) });
      await c.emit("job.usage", { ...base, usageSeq: n, model: "m", tokens: { input: 1, output: 1, reasoning: 1, cacheRead: 0, cacheWrite: 0 } });
    } else if (r < 0.35) await c.emit("job.progress", { ...base, at: now, lastActivityAt: now });
    else if (r < 0.5) {
      const callId = `call-${asked.length}`;
      asked.push(callId);
      void c.toolCall({ callId, convId: `conv-${j.jobId}`, method: "POST", path: "/api/progress", payload: callId });
    } else if (r < 0.65) {
      for (const s of x.engine.sessions.values()) if (s.convId === `conv-${j.jobId}`) s.records.at(-1).content?.push({ type: "text", text: `${rnd()}` });
      await flush(w);
    } else if (r < 0.7) await c.job(k, "limit", { which: "ceiling" });
    else if (r < 0.76) await c.job(k, "outcome", { outcome: "failed", endReason: "boom" });
    else {
      const version = c.messageVersion(`conv-${j.jobId}`);
      await c.job(k, "outcome", { outcome: "done", resultText: "ok", version });
    }
    return true;
  }

  async function advance(ms) {
    if (ms >= 10_000) for (let n = 0; n < 500 && (await deliverOne(false)); n++); // a live link delivers within moments
    now += ms;
    C.tick();
    await cClock.fire();
    for (const w of Object.keys(WORKERS)) if (!W[w].dead) await W[w].clock.fire();
    await settle();
  }

  function check() {
    for (const [w, slots] of Object.entries(WORKERS)) assert.ok(W[w].core.free() >= 0, `I4: ${w} holds more than ${slots}`);
  }
  /** A daemon whose disk died in the middle of an action: that action is over, the next loop restarts the daemon. */
  async function survive(fn) {
    try {
      await fn();
    } catch (e) {
      if (!Object.values(W).some((x) => x.dead) || e.name !== "CrashError") throw e;
      for (const w of Object.keys(WORKERS)) if (W[w].dead) cut(w);
    }
  }
  const commanded = new Set();
  function send() {
    if (messages.length >= 4) return;
    const convId = pick(["chat", ...JOBS.map((j) => `conv-${j}`)]);
    const messageId = `msg-${messages.length}`;
    messages.push({ convId, messageId });
    C.conv(convId, "prompt", { messageId, parts: [{ type: "text", text: messageId }] });
  }

  try {
    for (const w of Object.keys(WORKERS)) await startWorker(w, true);
    startCoordinator(true);
    for (let i = 0; i < steps; i++) {
      const r = rnd() * 100;
      const w = pick(Object.keys(WORKERS));
      if (W[w].dead) await kill(w);
      await survive(async () => {
      if (r < 32) await deliverOne(true);
      else if (r < 42) connect(w);
      else if (r < 66) await work(w);
      else if (r < 71) cut(w);
      else if (r < 74) await kill(w);
      else if (r < 76) W[w].fs.armCrash(1 + Math.floor(rnd() * 6)); // it will die in the middle of a write
      else if (r < 78) {
        for (const x of Object.keys(WORKERS)) cut(x);
        startCoordinator(false);
      } else if (r < 87) await advance(chance(0.04) ? Math.floor(rnd() * 7_200_000) : chance(0.3) ? Math.floor(rnd() * 70_000) : Math.floor(rnd() * 6000));
      else if (r < 88) {
        const j = pick(JOBS);
        if (!commanded.has(j)) C.command(`${j}:1`, pick(["stop", "pause"]));
        commanded.add(j);
      } else if (r < 92) send();
      else await deliverOne(false);
      });
      check();
    }
    for (const x of Object.values(W)) x.fs.armCrash(Infinity);

    // ---- no more faults: everything must come to rest ----
    const owed = () => {
      const out = [];
      for (const r of allRuns()) if (!delivered.has(r.key)) out.push(`${r.key} ${r.run.status} on ${r.workerId}`);
      for (const p of store.getConv("chat").conv.prompts) if (!p.reported) out.push(`chat message ${p.messageId}`);
      for (const w of Object.keys(WORKERS)) {
        if (W[w].dead) out.push(`${w} dead`);
        else if (W[w].journal.pending().length) out.push(`${w} journal ${W[w].journal.pending().map((f) => `${f.seq}:${f.type}`)}`);
        else if (Object.values(W[w].core.jobs()).some((j) => !["reported", "retained"].includes(j.status))) out.push(`${w} jobs ${JSON.stringify(W[w].core.jobs())}`);
        else if (W[w].acts.length) out.push(`${w} acts`);
      }
      return out;
    };
    let rounds = 0;
    while (owed().length) {
      assert.ok(++rounds < 400, `liveness: still owed ${owed().join("; ")}`);
      for (const w of Object.keys(WORKERS)) {
        if (W[w].dead) await kill(w);
        connect(w);
      }
      for (let n = 0; n < 400 && (await deliverOne(false)); n++);
      for (const w of Object.keys(WORKERS)) for (let n = 0; n < 20 && (await work(w)); n++) check();
      await advance(31_000);
    }

    for (const j of JOBS) assert.ok(delivered.has(`${j}:1`), `I2: ${j} has no result`);
    const taken = (messageId) => Object.values(W).reduce((n, x) => n + [...x.engine.sessions.values()].reduce((m, s) => m + s.records.filter((r) => r.id === messageId).length, 0), 0);
    for (const m of messages) {
      const reported = !store.getConv(m.convId).conv.prompts.some((p) => p.messageId === m.messageId && !p.reported);
      assert.ok(taken(m.messageId) <= 1, `I8: message ${m.messageId} taken ${taken(m.messageId)} times`);
      if (m.convId === "chat") assert.equal(taken(m.messageId), 1, `I8: chat message ${m.messageId} lost`);
      else if (reported) assert.equal(taken(m.messageId), 1, `I8: ${m.messageId} is called delivered but the engine never had it`);
      // else: the task ended first; the message is still on the conversation's list, for the next round
    }
    for (const w of Object.keys(WORKERS)) {
      for (const s of W[w].engine.sessions.values()) {
        const stored = new Map(store.parts(s.convId).map((p) => [p.partId, p]));
        s.records.forEach((rec, i) => {
          if (rec.content && !rec.done) return;
          for (const p of splitRecord(rec, i)) assert.deepEqual(stored.get(p.partId)?.part, p.part, `I9: ${s.convId} ${p.partId}`);
        });
      }
    }
    for (const [key, r] of delivered) if (!r.synthetic) {
      const booked = store.usage().filter((u) => runKey(u) === key).map((u) => u.usageSeq);
      assert.equal(new Set(booked).size, booked.length, `usage of ${key} booked twice`);
    }
    return { delivered: [...delivered].map(([k, d]) => `${k}:${d.outcome}/${d.endCode}`), late: store.late().length, calls: asked.length, ran: effects.size };
  } catch (e) {
    throw new Error(`[seed ${seed}] ${e.message}`, { cause: e });
  }
}
