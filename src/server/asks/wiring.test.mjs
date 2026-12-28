// Side chats as index.mjs wires them: the real engines and stores over a made-up box (conversations, model, runs). Invented data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mapTimeline } from "../../shared/opencodeV2.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createBus } from "../events.mjs";
import { startPoller } from "../startPoller.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { createAsksEngine, createSessionFacts } from "./engine.mjs";
import { createAsksRoute } from "./routes.mjs";
import { part } from "./reader/examples.fixture.mjs";
import { createAskStore } from "./store.mjs";
import { createConversationWork } from "../conversationWork.mjs";
import { createSideChats } from "./wiring.mjs";

const PROJECT = "acme-shop";
const DIR = "/home/sam/acme-shop";
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const oneLine = JSON.stringify({ parts: [part([1], "request", "Sell gift cards", { title: "Gift cards" })] });

function box(t, { lines = [PROJECT], trial = [] } = {}) {
  const { store, origins } = askStores(t, "asks-wired-");
  const w = { clock: Date.now(), sessions: {}, events: [], generated: [], classified: [], warnings: [], cards: {}, jobs: [], folders: [DIR], running: [], commands: new Map(), answer: oneLine, shells: [] };
  const session = (id) => (w.sessions[id] ??= { id, records: [], calls: [], inbox: [], time: { updated: w.clock } });
  const thread = (sid) => createThreadResolver({ records: {}, links: {} })(sid);
  const classifySession = async (sid) => {
    w.classified.push(sid);
    return "led";
  };
  // Manta's own chat reaches everything; a conversation created for a line reaches what its folder belongs to
  const projectScope = async (sid) => {
    const folder = w.sessions[sid]?.created?.directory ?? w.sessions[sid]?.folder ?? DIR;
    return sid === "ses_own" || folder !== DIR ? { kind: "all" } : { kind: "project", project: PROJECT };
  };
  w.projectScope = projectScope;
  const messages = (sid) => [...mapTimeline(session(sid).records.filter((r) => r.type === "user"), { sessionID: sid }), ...session(sid).calls];
  const oc = {
    getMessage: async (sid, id) => messages(sid).find((m) => m.info.id === id) ?? null,
    readMessageStrict: async (sid, id) => ({ state: session(sid).records.some((r) => r.id === id) ? "found" : "missing" }),
    listInbox: async (sid) => session(sid).inbox,
    readSession: async (sid) => (w.sessions[sid] ? { state: "found", session: { directory: w.sessions[sid].folder ?? DIR, time: w.sessions[sid].time } } : { state: "missing" }),
    createSession: async (args) => void Object.assign(session(args.id), { created: args }),
    getSessionStatus: async () => "idle",
    generateTextStrict: async (a) => {
      w.generated.push(a);
      return w.answer;
    },
    listMessages: async (sid) => messages(sid),
    listRawTimeline: async (sid) => session(sid).records,
    listModels: async () => [{ providerID: "anthropic", id: "claude-opus-5-6" }],
    lastUsedModel: async () => null,
  };
  const handoff = {
    thread,
    resolveAdmissionTarget: (sid) => ({ target: sid }),
    admitPrompt: async (args) => void session(args.sessionId).records.push({ id: args.messageID, type: "user", text: args.text, time: { created: ++w.clock } }),
    // posted to an idle conversation with `resume`, it is promoted at once and starts a reply
    admitSynthetic: async (sid, body) => void session(sid)[body.resume ? "records" : "inbox"].push({ type: "synthetic", ...body }),
  };
  const config = { asks: { lineProjects: lines, trialProjects: trial } };
  const correlator = { originOf: (id) => w.commands.get(id) ?? null, isUserCommand: (_sid, id) => w.commands.has(id) };
  const card = async (id) => w.cards[id] ?? null;
  w.bus = createBus();
  const publish = (e) => w.events.push(e);
  w.engine = createAsksEngine({
    handle: store.trackerHandle(), configGet: async () => config, facts: createSessionFacts({ classifySession, projectScope }),
    listMessages: oc.listMessages, timeline: oc.listRawTimeline, userStarted: () => true, commandOf: correlator.originOf, thread,
    runs: async () => w.jobs, card, publish,
  });
  const conversationWork = createConversationWork({
    listRunningShells: async () => w.shells, readSession: oc.readSession, readLastTurnEnd: async () => null, chainOf: (sid) => [sid], subagentRunning: () => false,
  });
  w.side = createSideChats({
    conversationWork,
    handle: store.trackerHandle(), asks: w.engine, oc, handoff, delegate: { loadRecordsStrict: async () => w.jobs, repointSessions: async () => 0 },
    agents: { classifySession, projectScope, registeredFoldersOf: async () => w.folders }, promptOrigins: origins, correlator, card, runningSessions: () => w.running, publish, subscribe: (fn) => w.bus.subscribe(fn),
    readJsonBody: async () => ({}), respondJson: () => {}, warn: (...a) => w.warnings.push(a.join(" ")),
  });
  w.asks = createAskStore({ handle: store.trackerHandle() });
  w.session = session;
  let n = 0;
  /** The user sends a message: recorded as theirs and in the conversation. `tell`: opencode's send hook tells the reader. */
  w.says = (text, sid = "ses_main", { tell = true } = {}) => {
    const id = `msg_user${++n}`;
    session(sid).records.push({ id, type: "user", text, time: { created: ++w.clock } });
    origins.record({ messageID: id, sessionID: sid, origin: "user" });
    if (tell) w.side.reader.noteAccepted({ sessionId: sid, messageId: id, text });
    return id;
  };
  /** One `ask_line` call of the reply that answers the conversation's newest message. */
  w.call = async (sid, ops) => {
    const messageID = `msg_reply${++n}`;
    const callID = `call_${n}`;
    session(sid).records.push({ id: messageID, type: "assistant", content: [], time: { created: ++w.clock } });
    session(sid).calls.push({ info: { id: messageID, role: "assistant" }, parts: [{ type: "tool", tool: "ask_line", callID, state: { status: "running", input: { ops } } }] });
    return w.side.lineTool.apply({ sessionID: sid, messageID, callID, ops });
  };
  return w;
}
const keep = { status: "ok", keep: [] };

test("with no side-chat project nothing is read, offered or listed, and no conversation is looked up", async (t) => {
  const w = box(t, { lines: [] });
  const id = w.says("Sell gift cards");
  w.commands.set("msg_cmd", { name: "plan", arguments: "gift cards" });
  w.side.noteCommand({ sessionId: "ses_main", messageID: "msg_cmd", name: "plan", arguments: "gift cards" });
  await w.side.reader.settled([id, "msg_cmd"], 1000);
  await w.side.reader.start();
  await w.side.work.sweep();
  assert.equal(w.generated.length, 0);
  assert.equal(w.asks.reading(id), null);
  assert.deepEqual(w.classified, []);
  assert.equal(await w.side.lineTool.roleOf("ses_main"), null);
  assert.deepEqual(await w.side.toolScope(keep, "ses_main"), keep);
  assert.deepEqual(await w.side.asksRead.list(PROJECT), { enabled: false });
  assert.deepEqual(await w.side.workSessions(), []);
  assert.deepEqual(w.events, []);
});

test("a message is read and opens a line, which is started, finished from its conversation and shown in the list", async (t) => {
  const w = box(t);
  w.says("Sell gift cards");
  const { results: [lines] } = await w.call("ses_main", [{ op: "lines" }]);
  assert.equal(w.generated.length, 1);
  assert.equal(lines.messages[0].reading, "done");
  assert.deepEqual(lines.asks.map((a) => a.title), ["Gift cards"]);
  const [{ ask }] = lines.asks;
  assert.deepEqual(await w.side.toolScope(keep, "ses_main"), { status: "ok", keep: ["askLine"] });

  const { results: [started] } = await w.call("ses_main", [{ op: "start", ask, brief: "Sell gift cards in the shop." }]);
  assert.equal(started.delivered, true);
  const work = started.sessionId;
  assert.equal(w.session(work).created.directory, DIR);
  assert.deepEqual(await w.side.workSessions(), [work]);
  assert.equal(await w.side.lineTool.roleOf(work), "work");

  await w.call(work, [{ op: "finish", ask, result: "Gift cards are on sale." }]);
  const list = await w.side.asksRead.list(PROJECT);
  assert.deepEqual(list.finishes.map((f) => [f.ask, f.text]), [[ask, "Gift cards are on sale."]]);
});

test("a slash command is read once it is tied to its command, as typed", async (t) => {
  const w = box(t);
  const id = w.says("The expanded text of a command", "ses_main", { tell: false });
  w.commands.set(id, { name: "plan", arguments: "gift cards" });
  w.side.noteCommand({ sessionId: "ses_main", messageID: id, name: "plan", arguments: "gift cards" });
  await w.side.reader.settled([id], 1000);
  assert.equal(w.asks.reading(id).state, "done");
});

test("the reader reads neither Manta's own chat nor a side chat", async (t) => {
  const w = box(t);
  const line = w.asks.create({ project: PROJECT, title: "Gift cards", session: "ses_main" });
  w.asks.mark(line.id, { work_session: "ses_side" });
  const ids = [w.says("Sell gift cards", "ses_own"), w.says("Make them blue", "ses_side")];
  await w.side.reader.settled(ids, 1000);
  await flush();
  assert.equal(w.generated.length, 0);
  assert.deepEqual(ids.map((id) => w.asks.reading(id)), [null, null]);
});

test("an answer to an ask's own card is tied to that ask and not read as a new message", async (t) => {
  const w = box(t);
  const line = w.asks.create({ project: PROJECT, title: "Gift cards", session: "ses_main" });
  w.asks.mark(line.id, { work_session: "ses_side" });
  w.session("ses_side");
  await w.engine.link({ kind: "card", ref: "q1", fromSession: "ses_side" });
  w.cards.q1 = { state: "open", delivering: { messageID: "msg_answer" } };
  await w.engine.cardAnswer({ sessionId: "ses_main", messageId: "msg_answer", cardAnswer: true });
  w.side.reader.noteAccepted({ sessionId: "ses_main", messageId: "msg_answer", text: "Blue" });
  await w.side.reader.settled(["msg_answer"], 1000);
  await flush();
  assert.deepEqual(w.asks.decisions("msg_answer"), ["card"]);
  assert.equal(w.asks.link("card", "q1").ask_id, line.id);
  assert.equal(w.generated.length, 0);
});

test("index.mjs connects the pieces", () => {
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  for (const line of [
    /oc\.setAskReader\(sideChats\.reader\)/,
    /void sideChats\.reader\.start\(\)/,
    /sideChatsRef\?\.noteCommand\(t\)/,
    /askLineRole: async \(sid\) => \(sideChatsRef \? sideChatsRef\.lineTool\.roleOf\(sid\) : null\)/,
    /isAskWorkSession: \(sid\) => !!sideChatsRef\?\.work\.askOfSession\(sid\)/,
    /asksRead: sideChats\.asksRead/,
    /sideChats\.toolScope\(await agentsEngine\.toolSet\(sid\), sid\)/,
    /if \(await sideChats\.lineRoute\(req, res, url\)\) return;/,
    /startPoller\(\(\) => sideChats\.work\.sweep\(\)/,
    /await sideChats\.workSessions\(\)/,
    /await sideChats\.launchRefusal\(body\)[\s\S]*delegateSteerResponse\(/,
    /await sideChats\.launchRefusal\(body\)[\s\S]*dispatch\("delegate", body\)/,
    /sideChats\.launchRefusal\(body\) : null;\s+if \(inLine\)[\s\S]*agentsEngine\.handoff\(body\)/,
    /lineNote: \(sid\) => sideChatsRef\?\.lineTool\.noteFor\(sid\)/,
    /mainSessionOf: \(sid\) => sideChatsRef\?\.mainOf\(sid\)/,
  ]) assert.match(index, line);
});

test("a launch from the main conversation that names an ask is refused; from the line it goes through and is tied to it", async (t) => {
  const w = box(t);
  const line = w.asks.create({ project: PROJECT, title: "Gift cards", session: "ses_main" });
  w.asks.mark(line.id, { work_session: "ses_side" });
  assert.match(await w.side.launchRefusal({ sessionID: "ses_main", ask: line.id }), /ask_line.*start/);
  assert.match(await w.side.launchRefusal({ sessionID: "ses_main", ask: "A title not opened yet" }), /ask_line/);
  assert.equal(await w.side.launchRefusal({ sessionID: "ses_main" }), null);
  assert.equal(await w.side.launchRefusal({ sessionID: "ses_side", ask: line.id }), null);
  // Manta's own chat: only what belongs to a side-chat project
  assert.match(await w.side.launchRefusal({ sessionID: "ses_own", ask: "gift cards" }), /ask_line/);
  assert.match(await w.side.launchRefusal({ sessionID: "ses_own", ask: "Else", project: PROJECT }), /ask_line/);
  assert.equal(await w.side.launchRefusal({ sessionID: "ses_own", ask: "Something else", project: "other" }), null);
  assert.equal((await w.engine.link({ kind: "run", ref: "job1", fromSession: "ses_side" })).ask, line.id);
});

test("without side chats a launch that names an ask goes through, and no conversation is looked up", async (t) => {
  const w = box(t, { lines: [] });
  assert.equal(await w.side.launchRefusal({ sessionID: "ses_main", ask: "Gift cards" }), null);
  assert.deepEqual(w.classified, []);
});

test("a message written inside a line is recorded as decided for it and not read", async (t) => {
  const w = box(t);
  const line = w.asks.create({ project: PROJECT, title: "Gift cards", session: "ses_main" });
  w.asks.mark(line.id, { work_session: "ses_side" });
  const id = w.says("Make them blue", "ses_side");
  await w.side.reader.settled([id], 1000);
  await flush();
  assert.deepEqual(w.asks.decisions(id), ["inside"]);
  assert.equal(w.asks.messagesOf(line.id)[0].message_id, id);
  assert.equal(w.generated.length, 0);
});

test("the list says which line was dropped, and leaves the field out otherwise", async (t) => {
  const w = box(t);
  w.session("ses_main");
  const gone = w.asks.create({ project: PROJECT, title: "Gift cards", session: "ses_main" });
  w.asks.create({ project: PROJECT, title: "Receipts", session: "ses_main" });
  w.asks.update(gone.id, { state: "dropped", reason: "No longer wanted", ended_at: Date.now() });
  const { asks } = await w.side.asksRead.list(PROJECT);
  assert.deepEqual(asks.map((a) => [a.title, a.dropped]).sort(), [["Gift cards", true], ["Receipts", undefined]]);
  assert.equal("dropped" in asks.find((a) => a.title === "Receipts"), false);
});

test("the main conversation's note names what nobody filed and the lines nothing started on, and nothing else", async (t) => {
  const w = box(t);
  const note = () => w.side.lineTool.noteFor("ses_main");
  assert.equal(await note(), "");

  w.answer = "not an answer";
  const unread = w.says("Add receipts");
  await w.side.reader.settled([unread], 1000);
  assert.equal(w.asks.reading(unread).state, "failed");
  assert.match(await note(), new RegExp(`${unread}: "Add receipts"`));

  w.answer = JSON.stringify({ parts: [part([1], "request", "Sell gift cards", { title: "Gift cards" }), part([2], "remark", "Receipts too", { owed: false })] });
  const half = w.says("Sell gift cards. Maybe receipts too.");
  await w.side.reader.settled([half], 1000);
  const text = await note();
  assert.match(text, new RegExp(`${half}: "Maybe receipts too\\." \\(only this part`));
  const gift = w.asks.openAsks(PROJECT, -1).find((a) => a.title === "Gift cards");
  assert.match(text, new RegExp(`nothing has started[^]*${gift.id}: Gift cards`));
  assert.equal(await w.side.lineTool.noteFor("ses_own").then((n) => n.includes(`(${PROJECT})`)), true);

  // Manta files both, and starts the line: nothing is left to say about them
  await w.call("ses_main", [{ op: "open", title: "Receipts", messages: [half] }, { op: "none", messages: [unread] }]);
  await w.call("ses_main", [{ op: "start", ask: gift.id, brief: "Sell gift cards." }]);
  const after = await note();
  assert.doesNotMatch(after, /not filed|Gift cards/);
  assert.match(after, /: Receipts/);
  assert.equal(await w.side.lineTool.noteFor(w.asks.ask(gift.id).work_session), "");
});

test("Manta's own chat gets the ask_line tool once no project is in the trial", async (t) => {
  const own = box(t);
  assert.deepEqual(await own.side.toolScope(keep, "ses_own"), { status: "ok", keep: ["askLine"] });
});

test("without side chats there is no note and no conversation is looked up; a message that can't be read is named by its id", async (t) => {
  const off = box(t, { lines: [] });
  assert.equal(await off.side.lineTool.noteFor("ses_main"), "");
  assert.deepEqual(off.classified, []);

  const w = box(t);
  w.answer = "not an answer";
  const id = w.says("Add receipts");
  await w.side.reader.settled([id], 1000);
  w.session("ses_main").records.length = 0;
  assert.match(await w.side.lineTool.noteFor("ses_main"), new RegExp(`^- ${id}$`, "m"));
});

test("the note route gives the trial's note and side chats' own", async () => {
  const sent = [];
  const route = createAsksRoute({
    engine: { noteFor: async () => "" }, lineNote: async (sid) => `lines of ${sid}`, readJsonBody: async () => ({}),
    respondJson: (_res, status, body) => sent.push([status, body.text]),
  });
  await route({ method: "GET" }, {}, new URL("http://box/api/asks/note?sessionID=ses_main"));
  assert.deepEqual(sent, [[200, "lines of ses_main"]]);
});

test("a turn, a task or a card of a line announces the list without Manta using its tool, and nothing is announced with side chats off", async (t) => {
  const lines = [PROJECT];
  const w = box(t, { lines });
  w.says("Sell gift cards");
  const { results: [{ asks: [{ ask }] }] } = await w.call("ses_main", [{ op: "lines" }]);
  const { results: [{ sessionId }] } = await w.call("ses_main", [{ op: "start", ask, brief: "Sell gift cards." }]);
  w.jobs.push({ id: "job_1", status: "running", createdAt: ++w.clock, parentSessionID: sessionId, childSessionID: "ses_task" });
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: sessionId, named: ask });
  w.cards.que_1 = { id: "que_1", state: "open", questions: [{ question: "Which colour?" }] };
  await w.engine.link({ kind: "card", ref: "que_1", fromSession: sessionId, named: ask });

  /** What the bus said, then what the announced list says. */
  async function after(event) {
    await flush();
    w.events.length = 0;
    w.bus.publish(event);
    await flush();
    const announced = w.events.filter((e) => e.kind === "asks.changed").map((e) => e.payload.project);
    const [line] = (await w.side.asksRead.list(PROJECT)).asks ?? [];
    return [announced, line?.state];
  }
  const turn = (running, sid = sessionId) => ({ kind: "stream", sub: running ? "running" : "turnComplete", sessionId: sid, payload: { running } });
  const task = (status) => ({ kind: "delegate.updated", payload: { id: "job_1", status } });
  const answered = { kind: "taskQuestion", payload: { id: "que_1", state: "answered" } };

  w.cards.que_1.state = "answered";
  assert.deepEqual(await after(answered), [[PROJECT], "running"]);
  w.jobs[0].status = "failed";
  assert.deepEqual(await after(task("failed")), [[PROJECT], "stopped"]);
  assert.deepEqual((await after(task("failed")))[0], [], "the same status again says nothing");
  w.running = [sessionId];
  assert.deepEqual(await after(turn(true)), [[PROJECT], "running"]);
  assert.deepEqual((await after(turn(true)))[0], []);
  w.running = [];
  assert.deepEqual(await after(turn(false)), [[PROJECT], "stopped"]);
  assert.deepEqual((await after(turn(true, "ses_main")))[0], [], "the main conversation's turns don't move a line");

  lines.length = 0;
  for (const event of [turn(true), task("running"), { ...answered, payload: { id: "que_1", state: "open" } }]) {
    assert.deepEqual((await after(event))[0], []);
  }
});

test("a line started from Manta's own chat works in the project's folder; with no folder, nothing is started", async (t) => {
  const w = box(t);
  w.session("ses_own").folder = "/home/sam/.manta/own";
  const open = (title, message) => w.call("ses_own", [{ op: "open", title, project: PROJECT, messages: [message] }]);
  const { results: [{ ask }] } = await open("Gift cards", w.says("Sell gift cards", "ses_own"));
  const { results: [started] } = await w.call("ses_own", [{ op: "start", ask, brief: "Sell gift cards." }]);
  assert.equal(w.session(started.sessionId).created.directory, DIR);
  assert.equal((await w.projectScope(started.sessionId)).project, PROJECT);

  w.folders = [];
  const { results: [{ ask: other }] } = await open("Receipts", w.says("Add receipts", "ses_own"));
  const refused = await w.call("ses_own", [{ op: "start", ask: other, brief: "Add receipts." }]).catch((e) => e);
  assert.equal(refused.message ?? refused.error, "That project has no folder on this box, so nothing was started.");
  assert.equal(w.asks.ask(other).work_session, null);
});

test("the box's own sweep picks up a line nobody explained, in the conversation that leads it", async (t) => {
  const real = Date.now;
  let ahead = 0;
  t.after(() => (Date.now = real));
  Date.now = () => real() + ahead; // before the box is built: its parts take the clock as they are made
  const w = box(t);
  w.says("Sell gift cards");
  await w.side.reader.settled(["msg_user1"], 1000);
  ahead = 121 * 60_000;
  // as index.mjs starts it (the test above pins that line)
  const poller = startPoller(() => w.side.work.sweep(), { intervalMs: 60_000, label: "asks-sweep-test" });
  t.after(() => poller.stop());
  await flush();
  const sent = w.session("ses_main").records.filter((r) => r.text?.startsWith("From Manta."));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Gift cards/);
});

test("every opencode call the side chats make exists on the box's opencode module", async () => {
  const oc = await import("../opencode.mjs");
  const used = [...new Set([...readFileSync(new URL("./wiring.mjs", import.meta.url), "utf8").matchAll(/\boc\.(\w+)\(/g)].map((m) => m[1]))];
  assert.ok(used.includes("getSessionStatus") && used.includes("readSession"));
  assert.deepEqual(used.filter((name) => typeof oc[name] !== "function"), []);
});

test("a new wish written in a side chat gets its own line from there: open, then start", async (t) => {
  const w = box(t);
  const line = w.asks.create({ project: PROJECT, title: "Gift cards", session: "ses_main" });
  w.asks.mark(line.id, { work_session: "ses_side" });
  const message = w.says("Also add a waiting list", "ses_side");
  await w.side.reader.settled([message], 1000);
  await flush();
  const { results: [lines] } = await w.call("ses_side", [{ op: "lines" }]);
  assert.deepEqual(lines.messages.map((m) => [m.id, m.reading]), [[message, "none"]]);
  const { results: [opened] } = await w.call("ses_side", [{ op: "open", title: "Waiting list", messages: [message] }]);
  const { results: [started] } = await w.call("ses_side", [{ op: "start", ask: opened.ask, brief: "Add a waiting list." }]);
  assert.equal(started.delivered, true);
  assert.equal(w.asks.ask(opened.ask).work_session, started.sessionId);
  assert.equal(w.generated.length, 0);
});

test("the end of the main conversation's turn ties a task it launched to the line it was answering", async (t) => {
  const w = box(t);
  w.says("Sell gift cards");
  const { results: [{ asks: [{ ask }] }] } = await w.call("ses_main", [{ op: "lines" }]);
  w.jobs.push({ id: "job_1", status: "running" });
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_main", at: ++w.clock });
  w.bus.publish({ kind: "stream", sub: "turnComplete", sessionId: "ses_main", payload: {} });
  await flush();
  assert.equal(w.asks.link("run", "job_1").ask_id, ask);
});

test("a task announced without a line is tied, and a merge reaches the record", async (t) => {
  const w = box(t);
  w.says("Sell gift cards");
  const { results: [{ asks: [{ ask }] }] } = await w.call("ses_main", [{ op: "lines" }]);
  w.jobs.push({ id: "job_1", status: "running" });
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_main", at: ++w.clock });
  w.bus.publish({ kind: "delegate.updated", payload: { id: "job_1", status: "running" } });
  await flush();
  assert.equal(w.asks.link("run", "job_1").ask_id, ask);
  const sha = "c".repeat(40);
  await w.side.onMerged({ project: PROJECT, repo: "acme/shop", number: 7, sha, base: "main", branch: "gift-cards", sessionID: "ses_main", at: ++w.clock });
  assert.equal(w.asks.link("merge", `acme/shop#7@${sha}`).ask_id, ask);
});

/** A message the reader files in part: one line opened, and a part of `kind` left over. A task is launched while it is answered. */
async function leftOver(t, kind) {
  const w = box(t);
  w.answer = JSON.stringify({ parts: [part([1], "request", "Sell gift cards", { title: "Gift cards" }), part([2], kind, "How long they last", { owed: false })] });
  const message = w.says("Sell gift cards. How long do they last?");
  const { results: [{ asks: [{ ask }] }] } = await w.call("ses_main", [{ op: "lines" }]);
  w.jobs.push({ id: "job_1", status: "running" });
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_main", at: ++w.clock });
  const turnEnds = async (running) => {
    w.bus.publish({ kind: "stream", sub: "running", sessionId: "ses_main", payload: { running } });
    await flush();
  };
  await turnEnds(false);
  return { w, ask, message, turnEnds };
}

test("a part the reader left unfiled holds the tie until it is closed", async (t) => {
  const { w, ask, message, turnEnds } = await leftOver(t, "question");
  assert.equal(w.asks.link("run", "job_1").ask_id, "");
  await w.call("ses_main", [{ op: "none", messages: [message] }]);
  await turnEnds(true);
  await turnEnds(false);
  assert.equal(w.asks.link("run", "job_1").ask_id, ask);
});

test("a remark left over doesn't delay the tie", async (t) => {
  const { w, ask } = await leftOver(t, "remark");
  assert.equal(w.asks.link("run", "job_1").ask_id, ask);
});

test("a side chat of an open line is supervised, and its list is read again when a command of its starts or ends", async (t) => {
  const w = box(t);
  w.says("Sell gift cards");
  await flush();
  const [line] = w.asks.openAsks(PROJECT, -1);
  await w.call("ses_main", [{ op: "start", ask: line.id, brief: "Sell gift cards." }]);
  const sid = w.asks.ask(line.id).work_session;
  assert.deepEqual(await w.side.supervisedChat(sid), { kind: "side", project: PROJECT });
  assert.deepEqual(await w.side.openLine(sid), { title: "Gift cards", asking: false });
  assert.equal(await w.side.supervisedChat("ses_main"), null);

  const changed = () => w.events.filter((e) => e.kind === "asks.changed").length;
  const before = changed();
  w.bus.publish({ kind: "opencode", payload: { type: "shell.created", location: { directory: DIR }, data: { info: { id: "sh_1", metadata: { sessionID: sid } } } } });
  await flush();
  assert.equal(changed(), before + 1);
  w.bus.publish({ kind: "opencode", payload: { type: "shell.exited", location: { directory: DIR }, data: { id: "sh_1" } } });
  await flush();
  assert.equal(changed(), before + 2);

  w.asks.putLink({ kind: "card", ref: "tq_1", askId: line.id, fromSession: sid, how: "named", at: w.clock });
  w.cards.tq_1 = { state: "open" };
  assert.deepEqual(await w.side.openLine(sid), { title: "Gift cards", asking: true });
  w.cards.tq_1 = { state: "answered" };
  w.asks.update(line.id, { needs_text: "Sign in to the card provider" });
  assert.deepEqual(await w.side.openLine(sid), { title: "Gift cards", asking: true });
  w.asks.update(line.id, { state: "done", result: "Sold." });
  assert.equal(await w.side.supervisedChat(sid), null);
});
