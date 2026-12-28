// The real clear and delete RPCs against a real handoff engine (on the fake opencode + tmux): the handoff ends first, or the
// request is refused with nothing changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { buildHandlers, handleRpcRequest } from "./rpc.mjs";
import { createPromptDelivery } from "./promptDelivery.mjs";
import { createScheduler } from "./schedule.mjs";
import { createSpokenNotes } from "./spokenNotes.mjs";
import { deliverWebhook } from "./webhooks.mjs";
import { FULL_BODY, settle, standardWorld } from "./handoff/testWorld.mjs";

function rig(w) {
  const calls = [];
  const listProjects = async () => [{ tmuxSession: "proj", windows: w.windows.map((x) => ({ index: x.windowIndex, name: x.name, opencodeSessionId: x.sid })) }];
  const tmux = {
    listProjects,
    restampSessionId: async (sessionName, windowIndex, sid) => void (calls.push(["restamp", sid]), await w.tmux.restamp(sessionName, windowIndex, sid)),
    killWindow: async () => void (calls.push(["killWindow"]), (w.windows.length = 0)),
  };
  const oc = {
    createSession: async () => (calls.push(["create"]), w.addSession("ses_fresh")),
    deleteSessionRaw: async (id) => void (calls.push(["delete", id]), w.sessions.delete(id)),
    readSession: async () => ({ state: "missing" }),
  };
  const handlers = buildHandlers({ ...stubRpcDeps(), oc, tmux, handoff: w.engine });
  return { calls, handlers };
}

const press = (w) => w.engine.create({ sessionId: "ses_p", trigger: "button", start: true });
const record = (w) => Object.values(w.engine._state.records)[0];
const clear = (h) => h["opencode:clear-session"]({ sessionName: "proj", windowIndex: 3, cwd: "/proj", title: "t" });
const close = (h) => h["sessions:close"]({ project: "proj", windowIndex: 3, deleteConversation: true, expect: { opencodeSessionId: "ses_p" } });
const remove = (h) => h["opencode:delete-session"]({ sessionId: "ses_p", sessionName: "proj", windowIndex: 3 });

/** A handoff parked while its text is written. */
async function writing() {
  const w = standardWorld();
  let release = null;
  w.generateText = () => new Promise((r) => (release = r));
  await press(w);
  await settle(20);
  const finish = async () => {
    const go = release;
    release = null;
    go?.(FULL_BODY);
    await settle(30);
  };
  return { w, finish };
}

/** A handoff whose first message may have landed and can't be confirmed. */
async function sending() {
  const w = standardWorld();
  w.engine = w.build({ mintSessionId: () => "ses_new1" });
  w.failures.send.push({ land: true });
  w.failReads.add("ses_new1");
  await press(w);
  await settle(20);
  return w;
}

for (const [name, op] of [["clear", clear], ["close with delete", close], ["delete-session", remove]]) {
  test(`${name} during the writing ends the handoff, which creates and sends nothing after it`, async () => {
    const { w, finish } = await writing();
    const { handlers } = rig(w);
    await op(handlers);
    await finish();
    assert.equal(record(w).state, "cancelled");
    assert.equal(w.created.length, 0);
    assert.deepEqual(w.posts, []);
  });
}

test("once the first message may have landed, clear and delete answer 'try again' and change nothing", async () => {
  const w = await sending();
  const { handlers, calls } = rig(w);
  await assert.rejects(clear(handlers), /Try again/);
  await assert.rejects(remove(handlers), /Try again/);
  const closed = await close(handlers);
  assert.equal(closed.ok, false);
  assert.match(closed.error, /Try again/);
  assert.deepEqual(await handlers["opencode:delete-session-raw"]("ses_p"), { ok: false, error: closed.error });
  assert.deepEqual(calls, []);
  assert.ok(w.sessions.has("ses_p"));
});

test("a clear that read the window before the handoff moved it does nothing", async () => {
  const w = standardWorld();
  const { handlers, calls } = rig(w);
  let reads = 0;
  const listProjects = async () => {
    const shown = ++reads === 1 ? "ses_p" : "ses_next"; // the switch lands between the two reads
    return [{ tmuxSession: "proj", windows: [{ index: 3, name: "work", opencodeSessionId: shown }] }];
  };
  const late = buildHandlers({ ...stubRpcDeps(), oc: { createSession: async () => calls.push(["create"]), readSession: async () => ({ state: "missing" }) }, tmux: { listProjects, restampSessionId: async () => calls.push(["restamp"]) }, handoff: w.engine });
  await assert.rejects(clear(late), /chat changed/);
  assert.deepEqual(calls, []);
});

test("a close that names a chat the window no longer shows leaves its handoff running", async () => {
  const { w, finish } = await writing();
  const { handlers, calls } = rig(w);
  w.windows[0].sid = "ses_other";
  const res = await close(handlers);
  assert.equal(res.ok, false);
  assert.deepEqual(calls, []);
  w.windows[0].sid = "ses_p";
  await finish();
  assert.equal(record(w).state, "committed");
});

test("a delete that fails keeps the chat, with what the handoff was holding delivered to it", async () => {
  const { w } = await writing();
  await w.engine.admitSynthetic("ses_p", { id: "msg_r", text: "a result", delivery: "queue", resume: true });
  const handlers = buildHandlers({ ...stubRpcDeps(), oc: { deleteSessionRaw: async () => { throw new Error("delete failed"); } }, tmux: { listProjects: async () => [] }, handoff: w.engine });
  await assert.rejects(remove(handlers), /delete failed/);
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_r"]);
});

test("handoff:dismiss passes silence on", async () => {
  const seen = [];
  const handlers = buildHandlers({ ...stubRpcDeps(), oc: {}, handoff: { dismiss: async (id, o) => (seen.push([id, o]), { id }) } });
  await handlers["handoff:dismiss"]({ id: "hof_1", silence: false });
  assert.deepEqual(seen, [["hof_1", { silence: false }]]);
});

test("delete-session of a chat whose window the handoff has moved on does nothing", async () => {
  const w = standardWorld();
  await press(w);
  await settle(20);
  const { handlers, calls } = rig(w);
  await assert.rejects(remove(handlers), /chat changed/);
  assert.deepEqual(calls, []);
});

// ---- the other senders, through their real code, while a handoff is being written ----

/** The box's shared prompt delivery, wired onto the engine as index.mjs does. */
const delivery = (w) => createPromptDelivery({
  sendPrompt: (args) => w.engine.admitOwnedPrompt(args),
  isSwitching: (sid) => w.engine.isSwitching(sid),
  resolveTarget: (sid) => w.engine.resolveAdmissionTarget(sid),
});

/** Sent during the writing: it waits, then runs once in the new chat; the handoff is written once. */
async function assertRunsInNewChat(w, finish, needle) {
  const sent = () => w.posts.filter((p) => String(p.text).includes(needle));
  await settle(30);
  assert.deepEqual(sent(), []);
  await finish();
  assert.equal(record(w).state, "committed");
  assert.equal(w.generateCalls.length, 1);
  assert.deepEqual(sent().map((p) => p.target), [record(w).successorId]);
}

test("a due schedule during the writing is delivered once, to the new chat", async () => {
  const { w, finish } = await writing();
  let jobs = [{ id: "sch_1", sessionID: "ses_p", cron: "* * * * *", prompt: "SCHEDULED", recurring: false }];
  const bus = delivery(w);
  const scheduler = createScheduler({ load: async () => jobs, save: async (next) => void (jobs = next), sendPrompt: (a) => bus.deliver(a), isSwitching: (sid) => w.engine.isSwitching(sid), directoryExists: () => true });
  await scheduler.tick();
  assert.deepEqual(jobs, []);
  await assertRunsInNewChat(w, finish, "SCHEDULED");
});

test("a webhook during the writing is delivered once, to the new chat", async () => {
  const { w, finish } = await writing();
  const token = "a".repeat(32);
  let hooks = [{ id: "whk_1", token, sessionID: "ses_p", label: "ci", provider: "manta", unsigned: true }];
  const bus = delivery(w);
  const res = await deliverWebhook(
    { token, rawBody: Buffer.from('{"note":"WEBHOOKED"}'), headers: {} },
    { load: async () => hooks, save: async (next) => void (hooks = next), enqueue: (sessionId, text, o) => bus.deliver({ sessionId, text, ...o }) },
  );
  assert.equal(res.ok, true);
  await assertRunsInNewChat(w, finish, "WEBHOOKED");
});

test("another app's send during the writing goes to the new chat once", async () => {
  const { w, finish } = await writing();
  const { handlers } = rig(w);
  const res = await handlers["opencode:prompt"]({ sessionId: "ses_p", text: "FROM-PHONE", messageID: "msg_phone" });
  assert.equal(res.held, true);
  await assertRunsInNewChat(w, finish, "FROM-PHONE");
});

// ---- messages sent during a handoff wait on the box ---------------------------------

/** The real handlers over the real engine, with a fake OpenCode inbox and spoken notes. */
async function queueRig(t, parked = writing) {
  const { w, finish } = await parked();
  const inbox = [];
  const spokenPath = join(mkdtempSync(join(tmpdir(), "spoken-")), "spoken.json");
  t.after(() => rmSync(dirname(spokenPath), { recursive: true, force: true }));
  const handlers = buildHandlers({
    ...stubRpcDeps(),
    oc: { sendPrompt: async () => inbox.push("raw"), runCommand: async () => inbox.push("command"), cancelInboxItem: async () => {}, setInboxDelivery: async () => {}, getMessage: async () => null },
    streamInterp: {
      getInbox: async () => ({ epoch: "e", rev: 1, items: [] }),
      cancelInbox: async (sid) => (inbox.push(["cancel", sid]), { outcome: "unknown" }),
      setInboxDelivery: async (sid) => (inbox.push(["set", sid]), { outcome: "changed" }),
    },
    spokenNotes: createSpokenNotes({ path: spokenPath }),
    handoff: w.engine,
  });
  return { w, finish, handlers, inbox };
}

const prompt = (handlers, over) => handlers["opencode:prompt"]({ sessionId: "ses_p", text: "hello", messageID: "msg_u", ...over });

test("opencode:prompt during a handoff answers held; × and Send now act on the waiting row", async (t) => {
  const { w, finish, handlers, inbox } = await queueRig(t);
  assert.deepEqual(await prompt(handlers), { deliveredTo: "ses_p", held: true, messageId: "msg_u" });
  await prompt(handlers, { messageID: "msg_v", text: "second" });
  assert.deepEqual(await handlers["opencode:inbox-set-delivery"]({ sessionId: "ses_p", id: "msg_u", delivery: "queue" }), { outcome: "changed", notice: null, error: null });
  const gone = await handlers["opencode:inbox-cancel"]({ sessionId: "ses_p", id: "msg_v", restore: true });
  assert.equal(gone.outcome, "cancelled");
  assert.equal(gone.restoreText, "second");
  assert.equal(gone.item.id, "msg_v");
  assert.deepEqual(inbox, [], "OpenCode was not asked");
  await finish();
  const succ = record(w).successorId;
  assert.deepEqual(w.acceptedIds(succ), [record(w).messageId, "msg_u"]);
  // once it has gone out, OpenCode answers, asked on the live session
  await handlers["opencode:inbox-cancel"]({ sessionId: "ses_p", id: "msg_u" });
  await handlers["opencode:inbox-set-delivery"]({ sessionId: "ses_p", id: "msg_u", delivery: "steer" });
  assert.deepEqual(inbox, [["cancel", succ], ["set", succ]]);
});

test("a spoken message during a handoff queues the note, then the message", async (t) => {
  const { w, finish, handlers } = await queueRig(t);
  const out = await prompt(handlers, { spoken: { noteId: "note-1", recordedAt: 1_700_000_000_000 } });
  assert.equal(out.held, true);
  await finish();
  const sent = w.accepted(record(w).successorId);
  assert.equal(sent.length, 3);
  assert.match(sent[1].text, /was spoken, not typed/);
  assert.equal(sent[2].id, "msg_u");
});

/** A handoff parked in the switch: the successor exists and its first message is being posted. */
async function switching() {
  const w = standardWorld();
  let land;
  w.failures.send.push({ land: true, park: new Promise((r) => (land = r)) });
  await press(w);
  await settle(30);
  assert.equal(record(w).state, "starting");
  return { w, finish: async () => (land(), await settle(40)) };
}

test("a spoken message during the switch is not refused: note and message wait", async (t) => {
  const { w, finish, handlers } = await queueRig(t, switching);
  const out = await prompt(handlers, { spoken: { noteId: "note-2", recordedAt: 1_700_000_000_000 } });
  assert.equal(out.held, true);
  await finish();
  const sent = w.accepted(record(w).successorId);
  assert.match(sent[1].text, /was spoken, not typed/);
  assert.equal(sent[2].id, "msg_u");
});

test("a slash command during a handoff is refused with the existing message; a background run is not", async (t) => {
  const { finish, handlers } = await queueRig(t);
  await assert.rejects(handlers["opencode:run-command"]({ sessionId: "ses_p", command: "init" }), { message: "A handoff is starting — try again in a moment." });
  await assert.doesNotReject(async () => {
    try {
      await handlers["opencode:run-command"]({ sessionId: "ses_p", command: "init", background: true });
    } catch (e) {
      if (/handoff/.test(e.message)) throw e; // (no background runner is wired in this rig)
    }
  });
  await finish();
});

/** One `/rpc` call as an app makes it: the status and body it gets back. */
async function overHttp(handlers, channel, ...args) {
  const listeners = {};
  const req = { headers: {}, on: (ev, fn) => ((listeners[ev] = fn), req) };
  const res = { status: null, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  handleRpcRequest(handlers, channel, req, res);
  listeners.data(JSON.stringify({ args }));
  await listeners.end();
  return { status: res.status, body: JSON.parse(res.body) };
}

test("over HTTP a slash command refused during a handoff tells the user why", async (t) => {
  const { finish, handlers } = await queueRig(t);
  const res = await overHttp(handlers, "opencode:run-command", { sessionId: "ses_p", command: "init" });
  assert.deepEqual(res, { status: 409, body: { error: "A handoff is starting — try again in a moment.", code: "busy" } });
  await finish();
});

test("a removed spoken message takes its note with it; the other waiting notes still reach the agent", async (t) => {
  const { w, finish, handlers } = await queueRig(t);
  const speak = (n, text) => prompt(handlers, { messageID: `msg_${n}`, text, spoken: { noteId: `note-${n}`, recordedAt: 1_700_000_000_000 } });
  await speak("x", "removed with the cross");
  await speak("kept", "keep this one");
  await speak("e", "taken back to edit");
  await handlers["opencode:inbox-cancel"]({ sessionId: "ses_p", id: "msg_x" });
  await handlers["opencode:inbox-cancel"]({ sessionId: "ses_p", id: "msg_e", restore: true });
  await finish();
  const sent = w.accepted(record(w).successorId).slice(1); // after the handoff message
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /keep this one/);
  assert.match(sent[0].text, /was spoken, not typed/);
  assert.equal(sent[1].id, "msg_kept");
  assert.doesNotMatch(JSON.stringify(w.posts), /removed with the cross|taken back to edit/);
});
