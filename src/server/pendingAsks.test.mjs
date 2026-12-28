// pendingAsks.mjs — the box's index of open questions and permission requests: kept from the event stream, rebuilt from opencode at a (re)connect, corrected once a minute.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPendingAsks } from "./pendingAsks.mjs";

const form = (id, sessionID, text = "Which one?") => ({ id, sessionID, metadata: { kind: "question" }, fields: [{ key: "q0", title: "Pick", description: text, type: "string", options: [{ value: "a", label: "A" }] }] });
const formCreated = (id, sessionID, text) => ({ type: "form.created", data: { sessionID, form: form(id, sessionID, text) } });
const asked = (id, sessionID) => ({ type: "permission.asked", data: { id, sessionID, action: "shell", resources: ["npm test"], save: [] } });
// what opencode's own lists give for the same asks (`oc.listQuestions` / `oc.listPermissions`)
const q = (id, sessionID, text = "Which one?") => ({ id, sessionID, questions: [{ question: text, header: "Pick", options: [{ label: "A" }], custom: true }] });
const p = (id, sessionID) => ({ id, sessionID, permission: "bash", patterns: ["npm test"], always: [], metadata: { command: "npm test" } });
/** What opencode.mjs throws for a strict read of one session's list: a 404 is `sessionGone`; any other failure is not. */
const readFailure = (message, sessionGone = false) => Object.assign(new Error(message), sessionGone ? { sessionGone: true } : {});
const ids = (list) => list.map((x) => x.id).sort();

/** An index over a fake opencode: `world.box` is the box-wide list (opencode's is scoped to one folder), `world.sessions[sid]` a session's own. */
function setup({ sessionIds = [] } = {}) {
  const world = { box: { questions: [], permissions: [] }, sessions: {}, fail: new Set(), gone: new Set(), failure: null, failBox: false, calls: [] };
  const warned = [];
  const asks = createPendingAsks({
    listQuestions: async (sid, o) => {
      world.calls.push(["questions", sid, o?.strict]);
      if (sid === undefined) {
        if (world.failBox) throw new Error("opencode down");
        return world.box.questions;
      }
      if (world.gone.has(sid)) throw readFailure(`opencode 404 for ${sid}`, true);
      if (world.fail.has(sid)) throw world.failure ?? new Error(`no ${sid}`);
      return world.sessions[sid]?.questions ?? [];
    },
    listPermissions: async (sid, o) => {
      world.calls.push(["permissions", sid, o?.strict]);
      if (sid === undefined) {
        if (world.failBox) throw new Error("opencode down");
        return world.box.permissions;
      }
      if (world.gone.has(sid)) throw readFailure(`opencode 404 for ${sid}`, true);
      if (world.fail.has(sid)) throw world.failure ?? new Error(`no ${sid}`);
      return world.sessions[sid]?.permissions ?? [];
    },
    sessionIds: async () => sessionIds,
    log: { warn: (m) => warned.push(m) },
  });
  asks.connected(); // the stream is up
  return { asks, world, warned };
}

test("until a reconcile has read opencode the index vouches for nothing (null), whatever events it saw", () => {
  const { asks } = setup();
  asks.observe(formCreated("f1", "ses_a"));
  assert.equal(asks.questions(), null);
  assert.equal(asks.permissions(), null);
});

test("events add and remove: a question form, a permission ask, their replies, a dismissed form", async () => {
  const { asks } = setup();
  await asks.reconcile();
  assert.deepEqual(asks.questions(), []);
  asks.observe(formCreated("f1", "ses_a", "First?"));
  asks.observe(formCreated("f2", "ses_a", "Second?"));
  asks.observe(asked("per_1", "ses_a"));
  assert.deepEqual(asks.questions(), [q("f1", "ses_a", "First?"), q("f2", "ses_a", "Second?")], "held in the shape opencode's own list gives");
  assert.deepEqual(asks.permissions(), [p("per_1", "ses_a")]);
  asks.observe({ type: "form.replied", data: { sessionID: "ses_a", id: "f1" } });
  asks.observe({ type: "form.cancelled", data: { sessionID: "ses_a", id: "f2" } });
  asks.observe({ type: "permission.replied", data: { sessionID: "ses_a", requestID: "per_1", reply: "once" } });
  assert.deepEqual(asks.questions(), []);
  assert.deepEqual(asks.permissions(), []);
});

test("a form that is not a question (another kind of form) is not an open question", async () => {
  const { asks } = setup();
  await asks.reconcile();
  asks.observe({ type: "form.created", data: { sessionID: "ses_a", form: { ...form("f9", "ses_a"), metadata: { kind: "survey" } } } });
  assert.deepEqual(asks.questions(), []);
});

test("a session's turn ending, or the session being deleted, drops that session's asks and no other's", async () => {
  const { asks } = setup();
  await asks.reconcile();
  for (const sid of ["ses_a", "ses_b", "ses_c"]) {
    asks.observe(formCreated(`f_${sid}`, sid));
    asks.observe(asked(`per_${sid}`, sid));
  }
  asks.observe({ type: "session.execution.interrupted", data: { sessionID: "ses_a" } });
  asks.observe({ type: "session.deleted", data: { sessionID: "ses_b" } });
  assert.deepEqual(ids(asks.questions()), ["f_ses_c"]);
  assert.deepEqual(ids(asks.permissions()), ["per_ses_c"]);
  asks.observe({ type: "session.execution.succeeded", data: { sessionID: "ses_c" } });
  assert.deepEqual(asks.questions(), []);
});

test("an event that is neither an ask nor a session end leaves the index alone", async () => {
  const { asks } = setup();
  await asks.reconcile();
  asks.observe(formCreated("f1", "ses_a"));
  for (const type of ["session.next.text.delta", "session.idle", "form.replied-ish"]) asks.observe({ type, data: { sessionID: "ses_a", id: "f1" } });
  asks.observe(undefined);
  asks.observe({});
  assert.deepEqual(ids(asks.questions()), ["f1"]);
});

test("a reconnect: the index answers nothing until the reconcile has read opencode; what it then holds is what opencode reports, not what the index remembered", async () => {
  const { asks, world } = setup();
  await asks.reconcile();
  asks.observe(formCreated("f_remembered", "ses_a"));
  asks.observe(asked("per_remembered", "ses_a"));
  asks.invalidate(); // the stream dropped
  assert.equal(asks.questions(), null);
  assert.equal(asks.permissions(), null);
  // while the stream was down the question was answered and another was asked, both unseen
  world.box.questions = [q("f_new", "ses_b")];
  world.box.permissions = [p("per_new", "ses_b")];
  asks.connected(); // the stream is back
  await asks.reconcile();
  assert.deepEqual(asks.questions(), [q("f_new", "ses_b")]);
  assert.deepEqual(asks.permissions(), [p("per_new", "ses_b")]);
});

test("a missed event is fixed by the next reconcile, both ways: an ask nobody told us about appears, an answer nobody told us about disappears", async () => {
  const { asks, world } = setup({ sessionIds: ["ses_chat"] });
  await asks.reconcile();
  asks.observe(formCreated("f_answered_elsewhere", "ses_chat")); // its `form.replied` is then lost
  world.sessions.ses_chat = { questions: [q("f_missed", "ses_chat")], permissions: [p("per_missed", "ses_chat")] }; // its `form.created` was lost
  assert.deepEqual(ids(asks.questions()), ["f_answered_elsewhere"], "before the minute is up the index is as wrong as the stream was");
  await asks.reconcile();
  assert.deepEqual(ids(asks.questions()), ["f_missed"]);
  assert.deepEqual(ids(asks.permissions()), ["per_missed"]);
});

test("the reconcile reads opencode's box-wide lists, each named session's own lists, and the sessions the index holds an ask for — all strictly (a failed read is never an empty list)", async () => {
  const { asks, world } = setup({ sessionIds: ["ses_chat"] });
  await asks.reconcile();
  asks.observe(formCreated("f1", "ses_held"));
  world.calls.length = 0;
  await asks.reconcile();
  const read = (kind, sid) => world.calls.some((c) => c[0] === kind && c[1] === sid);
  for (const kind of ["questions", "permissions"]) for (const sid of [undefined, "ses_chat", "ses_held"]) assert.ok(read(kind, sid), `${kind} of ${sid ?? "the box"}`);
  assert.ok(world.calls.every((c) => c[2] === true));
});

test("an event that arrives while the reconcile's reads are out is kept (a new ask) or applied (an answer), not lost under the older read", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const asks = createPendingAsks({
    listQuestions: async (sid) => {
      const snapshot = sid === undefined ? [q("f_old", "ses_a")] : []; // what opencode said when the read started
      await gate;
      return snapshot;
    },
    listPermissions: async () => [],
  });
  asks.connected();
  const done = asks.reconcile();
  asks.observe(formCreated("f_during", "ses_b")); // asked after the read began
  asks.observe({ type: "form.replied", data: { sessionID: "ses_a", id: "f_old" } }); // answered after the read began
  release();
  await done;
  assert.deepEqual(ids(asks.questions()), ["f_during"]);
});

test("a gap in the stream during a reconcile: that reconcile can't vouch for the index, the next one does", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const asks = createPendingAsks({ listQuestions: async () => (await gate, []), listPermissions: async () => [] });
  asks.connected();
  const first = asks.reconcile();
  asks.invalidate(); // the stream dropped while the read was out
  release();
  await first;
  assert.equal(asks.questions(), null);
  asks.connected(); // the stream is back
  await asks.reconcile();
  assert.deepEqual(asks.questions(), []);
});

test("a failed box-wide read: the index keeps what it holds and says nothing was reconciled; never trusted if it never was; logged once while it keeps failing", async () => {
  const { asks, world, warned } = setup();
  world.failBox = true;
  assert.equal(await asks.reconcile(), false);
  assert.equal(asks.questions(), null, "never read: the screens read opencode themselves");
  await asks.reconcile();
  assert.equal(warned.length, 1);
  world.failBox = false;
  assert.equal(await asks.reconcile(), true);
  asks.observe(formCreated("f1", "ses_a"));
  world.failBox = true;
  await asks.reconcile();
  assert.deepEqual(ids(asks.questions()), ["f1"], "a trusted index stays as it is through a failed minute");
});

test("one session's read failing keeps what the index held for that session (and nothing else's)", async () => {
  const { asks, world, warned } = setup({ sessionIds: ["ses_bad", "ses_good"] });
  await asks.reconcile();
  asks.observe(formCreated("f_bad", "ses_bad"));
  asks.observe(formCreated("f_gone", "ses_good")); // answered elsewhere, unseen
  world.fail.add("ses_bad");
  await asks.reconcile();
  assert.deepEqual(ids(asks.questions()), ["f_bad"]);
  assert.equal(warned.length, 1, "one line for the failed session");
});

// ---- a session that no longer exists; a pass that can't vouch (spec: owner review round 2, F1, F2) ----

test("F1 a session that no longer exists (its deletion event lost during a gap) loses its ask at the first reconcile and is not read again", async () => {
  const { asks, world } = setup();
  await asks.reconcile();
  asks.observe(formCreated("f_ghost", "ses_del"));
  asks.observe(asked("per_ghost", "ses_del"));
  asks.invalidate(); // the gap: `session.deleted` is missed
  asks.connected();
  world.gone = new Set(["ses_del"]);
  await asks.reconcile();
  assert.deepEqual(asks.questions(), [], "the ghost question is dropped");
  assert.deepEqual(asks.permissions(), [], "and the ghost permission");
  world.calls.length = 0;
  await asks.reconcile();
  assert.ok(world.calls.every((c) => c[1] !== "ses_del"), "no longer held, so no longer read every minute");
});

test("F1 a session that is gone drops only its own asks, the other sessions' asks stay", async () => {
  const { asks, world } = setup({ sessionIds: ["ses_ok"] });
  await asks.reconcile();
  asks.observe(formCreated("f_ghost", "ses_del"));
  world.gone = new Set(["ses_del"]);
  world.sessions.ses_ok = { questions: [q("f_ok", "ses_ok")], permissions: [] };
  await asks.reconcile();
  assert.deepEqual(ids(asks.questions()), ["f_ok"]);
});

test("F1 a 5xx, a network error, or a 404-looking message with no typed outcome keeps the ask: only the typed 'gone' outcome drops it", async () => {
  for (const failure of [readFailure("opencode listQuestions 500: boom"), readFailure("fetch failed"), readFailure('opencode listQuestions 404: {"_tag":"SessionNotFoundError"}')]) {
    const { asks, world } = setup();
    await asks.reconcile();
    asks.observe(formCreated("f_kept", "ses_x"));
    world.failure = failure;
    world.fail.add("ses_x");
    await asks.reconcile();
    assert.deepEqual(ids(asks.questions()), ["f_kept"], failure.message);
  }
});

test("F2 a pass that started while the stream was down can't vouch: the reconnect's own fresh pass does, and finds the ask made in the gap", async () => {
  const world = { q: [] };
  let release;
  const gate = new Promise((r) => (release = r));
  let gated = false;
  const asks = createPendingAsks({
    listQuestions: async (sid) => {
      if (sid === undefined && gated) {
        gated = false; // only the pass in the gap is held
        await gate;
      }
      return sid === "ses_a" ? [...world.q] : [];
    },
    listPermissions: async () => [],
    sessionIds: async () => ["ses_a"],
  });
  asks.connected();
  await asks.reconcile();
  asks.invalidate(); // the stream is down
  gated = true;
  const during = asks.reconcile(); // the once-a-minute check, started while the stream is down (its reads resolve after the ask below exists)
  asks.connected(); // the stream is back
  const onConnect = asks.reconcile(); // the reconnect's reconcile
  assert.notEqual(onConnect, during, "it doesn't join the pass that began in the gap");
  world.q = [q("f_new", "ses_a")]; // asked before the stream was back: no event, and the pass in the gap may not have seen it
  release();
  await during;
  assert.equal(asks.questions(), null, "the pass that began while the stream was down vouches for nothing");
  await onConnect;
  assert.deepEqual(ids(asks.questions()), ["f_new"], "the reconnect's pass is trusted and found the ask");
});

test("F2 a pass that began before a gap is not joined by the reconnect: one fresh pass runs after it, and it vouches without waiting for the next minute", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let reads = 0;
  const asks = createPendingAsks({
    listQuestions: async (sid) => {
      if (sid === undefined && reads++ === 0) await gate;
      return [];
    },
    listPermissions: async () => [],
  });
  asks.connected();
  const minute = asks.reconcile();
  asks.invalidate();
  asks.connected();
  const onConnect = asks.reconcile();
  const again = asks.reconcile();
  assert.notEqual(onConnect, minute);
  assert.equal(again, onConnect, "any number of requests meanwhile share the one fresh pass");
  release();
  await onConnect;
  assert.deepEqual(asks.questions(), [], "trusted");
  assert.equal(reads, 2, "the interrupted pass and one fresh pass, no more");
});

test("F2 a stream that goes down again while the reconnect's fresh pass reads: that pass can't vouch either", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const asks = createPendingAsks({ listQuestions: async () => (await gate, []), listPermissions: async () => [] });
  asks.connected();
  const pass = asks.reconcile();
  asks.invalidate();
  asks.connected();
  const fresh = asks.reconcile();
  asks.invalidate(); // down again before the fresh pass has ended
  release();
  await fresh;
  await pass;
  assert.equal(asks.questions(), null);
});

test("F2 before the first connect no pass vouches (the stream has never been up)", async () => {
  const asks = createPendingAsks({ listQuestions: async () => [], listPermissions: async () => [] });
  await asks.reconcile();
  assert.equal(asks.questions(), null);
  asks.connected();
  await asks.reconcile();
  assert.deepEqual(asks.questions(), []);
});

// ---- wiring in index.mjs (the three hooks that feed the index) ----

test("wiring: index.mjs feeds the index from the stream: every event observed, a disconnect invalidates, a connect marks it up and reconciles", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const pump = index.slice(index.indexOf("const stopOpencodePump = oc.subscribeEvents("));
  const onDisconnect = pump.slice(pump.indexOf("onDisconnect:"), pump.indexOf("onConnect:"));
  const onConnect = pump.slice(pump.indexOf("onConnect:"), pump.indexOf("onConnect:") + 700);
  assert.ok(pump.indexOf("pendingAsks.observe(raw);") > 0 && pump.indexOf("pendingAsks.observe(raw);") < pump.indexOf("onDisconnect:"), "the event handler observes every raw event");
  assert.ok(onDisconnect.includes("pendingAsks.invalidate();"), "a disconnect invalidates the index");
  assert.ok(onConnect.includes("pendingAsks.connected();"), "a connect marks the stream up");
  assert.ok(onConnect.includes("pendingAsks.reconcile();"), "a connect reconciles");
  assert.ok(onConnect.indexOf("pendingAsks.connected();") < onConnect.indexOf("pendingAsks.reconcile();"), "marked up before the reconcile starts");
  assert.match(index, /startPoller\(\(\) => pendingAsks\.reconcile\(\), \{ intervalMs: 60_000, label: "pending-asks-reconcile"/, "and it is reconciled once a minute");
});

test("an answer naming its own session and another conversation's ask removes nothing", async () => {
  const { asks } = setup();
  asks.connected();
  await asks.reconcile();
  asks.observe(formCreated("f1", "ses_a"));
  asks.observe({ type: "permission.asked", data: { id: "per_1", sessionID: "ses_a", action: "shell", resources: ["ls"] } });
  asks.observe({ type: "form.replied", data: { sessionID: "ses_m", id: "f1" } });
  asks.observe({ type: "form.cancelled", data: { sessionID: "ses_m", id: "f1" } });
  asks.observe({ type: "permission.replied", data: { sessionID: "ses_m", requestID: "per_1", reply: "once" } });
  assert.deepEqual(ids(asks.questions()), ["f1"]);
  assert.deepEqual(ids(asks.permissions()), ["per_1"]);
});

test("an id another session holds is ignored, in the live event and in the re-read", async () => {
  const lists = { ses_a: [{ id: "perm_1", sessionID: "ses_a" }], ses_b: [{ id: "perm_1", sessionID: "ses_b" }] };
  const asks = createPendingAsks({ listQuestions: async () => [], listPermissions: async (sid) => lists[sid] ?? [], sessionIds: async () => ["ses_b", "ses_a"] });
  asks.observe({ type: "permission.asked", data: { id: "perm_1", sessionID: "ses_a", action: "bash", resources: [] } });
  asks.observe({ type: "permission.asked", data: { id: "perm_1", sessionID: "ses_b", action: "bash", resources: [] } });
  assert.equal(asks.holderOf("permission", "perm_1"), "ses_a");
  await asks.reconcile();
  assert.equal(asks.holderOf("permission", "perm_1"), "ses_a");
});

test("a second session's question with the same id is ignored as it arrives", () => {
  const asks = createPendingAsks({ listQuestions: async () => [], listPermissions: async () => [] });
  asks.observe(formCreated("f1", "ses_a"));
  asks.observe(formCreated("f1", "ses_b"));
  assert.equal(asks.holderOf("question", "f1"), "ses_a");
});

test("in a re-read the id stays with the session that held it, whichever is read last", async () => {
  const lists = { ses_a: [{ id: "perm_1", sessionID: "ses_a" }], ses_b: [{ id: "perm_1", sessionID: "ses_b" }] };
  const asks = createPendingAsks({ listQuestions: async () => [], listPermissions: async (sid) => lists[sid] ?? [], sessionIds: async () => ["ses_a", "ses_b"] });
  asks.observe({ type: "permission.asked", data: { id: "perm_1", sessionID: "ses_a", action: "bash", resources: [] } });
  await asks.reconcile();
  assert.equal(asks.holderOf("permission", "perm_1"), "ses_a");
});
