import test from "node:test";
import assert from "node:assert/strict";
import { createCoordinatorCore, memStore } from "./index.mjs";
import { OFFER_PARAMS } from "./testkit.mjs";

/** One worker holding one running task, on a store that can fail. */
function rig() {
  const store = memStore();
  const log = [];
  const tx = store.tx;
  const s = { ...store, commits: 0, tx: (fn) => tx(() => { const v = fn(); s.fail?.(); s.commits += 1; return v; }) };
  let n = 0;
  const id = () => String(++n).padStart(26, "0");
  const core = createCoordinatorCore({
    store: s, ulid: id, setTimer() {}, clearTimer() {}, now: () => 1, accept: { min: "1.0.0", max: "1.0.0" }, kinds: ["local"], desired: { build: "1.0.0", sha256: "", url: "" },
    transmit: (w, f) => log.push(f.type), close: (w, code) => log.push(`close ${code}`), host: { pick: () => [], onResult() {}, callTool() {}, onPart: () => log.push("told") },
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
