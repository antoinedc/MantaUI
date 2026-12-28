// What a session on a machine takes and refuses, and what the server hears about it. The reads are in parity.test.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as server from "../../server/opencode.mjs";
import { createSessionHost } from "../link/sessionHost.mjs";
import { recording, world } from "./world.fixture.mjs";

const { root, child, perm, directory } = recording;
const post = (w, path, body, session = root) => w.call("POST", `/api/session/${session}${path}`, body);
const framesOf = (w, type) => w.frames.filter((f) => f.type === type);
const answered = (request) => recording.engine.writes[request];
const engineWrite = (suffix) => Object.entries(recording.engine.writes).find(([k]) => k.startsWith("POST") && k.endsWith(suffix))[1];
/** The same keys, whatever the values. */
const shape = (v) => (Array.isArray(v) ? v.map(shape) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])])) : typeof v);

test("a message is stored under the caller's id and answered at once, also while its machine is out of reach; again changes nothing", async () => {
  const w = world("asking");
  const first = await post(w, "/prompt", { id: "msg_mine", text: "hello" });
  assert.equal(first.status, 200);
  assert.deepEqual(shape(first.body), shape(engineWrite("/prompt").body));
  assert.equal(first.body.data.id, "msg_mine");
  assert.deepEqual(await post(w, "/prompt", { id: "msg_mine", text: "hello" }), first);
  const stored = w.conv("conv-record").conv.prompts.filter((p) => p.messageId === "msg_mine");
  assert.deepEqual(stored.map((p) => p.parts), [[{ type: "text", text: "hello" }]]);
  const inbox = (await w.call("GET", `/api/session/${root}/inbox`)).body.data;
  assert.equal(inbox.filter((i) => i.id === "msg_mine").length, 1);
});

test("a message already in the conversation is answered, not sent again", async () => {
  const w = world("over");
  const res = await post(w, "/prompt", { id: "msg_first_record", text: "SCRIPT[record] go" });
  assert.deepEqual([res.status, res.body.data.id], [200, "msg_first_record"]);
  assert.equal(w.conv("conv-record").conv.prompts.some((p) => p.messageId === "msg_first_record"), false);
  assert.equal(w.emitted.length, 0);
});

test("files up to 256 KiB together travel in the message; more are stored by hash", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const small = join(dir, "a small.txt");
  const big = join(dir, "big.png");
  writeFileSync(small, "note");
  writeFileSync(big, Buffer.alloc(300 * 1024, 1));
  const w = world("asking");
  await post(w, "/prompt", { id: "msg_small", text: "a", files: [{ uri: `file://${small}`, name: "a small.txt" }] });
  await post(w, "/prompt", { id: "msg_big", text: "b", files: [{ uri: `file://${big}`, name: "big.png" }] });
  const [a, b] = ["msg_small", "msg_big"].map((id) => w.conv("conv-record").conv.prompts.find((p) => p.messageId === id));
  assert.deepEqual([a.parts[1].uri, a.attachments], [`data:text/plain;base64,${Buffer.from("note").toString("base64")}`, undefined]);
  const [attachment] = b.attachments;
  assert.deepEqual([attachment.bytes, attachment.mime, b.parts[1].uri], [300 * 1024, "image/png", `manta-attachment:${attachment.sha256}`]);
  assert.equal(w.store.getBlob(attachment.sha256).length, 300 * 1024);
  const inbox = (await w.call("GET", `/api/session/${root}/inbox`)).body.data.find((i) => i.id === "msg_big");
  assert.equal(Buffer.from(inbox.payload.files[0].data, "base64").length, 300 * 1024);
});

test("a message that can't travel is refused in a plain sentence: too large 413, a file that isn't there 400", async () => {
  const w = world("asking");
  const big = await post(w, "/prompt", { id: "msg_huge", text: "x".repeat(2 * 1048576) });
  assert.deepEqual([big.status, big.body.message], [413, "The message is too large to send to the machine."]);
  const gone = await post(w, "/prompt", { id: "msg_gone", text: "x", files: [{ uri: "file:///nothing/here.png", name: "here.png" }] });
  assert.deepEqual([gone.status, gone.body.message], [400, "The file here.png could not be read (ENOENT)."]);
  assert.equal(w.conv("conv-record").conv.prompts.some((p) => ["msg_huge", "msg_gone"].includes(p.messageId)), false);
});

test("a message for a task that has ended waits, and the server is told to start the next round", async () => {
  const w = world("over");
  await post(w, "/prompt", { id: "msg_after", text: "one more" });
  const [waiting] = w.emitted.filter((e) => e.type === "waiting");
  assert.deepEqual([waiting.convId, waiting.key], ["conv-record", "record:1"]);
  assert.ok(waiting.messageIds.includes("msg_after"));
});

test("a synthetic note is sent as a message, and reads as a note", async () => {
  const w = world("asking");
  const res = await post(w, "/synthetic", { id: "msg_note", text: "a job ended", description: "job" });
  assert.deepEqual(shape(res.body), shape(engineWrite("/synthetic").body));
  assert.deepEqual(w.conv("conv-record").conv.prompts.find((p) => p.messageId === "msg_note").parts, [{ type: "text", text: "a job ended" }]);
  const waiting = (await w.call("GET", `/api/session/${root}/inbox`)).body.data.find((i) => i.id === "msg_note");
  assert.deepEqual([waiting.type, waiting.payload], ["synthetic", { text: "a job ended", description: "job" }]);
  // once the machine has it, it is in the conversation
  w.store.tx(() => w.store.putPart({ convId: "conv-record", sessionId: root, messageId: "msg_note", messageSeq: 99, partId: "msg_note:0", ordinal: 0, rev: 1, final: true, part: { id: "msg_note", type: "user", text: "a job ended", time: { created: 1 } } }, { workerId: "w1", seq: 999, era: 0 }));
  assert.deepEqual((await w.call("GET", `/api/session/${root}/message/msg_note`)).body.data, { id: "msg_note", type: "synthetic", time: { created: 1 }, text: "a job ended", description: "job" });
});

test("a stop is handed to the core, and the turn's question goes with the turn", async () => {
  const w = world("asking");
  const res = await post(w, "/interrupt?resume=false");
  assert.deepEqual([res.status, res.body], [200, { interrupted: true }]);
  w.host.status({ convId: "conv-record", state: "idle", at: 2, outcome: "interrupted" });
  assert.deepEqual((await w.call("GET", `/api/session/${root}/form`)).body.data, []);
});

/** The server's own functions on the real session host, over HTTP into this world's `/engine/*`. */
async function throughServer(t, w, run) {
  const http = createServer((req, res) => void w.host.engine(req, res));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const host = createSessionHost({ engine: () => ({ port: http.address().port, headers: {} }), onEvent() {}, onResync: async () => {} });
  t.after(() => {
    server.setSessionHost(null);
    http.closeAllConnections();
    http.close();
  });
  server.setSessionHost(host);
  await host.connected();
  await run();
}

test("the server's own dismissal closes the question, and adds no message of its own", async (t) => {
  const w = world("asking");
  await throughServer(t, w, async () => {
    const [form] = (await w.call("GET", `/api/session/${root}/form`)).body.data;
    await server.rejectQuestion({ requestId: form.id, sessionId: root });
    assert.deepEqual(w.conv("conv-record").conv.asks[0].answer, { dismissed: true });
    assert.deepEqual((await w.call("GET", `/api/session/${root}/form`)).body.data, []);
  });
});

test("the server's own dismissal closes a subagent's question", async (t) => {
  const w = world("asking");
  const id = `conv-record/${child}`;
  w.store.tx(() => {
    const row = w.store.getConv(id);
    const [ask] = w.store.getConv("conv-record").conv.asks;
    w.store.putConv({ ...row, conv: { ...row.conv, asks: [{ ...ask, askId: "frm_child", body: { ...ask.body, id: "frm_child", sessionID: child } }] } });
  });
  await throughServer(t, w, async () => {
    await server.rejectQuestion({ requestId: "frm_child", sessionId: child });
    assert.deepEqual(w.conv(id).conv.asks[0].answer, { dismissed: true });
    assert.equal(w.conv("conv-record").conv.asks[0].answered, false, "the task's own question stays open");
  });
});

test("a dismissal's message travels with it", async () => {
  const w = world("asking");
  const [form] = (await w.call("GET", `/api/session/${root}/form`)).body.data;
  assert.equal((await w.call("DELETE", `/api/session/${root}/form/${form.id}?message=never%20mind`)).status, 204);
  assert.deepEqual(w.conv("conv-record").conv.asks[0].answer, { dismissed: true, message: "never mind" });
});

test("a question and a permission are answered once; a second answer is the engine's 409", async () => {
  const w = world("asking");
  const [form] = (await w.call("GET", `/api/session/${root}/form`)).body.data;
  assert.equal((await post(w, `/form/${form.id}/reply`, { answer: { q0: "two" } })).status, 204);
  assert.deepEqual(w.conv("conv-record").conv.asks.map((a) => [a.answered, a.answer]), [[true, { answer: { q0: "two" } }]]);
  const again = await post(w, `/form/${form.id}/reply`, { answer: { q0: "one" } });
  const engine = engineWrite("/reply");
  assert.deepEqual([again.status, again.body._tag], [engine.status, engine.body._tag]);
  assert.deepEqual((await w.call("GET", `/api/session/${root}/form`)).body.data, []);

  const p = world("permission");
  const [ask] = (await p.call("GET", `/api/session/${perm}/permission`)).body.data;
  assert.equal((await post(p, `/permission/${ask.id}/reply`, { decision: "once" }, perm)).status, 204);
  assert.equal((await post(p, "/permission/per_nothing/reply", { decision: "once" }, perm)).status, 404);
});

test("delete only marks: the session is gone to readers, its subagent too, and nothing is removed from the store", async () => {
  const w = world("over");
  const res = await w.call("DELETE", `/api/session/${root}`);
  assert.equal(res.status, answered(Object.keys(recording.engine.writes).find((k) => k.startsWith("DELETE"))).status);
  for (const id of [root, child]) {
    const read = await w.call("GET", `/api/session/${id}`);
    assert.deepEqual([read.status, read.body._tag], [404, "SessionNotFoundError"]);
  }
  assert.deepEqual((await w.call("GET", "/_remote/sessions")).body.sessions.filter((s) => [root, child].includes(s.id)).map((s) => s.closed), [true, true]);
  assert.ok(w.store.parts("conv-record").length > 0);
});

test("what a task on a machine can't do is refused with 409 and a sentence, never a success", async () => {
  const w = world("asking");
  const refused = [
    ["POST", `/api/session/${root}/move`, { directory: "/x" }],
    ["POST", `/api/session/${root}/fork`, {}],
    ["POST", `/api/session/${root}/compact`, {}],
    ["POST", `/api/session/${root}/revert/stage`, {}],
    ["POST", `/api/session/${child}/prompt`, { id: "msg_child", text: "hi" }],
    ["DELETE", `/api/session/${root}/inbox/msg_queued_text`, undefined],
    ["POST", `/api/session/${root}/model`, { model: { providerID: "anthropic", id: "another" } }],
    ["DELETE", `/api/shell/sh_1?location%5Bdirectory%5D=${directory}`, undefined],
  ];
  for (const [method, url, body] of refused) {
    const res = await w.call(method, url, body);
    assert.equal(res.status, 409, url);
    assert.match(res.body.message, /task .*on a machine|machine takes no messages/i, url);
  }
  // what is already so is done: the server sets model and agent before a message
  assert.equal((await post(w, "/model", { model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).status, 204);
  assert.equal((await post(w, "/agent", { agent: "build" })).status, 204);
});

test("a command's output is not here: not found in plain words, never empty", async () => {
  const res = await world("asking").call("GET", "/api/shell/sh_1/output?cursor=0");
  assert.deepEqual([res.status, res.body], [404, { _tag: "ShellNotFoundError", message: "The command's output stays on its machine." }]);
});

test("errors have the engine's status and tag", async () => {
  const w = world("over");
  for (const [request, url] of [["GET /api/session/ses_nothing000000000000000000/message"], [`GET /api/session/${root}/message/msg_nothing`]].map(([r]) => [r, r.slice(4)])) {
    const engine = answered(request);
    const host = await w.call("GET", url);
    assert.deepEqual([host.status, host.body._tag], [engine.status, engine.body._tag], url);
  }
  assert.equal(w.host.owns(root), true);
  assert.equal(w.host.owns("ses_local"), false);
});

test("a new session is announced with its id and parent before its machine is asked for live events", () => {
  const w = world("asking");
  w.host.child({ convId: `conv-record/${child}` });
  assert.deepEqual(w.emitted.map((e) => [e.type, e.kind, e.status.id, e.status.parentID, e.status.state]), [["conv", "status", child, root, "busy"]]);
  assert.deepEqual(w.sent, [["watch", "w1", [`conv-record/${child}`]]]);
  w.host.tick();
  assert.equal(w.emitted.filter((e) => e.status.id === child).length, 1, "announced once");
  assert.deepEqual(w.sent.at(-1), ["watch", "w1", ["conv-record", `conv-record/${child}`]], "every running task is watched");
});

test("a status reaches the server with the session's id and parent", () => {
  const w = world("asking");
  assert.deepEqual(w.host.status({ convId: "conv-record", state: "busy", at: 1 }), { convId: "conv-record", state: "busy", at: 1, id: root, parentID: null });
});

// ---- a machine's link returns ----
const bothIds = [root, child];
const rereads = (w) => w.emitted.filter((e) => e.kind === "resync").map((e) => e.sessions);
const settle = () => new Promise((r) => setImmediate(r));
/** The machine's answer to the last request: it comes after everything the machine still owed. */
const answerMachine = async (w, body = { error: "unsupported" }) => {
  w.asked.at(-1).answer(body);
  await settle();
};

test("a returned machine: its task is read again once, after what it owed is stored and its live events were asked for", async () => {
  const w = world("asking");
  w.host.worker("online", "w1");
  assert.equal(w.asked.length, 1);
  assert.equal(w.asked[0].workerId, "w1");
  w.host.tick();
  assert.deepEqual(rereads(w), [], "not before the machine answered");
  w.sent.length = 0;
  await answerMachine(w);
  assert.deepEqual(rereads(w), [bothIds]);
  assert.deepEqual(w.sent, [["watch", "w1", ["conv-record", `conv-record/${child}`]]]);
  w.host.tick();
  assert.deepEqual(rereads(w), [bothIds], "once per return");
  w.host.worker("online", "w1");
  await answerMachine(w);
  assert.deepEqual(rereads(w), [bothIds, bothIds]);
});

test("a task that ended while the link was down is read again, also when its machine stops answering", async () => {
  const w = world("asking");
  w.host.worker("online", "w1");
  w.store.tx(() => {
    const run = w.store.getRun("record:1");
    w.store.putRun({ ...run, run: { ...run.run, status: "terminal" } });
    for (const id of ["conv-record", `conv-record/${child}`]) {
      const row = w.conv(id);
      w.store.putConv({ ...row, conv: { ...row.conv, status: "detached" } });
    }
  });
  await answerMachine(w, { error: "unreachable" });
  assert.deepEqual(rereads(w), [bothIds]);
});

test("a link lost again before the machine answered: the next return reads again, once", async () => {
  const w = world("asking");
  w.host.worker("online", "w1");
  await answerMachine(w, { error: "unreachable" });
  w.host.tick();
  assert.deepEqual(rereads(w), []);
  w.host.worker("online", "w1");
  await answerMachine(w);
  assert.deepEqual(rereads(w), [bothIds]);
});

test("an answer that takes too long is asked for again, not given up", async () => {
  const w = world("asking");
  w.host.worker("online", "w1");
  await answerMachine(w, { error: "timeout" });
  assert.equal(w.asked.length, 2);
  await answerMachine(w);
  assert.deepEqual(rereads(w), [bothIds]);
});

test("with the server not listening yet the re-read waits for it", async () => {
  const w = world("asking");
  w.server.there = false;
  w.host.worker("online", "w1");
  await answerMachine(w);
  w.host.tick();
  w.server.there = true;
  w.host.tick();
  w.host.tick();
  assert.deepEqual(rereads(w), [bothIds]);
});

test("a machine with no task under way, and other news of a machine, ask for no re-read", () => {
  const w = world("over");
  w.host.worker("online", "w1");
  w.host.worker("unreachable", "w1");
  w.host.worker("online", "another");
  assert.equal(w.asked.length, 0);
});

test("a command id that another task is running is refused from a machine", async () => {
  const w = world("asking");
  w.store.tx(() => {
    const [run, row] = [w.store.getRun("record:1"), w.store.getConv("conv-record")];
    w.store.putRun({ ...run, key: "other:1" });
    w.store.putConv({ ...row, id: "conv-other", runKey: "other:1", conv: { ...row.conv, open: { ...row.conv.open, sessionId: "ses_other" } } });
  });
  const command = (id) => ({ id, command: "sleep 9", startedAt: 1 });
  w.host.status({ convId: "conv-record", state: "busy", at: 2, running: [command("sh_taken")] });
  w.host.status({ convId: "conv-other", state: "busy", at: 3, running: [command("sh_taken"), command("sh_own")] });
  const { commands } = (await w.call("GET", "/_remote/pending")).body;
  assert.deepEqual(commands.map((c) => [c.id, c.metadata.sessionID]).sort(), [["sh_own", "ses_other"], ["sh_taken", root]]);
});

test("a stored tool call that names a session outside its task loses the name; its own subagent's stays", async () => {
  const w = world("over");
  const tool = (id, sessionID) => ({ type: "tool", id, name: "subagent", state: { status: "completed", input: {}, content: [], metadata: { sessionID, status: "running" } } });
  const record = { id: "msg_claim", type: "assistant", time: { created: 1 }, content: [tool("call_own", child), tool("call_foreign", "ses_someoneelse"), { ...tool("call_alias", undefined), state: { status: "running", input: {}, metadata: { sessionId: "ses_someoneelse" } } }] };
  w.store.tx(() => w.store.putPart({ convId: "conv-record", sessionId: root, messageId: record.id, messageSeq: 99, partId: "msg_claim:0", ordinal: 0, rev: 1, final: true, part: record }, { workerId: "w1", seq: 999, era: 0 }));
  const read = (await w.call("GET", `/api/session/${root}/message/msg_claim`)).body.data;
  assert.deepEqual(read.content.map((c) => c.state.metadata.sessionID ?? c.state.metadata.sessionId ?? null), [child, null, null]);
});
