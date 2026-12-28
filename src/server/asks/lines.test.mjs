// The shared contract of side chats (2026-12-27-asks-part-2-build, brief 0): the switch, the new store columns and readings, and the two channels.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildHandlers } from "../rpc.mjs";
import { createRequestStore } from "../requests/store.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createAsksEngine } from "./engine.mjs";
import { createAsksRead } from "./read.mjs";
import { createAskStore } from "./store.mjs";

const PROJECT = "acme-shop";

function make(t) {
  const { dir, store } = askStores(t, "asks-lines-");
  let clock = 1000;
  const asks = createAskStore({ handle: store.trackerHandle(), now: () => ++clock });
  return { dir, store, asks };
}
const open = (asks, title, extra = {}) => asks.create({ project: PROJECT, title, session: "ses_main", ...extra });

const engineWith = (config, warnings = []) => createAsksEngine({ handle: {}, configGet: async () => config, warn: (m) => warnings.push(m) });

test("side chats are on only for a listed project; a project also in the trial stays in the trial, and that is logged once", async () => {
  assert.equal(await engineWith({}).lineEnabled(PROJECT), false);
  assert.equal(await engineWith({ asks: { lineProjects: [] } }).lineEnabled(PROJECT), false);
  assert.equal(await engineWith({ asks: { lineProjects: [PROJECT] } }).lineEnabled(PROJECT), true);
  assert.equal(await engineWith({ asks: { lineProjects: ["other"] } }).lineEnabled(PROJECT), false);
  const warnings = [];
  const both = engineWith({ asks: { lineProjects: [PROJECT], trialProjects: [PROJECT] } }, warnings);
  assert.equal(await both.lineEnabled(PROJECT), false);
  assert.equal(await both.lineEnabled(PROJECT), false);
  assert.equal(warnings.length, 1);
});

test("a store made before side chats opens, gains the new columns and keeps its rows", (t) => {
  const { dir, store } = askStores(t, "asks-old-");
  store.trackerHandle(); // makes the store's file
  store.trackerHandle().all("SELECT 1");
  store.close();
  const path = `${dir}/state.sqlite`;
  const old = new DatabaseSync(path);
  // The ask table as the version before side chats made it.
  old.exec(`DROP TABLE ask; DROP TABLE ask_reading;
    CREATE TABLE ask (id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, now_text TEXT, now_at INTEGER, result TEXT, link TEXT, reason TEXT, home_session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER);
    CREATE INDEX ask_scope ON ask(project_slug,state,updated_at);
    INSERT INTO ask(id,project_slug,title,state,home_session,created_at,updated_at) VALUES ('ask_000000000001','${PROJECT}','Gift cards','open','ses_main',1,1);`);
  old.close();

  const reopened = createRequestStore({ path });
  t.after(() => reopened.close());
  const asks = createAskStore({ handle: reopened.trackerHandle() });
  assert.deepEqual(asks.openAsks(PROJECT, 10).map((a) => [a.title, a.work_session, a.opening, a.merged_into, a.seen_at, a.opened_message]), [["Gift cards", null, null, null, null, null]]);
  assert.equal(asks.addReading({ messageId: "msg_1", sessionId: "ses_main", project: PROJECT }), true);
});

test("a reading has one writer: the second one finds its state changed", (t) => {
  const { asks } = make(t);
  const add = () => asks.addReading({ messageId: "msg_1", sessionId: "ses_main", project: PROJECT });
  assert.equal(add(), true);
  assert.equal(add(), false);
  assert.deepEqual(asks.pendingReadings(0).map((r) => r.message_id), ["msg_1"]);
  assert.equal(asks.moveReading("msg_1", "pending", { state: "failed", version: "m1", ms: 60000, answer: { bad: true } }), true);
  // The late answer is dropped.
  assert.equal(asks.moveReading("msg_1", "pending", { state: "done", decided: [] }), false);
  assert.equal(asks.moveReading("msg_1", "failed", { state: "lead" }), true);
  const row = asks.reading("msg_1");
  assert.deepEqual([row.state, row.version, row.ms, row.answer, row.decided], ["lead", "m1", 60000, '{"bad":true}', null]);
  assert.deepEqual(asks.pendingReadings(0), []);
});

test("seeing a line or giving it a working conversation doesn't move it, and reopening it makes it unseen", (t) => {
  const { asks } = make(t);
  const a = open(asks, "Gift cards", { opening: "I want gift cards", openedMessage: "msg_1" });
  assert.deepEqual([a.opening, a.opened_message], ["I want gift cards", "msg_1"]);
  const marked = asks.mark(a.id, { work_session: "ses_work", seen_at: 5 });
  assert.deepEqual([marked.updated_at, marked.opening, marked.work_session], [a.updated_at, "I want gift cards", "ses_work"]);
  assert.deepEqual(asks.asksByWorkSession("ses_work").map((x) => x.id), [a.id]);
  asks.update(a.id, { state: "done" });
  asks.mark(a.id, { seen_at: 5 });
  assert.equal(asks.update(a.id, { state: "open" }).seen_at, null);
});

test("a merged ask leaves the lists and is read through the one it went into", (t) => {
  const { asks } = make(t);
  const a = open(asks, "Gift cards");
  const b = open(asks, "Gift card emails");
  const c = open(asks, "Vouchers");
  asks.decide("msg_1", a.id, "ses_main", "opened");
  asks.decide("msg_2", b.id, "ses_main", "opened");
  asks.decide("msg_3", a.id, "ses_main", "added");
  asks.decide("msg_4", "", "ses_main", "none");
  asks.mark(b.id, { merged_into: a.id });
  asks.mark(a.id, { merged_into: c.id });
  assert.equal(asks.survivor(b.id).id, c.id);
  assert.deepEqual(asks.mergedInto(a.id).map((x) => x.id), [b.id]);
  assert.deepEqual(asks.openAsks(PROJECT, 10).map((x) => x.id), [c.id]);
  assert.deepEqual(asks.recentAsks(PROJECT, 10).map((x) => x.id), [c.id]);
  assert.deepEqual(asks.filed(PROJECT, 200), [
    { messageId: "msg_1", ask: c.id, how: "opened" },
    { messageId: "msg_2", ask: c.id, how: "opened" },
    { messageId: "msg_3", ask: c.id, how: "added" },
  ]);
  assert.deepEqual(asks.filed(PROJECT, 2).map((f) => f.messageId), ["msg_2", "msg_3"]);
  asks.untie("msg_3", a.id);
  assert.deepEqual(asks.messagesOf(a.id).map((m) => m.message_id), ["msg_1"]);
});

function channels(t, { on }) {
  const { asks } = make(t);
  const events = [];
  const asksRead = createAsksRead({ store: asks, lineEnabled: async () => on, publish: (e) => events.push(e), now: () => 42 });
  const handlers = buildHandlers({ tmux: {}, oc: {}, pty: {}, bus: { publish() {} }, local: {}, push: {}, asksRead });
  return { asks, events, handlers };
}

test("asks:list answers {enabled:false} where side chats are off, and on a box with no list", async (t) => {
  const { handlers } = channels(t, { on: false });
  assert.deepEqual(await handlers["asks:list"]({ project: PROJECT }), { enabled: false });
  const unwired = buildHandlers({ tmux: {}, oc: {}, pty: {}, bus: { publish() {} }, local: {}, push: {} });
  assert.deepEqual(await unwired["asks:list"]({ project: PROJECT }), { enabled: false });
  await assert.rejects(unwired["asks:seen"]({ ask: "ask_x" }), (e) => e.rpcStatus === 503);
  await assert.rejects(handlers["asks:list"]({}), (e) => e.rpcStatus === 400);
});

test("asks:seen marks a finished line once and says the list changed; an open line stays unseen", async (t) => {
  const { asks, events, handlers } = channels(t, { on: true });
  const a = open(asks, "Gift cards");
  assert.deepEqual(await handlers["asks:seen"]({ ask: a.id }), { ok: true });
  assert.equal(asks.ask(a.id).seen_at, null);
  asks.update(a.id, { state: "done" });
  await handlers["asks:seen"]({ ask: a.id });
  await handlers["asks:seen"]({ ask: a.id });
  assert.equal(asks.ask(a.id).seen_at, 42);
  assert.deepEqual(events, [{ kind: "asks.changed", payload: { project: PROJECT } }]);
  await assert.rejects(handlers["asks:seen"]({ ask: "ask_none" }), (e) => e.rpcStatus === 404 && /no longer exists/.test(e.message));
});

test("asks:find answers the line or null, and null on a box with no list", async (t) => {
  const { asks, handlers } = channels(t, { on: true });
  const a = open(asks, "Gift cards");
  asks.putLink({ kind: "card", ref: "tq_1", askId: a.id, fromSession: "ses_main", how: "asker", at: 1 });
  assert.deepEqual(await handlers["asks:find"]({ question: "tq_1" }), { project: PROJECT, ask: a.id, title: "Gift cards" });
  assert.equal(await handlers["asks:find"]({ question: "tq_none" }), null);
  const unwired = buildHandlers({ tmux: {}, oc: {}, pty: {}, bus: { publish() {} }, local: {}, push: {} });
  assert.equal(await unwired["asks:find"]({ question: "tq_1" }), null);
  await assert.rejects(handlers["asks:find"]({}), (e) => e.rpcStatus === 400);
});

test("asks:find gives a safe sentence when the record can't be read", async (t) => {
  const asksRead = createAsksRead({ store: { link: () => { throw new Error("SQLITE_IOERR: /home/sam/.manta/x.sqlite"); } } });
  const handlers = buildHandlers({ tmux: {}, oc: {}, pty: {}, bus: { publish() {} }, local: {}, push: {}, asksRead });
  const warned = t.mock.method(console, "warn", () => {});
  await assert.rejects(handlers["asks:find"]({ question: "tq_1" }), (e) => e.rpcStatus === 500 && e.message === "Couldn't find that line. Try again");
  assert.equal(warned.mock.callCount(), 1);
});

test("asks:seen is refused where side chats are off", async (t) => {
  const { asks, handlers } = channels(t, { on: false });
  const a = open(asks, "Gift cards");
  asks.update(a.id, { state: "done" });
  await assert.rejects(handlers["asks:seen"]({ ask: a.id }), (e) => e.rpcStatus === 404);
  assert.equal(asks.ask(a.id).seen_at, null);
});
