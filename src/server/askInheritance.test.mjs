// Every run, item, card and delivery of an ask carries it (spec 2026-12-26-asks §2.4, criteria 6 and 7), through the server calls the
// tools make, against the real ask record. Sessions, runs and git are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAsksEngine } from "./asks/engine.mjs";
import { createUserStarted } from "./chatCommandRules.mjs";
import { createTrackerEngine } from "./tracker/engine.mjs";
import { createTrackerRoute } from "./tracker/routes.mjs";
import { createTaskQuestions } from "./taskQuestions.mjs";
import { createDeliverables } from "./requests/deliverables.mjs";
import { composeHandoffText, factGroups } from "./handoff/text.mjs";
import { adoptSubagentJob, continueJob, logIdleAsks, repointJobSessions, startJob, steerOwnedJob, sweepDelegateJobs } from "./delegate.mjs";
import { roundWorld, DEFAULT_MODEL, PARENT, REPO } from "./fixtures/delegateRoundWorld.mjs";
import { askStores } from "./fixtures/askStores.mjs";

const PROJECT = "acme-shop";
const tracker = { itemId: "itm_x", labelId: "lbl_1", label: "build", round: 1, dispatchId: "dsp_1", project: PROJECT };

/** The real ask record and request store; the lead chat has one reply in which it opened `ask`. */
async function world(t, { trial = [PROJECT] } = {}) {
  const { dir, store, origins } = askStores(t, "ask-inherit-");
  const w = { dir, store, trial, broken: false, warnings: [], timeline: [], cards: {} };
  const rows = roundWorld({}, { jobs: [] });
  Object.assign(w, { rows, jobs: rows.jobs });
  let clock = Date.now();
  const handle = () => {
    const h = store.trackerHandle();
    const guard = (fn) => (...a) => { if (w.broken) throw new Error("disk gone"); return fn(...a); };
    return { get: guard(h.get), all: guard(h.all), run: guard(h.run), tx: guard(h.tx) };
  };
  w.asks = createAsksEngine({
    handle: handle(),
    configGet: async () => ({ asks: { trialProjects: w.trial } }),
    facts: async () => ({ led: true, project: PROJECT, own: false }),
    listMessages: async () => w.timeline.filter((r) => r.type === "assistant").map((r) => ({ info: { id: r.id, role: "assistant" }, parts: r.parts })),
    timeline: async (sid, opts) => (sid === PARENT ? w.timeline.filter((r) => !opts.type || r.type === opts.type) : []),
    userStarted: createUserStarted({ promptOrigins: origins, correlator: { isUserCommand: () => false } }),
    commandOf: () => null,
    thread: (sid) => ({ parts: [{ sessionId: sid }] }),
    runs: async () => w.jobs,
    card: async (id) => w.cards[id] ?? null,
    now: () => ++clock,
    warn: (...a) => w.warnings.push(a.join(" ")),
  });
  w.deps = {
    ...rows.deps,
    moveSession: async () => {},
    createChildSession: async ({ id }) => (rows.sessions.set(id, { id, directory: REPO }), { id }),
    listActiveIds: async () => [],
    now: () => clock,
    listModels: async () => [],
    linkAsk: (input) => w.asks.link(input),
  };
  /** The lead writes down what the user asked, in the reply it is making. */
  w.open = async (title = "Slow calendar on phones", callID = "call_1", startedAt = clock + 2) => {
    const ops = [{ op: "open", title }];
    origins.record({ messageID: "msg_user", sessionID: PARENT, origin: "user" });
    const input = { sessionID: PARENT, messageID: "msg_reply", callID, ops };
    w.timeline = [
      { id: "msg_user", type: "user", text: "the calendar is slow", time: { created: ++clock } },
      { id: "msg_reply", type: "assistant", finish: "tool-calls", time: { created: startedAt }, parts: [{ type: "tool", tool: "ask", callID, state: { status: "running", input: { ops } } }] },
    ];
    clock = Math.max(clock, startedAt);
    if (trial.length) return (await w.asks.apply(input)).results[0].ask;
    return null;
  };
  w.launch = async (input = {}) => {
    const res = await startJob({ model: DEFAULT_MODEL, prompt: `do ${input.title ?? "it"}`, parentSessionID: PARENT, parentDirectory: REPO, ...input }, w.deps);
    assert.equal(res.ok, true, res.error);
    return res;
  };
  w.finish = (id) => Object.assign(w.jobs.find((j) => j.id === id), { status: "done", finishedAt: clock, completionDelivery: "delivered", cleanedUp: true });
  w.links = (kind) => store.trackerHandle().all("SELECT ref,ask_id,how FROM ask_link WHERE kind=? ORDER BY rowid", kind).map((r) => ({ ...r }));
  w.askOf = (kind, ref) => w.links(kind).find((l) => l.ref === ref)?.ask_id;
  w.nowText = (id) => store.trackerHandle().get("SELECT now_text FROM ask WHERE id=?", id).now_text;
  return w;
}

function trackerEngine(w, projects = [PROJECT]) {
  return createTrackerEngine({
    requestStore: w.store, setup: async () => ({ labels: [], rules: [] }), capabilities: async () => [], autoKick: false, hasSeat: async () => true,
    projectChoices: async () => projects.map((slug) => ({ slug, name: slug })), linkAsk: (input) => w.asks.link(input), log: { warn: () => {} },
  });
}

test("a follow-up round, and one from the chat that took over, carry the ask of the run they carry on", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const first = await w.launch({ askRef: { ask, now: "Looking for what is slow" } });
  assert.equal(first.askNote, undefined);
  assert.equal(w.askOf("run", first.job.id), ask);
  assert.equal(w.nowText(ask), "Looking for what is slow");

  w.finish(first.job.id);
  const second = await continueJob(first.job.id, { prompt: "now fix it", sessionID: PARENT, askRef: { now: "Making it quicker" } }, w.deps);
  assert.equal(second.ok, true, second.error);
  assert.equal(w.askOf("run", second.job.id), ask);
  assert.equal(w.links("run").at(-1).how, "continues");
  assert.equal(w.nowText(ask), "Making it quicker");

  w.finish(second.job.id);
  await repointJobSessions({ fromSessionId: PARENT, toSessionId: "ses_successor" }, w.deps);
  w.rows.sessions.set("ses_successor", { id: "ses_successor", directory: REPO });
  const third = await continueJob(second.job.id, { prompt: "and on Android", sessionID: "ses_successor" }, w.deps);
  assert.equal(third.ok, true, third.error);
  assert.equal(w.askOf("run", third.job.id), ask);
});

test("steering a running job leaves its sub-line and says how to change it", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const run = await w.launch({ askRef: { ask, now: "Looking into it" } });
  const deps = { ...w.deps, sendChildPrompt: async () => {}, listActiveIds: async () => [run.job.childSessionID] };
  const out = await steerOwnedJob(run.job.id, { sessionID: PARENT, prompt: "also Android", now: "Checking Android too" }, deps);
  assert.equal(out.steered, true);
  assert.match(out.askNote, /sub-line was not changed.*op:"now"/);
  assert.equal(w.nowText(ask), "Looking into it");
  w.trial.length = 0;
  assert.deepEqual(await steerOwnedJob(run.job.id, { sessionID: PARENT, prompt: "x", now: "y" }, deps), { ok: true, steered: true });
});

test("a launch with no ask goes through and says so; outside the trial projects nothing is said or kept", async (t) => {
  const w = await world(t);
  const res = await w.launch();
  assert.equal(res.askNote, "This launch is not tied to an ask.");
  assert.equal(res.job.askNote, undefined, "not part of the record a client reads");

  const off = await world(t, { trial: [] });
  await off.open();
  const plain = await off.launch();
  assert.equal(plain.askNote, undefined);
  assert.deepEqual(["askRef", "askNote", "askPending", "askLinked"].filter((k) => k in off.jobs[0]), []);
  assert.deepEqual(off.links("run"), []);
});

test("a launch succeeds when the ask store can't be read or written, and the sweep ties it later", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  w.broken = true;
  const res = await w.launch({ askRef: { ask, now: "Looking into it" } });
  assert.match(res.askNote, /Couldn't record/);
  assert.equal(w.jobs[0].status, "running");
  w.broken = false;
  await sweepDelegateJobs(w.deps, { settle: false });
  assert.equal(w.askOf("run", res.job.id), ask);
  assert.equal(w.jobs[0].askPending, undefined);
  assert.equal(w.jobs[0].askNote, undefined);
});

test("a link that never answers does not hold up the launch", async (t) => {
  const w = await world(t);
  const deps = { ...w.deps, bindTimeoutMs: 20, linkAsk: () => new Promise(() => {}) };
  const res = await startJob({ model: DEFAULT_MODEL, prompt: "do it", parentSessionID: PARENT, parentDirectory: REPO }, deps);
  assert.equal(res.ok, true);
});

test("an item filed by a run and worked on days later still carries the ask", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const run = await w.launch({ askRef: { ask } });
  const engine = trackerEngine(w);
  const route = createTrackerRoute({
    engine,
    bind: async () => ({ caller: { kind: "filer", project: PROJECT, filerKind: "agent", filerId: "dev", jobId: run.job.id } }),
    readJsonBody: async () => ({ sessionID: run.job.childSessionID, messageID: "msg_t", callID: "call_t", title: "Exports are slow too", why: "seen while working on the calendar" }),
    respondJson: (res, status, body) => Object.assign(res, { status, body }),
  });
  const reply = {};
  await route({ method: "POST" }, reply, new URL("http://box/api/tracker/file"));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const itemId = reply.body.item.id;
  assert.equal(w.askOf("item", itemId), ask);

  w.finish(run.job.id);
  const later = await w.launch({ parentSessionID: PARENT, title: "work the item", tracker: { ...tracker, itemId } });
  assert.equal(w.askOf("run", later.job.id), ask);
  assert.equal(w.links("run").at(-1).how, "item");
});

test("a follow-up item takes its parent's ask; an item the box files for a run takes the run's", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const engine = trackerEngine(w);
  const caller = { kind: "lead", project: PROJECT, id: "manta" };
  const from = { sessionID: PARENT };
  const parent = await engine.file(caller, { title: "Calendar", why: "slow", ask }, from);
  const child = await engine.file(caller, { title: "Calendar on tablets", why: "also slow", parent: parent.item.id }, from);
  assert.equal(w.askOf("item", child.item.id), ask);
  assert.equal(w.links("item").at(-1).how, "parent");

  w.deps.bindRun = async () => ({ item: { id: "itm_boxfiled", number: 9, project: PROJECT, how: "filed" } });
  await w.launch({ askRef: { ask } });
  assert.equal(w.askOf("item", "itm_boxfiled"), ask);
});

test("every card is tied: a chat's to the ask its reply names, a task's and its subagent's to the run's", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const run = await w.launch({ askRef: { ask } });
  const questions = createTaskQuestions({
    root: w.dir, delegate: { rootJobOf: (j) => j.rootJobId ?? j.id, addJobMilestone: async () => {}, loadRecords: async () => w.jobs }, oc: { replyQuestion: async () => {} },
    linkAsk: (input) => w.asks.link(input),
  });
  const form = (sessionID, id, q) => ({ id, sessionID, fields: [{ key: "a", title: q, description: q, type: "string", custom: true }] });
  const chat = await questions.captureSession(form(PARENT, "frm_1", "Which calendar?"), { kind: "chat", parentSessionID: PARENT, project: PROJECT });
  const task = await questions.capture(form(run.job.childSessionID, "frm_2", "Which phone?"), w.jobs[0]);
  const sub = await questions.capture(form("ses_sub", "frm_3", "Which day?"), w.jobs[0], { subagent: { title: "look" } });
  const box = await questions.raise({ sessionID: PARENT, project: PROJECT, question: "Merge?", options: [{ label: "Yes" }], box: { kind: "merge", pr: 1 } });
  for (const card of [chat, task, sub, box]) assert.equal(w.askOf("card", card.id), ask);
});

test("a card is still put up when the ask store is down", async (t) => {
  const w = await world(t);
  const questions = createTaskQuestions({
    root: w.dir, delegate: { addJobMilestone: async () => {} }, oc: { replyQuestion: async () => {} },
    linkAsk: async () => { throw new Error("disk gone"); }, log: { warn: () => {} },
  });
  const out = await questions.captureSession({ id: "frm_1", sessionID: PARENT, fields: [{ key: "a", title: "Which one?", description: "Which one?", type: "string", custom: true }] }, { kind: "chat", parentSessionID: PARENT });
  assert.equal(out.captured, true);
});

test("a delivery carries the ask of the run that made it, and is captured when the ask store is down", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const run = await w.launch({ askRef: { ask } });
  const path = join(w.dir, "table.csv");
  writeFileSync(path, "a,b");
  let down = false;
  const store = createDeliverables({
    root: join(w.dir, "receipts"), warn: () => {},
    onCaptured: (r) => { if (down) throw new Error("disk gone"); return w.asks.link({ kind: "delivery", ref: r.id, fromSession: r.producer.sessionId }); },
  });
  t.after(() => store.close());
  const producer = { sessionId: run.job.childSessionID, messageId: "msg_d", callId: "call_d" };
  const receipt = await store.capture({ tool: "send_file", input: { path }, filePath: path, producer });
  assert.equal(w.askOf("delivery", receipt.id), ask);
  down = true;
  const second = await store.capture({ tool: "send_file", input: { path }, filePath: path, producer: { ...producer, callId: "call_e" } });
  assert.equal(second.state, "captured");
});

test("a handoff carries the open asks even when everything else is cut", () => {
  const groups = factGroups({ userRequests: ["x".repeat(20_000)], openAsks: ["- ask_1: Slow calendar on phones"] });
  const { text } = composeHandoffText({ body: "body ".repeat(20_000), ...groups });
  assert.match(text, /open asks of this project/);
  assert.match(text, /ask_1: Slow calendar on phones/);
});

test("an ask quiet for two hours with nothing running, no card and no timer is logged once", async () => {
  const HOUR = 3_600_000;
  const ask = (id) => ({ id, project_slug: PROJECT, updated_at: 0 });
  const links = { ask_run: [{ kind: "run", ref: "r1", at: 0 }], ask_card: [{ kind: "card", ref: "c1", at: 0 }], ask_recent: [{ kind: "run", ref: "r2", at: 0 }] };
  const lines = [];
  const args = {
    openAsks: () => ["ask_quiet", "ask_run", "ask_card", "ask_recent", "ask_timer"].map(ask),
    linksOf: (id) => links[id] ?? [],
    loadRecords: async () => [{ id: "r1", status: "running" }, { id: "r2", status: "done", finishedAt: 2 * HOUR }],
    card: async () => ({ state: "open" }),
    hasTimer: async (a) => a.id === "ask_timer",
    logged: new Map(), now: () => 3 * HOUR, log: { log: (m) => lines.push(m) },
  };
  await logIdleAsks(args);
  await logIdleAsks(args);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /would have woken the lead: ask_quiet/);
});

test("a launch in the same step as its ask names it by title, is not called untied, and run and filed item get it when it is saved", async (t) => {
  const w = await world(t);
  w.deps.bindRun = async () => ({ item: { id: "itm_boxfiled", number: 9, project: PROJECT, how: "filed" } });
  const res = await w.launch({ askRef: { ask: "Slow calendar on phones", now: "Looking into it" } });
  assert.equal(res.askNote, undefined);
  const ask = await w.open("Slow calendar on phones");
  assert.equal(w.askOf("run", res.job.id), ask);
  assert.equal(w.askOf("item", "itm_boxfiled"), ask);
  assert.equal(w.nowText(ask), "Looking into it");
});

test("a launch before its ask that names none is tied with its filed item once the same reply opens the ask", async (t) => {
  const w = await world(t);
  w.deps.bindRun = async () => ({ item: { id: "itm_boxfiled", number: 9, project: PROJECT, how: "filed" } });
  const startedAt = w.deps.now();
  const res = await w.launch();
  assert.equal(w.askOf("run", res.job.id), "");
  const ask = await w.open("Slow calendar on phones", "call_1", startedAt);
  assert.equal(w.askOf("run", res.job.id), ask);
  assert.equal(w.askOf("item", "itm_boxfiled"), ask);
});

test("the sweep after a restart ties nothing twice and leaves the current sub-line", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  await w.launch({ askRef: { ask, now: "Looking into it" } });
  await w.launch({ title: "second", askRef: { ask, now: "Fixing it" } });
  await sweepDelegateJobs({ ...w.deps, asksSeen: new Set() }, { settle: false });
  assert.equal(w.nowText(ask), "Fixing it");
  assert.equal(w.links("run").length, 2);
});

test("a background helper of a tied run, or of the lead's chat, is not tied: the sub-line stays and nothing is said", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const run = await w.launch({ askRef: { ask, now: "Looking into it" } });
  const helpers = [];
  for (const [i, parent] of [run.job.childSessionID, PARENT].entries()) {
    const id = `ses_helper${i}`;
    w.rows.sessions.set(id, { id, directory: REPO });
    const out = await adoptSubagentJob({ parentSessionID: parent, parentDirectory: REPO, childSessionID: id, name: `helper ${i}` }, w.deps);
    assert.equal(out.ok, true, out.error);
    helpers.push(out.job);
  }
  await sweepDelegateJobs({ ...w.deps, asksSeen: new Set(), listActiveIds: async () => helpers.map((h) => h.childSessionID) }, { settle: false });
  assert.equal(w.nowText(ask), "Looking into it");
  assert.deepEqual(w.links("run").map((l) => l.ref), [run.job.id]);
  assert.deepEqual(w.jobs.filter((j) => j.askNote || j.askPending), []);
});

test("a continued run that names another ask goes to it; naming its own, even once finished, keeps it", async (t) => {
  const w = await world(t);
  const ask = await w.open();
  const other = await w.open("Export is broken", "call_2");
  const first = await w.launch({ askRef: { ask } });
  w.finish(first.job.id);
  const second = await continueJob(first.job.id, { prompt: "the export instead", sessionID: PARENT, askRef: { ask: other } }, w.deps);
  assert.equal(second.ok, true, second.error);
  assert.equal(w.askOf("run", second.job.id), other);

  w.finish(second.job.id);
  w.store.trackerHandle().run("UPDATE ask SET state='done' WHERE id=?", other);
  const third = await continueJob(second.job.id, { prompt: "once more", sessionID: PARENT, askRef: { ask: "export is broken" } }, w.deps);
  assert.equal(third.ok, true, third.error);
  assert.equal(w.askOf("run", third.job.id), other);
});
