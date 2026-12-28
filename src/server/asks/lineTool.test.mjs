import { test } from "node:test";
import assert from "node:assert/strict";
import { mapTimeline } from "../../shared/opencodeV2.mjs";
import { repointJobSessions } from "../delegate.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { createLineRoute, createLineTool, READ_WAIT_MS } from "./lineTool.mjs";
import { createAskStore } from "./store.mjs";
import { createAskWork } from "./work.mjs";

const PROJECT = "harbor";

/** A box with the real request store; the conversations, runs and the reader are made up. */
function box(t, { lines = [PROJECT], reader = true } = {}) {
  const { store } = askStores(t, "asks-line-");
  const w = { lines, clock: 1_000_000, sessions: {}, links: {}, jobs: [], events: [], warnings: [], running: new Set(), sends: [], loseAnswer: false, facts: {}, readings: {}, waits: [], cards: {} };
  const asks = createAskStore({ handle: store.trackerHandle(), now: () => ++w.clock });
  const session = (id) => (w.sessions[id] ??= { id, records: [], inbox: [], directory: "/home/sam/harbor", time: { updated: w.clock } });
  const thread = (sid) => createThreadResolver({ records: {}, links: w.links })(sid);
  const userStarted = (id, sid) => w.sessions[sid]?.records.some((r) => r.id === id && r.byUser) ?? false;
  const publish = (e) => w.events.push(e);
  const work = createAskWork({
    handle: store.trackerHandle(), lineEnabled: async (p) => w.lines.includes(p), lineProjects: async () => w.lines, thread, userStarted,
    commandOf: () => null,
    readMessage: async (sid, id) => mapTimeline(session(sid).records.filter((r) => r.id === id), { sessionID: sid })[0] ?? null,
    readMessageStrict: async (sid, id) => ({ state: session(sid).records.some((r) => r.id === id) ? "found" : "missing" }),
    listInbox: async (sid) => session(sid).inbox,
    readSession: async (sid) => {
      const s = w.sessions[sid];
      return s ? { state: "found", session: { directory: s.directory, time: s.time, model: { providerID: "acme", id: "large" } } } : { state: "missing" };
    },
    createSession: async (args) => void Object.assign(session(args.id), { created: args }),
    send: async (args) => {
      w.sends.push(args);
      session(args.sessionId).records.push({ id: args.messageID, type: "user", text: args.text, time: { created: ++w.clock }, metadata: args.metadata });
      if (w.loseAnswer) {
        w.loseAnswer = false;
        throw new Error("answer lost");
      }
    },
    postSynthetic: async (sid, body) => void session(sid).inbox.push({ type: "synthetic", ...body }),
    isRunning: async (sid) => w.running.has(sid),
    runs: async () => w.jobs,
    inProject: async () => true, // every conversation here is in the project (wiring.test.mjs has the other case)
    projectFolder: async () => null,
    repointSessions: (args) => repointJobSessions(args, { load: async () => w.jobs, save: async (next) => { w.jobs = next; } }),
    card: async (id) => w.cards[id] ?? null,
    publish, now: () => w.clock, warn: (m) => w.warnings.push(m),
  });
  const fake = {
    async settled(ids, waitMs) {
      w.waits.push([ids, waitMs]);
      return ids.map((messageId) => ({ messageId, state: "none", decided: null, ...w.readings[messageId] }));
    },
  };
  const make = () => createLineTool({
    handle: store.trackerHandle(), work, reader: reader ? fake : null, lineProjects: async () => w.lines, trialProjects: async () => w.trial ?? [],
    facts: async (sid) => w.facts[sid] ?? { led: true, project: PROJECT, own: false },
    listMessages: async (sid) => session(sid).records.filter((r) => r.type === "assistant").map((r) => ({
      info: { id: r.id, role: "assistant" },
      parts: [{ type: "tool", tool: "ask_line", callID: r.callID, state: { status: r.status, input: { ops: r.ops } } }],
    })),
    timeline: async (sid) => session(sid).records,
    userStarted, thread, publish, now: () => ++w.clock,
  });
  w.tool = make();
  w.asks = asks;
  w.work = work;
  let n = 0;
  session("ses_main");
  w.says = (text, sid = "ses_main") => {
    const id = `msg_user${++n}`;
    session(sid).records.push({ id, type: "user", text, byUser: true, time: { created: ++w.clock } });
    return id;
  };
  /** The reader's answer for a message, stored as its queue stores it. `opened` creates the line, `joined` ties to one. */
  w.reads = (messageId, { opened = [], joined = [], unfiled = [], state = "done" } = {}, sid = "ses_main") => {
    asks.addReading({ messageId, sessionId: sid, project: PROJECT });
    if (state === "pending") return (w.readings[messageId] = { state, decided: null });
    if (state === "failed") {
      asks.moveReading(messageId, "pending", { state, decided: { problems: ["no answer"] } });
      return (w.readings[messageId] = { state, decided: { problems: ["no answer"] } });
    }
    const decided = {
      opened: opened.map((title) => {
        const a = asks.create({ project: PROJECT, title, session: sid, openedMessage: messageId });
        asks.decide(messageId, a.id, sid, "opened");
        return { ask: a.id, title, sentences: [title] };
      }),
      joined: joined.map((id) => {
        asks.decide(messageId, id, sid, "added");
        return { ask: id, title: asks.ask(id).title, sentences: ["and this"] };
      }),
      unfiled,
    };
    asks.moveReading(messageId, "pending", { state, decided });
    w.readings[messageId] = { state, decided };
    return decided;
  };
  /** One `ask_line` call in a new step of the conversation's reply. */
  w.call = (ops, sid = "ses_main") => {
    const id = `msg_step${++n}`;
    const callID = `call_${n}`;
    const step = { id, type: "assistant", finish: "tool-calls", time: { created: ++w.clock }, callID, ops, status: "running" };
    session(sid).records.push(step);
    const input = { sessionID: sid, messageID: id, callID, ops };
    return Object.assign(w.tool.apply(input), { input, step });
  };
  w.answered = (sid = "ses_main") => session(sid).records.push({ id: `msg_end${++n}`, type: "assistant", finish: "stop", time: { created: ++w.clock } });
  w.one = async (op, sid) => (await w.call([op], sid)).results[0];
  w.got = (sid) => session(sid).records.filter((r) => r.type === "user").map((r) => r.text);
  w.row = (id) => asks.ask(id);
  w.moved = () => store.trackerHandle().all("SELECT ask_id,data FROM ask_event WHERE kind='moved'").map((r) => ({ ask: r.ask_id, ...JSON.parse(r.data) }));
  w.ties = (messageId) => store.trackerHandle().all("SELECT ask_id,how FROM ask_message WHERE message_id=?", messageId).map((r) => ({ ...r }));
  /** An ask the reader opened on a message of its own, in an earlier reply. */
  w.line = (title, text = title) => {
    const message = w.says(text);
    const ask = w.reads(message, { opened: [title] }).opened[0].ask;
    w.answered();
    return { ask, message };
  };
  /** The same, with its working conversation. */
  w.started = async (title, text) => {
    const line = w.line(title, text);
    const sid = (await w.one({ op: "start", ask: line.ask, brief: `Do it: ${title}` })).sessionId;
    w.answered();
    return { ...line, sid };
  };
  return w;
}

test("lines waits for the readings and says what each message opened or joined, and what was left", async (t) => {
  const w = box(t);
  const old = w.line("Slow calendar");
  const message = w.says("make the calendar faster and add gift cards. thanks");
  w.reads(message, { opened: ["Gift cards"], joined: [old.ask], unfiled: [{ sentences: ["thanks"], kind: "remark", wants: "nothing" }] });
  const out = await w.one({ op: "lines" });
  assert.deepEqual(w.waits, [[[message], READ_WAIT_MS]]);
  assert.equal(READ_WAIT_MS, 20_000);
  const [m] = out.messages;
  assert.deepEqual([m.id, m.reading, m.opened.map((x) => x.title), m.joined.map((x) => x.ask)], [message, "done", ["Gift cards"], [old.ask]]);
  assert.deepEqual(m.unfiled, [{ sentences: ["thanks"], kind: "remark", wants: "nothing" }]);
  assert.deepEqual(out.asks.map((a) => [a.title, a.conversation, a.nothingStarted]).sort(), [["Gift cards", false, true], ["Slow calendar", false, true]]);
});

test("lines says when a message is still being read, failed or was never read, and claims nothing about it", async (t) => {
  const w = box(t);
  const [slow, broken, unread] = [w.says("one"), w.says("two"), w.says("/three")];
  w.reads(slow, { state: "pending" });
  w.reads(broken, { state: "failed" });
  const { messages } = await w.one({ op: "lines" });
  assert.deepEqual(messages.map((m) => [m.reading, m.opened]), [["pending", undefined], ["failed", undefined], ["none", undefined]]);
  assert.match(messages[0].note, /still being read/);
  await assert.rejects(w.call([{ op: "open", title: "One", messages: [slow] }]), /still being read/);
  await assert.rejects(w.call([{ op: "none", messages: [slow] }]), /still being read/);
  assert.equal(w.asks.reading(slow).state, "pending");
  assert.equal((await w.one({ op: "open", title: "Two", messages: [broken] })).state, "open");
  assert.equal(w.asks.reading(broken).state, "lead");
  assert.equal((await w.one({ op: "open", title: "Three", messages: [unread] })).state, "open");
  assert.equal(w.asks.reading(unread).state, "lead");
  assert.equal(w.asks.addReading({ messageId: unread, sessionId: "ses_main", project: PROJECT }), false, "a late reader can't file it too");
});

test("without a reader Manta files the message itself: open, or none", async (t) => {
  const w = box(t, { reader: false });
  w.says("add gift cards");
  assert.equal((await w.one({ op: "lines" })).messages[0].reading, "none");
  const opened = await w.one({ op: "open", title: "Gift cards" });
  assert.equal(w.asks.messagesOf(opened.ask)[0].how, "opened");
  w.answered();
  const thanks = w.says("thanks");
  await w.call([{ op: "none" }]);
  assert.deepEqual(w.ties(thanks), [{ ask_id: "", how: "none" }]);
});

test("a message the reader filed is not filed again, and the refusal names its lines", async (t) => {
  const w = box(t);
  const message = w.says("add gift cards");
  w.reads(message, { opened: ["Gift cards"] });
  await assert.rejects(w.call([{ op: "open", title: "Vouchers", messages: [message] }]), /already filed: ask_\w+ "Gift cards"/);
  await assert.rejects(w.call([{ op: "none" }]), /already filed/);
});

test("criterion 11: one message steers several asks, and each receives it once", async (t) => {
  const w = box(t);
  const [a, b] = [await w.started("Slow calendar"), await w.started("Gift cards")];
  const message = w.says("keep both simple");
  await w.call([{ op: "add", ask: a.ask, messages: [message] }, { op: "add", ask: b.ask, messages: [message] }]);
  await w.call([{ op: "add", ask: a.ask, messages: [message] }]);
  for (const x of [a, b]) assert.equal(w.got(x.sid).filter((t) => t === "keep both simple").length, 1);
});

test("criterion 12: a message no operation names changes no ask", async (t) => {
  const w = box(t);
  const [a, b] = [await w.started("Slow calendar"), await w.started("Gift cards")];
  const before = [w.row(a.ask), w.row(b.ask)];
  w.says("make it blue");
  await w.call([{ op: "lines" }]);
  assert.deepEqual([w.row(a.ask), w.row(b.ask)], before);
  assert.deepEqual([w.got(a.sid).length, w.got(b.sid).length], [2, 2]);
});

test("add naming another ask than the reader chose moves the message there and records it", async (t) => {
  const w = box(t);
  const [a, b] = [await w.started("Slow calendar"), await w.started("Gift cards")];
  const message = w.says("make it blue");
  w.reads(message, { joined: [a.ask] });
  await w.call([{ op: "add", ask: b.ask, messages: [message] }]);
  assert.deepEqual(w.ties(message), [{ ask_id: b.ask, how: "added" }]);
  assert.deepEqual(w.moved().map((e) => [e.ask, e.to, e.messages]), [[a.ask, b.ask, [message]]]);
  assert.equal(w.got(a.sid).includes("make it blue"), false);
});

test("add to the reader's choice, or to it and another in one call, moves nothing", async (t) => {
  const w = box(t);
  const [a, b] = [await w.started("Slow calendar"), await w.started("Gift cards")];
  const first = w.says("make it blue");
  w.reads(first, { joined: [a.ask] });
  await w.call([{ op: "add", ask: b.ask, messages: [first] }, { op: "add", ask: a.ask, messages: [first] }]);
  assert.deepEqual(w.moved(), []);
  assert.equal(w.ties(first).length, 2);
});

test("add takes a finished line up again, so it can finish again with its own sentence", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  await w.call([{ op: "finish", ask: a.ask, result: "The calendar is quick now." }], a.sid);
  const more = w.says("still slow on my phone");
  const out = await w.one({ op: "add", ask: a.ask, messages: [more] });
  assert.equal(out.state, "open");
  assert.deepEqual([w.row(a.ask).result, w.row(a.ask).ended_at], [null, null]);
  await w.call([{ op: "finish", ask: a.ask, result: "It is quick on phones too." }], a.sid);
  const posted = w.sessions.ses_main.inbox;
  assert.equal(posted.length, 2);
  assert.notEqual(posted[0].id, posted[1].id);
});

test("an add of what was already passed on reopens nothing", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const more = w.says("also the month view");
  await w.call([{ op: "add", ask: a.ask, messages: [more] }]);
  await w.call([{ op: "finish", ask: a.ask, result: "Done." }], a.sid);
  const again = await w.one({ op: "add", ask: a.ask, messages: [more] });
  assert.deepEqual([again.state, again.already], ["done", [more]]);
});

test("now from its own conversation takes a finished line up again; from the main one it doesn't", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  await w.call([{ op: "drop", ask: a.ask, reason: "not needed" }], a.sid);
  await assert.rejects(w.call([{ op: "now", ask: a.ask, now: "Looking again" }]), /already dropped/);
  w.says("thanks", a.sid);
  await w.call([{ op: "lines" }], a.sid);
  assert.equal(w.row(a.ask).state, "dropped");
  const out = await w.one({ op: "now", ask: a.ask, now: "Looking again", title: "Fast calendar" }, a.sid);
  assert.deepEqual([out.state, out.title, w.row(a.ask).reason, w.row(a.ask).now_text], ["open", "Fast calendar", null, "Looking again"]);
});

test("criterion 22: what the user says about notifications reaches the ask's working conversation", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const message = w.says("don't notify me about this one");
  await w.call([{ op: "add", ask: a.ask, messages: [message] }]);
  assert.equal(w.got(a.sid).at(-1), "don't notify me about this one");
});

test("criterion 18: a finish by the working conversation posts one sentence to the main one and says the notification is decided", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  await w.call([{ op: "finish", ask: a.ask, result: "The calendar is quick now." }], a.sid);
  const [note] = w.sessions.ses_main.inbox;
  assert.match(note.text, /notification is already decided: don't repeat it or notify/);
  assert.equal(w.sessions.ses_main.inbox.length, 1);
});

test("criterion 3: the user can still write in a finished line after 8 days, and it can be taken up there", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  await w.call([{ op: "finish", ask: a.ask, result: "Done." }], a.sid);
  w.clock += 8 * 24 * 60 * 60 * 1000;
  const message = w.says("it is slow again", a.sid);
  const out = await w.one({ op: "lines" }, a.sid);
  assert.equal(out.messages[0].id, message);
  assert.equal((await w.one({ op: "now", ask: a.ask, now: "Looking again" }, a.sid)).state, "open");
});

test("a clearly separate wish in a working conversation becomes a sibling line it starts", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const message = w.says("also, sell gift cards", a.sid);
  const sibling = (await w.one({ op: "open", title: "Gift cards", messages: [message] }, a.sid)).ask;
  assert.equal(w.row(sibling).home_session, "ses_main");
  const started = await w.one({ op: "start", ask: sibling, brief: "Sell gift cards." }, a.sid);
  assert.equal(w.got(started.sessionId).at(-1), "also, sell gift cards");
});

test("the main conversation's drop is delivered to the working one, which drops it", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const message = w.says("forget the calendar");
  const out = await w.one({ op: "drop", ask: a.ask, reason: "not needed", messages: [message] });
  assert.deepEqual([out.state, out.passedOn, out.delivered], ["open", true, true]);
  assert.match(w.got(a.sid).at(-2), /wants this dropped: not needed. Stop the tasks you started for it, then drop it/);
  assert.equal(w.got(a.sid).at(-1), "forget the calendar");
  assert.equal((await w.one({ op: "drop", ask: a.ask, reason: "not needed" }, a.sid)).state, "dropped");
});

test("each operation is refused to the caller that may not do it", async (t) => {
  const w = box(t);
  const [a, b] = [await w.started("Slow calendar"), await w.started("Gift cards")];
  const message = w.says("hello", a.sid);
  for (const [op, sid, why] of [
    [{ op: "add", ask: a.ask, messages: [message] }, a.sid, /already in this conversation/],
    [{ op: "answer", ask: b.ask, messages: [message] }, a.sid, /Only the main conversation can use answer/],
    [{ op: "none" }, a.sid, /Only the main conversation can use none/],
    [{ op: "now", ask: b.ask, now: "Mine now" }, a.sid, /handled in another conversation/],
    [{ op: "finish", ask: b.ask, result: "Done." }, a.sid, /handled in another conversation/],
    [{ op: "drop", ask: b.ask, reason: "no" }, a.sid, /handled in another conversation/],
    [{ op: "split", ask: b.ask, title: "Part", messages: [b.message] }, a.sid, /handled in another conversation/],
    [{ op: "start", ask: b.ask, brief: "Again" }, a.sid, /isn't yours to start/],
    [{ op: "finish", ask: a.ask, result: "Done." }, "ses_main", /which finishes it/],
    [{ op: "start", ask: a.ask, brief: "Again" }, "ses_main", /already has its conversation: use add/],
  ]) await assert.rejects(w.call([op], sid), why, JSON.stringify(op));
  const c = w.line("Third", "a third thing");
  await assert.rejects(w.call([{ op: "add", ask: c.ask, messages: [c.message] }]), /no conversation yet: use start/);
  await assert.rejects(w.call([{ op: "merge", ask: c.ask, into: c.ask, messages: [c.message] }]), /already one ask/);
});

test("a side chat passes a message to another line's own conversation, once", async (t) => {
  const w = box(t);
  const [a, b] = [await w.started("Slow calendar"), await w.started("Gift cards")];
  const message = w.says("yes, sell them", a.sid);
  const op = { op: "add", ask: b.ask, messages: [message], context: "asked while on the calendar", now: "Going ahead" };
  w.loseAnswer = true;
  const out = await w.one(op, a.sid);
  assert.deepEqual([out.passedTo, out.delivered], ["the line's own conversation", false]);
  w.clock += 60_000;
  await w.work.pump();
  assert.deepEqual((await w.one(op, a.sid)).already, [message]);
  assert.deepEqual(w.got(b.sid).slice(-2), ["From Manta, not the user's words: asked while on the calendar", "yes, sell them"]);
  assert.equal(w.got(b.sid).filter((t) => t === "yes, sell them").length, 1);
  assert.deepEqual(w.sessions[b.sid].records.at(-1).metadata, { askFrom: { sessionId: a.sid, messageId: message } });
  assert.equal(w.row(b.ask).now_text, "Going ahead");
});

test("a side chat's message about a line without a conversation reaches the main conversation, once", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const b = w.line("Gift cards");
  const before = w.got("ses_main").length;
  const message = w.says("yes, sell them", a.sid);
  const op = { op: "add", ask: b.ask, messages: [message], context: "asked while on the calendar", now: "Going ahead" };
  w.sends.length = 0;
  w.loseAnswer = true;
  const out = await w.one(op, a.sid);
  assert.deepEqual([out.passedTo, out.delivered, out.sent], ["the main conversation", false, [message]]);
  w.clock += 60_000;
  await w.work.pump();
  assert.deepEqual((await w.one(op, a.sid)).already, [message]);
  const [head, copy, ...rest] = w.sessions.ses_main.records.filter((r) => r.type === "user").slice(before);
  assert.deepEqual(rest, []);
  assert.match(head.text, /^From Manta\..*"Slow calendar".*"Gift cards" \(ask_\w+\)/);
  assert.match(head.text, /From Manta, not the user's words: asked while on the calendar/);
  assert.deepEqual(head.metadata, { askManta: { ask: b.ask } });
  assert.deepEqual([copy.text, copy.metadata], ["yes, sell them", { askFrom: { sessionId: a.sid, messageId: message } }]);
  // only a `user` origin is read onto the list (opencode.mjs): the copy is not filed into another line
  assert.deepEqual(w.sends.map((s) => s.origin), [undefined, undefined]);
  assert.deepEqual([w.row(b.ask).now_text, w.row(b.ask).work_session], ["Going ahead", null]);
});

test("a side chat takes an ended line up again, and the message follows a handoff of the main conversation", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const b = w.line("Gift cards");
  await w.call([{ op: "finish", ask: b.ask, result: "On sale." }]);
  w.answered();
  w.links.ses_main = { replacedBy: "ses_main2" };
  w.links.ses_main2 = { replaces: "ses_main" };
  const message = w.says("sell blue ones too", a.sid);
  const out = await w.one({ op: "add", ask: b.ask, messages: [message] }, a.sid);
  assert.deepEqual([out.state, out.delivered], ["open", true]);
  assert.equal(w.got("ses_main2").at(-1), "sell blue ones too");
});

test("a side chat finds a line that ended recently with lines, and passes the message on to it", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const b = w.line("Gift cards");
  await w.call([{ op: "finish", ask: b.ask, result: "On sale." }]);
  w.answered();
  const message = w.says("the gift cards show a wrong price", a.sid);
  const found = (await w.one({ op: "lines" }, a.sid)).asks.find((x) => x.title === "Gift cards");
  assert.equal(found.state, "done");
  assert.equal((await w.one({ op: "add", ask: found.ask, messages: [message] }, a.sid)).state, "open");
  assert.equal(w.got("ses_main").at(-1), "the gift cards show a wrong price");
  // the main conversation's answer lists open lines, as before
  await w.call([{ op: "finish", ask: found.ask, result: "Fixed." }]);
  assert.deepEqual((await w.one({ op: "lines" })).asks.map((x) => x.title), ["Slow calendar"]);
  // and an old one is no longer listed
  w.clock += 8 * 24 * 60 * 60 * 1000;
  assert.deepEqual((await w.one({ op: "lines" }, a.sid)).asks.map((x) => x.title), ["Slow calendar"]);
});

test("a side chat passes on only what the user wrote in it, to lines of its own project", async (t) => {
  const w = box(t, { lines: [PROJECT, "orchard"] });
  const a = await w.started("Slow calendar");
  const b = w.line("Gift cards");
  const elsewhere = w.asks.create({ project: "orchard", title: "Apples", session: "ses_other" });
  const message = w.says("yes", a.sid);
  await assert.rejects(w.call([{ op: "add", ask: elsewhere.id, messages: [message] }], a.sid), /There is no ask/);
  // a message of the main conversation, even one the line already holds
  await assert.rejects(w.call([{ op: "add", ask: b.ask, messages: [b.message] }], a.sid), /Couldn't read the user's message/);
  w.sessions[a.sid].records.push({ id: "msg_box", type: "user", text: "from the box", time: { created: ++w.clock } });
  await assert.rejects(w.call([{ op: "add", ask: b.ask, messages: ["msg_box"] }], a.sid), /isn't a message the user wrote/);
});

test("a caller from another project, a task and a box with side chats off are refused", async (t) => {
  const w = box(t, { lines: [PROJECT, "orchard"] });
  const a = await w.started("Slow calendar");
  w.facts.ses_other = { led: true, project: "orchard", own: false };
  w.facts.ses_task = { led: false, project: PROJECT, own: false };
  w.says("hi", "ses_other");
  for (const op of [
    { op: "now", ask: a.ask, now: "Mine" }, { op: "finish", ask: a.ask, result: "Done." }, { op: "drop", ask: a.ask, reason: "no" },
    { op: "start", ask: a.ask, brief: "x" }, { op: "add", ask: a.ask, messages: ["msg_user1"] },
    { op: "merge", ask: a.ask, into: a.ask, messages: ["msg_user1"] }, { op: "split", ask: a.ask, title: "Part", messages: ["msg_user1"] },
  ]) await assert.rejects(w.call([op], "ses_other"), /There is no ask/, op.op);
  assert.deepEqual((await w.one({ op: "lines" }, "ses_other")).asks, []);
  await assert.rejects(w.call([{ op: "lines" }], "ses_task"), /aren't recorded in this conversation/);
  assert.equal(await w.tool.offeredTo("ses_task"), false);
  assert.deepEqual([await w.tool.roleOf("ses_main"), await w.tool.roleOf(a.sid)], ["main", "work"]);
  w.lines = [];
  assert.equal(await w.tool.offeredTo("ses_main"), false);
  await assert.rejects(w.call([{ op: "lines" }]), /aren't recorded/);
});

test("Manta's own conversation names the project", async (t) => {
  const w = box(t);
  w.facts.ses_own = { led: true, project: null, own: true };
  const message = w.says("add gift cards", "ses_own");
  await assert.rejects(w.call([{ op: "open", title: "Gift cards", messages: [message] }], "ses_own"), /Name the project/);
  assert.equal((await w.one({ op: "open", title: "Gift cards", project: PROJECT, messages: [message] }, "ses_own")).project, PROJECT);
});

test("a call is all or nothing, the same call again answers the same, and only the running call counts", async (t) => {
  const w = box(t);
  const a = w.line("Slow calendar");
  await assert.rejects(w.call([{ op: "now", ask: a.ask, now: "Looking" }, { op: "now", ask: "ask_000000000000", now: "x" }]), /There is no ask/);
  assert.equal(w.row(a.ask).now_text, null);
  await assert.rejects(w.call([{ op: "drop", ask: a.ask, reason: "no" }, { op: "drop", ask: a.ask, reason: "no" }]), /already dropped/);
  assert.equal(w.row(a.ask).state, "open");
  const call = w.call([{ op: "now", ask: a.ask, now: "Looking" }]);
  const first = await call;
  call.step.status = "completed";
  assert.deepEqual(await w.tool.apply(call.input), first);
  call.step.ops = [{ op: "lines" }];
  await assert.rejects(w.tool.apply({ ...call.input, ops: call.step.ops }), /operations changed/);
  await assert.rejects(w.tool.apply({ ...call.input, callID: "call_forged" }), /could not be verified/);
  await assert.rejects(w.call([{ op: "answer", ask: a.ask }]), /aren't valid/);
  await assert.rejects(w.call([{ op: "open", title: "Fix src/app.js", messages: [a.message] }]), /refused/);
});

test("the route answers results, and refusals in the shape of POST /api/asks", async (t) => {
  const w = box(t);
  const answers = [];
  const route = createLineRoute({ tool: w.tool, readJsonBody: async (req) => req.body, respondJson: (_res, status, body) => answers.push([status, body]) });
  const url = new URL("http://box/api/asks/line");
  assert.equal(await route({ method: "POST" }, {}, new URL("http://box/api/asks")), false);
  const call = w.call([{ op: "lines" }]);
  await call;
  await route({ method: "POST", body: call.input }, {}, url);
  await route({ method: "POST", body: { ...call.input, callID: "call_forged" } }, {}, url);
  await route({ method: "GET" }, {}, url);
  assert.deepEqual([answers[0][0], answers[0][1].ok, answers[1][0], answers[1][1].code, answers[2][0]], [200, true, 403, "NOT_BOUND", 405]);
});

test("a finished line without a conversation is taken up again by start, with the later message", async (t) => {
  const w = box(t);
  const a = w.line("Slow calendar");
  await w.call([{ op: "finish", ask: a.ask, result: "The calendar is quick now.", link: "https://example.com" }]);
  w.answered();
  const more = w.says("this doesn't work");
  w.reads(more, { joined: [a.ask] });
  const out = await w.one({ op: "start", ask: a.ask, brief: "Fix it." });
  assert.equal(out.state, "open");
  const row = w.row(a.ask);
  assert.deepEqual([row.result, row.link, row.reason, row.ended_at], [null, null, null, null]);
  assert.equal(w.got(out.sessionId).at(-1), "this doesn't work");
});

test("the main conversation's now takes up a finished line that has no conversation, not one that has", async (t) => {
  const w = box(t);
  const a = w.line("Slow calendar");
  await w.call([{ op: "finish", ask: a.ask, result: "Done." }]);
  assert.equal((await w.one({ op: "now", ask: a.ask, now: "Redoing it" })).state, "open");
  assert.equal((await w.one({ op: "finish", ask: a.ask, result: "Done again." })).state, "done");
  const b = await w.started("Gift cards");
  await w.call([{ op: "finish", ask: b.ask, result: "Done." }], b.sid);
  await assert.rejects(w.call([{ op: "now", ask: b.ask, now: "Redoing it" }]), /already done/);
  await assert.rejects(w.call([{ op: "start", ask: b.ask, brief: "Again" }]), /use add/);
});

test("a part the reader left unfiled can still be opened, once per title; a fully filed message cannot", async (t) => {
  const w = box(t);
  const id = w.says("Sell gift cards, and print receipts");
  w.reads(id, { opened: ["Gift cards"], unfiled: [{ sentences: ["print receipts"], kind: "request", wants: "Receipts" }] });
  const open = (title) => w.call([{ op: "open", title, messages: [id] }]);
  await assert.rejects(open("gift cards"), /already has that line/);
  assert.equal((await open("Receipts")).results[0].title, "Receipts");
  await assert.rejects(open("Receipts"), /already has that line/);
  const full = w.says("Add a wishlist");
  w.reads(full, { opened: ["Wishlist"] });
  await assert.rejects(w.call([{ op: "open", title: "Something else", messages: [full] }]), /already filed/);
  await assert.rejects(w.call([{ op: "none", messages: [id] }]), /already filed/);
});

test("Manta's own chat keeps only the old `ask` tool while a trial project exists", async (t) => {
  const w = box(t);
  w.facts.ses_main = { led: true, project: null, own: true };
  assert.equal(await w.tool.roleOf("ses_main"), "main");
  w.trial = ["orchard"];
  assert.equal(await w.tool.roleOf("ses_main"), null);
  assert.equal(await w.tool.offeredTo("ses_main"), false);
  w.facts.ses_main = { led: true, project: PROJECT, own: false };
  assert.equal(await w.tool.roleOf("ses_main"), "main");
});

test("none closes a part left unfiled, so the note stops naming it; a message wholly on a line stays refused", async (t) => {
  const w = box(t);
  const half = w.says("Sell gift cards. Maybe receipts too.");
  w.reads(half, { opened: ["Gift cards"], unfiled: [{ sentences: ["Maybe receipts too."] }] });
  const whole = w.says("Add refunds");
  w.reads(whole, { opened: ["Refunds"] });
  assert.match(await w.tool.noteFor("ses_main"), /Maybe receipts too/);
  const none = async (id) => {
    const messageID = `msg_reply_${id}`;
    const ops = [{ op: "none", messages: [id] }];
    w.sessions.ses_main.records.push({ id: messageID, type: "assistant", callID: id, status: "running", ops, time: { created: ++w.clock } });
    return w.tool.apply({ sessionID: "ses_main", messageID, callID: id, ops });
  };
  await none(half);
  assert.doesNotMatch(await w.tool.noteFor("ses_main"), /Maybe receipts too/);
  await assert.rejects(none(whole), /already filed/);
});

const HOUR = 60 * 60 * 1000;
const STALE = "Lines that look finished or out of date";
/** The titles the note names as finished or out of date, in its order. */
const staleTitles = async (w, sid = "ses_main") => {
  const part = (await w.tool.noteFor(sid)).split("\n\n").find((p) => p.startsWith(STALE) || p.startsWith("This line looks finished"));
  return part ? [...part.matchAll(/^- ask_\w+: (.+?) \| now: /gm)].map((m) => m[1]) : [];
};
/** A line the main conversation handles itself, with a sub-line. */
const handled = async (w, title, now = "Live; waiting for your try") => {
  const { ask } = w.line(title);
  await w.call([{ op: "now", ask, now }]);
  w.answered();
  return ask;
};

test("the note names an open line that has been idle for two hours, with its id, title and sub-line", async (t) => {
  const w = box(t);
  const id = await handled(w, "Home page");
  w.clock += 2 * HOUR - 60_000;
  assert.equal(await w.tool.noteFor("ses_main"), "");
  w.clock += 2 * 60_000;
  assert.equal(
    await w.tool.noteFor("ses_main"),
    `${STALE} (\`finish\` it if the user has the result: delivered, live or accepted; waiting for them to try it is finished. \`drop\` it if cancelled. Else set a true \`now\` that says what it waits for):\n- ${id}: Home page | now: Live; waiting for your try`,
  );
});

test("a line with a task running or queued, an open question, its own conversation or an end isn't named", async (t) => {
  const w = box(t);
  const ids = {};
  for (const title of ["Running", "Queued", "Over", "Asked", "Ended"]) ids[title] = await handled(w, title);
  await w.started("With its own chat");
  for (const [title, status] of [["Running", "running"], ["Queued", "queued"], ["Over", "done"]]) {
    w.asks.putLink({ kind: "run", ref: `job_${title}`, askId: ids[title], fromSession: "ses_main", how: "named", at: w.clock });
    w.jobs.push({ id: `job_${title}`, status, createdAt: w.clock, ...(status === "done" ? { finishedAt: w.clock } : {}) });
  }
  w.asks.putLink({ kind: "card", ref: "que_1", askId: ids.Asked, fromSession: "ses_main", how: "named", at: w.clock });
  w.cards.que_1 = { state: "open" };
  await w.call([{ op: "finish", ask: ids.Ended, result: "Done." }]);
  w.clock += 3 * HOUR;
  assert.deepEqual(await staleTitles(w), ["Over"]);
  w.cards.que_1 = { state: "answered" };
  assert.deepEqual(await staleTitles(w), ["Asked", "Over"]); // the task of "Over" ended after "Asked" last changed
});

test("a task that just ended counts as a change", async (t) => {
  const w = box(t);
  const id = await handled(w, "Home page");
  w.clock += 3 * HOUR;
  w.asks.putLink({ kind: "run", ref: "job_1", askId: id, fromSession: "ses_main", how: "named", at: w.clock });
  w.jobs.push({ id: "job_1", status: "done", createdAt: w.clock, finishedAt: w.clock });
  assert.deepEqual(await staleTitles(w), []);
});

test("a line the user has just written about isn't named until two hours after his message", async (t) => {
  const w = box(t);
  const id = await handled(w, "Home page");
  w.clock += 3 * HOUR;
  w.reads(w.says("still slow"), { joined: [id] });
  w.answered();
  w.clock += 2 * HOUR - 60_000;
  assert.deepEqual(await staleTitles(w), []);
  w.clock += 2 * 60_000;
  assert.deepEqual(await staleTitles(w), ["Home page"]);
});

test("no line is named while a message of the user's is still being read: it may be about that line", async (t) => {
  const w = box(t);
  await handled(w, "Home page");
  w.clock += 3 * HOUR;
  const message = w.says("still slow");
  w.reads(message, { state: "pending" });
  assert.deepEqual(await staleTitles(w), []);
  w.asks.moveReading(message, "pending", { state: "done", decided: { opened: [], joined: [], unfiled: [] } });
  assert.deepEqual(await staleTitles(w), ["Home page"], "read, and not about it");
});

test("what the user writes in a line's own conversation counts as a change of that line", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  w.clock += 3 * HOUR;
  w.asks.decide(w.says("still slow", a.sid), a.ask, a.sid, "inside"); // as the reader's queue records it
  assert.equal(await w.tool.noteFor(a.sid), "");
  w.clock += 2 * HOUR + 60_000;
  assert.deepEqual(await staleTitles(w, a.sid), ["Slow calendar"]);
});

test("a line with a paused task isn't named, in the main conversation or in its own", async (t) => {
  const w = box(t);
  const id = await handled(w, "Home page");
  const a = await w.started("Slow calendar");
  for (const [ref, askId] of [["job_1", id], ["job_2", a.ask]]) {
    w.asks.putLink({ kind: "run", ref, askId, fromSession: "ses_main", how: "named", at: w.clock });
    w.jobs.push({ id: ref, status: "paused", createdAt: w.clock });
  }
  w.clock += 3 * HOUR;
  assert.deepEqual([await staleTitles(w), await staleTitles(w, a.sid)], [[], []]);
  for (const job of w.jobs) job.status = "stopped";
  assert.deepEqual([await staleTitles(w), await staleTitles(w, a.sid)], [["Home page"], ["Slow calendar"]]);
});

test("ten idle lines that nobody touches are all named within a few replies", async (t) => {
  const w = box(t);
  const titles = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
  for (const title of titles) await handled(w, title);
  w.clock += 3 * HOUR;
  const named = new Set();
  for (let reply = 0; reply < 2; reply++) {
    for (const title of await staleTitles(w)) named.add(title);
    w.clock += 60_000;
  }
  assert.deepEqual([...named].sort(), [...titles].sort());
});

test("at most 8 lines are named, the least recently named first, then the longest idle", async (t) => {
  const w = box(t);
  const titles = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
  const ids = [];
  for (const title of titles) ids.push(await handled(w, title));
  w.clock += 3 * HOUR;
  assert.deepEqual(await staleTitles(w), titles.slice(0, 8));
  await w.call([{ op: "finish", ask: ids[0], result: "Done." }, { op: "finish", ask: ids[1], result: "Done." }]);
  // Nine and Ten were never named, so they come before the six that were
  assert.deepEqual(await staleTitles(w), ["Nine", "Ten", ...titles.slice(2, 8)]);
});

test("a line updated after it was named stays out for 24 hours", async (t) => {
  const w = box(t);
  const id = await handled(w, "Home page");
  w.clock += 3 * HOUR;
  assert.deepEqual(await staleTitles(w), ["Home page"]);
  assert.deepEqual(await staleTitles(w), ["Home page"], "not acted on: named again");
  await w.call([{ op: "now", ask: id, now: "Waiting for the supplier to answer" }]);
  w.clock += 23 * HOUR;
  assert.deepEqual(await staleTitles(w), []);
  w.clock += 2 * HOUR;
  assert.deepEqual(await staleTitles(w), ["Home page"]);
});

test("a line's own conversation is reminded about its own line only, under the same conditions", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  await w.started("Gift cards");
  await handled(w, "Home page");
  await w.call([{ op: "now", ask: a.ask, now: "Tests are being finished" }], a.sid);
  assert.equal(await w.tool.noteFor(a.sid), "");
  w.clock += 3 * HOUR;
  assert.equal(
    await w.tool.noteFor(a.sid),
    `This line looks finished or out of date (\`finish\` it if the user has the result: delivered, live or accepted; waiting for them to try it is finished. \`drop\` it if cancelled. Else set a true \`now\` that says what it waits for):\n- ${a.ask}: Slow calendar | now: Tests are being finished`,
  );
  await w.call([{ op: "now", ask: a.ask, now: "Waiting for your answer by mail" }], a.sid);
  w.clock += 3 * HOUR;
  assert.equal(await w.tool.noteFor(a.sid), "");
});

test("a line where nothing has started is named once, and the note says to finish it if it is done", async (t) => {
  const w = box(t);
  const { ask } = w.line("Small thing");
  w.clock += 3 * HOUR;
  assert.equal(
    await w.tool.noteFor("ses_main"),
    `Lines where nothing has started (\`finish\` one that is already done; else start it, or do the work and keep it with now):\n- ${ask}: Small thing`,
  );
});

test("lines ignores a messages argument", async (t) => {
  const w = box(t);
  w.line("Slow calendar");
  for (const messages of [["msg_user1"], [], "msg_user1"]) {
    assert.equal((await w.one({ op: "lines", messages })).asks.length, 1);
  }
});

test("Manta's own chat sees, is reminded of and updates the lines of the projects with side chats on", async (t) => {
  const w = box(t);
  w.facts.ses_own = { led: true, project: null, own: true };
  const id = await handled(w, "Home page");
  w.clock += 3 * HOUR;
  assert.match(await w.tool.noteFor("ses_own"), new RegExp(`${id}: Home page \\(${PROJECT}\\) \\| now: Live; waiting for your try`));
  assert.deepEqual((await w.one({ op: "lines" }, "ses_own")).asks.map((a) => a.ask), [id]);
  assert.equal((await w.one({ op: "finish", ask: id, result: "The home page is live." }, "ses_own")).state, "done");
});
