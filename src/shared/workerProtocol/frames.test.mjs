import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CLOSE, FRAME_TYPES, FrameTooLarge, MAX_DRAFT_BYTES, MAX_FRAME_BYTES, checkDraft, decode, draft, encode, stamp, validate } from "./index.mjs";

const load = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const valid = load("frames.valid.json");
const responses = load("rpc-responses.valid.json");
const clone = (x) => structuredClone(x);

// Every row of Appendix A's table.
const APPENDIX_A = [
  "hello", "welcome", "refuse", "ping", "pong", "claim", "offer", "accept", "decline", "start", "withdraw",
  "job.state", "job.progress", "job.usage", "job.result", "job.cancel", "job.limits", "machine.health",
  "conv.open", "conv.prompt", "conv.abort", "conv.answer", "conv.status", "conv.part", "conv.child", "conv.ask",
  "watch", "unwatch", "conv.event", "conv.resync", "ack", "tool.call", "exec", "fs.read", "fs.list", "fs.grep",
  "pty.open", "pty.in", "pty.resize", "pty.close", "pty.out", "pty.attach", "worker.idle", "revoke",
];

test("the table has exactly the frame types of Appendix A, with the documented flags", () => {
  assert.deepEqual(Object.keys(FRAME_TYPES).sort(), [...APPENDIX_A].sort());
  const durable = Object.entries(FRAME_TYPES).filter(([, t]) => t.durable).map(([k]) => k).sort();
  assert.deepEqual(durable, ["accept", "conv.ask", "conv.child", "conv.part", "conv.status", "decline", "job.progress", "job.result", "job.state", "job.usage", "worker.idle"]);
  const ephemeral = Object.entries(FRAME_TYPES).filter(([, t]) => t.ephemeral).map(([k]) => k).sort();
  assert.deepEqual(ephemeral, ["conv.event", "machine.health", "pty.out"]);
  const rpc = Object.entries(FRAME_TYPES).filter(([, t]) => t.rpc).map(([k]) => k).sort();
  assert.deepEqual(rpc, ["exec", "fs.grep", "fs.list", "fs.read", "pty.attach", "pty.open", "tool.call"]);
  assert.equal(FRAME_TYPES.hello.dir, "W2C");
  assert.equal(FRAME_TYPES.welcome.dir, "C2W");
  assert.equal(FRAME_TYPES.ping.dir, "both");
  for (const t of Object.values(FRAME_TYPES).filter((x) => x.durable)) assert.equal(t.dir, "W2C");
});

test("one valid fixture per type; decode(encode(f)) deep-equals f", () => {
  assert.deepEqual(Object.keys(valid).sort(), [...APPENDIX_A].sort());
  for (const [type, f] of Object.entries(valid)) {
    assert.equal(f.type, type);
    const r = decode(encode(f), { requireAck: true });
    assert.equal(r.ok, true, `${type}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.frame, f, type);
  }
});

test("every required field missing → close 4400 (one case per field per type)", () => {
  let cases = 0;
  for (const [type, spec] of Object.entries(FRAME_TYPES)) {
    for (const field of spec.required) {
      const f = clone(valid[type]);
      delete f.body[field];
      const r = decode(JSON.stringify(f));
      assert.equal(r.ok, false, `${type}.${field} should be required`);
      assert.equal(r.close, CLOSE.badFrame);
      assert.match(r.error, new RegExp(field));
      cases++;
    }
  }
  assert.ok(cases > 100, `only ${cases} cases`);
});

test("optional fields may be absent", () => {
  for (const [type, spec] of Object.entries(FRAME_TYPES)) {
    for (const field of spec.optional) {
      const f = clone(valid[type]);
      delete f.body[field];
      assert.equal(decode(JSON.stringify(f)).ok, true, `${type}.${field}`);
    }
  }
});

test("a null in a required field counts as missing, except where null is meaningful", () => {
  const f = clone(valid["job.state"]);
  f.body.state = null;
  assert.equal(validate(f).ok, false);
  const r = clone(valid["job.result"]);
  r.body.git = { branch: null, baseSha: null, headSha: null, delivered: false, commits: 0 }; // attempt that never produced a branch
  assert.equal(validate(r).ok, true);
  delete r.body.git.delivered;
  assert.equal(validate(r).ok, false);
});

test("nested required fields are checked", () => {
  const h = clone(valid.hello);
  delete h.body.capacity.slots;
  assert.equal(validate(h).ok, false);
  const o = clone(valid.offer);
  delete o.body.params.limits.ceilingMs;
  assert.equal(validate(o).ok, false);
  const o2 = clone(valid.offer);
  delete o2.body.params.session.prompt.messageId;
  assert.equal(validate(o2).ok, false);
  const t = clone(valid["job.usage"]);
  delete t.body.tokens.cacheWrite;
  assert.equal(validate(t).ok, false);
});

test("envelope: v, type, id, body, seq on D-frames, ack when required", () => {
  const f = valid["job.state"];
  for (const [mut, label] of [
    [(x) => delete x.v, "v"],
    [(x) => (x.v = 2), "v=2"],
    [(x) => delete x.type, "type"],
    [(x) => delete x.id, "id"],
    [(x) => (x.id = "not-a-ulid"), "id format"],
    [(x) => delete x.body, "body"],
    [(x) => (x.body = []), "body array"],
    [(x) => delete x.seq, "seq on a D-frame"],
    [(x) => (x.seq = 0), "seq 0"],
    [(x) => (x.seq = 1.5), "seq fraction"],
    [(x) => (x.prev = x.seq), "prev not before seq"],
  ]) {
    const g = clone(f);
    mut(g);
    const r = validate(g);
    assert.equal(r.ok, false, label);
    assert.equal(r.close, CLOSE.badFrame, label);
  }
  // seq is ignored on frames that are not D-frames; ack is required only when asked for.
  const claim = clone(valid.claim);
  claim.seq = 99;
  assert.equal(validate(claim).ok, true);
  const start = clone(valid.start);
  delete start.ack;
  assert.equal(validate(start).ok, true);
  assert.equal(validate(start, { requireAck: true }).ok, false);
  assert.equal(validate(clone(valid.claim), { requireAck: true }).ok, true, "W→C frames never need ack");
});

test("unknown type is reported as unknown, not an error; unknown body fields are kept", () => {
  const u = decode(JSON.stringify({ v: 1, type: "future.thing", id: valid.claim.id, body: { x: 1 } }));
  assert.deepEqual([u.ok, u.unknown, u.type, u.frame.body], [true, true, "future.thing", { x: 1 }]);
  const f = clone(valid["conv.status"]);
  f.body.extraField = { a: 1 };
  const r = decode(JSON.stringify(f));
  assert.equal(r.ok, true);
  assert.deepEqual(r.frame.body.extraField, { a: 1 });
});

test("all kinds and both credModes are valid here; refusing them is the gateway's job", () => {
  for (const kind of ["local", "byo", "freestyle-home", "freestyle-task"]) {
    for (const credMode of ["local", "edge"]) {
      const h = clone(valid.hello);
      h.body.kind = kind;
      h.body.credMode = credMode;
      assert.equal(validate(h).ok, true, `${kind}/${credMode}`);
    }
  }
  const h = clone(valid.hello);
  h.body.kind = "cloud";
  assert.equal(validate(h).ok, false);
  const o = clone(valid.offer);
  o.body.params.credMode = "edge";
  assert.equal(validate(o).ok, true);
});

test("saved work is named by two full commit ids", () => {
  const offered = (kept) => {
    const f = clone(valid.offer);
    f.body.params.workdir.kept = kept;
    return validate(f).ok;
  };
  const sha = "a".repeat(40);
  assert.equal(offered({ sha, head: "b".repeat(64) }), true);
  for (const bad of [{ sha }, { head: sha }, { sha: "main", head: sha }, { sha, head: sha.slice(1) }]) assert.equal(offered(bad), false, JSON.stringify(bad));
});

test("enum and limit checks", () => {
  const cases = [
    ["job.result", (b) => (b.outcome = "exploded")],
    ["job.result", (b) => (b.endCode = "because")],
    ["job.limits", (b) => (b.limits.ceilingMs = "long")],
    ["conv.open", (b) => (b.workdir = { localPath: "/w" })],
    ["job.state", (b) => (b.state = "queued")],
    ["welcome", (b) => (b.reconcile[0].action = "restart")],
    ["refuse", (b) => (b.reason = "because")],
    ["conv.ask", (b) => (b.kind = "poll")],
    ["exec", (b) => (b.timeoutMs = 120001)],
    ["exec", (b) => (b.maxOutput = 65537)],
    ["job.cancel", (b) => (b.mode = "kill")],
    ["offer", (b) => (b.epoch = 0)],
  ];
  for (const [type, mut] of cases) {
    const f = clone(valid[type]);
    mut(f.body);
    assert.equal(validate(f).ok, false, type);
  }
});

test("reading understands a newer worker's words as the nearest one; writing is held to the list", () => {
  for (const [type, field, nearest] of [["job.result", "outcome", "failed"], ["job.result", "endCode", "other"], ["job.state", "state", "running"], ["conv.status", "state", "busy"], ["conv.ask", "kind", "question"]]) {
    const f = clone(valid[type]);
    f.body[field] = "from-the-future";
    assert.equal(validate(f).ok, false, `${type}.${field} written`);
    assert.equal(decode(JSON.stringify(f)).frame.body[field], nearest, `${type}.${field} read`);
  }
});

test("a chunk that can't be part of a whole, and a child under another name, are bad frames", () => {
  const chunk = (x) => validate({ ...valid["conv.part"], body: { ...valid["conv.part"].body, part: "x", ...x } }).ok;
  assert.equal(chunk({ chunk: 1, of: 2 }), true);
  for (const x of [{ chunk: 2, of: 2 }, { chunk: 0 }, { of: 2 }, { chunk: 0, of: 257 }, { chunk: 0, of: 2, part: {} }]) assert.equal(chunk(x), false, JSON.stringify(x));
  const child = (x) => validate({ ...valid["conv.child"], body: { ...valid["conv.child"].body, ...x } }).ok;
  assert.equal(child({}), true);
  assert.equal(child({ parentConvId: "conv-1/ses-9" }), true, "a subagent's subagent hangs under the root too");
  for (const x of [{ convId: "chat" }, { sessionId: "ses-3" }, { sessionId: "a/b", convId: "conv-1/a/b" }]) assert.equal(child(x), false, JSON.stringify(x));
});

test("checkDraft: what fits passes, with its envelope; too much or the wrong shape is said before it is stored", () => {
  const prompt = (n) => draft("conv.prompt", { convId: "c", messageId: "m", parts: ["x".repeat(n)] });
  const overhead = Buffer.byteLength(JSON.stringify(prompt(0)));
  const most = prompt(MAX_DRAFT_BYTES - overhead);
  assert.equal(checkDraft(most), null);
  encode(stamp(most, { id: valid.claim.id, seq: 2 ** 53, prev: 1, ack: 2 ** 53, re: valid.claim.id }));
  assert.equal(checkDraft(prompt(MAX_DRAFT_BYTES)).code, "too_large");
  assert.equal(checkDraft(draft("start", {})).code, "invalid");
  assert.equal(checkDraft(draft("tool.call", { status: 204, body: null }), { re: "x" }), null, "an empty answer is an answer");
});

test("decode refuses what would overflow or miscount, and a type named like an object's own member is just unknown", () => {
  const raw = (over) => decode(JSON.stringify({ v: 1, type: "future.thing", id: valid.claim.id, body: {}, ...over }));
  for (const over of [{ seq: 0 }, { seq: -1 }, { seq: 1.5 }, { seq: 2 ** 53 }, { seq: 3, prev: 3 }]) assert.equal(raw(over).ok, false, JSON.stringify(over));
  assert.equal(raw({ seq: 3, prev: 1 }).unknown, true);
  for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(raw({ type }).unknown, true, type);
    assert.equal(FRAME_TYPES[type], undefined, type);
  }
  const deep = (n) => `{"v":1,"type":"conv.event","id":"${valid.claim.id}","body":{"convId":"c","event":{"x":${"[".repeat(n)}${"]".repeat(n)}}}}`;
  assert.equal(decode(deep(97)).ok, true);
  assert.equal(decode(deep(98)).ok, false);
  assert.equal(decode(deep(400000)).ok, false);
  assert.equal(decode(deep(97).replace("[]", '["\\"[[[[[["]')).ok, true, "brackets in a text don't count");
  for (const [type, field] of [["conv.part", "messageSeq"], ["conv.part", "rev"], ["job.usage", "usageSeq"], ["job.state", "at"]]) {
    const f = clone(valid[type]);
    f.body[field] = 2 ** 53;
    assert.equal(decode(JSON.stringify(f)).ok, false, `${type}.${field}`);
  }
});

test("a tool call's method: held to the list when written, any word when read", () => {
  const f = clone(valid["tool.call"]);
  f.body.method = "PATCH";
  assert.equal(decode(JSON.stringify(f)).ok, true);
  assert.equal(checkDraft(draft("tool.call", f.body)).code, "invalid");
});

test("RPC responses carry `re` and a documented result, or an error", () => {
  for (const [type, f] of Object.entries(responses)) {
    assert.equal(FRAME_TYPES[type].rpc, true);
    assert.ok(f.re, type);
    assert.equal(decode(encode(f)).ok, true, type);
    for (const field of FRAME_TYPES[type].response.required) {
      const g = clone(f);
      delete g.body[field];
      assert.equal(validate(g).ok, false, `${type} response needs ${field}`);
    }
    const err = clone(f);
    err.body = { error: "denied", message: "path escapes the workdir" };
    assert.equal(validate(err).ok, true, `${type} error response`);
    err.body = { error: "something went wrong" };
    assert.equal(validate(err).ok, false, `${type}: an error is one of the typed answers`);
  }
  const killed = clone(responses.exec);
  killed.body.exitCode = null; // killed by a signal
  assert.equal(validate(killed).ok, true);
});

test("size limit: encode throws FrameTooLarge over 1 MiB; decode refuses it with 4400", () => {
  const big = clone(valid["conv.event"]);
  big.body.event.text = "x".repeat(MAX_FRAME_BYTES);
  assert.throws(() => encode(big), FrameTooLarge);
  const r = decode(JSON.stringify(big));
  assert.equal(r.ok, false);
  assert.equal(r.close, 4400);
  const edge = clone(valid["conv.event"]);
  edge.body.event.text = "";
  const overhead = Buffer.byteLength(JSON.stringify(edge));
  edge.body.event.text = "y".repeat(MAX_FRAME_BYTES - overhead);
  assert.equal(Buffer.byteLength(encode(edge)), MAX_FRAME_BYTES);
  assert.equal(decode(encode(edge)).ok, true);
});

test("garbage: not JSON, not an object, not text", () => {
  for (const t of ["", "{", "null", "[]", "42", '"s"']) {
    const r = decode(t);
    assert.equal(r.ok, false, t);
    assert.equal(r.close, 4400);
  }
  assert.equal(decode(undefined).ok, false);
});

test("draft + stamp build frames that validate", () => {
  const d = draft("accept", { jobId: "j", attempt: 1, epoch: 1 });
  assert.equal(validate(d, { draft: true }).ok, true);
  assert.equal(validate(d).ok, false, "a draft has no id yet");
  const f = stamp(d, { id: valid.claim.id, seq: 7 });
  assert.equal(validate(f).ok, true);
  assert.deepEqual(Object.keys(f), ["v", "type", "id", "seq", "body"]);
});

test("job.result: git.restored and git.halfRestored are optional, and a field nobody knows is ignored", () => {
  const f = clone(valid["job.result"]);
  const withGit = (more) => validate({ ...f, body: { ...f.body, git: { ...f.body.git, ...more } } }).ok;
  for (const restored of ["applied", "there", "moved", "failed"]) assert.equal(withGit({ restored }), true, restored);
  assert.equal(withGit({}), true);
  assert.equal(withGit({ halfRestored: true, somethingLater: "x" }), true);
  assert.equal(withGit({ restored: "maybe" }), false);
  assert.equal(withGit({ halfRestored: "yes" }), false);
});

test("job.result: git.kept is optional; a saved state without its commit, or with a wrong `left`, is refused", () => {
  const f = clone(valid["job.result"]);
  const withKept = (kept) => validate({ ...f, body: { ...f.body, git: { ...f.body.git, kept } } }).ok;
  assert.equal(withKept({ sha: "a".repeat(40) }), true);
  assert.equal(withKept({ sha: "a".repeat(40), left: { count: 1, files: [{ path: "x", bytes: 3 }] }, setAside: ["y"], notes: ["n"] }), true);
  assert.equal(withKept({}), false);
  assert.equal(withKept({ sha: "a".repeat(40), left: { files: [] } }), false);
  assert.equal(withKept({ sha: "a".repeat(40), notes: [1] }), false);
});
