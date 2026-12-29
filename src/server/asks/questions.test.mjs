// An ask's question, one card in three places (spec 2026-12-26-asks §3.2, §3.5): the real question store, ask record, `ask_line` tool,
// list and notify route over a made-up box. Invented data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mapTimeline } from "../../shared/opencodeV2.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createBus } from "../events.mjs";
import { createTrackerEngine } from "../tracker/engine.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { createNotify, createNotifyLedger } from "../notifyRoute.mjs";
import { createTaskQuestions, QUESTIONS_FILE } from "../taskQuestions.mjs";
import { createAsksEngine, createSessionFacts } from "./engine.mjs";
import { strictCard } from "./questions.mjs";
import { createAskStore } from "./store.mjs";
import { createSideChats } from "./wiring.mjs";

const PROJECT = "acme-shop";
const MAIN = "ses_main";
const TAKE = "take your recommendation on gift cards";

const FORM = (sessionID, id = "frm_1", labels = ["Sell them online (Recommended)", "Sell them in the shop"]) => ({
  id,
  sessionID,
  metadata: { kind: "question" },
  fields: [{ key: "a", title: "Where", description: `Where should they be sold? (${id})`, type: "select", options: labels.map((label) => ({ label, value: label })) }],
});

async function box(t, { lines = [PROJECT] } = {}) {
  const { dir, store, origins } = askStores(t, "asks-questions-");
  const w = { clock: Date.now(), sessions: {}, links: {}, jobs: [], sent: [], hints: [], dir };
  const tick = () => ++w.clock;
  const session = (id) => (w.sessions[id] ??= { id, records: [], calls: [], inbox: [], time: { updated: w.clock } });
  const thread = (sid) => createThreadResolver({ records: {}, links: w.links })(sid);
  const classifySession = async () => "led";
  const projectScope = async () => ({ kind: "project", project: PROJECT });
  const messages = (sid) => [...mapTimeline(session(sid).records.filter((r) => r.type === "user"), { sessionID: sid }), ...session(sid).calls];
  const oc = {
    getMessage: async (sid, id) => messages(sid).find((m) => m.info.id === id) ?? null,
    readMessageStrict: async (sid, id) => ({ state: session(sid).records.some((r) => r.id === id) ? "found" : "missing" }),
    listInbox: async (sid) => session(sid).inbox,
    readSession: async (sid) => (w.sessions[sid] ? { state: "found", session: { directory: "/home/sam/acme-shop", time: w.sessions[sid].time } } : { state: "missing" }),
    createSession: async (args) => void session(args.id),
    getSessionStatus: async () => "idle",
    listMessages: async (sid) => messages(sid),
    listRawTimeline: async (sid) => session(sid).records,
    listModels: async () => [],
    lastUsedModel: async () => null,
    replyQuestion: async () => {},
  };
  const handoff = {
    thread,
    resolveAdmissionTarget: (sid) => ({ target: thread(sid).liveSessionId }),
    admitPrompt: async (args) => void session(args.sessionId).records.push({ id: args.messageID, type: "user", text: args.text, time: { created: tick() } }),
    admitSynthetic: async (sid, body) => void session(sid).inbox.push({ type: "synthetic", ...body }),
  };
  const config = { asks: { lineProjects: lines, trialProjects: [] } };
  const publish = () => {};
  const correlator = { originOf: () => null, isUserCommand: () => false };
  w.engine = createAsksEngine({
    handle: store.trackerHandle(), configGet: async () => config, facts: createSessionFacts({ classifySession, projectScope }),
    listMessages: oc.listMessages, timeline: oc.listRawTimeline, userStarted: () => true, commandOf: correlator.originOf, thread,
    runs: async () => w.jobs, card: async () => null, publish,
  });
  w.questions = createTaskQuestions({
    root: dir,
    now: tick,
    publish: (hint) => w.hints.push(hint),
    delegate: { rootJobOf: (j) => j.id, loadRecords: async () => w.jobs, deliverToTask: async (id, text) => (w.sent.push({ task: id, text }), { delivery: "steer" }), addJobMilestone: async () => {} },
    oc,
    sessions: {
      isBusy: async () => false,
      send: async ({ sessionId, text, messageID }) => (w.sent.push({ to: sessionId, text }), void session(sessionId).records.push({ id: messageID, type: "user", text, time: { created: tick() } })),
      exists: async () => true,
      liveEnd: async (sid) => thread(sid).liveSessionId,
    },
    linkAsk: (input) => w.engine.link(input),
    askQuestions: { shownIn: (sid) => w.side.questions.shownIn(sid), shownBy: (id) => w.side.questions.shownBy(id) },
    log: { info() {}, warn() {} },
  });
  w.events = [];
  const bus = createBus();
  w.bus = bus;
  w.tracker = createTrackerEngine({
    requestStore: store, now: tick, autoKick: false, linkAsk: (input) => w.engine.link(input), projectChoices: async () => [{ slug: PROJECT, name: "Acme" }],
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
    postToManta: async () => ({ ok: true }), // where an answer goes to be carried out
  });
  t.after(() => w.tracker.stop());
  w.side = createSideChats({
    itemWaits: () => w.tracker.fleetView({ only: "waits" }).waits,
    handle: store.trackerHandle(), asks: w.engine, oc, handoff, delegate: { loadRecordsStrict: async () => w.jobs, repointSessions: async () => 0 },
    agents: { classifySession, projectScope }, promptOrigins: origins, correlator, card: strictCard(w.questions),
    answerRecommended: (id, messageID) => w.questions.answerRecommended(id, messageID), runningSessions: () => [], publish: (e) => w.events.push(e), subscribe: (fn) => bus.subscribe(fn),
    conversationWork: { background: async () => false, completedSince: async () => false, observe: () => null },
    readJsonBody: async () => ({}), respondJson: () => {}, warn: () => {},
  });
  w.asks = createAskStore({ handle: store.trackerHandle() });
  w.ledger = createNotifyLedger(store.trackerHandle());
  w.handle = store.trackerHandle();
  let n = 0;
  session(MAIN);
  w.says = (text, sid = MAIN) => {
    const id = `msg_user${++n}`;
    session(sid).records.push({ id, type: "user", text, time: { created: tick() } });
    origins.record({ messageID: id, sessionID: sid, origin: "user" });
    return id;
  };
  w.call = async (sid, ops) => {
    const messageID = `msg_reply${++n}`;
    const callID = `call_${n}`;
    session(sid).records.push({ id: messageID, type: "assistant", content: [], time: { created: tick() } });
    session(sid).calls.push({ info: { id: messageID, role: "assistant" }, parts: [{ type: "tool", tool: "ask_line", callID, state: { status: "running", input: { ops } } }] });
    return w.side.lineTool.apply({ sessionID: sid, messageID, callID, ops });
  };
  /** An ask with its working conversation. */
  w.line = async (title = "Gift cards") => {
    const message = w.says(title);
    const ask = w.asks.create({ project: PROJECT, title, session: MAIN, openedMessage: message }).id;
    w.asks.decide(message, ask, MAIN, "opened");
    const { results: [started] } = await w.call(MAIN, [{ op: "start", ask, brief: `Do it: ${title}` }]);
    return { ask, work: started.sessionId };
  };
  /** A question raised in a conversation itself. */
  w.asked = async (sid, id, labels) => (await w.questions.captureSession(FORM(sid, id, labels), { kind: "chat", parentSessionID: sid, project: PROJECT })).id;
  w.listed = async (sessionID) => (await w.questions.listOpen({ sessionID })).map((q) => q.id);
  w.state = async (id) => (await w.questions.get(id)).state;
  return w;
}

/** The ids of the cards each of the three places shows. */
const places = async (w, work) => [await w.listed(work), await w.listed(MAIN), await w.listed(undefined)];
const answered = async (w, run) => {
  const res = await run;
  if (res.done) await res.done;
  return res;
};

test("a working conversation's question is also the main conversation's, under the ask's title; one answer settles all three places", async (t) => {
  const w = await box(t);
  const { work } = await w.line();
  const card = await w.asked(work);
  assert.deepEqual(await places(w, work), [[card], [card], [card]]);
  const [inMain] = await w.questions.listOpen({ sessionID: MAIN });
  assert.deepEqual([inMain.parentSessionID, inMain.agentName], [MAIN, "Gift cards"]);
  assert.equal((await w.questions.listOpen({ sessionID: work }))[0].agentName, "Manta");
  // the main conversation's screen only refetches on a hint that names it
  assert.ok(w.hints.some((h) => h.id === card && h.parentSessionID === MAIN));
  assert.deepEqual(await w.listed("ses_other"), []);

  for (const from of [work, MAIN, undefined]) {
    const id = from === work ? card : await w.asked(work, `frm_${from}`);
    const [q] = (await w.questions.listOpen({ sessionID: from })).filter((x) => x.id === id);
    w.sent = [];
    await answered(w, w.questions.answer(q.id, [["Sell them in the shop"]]));
    assert.deepEqual(await places(w, work), [[], [], []]);
    // delivered to the asking conversation, never to the main one
    assert.deepEqual(w.sent.map((s) => s.to), [work]);
    const again = await w.questions.answer(q.id, [["Sell them online (Recommended)"]]);
    assert.deepEqual([again.ok, again.question.answer], [true, [["Sell them in the shop"]]]);
    assert.equal(w.sent.length, 1);
  }
});

test("a question of a task the working conversation started is the ask's question too", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const job = { id: "job1", name: "shop", agentName: "dev", status: "running", parentSessionID: work, childSessionID: "ses_child", parentDirectory: "/repo" };
  w.jobs = [job];
  await w.engine.link({ kind: "run", ref: job.id, fromSession: work });
  const { id } = await w.questions.capture(FORM("ses_child"), job);
  assert.deepEqual(await places(w, work), [[id], [id], [id]]);
  assert.deepEqual(await w.side.asksRead.find({ question: id }), { project: PROJECT, ask, title: "Gift cards" });
  await answered(w, w.questions.answer(id, [["Sell them in the shop"]]));
  assert.deepEqual(w.sent.map((s) => s.task), ["job1"]);
  assert.deepEqual(await places(w, work), [[], [], []]);
});

test("a question of a task the tracker started for an item filed in the working conversation shows there too, and its lead is told", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  await w.engine.link({ kind: "item", ref: "itm_1", fromSession: work });
  const job = { id: "job1", name: "shop", agentName: "dev", status: "running", parentSessionID: "ses_tracker", childSessionID: "ses_child", parentDirectory: "/repo" };
  w.jobs = [job];
  await w.engine.link({ kind: "run", ref: job.id, fromSession: "ses_tracker", item: "itm_1" });
  const { id } = await w.questions.capture(FORM("ses_child"), job);
  assert.deepEqual(await places(w, work), [[id], [id], [id]]);
  assert.equal((await w.questions.listOpen({ sessionID: work }))[0].agentName, "dev");
  assert.ok(w.hints.some((h) => h.id === id && h.parentSessionID === work));
  const mine = async () => (await w.call(work, [{ op: "lines" }])).results[0].asks.find((a) => a.ask === ask);
  assert.deepEqual((await mine()).openQuestions, [{ id, question: "Where should they be sold? (frm_1)" }]);
  w.hints.length = 0;
  await answered(w, w.questions.answer(id, [["Sell them in the shop"]]));
  assert.deepEqual(w.sent.map((s) => s.task), ["job1"]);
  assert.deepEqual(await places(w, work), [[], [], []]);
  assert.ok(w.hints.some((h) => h.parentSessionID === work && h.state === "answered"));
  assert.equal((await mine()).openQuestions, undefined);
});

test("after either conversation is handed off the question shows in the live one", async (t) => {
  const w = await box(t);
  const { work } = await w.line();
  const card = await w.asked(work);
  for (const [from, to] of [[MAIN, "ses_main2"], [work, "ses_work2"]]) {
    w.links[from] = { replacedBy: to };
    w.links[to] = { replaces: from };
  }
  assert.deepEqual(await w.listed("ses_main2"), [card]);
  assert.deepEqual(await w.listed("ses_work2"), [card]);
});

test("with side chats off a card shows where it always did", async (t) => {
  const lines = [PROJECT];
  const w = await box(t, { lines });
  const { work } = await w.line();
  const card = await w.asked(work);
  assert.deepEqual(await w.listed(MAIN), [card]);
  lines.length = 0; // the project is taken out of `asks.lineProjects`
  w.hints.length = 0;
  await answered(w, w.questions.answer((await w.asked(work, "frm_off")), [["Sell them in the shop"]]));
  assert.deepEqual([await w.listed(work), await w.listed(MAIN)], [[card], []]);
  assert.equal(w.hints.some((h) => h.parentSessionID !== work), false);
});

test("answer takes the recommended option, keeps the message's id with it, and clears the card everywhere", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const card = await w.asked(work);
  const message = w.says(TAKE);
  const ops = [{ op: "answer", ask, messages: [message] }];
  const { results: [result] } = await w.call(MAIN, ops);
  assert.deepEqual(result.answered, [["Sell them online (Recommended)"]]);
  const q = await w.questions.get(card);
  assert.deepEqual([q.state, q.answer, q.answeredFrom], ["answered", [["Sell them online (Recommended)"]], message]);
  assert.deepEqual(await places(w, work), [[], [], []]);
  assert.deepEqual(w.sent.map((s) => s.to), [work]);
  assert.deepEqual(w.handle.all("SELECT how FROM ask_message WHERE message_id=?", message).map((r) => r.how), ["added"]);
});

test("answer is refused, and nothing changes, when it can't tell what the user meant", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const refused = async (pattern, message = w.says(TAKE), extra = []) => {
    await assert.rejects(w.call(MAIN, [{ op: "answer", ask, messages: [message] }, ...extra]), pattern);
    assert.deepEqual(w.sent, []);
  };
  await refused(/no open question\. Ask the user/);

  const early = w.says(TAKE);
  const plain = await w.asked(work, "frm_plain", ["Online", "In the shop"]);
  await refused(/no recommended option\. Ask the user/);
  await refused(/was written before that question was asked/, early);
  await answered(w, w.questions.dismiss(plain));
  w.sent = [];

  const first = await w.asked(work, "frm_first");
  await refused(/only operation of its call/, undefined, [{ op: "now", ask, now: "Selling them online." }]);
  const second = await w.asked(work, "frm_second");
  await refused(/2 open questions\. Ask the user/);
  assert.deepEqual([await w.state(first), await w.state(second)], ["open", "open"]);
  assert.equal(w.asks.ask(ask).now_text, null);
});

test("answer isn't the working conversation's", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const card = await w.asked(work);
  await assert.rejects(w.call(work, [{ op: "answer", ask, messages: [w.says(TAKE, work)] }]), /Only the main conversation can use answer/);
  assert.equal(await w.state(card), "open");
});

test("a message Manta's own lines put in the conversation is not the user's word", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const card = await w.asked(work);
  w.sessions[MAIN].records.push({ id: "msg_box", type: "user", text: TAKE, time: { created: ++w.clock } });
  await assert.rejects(w.call(MAIN, [{ op: "answer", ask, messages: ["msg_box"] }]), /isn't a message the user wrote/);
  assert.equal(await w.state(card), "open");
});

test("a card the box put up for a merge or a setting needs a press", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  for (const kind of ["merge", "settings"]) {
    const { id } = await w.questions.raise({ sessionID: work, project: PROJECT, question: "Go ahead?", options: [{ label: "Yes (Recommended)" }, { label: "No" }], box: { kind } });
    w.questions.onBoxAnswer(kind, () => assert.fail("a typed message opened the lock"));
    await assert.rejects(w.call(MAIN, [{ op: "answer", ask, messages: [w.says(TAKE)] }]), /needs a press on the card/);
    assert.equal(await w.state(id), "open");
    await w.questions.dismiss(id);
  }
});

test("an answer that couldn't be delivered is reported, and the question stays the user's", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const card = await w.asked(work);
  const message = w.says(TAKE);
  const records = w.sessions[work].records;
  w.sessions[work].records = { push: () => { throw new Error("socket hang up"); } };
  await assert.rejects(w.call(MAIN, [{ op: "answer", ask, messages: [message] }]), /socket hang up/);
  w.sessions[work].records = records;
  const q = await w.questions.get(card);
  assert.deepEqual([q.state, q.answeredFrom], ["open", undefined]);
  assert.deepEqual(await w.listed(MAIN), [card]);
});

test("a question of an ask is pushed once, whichever conversation tries", async (t) => {
  const w = await box(t);
  const { work } = await w.line();
  const card = await w.asked(work);
  const pushes = [];
  const notify = createNotify({
    conversationKind: async () => "human", projectOfSession: async () => PROJECT,
    openCards: async () => (await w.questions.listOpen()).map((q) => ({ id: q.id, project: q.project })),
    isViewing: () => false, send: async () => assert.fail("a question's push goes by its card"), sendCard: async (a) => void pushes.push(a.entry.id),
    news: { refused: () => {}, withdraw: () => {} }, ledger: w.ledger, log: () => {}, warn: () => {},
  });
  const [first, second] = await Promise.all([work, MAIN].map((sessionID) => notify({ message: "Where should they be sold?", card, sessionID })));
  assert.deepEqual([first.sent, second.sent], [true, false]);
  assert.match(second.message, /already notified/);
  assert.deepEqual(pushes, [card]);
});

test("a question store that can't be read fails the asks list instead of looking like no question", async (t) => {
  const w = await box(t);
  const { work } = await w.line();
  await w.asked(work);
  assert.equal((await w.side.asksRead.list(PROJECT)).asks[0].state, "needs");
  writeFileSync(join(w.dir, QUESTIONS_FILE), "{ not json");
  await assert.rejects(w.side.asksRead.list(PROJECT));
});

const needs = (w, sid, ask) => w.call(sid, [{ op: "needs", ask, what: "Sign in to the print shop" }]);

test("needs is refused while the line has an open card, its tasks' and merged lines' included, until it is answered or withdrawn", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const card = await w.asked(work);
  await assert.rejects(needs(w, work, ask), /open question card already asks the user/);
  assert.equal(w.asks.ask(ask).needs_text, null);
  await answered(w, w.questions.answer(card, [["Sell them in the shop"]]));
  await needs(w, work, ask);
  assert.equal(w.asks.ask(ask).needs_text, "Sign in to the print shop");

  const job = { id: "job1", name: "shop", agentName: "dev", status: "running", parentSessionID: work, childSessionID: "ses_child", parentDirectory: "/repo" };
  w.jobs = [job];
  await w.engine.link({ kind: "run", ref: job.id, fromSession: work });
  const { id } = await w.questions.capture(FORM("ses_child"), job);
  await assert.rejects(needs(w, work, ask), /open question card/);
  await w.questions.withdraw(id, "It stopped mattering");
  await needs(w, work, ask);

  const other = await w.line("Vouchers");
  await w.asked(other.work, "frm_other");
  w.asks.mark(other.ask, { merged_into: ask });
  await assert.rejects(needs(w, work, ask), /open question card/);
});

test("a line with nothing but an open card isn't named as not started", async (t) => {
  const w = await box(t);
  const message = w.says("Gift cards");
  const ask = w.asks.create({ project: PROJECT, title: "Gift cards", session: MAIN, openedMessage: message }).id;
  w.asks.decide(message, ask, MAIN, "opened");
  assert.match(await w.side.lineTool.noteFor(MAIN), /Gift cards/);
  w.asks.putLink({ kind: "card", ref: await w.asked(MAIN), askId: ask, fromSession: MAIN, how: "asker", at: ++w.clock });
  assert.equal(await w.side.lineTool.noteFor(MAIN), "");
});

// ---- a question the work tracker holds on an item of the line: no card of its own ----

/** A filed item, tied to the line of `session` (null: to none), with a question for the user. */
async function heldItem(w, session, title = "Where to sell them") {
  const caller = { kind: "filer", project: PROJECT, filerKind: "agent", filerId: "dev", capKey: title, jobId: `job-${title}` };
  const { item } = await w.tracker.file(caller, { title, why: "because" });
  if (session) await w.engine.link({ kind: "item", ref: item.id, fromSession: session });
  await w.tracker.set({ kind: "you", id: "user", project: PROJECT }, { item: item.id, ask: { reason: "scope", text: `${title}?`, options: ["Online", "In the shop"], recommended: "Online" } });
  return { id: item.id, number: item.number };
}
const answerItem = (w, id, choice = "Online") => {
  const wait = w.tracker.fleetView({ only: "waits" }).waits.find((x) => x.waitId === id);
  return w.tracker.answerWait({ waitId: id, holdSeq: wait.holdSeq, choice });
};
const lineOf = async (w, ask) => (await w.side.asksRead.list(PROJECT)).asks.find((a) => a.id === ask);
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const announced = async (w) => {
  await settle();
  w.events.length = 0;
  w.bus.publish({ kind: "agentFleet", payload: {} });
  await settle();
  return w.events.filter((e) => e.kind === "asks.changed").map((e) => e.payload.project);
};

test("needs is refused while a question is held on an item of the line", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const { id } = await heldItem(w, work);
  await assert.rejects(needs(w, work, ask), /open question card already asks the user/);
  assert.equal((await answerItem(w, id)).ok, true);
  await needs(w, work, ask);
});

test("a question held on an item of a line makes that line need the user, under the item's id, until it is answered", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const { id } = await heldItem(w, work);
  const open = await lineOf(w, ask);
  assert.equal((await w.side.asksRead.find({ question: id })).ask, ask);
  assert.deepEqual([open.state, open.line, open.question, open.held], ["needs", "Where to sell them?", { id, text: "Where to sell them?", held: true }, [id]]);
  // no card was made of it
  assert.deepEqual(await places(w, work), [[], [], []]);
  assert.deepEqual(await announced(w), [PROJECT]);
  assert.deepEqual(await announced(w), [], "the same questions again say nothing");

  const { holdSeq } = w.tracker.fleetView({ only: "waits" }).waits[0];
  assert.equal((await answerItem(w, id)).ok, true);
  await assert.rejects(async () => w.tracker.answerWait({ waitId: id, holdSeq, choice: "In the shop" }), { code: "STALE" });
  assert.deepEqual(await announced(w), [PROJECT]);
  const after = await lineOf(w, ask);
  assert.notEqual(after.state, "needs");
  assert.deepEqual([after.question, after.held], [undefined, undefined]);
  assert.equal(await w.side.asksRead.find({ question: id }), null);
  assert.equal(w.tracker.fleetView({ only: "waits" }).waits.length, 0, "Home has nothing left either");
});

test("the line's conversation is told of the question without a card id, and answer doesn't take it", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const { id, number } = await heldItem(w, work);
  const mine = async () => (await w.call(work, [{ op: "lines" }])).results[0].asks.find((a) => a.ask === ask);
  const [q, ...more] = (await mine()).openQuestions;
  assert.equal(more.length, 0);
  assert.deepEqual([q.id, q.item, q.itemId, q.question], [undefined, `#${number}`, id, "Where to sell them?"]);
  assert.match(q.note, /on its card/);
  await assert.rejects(w.call(MAIN, [{ op: "answer", ask, messages: [w.says(TAKE)] }]), /held on a work item/);
  await answerItem(w, id);
  assert.equal((await mine()).openQuestions, undefined);
});

test("the chat supervisor is told the line waits for the user while a question is held on its item", async (t) => {
  const w = await box(t);
  const { work } = await w.line();
  const { id } = await heldItem(w, work);
  assert.equal((await w.side.openLine(work)).asking, true);
  await answerItem(w, id);
  assert.equal((await w.side.openLine(work)).asking, false);
});

test("taking the recommendation is refused while a card and an item question are both open", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const card = await w.asked(work);
  await heldItem(w, work);
  await assert.rejects(w.call(MAIN, [{ op: "answer", ask, messages: [w.says(TAKE)] }]), /has 2 open questions/);
  assert.equal(await w.state(card), "open");
});

test("an item of no line, of a line with no conversation, or of a dropped line shows in no line", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  await heldItem(w, null, "Loose one");
  const alone = w.asks.create({ project: PROJECT, title: "Opening hours", session: MAIN }).id;
  const { id } = await heldItem(w, null, "Which hours");
  w.asks.putLink({ kind: "item", ref: id, askId: alone, fromSession: MAIN, how: "named", at: 1 });
  for (const line of [ask, alone]) {
    const seen = await lineOf(w, line);
    assert.deepEqual([seen.state === "needs", seen.held], [false, undefined]);
  }
  await heldItem(w, work);
  assert.equal((await lineOf(w, ask)).held.length, 1);
  w.asks.update(ask, { state: "dropped" });
  const dropped = await lineOf(w, ask);
  assert.deepEqual([dropped.state, dropped.held], ["earlier", undefined]);
});

test("a line with a question held on its item isn't nudged: it already waits for the user", async (t) => {
  const w = await box(t);
  const { ask, work } = await w.line();
  const { id } = await heldItem(w, work);
  const picked = () => w.asks.ask(ask).picks;
  const pickUp = () => w.side.work.pickUp([{ line: w.asks.ask(ask), reason: "nothing has moved" }]);
  await pickUp();
  assert.ok(!picked());
  await answerItem(w, id);
  await pickUp();
  assert.equal(picked(), 1);
});
