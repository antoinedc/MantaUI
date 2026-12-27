import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapTimeline } from "../../shared/opencodeV2.mjs";
import { repointJobSessions } from "../delegate.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { createAsksEngine } from "./engine.mjs";
import { createAskStore } from "./store.mjs";
import { createAskWork } from "./work.mjs";

const PROJECT = "harbor";
const HOUR = 60 * 60 * 1000;

/** A box with the real request store; the conversations, runs and cards are made up. */
function box(t, { lines = [PROJECT] } = {}) {
  const { store } = askStores(t, "asks-work-");
  const w = {
    lines, clock: 1_000_000, sessions: {}, links: {}, jobs: [], cards: {}, events: [], warnings: [], running: new Set(), calls: [], reply: [],
    down: new Set(), // the operations whose next answer is lost after they were done
    refused: new Set(), // the operations that fail before doing anything
  };
  const asks = createAskStore({ handle: store.trackerHandle(), now: () => ++w.clock });
  const session = (id) => (w.sessions[id] ??= { id, records: [], inbox: [], directory: "/home/sam/harbor", time: { updated: w.clock } });
  const lose = (op, done) => {
    if (w.refused.has(op)) throw new Error(`${op} is unreachable`);
    w.calls.push(op);
    const result = done();
    if (w.down.delete(op)) throw new Error(`${op}: connection lost`);
    return result;
  };
  const thread = (sid) => createThreadResolver({ records: {}, links: w.links })(sid);
  const deps = {
    handle: store.trackerHandle(),
    lineEnabled: async (p) => w.lines.includes(p),
    lineProjects: async () => w.lines,
    thread,
    userStarted: (id, sid) => w.sessions[sid]?.records.some((r) => r.id === id && r.byUser) ?? false,
    commandOf: () => null,
    readMessage: async (sid, id) => mapTimeline(session(sid).records.filter((r) => r.id === id), { sessionID: sid })[0] ?? null,
    readMessageStrict: async (sid, id) => ({ state: session(sid).records.some((r) => r.id === id) ? "found" : "missing" }),
    listInbox: async (sid) => session(sid).inbox,
    readSession: async (sid) => {
      const s = w.sessions[sid];
      return s ? { state: "found", session: { directory: s.directory, time: s.time, model: { providerID: "acme", id: "large" }, metadata: s.metadata } } : { state: "missing" };
    },
    createSession: async (args) => lose("create", () => {
      assert.equal(w.sessions[args.id], undefined, "the conversation is created once");
      Object.assign(session(args.id), { created: args, directory: args.directory, metadata: args.metadata });
    }),
    send: async (args) => lose("send", () => {
      assert.equal(args.origin, undefined, "a copied message is never stamped as the user's own");
      const s = session(args.sessionId);
      if (s.records.some((r) => r.id === args.messageID)) return;
      if (args.attachments?.some((a) => !existsSync(a.remotePath))) throw Object.assign(new Error("Unable to read attachment"), { status: 400 });
      s.records.push({ id: args.messageID, type: "user", text: args.text, time: { created: ++w.clock }, metadata: args.metadata, files: args.attachments?.map((a) => ({ name: a.filename, mime: a.mime, source: { type: "uri", uri: `file://${a.remotePath}` } })), delivery: args.delivery });
    }),
    postSynthetic: async (sid, body) => lose("post", () => {
      const s = session(sid);
      if (!s.inbox.some((i) => i.id === body.id)) s.inbox.push({ type: "synthetic", ...body });
    }),
    isRunning: async (sid) => w.running.has(sid),
    runs: async () => w.jobs,
    inProject: async () => true, // every conversation here is in the project (wiring.test.mjs has the other case)
    projectFolder: async () => null,
    repointSessions: (args) => repointJobSessions(args, { load: async () => w.jobs, save: async (next) => { w.jobs = next; } }),
    card: async (id) => w.cards[id] ?? null,
    publish: (e) => w.events.push(e),
    now: () => w.clock,
    warn: (m) => w.warnings.push(m),
  };
  w.restart = () => (w.work = createAskWork(deps));
  w.restart();
  w.engine = createAsksEngine({
    handle: store.trackerHandle(), configGet: async () => ({ asks: { lineProjects: w.lines } }),
    facts: async () => ({ led: true, project: PROJECT, own: false }), thread, runs: async () => w.jobs, card: deps.card,
    timeline: async () => w.reply, publish: deps.publish, now: () => ++w.clock, warn: deps.warn,
  });
  w.asks = asks;
  session("ses_main");
  let n = 0;
  w.says = (text, sid = "ses_main", extra = {}) => {
    const id = `msg_user${++n}`;
    session(sid).records.push({ id, type: "user", text, byUser: true, time: { created: ++w.clock }, ...extra });
    return id;
  };
  /** An ask opened on messages, as the reader or `ask_line open` would leave it. */
  w.open = (title, messageIds, extra = {}) => {
    const a = asks.create({ project: PROJECT, title, session: "ses_main", openedMessage: messageIds[0], ...extra });
    for (const id of messageIds) asks.decide(id, a.id, "ses_main", "opened");
    return a.id;
  };
  w.row = (id) => asks.ask(id);
  w.got = (sid) => w.sessions[sid].records.filter((r) => r.type === "user");
  w.texts = (sid) => w.got(sid).map((r) => r.text);
  w.copies = (sid) => w.got(sid).filter((r) => r.metadata?.askFrom).map((r) => r.text);
  w.created = () => Object.values(w.sessions).filter((s) => s.created);
  w.handoff = (from, to) => { w.links[from] = { replacedBy: to }; w.links[to] = { replaces: from }; session(to); };
  w.later = async (ms = HOUR) => { w.clock += ms; await w.work.sweep(); };
  return w;
}

/** An ask with its working conversation. */
async function started(w, title = "Slow calendar", text = "the calendar is slow on phones") {
  const message = w.says(text);
  const ask = w.open(title, [message]);
  const out = await w.work.start({ ask, brief: `Look into: ${title}` });
  return { ask, message, sid: out.sessionId };
}

/** A real file, as an upload leaves it; removed after the test. */
function upload(t, name) {
  const dir = mkdtempSync(join(tmpdir(), "asks-upload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  writeFileSync(path, "picture");
  return { path, file: { name, mime: "image/png", source: { type: "uri", uri: `file://${path}` } } };
}

test("start opens one ordinary conversation with the brief and the user's words, each marked with where it came from", async (t) => {
  const w = box(t);
  const shot = upload(t, "shot.png");
  const first = w.says("the calendar is  slow\non phones", "ses_main", { files: [shot.file] });
  const second = w.says("mostly the month view");
  const ask = w.open("Slow calendar", [first, second]);
  const out = await w.work.start({ ask, brief: "Find why it is slow.", now: "Looking into it" });
  assert.deepEqual([out.ok, out.ask, out.delivered], [true, ask, true]);
  const s = w.sessions[out.sessionId];
  assert.deepEqual(s.created, { id: out.sessionId, directory: "/home/sam/harbor", title: "Slow calendar", model: { providerID: "acme", modelID: "large" }, metadata: { mantaAsk: ask } });
  const [brief, one, two] = w.got(out.sessionId);
  assert.match(brief.text, /Find why it is slow\./);
  assert.deepEqual(brief.metadata, { askManta: { ask } });
  assert.deepEqual([one.text, one.metadata], ["the calendar is  slow\non phones", { askFrom: { sessionId: "ses_main", messageId: first } }]);
  assert.deepEqual(one.files.map((f) => f.source.uri), [`file://${shot.path}`]);
  assert.equal(two.text, "mostly the month view");
  const [shown] = mapTimeline([one], { sessionID: out.sessionId });
  assert.deepEqual([shown.info.askFrom, shown.info.askManta], [{ sessionId: "ses_main", messageId: first }, undefined]);
  const [mantas] = mapTimeline([brief], { sessionID: out.sessionId });
  assert.deepEqual([mantas.info.askManta, mantas.info.askFrom], [{ ask }, undefined]);
  assert.deepEqual([w.row(ask).work_session, w.row(ask).now_text], [out.sessionId, "Looking into it"]);
  assert.deepEqual(w.events.at(-1), { kind: "asks.changed", payload: { project: PROJECT } });
  await assert.rejects(w.work.start({ ask, brief: "Again" }), /already has its conversation: use add/);
});

test("a restart or a lost answer at any step of starting leaves one conversation that got everything once", async (t) => {
  for (const [op, how] of [["create", "refused"], ["create", "down"], ["send", "refused"], ["send", "down"]]) {
    const w = box(t);
    w[how].add(op);
    const message = w.says("the calendar is slow");
    const ask = w.open("Slow calendar", [message]);
    const out = await w.work.start({ ask, brief: "Look." });
    assert.equal(out.delivered, false, `${op} ${how}`);
    assert.match(out.problem, /unreachable|connection lost/);
    w.refused.clear();
    w.restart();
    await w.later(60_000);
    assert.equal(w.created().length, 1, `${op} ${how}`);
    assert.equal(w.got(out.sessionId).length, 2, `${op} ${how}`);
    await w.later(60_000);
    assert.equal(w.got(out.sessionId).length, 2);
  }
});

test("a message whose answer was lost is not sent again to the conversation that replaced the one that got it", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w);
  w.down.add("send");
  await w.work.tell({ ask, messages: [w.says("also the week view")], sessionID: "ses_main" });
  w.handoff(sid, "ses_work2");
  w.restart();
  await w.later(60_000);
  assert.deepEqual(w.texts("ses_work2"), []);
  assert.equal(w.texts(sid).filter((x) => x === "also the week view").length, 1);
});

test("side chats off: nothing is started, told, finished or swept", async (t) => {
  const w = box(t, { lines: [] });
  const ask = w.open("Slow calendar", [w.says("slow")]);
  await assert.rejects(w.work.start({ ask, brief: "Look." }), /no ask/);
  await w.later(5 * HOUR);
  assert.deepEqual([w.calls, w.created(), await w.work.finishes(PROJECT), await w.work.workSessions()], [[], [], [], []]);
});

test("ten running jobs don't hold a conversation back", async (t) => {
  const w = box(t);
  w.jobs = Array.from({ length: 10 }, (_, i) => ({ id: `job_${i}`, status: "running" }));
  const { sid } = await started(w);
  assert.ok(w.sessions[sid].created);
});

test("one message steers several asks, and each receives it once, never as the user's own words", async (t) => {
  const w = box(t);
  const a = await started(w, "Slow calendar", "the calendar is slow");
  const b = await started(w, "Export of orders", "add exports");
  const message = w.says("both by Friday please");
  for (const ask of [a.ask, b.ask]) await w.work.tell({ ask, messages: [message], context: "A deadline.", sessionID: "ses_main" });
  w.restart();
  const again = await w.work.tell({ ask: a.ask, messages: [message], context: "A deadline.", sessionID: "ses_main" });
  assert.deepEqual([again.sent, again.already], [[], [message]]);
  for (const sid of [a.sid, b.sid]) {
    assert.deepEqual(w.texts(sid).slice(2), ["From Manta, not the user's words: A deadline.", "both by Friday please"]);
    assert.equal(w.got(sid).at(-1).byUser, undefined);
  }
  assert.deepEqual(w.asks.messagesOf(a.ask).map((m) => [m.message_id, m.how]), [[a.message, "opened"], [message, "added"]]);
  await assert.rejects(w.work.tell({ ask: a.ask, messages: ["msg_nothing"], sessionID: "ses_main" }), /Couldn't read/);
});

test("only a message the user wrote is passed on", async (t) => {
  const w = box(t);
  const { ask } = await started(w);
  w.sessions.ses_main.records.push({ id: "msg_result", type: "user", text: "a scheduled check", time: { created: 1 } });
  await assert.rejects(w.work.tell({ ask, messages: ["msg_result"], sessionID: "ses_main" }), /isn't a message the user wrote/);
});

test("a finish shows once in the main conversation, without starting a turn, also after a restart and a lost answer", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w);
  w.down.add("post");
  const out = await w.work.finish({ ask, result: "The calendar opens at once now.", sessionID: sid });
  assert.deepEqual([out.posted, w.row(ask).state], [true, "done"]);
  w.restart();
  await w.later();
  await w.later();
  const notes = w.sessions.ses_main.inbox;
  assert.equal(notes.length, 1);
  assert.deepEqual([notes[0].resume, notes[0].delivery, notes[0].description], [false, "steer", "The calendar opens at once now."]);
  assert.match(notes[0].text, /don't repeat it or notify/);
  assert.equal(w.calls.filter((c) => c === "post").length, 1, "found in the inbox, not posted again");
  const [shown] = mapTimeline([{ ...notes[0], type: "synthetic", time: { created: 5 } }], { sessionID: "ses_main" });
  assert.deepEqual(shown.info.askDone, { ask, title: "Slow calendar" });
  assert.deepEqual([shown.info.role, shown.parts.map((p) => p.text)], ["assistant", ["The calendar opens at once now."]]);
  const [drawn] = await w.work.finishes(PROJECT);
  assert.deepEqual([drawn.ask, drawn.messageId, drawn.sessionId, drawn.text], [ask, notes[0].id, "ses_main", "The calendar opens at once now."]);
});

test("a finish waits while the main conversation is running, and is drawn from the box meanwhile", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w);
  w.running.add("ses_main");
  await w.work.finish({ ask, result: "It opens at once now.", sessionID: sid });
  assert.equal(w.sessions.ses_main.inbox.length, 0);
  assert.equal((await w.work.finishes(PROJECT)).length, 1);
  w.running.clear();
  await w.later();
  assert.equal(w.sessions.ses_main.inbox.length, 1);
});

test("what Manta finishes itself posts nothing, and a live run refuses a finish", async (t) => {
  const w = box(t);
  const spot = w.open("New plan name", [w.says("rename the plan")]);
  assert.equal((await w.work.finish({ ask: spot, result: "The plan is renamed.", sessionID: "ses_main" })).posted, false);
  const { ask, sid } = await started(w);
  w.jobs = [{ id: "job_1", status: "running", parentSessionID: sid }];
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: sid });
  await assert.rejects(w.work.finish({ ask, result: "Done now.", sessionID: sid }), /still running/);
  await assert.rejects(w.work.finish({ ask: spot, result: "Done.", sessionID: sid }), /another conversation/);
  await w.later();
  assert.equal(w.sessions.ses_main.inbox.length, 0);
});

test("handing off either conversation loses no message and no result", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w);
  w.handoff(sid, "ses_work2");
  const message = w.says("also the week view");
  w.handoff("ses_main", "ses_main2");
  await w.work.tell({ ask, messages: [message], sessionID: "ses_main2" });
  assert.equal(w.texts("ses_work2").at(-1), "also the week view");
  assert.equal(w.got("ses_work2").at(-1).metadata.askFrom.sessionId, "ses_main");
  assert.equal(w.work.askOfSession("ses_work2").id, ask);
  await w.work.finish({ ask, result: "Both views are fast.", sessionID: "ses_work2" });
  assert.equal(w.sessions.ses_main2.inbox.length, 1);
});

test("a merge where only the merged ask had a conversation: the other takes it over and gets its own messages there", async (t) => {
  const w = box(t);
  const from = await started(w, "Slow calendar", "the calendar is slow");
  const other = w.says("phones feel sluggish");
  const into = w.open("Speed on phones", [other]);
  const word = w.says("those two are the same thing");
  await w.work.merge({ ask: from.ask, into, messages: [word], sessionID: "ses_main" });
  assert.deepEqual([w.row(from.ask).merged_into, w.row(from.ask).work_session, w.row(into).work_session], [into, null, from.sid]);
  assert.equal(w.created().length, 1);
  assert.deepEqual(w.copies(from.sid), ["the calendar is slow", "phones feel sluggish"]);
  assert.equal(w.work.askOfSession(from.sid).id, into);
  // what was tied to the merged ask is read through the survivor, and nothing is rewritten
  assert.deepEqual(w.work.family(into), [into, from.ask]);
  assert.equal(w.asks.messagesOf(from.ask).length, 1);
  assert.deepEqual((await w.work.finish({ ask: from.ask, result: "Fast now.", sessionID: from.sid })).ask, into);
  assert.equal(w.sessions.ses_main.inbox.length, 1);
});

test("a merge where both had one: one message to the survivor, the tasks move, and a late result reaches it", async (t) => {
  const w = box(t);
  const from = await started(w, "Slow calendar", "the calendar is slow");
  const into = await started(w, "Speed on phones", "phones feel sluggish");
  w.jobs = [{ id: "job_1", status: "running", parentSessionID: from.sid, childSessionID: "ses_run" }];
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: from.sid });
  w.asks.update(from.ask, { now_text: "Found the cause" });
  const before = w.got(into.sid).length;
  await w.work.merge({ ask: from.ask, into: into.ask, messages: [w.says("same thing")], sessionID: "ses_main" });
  const added = w.got(into.sid).slice(before);
  assert.equal(added.length, 1);
  for (const part of [/Look into: Slow calendar/, /> the calendar is slow/, /Where it stood: Found the cause/]) assert.match(added[0].text, part);
  assert.deepEqual([w.jobs[0].parentSessionID, w.jobs[0].childSessionID], [into.sid, "ses_run"]);
  assert.equal(w.row(from.ask).work_session, from.sid, "the old transcript stays findable");
  await assert.rejects(w.work.finish({ ask: from.ask, result: "Done.", sessionID: from.sid }), /another conversation/);
  // the result arrives where the job now reports, and finishing from there covers the merged ask
  w.jobs[0].status = "done";
  await w.work.finish({ ask: from.ask, result: "Phones are fast now.", sessionID: w.jobs[0].parentSessionID });
  assert.equal(w.row(into.ask).state, "done");
  assert.equal(w.sessions.ses_main.inbox[0].metadata.askDone.ask, into.ask);
});

test("a split opens a new line at the message, keeps runs where they were and tells the old conversation what left", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w, "Slow calendar", "the calendar is slow");
  const more = w.says("and add exports of orders");
  await w.work.tell({ ask, messages: [more], sessionID: "ses_main" });
  w.jobs = [{ id: "job_1", status: "running", parentSessionID: sid }];
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: sid });
  const out = await w.work.split({ ask, title: "Export of orders", messages: [more], sessionID: "ses_main" });
  assert.match(w.texts(sid).at(-1), /now has its own line, "Export of orders"[\s\S]*> and add exports of orders/);
  assert.deepEqual(w.asks.messagesOf(ask).map((m) => m.message_id).length, 1);
  assert.deepEqual(w.asks.linksOfAsk(ask).map((l) => l.ref), ["job_1"]);
  assert.equal(w.jobs[0].parentSessionID, sid);
  const next = await w.work.start({ ask: out.ask, brief: "Add exports." });
  assert.deepEqual(w.copies(next.sessionId), ["and add exports of orders"]);
  await assert.rejects(w.work.split({ ask, title: "Other", messages: [more], words: "never said", sessionID: "ses_main" }), /words aren't/);
});

test("a run, card or item from a working conversation belongs to its ask first, through a handoff, whatever it names", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w);
  const other = w.open("Export of orders", [w.says("add exports")]);
  w.handoff(sid, "ses_work2");
  for (const kind of ["run", "item", "card"]) {
    assert.deepEqual(await w.engine.link({ kind, ref: `${kind}_1`, fromSession: "ses_work2", named: other }), { ask, how: "work" }, kind);
  }
  // from the main conversation a named ask still counts, and nothing is taken from the reply, even one that names a single ask
  w.reply = [{ id: "msg_reply", type: "assistant", time: { created: 0 } }];
  w.asks.save("ask:reply:ses_main:msg_reply", "", [other]);
  assert.deepEqual(await w.engine.link({ kind: "run", ref: "run_2", fromSession: "ses_main", named: other }), { ask: other, how: "named" });
  assert.deepEqual(await w.engine.link({ kind: "run", ref: "run_3", fromSession: "ses_main" }), { ask: null, how: "none" });
  assert.equal(w.events.at(-1).kind, "asks.changed");
});

test("work that starts in a finished line's conversation reopens it", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w);
  await w.work.finish({ ask, result: "It is fast now.", sessionID: sid });
  await w.engine.link({ kind: "run", ref: "job_9", fromSession: sid });
  assert.equal(w.row(ask).state, "open");
});

test("an idle working conversation is woken once after two hours, and the main one never", async (t) => {
  const w = box(t);
  const { ask, sid } = await started(w);
  const count = () => w.got(sid).length;
  const before = count();
  await w.later(HOUR);
  assert.equal(count(), before);
  w.jobs = [{ id: "job_1", status: "running", parentSessionID: sid }];
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: sid });
  await w.later(5 * HOUR);
  assert.equal(count(), before, "a live run");
  w.jobs[0] = { ...w.jobs[0], status: "done", finishedAt: w.clock };
  w.cards.card_1 = { state: "open" };
  await w.engine.link({ kind: "card", ref: "card_1", fromSession: sid });
  await w.later(5 * HOUR);
  assert.equal(count(), before, "a waiting question");
  w.cards.card_1.state = "answered";
  await w.later(1);
  assert.equal(count(), before + 1);
  assert.match(w.texts(sid).at(-1), /Nothing has moved/);
  await w.later(5 * HOUR);
  assert.equal(count(), before + 1, "once");
  assert.equal(w.got("ses_main").filter((r) => !r.byUser).length, 0);
  assert.deepEqual(await w.work.workSessions(), [sid]);
  assert.equal(w.row(ask).state, "open");
});

test("merging two lines with conversations passes on what was written inside the merged one", async (t) => {
  const w = box(t);
  const from = await started(w, "Slow calendar", "the calendar is slow");
  const into = await started(w, "Phone app", "the phone app is slow");
  const inside = w.says("only in the month view", from.sid);
  w.asks.decide(inside, from.ask, from.sid, "inside");
  const why = w.says("those are the same thing");
  await w.work.merge({ ask: from.ask, into: into.ask, messages: [why], sessionID: "ses_main" });
  assert.match(w.texts(into.sid).at(-1), /> only in the month view/);
});

test("a file removed while its message waits is asked for again, and what waits behind it still arrives", async (t) => {
  const w = box(t);
  const gone = upload(t, "old.png");
  const kept = upload(t, "new.png");
  const message = w.says("the calendar looks like this", "ses_main", { files: [gone.file, kept.file] });
  const ask = w.open("Slow calendar", [message]);
  w.refused.add("send");
  const out = await w.work.start({ ask, brief: "Look." });
  assert.equal(out.delivered, false);
  await w.work.tell({ ask, messages: [w.says("and on tablets too")], sessionID: "ses_main" });
  rmSync(gone.path);
  w.refused.clear();
  await w.later(60_000);
  const [, first, next] = w.got(out.sessionId);
  assert.equal(first.text, "the calendar looks like this\n\n[Not copied, ask the user for it again: old.png]");
  assert.deepEqual(first.files.map((f) => f.source.uri), [`file://${kept.path}`]);
  assert.equal(next.text, "and on tablets too");
});
