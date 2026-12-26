// The real clear and delete RPCs against a real handoff engine (on the fake opencode + tmux): the handoff ends first, or the
// request is refused with nothing changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { buildHandlers } from "./rpc.mjs";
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
  let release;
  w.generateText = () => new Promise((r) => (release = r));
  await press(w);
  await settle(20);
  return { w, finish: async () => (release(FULL_BODY), await settle(20)) };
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
