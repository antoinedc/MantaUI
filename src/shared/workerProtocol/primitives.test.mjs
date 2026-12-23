import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CLOSE, PROTOCOL, SUBPROTOCOL, TIMERS, createAckTracker, checkHello, compareSemver, createUlid, isUlid, ulid, admitCall, chunkPart, finishCall, joinChunks, joinRecords, splitRecord, BadPart, checkDraft, draft, formatRefs, parseRefs } from "./index.mjs";

test("constants match Appendix A", () => {
  assert.equal(PROTOCOL, 1);
  assert.equal(SUBPROTOCOL, "manta-worker.1");
  assert.deepEqual({ ...TIMERS }, { heartbeatMs: 15000, deadAfterMs: 45000, idleAfterMs: 600000, offerTimeoutMs: 30000, startAfterWelcomeMs: 120000, rpcTimeoutMs: 30000 });
  assert.deepEqual({ ...CLOSE }, { badFrame: 4400, refused: 4401, foreign: 4403, gap: 4409, version: 4426 });
});

test("ulid: 26 Crockford chars, time-ordered, deterministic with injected clock and randomness", () => {
  const mk = () => createUlid({ now: () => 1766000000000, random: () => 0.25 });
  const a = mk()();
  assert.equal(a, mk()(), "same inputs, same id");
  assert.ok(isUlid(a));
  assert.equal(a.slice(10), "8".repeat(16), "random part comes from the injected source");
  const t0 = createUlid({ now: () => 1000, random: () => 0 })();
  const t1 = createUlid({ now: () => 1001, random: () => 0 })();
  assert.ok(t0 < t1);
  assert.equal(t0.slice(0, 10), "00000000Z8", "1000 ms in base32");
});

test("ulid: strictly increasing within one millisecond, and when the clock steps back", () => {
  const g = createUlid({ now: () => 5000, random: () => 0.5 });
  const ids = Array.from({ length: 50 }, () => g());
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i - 1] < ids[i], `${ids[i - 1]} < ${ids[i]}`);
  let t = 9000;
  const h = createUlid({ now: () => t, random: () => 0.1 });
  const x = h();
  t = 8000;
  assert.ok(h() > x);
});

test("ulid: carry across the random part; overflow throws", () => {
  const g = createUlid({ now: () => 1, random: () => 0.999 }); // every digit starts at 31 (Z)
  const first = g();
  assert.equal(first.slice(10), "Z".repeat(16));
  assert.throws(() => g(), RangeError);
  const h = createUlid({ now: () => 1, random: () => 31 / 32 - 0.0001 });
  const a = h();
  assert.equal(a.slice(10), "Y".repeat(16));
  assert.equal(h().slice(10), "Y".repeat(15) + "Z");
  assert.equal(h().slice(10), "Y".repeat(14) + "Z" + "0");
});

test("ulid: the default export works with options and without", () => {
  const a = ulid({ now: () => 2_000_000_000_000, random: () => 0.5 });
  assert.ok(isUlid(a));
  assert.ok(isUlid(ulid()));
  assert.throws(() => ulid({ now: () => -1 }), RangeError);
});

test("checkHello: in range, out of range, different major, bad build", () => {
  const accept = { min: "1.2.0", max: "1.9.9" };
  const hello = (build, protocol = 1) => ({ protocol, build, workerId: "w1" });
  assert.deepEqual(checkHello(hello("1.2.0"), { accept, protocol: 1 }), { ok: true });
  assert.deepEqual(checkHello(hello("1.5.3"), { accept, protocol: 1 }), { ok: true });
  assert.deepEqual(checkHello(hello("1.9.9"), { accept, protocol: 1 }), { ok: true });
  assert.deepEqual(checkHello(hello("1.1.9"), { accept, protocol: 1 }), { ok: false, reason: "version", close: 4426 });
  assert.deepEqual(checkHello(hello("1.10.0"), { accept, protocol: 1 }), { ok: false, reason: "version", close: 4426 }, "numeric, not lexical");
  assert.deepEqual(checkHello(hello("2.0.0"), { accept, protocol: 1 }), { ok: false, reason: "version", close: 4426 });
  assert.deepEqual(checkHello(hello("1.5.0", 2), { accept, protocol: 1 }), { ok: false, reason: "version", close: 4426 }, "different protocol major");
  assert.deepEqual(checkHello(hello("1.5.0", 0), { accept, protocol: 1 }), { ok: false, reason: "version", close: 4426 });
  assert.equal(checkHello(hello("dev"), { accept, protocol: 1 }).ok, false);
  assert.equal(checkHello({ type: "hello", body: hello("1.5.0") }, { accept, protocol: 1 }).ok, true, "accepts the whole frame too");
  assert.equal(checkHello(null, { accept, protocol: 1 }).ok, false);
});

test("semver compare: build metadata ignored, prereleases order below the release", () => {
  assert.equal(compareSemver("1.0.0", "1.0.0+abc"), 0);
  assert.equal(compareSemver("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareSemver("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareSemver("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareSemver("1.0.0-1", "1.0.0-a"), -1);
  assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
  assert.throws(() => compareSemver("x", "1.0.0"), TypeError);
  assert.deepEqual(checkHello({ protocol: 1, build: "1.2.0-rc.1" }, { accept: { min: "1.2.0", max: "2.0.0" }, protocol: 1 }), { ok: false, reason: "version", close: 4426 });
});

test("ackTracker: apply, duplicate, gap; ack is the highest contiguous seq", () => {
  const t = createAckTracker();
  assert.equal(t.ack(), 0);
  assert.equal(t.offer(1), "apply");
  assert.equal(t.offer(1), "duplicate");
  assert.equal(t.offer(3), "gap");
  assert.equal(t.ack(), 1, "a gap does not move the ack");
  assert.equal(t.offer(2), "apply");
  assert.equal(t.offer(3), "apply");
  assert.equal(t.offer(2), "duplicate");
  assert.equal(t.ack(), 3);
  const r = createAckTracker(10);
  assert.equal(r.ack(), 10);
  assert.equal(r.offer(10), "duplicate");
  assert.equal(r.offer(12), "gap");
  assert.equal(r.offer(11), "apply");
  assert.throws(() => t.offer(0), TypeError);
  assert.throws(() => t.offer(1.5), TypeError);
});

test("ackTracker: a hole the worker declares is not a gap; an undeclared one is", () => {
  const t = createAckTracker(4);
  assert.equal(t.offer(8, 5), "gap", "5 is still owed");
  assert.equal(t.offer(8, 4), "apply");
  assert.equal(t.offer(6, 4), "duplicate");
  assert.equal(t.ack(), 8);
});

test("ulid: two machines cloned from one memory snapshot never mint the same id", () => {
  // the clones share the clock and the random generator's state; only the credential differs
  const clone = (credential) => createUlid({ now: () => 5000, random: () => 0.5, salt: credential });
  const a = clone(randomBytes(32));
  const b = clone(randomBytes(32));
  const ids = new Set(Array.from({ length: 100 }, () => [a(), b()]).flat());
  assert.equal(ids.size, 200);
  assert.ok([...ids].every(isUlid));
});

test("records: any record comes back exactly as it was, from parts in any order; big parts survive chunking", () => {
  const recs = [
    { id: "m1", type: "user", text: "hi", files: [1] },
    { id: "m2", type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "a" }, { type: "tool", state: { x: null } }], finish: "stop" },
    { id: "m3", type: "assistant", content: [] },
    { id: "m4", type: "idle" },
  ];
  const parts = recs.flatMap((r, i) => splitRecord(r, i));
  assert.deepEqual(joinRecords([...parts].reverse()), recs);
  assert.equal(JSON.stringify(joinRecords(parts)), JSON.stringify(recs), "key order too");
  const body = { convId: "c", part: { text: 'é"\\😀'.repeat(150000) } };
  const chunks = chunkPart(body);
  assert.ok(chunks.length > 1 && chunks.every((c) => Buffer.byteLength(JSON.stringify(c)) < 900 * 1024));
  assert.deepEqual(joinChunks(chunks.map((c) => c.part)), body.part);
  assert.deepEqual(chunkPart({ part: 1 }), [{ part: 1 }]);
});

test("records: a part that nests too deeply is BadPart when joined, and is never cut into chunks", () => {
  const deep = (n) => "[".repeat(n) + "]".repeat(n);
  assert.throws(() => joinChunks([deep(200000).slice(0, 200000), deep(200000).slice(200000)]), BadPart);
  assert.throws(() => joinChunks([deep(99)]), BadPart);
  assert.doesNotThrow(() => structuredClone(joinChunks([deep(98)])));
  const part = [JSON.parse(deep(150)), "x".repeat(600000)];
  const pieces = chunkPart({ convId: "c", part });
  assert.equal(pieces.length, 1);
  assert.equal(checkDraft(draft("conv.part", pieces[0])).code, "invalid", "so the daemon hears of it");
});

test("refs: branch positions there and back; anything else is not usable", () => {
  const refs = [{ sha: "a".repeat(40), ref: "refs/heads/main" }, { sha: "b".repeat(64), ref: "refs/heads/é,=x" }];
  assert.deepEqual(parseRefs(formatRefs(refs)), refs);
  assert.match(formatRefs(refs), /^[\x21-\x7e]+$/);
  for (const t of [undefined, "", "x", `${"a".repeat(40)}=refs%2Ftags%2Fv1`, `${"a".repeat(40)}=%E0`, `${"a".repeat(39)}=refs%2Fheads%2Fm`]) assert.equal(parseRefs(t), null, String(t));
});

test("callLedger: one effect per call id, whatever is asked again", () => {
  const ask = { callId: "k", convId: "c", readOnly: false, live: false, now: 1 };
  const first = admitCall(null, ask);
  assert.equal(first.do, "run");
  assert.equal(admitCall(first.row, { ...ask, live: true }).do, "wait");
  assert.deepEqual(admitCall(finishCall(first.row, { status: 200, body: 1 }), ask), { do: "answer", response: { status: 200, body: 1 } });
  assert.equal(admitCall(first.row, ask).response.error, "outcome_unknown", "the coordinator restarted in the middle");
  assert.equal(admitCall({ ...first.row, readOnly: true }, ask).do, "run", "a read is simply read again");
  assert.equal(admitCall(first.row, { ...ask, convId: "other" }).response.error, "denied");
});
