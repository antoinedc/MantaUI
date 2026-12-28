import { test } from "node:test";
import assert from "node:assert/strict";
import { createCommandCorrelator, createOriginStore } from "../commandOrigins.mjs";
import { USER_COMMAND_REF, createUserStarted } from "../chatCommandRules.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { planOf } from "../work/queryPlan.mjs";
import { createAsksEngine, createSessionFacts } from "./engine.mjs";
import { createAsksRoute } from "./routes.mjs";
import { ASK_SQL } from "./store.mjs";
import { NOW_MAX, TITLE_MAX, subLine, textProblem } from "./text.mjs";
import { askStores } from "../fixtures/askStores.mjs";

const PROJECT = "acme-shop";

/** A box with the real request store and origin record; the transcripts, runs and cards are made up. */
function box(t, { trial = [PROJECT], facts = {} } = {}) {
  const { store, origins } = askStores(t, "asks-");
  const w = { trial, clock: Date.now(), sessions: {}, runs: [], cards: {}, links: {}, reads: [], runsBroken: false, warnings: [] };
  const timers = [];
  const correlator = createCommandCorrelator({ origins: createOriginStore(), setTimer: (fn) => timers.push(fn) });
  let n = 0;
  const log = (sid) => (w.sessions[sid] ??= []);
  const push = (sid, record) => { log(sid).push({ time: { created: ++w.clock }, ...record }); return record; };
  const make = () => createAsksEngine({
    handle: store.trackerHandle(),
    configGet: async () => ({ asks: { trialProjects: w.trial } }),
    facts: async (sid) => facts[sid] ?? { led: true, project: PROJECT, own: false },
    listMessages: async (sid) => log(sid).filter((r) => r.type === "assistant").map((r) => ({
      info: { id: r.id, role: "assistant" },
      parts: r.calls.map((c) => ({ type: "tool", tool: "ask", callID: c.callID, state: { status: c.status, input: { ops: c.ops } } })),
    })),
    timeline: async (sid, opts) => {
      if (w.timelineBroken) throw new Error("no transcript");
      w.reads.push({ sid, ...opts });
      const rows = log(sid).filter((r) => !opts.type || r.type === opts.type);
      return rows.slice(-(opts.limit ?? 200) * (opts.maxPages ?? 1));
    },
    userStarted: createUserStarted({ promptOrigins: origins, correlator }),
    commandOf: (id) => correlator.originOf(id),
    thread: (sid) => createThreadResolver({ records: {}, links: w.links })(sid),
    runs: async () => { if (w.runsBroken) throw new Error("disk gone"); return w.runs; },
    card: async (id) => w.cards[id] ?? null,
    now: () => ++w.clock,
    warn: (...a) => w.warnings.push(a.join(" ")),
  });
  w.engine = make();
  w.restart = () => (w.engine = make());
  w.handle = store.trackerHandle();
  w.rows = (sql, ...args) => w.handle.all(sql, ...args);
  /** A message the box took from the user. */
  w.says = (text, sid = "ses_lead", origin = "user") => {
    const id = `msg_${++n}`;
    origins.record({ messageID: id, sessionID: sid, origin });
    push(sid, { id, type: "user", text });
    return id;
  };
  /** A slash command the user typed: the box learns its message once OpenCode has made it from the template. */
  w.command = (name, args, expanded, sid = "ses_lead") => {
    const id = `msg_${++n}`;
    const win = correlator.openWindow(sid, { name, arguments: args, userTyped: true });
    correlator.observeEnqueued(sid, id, "user");
    win.finish({ ok: true });
    timers.shift()();
    push(sid, { id, type: "user", text: expanded });
    return id;
  };
  /** A skill typed as a slash command: a prompt of its own, recorded as the box records it. */
  w.skill = (text, sid = "ses_lead") => {
    const id = `msg_${++n}`;
    origins.record({ messageID: id, sessionID: sid, origin: "unknown", sourceRef: USER_COMMAND_REF });
    push(sid, { id, type: "user", text });
    return id;
  };
  /** A handoff replaced `from` with `to`. */
  w.handoff = (from, to) => { w.links[from] = { replacedBy: to }; w.links[to] = { replaces: from }; };
  /** A new step of the reply that launches or asks something, before any `ask` call of it. */
  w.result = (sid = "ses_lead") => push(sid, { id: `msg_${++n}`, type: "synthetic", text: "a result" });
  w.reply = (sid = "ses_lead", finish = "stop") => push(sid, { id: `msg_${++n}`, type: "assistant", finish, calls: [] });
  /** The lead calls `ask` in a new step of its reply; resolves like the route would. */
  w.call = (ops, sid = "ses_lead") => {
    const step = w.reply(sid, "tool-calls");
    const callID = `call_${++n}`;
    step.calls.push({ callID, ops, status: "running" });
    const input = { sessionID: sid, messageID: step.id, callID, ops };
    return Object.assign(w.engine.apply(input), { input, step });
  };
  w.asks = () => w.rows("SELECT id,title,state FROM ask ORDER BY rowid");
  w.messages = () => w.rows("SELECT message_id,ask_id,how FROM ask_message ORDER BY rowid").map((r) => ({ ...r }));
  return w;
}
const open = (title, extra = {}) => ({ op: "open", title, ...extra });
const opened = async (w, title = "Slow calendar on phones") => {
  w.says("the calendar is slow on phones");
  const id = (await w.call([open(title)])).results[0].ask;
  w.reply();
  return id;
};

test("three asks in one message give three lines from one call", async (t) => {
  const w = box(t);
  const message = w.says("fix the calendar, add exports and rename the plan");
  const out = await w.call([open("Slow calendar"), open("Export of orders"), open("New plan name")]);
  assert.deepEqual(out.results.map((r) => [r.title, r.state]), [["Slow calendar", "open"], ["Export of orders", "open"], ["New plan name", "open"]]);
  assert.equal(w.asks().length, 3);
  assert.deepEqual(w.messages().map((m) => [m.message_id, m.how]), Array(3).fill([message, "opened"]));
});

test("open is refused in a reply to a result, a routine or another agent with nothing undecided", async (t) => {
  const w = box(t);
  await opened(w);
  for (const arrive of [() => w.result(), () => w.says("routine run", "ses_lead", "routine"), () => w.says("from a peer", "ses_lead", "peer")]) {
    arrive();
    await assert.rejects(w.call([open("Made up work")]), /only for a message the user wrote/);
    w.reply();
  }
  assert.equal(w.asks().length, 1);
});

test("a reply to a result can open the ask of an earlier message nobody decided", async (t) => {
  const w = box(t);
  await w.engine.start();
  w.says("also add dark mode");
  w.reply();
  w.result();
  await w.call([open("Dark mode")]);
  assert.equal(w.asks().length, 1);
});

test("a message sent while Manta is working is decided too, by the next call", async (t) => {
  const w = box(t);
  const first = w.says("the calendar is slow");
  const id = (await w.call([open("Slow calendar")])).results[0].ask;
  const second = w.says("and please add exports");
  await w.call([open("Export of orders")]);
  assert.equal(w.asks().length, 2);
  assert.deepEqual(w.messages().map((m) => m.message_id), [first, second]);
  w.says("thanks");
  await w.call([{ op: "none" }]);
  assert.equal(w.messages().at(-1).how, "none");
  assert.ok(id);
});

test("a message sent while Manta is working and left undecided is in the next note", async (t) => {
  const w = box(t);
  w.says("the calendar is slow");
  await w.call([open("Slow calendar")]);
  w.says("and please add exports");
  w.reply();
  w.says("how is it going?");
  const note = await w.engine.noteFor("ses_lead");
  assert.match(note, /ask_\w+: Slow calendar/);
  assert.match(note, /and please add exports/);
  assert.doesNotMatch(note, /how is it going/);
});

test("nothing typed before the project was turned on is ever asked about", async (t) => {
  const w = box(t, { trial: [] });
  w.says("an old request");
  w.reply();
  w.trial = [PROJECT];
  await w.engine.start();
  w.result();
  assert.equal(await w.engine.noteFor("ses_lead"), "");
  await assert.rejects(w.call([open("Old request")]), /only for a message the user wrote/);
});

test("with no trial project nothing is written and the chat takes no part", async (t) => {
  const w = box(t, { trial: [] });
  w.says("do something");
  await w.engine.start();
  assert.equal(await w.engine.enabledFor(PROJECT), false);
  assert.equal(await w.engine.noteFor("ses_lead"), "");
  await assert.rejects(w.call([{ op: "none" }]), /aren't recorded/);
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead" });
  await w.engine.cardAnswer({ sessionId: "ses_lead", messageId: "msg_x", cardAnswer: true });
  assert.deepEqual(await w.engine.openLines(PROJECT, 30), []);
  for (const table of ["ask", "ask_message", "ask_link", "ask_event", "request_mutation"]) assert.equal(w.rows(`SELECT * FROM ${table}`).length, 0, table);
});

test("a chat Manta doesn't lead records nothing", async (t) => {
  const w = box(t, { facts: { ses_job: { led: false, project: PROJECT, own: false } } });
  w.says("do it", "ses_job");
  await assert.rejects(w.call([open("Anything")], "ses_job"), /aren't recorded/);
});

test("Manta's own chat names the project, and only a turned-on one", async (t) => {
  const w = box(t, { facts: { ses_manta: { led: true, project: null, own: true } } });
  w.says("the shop needs exports", "ses_manta");
  await assert.rejects(w.call([open("Exports")], "ses_manta"), /Name the project/);
  await assert.rejects(w.call([open("Exports", { project: "other-app" })], "ses_manta"), /aren't recorded for other-app/);
  await w.call([open("Exports", { project: PROJECT })], "ses_manta");
  assert.equal(w.asks().length, 1);
});

test("an answer to a card opens no line, changes no title and takes the card's ask", async (t) => {
  const w = box(t);
  const id = await opened(w);
  w.says("noted");
  await w.call([{ op: "none" }]);
  w.reply();
  await w.engine.link({ kind: "card", ref: "sq_1", fromSession: "ses_other", named: id });
  w.handle.run("UPDATE ask_link SET ask_id=? WHERE ref='sq_1'", id);
  const answer = w.says("Yes, the second one");
  w.cards.sq_1 = { state: "open", delivering: { messageID: answer } };
  await w.engine.cardAnswer({ sessionId: "ses_lead", messageId: answer, cardAnswer: true });
  assert.deepEqual(w.messages().at(-1), { message_id: answer, ask_id: id, how: "card" });
  await assert.rejects(w.call([open("The second one")]), /only for a message the user wrote/);
  await assert.rejects(w.call([{ op: "add", ask: id, title: "Second option" }]), /never changes a title/);
  await w.call([{ op: "add", ask: id, now: "Building it" }]);
  assert.deepEqual(w.asks().map((a) => a.title), ["Slow calendar on phones"]);
});

test("add reopens a finished ask and keeps every title and state change", async (t) => {
  const w = box(t);
  const id = await opened(w);
  await w.call([{ op: "finish", ask: id, result: "Loads in a second now" }]);
  w.reply();
  w.says("still slow on my phone");
  await w.call([{ op: "add", ask: id, title: "Calendar still slow on phones" }]);
  assert.deepEqual(w.asks().map((a) => ({ ...a })), [{ id, title: "Calendar still slow on phones", state: "open" }]);
  assert.equal(w.rows("SELECT result,ended_at FROM ask")[0].result, null);
  assert.deepEqual(w.rows("SELECT kind,data FROM ask_event ORDER BY rowid").map((e) => [e.kind, JSON.parse(e.data).to]), [
    ["title", "Slow calendar on phones"], ["state", "open"], ["state", "done"], ["title", "Calendar still slow on phones"], ["state", "open"],
  ]);
});

test("finish with a live run is refused with its name; a tracker's run doesn't hold it", async (t) => {
  const w = box(t);
  const id = await opened(w);
  w.runs = [{ id: "job_1", status: "running", name: "speed up the calendar" }];
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: id });
  await assert.rejects(w.call([{ op: "finish", ask: id, result: "done" }]), /"speed up the calendar" \(job_1\) is still running/);
  assert.equal(w.asks()[0].state, "open");
  w.runsBroken = true;
  await assert.rejects(w.call([{ op: "finish", ask: id, result: "done" }]), /Couldn't check what is still running/);
  w.runsBroken = false;
  w.runs = [{ id: "job_1", status: "running", name: "upkeep", tracker: {} }];
  await w.call([{ op: "finish", ask: id, result: "done" }]);
  assert.equal(w.asks()[0].state, "done");
});

test("drop needs an ask that is still open, and one refused operation records none of the call", async (t) => {
  const w = box(t);
  const id = await opened(w);
  w.says("forget the calendar, do exports");
  await assert.rejects(w.call([open("Export of orders"), { op: "drop", ask: "ask_missing", reason: "not wanted" }]), /no ask ask_missing/);
  assert.equal(w.asks().length, 1);
  assert.equal(w.messages().length, 1);
  await w.call([{ op: "drop", ask: id, reason: "not wanted" }, { op: "none" }]);
  await assert.rejects(w.call([{ op: "drop", ask: id, reason: "again" }]), /already dropped/);
});

test("list gives the open asks and those ended in the last 7 days, each open one with what is happening", async (t) => {
  const w = box(t);
  const old = await opened(w, "Old one");
  await w.call([{ op: "finish", ask: old, result: "ok" }]);
  w.reply();
  w.clock += 8 * 24 * 60 * 60 * 1000;
  const id = await opened(w, "Exports");
  w.runs = [{ id: "job_1", status: "running" }];
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: id, now: "Writing the export" });
  const rows = async () => (await w.call([{ op: "list" }])).results[0].asks.map((a) => [a.title, a.line]);
  assert.deepEqual(await rows(), [["Exports", "Writing the export"]]);
  w.cards.sq_1 = { state: "open" };
  await w.engine.link({ kind: "card", ref: "sq_1", fromSession: "ses_job", named: id });
  w.handle.run("UPDATE ask_link SET ask_id=? WHERE ref='sq_1'", id);
  assert.deepEqual(await rows(), [["Exports", "Waiting for your answer"]]);
});

test("a repeated call returns the first result, even after it ended and after a restart", async (t) => {
  const w = box(t);
  w.says("add exports");
  const call = w.call([open("Exports")]);
  const first = await call;
  call.step.calls[0].status = "completed";
  w.restart();
  assert.deepEqual(await w.engine.apply(call.input), first);
  assert.equal(w.asks().length, 1);
});

test("two copies of one call at once record it once", async (t) => {
  const w = box(t);
  w.says("add exports");
  const call = w.call([open("Exports")]);
  const [a, b] = await Promise.all([call, w.engine.apply(call.input)]);
  assert.deepEqual(a, b);
  assert.equal(w.asks().length, 1);
});

test("a restart in the middle of a call leaves nothing half written, and the repeat records it once", async (t) => {
  const w = box(t);
  w.says("add exports and dark mode");
  const step = w.reply("ses_lead", "tool-calls");
  const ops = [open("Exports"), open("Dark mode")];
  step.calls.push({ callID: "call_x", ops, status: "running" });
  const input = { sessionID: "ses_lead", messageID: step.id, callID: "call_x", ops };
  // the process dies writing the call's saved result, after both asks were written
  w.handle.run("CREATE TRIGGER die BEFORE INSERT ON request_mutation WHEN NEW.id LIKE 'ask:call:%' BEGIN SELECT RAISE(ABORT, 'killed'); END");
  await assert.rejects(w.engine.apply(input), /killed/);
  assert.equal(w.asks().length, 0);
  w.handle.run("DROP TRIGGER die");
  w.restart();
  await w.engine.apply(input);
  assert.equal(w.asks().length, 2);
});

test("two chats adding to one ask leave one record", async (t) => {
  const w = box(t);
  const id = await opened(w);
  w.says("also on tablets", "ses_a");
  w.says("and on old phones", "ses_b");
  await Promise.all([w.call([{ op: "add", ask: id }], "ses_a"), w.call([{ op: "add", ask: id }], "ses_b")]);
  assert.equal(w.asks().length, 1);
  assert.equal(w.rows("SELECT * FROM ask_message WHERE ask_id=?", id).length, 3);
});

test("a call that isn't the running one is refused", async (t) => {
  const w = box(t);
  w.says("add exports");
  const step = w.reply("ses_lead", "tool-calls");
  await assert.rejects(w.engine.apply({ sessionID: "ses_lead", messageID: step.id, callID: "nope", ops: [open("Exports")] }), /could not be verified/);
});

test("a title or sub-line with anything technical is refused and says why", async (t) => {
  const w = box(t);
  w.says("fix it");
  await assert.rejects(w.call([open("Fix src/server/index.mjs")]), /title was refused: it holds a path/);
  for (const [text, reason] of [
    ["Fix `open`", /backticks/], ["Look at ~/notes", /a path/], ["Merge feat/calendar", /a branch/], ["On asks-hidden-trial-1-of-4", /a branch/],
    ["Revert 9eb0b0c8", /a commit/], ["Close #486", /an item number/], ["Finish item 12", /an item number/], ["x".repeat(61), /over 60/],
  ]) assert.match(textProblem(text, TITLE_MAX), reason, text);
  for (const fine of ["Slow calendar on phones", "Sign-in and/or sign-up, 24/7", "Make exports up-to-date"]) assert.equal(textProblem(fine, TITLE_MAX), null, fine);
  assert.equal(textProblem("x".repeat(90), NOW_MAX), null);
});

test("the box's own sentences", () => {
  const since = new Date(2026, 0, 1, 14, 10).getTime();
  assert.equal(subLine({ question: true, runs: ["running"], since }), "Waiting for your answer");
  assert.equal(subLine({ runs: ["queued"], now: "Building", since }), "Waiting to start");
  assert.equal(subLine({ runs: ["running"], since }), "Working on it");
  assert.equal(subLine({ now: "Building", since }), "Nothing running since 14:10");
});

test("a run takes the ask of the run it continues, unless another is named, then its launcher's, then its item's", async (t) => {
  const w = box(t, { facts: { ses_child: { led: false, project: PROJECT, own: false } } });
  const a = await opened(w, "First");
  const b = await opened(w, "Second");
  w.runs = [{ id: "job_1", status: "done", childSessionID: "ses_child" }];
  const link = (input) => w.engine.link(input);
  assert.deepEqual(await link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: a }), { ask: a, how: "named" });
  assert.deepEqual(await link({ kind: "run", ref: "job_2", fromSession: "ses_lead", continues: "job_1" }), { ask: a, how: "continues" });
  assert.deepEqual(await link({ kind: "run", ref: "job_6", fromSession: "ses_lead", continues: "job_1", named: b }), { ask: b, how: "named" });
  assert.deepEqual(await link({ kind: "run", ref: "job_3", fromSession: "ses_child" }), { ask: a, how: "launcher" });
  assert.deepEqual(await link({ kind: "item", ref: "itm_1", fromSession: "ses_child" }), { ask: a, how: "filer" });
  assert.deepEqual(await link({ kind: "item", ref: "itm_2", fromSession: "ses_lead", item: "itm_1" }), { ask: a, how: "parent" });
  assert.deepEqual(await link({ kind: "run", ref: "job_4", fromSession: "ses_tracker", item: "itm_2" }), { ask: a, how: "item" });
  assert.deepEqual(await link({ kind: "card", ref: "sq_1", fromSession: "ses_child" }), { ask: a, how: "asker" });
  w.reply("ses_lead", "tool-calls"); // a new reply, which names no ask
  assert.deepEqual(await link({ kind: "run", ref: "job_5", fromSession: "ses_lead" }), { ask: null, how: "none" });
  assert.deepEqual(await link({ kind: "run", ref: "job_5", fromSession: "ses_lead", named: b }), { ask: b, how: "named" });
});

test("a card or delivery from the lead takes the ask its reply named, only when there is exactly one", async (t) => {
  const w = box(t);
  const id = await opened(w);
  w.says("go on");
  await w.call([{ op: "add", ask: id }]);
  assert.deepEqual(await w.engine.link({ kind: "delivery", ref: "art_1", fromSession: "ses_lead" }), { ask: id, how: "reply" });
  await w.call([open("Another")]);
  assert.deepEqual(await w.engine.link({ kind: "card", ref: "sq_2", fromSession: "ses_lead" }), { ask: null, how: "none" });
  w.reply();
  w.result();
  w.reply("ses_lead", "tool-calls");
  assert.deepEqual(await w.engine.link({ kind: "card", ref: "sq_3", fromSession: "ses_lead" }), { ask: null, how: "none" });
});

test("link never throws, and a technical sub-line is left out", async (t) => {
  const w = box(t);
  const id = await opened(w);
  const out = await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: id, now: "Editing app.tsx" });
  assert.match(out.nowRefused, /a path/);
  assert.equal(out.ask, id);
  w.handle.run("DROP TABLE ask_link");
  assert.deepEqual(await w.engine.link({ kind: "run", ref: "job_2", fromSession: "ses_lead" }), { ask: null, how: null, error: "Couldn't record which ask this belongs to" });
  assert.equal(w.warnings.length, 1);
});

test("a handoff is given the open asks, at most as many as it says", async (t) => {
  const w = box(t);
  await opened(w, "First");
  await opened(w, "Second");
  const lines = await w.engine.openLines(PROJECT, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^- ask_\w+: Second$/);
});

test("every query starts from an index", (t) => {
  const w = box(t);
  const scans = Object.entries(ASK_SQL).flatMap(([name, sql]) => planOf(w.handle, sql).filter((step) => /^SCAN |TEMP B-TREE/.test(step) && !(name === "recentCards" && /USING (COVERING )?INDEX ask_link_recent/.test(step))).map((step) => `${name}: ${step}`));
  assert.deepEqual(scans, []);
});

test("facts come from the box's own classification and reach, and fail loudly", async () => {
  const facts = (kind, scope) => createSessionFacts({ classifySession: async () => kind, projectScope: async () => scope })("ses");
  assert.deepEqual(await facts("led", { kind: "project", project: PROJECT }), { led: true, project: PROJECT, own: false });
  assert.deepEqual(await facts("not-led", { kind: "all" }), { led: false, project: null, own: true });
  await assert.rejects(facts("unknown", { kind: "all" }), /Couldn't check/);
  await assert.rejects(facts("led", { kind: "unreadable" }), /Couldn't check/);
});

test("POST /api/asks answers the call's result, and a refusal with its sentence", async () => {
  const answers = [];
  const engine = { apply: async (body) => { if (body.bad) throw Object.assign(new Error("boom"), {}); return { ok: true }; } };
  let body = {};
  const route = createAsksRoute({ engine, readJsonBody: async () => body, respondJson: (_res, status, out) => answers.push([status, out.ok, out.error]), warn: () => {} });
  const url = new URL("http://box/api/asks");
  assert.equal(await route({ method: "POST" }, {}, new URL("http://box/api/other")), false);
  await route({ method: "POST" }, {}, url);
  body = { bad: true };
  await route({ method: "POST" }, {}, url);
  assert.deepEqual(answers, [[200, true, undefined], [503, false, "boom"]]);
});

const tied = (w) => w.rows("SELECT m.message_id AS message, a.title FROM ask_message m LEFT JOIN ask a ON a.id=m.ask_id ORDER BY m.rowid").map((r) => [r.message, r.title]);

test("with several messages waiting each operation names its own, by id or by words; unnamed is refused with the list", async (t) => {
  const w = box(t);
  await w.engine.start();
  const first = w.says("the calendar is slow on phones");
  const second = w.says("and please add an export of orders");
  await assert.rejects(w.call([open("Slow calendar"), open("Export of orders")]), (e) => {
    assert.equal(e.code, "which_message");
    assert.ok(e.message.includes(`${first}: "the calendar is slow on phones"`) && e.message.includes(`${second}: "and please add`), e.message);
    return true;
  });
  await assert.rejects(w.call([open("Slow calendar", { messages: ["o"] })]), /fits several messages/);
  await assert.rejects(w.call([open("Slow calendar", { messages: ["dark mode"] })]), /fits no message/);
  await assert.rejects(w.call([{ op: "none" }]), /Several messages are waiting/);
  assert.equal(w.asks().length, 0);
  await w.call([open("Slow calendar", { messages: [first] }), open("Export of orders", { messages: ["Export Of  Orders"] })]);
  assert.deepEqual(tied(w), [[first, "Slow calendar"], [second, "Export of orders"]]);
});

test("three messages and two asks: one message is about both, one about neither", async (t) => {
  const w = box(t);
  await w.engine.start();
  const both = w.says("fix the calendar and the exports");
  const one = w.says("the exports need dates");
  const neither = w.says("thanks for yesterday");
  await w.call([
    open("Slow calendar", { messages: [both] }),
    open("Export of orders", { messages: [both, one] }),
    { op: "none", messages: [neither, one] }, // "not an ask" never overrides a tie
  ]);
  assert.deepEqual(tied(w), [[both, "Slow calendar"], [both, "Export of orders"], [one, "Export of orders"], [neither, null]]);
});

test("a sub-line alone decides nothing, so a request added while Manta works is in the next note", async (t) => {
  const w = box(t);
  await w.engine.start();
  const id = await opened(w);
  w.says("go on");
  await w.call([{ op: "add", ask: id }]);
  const added = w.says("also add an export of orders");
  await w.call([{ op: "now", ask: id, now: "Testing the fix" }]);
  assert.ok(!tied(w).some(([m]) => m === added));
  w.reply();
  w.says("how is it going?");
  assert.ok((await w.engine.noteFor("ses_lead")).includes(`${added}: "also add an export of orders"`));
  await assert.rejects(w.call([{ op: "now", ask: id, now: "Editing app.tsx" }]), /a path/);
});

test("finish and drop tie a message only when it is named", async (t) => {
  const w = box(t);
  await w.engine.start();
  const a = await opened(w, "First");
  const b = await opened(w, "Second");
  const message = w.says("the first one is fine, forget the second");
  await w.call([{ op: "finish", ask: a, result: "ok" }]);
  assert.ok(!tied(w).some(([m]) => m === message));
  await w.call([{ op: "drop", ask: b, reason: "not wanted", messages: [message] }]);
  assert.deepEqual(tied(w).at(-1), [message, "Second"]);
});

test("an ask opened in the same step as its launch and question gets both, whichever is recorded first", async (t) => {
  for (const launchFirst of [true, false]) {
    const w = box(t);
    w.runs = [{ id: "job_1", status: "running", name: "calendar" }];
    w.says("the calendar is slow on phones");
    const step = w.reply("ses_lead", "tool-calls");
    const ops = [open("Slow calendar", { now: "Looking for the cause" })];
    step.calls.push({ callID: "call_a", ops, status: "running" });
    const launch = () => w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: "Slow calendar" });
    const question = () => w.engine.link({ kind: "card", ref: "sq_1", fromSession: "ses_lead" });
    const save = () => w.engine.apply({ sessionID: "ses_lead", messageID: step.id, callID: "call_a", ops });
    let id;
    if (launchFirst) {
      assert.deepEqual(await launch(), { ask: null, how: "waiting" });
      assert.deepEqual(await question(), { ask: null, how: "none" });
      id = (await save()).results[0].ask;
    } else {
      id = (await save()).results[0].ask;
      assert.deepEqual(await launch(), { ask: id, how: "named" });
      assert.deepEqual(await question(), { ask: id, how: "reply" });
    }
    assert.deepEqual(w.rows("SELECT kind,ask_id FROM ask_link ORDER BY kind").map((r) => [r.kind, r.ask_id]), [["card", id], ["run", id]], `launchFirst=${launchFirst}`);
    await assert.rejects(w.call([{ op: "finish", ask: id, result: "done" }]), /job_1\) is still running/);
  }
});

test("a launch and a save that cross each other still end up tied", async (t) => {
  const w = box(t);
  w.says("the calendar is slow on phones");
  const call = w.call([open("Slow calendar")]);
  const [, run, card] = await Promise.all([
    call,
    w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: "Slow calendar" }),
    w.engine.link({ kind: "card", ref: "sq_1", fromSession: "ses_lead" }),
  ]);
  const id = w.asks()[0].id;
  assert.deepEqual(w.rows("SELECT ask_id FROM ask_link").map((r) => r.ask_id), [id, id], JSON.stringify([run, card]));
});

test("a waiting launch keeps its sub-line, and a reply that names two asks fills no card", async (t) => {
  const w = box(t);
  w.says("the calendar is slow and I need exports");
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: "Slow calendar", now: "Looking for the cause" });
  await w.engine.link({ kind: "delivery", ref: "art_1", fromSession: "ses_lead" });
  w.runs = [{ id: "job_1", status: "running" }];
  const out = await w.call([open("Slow calendar"), open("Export of orders")]);
  assert.deepEqual(w.rows("SELECT kind,ask_id,how FROM ask_link ORDER BY kind").map((r) => ({ ...r })), [
    { kind: "delivery", ask_id: "", how: "none" }, { kind: "run", ask_id: out.results[0].ask, how: "named" },
  ]);
  const listed = (await w.call([{ op: "list" }])).results[0].asks.find((a) => a.title === "Slow calendar");
  assert.equal(listed.line, "Looking for the cause");
});

const links = (w) => w.rows("SELECT ref,ask_id,how FROM ask_link ORDER BY ref").map((r) => [r.ref, r.ask_id, r.how]);
const unnamed = (w, kind, ref, extra = {}) => w.engine.link({ kind, ref, fromSession: "ses_lead", ...extra });

test("a run and an item that name no ask take the one ask of their reply, opened after or before them", async (t) => {
  for (const askFirst of [false, true]) {
    const w = box(t);
    w.runs = [{ id: "job_1", status: "running", name: "calendar" }];
    w.says("the calendar is slow on phones");
    w.reply("ses_lead", "tool-calls");
    const made = async () => [await unnamed(w, "run", "job_1", { now: "Looking for the cause" }), await unnamed(w, "item", "itm_1")];
    if (!askFirst) assert.deepEqual(await made(), Array(2).fill({ ask: null, how: "none" }));
    const id = (await w.call([open("Slow calendar")])).results[0].ask;
    if (askFirst) assert.deepEqual(await made(), Array(2).fill({ ask: id, how: "reply" }));
    assert.deepEqual(links(w), [["itm_1", id, "reply"], ["job_1", id, "reply"]], `askFirst=${askFirst}`);
    assert.equal((await w.call([{ op: "list" }])).results[0].asks[0].line, "Looking for the cause");
    await assert.rejects(w.call([{ op: "finish", ask: id, result: "done" }]), /job_1\) is still running/);
  }
});

test("a run that names no ask stays untied when its reply names two, ended the only one, or is an earlier reply", async (t) => {
  const w = box(t);
  const id = await opened(w);
  w.reply("ses_lead", "tool-calls");
  await unnamed(w, "run", "job_1");
  w.reply();
  w.says("add exports and rename the plan");
  await unnamed(w, "run", "job_2");
  await w.call([open("Export of orders"), open("New plan name")]);
  w.reply();
  w.says("the calendar is fine now");
  await unnamed(w, "run", "job_3");
  await w.call([{ op: "finish", ask: id, result: "It opens at once", messages: ["calendar is fine"] }]);
  await unnamed(w, "run", "job_4");
  assert.deepEqual(links(w), ["job_1", "job_2", "job_3", "job_4"].map((ref) => [ref, "", "none"]));
});

test("a run linked again after a restart never takes the ask of a later reply", async (t) => {
  const w = box(t);
  const id = await opened(w);
  w.result();
  w.reply("ses_lead", "tool-calls");
  const at = w.clock;
  await unnamed(w, "run", "job_1", { at }); // recorded, untied
  w.reply();
  w.says("still slow");
  await w.call([{ op: "add", ask: id }]);
  for (const ref of ["job_1", "job_2"]) assert.deepEqual(await unnamed(w, "run", ref, { at }), { ask: null, how: "none" }, ref); // job_2: never recorded before
  await w.call([{ op: "now", ask: id, now: "Looking for the cause" }]);
  assert.deepEqual(links(w), [["job_1", "", "none"], ["job_2", "", "none"]]);
});

test("a run that names no ask is still recorded when the conversation can't be read", async (t) => {
  const w = box(t);
  w.timelineBroken = true;
  assert.deepEqual(await unnamed(w, "run", "job_1"), { ask: null, how: "none" });
  assert.deepEqual(links(w), [["job_1", "", "none"]]);
});

test("every sub-line change is kept with its run, a new run without one clears it, and idle counts from the run's end", async (t) => {
  const w = box(t);
  w.says("the calendar is slow");
  const id = (await w.call([open("Slow calendar", { now: "Looking for the cause" })])).results[0].ask;
  const line = async () => (await w.call([{ op: "list" }])).results[0].asks[0].line;
  w.runs = [{ id: "job_1", status: "running" }];
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: id, now: "Building the fix" });
  assert.equal(await line(), "Building the fix");
  await w.call([{ op: "now", ask: id, now: "Testing the fix" }]);
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: id }); // a repair of the same run changes nothing
  assert.equal(await line(), "Testing the fix");
  const ended = w.clock + 90 * 60 * 1000;
  w.runs = [{ id: "job_1", status: "done", finishedAt: ended }, { id: "job_2", status: "running" }];
  w.reply();
  w.reply("ses_lead", "tool-calls"); // a later reply
  await w.engine.link({ kind: "run", ref: "job_2", fromSession: "ses_lead", named: id });
  assert.equal(await line(), "Working on it");
  w.runs[1] = { id: "job_2", status: "done", finishedAt: ended };
  assert.equal(await line(), subLine({ since: ended }));
  assert.deepEqual(w.rows("SELECT data FROM ask_event WHERE kind='now' ORDER BY rowid").map((e) => JSON.parse(e.data)), [
    { to: "Looking for the cause" }, { to: "Building the fix", run: "job_1" }, { to: "Testing the fix" }, { to: "", run: "job_2" },
  ]);
});

test("a request typed as a slash command or a skill opens an ask, and the note shows it as typed", async (t) => {
  for (const send of [(w) => w.command("review", "the checkout page", "You are a reviewer. Look at it carefully."), (w) => w.skill("/review the checkout page")]) {
    const w = box(t);
    await w.engine.start();
    const message = send(w);
    w.reply();
    w.says("and?");
    assert.ok((await w.engine.noteFor("ses_lead")).includes(`${message}: "/review the checkout page"`));
    await w.call([open("Checkout page review", { messages: [message] })]);
    assert.equal(tied(w)[0][0], message);
  }
});

test("a message left undecided before a handoff is in the next note and can be decided there", async (t) => {
  const w = box(t);
  await w.engine.start();
  w.says("older still", "ses_first");
  const message = w.says("also add dark mode", "ses_old");
  w.reply("ses_old");
  w.handoff("ses_first", "ses_old");
  w.handoff("ses_old", "ses_new");
  const note = await w.engine.noteFor("ses_new");
  assert.ok(note.includes(`${message}: "also add dark mode"`), note);
  assert.ok(!note.includes("older still"), "only the conversation just before");
  w.result("ses_new");
  await w.call([open("Dark mode")], "ses_new");
  assert.deepEqual(w.rows("SELECT message_id,session_id FROM ask_message").map((r) => ({ ...r })), [{ message_id: message, session_id: "ses_old" }]);
});

test("the note reads one page of the user's messages and one small newest page", async (t) => {
  const w = box(t);
  w.says("fix it");
  await w.engine.noteFor("ses_lead");
  assert.deepEqual(w.reads, [{ sid: "ses_lead", maxPages: 1, limit: 20 }, { sid: "ses_lead", type: "user", maxPages: 1 }]);
});

test("the ask tool is offered to a led chat of a trial project and to Manta's own chat, and fails when that can't be told", async (t) => {
  const facts = { ses_job: { led: false, project: PROJECT, own: false }, ses_other: { led: true, project: "other-app", own: false }, ses_manta: { led: true, project: null, own: true } };
  const w = box(t, { facts });
  assert.deepEqual(await Promise.all(["ses_lead", "ses_manta", "ses_job", "ses_other"].map((s) => w.engine.offeredTo(s))), [true, true, false, false]);
  w.trial = [];
  assert.equal(await w.engine.offeredTo("ses_manta"), false);
  w.trial = [PROJECT];
  Object.defineProperty(facts, "ses_lost", { get: () => { throw new Error("can't tell"); } });
  await assert.rejects(w.engine.offeredTo("ses_lost"), /can't tell/);
});

test("GET /api/asks/note answers the note's text, and an error when it can't be built", async () => {
  const answers = [];
  const engine = { noteFor: async (sid) => { if (sid === "ses_bad") throw new Error("boom"); return `note of ${sid}`; } };
  const route = createAsksRoute({ engine, readJsonBody: async () => ({}), respondJson: (_res, status, out) => answers.push([status, out]), warn: () => {} });
  const get = (query, method = "GET") => route({ method }, {}, new URL(`http://box/api/asks/note${query}`));
  assert.equal(await get("?sessionID=ses_lead"), true);
  await get("?sessionID=ses_bad");
  await get("");
  await get("?sessionID=ses_lead", "POST");
  assert.deepEqual(answers, [[200, { text: "note of ses_lead" }], [503, { error: "boom" }], [400, { error: "sessionID is required" }], [405, { error: "method not allowed" }]]);
});

test("ordinary names with dots and slashes are accepted; files, paths and branches are still refused", () => {
  for (const fine of ["Upgrade to Node.js 24", "Next.js speed", "State-of-the-art search", "Docs/help page wording", "CSV/PDF/Excel export"]) {
    assert.equal(textProblem(fine, TITLE_MAX), null, fine);
  }
  for (const technical of ["app.tsx", "App.tsx", "package.json", "src/server/index.mjs", "feat/calendar", "asks-hidden-trial-1-of-4", "src/server/asks", "fix-calendar-sync-bug"]) {
    assert.ok(textProblem(`Look at ${technical}`, TITLE_MAX), technical);
  }
});

test("the sub-line history holds each value once, when it changed", async (t) => {
  const w = box(t);
  w.says("the calendar is slow");
  const id = (await w.call([open("Slow calendar", { now: "Looking for the cause" })])).results[0].ask;
  const history = () => w.rows("SELECT data,at FROM ask_event WHERE kind='now' ORDER BY rowid");
  const [first] = history();
  await w.call([{ op: "now", ask: id, now: "Looking for the cause" }]);
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: id, now: "Looking for the cause" });
  assert.deepEqual(history(), [first]);
  await w.call([{ op: "now", ask: id, now: "Testing the fix" }]);
  assert.deepEqual(history().map((e) => JSON.parse(e.data)), [{ to: "Looking for the cause" }, { to: "Testing the fix" }]);
  assert.ok(history()[1].at > first.at);
});

/** An ask saved with a sub-line, its reply still going. */
const savedWithLine = async (t) => {
  const w = box(t);
  w.says("the calendar is slow");
  const id = (await w.call([open("Slow calendar", { now: "Looking for the cause" })])).results[0].ask;
  w.runs = [{ id: "job_1", status: "running" }];
  const launch = (named = id) => w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named });
  return { w, id, launch, line: () => w.rows("SELECT now_text FROM ask")[0].now_text };
};

test("a run without a sub-line keeps one written in the same reply, in the same step or a later one", async (t) => {
  for (const laterStep of [false, true]) {
    const { w, launch, line } = await savedWithLine(t);
    if (laterStep) w.reply("ses_lead", "tool-calls");
    await launch();
    assert.equal(line(), "Looking for the cause", `laterStep=${laterStep}`);
  }
});

test("saying the same sub-line again in a later reply keeps it for that reply's run", async (t) => {
  const { w, id, launch, line } = await savedWithLine(t);
  w.reply();
  await w.call([{ op: "now", ask: id, now: "Looking for the cause" }]);
  await launch();
  assert.equal(line(), "Looking for the cause");
});

test("a run without a sub-line in a later reply clears the old one", async (t) => {
  const { w, launch, line } = await savedWithLine(t);
  w.reply();
  w.says("go on");
  w.reply("ses_lead", "tool-calls");
  await launch();
  assert.equal(line(), null);
});

test("a run is still tied to its ask when the conversation can't be read", async (t) => {
  const { w, id, launch, line } = await savedWithLine(t);
  w.timelineBroken = true;
  assert.deepEqual(await launch(), { ask: id, how: "named" });
  assert.equal(line(), null);
  assert.equal(w.warnings.length, 1);
});

test("a run names its ask by title whatever the capitals, saved before or after it", async (t) => {
  const { id, launch } = await savedWithLine(t);
  assert.deepEqual(await launch("slow CALENDAR"), { ask: id, how: "named" });
  const w = box(t);
  w.says("add exports");
  await w.engine.link({ kind: "run", ref: "job_1", fromSession: "ses_lead", named: "export OF orders" });
  const ask = (await w.call([open("Export of orders")])).results[0].ask;
  assert.deepEqual(w.rows("SELECT ask_id FROM ask_link").map((r) => r.ask_id), [ask]);
});

test("a run recorded before its ask is renamed follows the same rule", async (t) => {
  for (const laterReply of [false, true]) {
    const { w, id, launch, line } = await savedWithLine(t);
    if (laterReply) {
      w.reply();
      w.says("go on");
      w.reply("ses_lead", "tool-calls");
    }
    await launch("Faster calendar");
    await w.call([{ op: "add", ask: id, title: "Faster calendar" }]);
    assert.equal(line(), laterReply ? null : "Looking for the cause", `laterReply=${laterReply}`);
  }
});
