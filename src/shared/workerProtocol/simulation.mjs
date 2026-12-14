// Deterministic simulation of a coordinator and two workers talking through the real
// protocol package (frames, reducers, journal, ack tracker). Test support, not API.
//
// Faults: a connection drops (also whenever a frame is "lost" or a D-frame arrives with a gap),
// frames are duplicated or reordered, a worker is SIGKILLed (journal and job state survive, opencode
// does not), the coordinator restarts from its last persisted snapshot, the clock jumps.
// Rules the harness keeps because a real WebSocket gives them for free: frames are never lost
// without the connection dying, and conv.open / conv.prompt are not reordered with each other.
//
// Invariants checked while running (I1 I2 I3 I4 I8) and, after a fault-free drain, liveness:
// every job delivered exactly once, every D-frame applied, every prompt delivered once.

import assert from "node:assert/strict";
import {
  FRAME_TYPES, createAckTracker, checkHello, createJournal, createUlid, decode, draft, encode, helloEntry,
  holdsSlot, initialConv, initialRun, initialWorker, initialWorkerConv, jobKey, memFs, reconcileAction,
  reduceConv, reduceJob, reduceRun, reduceWorker, reduceWorkerConv, respondToOffer, stamp, supersededBy,
} from "./index.mjs";
import { OFFER_PARAMS, GIT } from "./testkit.mjs";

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
const ACCEPT = { min: "1.0.0", max: "1.9.9" };
const CEILING = 600000;
const ACTIVE_JOB = ["preparing", "launching", "running", "pausing", "stopping"];

export async function simulate(seed, { steps = 250 } = {}) {
  const rnd = mulberry32(seed);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const chance = (p) => rnd() < p;
  let now = 1_000_000;
  const newId = createUlid({ now: () => now, random: rnd });

  // ---- ground truth (outside any persisted state) ----
  const starts = new Map(); // I1
  const applied = new Map(); // I3: `${w}:${seq}` → times applied
  const opencodeRecv = new Map(); // I8: messageId → times delivered to opencode
  const usageEmitted = []; // { jobId, epoch, usageSeq, workerId, seq }
  const issuedPrompts = [];
  const userCmdDone = new Set();

  // ---- network ----
  const conns = { w1: null, w2: null };
  const disconnect = (w) => {
    conns[w] = null;
    if (W[w]) W[w].welcomed = false;
  };

  // ================= coordinator =================
  const mkParams = (jobId) => ({
    ...OFFER_PARAMS,
    convId: `conv-${jobId}`,
    session: { ...OFFER_PARAMS.session, prompt: { messageId: `msg-${jobId}`, text: jobId } },
    limits: { ceilingMs: CEILING, stallMs: 60000 },
  });
  const freshC = () => ({
    runs: Object.fromEntries(JOBS.map((j) => [j, initialRun({ jobId: j, attempt: 1 })])),
    links: Object.fromEntries(Object.keys(WORKERS).map((w) => [w, initialWorker({ workerId: w, kind: "local" })])),
    acks: { w1: 0, w2: 0 },
    conv: initialConv({ convId: "chat-1", sessionId: "ses-chat", projectId: "p", workdir: { localPath: "/w" }, agent: "build", model: "m", ruleset: [], workerId: "w1" }),
    timers: [], // { owner, name, due }
    delivered: [],
    late: [],
    usage: [],
  });
  let C = freshC();
  let savedC = JSON.stringify(C);
  let trackers = mkTrackers();
  function mkTrackers() {
    return Object.fromEntries(Object.keys(WORKERS).map((w) => [w, createAckTracker(C.acks[w])]));
  }
  const persistC = () => {
    savedC = JSON.stringify(C);
  };

  const cSend = (w, d) => {
    const c = conns[w];
    if (!c) return;
    const f = stamp(d, { id: newId(), ack: trackers[w].ack() });
    c.c2w.push(encode(f));
  };
  const setTimerC = (owner, name, ms) => {
    C.timers = C.timers.filter((t) => !(t.owner === owner && t.name === name));
    C.timers.push({ owner, name, due: now + ms });
  };
  const clearTimerC = (owner, name) => {
    C.timers = C.timers.filter((t) => !(t.owner === owner && t.name === name));
  };

  function runEvent(jobId, event, dest) {
    const before = C.runs[jobId];
    const { state, effects } = reduceRun(before, event);
    C.runs[jobId] = state;
    const to = dest ?? before.workerId;
    for (const e of effects) {
      if (e.send) to && cSend(to, e.send);
      else if (e.setTimer) setTimerC(`run:${jobId}`, e.setTimer.name, e.setTimer.ms);
      else if (e.clearTimer) clearTimerC(`run:${jobId}`, e.clearTimer);
      else if (e.deliverResult) {
        const d = e.deliverResult;
        assert.equal(C.delivered.filter((x) => x.jobId === d.jobId && x.attempt === d.attempt).length, 0, `I2: second result delivered for ${d.jobId}`);
        C.delivered.push(d);
      } else if (e.bookUsage) {
        const u = e.bookUsage;
        assert.equal(C.usage.filter((x) => x.jobId === u.jobId && x.usageSeq === u.usageSeq).length, 0, `usage ${u.usageSeq} of ${u.jobId} booked twice`);
        C.usage.push(u);
      } else if (e.storeLate) C.late.push(e.storeLate);
      else if (e.log) assert.notEqual(e.log.level, "error", `run reducer: ${e.log.msg}`);
    }
  }

  function linkEvent(w, event) {
    const { state, effects } = reduceWorker(C.links[w], event);
    C.links[w] = state;
    for (const e of effects) {
      if (e.send) cSend(w, e.send);
      else if (e.close) disconnect(w);
      else if (e.workerEvent) {
        const ev = e.workerEvent.name;
        for (const jobId of JOBS) {
          const r = C.runs[jobId];
          if (r.workerId !== w) continue;
          if (ev === "unreachable") runEvent(jobId, { kind: "cmd", name: "workerUnreachable", remainingCeilingMs: CEILING }, w);
          else if (ev === "online") runEvent(jobId, { kind: "cmd", name: "workerReachable" }, w);
          else if (ev === "lost" || ev === "revoked") runEvent(jobId, { kind: "cmd", name: "workerGone", reason: ev, now }, w);
        }
        if (ev === "unreachable") disconnect(w); // 45 s of silence: the gateway closes the socket
      }
    }
  }

  function convEvent(event) {
    const { state, effects } = reduceConv(C.conv, event);
    C.conv = state;
    for (const e of effects) if (e.send) cSend(state.workerId, e.send);
  }

  function coordHello(w, f) {
    const chk = checkHello(f, { accept: ACCEPT, protocol: 1 });
    assert.equal(chk.ok, true);
    linkEvent(w, { kind: "frame", frame: f, now });
    if (conns[w] === null) return; // refused
    const reported = new Map(f.body.runs.map((r) => [r.jobId, r]));
    for (const jobId of JOBS) {
      const r = C.runs[jobId];
      if (r.workerId !== w || (r.status !== "assigned" && r.status !== "running")) continue;
      const rep = reported.get(jobId);
      runEvent(jobId, { kind: "cmd", name: "helloReport", reported: rep && rep.epoch === r.epoch ? rep : null, now }, w);
    }
    const reconcile = f.body.runs
      .filter((r) => C.runs[r.jobId])
      .map((r) => ({ jobId: r.jobId, attempt: r.attempt, epoch: r.epoch, action: reconcileAction(C.runs[r.jobId], r) }));
    cSend(w, draft("welcome", {
      ack: trackers[w].ack(), serverTime: now,
      desired: { build: "1.4.0", sha256: "0".repeat(64), url: "https://example.invalid/w" },
      accept: ACCEPT, timers: { heartbeatMs: 15000, deadAfterMs: 45000, idleAfterMs: 600000 }, reconcile,
    }));
    for (const jobId of JOBS) {
      const r = C.runs[jobId];
      if (r.workerId === w) runEvent(jobId, { kind: "cmd", name: "resync" }, w);
    }
    if (C.conv.workerId === w) convEvent({ kind: "cmd", name: "resync" });
  }

  function coordFrame(w, f) {
    if (f.type === "hello") return coordHello(w, f);
    const t = FRAME_TYPES[f.type];
    if (t.durable) {
      const v = trackers[w].offer(f.seq);
      if (v === "duplicate") return;
      if (v === "gap") return disconnect(w);
      C.acks[w] = trackers[w].ack();
      const key = `${w}:${f.seq}`;
      applied.set(key, (applied.get(key) ?? 0) + 1);
      assert.equal(applied.get(key), 1, `I3: D-frame ${key} applied twice`);
    }
    linkEvent(w, { kind: "frame", frame: f, now });
    if (f.type === "claim") {
      const inflight = JOBS.filter((j) => C.runs[j].workerId === w && ["offered", "assigned", "running"].includes(C.runs[j].status)).length;
      const next = JOBS.find((j) => C.runs[j].status === "queued");
      if (next && inflight < f.body.free) runEvent(next, { kind: "cmd", name: "offer", workerId: w, params: mkParams(next) }, w);
    } else if (f.type.startsWith("job.") || f.type === "accept" || f.type === "decline") {
      runEvent(f.body.jobId, { kind: "frame", frame: f, workerId: w, now }, w);
    } else if (f.type.startsWith("conv.")) {
      convEvent({ kind: "frame", frame: f, workerId: w });
    }
  }

  // ================= workers =================
  const W = {};
  function mkWorker(w) {
    const fs = memFs();
    W[w] = {
      id: w, slots: WORKERS[w], fs, journal: createJournal({ fs, dir: `/${w}/journal` }), welcomed: false,
      P: { jobs: {}, convs: {}, timers: [], usageN: {} }, saved: null,
    };
    W[w].saved = JSON.stringify(W[w].P);
    return W[w].journal.load();
  }
  const persistW = (w) => {
    W[w].saved = JSON.stringify(W[w].P);
  };
  const held = (w) => Object.values(W[w].P.jobs).filter(holdsSlot).length;

  async function wEmit(w, d) {
    const x = W[w];
    const t = FRAME_TYPES[d.type];
    const stamped = stamp(d, { id: newId() });
    if (!t.durable) {
      conns[w] && x.welcomed && conns[w].w2c.push(encode(stamped));
      return;
    }
    const seq = await x.journal.append(stamped);
    const out = { ...stamped, seq };
    if (conns[w] && x.welcomed) conns[w].w2c.push(encode(out));
    if (d.type === "job.result") {
      const key = jobKey(d.body);
      const j = x.P.jobs[key];
      if (j) x.P.jobs[key] = reduceJob(j, { kind: "cmd", name: "journaled", frameType: "job.result", seq }).state;
    }
    if (d.type === "job.usage") usageEmitted.push({ ...d.body, workerId: w, seq });
  }

  async function jobEvent(w, key, event) {
    const x = W[w];
    const { state, effects } = reduceJob(x.P.jobs[key], { now, ...event });
    x.P.jobs[key] = state;
    await jobEffects(w, key, effects);
  }
  async function jobEffects(w, key, effects) {
    const x = W[w];
    for (const e of effects) {
      if (e.send) await wEmit(w, e.send);
      else if (e.setTimer) {
        x.P.timers = x.P.timers.filter((t) => !(t.key === key && t.name === e.setTimer.name));
        x.P.timers.push({ key, name: e.setTimer.name, due: now + e.setTimer.ms });
      } else if (e.clearTimer) x.P.timers = x.P.timers.filter((t) => !(t.key === key && t.name === e.clearTimer));
      else if (e.run && e.run.step === "prepare") {
        const k = `${e.run.jobId}:${e.run.attempt}`;
        starts.set(k, (starts.get(k) ?? 0) + 1);
        assert.ok(starts.get(k) <= 1, `I1: ${k} started twice (on ${w})`);
      }
    }
  }

  async function workerFrame(w, f) {
    const x = W[w];
    if (f.ack !== undefined) {
      if (f.ack > x.journal.ackedSeq()) await x.journal.trim(Math.min(f.ack, x.journal.lastSeq()));
      for (const [key, j] of Object.entries(x.P.jobs)) if (j.status === "reported") await jobEvent(w, key, { kind: "cmd", name: "ack", ack: f.ack });
    }
    switch (f.type) {
      case "welcome": {
        x.welcomed = true;
        for (const f2 of x.journal.pending()) conns[w].w2c.push(encode(f2));
        for (const key of Object.keys(x.P.jobs)) await jobEvent(w, key, { kind: "frame", frame: f });
        const free = x.slots - held(w);
        if (free > 0) await wEmit(w, draft("claim", { free }));
        break;
      }
      case "offer": {
        const b = f.body;
        for (const s of supersededBy(b, x.P.jobs)) await jobEvent(w, s.key, s.event);
        const key = jobKey(b);
        if (x.P.jobs[key]) break; // duplicate offer: its accept (or decline) is already on its way
        const r = respondToOffer(b, { free: x.slots - held(w) });
        if (r.state) x.P.jobs[key] = r.state;
        await jobEffects(w, key, r.effects);
        break;
      }
      case "start":
      case "withdraw":
      case "job.cancel":
      case "job.limits": {
        const key = jobKey(f.body);
        if (x.P.jobs[key]) await jobEvent(w, key, { kind: "frame", frame: f });
        break;
      }
      case "conv.open":
      case "conv.prompt":
      case "conv.abort":
      case "conv.answer": {
        const id = f.body.convId;
        x.P.convs[id] ??= initialWorkerConv({ convId: id });
        const { state, effects } = reduceWorkerConv(x.P.convs[id], { kind: "frame", frame: f });
        x.P.convs[id] = state;
        for (const e of effects) {
          if (e.toOpencode?.op === "prompt") {
            const m = e.toOpencode.messageId;
            opencodeRecv.set(m, (opencodeRecv.get(m) ?? 0) + 1);
            assert.ok(opencodeRecv.get(m) <= 1, `I8: prompt ${m} reached opencode twice`);
            // opencode stores the user message; the daemon reports it as a final part
            await wEmit(w, draft("conv.part", { convId: id, sessionId: "ses-chat", messageId: m, partId: `${m}-u`, rev: 0, final: true, part: { text: "hi" } }));
          }
        }
        break;
      }
      case "ping":
        await wEmit(w, draft("pong", { t: f.body.t }));
        break;
      default:
    }
  }

  const helloBody = (w) => ({
    protocol: 1, build: "1.4.0", workerId: w, kind: "local", credMode: "local", os: "linux", arch: "x64",
    capacity: { slots: WORKERS[w], ptys: 2 }, opencode: { version: "1.0.0" }, lastAck: W[w].journal.ackedSeq(),
    runs: Object.values(W[w].P.jobs).map(helloEntry).filter(Boolean),
    convs: Object.values(W[w].P.convs).filter((c) => c.opened).map((c) => ({ convId: c.convId, sessionId: "ses-chat", state: "idle" })),
    ptys: [],
  });

  async function workerInternalStep(w) {
    const x = W[w];
    const keys = Object.keys(x.P.jobs).filter((k) => ["preparing", "launching", "running", "pausing", "stopping", "finishing"].includes(x.P.jobs[k].status));
    if (keys.length === 0) return false;
    const key = pick(keys);
    const j = x.P.jobs[key];
    switch (j.status) {
      case "preparing": await jobEvent(w, key, { kind: "cmd", name: "prepared" }); break;
      case "launching": await jobEvent(w, key, { kind: "cmd", name: "launched" }); break;
      case "pausing": await jobEvent(w, key, { kind: "cmd", name: "boundary" }); break;
      case "stopping": await jobEvent(w, key, { kind: "cmd", name: "aborted" }); break;
      case "finishing":
        await jobEvent(w, key, { kind: "cmd", name: "finished", git: GIT });
        if (x.welcomed && x.slots - held(w) > 0) await wEmit(w, draft("claim", { free: x.slots - held(w) }));
        break;
      case "running": {
        const r = rnd();
        if (r < 0.2) {
          const n = (x.P.usageN[key] = (x.P.usageN[key] ?? 0) + 1);
          await wEmit(w, draft("job.usage", { jobId: j.jobId, attempt: j.attempt, epoch: j.epoch, usageSeq: n, model: "m", tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }));
        } else if (r < 0.3) {
          await wEmit(w, draft("job.progress", { jobId: j.jobId, attempt: j.attempt, epoch: j.epoch, at: now, lastActivityAt: now }));
        } else if (r < 0.35) await jobEvent(w, key, { kind: "cmd", name: "limit", which: "ceiling" });
        else if (r < 0.42) await jobEvent(w, key, { kind: "cmd", name: "outcome", outcome: "failed", endReason: "boom" });
        else await jobEvent(w, key, { kind: "cmd", name: "outcome", outcome: "done", resultText: "ok" });
        break;
      }
      default:
    }
    return true;
  }

  async function workerRestart(w) {
    const x = W[w];
    disconnect(w);
    x.fs.crash();
    x.fs.restart();
    x.journal = createJournal({ fs: x.fs, dir: `/${w}/journal` });
    await x.journal.load();
    x.P = JSON.parse(x.saved);
    for (const key of Object.keys(x.P.jobs)) if (ACTIVE_JOB.includes(x.P.jobs[key].status)) await jobEvent(w, key, { kind: "cmd", name: "opencodeLost" });
  }

  // ================= actions =================
  const queuesOf = () =>
    Object.keys(WORKERS).flatMap((w) => (conns[w] ? [[w, "w2c"], [w, "c2w"]] : [])).filter(([w, d]) => conns[w][d].length > 0);

  async function deliverOne({ faults }) {
    const qs = queuesOf();
    if (qs.length === 0) return false;
    const [w, dir] = pick(qs);
    const q = conns[w][dir];
    if (faults && q.length > 1 && chance(0.1)) {
      const types = (i) => decode(q[i]).frame?.type ?? "";
      const ok = (i) => !types(i).startsWith("conv.") && types(i) !== "welcome" && types(i) !== "hello";
      if (ok(0) && ok(1)) [q[0], q[1]] = [q[1], q[0]];
    }
    const text = q.shift();
    if (faults && chance(0.04)) q.unshift(text); // duplicate: deliver now and again later
    const c = conns[w];
    const r = decode(text, { requireAck: dir === "c2w" });
    assert.equal(r.ok, true, `bad frame on the wire: ${text} ${r.error}`);
    assert.equal(r.unknown, undefined);
    if (dir === "c2w") await workerFrame(w, r.frame);
    else if (c === conns[w]) coordFrame(w, r.frame);
    return true;
  }

  async function connect(w) {
    if (conns[w]) return;
    const x = W[w];
    x.welcomed = false;
    conns[w] = { c2w: [], w2c: [] };
    conns[w].w2c.push(encode(stamp(draft("hello", helloBody(w)), { id: newId() })));
  }

  async function advance(ms) {
    // A live connection delivers within moments: don't let a long clock jump overtake frames in flight.
    if (ms >= 10_000) for (let n = 0; n < 500 && (await deliverOne({ faults: false })); n++);
    now += ms;
    for (const w of Object.keys(WORKERS)) linkEvent(w, { kind: "tick", now });
    const due = C.timers.filter((t) => t.due <= now).sort((a, b) => a.due - b.due);
    for (const t of due) {
      if (!C.timers.includes(t)) continue;
      C.timers = C.timers.filter((x) => x !== t);
      if (t.owner.startsWith("run:")) runEvent(t.owner.slice(4), { kind: "timer", name: t.name, now }, undefined);
    }
    for (const w of Object.keys(WORKERS)) {
      const x = W[w];
      for (const t of x.P.timers.filter((t) => t.due <= now)) {
        x.P.timers = x.P.timers.filter((y) => y !== t);
        if (x.P.jobs[t.key]) await jobEvent(w, t.key, { kind: "timer", name: t.name });
      }
    }
  }

  async function userCommand() {
    const jobId = pick(JOBS);
    const name = pick(["stop", "pause"]);
    if (userCmdDone.has(jobId)) return;
    userCmdDone.add(jobId);
    runEvent(jobId, { kind: "cmd", name, now }, C.runs[jobId].workerId);
  }
  // The coordinator's view of a worker's free slots can be stale (claims cross offers): offer anyway.
  function racingOffer() {
    const jobId = JOBS.find((j) => C.runs[j].status === "queued");
    const w = pick(Object.keys(WORKERS));
    if (jobId && conns[w] && C.links[w].status === "online") runEvent(jobId, { kind: "cmd", name: "offer", workerId: w, params: mkParams(jobId) }, w);
  }
  function issuePrompt() {
    if (issuedPrompts.length >= 2) return;
    const messageId = `chat-msg-${issuedPrompts.length + 1}`;
    issuedPrompts.push(messageId);
    convEvent({ kind: "cmd", name: "prompt", messageId, parts: [{ type: "text", text: messageId }] });
  }

  function dump() {
    const lines = [`now=${now}`];
    for (const j of JOBS) lines.push(`run ${j}: ${JSON.stringify({ ...C.runs[j], usageSeqs: undefined })}`);
    for (const w of Object.keys(WORKERS)) {
      lines.push(`link ${w}: ${C.links[w].status} conn=${conns[w] ? `c2w${conns[w].c2w.length}/w2c${conns[w].w2c.length}` : "none"} welcomed=${W[w].welcomed} ack=${trackers[w].ack()} journal=${W[w].journal.lastSeq()}/${W[w].journal.ackedSeq()}`);
      for (const [k, j] of Object.entries(W[w].P.jobs)) lines.push(`  ${w} job ${k}: ${j.status} timers=${j.timers}`);
    }
    lines.push(`conv: ${JSON.stringify(C.conv.prompts)} status=${C.conv.status}; issued=${issuedPrompts}; opencode=${JSON.stringify([...opencodeRecv])}`);
    return lines.join("\n");
  }

  function checkInvariants() {
    for (const w of Object.keys(WORKERS)) assert.ok(held(w) <= WORKERS[w], `I4: ${w} holds ${held(w)} jobs with ${WORKERS[w]} slots`);
    for (const [k, n] of starts) assert.ok(n <= 1, `I1 ${k}`);
    for (const j of JOBS) assert.ok(C.delivered.filter((d) => d.jobId === j).length <= 1, `I2 ${j}`);
  }

  // ================= run =================
  await mkWorker("w1");
  await mkWorker("w2");
  const done = () =>
    JOBS.every((j) => C.runs[j].status === "terminal") &&
    issuedPrompts.length === 2 &&
    C.conv.prompts.every((p) => p.reported) &&
    // nothing still owed by a worker (stale attempts included): every journalled D-frame applied and trimmed
    Object.keys(WORKERS).every((w) => held(w) === 0 && trackers[w].ack() === W[w].journal.lastSeq() && W[w].journal.ackedSeq() === trackers[w].ack());

  try {
    for (let i = 0; i < steps; i++) {
      const r = rnd() * 100;
      const w = pick(Object.keys(WORKERS));
      if (r < 28) await deliverOne({ faults: true });
      else if (r < 40) await connect(w);
      else if (r < 62) await workerInternalStep(w);
      else if (r < 68) {
        if (conns[w] && W[w].welcomed && W[w].slots - held(w) > 0) await wEmit(w, draft("claim", { free: W[w].slots - held(w) }));
      } else if (r < 71) disconnect(w);
      else if (r < 73) {
        // a frame is lost: the connection dies with it
        if (conns[w]) {
          const d = pick(["c2w", "w2c"]);
          if (conns[w][d].length) disconnect(w);
        }
      } else if (r < 75) await workerRestart(w);
      else if (r < 77) {
        disconnect("w1");
        disconnect("w2");
        C = JSON.parse(savedC);
        trackers = mkTrackers();
      } else if (r < 85) await advance(chance(0.04) ? Math.floor(rnd() * 7_200_000) : chance(0.3) ? Math.floor(rnd() * 70_000) : Math.floor(rnd() * 6000));
      else if (r < 88) await userCommand();
      else if (r < 91) {
        if (chance(0.5)) issuePrompt();
        else racingOffer();
      }
      else await deliverOne({ faults: false });
      persistC();
      for (const x of Object.keys(WORKERS)) persistW(x);
      checkInvariants();
    }

    // ---- drain: no faults; everything must settle ----
    while (issuedPrompts.length < 2) issuePrompt();
    persistC();
    let rounds = 0;
    while (!done()) {
      assert.ok(++rounds < 1500, `liveness: the system did not settle\n${dump()}`);
      for (const w of Object.keys(WORKERS)) {
        if (!conns[w]) await connect(w);
      }
      let moved = 0;
      while (await deliverOne({ faults: false })) {
        persistC();
        for (const x of Object.keys(WORKERS)) persistW(x);
        checkInvariants();
        if (++moved > 400) break;
      }
      for (const w of Object.keys(WORKERS)) {
        while (await workerInternalStep(w)) {
          persistW(w);
          checkInvariants();
        }
        if (conns[w] && W[w].welcomed && W[w].slots - held(w) > 0) await wEmit(w, draft("claim", { free: W[w].slots - held(w) }));
      }
      await advance(31_000);
      persistC();
      for (const x of Object.keys(WORKERS)) persistW(x);
    }

    for (let n = 0; n < 500 && (await deliverOne({ faults: false })); n++);
    persistC();

    // ---- final assertions ----
    for (const j of JOBS) assert.equal(C.delivered.filter((d) => d.jobId === j).length, 1, `I2: ${j} delivered ${C.delivered.filter((d) => d.jobId === j).length} times`);
    for (const m of issuedPrompts) assert.equal(opencodeRecv.get(m) ?? 0, 1, `I8: prompt ${m} reached opencode ${opencodeRecv.get(m) ?? 0} times`);
    for (const w of Object.keys(WORKERS)) {
      assert.equal(trackers[w].ack(), W[w].journal.lastSeq(), `I3: ${w} applied up to ${trackers[w].ack()} but journalled ${W[w].journal.lastSeq()}\n${dump()}\npending=${JSON.stringify(W[w].journal.pending().map((f) => [f.seq, f.type]))}`);
      for (let s = 1; s <= W[w].journal.lastSeq(); s++) assert.equal(applied.get(`${w}:${s}`), 1, `I3: ${w}:${s} applied ${applied.get(`${w}:${s}`) ?? 0} times`);
    }
    for (const d of C.delivered.filter((x) => !x.synthetic)) {
      for (const u of usageEmitted.filter((e) => e.jobId === d.jobId && e.epoch === d.epoch && e.workerId === d.workerId)) {
        assert.ok(C.usage.some((b) => b.jobId === u.jobId && b.usageSeq === u.usageSeq), `usage ${u.usageSeq} of ${u.jobId} was never booked`);
      }
    }
    return { delivered: C.delivered.map((d) => `${d.jobId}:${d.outcome}`), late: C.late.length, starts: starts.size };
  } catch (e) {
    throw new Error(`[seed ${seed}] ${e.message}`, { cause: e });
  }
}
