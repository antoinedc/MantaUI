import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { savePages } from "../../server/servePage.mjs";
import { outboxRoot } from "../../shared/paths.mjs";
import { HTTP } from "../../shared/workerProtocol/index.mjs";
import { createSessionHost } from "../link/sessionHost.mjs";
import { ENROL_TTL_MS, GATEWAY_LIMITS } from "./gateway.mjs";
import { PACK_LIMITS } from "./packs.mjs";
import { createRig, until } from "./rig.mjs";

const part = (convId, over = {}) => ({ convId, sessionId: convId.replace("conv-", "ses_"), messageId: "m1", messageSeq: 1, partId: "m1:0", ordinal: 0, rev: 1, final: true, part: { type: "user", text: "hi" }, ...over });
const bundlePath = (jobId, what) => `/worker/v1/runs/${jobId}/1/${what}`;

test("a code enrols once; the credential opens the link; only hashes are stored and nothing logs either", async (t) => {
  const rig = await createRig(t);
  const { code, credential, workerId } = await rig.enrol("w1");
  assert.equal(workerId, "w1");
  assert.equal(Buffer.from(credential, "base64url").length, 32);
  assert.equal((await rig.http("POST", HTTP.enroll, { body: JSON.stringify({ code }) })).status, 403, "a code works once");
  const w = rig.link(credential);
  await w.open;
  assert.equal(w.ws.protocol, "manta-worker.1");
  w.hello("w1");
  await until(() => w.got.some((f) => f.type === "welcome"));
  const files = readdirSync(rig.dir).filter((f) => statSync(join(rig.dir, f)).isFile()).map((f) => readFileSync(join(rig.dir, f), "latin1")).join("");
  for (const marker of [code, credential]) {
    assert.ok(!files.includes(marker), "a secret is in the store's files");
    assert.ok(!rig.logs.join("\n").includes(marker), "a secret is in a log");
  }
});

test("a code expires after 10 minutes, and a new enrolment ends the old credential", async (t) => {
  const rig = await createRig(t);
  const first = await rig.enrol("w1");
  const second = await rig.enrol("w1");
  await assert.rejects(rig.link(first.credential).open, { message: /401/ });
  await rig.link(second.credential).open;
  const { code, expiresAt } = rig.gateway.mintEnrol({ workerId: "w1" });
  assert.ok(Math.abs(expiresAt - Date.now() - ENROL_TTL_MS) < 2000);
  rig.store.tx(() => rig.store.putEnrol("w1", createHash("sha256").update(code).digest("hex"), Date.now() - 1));
  assert.equal((await rig.http("POST", HTTP.enroll, { body: JSON.stringify({ code }), from: "10.0.0.9" })).status, 403);
  assert.throws(() => rig.gateway.mintEnrol({ workerId: "nobody" }));
});

test("five failed attempts a minute per address, then 429 for that address only", async (t) => {
  const rig = await createRig(t);
  const { credential } = await rig.enrol("w1");
  const guess = (from) => rig.http("POST", HTTP.enroll, { body: JSON.stringify({ code: "x".repeat(43) }), from });
  for (let i = 0; i < 5; i++) assert.equal((await guess("10.1.1.1")).status, 403);
  assert.equal((await guess("10.1.1.1")).status, 429);
  const { code } = rig.gateway.mintEnrol({ workerId: "w1" });
  assert.equal((await rig.http("POST", HTTP.enroll, { body: JSON.stringify({ code }), from: "10.1.1.1" })).status, 429, "even a right code");
  assert.equal((await rig.http("GET", bundlePath("j", "base.bundle"), { credential, from: "10.1.1.1" })).status, 429);
  assert.equal((await guess("10.2.2.2")).status, 403);
  // a forged list: the box's own proxy appends the true address last
  assert.equal((await guess("1.2.3.4, 10.1.1.1")).status, 429);
});

test("paths that aren't the gateway's are left alone; an oversized enrolment body is refused", async (t) => {
  const rig = await createRig(t);
  assert.equal((await rig.http("GET", "/api/progress")).status, 418);
  assert.equal((await rig.http("GET", "/worker/v10")).status, 418);
  assert.equal(rig.gateway.handleUpgrade({ url: "/events" }, {}, Buffer.alloc(0)), false);
  const r = await rig.http("POST", HTTP.enroll, { body: JSON.stringify({ code: "x".repeat(5000) }) }).catch((e) => ({ status: e.code }));
  assert.notEqual(r.status, 200);
});

test("frames are applied through the link, and a second socket replaces the first", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  a.worker.durable("conv.part", part("conv-j1"));
  await until(() => rig.store.parts("conv-j1").length === 1);
  const again = rig.link(a.credential);
  await again.open;
  assert.equal(await a.worker.closed, 1001);
  again.hello("w1", { lastAck: 3 }); // accept, job.state and the child were taken
  await until(() => again.got.some((f) => f.type === "welcome"));
});

for (const [name, send, code] of [
  ["a frame of the server's own kind", (w) => w.send("welcome", { ack: 0, serverTime: 1, desired: { build: "1", sha256: "a", url: "x" }, accept: { min: "1", max: "1" }, timers: { heartbeatMs: 1, deadAfterMs: 1, idleAfterMs: 1 }, reconcile: [] }), 4400],
  ["a binary frame", (w) => w.ws.send(Buffer.from("{}")), 4400],
  ["bytes that are not a frame", (w) => w.ws.send("{nope"), 4400],
  ["a frame over 1 MiB", (w) => w.ws.send("x".repeat(1048577)), 1009],
  ["a second hello", (w) => w.hello("w1"), 4400],
  ["a value nested past what the store can write out", (w) => w.ws.send(`{"v":1,"type":"conv.part","id":"${"0".repeat(26)}","seq":2,"body":${JSON.stringify(part("conv-j1", { part: null })).replace('"part":null', `"part":${"[".repeat(100000)}${"]".repeat(100000)}`)}}`), 4400],
  ["a number no database keeps exactly", (w) => w.durable("conv.part", part("conv-j1", { messageSeq: 1e300 })), 4400],
  ["an id with a zero byte", (w) => w.durable("conv.part", part("conv-j1", { partId: "a\u0000b" })), 4400],
  ["a chunk outside its count", (w) => w.durable("conv.part", part("conv-j1", { chunk: 9, of: 2, part: "x" })), 4400],
]) {
  test(`${name} closes the link and nothing ends the process`, async (t) => {
    const rig = await createRig(t);
    const a = await rig.task("w1", "j1");
    send(a.worker);
    assert.equal(await a.worker.closed, code);
    assert.deepEqual(rig.fatals, []);
    assert.deepEqual(rig.store.parts("conv-j1"), []);
  });
}

test("a frame that claims to answer a request can't reach another task's conversation", async (t) => {
  // the frozen core skips its "may this worker say this?" check for a frame with `re`
  const rig = await createRig(t);
  const victim = await rig.task("w1", "j1");
  const other = await rig.task("w2", "j2");
  other.worker.durable("conv.part", part("conv-j1"), { re: "anything" });
  await other.worker.closed;
  assert.deepEqual(rig.store.parts("conv-j1"), []);
  assert.equal(rig.store.getRun(victim.key).run.status, "assigned");
});

test("a second run's credential: 403 on bundles, packs and tools, refused frames, and it is revoked", async (t) => {
  const data = Buffer.from("instructions");
  const sha = createHash("sha256").update(data).digest("hex");
  for (const probe of [
    { name: "base bundle", go: (rig, b) => rig.http("GET", bundlePath("j1", "base.bundle"), { credential: b.credential }) },
    { name: "work bundle", go: (rig, b) => rig.http("PUT", bundlePath("j1", "work.bundle"), { credential: b.credential, body: "x", headers: { "x-manta-head": "0".repeat(40) } }) },
    { name: "pack file", go: (rig, b) => rig.http("GET", bundlePath("j1", `pack/${sha}`), { credential: b.credential }) },
    { name: "file", go: (rig, b) => rig.http("PUT", bundlePath("j1", `files/${sha}`), { credential: b.credential, body: "x" }) },
    { name: "a frame", go: async (_rig, b) => (b.worker.durable("conv.part", part("conv-j1")), await b.worker.closed, { status: 403 }) },
    { name: "a tool call", go: async (_rig, b) => (b.worker.send("tool.call", { callId: "c1", convId: "conv-j1", afterSeq: 0, method: "POST", path: "/api/progress", payload: {} }), await b.worker.closed, { status: 403 }) },
  ]) {
    await t.test(probe.name, async (t) => {
      const rig = await createRig(t);
      rig.store.tx(() => rig.store.putBlob(sha, data));
      await rig.task("w1", "j1", { pack: [{ path: ".agents/skills/x.md", sha256: sha, bytes: data.length }] });
      const b = await rig.task("w2", "j2");
      assert.equal((await probe.go(rig, b)).status, 403);
      await until(() => rig.core.linkState("w2") === "revoked");
      await assert.rejects(rig.link(b.credential).open, { message: /401/ });
      assert.equal((await rig.http("GET", bundlePath("j2", "base.bundle"), { credential: b.credential })).status, 401);
      assert.deepEqual(rig.calls, []);
      assert.deepEqual(rig.store.parts("conv-j1"), []);
      assert.equal(rig.store.getRun("j1:1").run.status, "assigned");
    });
  }
});

test("the run's own worker gets its pack files, and only those listed", async (t) => {
  const rig = await createRig(t);
  const data = Buffer.from("instructions");
  const sha = createHash("sha256").update(data).digest("hex");
  const unlisted = "f".repeat(64);
  rig.store.tx(() => (rig.store.putBlob(sha, data), rig.store.putBlob(unlisted, data)));
  const a = await rig.task("w1", "j1", { pack: [{ path: ".agents/skills/x.md", sha256: sha, bytes: data.length }] });
  const got = await rig.http("GET", bundlePath("j1", `pack/${sha}`), { credential: a.credential });
  assert.equal(got.status, 200);
  assert.equal(got.bytes.toString(), "instructions");
  assert.equal((await rig.http("GET", bundlePath("j1", `pack/${unlisted}`), { credential: a.credential })).status, 404);
  assert.equal((await rig.http("PUT", bundlePath("j1", `files/${sha}`), { credential: a.credential, body: "x" })).status, 400, "bytes that don't match their hash");
  assert.equal(rig.core.linkState("w1"), "online");
});

test("after the task's result, its credential no longer reaches bundles or tools", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  a.worker.durable("job.result", { jobId: "j1", attempt: 1, epoch: 1, outcome: "done", endCode: "completed", resultText: "ok", git: { branch: a.branch, baseSha: rig.baseSha, headSha: rig.baseSha, delivered: true, commits: 0 }, at: Date.now() });
  await until(() => rig.results.length === 1);
  assert.equal((await rig.http("GET", bundlePath("j1", "base.bundle"), { credential: a.credential })).status, 403);
});

test("a worker that sends more than an attempt can is revoked", async (t) => {
  const rig = await createRig(t, { limits: { attemptBytes: 20_000 } });
  const a = await rig.task("w1", "j1");
  for (let i = 0; i < 40; i++) a.worker.durable("conv.part", part("conv-j1", { part: { type: "user", text: "x".repeat(1000) } }));
  await until(() => rig.core.linkState("w1") === "revoked");
  assert.ok(rig.store.parts("conv-j1").length <= 1);
});

test("a flood is read no faster than its limit, the event loop stays free and another worker is served", async (t) => {
  const rig = await createRig(t, { limits: { framesPerSecond: 100, frameBurst: 100 } });
  const a = await rig.task("w1", "j1");
  const b = await rig.task("w2", "j2");
  const flood = 3000;
  for (let i = 1; i <= flood; i++) a.worker.durable("conv.part", part("conv-j1", { messageSeq: i, messageId: `m${i}`, partId: `m${i}:0` }));
  const count = () => rig.store.db.prepare("SELECT count(*) AS n FROM part WHERE conv_id = 'conv-j1'").get().n;
  let worst = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    const at = performance.now();
    worst = Math.max(worst, at - last - 10);
    last = at;
  }, 10);
  const started = performance.now();
  b.worker.durable("conv.part", part("conv-j2"));
  await until(() => rig.store.parts("conv-j2").length === 1, 3000);
  const otherMs = performance.now() - started;
  await new Promise((r) => setTimeout(r, 1500));
  clearInterval(beat);
  const applied = count();
  t.diagnostic(`applied ${applied} of ${flood} after ${Math.round(performance.now() - started)} ms; other worker answered in ${Math.round(otherMs)} ms; worst event-loop lateness ${worst.toFixed(1)} ms`);
  assert.ok(applied < 450, `${applied} frames applied`);
  // The pump drains one batch per setImmediate turn, so the loop is never held long by design;
  // this guards against the flood being processed in one synchronous pass, which would hold it for
  // multiple seconds. A tighter budget is flaky on loaded shared runners, where one batch's SQLite
  // write plus GC/scheduling jitter alone can exceed a few hundred ms (seen at 372 ms in CI).
  assert.ok(worst < 1000, `the loop was held ${worst} ms`);
});

test("what a link has queued is stored in one turn", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  const batches = [];
  const onFrames = rig.core.onFrames;
  rig.core.onFrames = (conn, frames) => (batches.push(frames.length), onFrames(conn, frames));
  for (let i = 1; i <= 200; i++) a.worker.durable("conv.part", part("conv-j1", { messageSeq: i, messageId: `m${i}`, partId: `m${i}:0` }));
  await until(() => rig.store.parts("conv-j1").length === 200);
  assert.ok(Math.max(...batches) > 1 && Math.max(...batches) <= 64, `batches of ${batches}`);
});

test("a frame of a type from a newer worker is counted by the core", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  const raw = (o) => a.worker.ws.send(JSON.stringify({ v: 1, id: "0".repeat(26), body: {}, ...o }));
  raw({ type: "something.new", seq: 2 });
  a.worker.durable("conv.part", part("conv-j1"), { seq: 3 });
  await until(() => rig.store.parts("conv-j1").length === 1);
  assert.equal(rig.store.getWorker("w1").applied, 3, "no gap: the unknown one was counted");
});

for (const hostile of [{ type: "something.new", seq: 0 }, { type: "something.new", seq: 4, prev: 9 }]) {
  test(`a frame ${JSON.stringify(hostile)} ends the link, not the process`, async (t) => {
    const rig = await createRig(t);
    const a = await rig.task("w1", "j1");
    a.worker.ws.send(JSON.stringify({ v: 1, id: "0".repeat(26), body: {}, ...hostile }));
    assert.equal(await a.worker.closed, 4400);
    assert.deepEqual(rig.fatals, []);
  });
}

test("chunks that don't make a record close the link once, and revoke a worker that sends them again", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  const chunked = (w) => [0, 1].forEach((chunk) => w.send("conv.part", part("conv-j1", { part: "{not json", chunk, of: 2 }), { seq: 2 + chunk }));
  chunked(a.worker);
  assert.equal(await a.worker.closed, 4400);
  assert.equal(rig.core.linkState("w1"), "online");
  const again = rig.link(a.credential);
  await again.open;
  again.hello("w1", { lastAck: 1 });
  await until(() => again.got.some((f) => f.type === "welcome"));
  chunked(again);
  await until(() => rig.core.linkState("w1") === "revoked");
  assert.deepEqual(rig.fatals, []);
});

for (const [name, limits, send] of [
  ["questions", { attemptAsks: 2 }, (w, i) => w.durable("conv.ask", { convId: "conv-j1", askId: `q${i}`, kind: "question", body: { sessionID: "ses_j1" } })],
  ["subagents", { attemptChildren: 2 }, (w, i) => w.durable("conv.child", { convId: `conv-j1/ses_${i}`, parentConvId: "conv-j1", sessionId: `ses_${i}` })],
]) {
  test(`an attempt has only so many ${name}; one more revokes it`, async (t) => {
    const rig = await createRig(t, { limits });
    const a = await rig.task("w1", "j1");
    a.worker.durable("job.state", { jobId: "j1", attempt: 1, epoch: 1, state: "running", at: 1 });
    send(a.worker, 1);
    send(a.worker, 2);
    await until(() => rig.store.quota("j1:1")[name === "questions" ? "asks" : "children"] === 2);
    assert.equal(rig.core.linkState("w1"), "online");
    send(a.worker, 3);
    await until(() => rig.core.linkState("w1") === "revoked");
    assert.equal(rig.store.quota("j1:1")[name === "questions" ? "asks" : "children"], 2);
  });
}

const child = (worker, sessionId, parent = "conv-j1") => worker.durable("conv.child", { convId: `${parent}/${sessionId}`, parentConvId: parent, sessionId });

test("a subagent is taken only with a session id of its own: not a path, not another conversation's, not the box's", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  await rig.task("w2", "j2");
  rig.boxSessions.add("ses_boxchat");
  const refused = ["..", ".", "child", "ses_", "ses_a.b", "ses_j2", "ses_j1", "ses_boxchat"];
  for (const sessionId of refused) child(a.worker, sessionId);
  child(a.worker, "ses_0123456789abCDEFGHIJKLMNOP"); // the shape OpenCode mints, as earlier releases send it
  await until(() => rig.store.getConv("conv-j1/ses_0123456789abCDEFGHIJKLMNOP"));
  for (const sessionId of refused) assert.equal(rig.store.getConv(`conv-j1/${sessionId}`), null, sessionId);
  assert.equal(rig.core.linkState("w1"), "online", "refused, not punished");
  assert.deepEqual(rig.fatals, []);
});

test("a new subagent is refused when its id already has a mailbox folder, in any case, or a hosted page on the box", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  rig.boxSessions.add("ses_boxchat"); // the box's engine knows only this exact id
  // a chat's mailbox, under another case: a disk that ignores case would give `ses_BOXCHAT` this very folder
  mkdirSync(join(outboxRoot(), "ses_boxchat"), { recursive: true });
  mkdirSync(join(outboxRoot(), "ses_forgotten"), { recursive: true }); // OpenCode no longer knows this chat
  await savePages([{ id: "p1", subdomain: "left-over", sessionID: "ses_paged" }]);
  const refused = ["ses_BOXCHAT", "ses_forgotten", "ses_paged"];
  for (const sessionId of refused) child(a.worker, sessionId);
  child(a.worker, "ses_fresh");
  await until(() => rig.store.getConv("conv-j1/ses_fresh"));
  for (const sessionId of refused) assert.equal(rig.store.getConv(`conv-j1/${sessionId}`), null, sessionId);
  assert.equal(rig.core.linkState("w1"), "online", "refused, not punished");
  assert.deepEqual(rig.fatals, []);
});

test("a subagent already accepted for this task is accepted again after a dropped link, its mailbox and page notwithstanding", async (t) => {
  const rig = await createRig(t);
  const told = [];
  rig.host.onChild = (c) => told.push(c.sessionId);
  const a = await rig.task("w1", "j1");
  a.worker.durable("job.state", { jobId: "j1", attempt: 1, epoch: 1, state: "running", at: 1 });
  child(a.worker, "ses_sent");
  await until(() => told.length === 1);
  mkdirSync(join(outboxRoot(), "ses_sent"), { recursive: true }); // it handed over a file
  await savePages([{ id: "p2", subdomain: "its-own", sessionID: "ses_sent" }]); // and hosted a page
  a.worker.ws.terminate();
  const again = rig.link(a.credential);
  await again.open;
  again.hello("w1", { lastAck: 3 }); // accept, job.state and the child were taken
  await until(() => again.got.some((f) => f.type === "welcome"));
  again.send("conv.child", { convId: "conv-j1/ses_sent", parentConvId: "conv-j1", sessionId: "ses_sent" }, { seq: 4 });
  await until(() => told.length === 2);
  assert.deepEqual(told, ["ses_sent", "ses_sent"]);
  assert.deepEqual(rig.fatals, []);
});

test("while the server can't say whose a session is, the link drops and the subagent is taken when it comes again", async (t) => {
  const rig = await createRig(t);
  const a = await rig.task("w1", "j1");
  let down = true;
  rig.host.boxSession = async () => {
    if (down) throw new Error("the server isn't listening");
    return false;
  };
  child(a.worker, "ses_sub");
  assert.equal(await a.worker.closed, 1011);
  assert.equal(rig.store.getConv("conv-j1/ses_sub"), null);
  down = false;
  const again = rig.link(a.credential);
  await again.open;
  again.hello("w1", { lastAck: 1 });
  await until(() => again.got.some((f) => f.type === "welcome"));
  again.send("conv.child", { convId: "conv-j1/ses_sub", parentConvId: "conv-j1", sessionId: "ses_sub" }, { seq: 2 });
  await until(() => rig.store.getConv("conv-j1/ses_sub"));
});

test("what an attempt has used is read from the store, so a restart resets nothing", async (t) => {
  const rig = await createRig(t, { limits: { attemptBytes: 100_000 } });
  const a = await rig.task("w1", "j1");
  rig.store.spend("j1:1", 100_000); // as an earlier life of the process left it
  rig.store.flush();
  a.worker.send("ping", {});
  await until(() => rig.core.linkState("w1") === "revoked");
});

test("attachments: only the hashes the run's messages name", async (t) => {
  const rig = await createRig(t);
  const data = Buffer.from("a picture");
  const sha = createHash("sha256").update(data).digest("hex");
  const other = "e".repeat(64);
  rig.store.tx(() => (rig.store.putBlob(sha, data), rig.store.putBlob(other, data)));
  const a = await rig.task("w1", "j1");
  rig.core.conv("conv-j1", "prompt", { messageId: "msg_2", parts: [{ type: "file", url: `manta-attachment:${sha}` }], attachments: [{ sha256: sha, bytes: data.length }] });
  const get = (h) => rig.http("GET", bundlePath("j1", `attachments/${h}`), { credential: a.credential });
  assert.equal((await get(sha)).bytes.toString(), "a picture");
  assert.equal((await get(other)).status, 404);
});

test("the engine's log: once per attempt, private, on the run's row, at most the cap, gone after 30 days", async (t) => {
  const rig = await createRig(t, { logLimit: 1000 });
  const a = await rig.task("w1", "j1");
  const b = await rig.task("w2", "j2");
  const put = (c, job, body, headers) => rig.http("PUT", bundlePath(job, "engine.log.gz"), { credential: c.credential, body, headers });
  assert.equal((await put(a, "j1", "x".repeat(2000))).status, 413);
  assert.equal((await put(a, "j1", "x".repeat(2000), { "transfer-encoding": "chunked" })).status, 413);
  assert.equal((await put(a, "j1", "log bytes")).status, 200);
  assert.equal((await put(a, "j1", "again")).status, 409);
  const path = rig.store.getRun("j1:1").logPath;
  assert.equal(readFileSync(path, "utf8"), "log bytes");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(rig.store.quota("j1:1").bytes > 1000, "uploads count");
  assert.deepEqual(readdirSync(join(rig.dir, "logs")), ["j1-1.log.gz"]);
  const old = new Date(Date.now() - 31 * 86_400_000);
  utimesSync(path, old, old);
  assert.equal((await put(b, "j2", "newer")).status, 200);
  assert.deepEqual(readdirSync(join(rig.dir, "logs")), ["j2-1.log.gz"]);
});

const form = { id: "frm_1", sessionID: "ses_j1", fields: [{ key: "q0", type: "string", title: "x".repeat(70_000) }, { key: "q1", type: "multiselect" }] };
for (const [kind, body, check] of [
  ["question", form, (answer) => assert.deepEqual(Object.keys(answer.answer), ["q0", "q1"]) || assert.match(answer.answer.q0, /64 KiB/) || assert.match(answer.answer.q1[0], /64 KiB/)],
  ["permission", { id: "per_1", metadata: { diff: "x".repeat(70_000) } }, (answer) => assert.equal(answer, "reject")],
]) {
  test(`a ${kind} over 64 KiB is answered for the agent, not stored, and repeating it revokes nobody`, async (t) => {
    const rig = await createRig(t);
    const a = await rig.task("w1", "j1");
    const ask = { convId: "conv-j1", askId: body.id, kind, body };
    a.worker.durable("conv.ask", ask);
    await until(() => a.worker.got.some((f) => f.type === "conv.answer"));
    const answer = a.worker.got.find((f) => f.type === "conv.answer");
    assert.equal(answer.body.askId, body.id);
    assert.ok(answer.ack >= 2, "the answer itself says the question arrived");
    check(answer.body.answer);
    // the answer was lost with the link: the same frame comes again, and is answered again
    a.worker.send("conv.ask", ask, { seq: 2 });
    await until(() => a.worker.got.filter((f) => f.type === "conv.answer").length === 2);
    a.worker.durable("conv.ask", { ...ask, askId: `${body.id}b` });
    await until(() => a.worker.got.filter((f) => f.type === "conv.answer").length === 3);
    assert.equal(rig.core.linkState("w1"), "online");
    assert.equal(rig.store.quota("j1:1").asks, 0);
    assert.equal(rig.store.getWorker("w1").applied, 3);
    assert.deepEqual(rig.fatals, []);
  });
}

test("a machine may fetch the largest pack twice in a minute", () => {
  assert.ok(GATEWAY_LIMITS.requestsPerMinute >= 2 * PACK_LIMITS.files + 100);
});

// ---- the sessions a machine may name ----
/** A running task, with everything the server hears of it collected, its live events through the server's own session host. */
async function heard(t, more) {
  const rig = await createRig(t, more);
  const events = [];
  const asks = [];
  const statuses = [];
  const sessions = createSessionHost({ engine: () => null, onEvent: (e) => events.push(e), onResync() {} });
  rig.host.onEvent = (event) => sessions.conv({ kind: "event", event });
  rig.host.onAsk = (ask) => asks.push(ask);
  rig.host.onStatus = (status) => statuses.push(status);
  const a = await rig.task("w1", "j1");
  await rig.task("w2", "j2");
  a.worker.durable("job.state", { jobId: "j1", attempt: 1, epoch: 1, state: "running", at: 1 });
  const event = (type, data, convId = "conv-j1", worker = a.worker) => worker.send("conv.event", { convId, event: { type, data } });
  const ask = (askId, sessionID, convId = "conv-j1", worker = a.worker) => worker.durable("conv.ask", { convId, askId, kind: "question", body: { id: askId, sessionID, fields: [] } });
  const sync = async (id, worker = a.worker) => {
    event("session.step.started", { sessionID: "ses_j1", n: id }, "conv-j1", worker);
    await until(() => events.some((e) => e.data.n === id));
  };
  const names = () => events.filter((e) => e.data.n === undefined).map((e) => e.type);
  const warnings = () => rig.logs.filter((l) => l.includes("not its task's"));
  return { rig, a, sessions, events, asks, statuses, event, ask, sync, names, warnings };
}

test("an event or a status of the engine that names another conversation is dropped, whatever field names it, and logged once", async (t) => {
  const { rig, a, sessions, event, sync, names, warnings } = await heard(t);
  child(a.worker, "ses_sub");
  await until(() => rig.store.getConv("conv-j1/ses_sub"));
  event("session.execution.started", { sessionID: "ses_boxchat" }); // the status the server's lists go by
  event("session.text.delta", { sessionID: "ses_j2" }); // another task's
  event("form.created", { sessionID: "ses_j1", form: { id: "frm_x", sessionID: "ses_boxchat" } });
  event("shell.started", { info: { id: "sh_x", metadata: { sessionID: "ses_boxchat" } } });
  event("session.created", { sessionID: "ses_j1", parentID: "ses_boxchat" });
  event("session.tool.progress", { sessionID: "ses_j1", metadata: { sessionID: "ses_j2" } });
  event("session.text.delta", { sessionID: 7 });
  event("session.created", { sessionID: "ses_sub", info: { parentID: "ses_boxchat" } }, "conv-j1/ses_sub"); // the knowledge base files it under its parent
  event("session.execution.started", { info: { id: "ses_boxchat" } });
  event("session.moved", { session: { id: "ses_boxchat" } });
  a.worker.send("conv.event", { convId: "conv-j1", event: { type: "session.updated", data: {}, properties: { sessionID: "ses_boxchat" } } });
  event("session.tool.success", { sessionID: "ses_j1", metadata: { sessionId: "ses_boxchat" } });
  await sync(1);
  assert.deepEqual(names(), []);
  for (const id of ["ses_boxchat", "ses_j2", 7]) assert.equal(sessions.owns(id), false, `${id} is not treated as running on a machine`);
  assert.equal(warnings().length, 1);
  assert.equal(rig.core.linkState("w1"), "online");
});

test("a session id that is not a string is another conversation's: dropped, and nothing ends the process", async (t) => {
  const { rig, event, ask, sync, asks, names, warnings } = await heard(t);
  const id = { toString: 1 }; // turning this into a string throws
  event("session.text.delta", { sessionID: id });
  ask("frm_bad", id);
  event("session.tool.progress", { sessionID: "ses_j1", metadata: { sessionID: id } });
  await sync(1);
  assert.deepEqual(rig.fatals, []);
  assert.equal(rig.core.linkState("w1"), "online");
  assert.deepEqual(names(), []);
  assert.deepEqual(asks, []);
  assert.equal(warnings().length, 1);
});

test("the engine's events that carry their session outside data.sessionID arrive", async (t) => {
  const { event, sync, names, warnings } = await heard(t);
  event("form.created", { form: { id: "frm_1", sessionID: "ses_j1" } });
  event("shell.created", { info: { id: "sh_1", metadata: { sessionID: "ses_j1" } } });
  await sync(1);
  assert.deepEqual(names(), ["form.created", "shell.created"]);
  assert.deepEqual(warnings(), []);
});

test("a question naming another conversation, or none, is not stored and not passed on; the frame is still acknowledged", async (t) => {
  const { rig, ask, sync, asks, warnings } = await heard(t);
  ask("frm_box", "ses_boxchat");
  ask("frm_other", "ses_j2");
  ask("frm_none", undefined);
  ask("frm_own", "ses_j1");
  await until(() => asks.length === 1);
  await sync(1);
  assert.deepEqual(asks.map((q) => q.askId), ["frm_own"]);
  assert.deepEqual(rig.store.getConv("conv-j1").conv.asks.map((q) => q.askId), ["frm_own"]);
  assert.equal(rig.store.getWorker("w1").applied, 6); // accept, the state and four questions
  assert.equal(warnings().length, 1);
});

test("the task's own and its accepted subagents' events, questions and statuses arrive, also after a dropped link", async (t) => {
  const { rig, a, event, ask, sync, events, asks, statuses, warnings } = await heard(t);
  const conv = "conv-j1/ses_sub";
  const all = async (worker, round) => {
    event("session.step.ended", { sessionID: "ses_j1", r: round }, "conv-j1", worker);
    event("session.text.delta", { sessionID: "ses_sub", r: round }, conv, worker);
    event("session.created", { sessionID: "ses_sub", parentID: "ses_j1", r: round }, conv, worker);
    event("session.tool.progress", { sessionID: "ses_j1", metadata: { sessionID: "ses_sub" }, r: round }, "conv-j1", worker);
    ask(`frm_root${round}`, "ses_j1", "conv-j1", worker);
    ask(`frm_sub${round}`, "ses_sub", conv, worker);
    worker.durable("conv.status", { convId: conv, state: "busy", at: round });
    await until(() => asks.length === round * 2 && statuses.length === round && events.filter((e) => e.data.r === round).length === 4);
  };
  child(a.worker, "ses_sub");
  await all(a.worker, 1);
  a.worker.ws.terminate();
  const again = rig.link(a.credential);
  await again.open;
  again.hello("w1", { lastAck: 6, runs: [{ jobId: "j1", attempt: 1, epoch: 1, state: "running" }] }); // accept, the state, the child, two questions and the status
  await until(() => again.got.some((f) => f.type === "welcome"));
  let seq = 6;
  again.durable = (type, body) => again.send(type, body, { seq: ++seq });
  await all(again, 2);
  await sync(1, again);
  assert.deepEqual(warnings(), []);
  // and another conversation's still don't
  event("session.text.delta", { sessionID: "ses_boxchat" }, conv, again);
  ask("frm_box", "ses_boxchat", conv, again);
  await sync(2, again);
  assert.equal(events.some((e) => e.data.sessionID === "ses_boxchat"), false);
  assert.equal(asks.length, 4);
  assert.equal(warnings().length, 1);
});

test("an event naming a subagent ahead of its announcement waits for it to be accepted", async (t) => {
  const { a, rig, event, sync, names, events } = await heard(t);
  let answer;
  rig.host.boxSession = () => new Promise((r) => (answer = r)); // accepting it waits for the server
  event("session.tool.progress", { sessionID: "ses_j1", metadata: { sessionID: "ses_sub" } });
  await sync(1);
  assert.deepEqual(names(), []);
  child(a.worker, "ses_sub");
  await until(() => answer);
  answer(false);
  await until(() => names().length === 1);
  assert.equal(events.at(-1).data.metadata.sessionID, "ses_sub");
});

test("an event naming a subagent that is refused is never passed on, and held events are bounded", async (t) => {
  const { a, rig, event, sync, names, warnings } = await heard(t, { limits: { heldEvents: 2 } });
  rig.boxSessions.add("ses_boxchat");
  const progress = (sessionID) => event(`progress ${sessionID}`, { sessionID: "ses_j1", metadata: { sessionID } });
  progress("ses_boxchat");
  await sync(1);
  assert.deepEqual(warnings(), []);
  child(a.worker, "ses_boxchat");
  await until(() => warnings().length === 1);
  for (const id of ["ses_one", "ses_two", "ses_three"]) progress(id);
  for (const id of ["ses_one", "ses_three"]) child(a.worker, id);
  await until(() => names().length === 1);
  await sync(2);
  assert.deepEqual(names(), ["progress ses_three"], "the oldest of three made room for the third");
});

test("a good enrolment is told to the host, a refused one is not", async (t) => {
  const rig = await createRig(t);
  const told = [];
  rig.host.enrolled = (workerId) => told.push(workerId);
  const { code } = await rig.enrol("w1");
  assert.deepEqual(told, ["w1"]);
  assert.equal((await rig.http("POST", HTTP.enroll, { body: JSON.stringify({ code }) })).status, 403);
  assert.deepEqual(told, ["w1"]);
});

// ---- a run's secret files ----

test("a machine's secret files are asked of the server each time, over an encrypted link, for its own run only, and never logged", async (t) => {
  const rig = await createRig(t);
  const asked = [];
  let refuse = false;
  rig.host.secrets = async (a) => {
    asked.push(a);
    if (refuse) throw new Error("No secret named TOKEN is in scope");
    return [{ path: a.name ?? "EVERY", value: "MARKER-VALUE" }];
  };
  const a = await rig.task("w1", "j1");
  const b = await rig.task("w2", "j2");
  const path = "/worker/v1/runs/j1/1/secrets";
  const get = (url = path, over = {}) => rig.http("GET", url, { credential: a.credential, ...over });

  const all = await get();
  assert.deepEqual([all.status, all.body, all.headers["cache-control"]], [200, { secrets: [{ path: "EVERY", value: "MARKER-VALUE" }] }, "no-store"]);
  assert.deepEqual((await get(`${path}?key=TOKEN`)).body.secrets, [{ path: "TOKEN", value: "MARKER-VALUE" }]);
  assert.deepEqual(asked, [
    { runKey: "j1:1", sessionId: "ses_j1", projectId: "proj-1", name: undefined },
    { runKey: "j1:1", sessionId: "ses_j1", projectId: "proj-1", name: "TOKEN" },
  ]);
  // through the box's proxy, and over the tailnet
  assert.equal((await get(path, { from: "203.0.113.7", headers: { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.7" } })).status, 200);
  assert.equal((await get(path, { from: "100.101.2.3" })).status, 200);

  asked.length = 0;
  assert.equal((await get(path, { from: "203.0.113.7" })).status, 403);
  assert.equal((await get(path, { from: "203.0.113.7", headers: { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "http" } })).status, 403);
  assert.equal((await get(path, { credential: b.credential })).status, 403);
  assert.equal((await rig.http("GET", path)).status, 401);
  assert.equal((await get(`${path}?key=..%2Fx`)).status, 400);
  assert.equal((await rig.http("PUT", path, { credential: a.credential, body: "x" })).status, 405);
  assert.deepEqual(asked, []);

  refuse = true;
  const no = await get(`${path}?key=TOKEN`);
  assert.equal(no.status, 502);
  assert.doesNotMatch(no.bytes.toString(), /MARKER|TOKEN/);
  assert.doesNotMatch(rig.logs.join("\n"), /MARKER/);
  // the server's refusal can name a secret: the log says the run and the fact only
  assert.ok(rig.logs.join("\n").includes("its secrets were not given"));
  assert.ok(!rig.logs.join("\n").includes("TOKEN"), "a secret's name is in the log");
});

test("a run's skills go to the machine that holds it only, and only that run's commit", async (t) => {
  const rig = await createRig(t);
  const asked = [];
  rig.host.skills = async (commit, have, file) => {
    asked.push([commit, have]);
    if (have === commit) return false;
    writeFileSync(file, "the bundle");
    return true;
  };
  const commit = "a".repeat(40);
  const a = await rig.task("w1", "j1", { skills: commit });
  const b = await rig.task("w2", "j2", { skills: "b".repeat(40) });
  assert.equal(a.worker.got.find((f) => f.type === "offer").body.params.skills, undefined, "a worker that doesn't say `skills` is not sent them");
  const path = "/worker/v1/runs/j1/1/skills.bundle";
  const get = (url, credential = a.credential) => rig.http("GET", url, { credential });
  const whole = await get(path);
  assert.deepEqual([whole.status, whole.bytes.toString()], [200, "the bundle"]);
  assert.equal((await get(`${path}?have=${commit}`)).status, 204);
  assert.deepEqual(asked, [[commit, null], [commit, commit]]);
  assert.equal((await get(path, b.credential)).status, 403);
  assert.equal((await rig.http("GET", path)).status, 401);
  assert.equal(asked.length, 2);
});
