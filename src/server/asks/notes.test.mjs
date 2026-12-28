// The quiet note in the main conversation (spec 2026-12-26-asks §3.4), over the real wiring (wiring.mjs): the request store is real,
// the conversations and their inboxes are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapTimeline } from "../../shared/opencodeV2.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { createAsksEngine } from "./engine.mjs";
import { createAskStore } from "./store.mjs";
import { createSideChats } from "./wiring.mjs";

const PROJECT = "harbor";

function box(t, { lines = [PROJECT] } = {}) {
  const { store, origins } = askStores(t, "asks-notes-");
  const w = {
    clock: 1_000_000, lines, events: [], sessions: {}, links: {}, cards: {}, warnings: [], running: new Set(), posts: 0,
    fail: new Set(), // "post": fails before anything; "lost": posts, then the answer is lost
  };
  const session = (id) => (w.sessions[id] ??= { id, records: [], inbox: [], directory: "/home/sam/harbor", time: { updated: w.clock } });
  const thread = (sid) => createThreadResolver({ records: {}, links: w.links })(sid);
  const messages = (sid) => mapTimeline(session(sid).records.filter((r) => r.type === "user"), { sessionID: sid });
  const oc = {
    getMessage: async (sid, id) => messages(sid).find((m) => m.info.id === id) ?? null,
    readMessageStrict: async (sid, id) => ({ state: session(sid).records.some((r) => r.id === id) ? "found" : "missing" }),
    listInbox: async (sid) => [...session(sid).inbox],
    cancelInboxItem: async (sid, id) => {
      if (w.fail.delete("cancel")) throw new Error("cancel is unreachable");
      session(sid).inbox = session(sid).inbox.filter((i) => i.id !== id);
    },
    readSession: async (sid) => (w.sessions[sid] ? { state: "found", session: { directory: session(sid).directory, time: session(sid).time } } : { state: "missing" }),
    createSession: async (args) => void session(args.id),
    getSessionStatus: async (sid) => (w.running.has(sid) ? "busy" : "idle"),
    generateTextStrict: async () => assert.fail("nothing here is read"),
    listMessages: async (sid) => messages(sid),
    listRawTimeline: async (sid) => session(sid).records,
    listModels: async () => [],
    lastUsedModel: async () => null,
  };
  const handoff = {
    thread,
    resolveAdmissionTarget: (sid) => ({ target: thread(sid).liveSessionId }),
    admitPrompt: async (args) => void session(args.sessionId).records.push({ id: args.messageID, type: "user", text: args.text, time: { created: ++w.clock } }),
    admitSynthetic: async (sid, body) => {
      if (w.fail.delete("post")) throw new Error("post is unreachable");
      w.posts++;
      const s = session(sid);
      if (!s.inbox.some((i) => i.id === body.id)) s.inbox.push({ type: "synthetic", ...body });
      if (w.fail.delete("lost")) throw new Error("connection lost");
    },
  };
  const card = async (id) => w.cards[id] ?? null;
  const facts = { classifySession: async () => "led", projectScope: async () => ({ kind: "project", project: PROJECT }) };
  const engine = createAsksEngine({
    handle: store.trackerHandle(), configGet: async () => ({ asks: { lineProjects: w.lines } }),
    facts: async () => ({ led: true, project: PROJECT, own: false }), thread, runs: async () => [], card, timeline: async () => [], publish: () => {},
  });
  /** A new box over the same store and conversations: what a restart leaves. */
  w.restart = () => {
    w.side = createSideChats({
      handle: store.trackerHandle(), asks: engine, oc, handoff, delegate: { loadRecordsStrict: async () => [], repointSessions: async () => 0 },
      agents: facts, promptOrigins: origins, correlator: { isUserCommand: () => false, originOf: () => null }, card,
      runningSessions: () => [], publish: (e) => w.events.push(e), subscribe: () => {}, readJsonBody: async () => ({}), respondJson: () => {}, warn: (...a) => w.warnings.push(a.join(" ")),
    });
  };
  w.restart();
  w.engine = engine;
  w.asks = createAskStore({ handle: store.trackerHandle() });
  w.session = session;
  session("ses_main");
  let n = 0;
  /** An ask with its working conversation. */
  w.line = async (title) => {
    const messageId = `msg_open${++n}`;
    session("ses_main").records.push({ id: messageId, type: "user", text: title, time: { created: ++w.clock } });
    origins.record({ messageID: messageId, sessionID: "ses_main", origin: "user" });
    const a = w.asks.create({ project: PROJECT, title, session: "ses_main", openedMessage: messageId });
    w.asks.decide(messageId, a.id, "ses_main", "opened");
    const out = await w.side.work.start({ ask: a.id, brief: `Look into: ${title}` });
    return { ask: a.id, sid: out.sessionId };
  };
  /** The user sends a message and the box accepts it. `before`: what the send hook does first. */
  w.says = async (sid, text, { before } = {}) => {
    const id = `msg_user${++n}`;
    origins.record({ messageID: id, sessionID: sid, origin: "user" });
    await before?.(id);
    session(sid).records.push({ id, type: "user", text, time: { created: ++w.clock } });
    w.side.reader.noteAccepted({ sessionId: sid, messageId: id, text });
    await w.settle();
    return id;
  };
  w.settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    await w.side.work.pump();
  };
  /** The main conversation's next turn takes what waits for it. */
  w.turn = (sid = "ses_main") => {
    const s = session(sid);
    s.records.push(...s.inbox.splice(0));
  };
  /** The notes a conversation holds, taken or waiting, as the screen's lines. */
  w.notes = (sid = "ses_main") => [...session(sid).records, ...session(sid).inbox].filter((r) => r.metadata?.askNote);
  /** What `asks:list` says of the notes. */
  w.listed = async () => (await w.side.asksRead.list(PROJECT)).notes.map((x) => [x.ask, x.title, x.count, x.sessionId]);
  w.lines_ = (sid) => w.notes(sid).map((r) => [r.metadata.askNote.ask, r.metadata.askNote.title, r.metadata.askNote.count]);
  return w;
}

/** Past the wait before a second try. Before `restart`: a box takes its clock when it is made. */
const later = (t) => {
  const realNow = Date.now;
  t.mock.method(Date, "now", () => realNow() + 60 * 60 * 1000);
};

test("writing twice in a line leaves one quiet line in the main conversation and starts no reply there", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  const before = w.session("ses_main").records.length;
  await w.says(sid, "mostly the month view");
  await w.says(sid, "and only on phones");
  assert.deepEqual(w.lines_(), [[ask, "Slow calendar", 2]]);
  const [note] = w.notes();
  assert.equal(note.metadata.source, "manta");
  assert.match(note.text, /not a new request/);
  assert.match(note.text, /mostly the month view[\s\S]*and only on phones/);
  assert.deepEqual([note.delivery, note.resume], ["steer", false], "it waits for a turn and starts none");
  assert.equal(w.session("ses_main").records.length, before, "nothing was sent to the main conversation");
});

test("once a turn took the note, or another line's note or message came after it, the next one is its own line", async (t) => {
  const w = box(t);
  const a = await w.line("Slow calendar");
  const b = await w.line("Gift cards");
  await w.says(a.sid, "one");
  await w.says(b.sid, "two");
  await w.says(a.sid, "three");
  assert.deepEqual(w.lines_().map((l) => [l[0], l[2]]), [[a.ask, 1], [b.ask, 1], [a.ask, 1]]);
  w.turn();
  await w.says(a.sid, "four");
  assert.deepEqual(w.lines_().map((l) => [l[0], l[2]]), [[a.ask, 1], [b.ask, 1], [a.ask, 1], [a.ask, 1]]);
  w.session("ses_main").inbox.push({ id: "msg_waiting", type: "user" });
  await w.says(a.sid, "five");
  assert.equal(w.notes().at(-1).metadata.askNote.count, 1);
});

test("messages written while the main conversation is replying become one note when it is free", async (t) => {
  const w = box(t);
  const a = await w.line("Slow calendar");
  const b = await w.line("Gift cards");
  w.running.add("ses_main");
  await w.says(a.sid, "one");
  await w.says(a.sid, "two");
  await w.says(b.sid, "three");
  await w.says(a.sid, "four");
  assert.deepEqual(w.notes(), []);
  w.running.delete("ses_main");
  await w.side.work.sweep();
  assert.deepEqual(w.lines_().map((l) => [l[0], l[2]]), [[a.ask, 2], [b.ask, 1], [a.ask, 1]]);
});

test("each message is cut at 300 characters", async (t) => {
  const w = box(t);
  const { sid } = await w.line("Slow calendar");
  await w.says(sid, `${"a".repeat(299)}😀TAIL`);
  await w.says(sid, "b".repeat(300));
  const [note] = w.notes();
  assert.ok(note.text.includes(`> ${"a".repeat(299)}😀…`));
  assert.ok(!note.text.includes("TAIL"));
  assert.ok(note.text.endsWith(`> ${"b".repeat(300)}`), "300 characters is not cut");
});

test("the note carries the title the working conversation gave the ask", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  w.running.add("ses_main");
  await w.says(sid, "it is the export that matters");
  w.asks.update(ask, { title: "Slow export" });
  w.running.delete("ses_main");
  await w.side.work.sweep();
  assert.deepEqual(w.lines_(), [[ask, "Slow export", 1]]);
});

test("a card answer and a message in a conversation that isn't a working one leave no note", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  w.asks.putLink({ kind: "card", ref: "q_1", askId: ask, fromSession: sid, how: "asker", at: 1 });
  await w.says(sid, "Yes, do it", {
    before: async (id) => {
      w.cards.q_1 = { state: "open", delivering: { messageID: id } };
      await w.engine.cardAnswer({ sessionId: sid, messageId: id, cardAnswer: true });
    },
  });
  w.session("ses_other");
  await w.says("ses_other", "hello");
  assert.deepEqual(w.notes(), []);
});

test("the note goes to the live main conversation after a handoff", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  w.links.ses_main = { replacedBy: "ses_main2" };
  w.links.ses_main2 = { replaces: "ses_main" };
  await w.says(sid, "one more thing");
  assert.deepEqual(w.lines_("ses_main"), []);
  assert.deepEqual(w.lines_("ses_main2"), [[ask, "Slow calendar", 1]]);
});

test("a note saved before a restart is posted exactly once after it", async (t) => {
  for (const failure of ["post", "lost"]) {
    const w = box(t);
    const { ask, sid } = await w.line("Slow calendar");
    w.fail.add(failure);
    await w.says(sid, "one");
    assert.equal(w.warnings.filter((x) => x.includes("note")).length, 1, "the failure is said");
    later(t);
    w.restart();
    await w.side.work.sweep();
    await w.side.work.sweep();
    t.mock.restoreAll();
    assert.deepEqual(w.lines_(), [[ask, "Slow calendar", 1]], failure);
  }
});

test("the words of a cancelled note are not lost when posting the new one fails", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  await w.says(sid, "first words");
  w.fail.add("post");
  await w.says(sid, "second words");
  assert.deepEqual(w.notes(), []);
  later(t);
  w.restart();
  await w.side.work.sweep();
  assert.deepEqual(w.lines_(), [[ask, "Slow calendar", 2]]);
  assert.match(w.notes()[0].text, /first words[\s\S]*second words/);
});

test("an earlier note taken by a turn while it was being replaced is not counted again", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  await w.says(sid, "first words");
  const list = w.session("ses_main").inbox;
  // The turn takes the note between the look at the inbox and the cancel.
  Object.defineProperty(w.session("ses_main"), "inbox", {
    configurable: true,
    get: () => list,
    set: () => { w.session("ses_main").records.push(...list.splice(0)); },
  });
  await w.says(sid, "second words");
  assert.deepEqual(w.lines_(), [[ask, "Slow calendar", 1], [ask, "Slow calendar", 1]]);
  assert.doesNotMatch(w.notes()[1].text, /first words/);
});

test("with side chats off nothing is posted", async (t) => {
  const w = box(t);
  const { sid } = await w.line("Slow calendar");
  w.lines.length = 0;
  await w.says(sid, "one");
  assert.deepEqual(w.notes(), []);
  assert.equal(w.posts, 0);
});

test("a message accepted twice is noted once", async (t) => {
  const w = box(t);
  const { sid } = await w.line("Slow calendar");
  const id = await w.says(sid, "one");
  w.side.reader.noteAccepted({ sessionId: sid, messageId: id, text: "one" });
  await w.settle();
  assert.equal(w.notes()[0].metadata.askNote.count, 1);
});

test("the list shows a note while it still waits, and says it changed", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  w.running.add("ses_main");
  w.events.length = 0;
  await w.says(sid, "one");
  assert.deepEqual(w.notes(), []);
  assert.deepEqual(await w.listed(), [[ask, "Slow calendar", 1, "ses_main"]]);
  assert.ok(w.events.some((e) => e.kind === "asks.changed" && e.payload.project === PROJECT));
  await w.says(sid, "two");
  assert.deepEqual(await w.listed(), [[ask, "Slow calendar", 2, "ses_main"]]);
});

test("a note replaced by one with a higher count is no longer listed, and the listed id is the posted one", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  await w.says(sid, "one");
  await w.says(sid, "two");
  assert.deepEqual(await w.listed(), [[ask, "Slow calendar", 2, "ses_main"]]);
  const [listed] = (await w.side.asksRead.list(PROJECT)).notes;
  assert.equal(listed.messageId, w.notes()[0].id);
});

test("one line is listed already when the post of the replacing note fails, or the cancel does", async (t) => {
  for (const failure of ["post", "cancel"]) {
    const w = box(t);
    const { ask, sid } = await w.line("Slow calendar");
    await w.says(sid, "one");
    w.fail.add(failure);
    await w.says(sid, "two");
    assert.deepEqual(await w.listed(), [[ask, "Slow calendar", 2, "ses_main"]], failure);
  }
});

test("a note a turn took while it was being replaced stays listed beside the new one", async (t) => {
  const w = box(t);
  const { ask, sid } = await w.line("Slow calendar");
  await w.says(sid, "one");
  const list = w.session("ses_main").inbox;
  Object.defineProperty(w.session("ses_main"), "inbox", {
    configurable: true,
    get: () => list,
    set: () => { w.session("ses_main").records.push(...list.splice(0)); },
  });
  await w.says(sid, "two");
  assert.deepEqual((await w.listed()).map((l) => l[2]), [1, 1]);
});

test("notes older than 7 days are not listed", async (t) => {
  const w = box(t);
  const { sid } = await w.line("Slow calendar");
  await w.says(sid, "one");
  assert.equal((await w.listed()).length, 1);
  const realNow = Date.now;
  t.mock.method(Date, "now", () => realNow() + 8 * 24 * 60 * 60 * 1000);
  w.restart();
  assert.deepEqual(await w.listed(), []);
});
