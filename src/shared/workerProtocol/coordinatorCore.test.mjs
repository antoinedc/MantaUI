import test from "node:test";
import assert from "node:assert/strict";
import { createCoordinatorCore, createJournal, createWorkerCore, memFs, memStore } from "./index.mjs";
import { OFFER_PARAMS } from "./testkit.mjs";
import { SKILL_FOLDERS } from "./knows.mjs";

/** One worker holding one running task, on a store that can fail. */
function rig(more = {}) {
  const store = memStore();
  const log = [];
  const tx = store.tx;
  const s = { ...store, commits: 0, tx: (fn) => tx(() => { const v = fn(); s.fail?.(); s.commits += 1; return v; }) };
  let n = 0;
  const id = () => String(++n).padStart(26, "0");
  const core = createCoordinatorCore({
    store: s, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, accept: { min: "1.0.0", max: "1.0.0" }, kinds: ["local"], desired: { build: "1.0.0", sha256: "", url: "" },
    transmit: (w, f) => log.push(f.type), close: (w, code) => log.push(`close ${code}`), host: { pick: () => [], onResult() {}, callTool() {}, onPart: () => log.push("told"), ...more },
  });
  core.addWorker({ id: "w1", kind: "local" });
  const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c" } });
  const conn = core.connected("w1");
  let seq = 0;
  const f = (type, body, durable = true) => ({ v: 1, type, id: id(), ...(durable ? { seq: ++seq } : {}), body });
  core.onFrame(conn, f("hello", { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] }, false));
  core.offer(key, "w1");
  const ids = { jobId: "j", attempt: 1, epoch: 1 };
  core.onFrame(conn, f("accept", ids));
  core.onFrame(conn, f("job.state", { ...ids, state: "running", at: 1 }));
  log.length = 0;
  const part = (i, extra = {}) => f("conv.part", { convId: "c", sessionId: OFFER_PARAMS.session.id, messageId: `m${i}`, messageSeq: i, partId: `m${i}:0`, ordinal: 0, rev: 1, final: true, part: { i }, ...extra });
  return { core, store: s, conn, part, log };
}

test("frames that came together share one transaction; nothing is said or told before it is stored", () => {
  const { core, store, conn, part, log } = rig();
  const frames = Array.from({ length: 100 }, (_, i) => part(i));
  const before = store.commits;
  store.fail = () => assert.deepEqual(log, [], "still inside the transaction");
  core.onFrames(conn, frames);
  assert.equal(store.commits - before, 1);
  assert.equal(store.parts("c").length, 100);
  assert.ok(log.includes("ack") && log.filter((x) => x === "told").length === 100);
});

test("a batch that can't be stored throws, and nothing of it was acknowledged", () => {
  const { core, store, conn, part, log } = rig();
  store.fail = () => { throw new Error("disk full"); };
  assert.throws(() => core.onFrames(conn, Array.from({ length: 70 }, (_, i) => part(i))), /disk full/);
  assert.deepEqual(log, []);
  assert.equal(store.parts("c").length, 0);
});

test("a bad part in a batch costs the link, not the good frames before it", () => {
  const { core, store, conn, part, log } = rig();
  core.onFrames(conn, [part(0), part(1), part(2, { part: "{no", chunk: 0, of: 2 }), part(2, { part: "json", chunk: 1, of: 2 }), part(3)]);
  assert.deepEqual(store.parts("c").map((p) => p.part.i), [0, 1]);
  assert.equal(log.at(-1), "close 4400");
  assert.equal(store.getWorker("w1").applied, 5, "the first chunk was a good frame; the frame that completes nonsense is not counted");
});

test("addWorker again changes nothing", () => {
  const { core, store } = rig();
  const row = store.getWorker("w1");
  core.addWorker({ id: "w1", kind: "local", jobId: "other" });
  assert.deepEqual(store.getWorker("w1"), row);
});

for (const restarted of [false, true]) {
  test(`a stop during a link cut takes effect after it${restarted ? ", also across a coordinator restart" : ""}, and doesn't stop a later message`, () => {
    const store = memStore();
    let n = 0;
    const id = () => String(++n).padStart(26, "0");
    const sent = [];
    const boot = () => createCoordinatorCore({
      store, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, kinds: ["local"], accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "", url: "" },
      transmit: (_w, f) => sent.push(f), close() {}, host: { pick: () => [], onResult() {}, callTool() {} },
    });
    let core = boot();
    let conn, seq = 0, epoch = 1;
    const f = (type, body, durable = true) => ({ v: 1, type, id: id(), ...(durable ? { seq: ++seq } : {}), body });
    const connect = () => {
      conn = core.connected("w1");
      core.onFrame(conn, f("hello", { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [{ jobId: "j", attempt: 1, epoch, state: "running" }], convs: [], ptys: [] }, false));
    };
    const prompt = (messageId) => core.conv("c", "prompt", { messageId, parts: [{ type: "text", text: messageId }] });
    core.addWorker({ id: "w1", kind: "local" });
    const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c" } });
    connect();
    core.offer(key, "w1");
    core.onFrame(conn, f("accept", { jobId: "j", attempt: 1, epoch }));
    core.onFrame(conn, f("job.state", { jobId: "j", attempt: 1, epoch, state: "running", at: 1 }));
    core.onFrame(conn, f("conv.status", { convId: "c", state: "busy", at: 1 }));

    core.disconnected(conn);
    prompt("before");
    core.conv("c", "abort");
    prompt("after");
    if (restarted) {
      core = boot();
      core.restore();
    }
    sent.length = 0;
    connect();
    const said = () => sent.filter((x) => x.type === "conv.prompt" || x.type === "conv.abort").map((x) => x.body.messageId ?? "stop");
    assert.deepEqual(said(), ["before", "stop", "after"]);
    core.onFrame(conn, f("conv.status", { convId: "c", state: "idle", outcome: "interrupted", at: 2 }));
    core.disconnected(conn);
    sent.length = 0;
    connect();
    assert.ok(!said().includes("stop"), "the turn is over");
  });
}

for (const accepted of [true, false]) {
  test(`a worker given up ${accepted ? "while its run works" : "before it accepted its run"}: one result, machine-lost, and its credential is revoked`, async () => {
    const results = [];
    const store = memStore();
    let n = 0;
    const id = () => String(++n).padStart(26, "0");
    const core = createCoordinatorCore({
      store, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, kinds: ["local"], accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "", url: "" },
      transmit() {}, close() {}, host: { pick: () => [], onResult: (r) => results.push(r), callTool() {} },
    });
    core.addWorker({ id: "w1", kind: "local" });
    const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c" } });
    const conn = core.connected("w1");
    let seq = 0;
    const f = (type, body, durable = true) => ({ v: 1, type, id: id(), ...(durable ? { seq: ++seq } : {}), body });
    core.onFrame(conn, f("hello", { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] }, false));
    core.offer(key, "w1");
    if (accepted) core.onFrame(conn, f("accept", { jobId: "j", attempt: 1, epoch: 1 }));
    core.giveUp(key, "w1", "silent");
    core.giveUp(key, "w1", "silent");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(results.map((r) => [r.outcome, r.endCode]), [["failed", "machine-lost"]]);
    assert.equal(store.getRun(key).run.status, "terminal");
    assert.equal(core.linkState("w1"), "revoked");
  });
}

test("a worker is offered only the new file places it says it knows", () => {
  const pack = [".agents/skills/s/SKILL.md", ".local/bin/tool", "bin/x", ".claude/skills/c/SKILL.md"].map((path) => ({ path, sha256: "a", bytes: 1 }));
  for (const [knows, want] of [[undefined, 1], [["commands"], 3], [["commands", "paths"], 4]]) {
    const store = memStore();
    const sent = [];
    let n = 0;
    const id = () => String(++n).padStart(26, "0");
    const core = createCoordinatorCore({ store, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, accept: { min: "1.0.0", max: "1.0.0" }, kinds: ["local"], desired: { build: "1.0.0", sha256: "", url: "" }, transmit: (w, f) => sent.push(f), close() {}, host: { pick: () => [], onResult() {}, callTool() {} } });
    core.addWorker({ id: "w1", kind: "local" });
    const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c", pack } });
    const conn = core.connected("w1");
    core.onFrame(conn, { v: 1, type: "hello", id: id(), body: { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", ...(knows ? { knows } : {}), capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] } });
    core.offer(key, "w1");
    assert.equal(sent.find((f) => f.type === "offer").body.params.pack.length, want, String(knows));
    assert.equal(store.getRun(key).params.pack.length, 4, "the run keeps them all for a later worker");
  }
});

test("a worker that doesn't know `skills` is offered none, and the run says which folders it lacks", () => {
  for (const [knows, offered, notTaken] of [[["paths"], undefined, SKILL_FOLDERS], [["skills"], "a".repeat(40), undefined]]) {
    const store = memStore();
    const sent = [];
    let n = 0;
    const id = () => String(++n).padStart(26, "0");
    const core = createCoordinatorCore({ store, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, accept: { min: "1.0.0", max: "1.0.0" }, kinds: ["local"], desired: { build: "1.0.0", sha256: "", url: "" }, transmit: (w, f) => sent.push(f), close() {}, host: { pick: () => [], onResult() {}, callTool() {} } });
    core.addWorker({ id: "w1", kind: "local" });
    const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c", skills: "a".repeat(40) } });
    const conn = core.connected("w1");
    core.onFrame(conn, { v: 1, type: "hello", id: id(), body: { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", knows, capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] } });
    core.offer(key, "w1");
    assert.equal(sent.find((f) => f.type === "offer").body.params.skills, offered);
    assert.deepEqual(store.getRun(key).notTaken, notTaken);
  }
});

test("a worker that can't run the Architect's task isn't offered it, and is offered every other one", () => {
  for (const [agent, knows, offered] of [["agent-architect", ["skills", "path"], false], ["agent-architect", ["architect"], true], ["agent-dev", [], true]]) {
    const store = memStore();
    const sent = [];
    let n = 0;
    const id = () => String(++n).padStart(26, "0");
    const core = createCoordinatorCore({ store, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, accept: { min: "1.0.0", max: "1.0.0" }, kinds: ["local"], desired: { build: "1.0.0", sha256: "", url: "" }, transmit: (w, f) => sent.push(f), close() {}, host: { pick: () => [], onResult() {}, callTool() {} } });
    core.addWorker({ id: "w1", kind: "local" });
    const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c", session: { ...OFFER_PARAMS.session, agent } } });
    const conn = core.connected("w1");
    core.onFrame(conn, { v: 1, type: "hello", id: id(), body: { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", knows, capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] } });
    core.offer(key, "w1");
    assert.equal(sent.some((f) => f.type === "offer"), offered, `${agent} ${knows}`);
    assert.equal(store.getRun(key).run.status, offered ? "offered" : "queued"); // still there to give up on
  }
});

test("saved work is offered only to a worker that knows `kept`", () => {
  const kept = { sha: "a".repeat(40), head: "b".repeat(40) };
  const workdir = { ...OFFER_PARAMS.workdir, kept };
  for (const [knows, want] of [[["skills"], undefined], [["kept"], kept]]) {
    const store = memStore();
    const sent = [];
    let n = 0;
    const id = () => String(++n).padStart(26, "0");
    const core = createCoordinatorCore({ store, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, accept: { min: "1.0.0", max: "1.0.0" }, kinds: ["local"], desired: { build: "1.0.0", sha256: "", url: "" }, transmit: (w, f) => sent.push(f), close() {}, host: { pick: () => [], onResult() {}, callTool() {} } });
    core.addWorker({ id: "w1", kind: "local" });
    const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c", workdir } });
    store.tx(() => store.putRun({ ...store.getRun(key), fresh: false })); // the machine still has the task's folder
    const conn = core.connected("w1");
    core.onFrame(conn, { v: 1, type: "hello", id: id(), body: { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", knows, capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] } });
    core.offer(key, "w1");
    const offered = sent.find((f) => f.type === "offer").body.params.workdir;
    assert.deepEqual(offered, want ? workdir : OFFER_PARAMS.workdir, String(knows));
    assert.deepEqual(store.getRun(key).params.workdir.kept, kept, "the run keeps it for a later worker");
  }
});

test("a worker without `kept` is not offered saved work where the task's folder isn't", () => {
  const workdir = { ...OFFER_PARAMS.workdir, kept: { sha: "a".repeat(40), head: "b".repeat(40) } };
  for (const fresh of [true, undefined]) {
    const store = memStore();
    const sent = [];
    let n = 0;
    const id = () => String(++n).padStart(26, "0");
    const core = createCoordinatorCore({ store, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, accept: { min: "1.0.0", max: "1.0.0" }, kinds: ["local"], desired: { build: "1.0.0", sha256: "", url: "" }, transmit: (w, f) => sent.push(f), close() {}, host: { pick: () => [], onResult() {}, callTool() {} } });
    core.addWorker({ id: "w1", kind: "local" });
    const key = core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "c", workdir } });
    store.tx(() => store.putRun({ ...store.getRun(key), fresh }));
    const conn = core.connected("w1");
    core.onFrame(conn, { v: 1, type: "hello", id: id(), body: { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "", arch: "", knows: ["skills"], capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] } });
    core.offer(key, "w1");
    assert.equal(sent.some((f) => f.type === "offer"), false, String(fresh));
    assert.equal(store.getRun(key).run.status, "queued");
  }
});

test("a machine's health is told only for the run this machine holds now", () => {
  const told = [];
  const { core, conn } = rig({ onHealth: (key, health) => told.push([key, health]) });
  const frame = (epoch) => ({ v: 1, type: "machine.health", id: String(900 + epoch).padStart(26, "0"), body: { jobId: "j", attempt: 1, epoch, health: { v: 1 } } });
  core.onFrame(conn, frame(2)); // an earlier or unknown stay of the run
  core.onFrame(conn, frame(1));
  assert.deepEqual(told, [["j:1", { v: 1 }]]);
});

test("a worker sends its health only to a server that said it takes it", async () => {
  for (const takes of [true, false]) {
    const sent = [];
    const journal = createJournal({ fs: memFs(), dir: "/j" });
    await journal.load();
    const worker = createWorkerCore({ journal, slots: 1, identity: {}, transmit: (f) => sent.push(f.type), perform() {}, fatal: assert.fail, setTimer() {}, clearTimer() {} });
    await worker.onFrame({ type: "welcome", ack: 0, body: { reconcile: [], ...(takes ? { health: true } : {}) } });
    worker.health({ jobId: "j", attempt: 1, epoch: 1, health: { v: 1 } });
    assert.equal(sent.includes("machine.health"), takes);
  }
});
