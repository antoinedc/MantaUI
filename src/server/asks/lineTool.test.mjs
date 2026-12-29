import { test } from "node:test";
import assert from "node:assert/strict";
import { mapTimeline } from "../../shared/opencodeV2.mjs";
import { repointJobSessions } from "../delegate.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { createLineRoute, createLineTool, READ_WAIT_MS } from "./lineTool.mjs";
import { createAskStore } from "./store.mjs";
import { asksDecision } from "./text.mjs";
import { createAskWork } from "./work.mjs";

const PROJECT = "harbor";

/** A box with the real request store; the conversations, runs and the reader are made up. */
function box(t, { lines = [PROJECT], reader = true } = {}) {
  const { store } = askStores(t, "asks-line-");
  const w = { lines, clock: 1_000_000, sessions: {}, links: {}, jobs: [], events: [], warnings: [], running: new Set(), sends: [], loseAnswer: false, facts: {}, readings: {}, waits: [], cards: {}, questions: {} };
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
    questions: { openCards: async (id) => w.questions[id] ?? [], heldByAsk: () => new Map() },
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

test("a working conversation is told which questions of its line wait for the user", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const own = async () => (await w.one({ op: "lines" }, a.sid)).asks.find((x) => x.thisOne);
  assert.equal("openQuestions" in (await own()), false);
  w.questions[a.ask] = [{ id: "sq_1", questions: [{ question: "Cache it for a day?" }] }];
  assert.deepEqual((await own()).openQuestions, [{ id: "sq_1", question: "Cache it for a day?" }]);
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

test("a line where nothing has started is named once, and the note says to finish it if it is done", async (t) => {
  const w = box(t);
  const { ask } = w.line("Small thing");
  w.clock += 3 * HOUR;
  assert.equal(
    await w.tool.noteFor("ses_main"),
    `Lines where nothing has started (\`finish\` one that is already done; else start it, or do the work and keep it with now; or say why not with wait or needs; a decision of theirs goes on a question card):\n- ${ask}: Small thing`,
  );
});

test("the note names no line while its main conversation, before a handoff included, has an open card tied to none", async (t) => {
  const w = box(t);
  w.line("Small thing");
  w.cards.q1 = { state: "open" };
  w.asks.putLink({ kind: "card", ref: "q1", askId: "", fromSession: "ses_main", how: "none", at: ++w.clock });
  w.links.ses_main = { replacedBy: "ses_main2" };
  w.links.ses_main2 = { replaces: "ses_main" };
  assert.equal(await w.tool.noteFor("ses_main2"), "");
  w.cards.q1.state = "answered";
  assert.match(await w.tool.noteFor("ses_main2"), /Small thing/);
});

test("wait and needs are said by whoever may say now, and lines reports them", async (t) => {
  const w = box(t);
  const a = await w.started("Slow calendar");
  const { ask: mine } = w.line("Home page");
  await w.call([{ op: "wait", ask: mine, what: "The supplier's answer", until: "1970-02-01" }]);
  await assert.rejects(w.call([{ op: "needs", ask: mine, what: "Sign in to the till" }], a.sid), /another conversation/);
  await w.call([{ op: "needs", ask: a.ask, what: "Sign in to the till" }], a.sid);
  const { asks } = await w.one({ op: "lines" });
  assert.deepEqual(asks.map((x) => [x.ask, x.waiting, x.until, x.needs]).sort(), [
    [a.ask, undefined, undefined, "Sign in to the till"],
    [mine, "The supplier's answer", "1970-02-01T12:00:00.000Z", undefined],
  ].sort());
});

test("a sentence that asks for a decision is told from an action outside the conversation", () => {
  for (const what of [
    "Approve the flyer layout", "approve it or send notes", "Say which colour you want", "Choose a delivery day", "Please decide on the price",
    "Pick a logo", "Answer the two points above", "Confirm the opening hours", "Look at the flyer and approve it", "Read the draft and say if it works",
    "Tell me the price, say whether to print", "Open the draft and choose a title",
    "Give the go-ahead for the release", "Your go ahead to publish", "Tell me which logo to use", "Let me know whether to print",
    "Let me know if the price is right", "Select a delivery day",
  ]) assert.equal(asksDecision(what), true, what);
  for (const what of [
    "Sign in to the card provider", "Plug in the phone", "Upload the approved logo", "Wake the laptop", "Pick up the new till at the counter",
    "Send the signed form to the bank", "Sign in on your phone", "Pick up the parcel",
  ]) assert.equal(asksDecision(what), false, what);
});

test("needs takes no decision: the call is refused whole and says to ask with a card", async (t) => {
  const w = box(t);
  const { ask } = w.line("Flyer");
  await assert.rejects(
    w.call([{ op: "now", ask, now: "Flyer drafted" }, { op: "needs", ask, what: "Approve the flyer" }]),
    /question card, one question per decision/,
  );
  assert.deepEqual([w.row(ask).needs_text, w.row(ask).now_text], [null, null]);
  await w.call([{ op: "needs", ask, what: "Sign in to the print shop" }]);
  assert.equal(w.row(ask).needs_text, "Sign in to the print shop");
});

test("a line that says what it waits for isn't named as not started", async (t) => {
  const w = box(t);
  const { ask } = w.line("Small thing");
  await w.call([{ op: "wait", ask, what: "Your holiday to end" }]);
  w.answered();
  assert.equal(await w.tool.noteFor("ses_main"), "");
});

test("lines ignores a messages argument", async (t) => {
  const w = box(t);
  w.line("Slow calendar");
  for (const messages of [["msg_user1"], [], "msg_user1"]) {
    assert.equal((await w.one({ op: "lines", messages })).asks.length, 1);
  }
});

test("Manta's own chat sees, is told of and updates the lines of the projects with side chats on", async (t) => {
  const w = box(t);
  w.facts.ses_own = { led: true, project: null, own: true };
  const { ask: id } = w.line("Home page");
  assert.match(await w.tool.noteFor("ses_own"), new RegExp(`${id}: Home page \\(${PROJECT}\\)`));
  assert.deepEqual((await w.one({ op: "lines" }, "ses_own")).asks.map((a) => a.ask), [id]);
  assert.equal((await w.one({ op: "finish", ask: id, result: "The home page is live." }, "ses_own")).state, "done");
});

test("the note names only messages its own conversation can file, those from before a handoff included", async (t) => {
  const w = box(t);
  w.facts.ses_own = { led: true, project: null, own: true };
  w.reads(w.says("Maybe receipts too."), { unfiled: [{ sentences: ["Maybe receipts too."] }] });
  const failed = w.says("Add refunds");
  w.reads(failed, { state: "failed" });
  assert.equal(await w.tool.noteFor("ses_own"), "");
  w.links.ses_main = { replacedBy: "ses_main2" };
  w.links.ses_main2 = { replaces: "ses_main" };
  const note = await w.tool.noteFor("ses_main2");
  assert.match(note, /Maybe receipts too/);
  assert.ok(note.includes(failed));
});
