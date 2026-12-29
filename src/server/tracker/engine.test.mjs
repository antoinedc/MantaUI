// The tracker engine against a real request store (schema 4 in a temp file). Labels in these tests are neutral on purpose (L1…L5):
// product code carries no label name, so a test that needed a real one would be testing a setup, not the engine. The box's setup and its agents' declarations are fixtures here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { ACTIVE_MS, BUDGET_RETRY_MS, DAY_MS as DAY, HOUR, SORT_DEBOUNCE_MS, UNSORTED_MS, createTrackerEngine, liveJobIds } from "./engine.mjs";
/** Longer than any clock the tracker used to hold on: no amount of waiting is a verdict on a reminder. */
const LONG = 60 * 60_000;
import { parseSetup } from "./setup.mjs";
import { FILING_RULE } from "../../../docs/opencode-plugins-v2/manta/lib/filingRule.mjs";
import { effectivePolicy } from "../autonomy.mjs";
import { createRepeatGate } from "../work/recovery/repeatGate.mjs";

const T0 = 1_800_000_000_000;
const P = "proj-1";
const SETUP = {
  labels: [
    { name: "L1", handlers: ["h1"], next: ["L2", "L3"], oneAtATime: false },
    { name: "L2", handlers: ["h2"], next: ["L3"], oneAtATime: false },
    { name: "L3", handlers: ["h3"], next: [], oneAtATime: true },
    { name: "L4", handlers: ["h4"], next: ["L5", "L3"], oneAtATime: false },
    { name: "L5", handlers: ["manta"], next: [], oneAtATime: false },
  ],
  rules: [{ kind: "code-version", while: "L3", add: "L4" }],
};

/** What the agents of a team declare, from a setup's labels: each default handler says it can `handle <label>` (a label only Manta handles has no declarer). */
function teamFor(setup) {
  const duties = new Map();
  for (const l of setup.labels) for (const slug of l.handlers) if (slug !== "manta") duties.set(slug, [...(duties.get(slug) ?? []), `handle ${l.name}`]);
  return [...duties].map(([slug, d]) => ({ slug, duties: d }));
}

function world(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-tracker-"));
  const setupData = extra.setupData ?? SETUP;
  const path = join(dir, "state.sqlite");
  const w = { now: T0, launches: [], jobs: new Map(), asks: [], askOpts: [], settleAsks: [], settleResult: () => ({ ok: false, code: "budget" }), timers: [], seats: null, launchResult: () => ({ ok: true }), askResult: () => ({ ok: false, code: "budget" }), warnings: [], path };
  const make = (overrides = {}) => {
    const store = createRequestStore({ path, now: () => w.now });
    const engine = createTrackerEngine({
      requestStore: store, setup: async () => setupData, capabilities: async () => teamFor(setupData), now: () => w.now, autoKick: false,
      hasSeat: async (_project, slug) => (w.seats ? w.seats.has(slug) : true),
      ensureTrackerSession: async (project, existing) => existing ?? `ses_tracker_${project}`,
      launch: async (spec) => {
        w.launches.push(spec);
        const out = await w.launchResult(spec);
        if (out?.ok) w.jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "running", tracker: spec.tracker });
        return out;
      },
      jobById: async (id) => w.jobs.get(id) ?? null,
      // the settle check's own call is kept apart: a test that counts the sorter's and chaser's calls never sees it
      ask: async (prompt, opts) => { if (opts?.kind === "settle") { w.settleAsks.push(prompt); return w.settleResult(prompt); } w.asks.push(prompt); w.askOpts.push(opts); return w.askResult(prompt); },
      setTimer: (fn, ms) => { w.timers.push(ms); return { unref() {} }; }, clearTimer: () => {},
      log: { warn: (m) => w.warnings.push(m) },
      projectChoices: async () => [{ slug: P, name: "Proj" }], // the box lists the world's own project (a placement or a move names projects it knows)
      ...extra, ...overrides,
    });
    return { store, engine };
  };
  const first = make();
  w.store = first.store; w.engine = first.engine; w.make = make;
  t.after(() => { w.engine.stop(); w.store.close(); rmSync(dir, { recursive: true, force: true }); });
  w.restart = (overrides) => { w.engine.stop(); w.store.close(); const next = make(overrides); w.store = next.store; w.engine = next.engine; return next.engine; };
  return w;
}

const you = { kind: "you", id: "user", project: P };
/** The items a sorter's or chaser's prompt asks it to decide (its other open items are only named). */
const toDecide = (prompt) => /\nItems:\n(.*)/.exec(prompt)?.[1] ?? "";
const filer = (id, extra = {}) => ({ kind: "filer", project: P, filerKind: "agent", filerId: id, capKey: id, jobId: `job-of-${id}`, ...extra });
const routine = (runId, routineId = "routine-1") => ({ kind: "filer", project: P, filerKind: "routine", filerId: routineId, capKey: runId, runId });
const dutyOf = (itemId, labelId) => ({ kind: "duty", project: P, itemId, labelId, id: "h1", jobId: "j", filerKind: "agent", filerId: "h1", capKey: "h1-root" });
const idOf = async (w, title = "Something is wrong", caller = you) => (await w.engine.file(caller, { title, why: "because" })).item.id;
const labelId = (w, name) => w.store.trackerHandle().get("SELECT id FROM label WHERE project_slug=? AND name=?", P, name).id;
const events = (w, id, kind) => w.store.trackerHandle().all("SELECT * FROM item_event WHERE item_id=?" + (kind ? " AND kind=?" : ""), ...(kind ? [id, kind] : [id]));
const sql = (w, text, ...args) => w.store.trackerHandle().get(text, ...args);
const rejects = (promise, code, message) => assert.rejects(Promise.resolve(promise), (e) => { assert.equal(e.code, code); if (message) assert.match(e.message, message); return true; });
/** An item with a build-label open whose task has started (the first launch is `w.launches[0]`). */
async function itemBuilding(t, extra) {
  const w = world(t, extra);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  return { w, id };
}
/** Items at normal priority with a step open whose task has started, then a day and a bit on with no progress: due for the chaser. */
async function stallItems(w, ids) {
  for (const id of ids) { await w.engine.set(you, { item: id, priority: "normal" }); await w.engine.label(you, { item: id, add: ["L1"], note: "n" }); }
  await w.engine.dispatchDue();
  w.now += ACTIVE_MS + 1;
}
/** A world whose setup also has L6, a second one-at-a-time label, and one item. */
async function worldWithSecondFlagged(t) {
  const w = world(t, { setupData: { ...SETUP, labels: [...SETUP.labels, { name: "L6", handlers: ["h6"], next: [], oneAtATime: true }] } });
  return { w, id: await idOf(w) };
}
/** A world whose lead says to ask for the step only Manta handles, with an item at that step ("waiting on your OK"). */
async function itemWaitingOnOk(t) {
  const w = world(t, { mantaDecision: async () => "ask", postToManta: async () => ({ ok: true }) });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L5"], note: "ready" });
  return { w, id };
}
const endJob = (w, spec, patch = {}) => ({ id: spec.ids.jobId, status: "done", tracker: spec.tracker, ...patch });
/** The caller of a late `tracker_label`: the session of a handler whose job already ended (what the box's caller binding returns for it). */
const lateOf = (spec, patch = {}) => ({ kind: "duty", late: true, project: P, itemId: spec.itemId, labelId: spec.label.id, round: spec.round, id: spec.handler, jobId: spec.ids.jobId, filerKind: "agent", filerId: spec.handler, capKey: "root", ...patch });
/**
 * A world whose handler of L2 (next: L3) has started on a new item. `nudges` records every send of the follow-up turn; a send that works puts its
 * message into the session (`inSession`), as OpenCode would; `failSends` makes the next sends fail; `working` is a boolean or `(sessionId) => boolean`.
 */
async function itemHandled(t, { working = false, ...extra } = {}) {
  const state = { nudges: [], inSession: new Set(), failSends: 0, working, workingAsked: [], report: "Verdict: approve, tests pass.", reads: { working: null, state: null } };
  const w = world(t, {
    nudge: async (n) => {
      state.nudges.push(n);
      if (state.refuse) throw state.refuse;
      if (state.failSends > 0) { state.failSends -= 1; throw new Error("opencode is down"); }
      state.inSession.add(n.messageId);
    },
    // "answered" = the follow-up's own turn has produced its completed reply (`state.answered`); "found" = in the session, no completed reply yet
    nudgeState: async (n) => { if (state.reads.state) throw state.reads.state; return !state.inSession.has(n.messageId) ? "missing" : state.answered ? "answered" : "found"; },
    sessionWorking: async (n) => {
      state.workingAsked.push(n.sessionId);
      if (state.reads.working) throw state.reads.working;
      return typeof state.working === "function" ? state.working(n.sessionId) : state.working;
    },
    lastReport: async (n) => { state.reportAsked = n.sessionId; return state.report; },
    ...extra,
  });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "n" });
  await w.engine.dispatchDue();
  return { w, id, spec: w.launches[0], state };
}

test("filing stores an open item with no priority, keeps suggestions apart, writes a created event and makes sorting due", async (t) => {
  const w = world(t);
  const r = await w.engine.file(filer("a"), { title: "Fix the table", why: "it is wrong", suggestLabels: ["L2"], suggestPriority: "high" });
  assert.equal(r.deduped, false);
  assert.deepEqual({ state: r.item.state, priority: r.item.priority, number: r.item.number, labels: r.item.labels }, { state: "open", priority: null, number: 1, labels: [] });
  assert.deepEqual(r.item.suggested, { labels: ["L2"], priority: "high" });
  assert.equal(events(w, r.item.id, "created").length, 1);
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", r.item.id).sort_due_at, "the sort batch is due");
  assert.equal(w.engine.deadlineOf(r.item.id), T0 + UNSORTED_MS, "an unsorted item has 48 hours");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM label WHERE project_slug=?", P).n, 5, "the project was configured at its first item from the setup and the agents' declarations");
});

test("an item filed with no project is stored unplaced and is placed by the user's side only", async (t) => {
  const w = world(t);
  const r = await w.engine.file({ ...filer("a"), project: null }, { title: "Loose end", why: "no project known" });
  assert.equal(r.item.project, null);
  await rejects(w.engine.set({ ...filer("a"), project: null }, { item: r.item.id, project: P }), "NOT_ALLOWED");
  const placed = await w.engine.set({ ...you, project: null }, { item: r.item.id, project: P });
  assert.equal(placed.item.project, P);
  assert.equal(placed.item.number, 1);
});

test("permissions: each caller kind can do exactly what the table says", async (t) => {
  const w = world(t);
  const id = await idOf(w, "The one item", filer("author"));
  const other = await idOf(w, "Another item", you);
  // a filer files, suggests and reads: nothing else
  await w.engine.suggest(filer("x"), { item: id, priority: "high" });
  assert.equal((await w.engine.read(filer("x"), { item: id })).item.id, id);
  await rejects(w.engine.comment(filer("x"), { item: id, text: "hello" }), "NOT_ALLOWED", /suggest/);
  await rejects(w.engine.label(filer("x"), { item: id, add: ["L1"], note: "n" }), "NOT_ALLOWED");
  await rejects(w.engine.set(filer("x"), { item: id, priority: "low" }), "NOT_ALLOWED");
  // a routine run is a filer whoever it runs as, and its refusal says so
  await rejects(w.engine.label(routine("run-1"), { item: id, add: ["L1"], note: "n" }), "NOT_ALLOWED", /^A routine run can file and suggest, not sort$/);
  assert.equal((await w.engine.file(routine("run-1"), { title: "From a routine", why: "w" })).ok, true);
  // a caller of another project sees nothing
  await rejects(w.engine.read({ ...filer("y"), project: "elsewhere" }, { item: id }), "NOT_FOUND");
  // the box's chaser can comment, suggest and ask, but not sort
  const chaser = { kind: "chaser", id: "manta" };
  await w.engine.comment(chaser, { item: id, text: "still waiting" });
  await rejects(w.engine.set(chaser, { item: id, priority: "low" }), "NOT_ALLOWED");
  await rejects(w.engine.label(chaser, { item: id, add: ["L1"], note: "n" }), "NOT_ALLOWED");
  // a handler changes its own item only
  await w.engine.label(you, { item: id, add: ["L1"], note: "start" });
  const d = dutyOf(id, labelId(w, "L1"));
  await rejects(w.engine.comment({ ...d, itemId: other }, { item: id, text: "not mine" }), "NOT_ALLOWED", /another item/);
  await rejects(w.engine.label(d, { item: id, add: ["L2"], note: "n" }), "NOT_ALLOWED");
  await rejects(w.engine.set(d, { item: id, priority: "low" }), "NOT_ALLOWED");
  // a question is cleared by the user, the agent that asked it or the agent that filed the item: not by another handler
  await w.engine.set(d, { item: id, ask: { reason: "scope", text: "which one?" } });
  await rejects(w.engine.set({ ...d, id: "h9", filerId: "h9" }, { item: id, ask: null }), "NOT_ALLOWED");
  await w.engine.set(you, { item: id, ask: null });
  assert.equal(w.engine.item(id).held, null);
});

const actorOfLast = (w, id, kind) => JSON.parse(events(w, id, kind).at(-1).actor);
const askOf = (reason = "scope", text = "which one?") => ({ reason, text });

test("a session closes the items it filed: done, or dropped with a reason; the event names the agent; nothing else of the item is its to change", async (t) => {
  const w = world(t);
  const author = filer("author");
  const done = await idOf(w, "Shipped thing", author);
  const dropped = await idOf(w, "Superseded thing", author);
  assert.equal((await w.engine.set(author, { item: done, state: "done" })).item.state, "done");
  assert.deepEqual(actorOfLast(w, done, "state-set"), { kind: "filer", id: "author", jobId: "job-of-author", capKey: "author" });
  assert.equal(events(w, done, "state-set").at(-1).data, JSON.stringify({ state: "done" }));
  await rejects(w.engine.set(author, { item: dropped, state: "dropped" }), "INVALID", /reason/);
  const r = await w.engine.set(author, { item: dropped, state: "dropped", reason: "replaced by the new plan" });
  assert.deepEqual({ state: r.item.state, reason: r.item.dropReason }, { state: "dropped", reason: "replaced by the new plan" });
  assert.equal(actorOfLast(w, dropped, "state-set").id, "author");
  // the rest of the item stays the sorter's and the user's, with today's refusals
  const mine = await idOf(w, "Still open", author);
  await rejects(w.engine.set(author, { item: mine, priority: "high" }), "NOT_ALLOWED", /^Priority, owner and state are set by the sorter or the user\. Suggest a priority with tracker_suggest$/);
  await rejects(w.engine.set(author, { item: mine, owner: "me" }), "NOT_ALLOWED");
  await rejects(w.engine.set(author, { item: mine, mergeInto: done }), "NOT_ALLOWED", /^Only the sorter or the user can merge items$/);
  await rejects(w.engine.set(author, { item: mine, state: "open" }), "NOT_ALLOWED", /^Priority, owner and state/);
  await rejects(w.engine.set(author, { item: mine, ask: askOf() }), "NOT_ALLOWED", /^This caller can't ask the user$/);
  await rejects(w.engine.set(author, { item: mine, state: "done", priority: "high" }), "NOT_ALLOWED");
  assert.equal(w.engine.item(mine).state, "open", "a refused call changed nothing");
});

const lead = { kind: "lead", project: P, id: "manta", filerKind: "agent", filerId: "manta", principal: "build" };

test("a project's lead chat settles the items of its own project on a turn nobody typed: done, dropped, reopened, a step closed; each with a reason and its own actor", async (t) => {
  const w = world(t);
  const userItem = await idOf(w, "The user's item", you);
  const dropMe = await idOf(w, "Not wanted any more", you);
  assert.equal((await w.engine.set(lead, { item: userItem, state: "done", reason: "merged and deployed" })).item.state, "done");
  assert.deepEqual(actorOfLast(w, userItem, "state-set"), { kind: "lead", id: "manta", principal: "build" });
  assert.equal(events(w, userItem, "state-set").at(-1).data, JSON.stringify({ state: "done", reason: "merged and deployed" }));
  const r = await w.engine.set(lead, { item: dropMe, state: "dropped", reason: "the user cancelled this work" });
  assert.deepEqual({ state: r.item.state, reason: r.item.dropReason }, { state: "dropped", reason: "the user cancelled this work" });
  assert.equal(actorOfLast(w, dropMe, "state-set").kind, "lead");
  assert.equal((await w.engine.set(lead, { item: userItem, state: "open", reason: "it came back" })).item.state, "open");
  // closing a step of the item (a label), with the note that says why
  await w.engine.label(you, { item: userItem, add: ["L5"], note: "ready" });
  const res = await w.engine.label(lead, { item: userItem, remove: ["L5"], note: "merged into main" });
  assert.deepEqual(res.result, ["closed L5"]);
  assert.deepEqual(actorOfLast(w, userItem, "label-removed"), { kind: "lead", id: "manta", principal: "build" });
});

test("a lead's settling always carries a reason, and stays inside its own project and its own rights", async (t) => {
  const w = world(t);
  const mine = await idOf(w, "The user's item", you);
  const other = await idOf(w, "Another item", you);
  await rejects(w.engine.set(lead, { item: mine, state: "done" }), "INVALID", /reason/);
  await rejects(w.engine.set(lead, { item: mine, state: "dropped" }), "INVALID", /reason/);
  await w.engine.label(you, { item: mine, add: ["L5"], note: "ready" });
  await rejects(w.engine.label(lead, { item: mine, remove: ["L5"] }), "INVALID", /note|reason/);
  assert.equal(w.engine.item(mine).state, "open", "a refused call changed nothing");
  // another project's items are not found, by id or by number
  await rejects(w.engine.set({ ...lead, project: "elsewhere" }, { item: mine, state: "done", reason: "r" }), "NOT_FOUND");
  await rejects(w.engine.label({ ...lead, project: "elsewhere" }, { item: mine, remove: ["L5"], note: "n" }), "NOT_FOUND");
  // a lead with no project of its own can't settle anything
  await rejects(w.engine.set({ ...lead, project: null }, { item: mine, state: "done", reason: "r" }), "NOT_FOUND");
  // what stays with the user and the sorter
  await rejects(w.engine.set(lead, { item: mine, priority: "high" }), "NOT_ALLOWED", /^Priority, owner and state/);
  await rejects(w.engine.set(lead, { item: mine, owner: "me" }), "NOT_ALLOWED");
  await rejects(w.engine.set(lead, { item: mine, mergeInto: other }), "NOT_ALLOWED", /^Only the sorter or the user can merge items$/);
  await rejects(w.engine.set(lead, { item: mine, ask: askOf() }), "NOT_ALLOWED", /^This caller can't ask the user$/);
  await rejects(w.engine.label(lead, { item: mine, add: ["L1"], note: "n" }), "NOT_ALLOWED");
  await rejects(w.engine.duty(lead, { duty: "chase", project: P, agent: "manta" }), "NOT_ALLOWED");
  assert.deepEqual([w.engine.item(mine).state, w.engine.item(other).state], ["open", "open"]);
});

const P2 = "proj-2";
const twoProjects = { projectChoices: async () => [{ slug: P, name: "One" }, { slug: P2, name: "Two" }] };
const leadOfBox = { ...lead, project: "box-1" }; // Manta in its own conversation: a project of no folder of its own

test("the lead files into any project by id, from its own conversation or a chat of another project; a task or a routine run only into its own; an id the box doesn't know is refused", async (t) => {
  const w = world(t, twoProjects);
  for (const caller of [leadOfBox, lead]) {
    const r = await w.engine.file(caller, { title: `From ${caller.project}`, why: "the user asked for it", project: P2 });
    assert.deepEqual({ project: r.item.project, filer: r.item.filer }, { project: P2, filer: { kind: "agent", id: "manta" } });
  }
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item WHERE project_slug=?", P2).n, 2);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item WHERE project_slug=?", "box-1").n, 0, "nothing landed in the lead's own project");
  // with no project named it is the caller's own, as before
  assert.equal((await w.engine.file(leadOfBox, { title: "No project named", why: "w" })).item.project, "box-1");
  // a mistyped id makes no project: nothing stored, nothing set up
  await rejects(w.engine.file(leadOfBox, { title: "Typo", why: "w", project: "proj-3" }), "INVALID", /No project with the id "proj-3" on this box/);
  assert.deepEqual([sql(w, "SELECT COUNT(*) AS n FROM item WHERE project_slug='proj-3'").n, sql(w, "SELECT COUNT(*) AS n FROM label WHERE project_slug='proj-3'").n], [0, 0]);
  // a task and a routine run keep to their own project
  await rejects(w.engine.file(filer("a"), { title: "Elsewhere", why: "w", project: P2 }), "NOT_ALLOWED", /own project only/);
  await rejects(w.engine.file(routine("run-1"), { title: "Elsewhere", why: "w", project: P2 }), "NOT_ALLOWED", /own project only/);
  await rejects(w.engine.file(dutyOf("x", "y"), { title: "Elsewhere", why: "w", project: P2 }), "NOT_ALLOWED", /own project only/);
});

// ---- a project's chat, tasks and routines change that project only (`caller.scope`, set by the box from the session's folder) ----
const scoped = (caller) => ({ ...caller, scope: { project: P, names: new Map([[P, "One"], [P2, "Two"]]) } });
const outside = (done) => new RegExp(`^This chat works on One only, so nothing was ${done} in Two\\. If something is broken there, tell the user in one line\\. If they want it changed, they can ask in Manta's own conversation or in a Two chat\\.$`);
const itemsIn = (w, project) => w.store.trackerHandle().all("SELECT title, state_category, project_slug FROM item WHERE project_slug=? ORDER BY number", project);

test("a project's chat, task or routine run files nothing in another project and moves nothing there", async (t) => {
  const w = world(t, twoProjects);
  const mine = await idOf(w, "Mine", you);
  for (const caller of [you, lead, filer("a"), routine("run-1"), dutyOf(mine, "l")]) {
    await rejects(w.engine.file(scoped(caller), { title: "Broken over there", why: "w", project: P2 }), "NOT_ALLOWED", outside("filed"));
    await rejects(w.engine.set(scoped(caller), { item: mine, project: P2 }), "NOT_ALLOWED", outside("moved"));
  }
  assert.deepEqual(itemsIn(w, P2), [], "nothing was filed or moved there");
  assert.equal(w.engine.item(mine).project, P);
  // its own project, named or not, is as before
  assert.equal((await w.engine.file(scoped(filer("a")), { title: "Here", why: "w", project: P })).item.project, P);
  assert.equal((await w.engine.file(scoped(you), { title: "Here too", why: "w" })).item.project, P);
});

test("in a project's chat an id the box doesn't know is answered as unknown, and makes no project", async (t) => {
  const w = world(t, twoProjects);
  await rejects(w.engine.file(scoped(filer("a")), { title: "Typo", why: "w", project: "one" }), "INVALID", /No project with the id "one" on this box/);
  assert.deepEqual(itemsIn(w, "one"), []);
});

test("a project's chat neither pulls in nor changes another project's item, even on the user's own words", async (t) => {
  const w = world(t, twoProjects);
  const theirs = (await w.engine.file({ ...you, project: P2 }, { title: "Theirs", why: "w" })).item.id;
  const before = events(w, theirs).length;
  for (const caller of [you, lead]) {
    await rejects(w.engine.set(scoped(caller), { item: theirs, project: P }), "NOT_ALLOWED", outside("changed"));
    await rejects(w.engine.set(scoped(caller), { item: theirs, state: "done", reason: "r" }), "NOT_ALLOWED", outside("changed"));
    await rejects(w.engine.suggest(scoped(caller), { item: theirs, note: "n" }), "NOT_ALLOWED", outside("changed"));
  }
  await rejects(w.engine.comment(scoped(you), { item: theirs, text: "t" }), "NOT_ALLOWED", outside("changed"));
  await rejects(w.engine.label(scoped(you), { item: theirs, add: ["L1"], note: "n" }), "NOT_ALLOWED", outside("changed"));
  await rejects(w.engine.set(scoped(you), { item: "#1", project: P2, priority: "high" }), "NOT_ALLOWED", outside("moved"));
  await rejects(w.engine.duty(scoped(you), { duty: "chase", project: P2, agent: "manta" }), "NOT_ALLOWED", outside("changed"));
  assert.equal(events(w, theirs).length, before, "their item has no new event");
  assert.deepEqual(itemsIn(w, P2).map((i) => i.state_category), ["open"]);
  // reading stays free
  assert.equal((await w.engine.read(scoped(you), { item: theirs })).item.title, "Theirs");
  // the same words in Manta's own conversation (no scope) still work
  assert.equal((await w.engine.set(you, { item: theirs, state: "done", reason: "r" })).item.state, "done");
});

test("a project's chat still places an item that has no project into its own", async (t) => {
  const w = world(t, twoProjects);
  const loose = (await w.engine.file({ ...you, project: null }, { title: "Nobody's", why: "w" })).item.id;
  assert.equal((await w.engine.set(scoped(lead), { item: loose, project: P })).item.project, P);
});

test("a move keeps the item's id, events and links, renumbers it in the target project and records where it came from; the lead can move an item of any project by its id", async (t) => {
  const w = world(t, twoProjects);
  await w.engine.file(you, { title: "Already in the target", why: "w", project: P2 }); // the target's #1
  const id = await idOf(w, "Wrong place", filer("author"));
  await w.engine.comment(you, { item: id, text: "seen on a Friday" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "start" });
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item_link WHERE item_id=?", id).n, 1, "the filer's task is linked");
  const before = events(w, id).length;
  // a lead of ANOTHER project reaches the item by its id; a #number is read in the lead's own project
  await rejects(w.engine.set(leadOfBox, { item: "#1", project: P2 }), "NOT_FOUND");
  const r = await w.engine.set(leadOfBox, { item: id, project: P2 });
  assert.deepEqual({ id: r.item.id, project: r.item.project, number: r.item.number, movedFrom: r.movedFrom }, { id, project: P2, number: 2, movedFrom: { project: P, number: 1 } });
  // history kept, and one moved event says where it came from, who moved it and what happened to the open step
  assert.ok(events(w, id).length > before);
  assert.deepEqual(events(w, id, "commented").map((e) => JSON.parse(e.data).text), ["seen on a Friday"]);
  assert.equal(events(w, id, "created").length, 1);
  const moved = events(w, id, "moved");
  assert.equal(moved.length, 1);
  assert.deepEqual(JSON.parse(moved[0].data), { from: { project: P, number: 1 }, project: P2, number: 2, carried: ["L1"], dropped: [] });
  assert.deepEqual(JSON.parse(moved[0].actor), { kind: "lead", id: "manta", principal: "build" });
  assert.deepEqual([...new Set(events(w, id).map((e) => e.project_slug))], [P2], "the history follows the item");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item_link WHERE item_id=?", id).n, 1, "its links are kept");
  // the step: closed in the old project, open again in the new one with a launch of its own
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L1"]);
  assert.equal(sql(w, "SELECT l.project_slug AS p FROM item_label il JOIN label l ON l.id=il.label_id WHERE il.item_id=? AND il.removed_at IS NULL", id).p, P2);
  assert.deepEqual(w.engine.dispatchRows(id).map((d) => d.state).sort(), ["ended", "waiting"]);
  assert.equal(sql(w, "SELECT l.project_slug AS p FROM dispatch d JOIN label l ON l.id=d.label_id WHERE d.item_id=? AND d.state='waiting'", id).p, P2);
  // the target has the next number, and the source's #1 is free
  assert.equal((await w.engine.read(you, { project: P })).items.length, 0);
  assert.deepEqual((await w.engine.read(you, { project: P2 })).items.map((i) => i.number).sort(), [1, 2]);
});

test("a move to a project with no step of that name closes the step, says so, and leaves the item for the sorter; the project's own lead moves by #number", async (t) => {
  const w = world(t, { ...twoProjects, capabilities: async (project) => (project === P ? teamFor(SETUP) : []) }); // the second project's team declares nothing
  const id = await idOf(w, "Wrong place", you);
  await w.engine.label(you, { item: id, add: ["L1"], note: "start" });
  await w.engine.set(you, { item: id, priority: "high" });
  const r = await w.engine.set(lead, { item: "#1", project: P2 }); // the lead's own project is P: #1 is this item
  assert.equal(r.item.project, P2);
  assert.deepEqual(JSON.parse(events(w, id, "moved")[0].data).dropped, ["L1"]);
  assert.deepEqual(JSON.parse(events(w, id, "moved")[0].data).carried, []);
  assert.deepEqual(w.engine.item(id).labels, [], "no step is open in the new project");
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", id).sort_due_at, "the sorter is due to look at it");
  assert.deepEqual(w.engine.dispatchRows(id).map((d) => d.state), ["ended"], "no launch is left in the old project");
});

test("a move is refused for a caller that may not, into the same project, into an unknown one, onto an open twin and while a task works on the item; the item is unchanged", async (t) => {
  const { w, id } = await itemBuilding(t, twoProjects);
  const unchanged = () => assert.deepEqual([w.engine.item(id).project, w.engine.item(id).number], [P, 1]);
  await rejects(w.engine.set(filer("a"), { item: id, project: P2 }), "NOT_ALLOWED", /Only the user or Manta can place or move an item to a project/);
  await rejects(w.engine.set({ ...dutyOf(id, labelId(w, "L3")) }, { item: id, project: P2 }), "NOT_ALLOWED");
  await rejects(w.engine.set(lead, { item: id, project: P2 }), "INVALID", /A task is working on #1 right now/); // L3's handler has started
  await rejects(w.engine.set(you, { item: id, project: P2 }), "INVALID", /A task is working on #1 right now/);
  unchanged();
  w.jobs.get(w.launches[0].ids.jobId).status = "done";
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  await rejects(w.engine.set(lead, { item: id, project: P }), "INVALID", /already in that project/);
  await rejects(w.engine.set(lead, { item: id, project: "proj-3" }), "INVALID", /No project with the id "proj-3"/);
  unchanged();
  // an open item of the same wording in the target
  const twin = await w.engine.file(you, { title: "Something is wrong", why: "again", project: P2 });
  await rejects(w.engine.set(lead, { item: id, project: P2 }), "INVALID", /already has an open item like this one \(#1\)/);
  await w.engine.set(you, { item: twin.item.id, state: "done" });
  assert.equal((await w.engine.set(lead, { item: id, project: P2 })).item.number, 2, "with the twin closed it goes, after the twin's number");
});

test("an item number is never given twice: when the item with the highest number moves out, the next one filed in its old project gets a new number", async (t) => {
  const w = world(t, twoProjects);
  await idOf(w, "One");
  const second = await idOf(w, "Two");
  await w.engine.set(you, { item: second, project: P2 }); // #2 leaves P
  assert.equal((await w.engine.file(you, { title: "Three", why: "w" })).item.number, 3, "not #2 again");
  // moved back, it takes the next number too (never the one it held, never the one another item has)
  assert.equal((await w.engine.set(you, { item: second, project: P })).item.number, 4);
});

test("a mistyped project id from the user's own chat makes no project: filing, moving and placing are refused with nothing stored", async (t) => {
  const w = world(t, twoProjects);
  const typo = /No project with the id "proj-3" on this box/;
  await rejects(w.engine.file(you, { title: "Typo", why: "w", project: "proj-3" }), "INVALID", typo);
  const id = await idOf(w);
  await rejects(w.engine.set(you, { item: id, project: "proj-3" }), "INVALID", typo);
  const loose = (await w.engine.file({ ...filer("a"), project: null }, { title: "Loose end", why: "no project known" })).item.id;
  await rejects(w.engine.set({ ...you, project: null }, { item: loose, project: "proj-3" }), "INVALID", typo);
  assert.deepEqual([sql(w, "SELECT COUNT(*) AS n FROM item WHERE project_slug='proj-3'").n, sql(w, "SELECT COUNT(*) AS n FROM label WHERE project_slug='proj-3'").n, w.engine.item(loose).project], [0, 0, null]);
  // a project the box does list is fine for all three
  assert.equal((await w.engine.file(you, { title: "Fine", why: "w", project: P2 })).item.project, P2);
  assert.equal((await w.engine.set({ ...you, project: null }, { item: loose, project: P2 })).item.project, P2);
});

test("nothing is sorted, chased or launched for a project taken off the list; its items stay, and the work resumes when the project is listed again", async (t) => {
  let removedNow = [];
  const w = world(t, { removedProjects: async () => removedNow });
  const id = await idOf(w);
  await w.engine.set(you, { item: id, priority: "normal" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "go" });
  removedNow = [P];
  w.now += ACTIVE_MS + SORT_DEBOUNCE_MS + 1; // long enough for the sorter and the chaser to have wanted it
  await idOf(w, "Another"); // due for the sorter
  w.now += SORT_DEBOUNCE_MS + 1;
  await w.engine.tick();
  assert.deepEqual([w.launches.length, w.asks.length], [0, 0], "no task launched, no sorter or chaser call");
  assert.equal(w.engine.item(id).state, "open", "the item is as it was");
  removedNow = []; // listed again
  await w.engine.tick();
  assert.equal(w.launches.length, 1, "launched now");
});

test("a session can't close or clear an item it didn't file: another agent's item, a different agent, a routine run, an unplaced item", async (t) => {
  const w = world(t);
  const item = await idOf(w, "Author's item", filer("author"));
  await w.engine.set(you, { item, ask: askOf() });
  const userItem = await idOf(w, "The user's item", you);
  const refusal = /^Priority, owner and state are set by the sorter or the user\. Suggest it with tracker_suggest$/;
  // the same agent id on another agent's item, another agent id on this one
  await rejects(w.engine.set(filer("author"), { item: userItem, state: "done" }), "NOT_ALLOWED", refusal);
  await rejects(w.engine.set(filer("author"), { item: userItem, state: "dropped", reason: "r" }), "NOT_ALLOWED", /^Only the sorter or the user can drop an item$/);
  await rejects(w.engine.set(filer("author"), { item: userItem, ask: null }), "NOT_ALLOWED", /^Only the user can answer or clear a question the tracker holds$/);
  await rejects(w.engine.set(filer("someone-else"), { item, state: "done" }), "NOT_ALLOWED", refusal);
  await rejects(w.engine.set(filer("someone-else"), { item, ask: null }), "NOT_ALLOWED", /^Only the user can answer/);
  // an item filed by a routine isn't claimed by a run of another routine (or by an agent that happens to share its id)
  const filedByRoutine = (await w.engine.file(routine("run-1"), { title: "From a routine", why: "w" })).item.id;
  await w.engine.set(you, { item: filedByRoutine, ask: askOf() });
  await rejects(w.engine.set(routine("run-2", "routine-2"), { item: filedByRoutine, state: "done" }), "NOT_ALLOWED");
  await rejects(w.engine.set(routine("run-2", "routine-2"), { item: filedByRoutine, ask: null }), "NOT_ALLOWED", /^Only the user can answer/);
  await rejects(w.engine.set(filer("routine-1"), { item: filedByRoutine, state: "done" }), "NOT_ALLOWED");
  await rejects(w.engine.set(routine("run-3", "author"), { item, state: "done" }), "NOT_ALLOWED");
  assert.deepEqual([w.engine.item(filedByRoutine).state, w.engine.item(filedByRoutine).held?.text], ["open", "which one?"]);
  // another project's caller finds nothing (another task of the same agent: the one that filed it still reaches it)
  await rejects(w.engine.set({ ...filer("author"), project: "elsewhere", capKey: "another-run" }, { item, state: "done" }), "NOT_FOUND");
  assert.deepEqual([w.engine.item(item).state, w.engine.item(userItem).state, w.engine.item(item).held?.text], ["open", "open", "which one?"]);
});

test("a session clears the question held on an item it filed, whoever placed it; the answered event names the agent", async (t) => {
  const w = world(t);
  const item = await idOf(w, "Author's item", filer("author"));
  await w.engine.set(you, { item, ask: askOf("user-visible", "ship it?") });
  assert.equal((await w.engine.set(filer("author"), { item, ask: null })).item.held, null);
  assert.deepEqual(actorOfLast(w, item, "answered"), { kind: "filer", id: "author", jobId: "job-of-author", capKey: "author" });
});

test("a handler clears the question it asked, on an item it didn't file; another handler of that item can't", async (t) => {
  const w = world(t);
  const item = await idOf(w, "The user's item", you);
  await w.engine.label(you, { item, add: ["L1"], note: "start" });
  const asker = dutyOf(item, labelId(w, "L1"));
  await w.engine.set(asker, { item, ask: askOf() });
  await rejects(w.engine.set({ ...asker, id: "h9", filerId: "h9" }, { item, ask: null }), "NOT_ALLOWED", /^Only the user can answer/);
  assert.equal(w.engine.item(item).held.text, "which one?");
  assert.equal((await w.engine.set(asker, { item, ask: null })).item.held, null);
  assert.deepEqual(actorOfLast(w, item, "answered"), { kind: "duty", id: "h1", jobId: "j", capKey: "h1-root" });
  // it can't clear a question someone else placed afterwards, and has no say over the item's state
  await w.engine.set(you, { item, ask: askOf("priority", "how urgent?") });
  await rejects(w.engine.set(asker, { item, ask: null }), "NOT_ALLOWED");
  await rejects(w.engine.set(asker, { item, state: "done" }), "NOT_ALLOWED");
});

test("a routine run closes the items its own routine filed (a later run too) and clears their questions; the event names the routine", async (t) => {
  const w = world(t);
  const first = await idOf(w, "Found by the routine", routine("run-1"));
  const second = await idOf(w, "Also found", routine("run-1"));
  await w.engine.set(you, { item: first, ask: askOf("user-visible", "ship it?") });
  assert.equal((await w.engine.set(routine("run-2"), { item: first, ask: null })).item.held, null);
  assert.deepEqual(actorOfLast(w, first, "answered"), { kind: "filer", id: "routine-1", capKey: "run-2" });
  assert.equal((await w.engine.set(routine("run-2"), { item: first, state: "done" })).item.state, "done");
  const r = await w.engine.set(routine("run-2"), { item: second, state: "dropped", reason: "fixed since" });
  assert.deepEqual([r.item.state, r.item.dropReason], ["dropped", "fixed since"]);
  // the rest of the item stays the sorter's and the user's
  const third = await idOf(w, "Third", routine("run-1"));
  await rejects(w.engine.set(routine("run-2"), { item: third, priority: "high" }), "NOT_ALLOWED");
});

test("an item Manta filed or a hold Manta placed is closed and cleared by the lead's own identity, not by a team agent a person mentioned in the same chat", async (t) => {
  const w = world(t);
  const lead = filer("manta");
  const mentioned = filer("dev"); // what the box binds for a non-lead assistant: the verified agent, never "manta"
  const item = await idOf(w, "Manta's item", lead);
  const held = await idOf(w, "Manta's held item", lead);
  await w.engine.label(you, { item: held, add: ["L1"], note: "start" });
  await w.engine.set(dutyOf(held, labelId(w, "L1")), { item: held, ask: askOf() }); // a hold placed by another handler
  await rejects(w.engine.set(mentioned, { item, state: "done" }), "NOT_ALLOWED");
  await rejects(w.engine.set(mentioned, { item: held, ask: null }), "NOT_ALLOWED", /^Only the user can answer/);
  assert.deepEqual([w.engine.item(item).state, w.engine.item(held).held?.text], ["open", "which one?"]);
  assert.equal((await w.engine.set(lead, { item: held, ask: null })).item.held, null);
  assert.equal((await w.engine.set(lead, { item, state: "done" })).item.state, "done");
});

test("a hold the box placed itself on an item an agent filed can be cleared by that agent; closing the item clears it too", async (t) => {
  const w = world(t);
  const author = filer("author");
  const item = await idOf(w, "Author's item", author);
  for (let round = 1; round <= 2; round++) { await w.engine.label(you, { item, add: ["L1"], note: "n" }); await w.engine.label(you, { item, remove: ["L1"], note: "n" }); }
  await w.engine.label(you, { item, add: ["L1"], note: "n" }); // the third round of the same label
  assert.equal(w.engine.item(item).held?.reason, "label-repeat");
  await rejects(w.engine.set(filer("someone-else"), { item, ask: null }), "NOT_ALLOWED");
  assert.equal((await w.engine.set(author, { item, ask: null })).item.held, null);
  await w.engine.set(you, { item, ask: askOf() });
  assert.equal((await w.engine.set(author, { item, state: "done" })).item.held, null, "closing the item clears the question");
});

test("an agent clearing a question doesn't close a label only Manta handles: that is the user's answer alone", async (t) => {
  const w = world(t, { mantaDecision: async () => "ask" });
  const item = await idOf(w, "Author's item", filer("author"));
  await w.engine.label(you, { item, add: ["L5"], note: "ready" });
  assert.equal(w.engine.item(item).held.reason, "user-visible");
  await w.engine.set(filer("author"), { item, ask: null });
  assert.equal(w.engine.item(item).held, null);
  assert.deepEqual(w.engine.item(item).labels.map((l) => l.name), ["L5"], "the label stays open");
});

test("re-filing the same thing updates the existing item: one item, a seen-again count, no new deadline, no cap used", async (t) => {
  const w = world(t);
  const first = await w.engine.file(routine("run-1"), { title: "Signup is slow", why: "measured" });
  const deadline = w.engine.deadlineOf(first.item.id);
  w.now += 5 * HOUR;
  for (const run of ["run-2", "run-3", "run-4", "run-5"]) {
    const again = await w.engine.file(routine(run), { title: "Signup is slow", why: "measured again" });
    assert.equal(again.deduped, true);
    assert.equal(again.item.id, first.item.id);
  }
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item").n, 1);
  assert.equal(w.engine.item(first.item.id).seenAgain, 4);
  assert.equal(w.engine.deadlineOf(first.item.id), deadline, "a re-file is not progress");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item_link WHERE item_id=? AND kind='routine-run'", first.item.id).n, 5);
  // once closed, the same thing is a new item
  await w.engine.set(you, { item: first.item.id, state: "done" });
  assert.equal((await w.engine.file(routine("run-6"), { title: "Signup is slow", why: "again" })).deduped, false);
});

test("no filing cap: a task and a routine run file as many items as they find, and a project takes more than thirty in a day", async (t) => {
  const w = world(t);
  const job = filer("job-1");
  for (let n = 1; n <= 6; n++) assert.equal((await w.engine.file(job, { title: `Finding ${n}`, why: "w" })).ok, true, `task finding ${n}`);
  for (let n = 1; n <= 6; n++) assert.equal((await w.engine.file(routine("run-1"), { title: `Routine finding ${n}`, why: "w" })).ok, true, `routine finding ${n}`);
  for (let n = 1; n <= 30; n++) assert.equal((await w.engine.file(filer(`job-${100 + n}`), { title: `Bulk ${n}`, why: "w" })).ok, true, `bulk ${n}`);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item").n, 42, "all of them, in one day");
});

test("a label commits with its event and one launch row; a handler launches once even when the dispatcher runs concurrently", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "please" });
  const [row] = w.engine.dispatchRows(id);
  assert.equal(row.state, "waiting");
  assert.match(row.job_id, /^job_/); assert.match(row.session_id, /^ses_/); assert.match(row.message_id, /^msg_/);
  assert.equal(events(w, id, "label-added").length, 1);
  w.launchResult = async () => { await new Promise((r) => setTimeout(r, 20)); return { ok: true }; };
  await Promise.all([1, 2, 3, 4, 5].map(() => w.engine.dispatchDue()));
  assert.equal(w.launches.length, 1, "one launch");
  assert.deepEqual(w.launches[0].ids, { jobId: row.job_id, childSessionId: row.session_id, launchMessageId: row.message_id, completionMessageId: row.completion_message_id });
  assert.equal(w.launches[0].trackerSessionId, `ses_tracker_${P}`);
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
  assert.equal(w.engine.item(id).state, "active");
  assert.equal(events(w, id, "work-started").length, 1);
});

test("the same label added twice at once is one launch (the second is a no-op event)", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  const results = await Promise.all([
    w.engine.label(you, { item: id, add: ["L1"], note: "from the sorter" }),
    w.engine.label(you, { item: id, add: ["L1"], note: "from a rule" }),
  ]);
  assert.deepEqual(results.map((r) => r.result[0]).sort(), ["added L1", "noop L1"]);
  assert.equal(w.engine.dispatchRows(id).length, 1);
  assert.equal(events(w, id, "label-added").filter((e) => JSON.parse(e.data).noop).length, 1);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1);
});

test("a refused launch (the cap) stays waiting with its ids and goes once the cap lets it; it is never dropped", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  const [row] = w.engine.dispatchRows(id);
  w.launchResult = () => ({ ok: false, error: "10 background jobs are already running" });
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(id)[0].state, "waiting");
  assert.equal(w.engine.dispatchRows(id)[0].job_id, row.job_id, "the ids are kept");
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "not retried before its backoff");
  w.launchResult = () => ({ ok: true });
  w.now += 61_000;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.equal(w.launches[1].ids.jobId, row.job_id);
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
});

test("a refused launch says why in the log, once per row and reason; a changed reason is logged again, a launch that goes through clears it", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  const refusals = () => w.warnings.filter((m) => m.includes("wasn't started"));
  w.launchResult = () => ({ ok: false, error: "the notes of the project couldn't be attached" });
  await w.engine.dispatchDue();
  assert.equal(refusals().length, 1);
  assert.match(refusals()[0], /#1/, "names the item");
  assert.match(refusals()[0], /L1/, "names the label");
  assert.match(refusals()[0], /the notes of the project couldn't be attached/, "carries the refusal itself");
  for (let n = 0; n < 3; n++) { w.now += 11 * 60_000; await w.engine.dispatchDue(); }
  assert.equal(w.launches.length, 4, "it was tried again each time");
  assert.equal(refusals().length, 1, "the same reason is not logged again");
  w.launchResult = () => ({ ok: false, error: "10 background jobs are already running" });
  w.now += 11 * 60_000;
  await w.engine.dispatchDue();
  assert.equal(refusals().length, 2, "a different reason is");
  assert.match(refusals()[1], /10 background jobs are already running/);
  // a launch that goes through clears what was said, so a later refusal of the same row speaks again
  w.launchResult = () => ({ ok: true });
  w.now += 11 * 60_000;
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
  assert.equal(refusals().length, 2);
});

test("a launch that couldn't be prepared (the tracker conversation) is logged once per reason as well", async (t) => {
  let fail = true;
  const w = world(t, { ensureTrackerSession: async (project, existing) => { if (fail) throw new Error("couldn't read the tracker conversation"); return existing ?? `ses_tracker_${project}`; } });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += 11 * 60_000;
  await w.engine.dispatchDue();
  assert.equal(w.warnings.filter((m) => m.includes("couldn't read the tracker conversation")).length, 1, "one line per reason, not one per retry");
  fail = false;
  w.now += 11 * 60_000;
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
});

test("restart recovery: a launch that threw is settled from the job store by id; found means adopt, absent means launch once with the same ids", async (t) => {
  const w = world(t);
  const a = await idOf(w, "First"), b = await idOf(w, "Second");
  await w.engine.label(you, { item: a, add: ["L1"], note: "n" });
  await w.engine.label(you, { item: b, add: ["L2"], note: "n" });
  let call = 0;
  w.launchResult = (spec) => {
    call += 1;
    // the first launch reached the job store and then the process "died"; the second never got that far
    if (call === 1) w.jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "running", tracker: spec.tracker });
    throw new Error("connection lost");
  };
  await w.engine.dispatchDue();
  assert.deepEqual(w.engine.dispatchRows().map((r) => r.state), ["claimed", "claimed"]);
  w.launchResult = () => ({ ok: true });
  const ids = w.engine.dispatchRows().map((r) => r.job_id);
  w.restart();
  await w.engine.start();
  assert.deepEqual(w.engine.dispatchRows().map((r) => r.state), ["launched", "launched"]);
  assert.equal(w.launches.length, 3, "two before the restart, ONE after (for the job the store never saw)");
  assert.equal(w.launches[2].ids.jobId, ids[1]);
  assert.equal(w.launches.filter((l) => l.ids.jobId === ids[0]).length, 1, "the job the store had is never launched again");
});

test("a second launch for the same ids is answered as already started, never as a second job", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  w.launchResult = () => ({ ok: false, code: "ALREADY_STARTED" });
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
});

test("only one handler of a one-at-a-time label runs per item; other labels run side by side", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1", "L2", "L3"], note: "n" });
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.map((l) => l.label.name).sort(), ["L1", "L2", "L3"], "different labels launch in parallel");
  // the same one-at-a-time label again while its handler runs: it waits
  await w.engine.label(you, { item: id, remove: ["L3"], note: "restart it" });
  await w.engine.label(you, { item: id, add: ["L3"], note: "again" });
  await w.engine.dispatchDue();
  assert.equal(w.launches.filter((l) => l.label.name === "L3").length, 1, "round 2 waits for round 1's handler");
  const first = w.launches.find((l) => l.label.name === "L3");
  await w.engine.jobEnded(endJob(w, first));
  await w.engine.dispatchDue();
  const l3 = w.launches.filter((l) => l.label.name === "L3");
  assert.deepEqual(l3.map((l) => l.round), [1, 2]);
});

test("the same label added a third time on one item is held for the user and launches nothing", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  for (const round of [1, 2]) {
    await w.engine.label(you, { item: id, add: ["L1"], note: `round ${round}` });
    await w.engine.dispatchDue();
    await w.engine.label(you, { item: id, remove: ["L1"], note: "done" });
  }
  const third = await w.engine.label(you, { item: id, add: ["L1"], note: "round 3" });
  assert.deepEqual(third.result, ["held L1"]);
  assert.equal(w.engine.item(id).held.reason, "label-repeat");
  assert.match(w.engine.item(id).held.text, /came back a third time/);
  assert.equal(w.engine.item(id).labels.length, 0);
  assert.equal(w.engine.dispatchRows(id).length, 2, "no third launch row");
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2, "both earlier rounds launch; the third never does");
  assert.equal(w.engine.deadlineOf(id), null, "a held item waits for the user, not for a chaser");
});

test("a handler closes its own label and names the next one from its allowed list; anything else is refused with what is allowed", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "n" });
  const d = dutyOf(id, labelId(w, "L2"));
  await rejects(w.engine.label(d, { item: id, next: "L1" }), "INVALID", /note/);
  await rejects(w.engine.label(d, { item: id, next: "L1", note: "found it" }), "INVALID", /can't follow "L2". Allowed: L3/);
  await rejects(w.engine.label(d, { item: id, remove: ["L1"], note: "x" }), "NOT_ALLOWED", /only the label it was started for/);
  await rejects(w.engine.label(d, { item: id, next: "nope", note: "x" }), "INVALID", /No label "nope"/);
  const ok = await w.engine.label(d, { item: id, next: "L3", note: "specified" });
  assert.deepEqual(ok.item.labels.map((l) => l.name), ["L3"], "L2 closed, L3 added");
  assert.deepEqual(w.engine.dispatchRows(id).map((r) => [r.handler, r.state]), [["h2", "ended"], ["h3", "waiting"]], "L2 closed before it started; L3 waits to launch");
  assert.equal(events(w, id, "label-removed").length, 1);
});

const MIN = 60_000;
test("a handler that finishes without closing its label holds the item; a task cut off is launched again after a delay, three times at most", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const first = w.launches[0];
  await w.engine.jobEnded(endJob(w, first, { status: "failed", endReason: "stalled" }));
  const row = w.engine.dispatchRows(id)[0];
  assert.equal(row.state, "waiting");
  assert.notEqual(row.job_id, first.ids.jobId, "a new job, with new ids");
  assert.equal(w.engine.item(id).held, null);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "not before its delay");
  w.now += 15 * MIN;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "the delay is 15 minutes, but a label round is never launched twice within an hour");
  w.now += 45 * MIN;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  await w.engine.jobEnded(endJob(w, w.launches[1], { status: "failed", endReason: "stalled" }));
  assert.equal(w.engine.dispatchRows(id)[0].state, "waiting", "a second retry");
  w.now += 60 * MIN; // (its own delay is 45 minutes: the hour's spacing is the longer)
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[2], { status: "failed", endReason: "time-limit" }));
  w.now += 120 * MIN;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 4, "the original and three retries");
  await w.engine.jobEnded(endJob(w, w.launches[3], { status: "failed", endReason: "stalled", error: "stalled: no progress for 15 minutes" }));
  assert.equal(w.engine.dispatchRows(id)[0].state, "ended", "no fifth try");
  assert.equal(w.engine.item(id).held.reason, "task-failed", "a task that kept dying is the lead's, never a question for the user");
  assert.deepEqual(waitsOf(w), []);
  assert.match(w.engine.item(id).held.text, /"L1" on #1 stopped 4 times.*the last time because: stalled: no progress for 15 minutes/);
  // a task that ended well but never said what comes next
  const other = await idOf(w, "Second item");
  await w.engine.label(you, { item: other, add: ["L2"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches.at(-1)));
  assert.equal(w.engine.item(other).held.reason, "no-next-label");
  // a duplicate end report changes nothing
  const before = events(w, other).length;
  await w.engine.jobEnded(endJob(w, w.launches.at(-1)));
  assert.equal(events(w, other).length, before);
});

test("a task that died at once with nothing done (a plan's usage limit, with no reset time on record) is retried after an hour, not held; one that did work, or a plain failure, is not retried", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const dead = { status: "failed", error: "The usage limit has been reached", jobProgress: { usage: { tokens: 0 } } };
  await w.engine.jobEnded(endJob(w, w.launches[0], dead));
  const row = w.engine.dispatchRows(id)[0];
  assert.deepEqual([row.state, row.next_at, row.relaunched], ["waiting", w.now + 60 * MIN, 1], "the delay is 15 minutes; the hour's spacing between launches of one label round is the longer");
  assert.equal(w.engine.item(id).held, null, "not a question for the user");
  assert.equal(events(w, id, "work-ended").at(-1).data.includes('"retry":1'), true);
  // work was done (tokens spent): a failure after that is not a quota wall, so no blind retry; the same for a failed end that left a result
  const worked = await idOf(w, "Another item");
  await w.engine.label(you, { item: worked, add: ["L1"], note: "n" });
  w.now += 15 * MIN;
  await w.engine.dispatchDue();
  const spec = w.launches.find((l) => l.itemId === worked);
  await w.engine.jobEnded(endJob(w, spec, { status: "failed", error: "boom", jobProgress: { usage: { tokens: 5000 } } }));
  assert.equal(w.engine.dispatchRows(worked)[0].state, "ended");
  const reported = await idOf(w, "Third item");
  await w.engine.label(you, { item: reported, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches.find((l) => l.itemId === reported), { status: "failed", result: "I could not finish: the tests need a database", jobProgress: { usage: { tokens: 0 } } }));
  assert.equal(w.engine.dispatchRows(reported)[0].state, "ended");
});

test("a task that never started (the session was never created) is retried", async (t) => {
  const { w, id } = await itemBuilding(t);
  await w.engine.jobEnded(endJob(w, w.launches[0], { status: "failed", endReason: "never-started", error: "The task's session was never created; nothing was started" }));
  assert.equal(w.engine.dispatchRows(id)[0].state, "waiting");
  assert.equal(w.engine.dispatchRows(id)[0].next_at, w.now + 60 * MIN);
});

test("a retry the background budget refuses waits and is not counted as another failure; a done end is untouched", async (t) => {
  const { w, id } = await itemBuilding(t);
  await w.engine.jobEnded(endJob(w, w.launches[0], { status: "failed", endReason: "never-started" }));
  w.launchResult = () => ({ ok: false, code: "BUDGET", error: "The background budget says to wait (exhausted)" });
  for (let n = 0; n < 5; n += 1) { w.now += 120 * MIN; await w.engine.dispatchDue(); }
  const row = w.engine.dispatchRows(id)[0];
  assert.deepEqual([row.state, row.relaunched, w.engine.item(id).held], ["waiting", 1, null], "still waiting, still one retry used");
  assert.ok(w.launches.length >= 3, "it was asked again each time it was due");
  // a task that ended well is not a retry
  const other = await idOf(w, "Other");
  await w.engine.label(you, { item: other, add: ["L1"], note: "n" });
  w.launchResult = () => ({ ok: true });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches.at(-1), { status: "done" }));
  assert.equal(w.engine.dispatchRows(other)[0].relaunched, 0);
});

test("an earlier silent death (row ended failed, label open, nothing running) is judged once on a pass: retried, or put to the user after the allowed retries", async (t) => {
  const jobs = new Map();
  const { w, id } = await itemBuilding(t, { jobById: async (jid) => jobs.get(jid) ?? null });
  const spec = w.launches[0];
  // as if an older build ended it without judging: the row ended, the event says failed
  const h = w.store.trackerHandle();
  h.run("UPDATE dispatch SET state='ended' WHERE job_id=?", spec.ids.jobId);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "work-ended", "{}", JSON.stringify({ jobId: spec.ids.jobId, status: "failed" }), w.now);
  jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "failed", error: "The usage limit has been reached", jobProgress: { usage: { tokens: 0 } } });
  await w.engine.tick();
  let row = w.engine.dispatchRows(id)[0];
  assert.deepEqual([row.state, row.relaunched], ["waiting", 1], "retried");
  assert.equal(events(w, id, "end-checked").length, 1);
  await w.engine.tick();
  assert.equal(events(w, id, "end-checked").length, 1, "checked once, not on every pass");
  // the same, with every retry already spent: the user is told
  const other = await idOf(w, "Other");
  await w.engine.label(you, { item: other, add: ["L1"], note: "n" });
  w.now += 15 * MIN;
  await w.engine.dispatchDue();
  const spec2 = w.launches.find((l) => l.itemId === other);
  h.run("UPDATE dispatch SET state='ended', relaunched=3 WHERE job_id=?", spec2.ids.jobId);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", other, "work-ended", "{}", JSON.stringify({ jobId: spec2.ids.jobId, status: "failed" }), w.now);
  jobs.set(spec2.ids.jobId, { id: spec2.ids.jobId, status: "failed", error: "usage limit", jobProgress: { usage: { tokens: 0 } } });
  await w.engine.tick();
  assert.equal(w.engine.item(other).held.reason, "task-failed");
  assert.match(w.engine.item(other).held.text, /stopped 4 times.*usage limit/);
});

/** As if an older build ended the launch failed without judging it: the row ended, the event says failed, `afterMs` after it started. */
function diedAfter(w, spec, afterMs) {
  const h = w.store.trackerHandle();
  h.run("UPDATE dispatch SET state='ended' WHERE job_id=?", spec.ids.jobId);
  h.run("UPDATE item_event SET at=? WHERE item_id=? AND kind='work-started' AND json_extract(data,'$.jobId')=?", w.now, spec.itemId, spec.ids.jobId);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", spec.itemId, "work-ended", "{}", JSON.stringify({ jobId: spec.ids.jobId, status: "failed" }), w.now + afterMs);
}

test("a failed task whose record is gone is never launched again: nothing says it did no work, so Manta is told once and the item stays as it is", async (t) => {
  // the case that was launched twice: failed after 90 s having used tokens and returned a result, its record since pruned
  const { w, id } = await itemBuilding(t, { jobById: async () => null });
  w.engine.takeNotes(P); // the set-up read-back
  const spec = w.launches[0];
  diedAfter(w, spec, 90_000);
  await w.engine.tick();
  const row = () => w.engine.dispatchRows(id)[0];
  assert.deepEqual([row().state, row().relaunched, w.engine.item(id).held], ["ended", 0, null], "not retried, not held");
  assert.equal(events(w, id, "work-retried").length, 0);
  const note = w.engine.takeNotes(P);
  assert.match(note, /#1 "Something is wrong" failed, and its record is gone.*not started again/);
  // the same box after a restart, then every back-off long past, with two dispatch calls at once: still one launch in all
  w.restart({ jobById: async () => null });
  await w.engine.tick();
  w.now += 3 * HOUR;
  await Promise.all([w.engine.dispatchDue(), w.engine.dispatchDue()]);
  await w.engine.tick();
  assert.equal(w.launches.length, 1, "the original launch only");
  assert.equal(row().state, "ended");
  assert.equal(w.engine.takeNotes(P), null, "said once");
});

test("a failed end is judged only once the task store can be read: an unreadable store judges nothing, and a restart then retries a proven zero-progress death (once, under concurrent dispatch)", async (t) => {
  const jobs = new Map();
  let readable = false;
  const { w, id } = await itemBuilding(t, { jobById: async (jid) => { if (!readable) throw new Error("store unreadable"); return jobs.get(jid) ?? null; } });
  w.engine.takeNotes(P);
  const spec = w.launches[0];
  diedAfter(w, spec, 2_000);
  await w.engine.tick();
  assert.deepEqual([w.engine.dispatchRows(id)[0].state, events(w, id, "end-checked").length], ["ended", 0], "not judged, not guessed at");
  assert.equal(w.engine.takeNotes(P), null);
  readable = true;
  jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "failed", error: "The usage limit has been reached", jobProgress: { usage: { tokens: 0 } } });
  w.restart();
  await w.engine.tick();
  assert.deepEqual([w.engine.dispatchRows(id)[0].state, w.engine.dispatchRows(id)[0].relaunched], ["waiting", 1], "the task provably did nothing: retried");
  w.now += 60 * MIN;
  await Promise.all([w.engine.dispatchDue(), w.engine.dispatchDue()]);
  assert.equal(w.launches.length, 2, "the original and exactly one retry");
});

test("a failed end whose record says it made progress, or left a result, is not retried", async (t) => {
  const jobs = new Map();
  const { w, id } = await itemBuilding(t, { jobById: async (jid) => jobs.get(jid) ?? null });
  const spec = w.launches[0];
  diedAfter(w, spec, 90_000);
  jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "failed", result: "did it", jobProgress: { usage: { tokens: 5000 } } });
  await w.engine.tick();
  assert.equal(w.engine.dispatchRows(id)[0].state, "ended");
  assert.equal(events(w, id, "work-retried").length, 0);
});

test("a task that has waited more than 2 hours to start is said to Manta once per 12 hours, with why; the item is never held and still starts when admitted", async (t) => {
  const { w, id } = await itemBuilding(t);
  // (itemBuilding launched it; start over with a launch the budget refuses)
  const other = await idOf(w, "Waiting item");
  w.launchResult = () => ({ ok: false, code: "BUDGET", error: "The background budget says to wait (level-cap)" });
  await w.engine.label(you, { item: other, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.engine.takeNotes(P); // the project's set-up read-back is not what is under test
  const wait = () => w.store.trackerHandle().get("SELECT * FROM tracker_wait");
  assert.deepEqual([wait().kind, wait().reason], ["budget", "The background budget says to wait (level-cap)"], "the reason is on the row");
  w.now += 90 * MIN;
  await w.engine.tick();
  assert.equal(w.engine.takeNotes(P), null, "not yet 2 hours");
  w.now += 60 * MIN;
  await w.engine.dispatchDue(); // refused again: the reason is renewed, the start of the wait is not
  await w.engine.tick();
  const note = w.engine.takeNotes(P);
  assert.match(note, /#2 "Waiting item" has waited 3 h to start \(the background budget says wait\)/);
  w.now += 60 * MIN;
  await w.engine.tick();
  assert.equal(w.engine.takeNotes(P), null, "once, not on every pass");
  w.now += 12 * HOUR;
  await w.engine.dispatchDue();
  await w.engine.tick();
  assert.match(w.engine.takeNotes(P), /has waited 16 h to start/, "again after 12 hours");
  assert.equal(w.engine.item(other).held, null, "a note, never a hold");
  w.launchResult = () => ({ ok: true });
  w.now += 60 * MIN;
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(other)[0].state, "launched", "it still starts when admitted");
  assert.equal(w.store.trackerHandle().get("SELECT COUNT(*) AS n FROM tracker_wait").n, 0, "and its reason is gone");
  void id;
});

test("a wait note is checked when it is delivered: one that has since started, closed or been held is dropped, and one still waiting says its current reason", async (t) => {
  const w = world(t);
  w.launchResult = () => ({ ok: false, code: "BUDGET", error: "The background budget says to wait (level-cap)" });
  const started = await idOf(w, "Starts"), closed = await idOf(w, "Closes"), held = await idOf(w, "Held"), still = await idOf(w, "Still waiting");
  for (const item of [started, closed, held, still]) await w.engine.label(you, { item, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.engine.takeNotes(P); // the set-up read-back
  w.now += 3 * HOUR;
  await w.engine.tick(); // four notes are queued, each "has waited 3 h"
  // before anyone is told: one starts, one's label is closed, one is held; the last is now refused for another reason
  w.launchResult = (spec) => (spec.itemId === started ? { ok: true } : { ok: false, code: "CAPACITY", error: "limit" });
  w.now += 11 * MIN;
  await w.engine.label(you, { item: closed, remove: ["L1"], note: "done" });
  w.store.trackerHandle().run("UPDATE item SET held=? WHERE id=?", JSON.stringify({ reason: "scope", text: "q", at: w.now }), held);
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(started)[0].state, "launched");
  const note = w.engine.takeNotes(P);
  assert.ok(note, "the item still waiting is told");
  assert.doesNotMatch(note, /Starts|Closes|Held/, "what resolved is not said");
  assert.match(note, /#4 "Still waiting" has waited 3 h to start \(every task slot is busy\)/, "its current reason");
  assert.equal(note.split("\n- ").length - 1, 1, "one line for it");
  assert.equal(w.engine.takeNotes(P), null, "and nothing left over");
});

test("a wait that was noted twice (12 hours apart) before anyone was told is said once, with the current duration", async (t) => {
  const w = world(t);
  w.launchResult = () => ({ ok: false, code: "BUDGET", error: "wait" });
  const a = await idOf(w, "Slow");
  await w.engine.label(you, { item: a, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.engine.takeNotes(P);
  w.now += 3 * HOUR;
  await w.engine.tick();
  w.now += 13 * HOUR;
  await w.engine.dispatchDue();
  await w.engine.tick();
  const note = w.engine.takeNotes(P);
  assert.equal(note.split("\n- ").length - 1, 1);
  assert.match(note, /has waited 16 h to start/);
});

test("the Fleet read carries the oldest refused wait of a project (since, why); none when nothing was refused", async (t) => {
  const w = world(t);
  const a = await idOf(w, "Queued item");
  await w.engine.label(you, { item: a, add: ["L1"], note: "n" });
  assert.equal("oldestWait" in w.engine.fleetView().projects[P].work, false, "queued but never refused: nothing to say");
  w.launchResult = () => ({ ok: false, code: "BUDGET", error: "The background budget says to wait (level-cap)" });
  await w.engine.dispatchDue();
  const since = w.now;
  w.now += 5 * HOUR;
  const b = await idOf(w, "Newer item");
  await w.engine.label(you, { item: b, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  assert.deepEqual(w.engine.fleetView().projects[P].work.oldestWait, { since, kind: "budget" }, "the longest-refused one speaks for the project");
});

test("the oldest label launches first, whatever each row's own due time is", async (t) => {
  const w = world(t);
  const a = await idOf(w, "Older item");
  await w.engine.label(you, { item: a, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  // the older row's task is cut off: its retry is due in an hour (the spacing of launches), later than the newer row's own time below
  await w.engine.jobEnded(endJob(w, w.launches[0], { status: "failed", endReason: "stalled" }));
  w.now += 5 * MIN;
  const b = await idOf(w, "Newer item");
  await w.engine.label(you, { item: b, add: ["L2"], note: "n" });
  w.now += 60 * MIN;
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.slice(1).map((l) => l.itemId), [a, b], "the older item's retry went before the newer item");
});

test("when a task ends, a launch refused for want of a slot is tried at once, not after its back-off; one refused for another reason keeps its back-off", async (t) => {
  const w = world(t);
  const a = await idOf(w, "Runs");
  await w.engine.label(you, { item: a, add: ["L1"], note: "n" });
  await w.engine.dispatchDue(); // launches[0] is running
  const slots = await idOf(w, "Wants a slot");
  const budget = await idOf(w, "Wants budget");
  w.launchResult = (spec) => (spec.itemId === slots ? { ok: false, code: "CAPACITY", error: "limit" } : { ok: false, code: "BUDGET", error: "wait" });
  await w.engine.label(you, { item: slots, add: ["L1"], note: "n" });
  await w.engine.label(you, { item: budget, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  for (let n = 0; n < 4; n += 1) { w.now += 11 * MIN; await w.engine.dispatchDue(); } // the back-off has grown to its longest
  assert.ok(w.engine.dispatchRows(slots)[0].next_at > w.now, "backed off");
  w.launchResult = () => ({ ok: true });
  await w.engine.jobEnded(endJob(w, w.launches[0])); // the running task ends
  assert.equal(w.engine.dispatchRows(slots)[0].next_at, w.now, "due now");
  assert.ok(w.engine.dispatchRows(budget)[0].next_at > w.now, "the budget's back-off is left alone");
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(slots)[0].state, "launched");
  assert.equal(w.engine.dispatchRows(budget)[0].state, "waiting");
});

test("a task waiting because every slot is busy, or for another reason, says so", async (t) => {
  const w = world(t);
  const a = await idOf(w, "Slots item");
  w.launchResult = () => ({ ok: false, code: "CAPACITY", error: "The box is running its limit of background tasks" });
  await w.engine.label(you, { item: a, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.engine.takeNotes(P); // the set-up read-back
  w.now += 3 * HOUR;
  await w.engine.tick();
  assert.match(w.engine.takeNotes(P), /has waited 3 h to start \(every task slot is busy\)/);
  const b = await idOf(w, "Odd item");
  w.launchResult = () => ({ ok: false, error: "no folder for this project" });
  await w.engine.label(you, { item: b, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += 3 * HOUR;
  await w.engine.tick();
  assert.match(w.engine.takeNotes(P), /\(the last try failed: no folder for this project\)/);
});

// An item whose L2 handler ended without naming next (no follow-up turn wired): held for no-next-label.
async function heldWithoutNext(t) {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "n" });
  await w.engine.dispatchDue();
  const spec = w.launches[0];
  await w.engine.jobEnded(endJob(w, spec));
  return { w, id, spec };
}
// Two minutes later: no follow-up turn was sent, nothing is held, and the item moved on to L3.
async function expectMovedOnQuietly(w, id, state) {
  w.now += 120_000;
  await w.engine.tick();
  assert.equal(state.nudges.length, 0);
  assert.equal(w.engine.item(id).held, null);
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L3"]);
}

test("a late label from the session that handled this label's round is accepted after its job ended, and clears the hold it left", async (t) => {
  const { w, id, spec } = await heldWithoutNext(t); // no follow-up turn is wired here: the item is held at once
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  const out = await w.engine.label(lateOf(spec), { item: id, next: "L3", note: "verdict: approve" });
  assert.deepEqual(out.item.labels.map((l) => l.name), ["L3"], "L2 closed, L3 added");
  assert.equal(w.engine.item(id).held, null, "the hold for this round is cleared");
  await w.engine.dispatchDue();
  assert.equal(w.launches.at(-1).label.name, "L3", "and the next label's handler starts");
});

test("roundOfSession names the launch row whose CURRENT session it is, with its handler, job and whether the round is still open; a retired session, an unknown one and a waiting row name nothing", async (t) => {
  const { w, id, spec } = await heldWithoutNext(t);
  const dispatch = sql(w, "SELECT id FROM dispatch WHERE job_id=?", spec.ids.jobId).id;
  const expected = { dispatchId: dispatch, itemId: id, number: 1, project: P, labelId: spec.label.id, round: 1, handler: spec.handler, jobId: spec.ids.jobId, state: "ended", open: true };
  assert.deepEqual(w.engine.roundOfSession(spec.ids.childSessionId), expected, "the task has ended and nothing else remembers it: the row still does");
  assert.equal(w.engine.roundOfSession("ses_nobody"), null);
  assert.equal(w.engine.roundOfSession(""), null);
  assert.equal(w.engine.roundOfSession(undefined), null);
  // closing the step leaves the row, and says so: the round is no longer open
  await w.engine.label(lateOf(spec), { item: id, next: "L3", note: "verdict" });
  assert.equal(w.engine.roundOfSession(spec.ids.childSessionId).open, false);
  // a retry mints a new session on the row: the old one is retired, the new one (not launched yet: the row waits) names nothing
  sql(w, "UPDATE dispatch SET state='waiting', session_id='ses_new' WHERE id=?", dispatch);
  assert.equal(w.engine.roundOfSession(spec.ids.childSessionId), null, "retired");
  assert.equal(w.engine.roundOfSession("ses_new"), null, "a row that waits has no session yet");
  sql(w, "UPDATE dispatch SET state='launched' WHERE id=?", dispatch);
  assert.equal(w.engine.roundOfSession("ses_new").jobId, spec.ids.jobId);
});

test("a late label from another session, for an older round, or on an item held for another reason is refused", async (t) => {
  const { w, id, spec } = await heldWithoutNext(t);
  // another session (a job that never handled this label's round)
  await rejects(w.engine.label(lateOf(spec, { jobId: "job_other" }), { item: id, next: "L3", note: "x" }), "NOT_ALLOWED", /isn't the handler/);
  assert.equal(w.engine.item(id).held.reason, "no-next-label", "nothing changed");
  // a question the user has not answered is not this handler's to clear
  await w.engine.set(you, { item: id, ask: null });
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "which one?" } });
  await rejects(w.engine.label(lateOf(spec), { item: id, next: "L3", note: "x" }), "NOT_ALLOWED", /waiting on you/);
  assert.equal(w.engine.item(id).held.reason, "scope");
  // an older round: the label was closed and added again, so round 1's session has no say in round 2
  await w.engine.set(you, { item: id, ask: null });
  await w.engine.label(you, { item: id, remove: ["L2"], note: "restart" });
  await w.engine.label(you, { item: id, add: ["L2"], note: "again" });
  await rejects(w.engine.label(lateOf(spec), { item: id, next: "L3", note: "x" }), "NOT_ALLOWED", /is over; a later round/);
  assert.deepEqual(w.engine.item(id).labels.map((l) => [l.name, l.round]), [["L2", 2]]);
});

test("an idle handler that ended without naming next gets exactly one follow-up turn, then the item is held with its last report once that turn has ended", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  await w.engine.jobEnded(endJob(w, spec));
  assert.equal(state.nudges.length, 1, "one follow-up turn");
  assert.equal(state.nudges[0].sessionId, spec.ids.childSessionId, "to the same session");
  assert.match(state.nudges[0].text, /item #1/);
  assert.match(state.nudges[0].text, /tracker_label/);
  assert.match(state.nudges[0].text, /"L3"/, "the allowed next labels are named");
  assert.equal(w.engine.item(id).held, null, "not held yet: the nudge may be answered");
  // the nudged turn is running: no verdict on it, however long it takes, and no second nudge
  state.working = true;
  w.now += 600_000;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null);
  // the turn has ended (its reply is complete), the session is idle and the label is still open: now it is held
  state.working = false;
  state.answered = true;
  await w.engine.tick();
  const held = w.engine.item(id).held;
  assert.equal(held.reason, "no-next-label");
  assert.match(held.text, /Verdict: approve, tests pass\./, "the hold carries the handler's last report");
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(state.nudges.length, 1, "never a second nudge for this round");
  assert.equal(events(w, id, "held").length, 1);
});

test("the hold falls back to the report the job ended with when the session can't be read; a follow-up that can't be sent is retried as the same message, however long, and held only when it is definitely refused", async (t) => {
  const first = await itemHandled(t, { lastReport: async () => { throw new Error("opencode is down"); } });
  await first.w.engine.jobEnded(endJob(first.w, first.spec, { result: "Ended with: all green, ship it." }));
  first.state.answered = true;
  await first.w.engine.tick();
  assert.match(first.w.engine.item(first.id).held.text, /Ended with: all green, ship it\./);
  const broken = await itemHandled(t);
  broken.state.failSends = 1000;
  await broken.w.engine.jobEnded(endJob(broken.w, broken.spec, { result: "Reviewed." }));
  assert.equal(broken.w.engine.item(broken.id).held, null, "a send that failed is not a turn that ended");
  broken.w.now += 31_000; // longer than the old timer: the send is still not delivered
  await broken.w.engine.tick();
  assert.equal(broken.w.engine.item(broken.id).held, null);
  assert.equal(broken.state.nudges.length >= 2, true, "sent again on the next pass");
  assert.equal(new Set(broken.state.nudges.map((n) => n.messageId)).size, 1, "always the same message id");
  assert.equal(broken.w.warnings.some((m) => /follow-up/.test(m)), true, "loudly");
  // an outage that lasts longer than the old give-up time is still an outage, not a verdict: the first pass after it sends again
  broken.w.now += LONG;
  await broken.w.engine.tick();
  assert.equal(broken.w.engine.item(broken.id).held, null, "a transport failure is retried, never turned into a hold by the clock");
  // the service answers, but the session refuses the message for good (it is gone): that is a definite failure
  broken.state.failSends = 0;
  broken.state.refuse = Object.assign(new Error("opencode sendPrompt 404: no such session"), { status: 404 });
  await broken.w.engine.tick();
  const held = broken.w.engine.item(broken.id).held;
  assert.equal(held.reason, "no-next-label");
  assert.match(held.text, /no such session/);
  assert.match(held.text, /Verdict: approve, tests pass\./);
});

test("the first pass after an outage longer than five minutes sends the follow-up again instead of holding, and the turn it starts is judged when it has ended", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  state.failSends = 2; // the claim is made, then opencode is unreachable for a while
  await w.engine.jobEnded(endJob(w, spec));
  w.now += LONG;
  await w.engine.tick(); // its second failed send: still down
  assert.equal(w.engine.item(id).held, null);
  w.now += LONG;
  await w.engine.tick(); // back up: delivered
  assert.equal(w.engine.item(id).held, null, "delivered, its turn has not ended");
  assert.equal(state.inSession.size, 1);
  assert.equal(new Set(state.nudges.map((n) => n.messageId)).size, 1, "always the same message");
  state.answered = true;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "no-next-label", "held once the reminder's turn has ended with no label");
});

test("a follow-up that is in the session but has no finished turn yet is never an ending, however long: only a finished reply to it holds the item", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  await w.engine.jobEnded(endJob(w, spec)); // sent and in the session; the session reads idle, and the turn has not shown up yet
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "idle + delivered is not 'its turn has ended': it may be starting between the two checks");
  w.now += LONG; // still no turn: queued behind other work the activity check can't see
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "a turn that is slow to start is not a turn that ended with no label");
  state.working = true; // the turn starts and runs a long time
  w.now += LONG;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "a running turn is never judged");
  state.working = false; // it ends without a label and its reply is complete
  state.answered = true;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  assert.equal(state.nudges.length, 1, "never a second follow-up");
});

test("a follow-up that waited more than five minutes behind a running turn is not given up on when the session goes idle", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  state.failSends = 1; // not delivered at the end
  await w.engine.jobEnded(endJob(w, spec));
  state.working = true; // the handler's own work (e.g. a command it started) runs for ten minutes
  w.now += LONG;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null);
  state.working = false;
  await w.engine.tick(); // idle again: the message is sent (again), not held
  assert.equal(w.engine.item(id).held, null);
  assert.equal(state.inSession.size, 1);
});

test("a follow-up the service accepted but that is not in the session is not a definite failure: it is sent again as the same message on every pass, never held by the clock", async (t) => {
  let appears = false;
  const { w, id, spec, state } = await itemHandled(t, { nudge: async (n) => { state.nudges.push(n); if (appears) state.inSession.add(n.messageId); } });
  await w.engine.jobEnded(endJob(w, spec));
  assert.equal(state.nudges.length, 1);
  w.now += LONG;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "accepted and missing for a long time is still 'not delivered yet'");
  assert.equal(state.nudges.length >= 2, true, "sent again");
  assert.equal(new Set(state.nudges.map((n) => n.messageId)).size, 1, "as the same message");
  appears = true; // it is delivered at last
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "in the session, its turn has not ended");
  state.answered = true;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
});

test("a follow-up that was claimed but not sent before a restart is sent once afterwards, as the same message, and not judged before it is in the session", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  state.failSends = 1; // the process is gone before the send: the claim is on disk, the message is not in the session
  await w.engine.jobEnded(endJob(w, spec));
  const claimed = events(w, id, "handler-nudged").map((e) => JSON.parse(e.data).messageId);
  assert.equal(claimed.length, 1);
  w.now += 31_000;
  w.restart();
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "30 s after the claim is not an answer");
  assert.deepEqual(state.nudges.map((n) => n.messageId), [claimed[0], claimed[0]], "the same message, sent again");
  assert.equal(state.inSession.size, 1, "one follow-up turn in the session");
  await w.engine.tick();
  assert.equal(state.nudges.length, 2, "once it is in the session it is not sent again");
  state.answered = true;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "no-next-label", "and when its turn has ended the item is held");
});

test("a failed read of the handler's activity at its end does not strand the round: the owed decision is on disk and the next pass, even after a restart, takes it", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  state.reads.working = new Error("timed out");
  await w.engine.jobEnded(endJob(w, spec));
  assert.equal(state.nudges.length, 0, "not knowing is not idle");
  assert.equal(w.engine.item(id).held, null);
  assert.equal(events(w, id, "handler-owed").length, 1, "the decision owed was written with the end");
  state.reads.working = null;
  w.restart();
  await w.engine.tick();
  assert.equal(state.nudges.length, 1, "the next pass reads again and sends the follow-up");
  assert.equal(w.engine.item(id).held, null);
});

test("a handler that resumed in a new session is watched, reminded and reported in that session, not the one the dispatch started with", async (t) => {
  const { w, id, spec, state } = await itemHandled(t, { working: (sid) => sid === "ses_resumed" });
  const ended = endJob(w, spec, { childSessionID: "ses_resumed" });
  await w.engine.jobEnded(ended);
  assert.equal(state.nudges.length, 0, "the resumed session is still working: not idle, so no follow-up");
  assert.deepEqual([...new Set(state.workingAsked)], ["ses_resumed"]);
  state.working = false;
  await w.engine.tick();
  assert.equal(state.nudges.length, 1);
  assert.equal(state.nudges[0].sessionId, "ses_resumed");
  state.answered = true;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  assert.equal(state.reportAsked, "ses_resumed");
});

test("a nudged handler that names next is accepted, nothing is held, and the sweep leaves it alone", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  await w.engine.jobEnded(endJob(w, spec));
  await w.engine.label(lateOf(spec), { item: id, next: "L3", note: "approved" });
  w.now += 120_000;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null);
  assert.equal(state.nudges.length, 1);
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L3"]);
});

test("a handler that ran on a machine and named no next label: held at once with its report; its session is never looked for on the box", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  await w.engine.jobEnded(endJob(w, spec, { place: { on: "machine" }, result: "Tests pass, no verdict." }));
  assert.equal(state.nudges.length + state.workingAsked.length, 0);
  assert.equal(state.reportAsked, undefined);
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  assert.match(w.engine.item(id).held.text, /Tests pass, no verdict\./);
});

test("a handler that names next before its job ends is unaffected: no follow-up turn, no hold", async (t) => {
  const { w, id, spec, state } = await itemHandled(t);
  await w.engine.label(dutyOf(id, spec.label.id), { item: id, next: "L3", note: "done" });
  await w.engine.jobEnded(endJob(w, spec));
  await expectMovedOnQuietly(w, id, state);
});

// the job's end with `make test` recorded on it (`facts`: what else the end says of it)
const endedRunning = (w, spec, facts = {}) => endJob(w, spec, { commandsAtEnd: { checked: true, ...facts, running: [{ command: "make test", startedAt: T0 }] } });

test("a handler whose session still has a command running is not finished: nothing is held or nudged until the session is idle", async (t) => {
  const { w, id, spec, state } = await itemHandled(t, { working: true });
  // the job ended while its background command was still running (the fact the job's end records)
  await w.engine.jobEnded(endedRunning(w, spec));
  assert.equal(w.engine.item(id).held, null);
  assert.equal(state.nudges.length, 0);
  w.now += 120_000;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "still working");
  assert.equal(state.nudges.length, 0);
  // the command finishes, the session wakes, writes its verdict and names next: accepted, and no follow-up was ever needed
  await w.engine.label(lateOf(spec), { item: id, next: "L3", note: "verdict after the run" });
  state.working = false;
  await expectMovedOnQuietly(w, id, state);
});

test("a handler whose command the box stopped at its end is not still working: it gets the follow-up at once", async (t) => {
  const { w, spec, state } = await itemHandled(t);
  await w.engine.jobEnded(endedRunning(w, spec, { stopped: "wait" }));
  assert.equal(state.nudges.length, 1);
});

test("a handler that is idle once its command ended, and still names nothing, gets the one follow-up and then the hold", async (t) => {
  const { w, id, spec, state } = await itemHandled(t, { working: true });
  await w.engine.jobEnded(endedRunning(w, spec));
  state.working = false;
  await w.engine.tick();
  assert.equal(state.nudges.length, 1);
  state.working = true; // the nudged turn runs
  w.now += 120_000;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null, "a turn in flight is not an ending");
  state.working = false;
  state.answered = true;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  assert.equal(state.nudges.length, 1);
});

test("a label with no label allowed after it has nothing to name: it is held at once, with the last report", async (t) => {
  const state = { nudges: [] };
  const { w, id } = await itemBuilding(t, { nudge: async (n) => { state.nudges.push(n); }, nudgeState: async () => "found", sessionWorking: async () => false, lastReport: async () => "Built it." }); // L3 lists no next label
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  assert.equal(state.nudges.length, 0);
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  assert.match(w.engine.item(id).held.text, /Built it\./);
});

test("a code version from a handler's task closes the label the rule names and adds the next one, with one new launch", async (t) => {
  const { w, id } = await itemBuilding(t);
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
  assert.equal(events(w, id, "code-version").length, 1);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.equal(w.launches[1].label.name, "L4");
  assert.equal(w.engine.item(id).held, null, "closed by the rule, so nothing is held");
  // the same from a machine, where a task has no worktree on the box
  const far = await itemBuilding(t);
  await far.w.engine.jobEnded(endJob(far.w, far.w.launches[0], { place: { on: "machine" }, worktree: null, baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(far.w.engine.item(far.id).labels.map((l) => l.name), ["L4"]);
  // a task that ended on the commit it began on left no code version
  const other = await idOf(w, "Other");
  await w.engine.label(you, { item: other, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[2], { worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "a".repeat(40) }));
  assert.equal(events(w, other, "code-version").length, 0);
});

for (const status of ["stopped", "failed"]) {
  test(`a ${status} task that left a commit hasn't finished its step: its label stays and no rule moves the item on${status === "failed" ? "; the commit is still a fact of the item" : ""}`, async (t) => {
    const { w, id } = await itemBuilding(t);
    await w.engine.jobEnded(endJob(w, w.launches[0], { status, worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
    await w.engine.dispatchDue();
    assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L3"]);
    assert.equal(events(w, id, "code-version").length, status === "stopped" ? 0 : 1);
    assert.equal(w.launches.length, 1);
  });
}

test("a failed task whose label the handler had already closed still gets the code version's next step", async (t) => {
  const { w, id } = await itemBuilding(t);
  await w.engine.label(you, { item: id, remove: ["L3"], note: "done" });
  await w.engine.jobEnded(endJob(w, w.launches[0], { status: "failed", worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
});

test("a build cut off with a commit stays in its step and is launched again to go on from the run that was cut off", async (t) => {
  const { w, id } = await itemBuilding(t);
  w.launchResult = () => ({ ok: true, sessionId: "ses_first" });
  await w.engine.jobEnded(endJob(w, w.launches[0], { status: "failed", endReason: "stalled", worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L3"]);
  assert.equal(w.launches[0].resume, null, "a first launch goes on from nothing");
  w.now += HOUR;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.equal(w.launches[1].resume, w.launches[0].ids.jobId);
  assert.equal(w.engine.roundOfSession("ses_first").jobId, w.launches[1].ids.jobId, "the row follows the session the launch really runs in");
});

const A = "a".repeat(40), B = "b".repeat(40);
/** An item whose L3 task made a commit (which moved it to L4) and whose L4 then sent it back to L3: the second round of L3 is queued. */
async function sentBack(t, extra) {
  const w = world(t, extra);
  const id = await idOf(w);
  w.launchResult = (spec) => ({ ok: true, sessionId: spec.label.name === "L3" ? "ses_build" : "ses_look" }); // a continued round runs in the same session
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: A, endHead: B }));
  await w.engine.dispatchDue();
  await w.engine.label(you, { item: id, add: ["L3"], remove: ["L4"], note: "fix these" });
  return { w, id };
}

test("a later round of a step goes on from the run that made its commits, not from the start", async (t) => {
  const { w, id } = await sentBack(t);
  await w.engine.dispatchDue();
  const round2 = w.launches.at(-1);
  assert.deepEqual([round2.label.name, round2.round], ["L3", 2]);
  assert.equal(round2.resume, w.launches[0].ids.jobId);
  assert.deepEqual(round2.earlier, { jobId: w.launches[0].ids.jobId, commitSha: B });
  assert.equal(w.engine.roundOfSession("ses_build").round, 2, "the session now handles the new round, not the ended one");
  // the other step's first round follows nothing
  assert.equal(w.launches[1].resume, null);
  assert.equal(w.launches[1].earlier, undefined);
});

test("a later round whose earlier commits are already in the default branch starts afresh", async (t) => {
  const { w } = await sentBack(t, { landed: async (_project, versions) => versions.length === 1 && versions[0].commitSha === B });
  await w.engine.dispatchDue();
  assert.equal(w.launches.at(-1).resume, null);
  assert.equal(w.launches.at(-1).earlier, undefined);
});

test("a later round that commits nothing new records no version and moves nothing on; a commit of its own does", async (t) => {
  const { w, id } = await sentBack(t);
  await w.engine.dispatchDue();
  // the continued task's record keeps the first round's starting commit
  await w.engine.jobEnded(endJob(w, w.launches.at(-1), { worktree: "/wt/x", baseSha: A, endHead: B }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L3"]);
  assert.equal(events(w, id, "code-version").length, 1);

  const other = await sentBack(t);
  await other.w.engine.dispatchDue();
  await other.w.engine.jobEnded(endJob(other.w, other.w.launches.at(-1), { worktree: "/wt/x", baseSha: A, endHead: "c".repeat(40) }));
  assert.deepEqual(other.w.engine.item(other.id).labels.map((l) => l.name), ["L4"]);
  assert.equal(events(other.w, other.id, "code-version").length, 2);
});

test("a later round that was cut off is retried from its own run, and still knows the earlier commits", async (t) => {
  const { w } = await sentBack(t);
  await w.engine.dispatchDue();
  const first = w.launches.at(-1);
  await w.engine.jobEnded(endJob(w, first, { status: "failed", endReason: "stalled", worktree: "/wt/x", baseSha: A, endHead: B }));
  w.now += HOUR;
  await w.engine.dispatchDue();
  assert.equal(w.launches.at(-1).resume, first.ids.jobId);
  assert.equal(w.launches.at(-1).earlier.commitSha, B);
});

test("after a restart, a launch found running keeps the session its task really runs in", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  w.launchResult = (spec) => { w.jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "running", tracker: spec.tracker, childSessionID: "ses_continued" }); throw new Error("cut"); };
  await w.engine.dispatchDue();
  await w.engine.recover();
  assert.equal(w.engine.roundOfSession("ses_continued").jobId, w.launches[0].ids.jobId);
});

test("a stopped task whose label was closed just before the stop adds and launches nothing", async (t) => {
  const { w, id } = await itemBuilding(t);
  await w.engine.label(you, { item: id, remove: ["L3"], note: "n" });
  await w.engine.jobEnded(endJob(w, w.launches[0], { status: "stopped", worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  await w.engine.dispatchDue();
  assert.deepEqual(w.engine.item(id).labels, []);
  assert.equal(events(w, id, "code-version").length, 0);
  assert.equal(w.launches.length, 1);
});

test("a label nobody can take is refused for a person, and for a rule it lands with the item held", async (t) => {
  const w = world(t);
  w.seats = new Set(["h1", "h2", "h3"]); // nobody holds L4
  const id = await idOf(w);
  await rejects(w.engine.label(you, { item: id, add: ["L4"], note: "n" }), "NO_HANDLER", /Pick another label/);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b" }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
  assert.equal(w.engine.item(id).held.reason, "no-handler");
  assert.equal(w.engine.dispatchRows(id).filter((r) => r.handler === "h4").length, 0);
});

test("a label handled by Manta itself starts no task", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L5"], note: "n" });
  assert.equal(w.engine.dispatchRows(id).length, 0);
});

test("the deadline restarts only on progress: comments, suggestions, re-files and chaser passes leave it alone", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Watch me", filer("f1"));
  const unsorted = w.engine.deadlineOf(id);
  assert.equal(unsorted, T0 + UNSORTED_MS);
  w.now += HOUR;
  await w.engine.comment({ kind: "chaser", id: "manta" }, { item: id, text: "ping" });
  await w.engine.suggest(filer("f2"), { item: id, priority: "high" });
  await w.engine.file(filer("f3"), { title: "Watch me", why: "again", dedupeKey: undefined }).catch(() => {});
  assert.equal(w.engine.deadlineOf(id), unsorted, "none of these is progress");
  // sorting clears it (a sorted open item waits for a handler, not a chaser), then a launch makes it active: a 24 h deadline
  await w.engine.set(you, { item: id, priority: "normal" });
  assert.equal(w.engine.deadlineOf(id), null);
  await w.engine.label(you, { item: id, add: ["L1", "L2"], note: "n" });
  await w.engine.dispatchDue();
  const active = w.engine.deadlineOf(id);
  assert.equal(active, w.now + ACTIVE_MS);
  w.now += 2 * HOUR;
  await w.engine.comment(you, { item: id, text: "a comment" });
  assert.equal(w.engine.deadlineOf(id), active, "a comment on an active item does not restart it");
  // progress: a handler closing its label
  await w.engine.label(dutyOf(id, labelId(w, "L1")), { item: id, remove: ["L1"], note: "done" });
  assert.equal(w.engine.deadlineOf(id), w.now + ACTIVE_MS, "a label closed is progress");
});

test("stalled items are chased as one batch per project; a budget refusal leaves them waiting; chased twice with no progress, the third time asks the user", async (t) => {
  const w = world(t);
  const ids = [];
  for (const n of [1, 2, 3]) ids.push(await idOf(w, `Stalled ${n}`));
  await stallItems(w, ids);
  w.askResult = () => ({ ok: false, code: "budget" });
  await w.engine.tick();
  assert.equal(w.asks.length, 1, "one call for all three");
  assert.equal(events(w, ids[0], "chased").length, 0, "the budget said wait: nothing was counted");
  w.now += BUDGET_RETRY_MS; // the budget's back-off is over
  w.askResult = (prompt) => ({ ok: true, text: JSON.stringify([{ item: 1, comment: "Is this still going?" }]) });
  await w.engine.tick();
  assert.equal(w.asks.length, 2);
  assert.deepEqual(ids.map((id) => events(w, id, "chased").length), [1, 1, 1]);
  assert.equal(events(w, ids[0], "commented").length, 1);
  const stillDue = w.engine.deadlineOf(ids[0]);
  assert.equal(stillDue, T0 + ACTIVE_MS, "a chaser pass does not restart the clock");
  w.now += ACTIVE_MS + 1;
  await w.engine.tick();
  assert.deepEqual(ids.map((id) => events(w, id, "chased").length), [2, 2, 2]);
  w.now += ACTIVE_MS + 1;
  await w.engine.tick();
  assert.equal(w.asks.length, 3, "not asked a third time");
  for (const id of ids) {
    assert.equal(w.engine.item(id).held.reason, "stuck");
    assert.match(w.engine.item(id).held.text, /has been stuck since 20/);
  }
});

test("when the budget says wait, no model call is made again for BUDGET_RETRY_MS, for the sorter and the chaser alike, and the reason is logged once", async (t) => {
  const w = world(t);
  const [a, b] = [await idOf(w, "Alpha"), await idOf(w, "Beta")];
  await w.engine.set(you, { item: b, priority: "normal" });
  await w.engine.label(you, { item: b, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += ACTIVE_MS + SORT_DEBOUNCE_MS + 1; // the sorter's pause is over and the working item has stalled: both are due
  w.askResult = () => ({ ok: false, code: "budget", reason: "window-busy" });
  await w.engine.tick();
  assert.equal(w.asks.length, 1, "the first refusal ends the pass: neither the sorter nor the chaser asks again");
  assert.equal(w.warnings.filter((m) => /window-busy/.test(m)).length, 1, "the budget's reason is in the log");
  for (const gap of [31_000, 60_000, 3 * 60_000]) { // 4 min 31 s in all: still inside the back-off
    w.now += gap;
    await w.engine.tick();
  }
  assert.equal(w.asks.length, 1, "the 30 s retry timer ticks but asks nothing while the budget is backing off");
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", a).sort_due_at, "the item is still due");
  w.now += BUDGET_RETRY_MS;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 1, priority: "high" }]) });
  await w.engine.tick();
  assert.ok(w.asks.length >= 2, "asked again once the back-off is over");
  assert.equal(w.engine.item(a).priority, "high");
});

test("a low-priority item's deadline wakes nothing", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set(you, { item: id, priority: "low" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += 3 * ACTIVE_MS;
  w.askResult = () => ({ ok: true, text: "[]" });
  await w.engine.tick();
  assert.equal(w.asks.length, 0);
});

test("the sorter is one call per project after a 10 minute pause; one bad choice is discarded and the rest apply; the budget saying no loses nothing", async (t) => {
  const w = world(t);
  const [a, b, c] = [await idOf(w, "Alpha"), await idOf(w, "Beta"), await idOf(w, "Gamma")];
  await w.engine.tick();
  assert.equal(w.asks.length, 0, "not before the pause");
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: false, code: "budget" });
  await w.engine.tick();
  assert.equal(w.asks.length, 1);
  assert.equal(w.engine.item(a).priority, null);
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", a).sort_due_at, "still due");
  w.now += BUDGET_RETRY_MS;
  w.askResult = () => ({ ok: true, text: "```json\n" + JSON.stringify([
    { item: 1, priority: "high", owner: "h1", labels: ["L2"] },
    { item: 2, priority: "normal", labels: ["a label that is not in the list"] },
    { item: 3, drop: { reason: "" } },
  ]) + "\n```" });
  await w.engine.tick();
  assert.equal(w.asks.length, 2, "one call for the three");
  assert.deepEqual([w.engine.item(a).priority, w.engine.item(a).owner, w.engine.item(a).labels.map((l) => l.name)], ["high", "h1", ["L2"]]);
  assert.equal(w.engine.item(b).priority, null, "an unknown label discards that item's choice");
  assert.equal(w.engine.item(c).state, "open", "a drop without a reason is discarded");
  assert.match(w.asks[1], /Labels .*"L1".*"L5"/);
  assert.deepEqual({ ...sql(w, "SELECT COUNT(*) AS n, MIN(number) AS first FROM item WHERE sort_due_at IS NOT NULL") }, { n: 1, first: 2 }, "every item had its turn but the one whose choice was discarded as invalid: it keeps its wake");
});

test("the sorter and the chaser tell the ask which answer they expect, so an unreadable reply can be retried at once", async (t) => {
  const w = world(t);
  const ids = [await idOf(w, "Alpha"), await idOf(w, "Beta")];
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: "[]" });
  await w.engine.tick();
  assert.deepEqual(w.askOpts, [{ kind: "sort" }]);
  await stallItems(w, ids);
  await w.engine.tick();
  assert.deepEqual(w.askOpts.at(-1), { kind: "chase" });
});

/** Two items due for the sorter, and what the model will answer for them. */
async function sortedTwo(w, reply) {
  const ids = [await idOf(w, "Alpha"), await idOf(w, "Beta")];
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify(reply) });
  return ids;
}

test("an entry that doesn't match the format is logged by item number, and the entries that do match still apply", async (t) => {
  const w = world(t);
  const [a, b] = await sortedTwo(w, [{ item: 1, priority: "high" }, { item: 2, priority: "urgent-ish" }, { priority: "low" }]);
  await w.engine.tick();
  assert.equal(w.engine.item(a).priority, "high");
  assert.equal(w.engine.item(b).priority, null);
  const lines = w.warnings.filter((m) => m.includes("didn't match the format"));
  assert.equal(lines.length, 1, "one line per batch");
  assert.match(lines[0], /the sort batch for .*: 2 entries didn't match the format \(items #2, none\)/);
});

test("a chaser entry that doesn't match the format is logged too", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Stalled");
  await w.engine.set(you, { item: id, priority: "normal" }); await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += ACTIVE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 1, comment: "" }]) });
  await w.engine.tick();
  assert.match(w.warnings.join("\n"), /the chase batch for .*: 1 entries didn't match the format \(items #1\)/);
});

test("a reply the runner gave up on after its retry is logged with the start of what the model said, and waits the usual 30 minutes", async (t) => {
  const w = world(t);
  await idOf(w, "Alpha");
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: false, code: "schema-invalid", text: "Tracker sorter schema triage" });
  await w.engine.tick();
  assert.match(w.warnings.join("\n"), /the sort batch for .* was discarded: the reply was not JSON \(reply began: Tracker sorter schema triage\)/);
  const asked = w.asks.length;
  w.now += 30 * 60_000 - 1;
  await w.engine.tick();
  assert.equal(w.asks.length, asked, "not asked again before the pause is over");
});

test("the sorter and chaser alike keep their items due when the runner's retry is refused by the budget", async (t) => {
  const w = world(t);
  const a = await idOf(w, "Alpha");
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: false, code: "budget", reason: "window-busy" });
  await w.engine.tick();
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", a).sort_due_at, "still due");
  assert.equal(w.warnings.filter((m) => m.includes("was discarded")).length, 0, "waiting, not discarding");
});

test("the sorter can merge into an older item, drop with a reason, or ask the user", async (t) => {
  const w = world(t);
  const [a, b, c, d] = [await idOf(w, "Alpha"), await idOf(w, "Beta"), await idOf(w, "Gamma"), await idOf(w, "Delta")];
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 2, mergeInto: 1 }, { item: 3, drop: { reason: "already fixed" } }, { item: 4, ask: { reason: "scope", text: "Do you want all of it?" } }]) });
  await w.engine.tick();
  assert.equal(w.engine.item(b).state, "dropped"); assert.equal(w.engine.item(b).mergedInto, 1);
  assert.equal(w.engine.item(c).dropReason, "already fixed");
  assert.deepEqual([w.engine.item(d).held.reason, w.engine.item(d).held.text], ["scope", "Do you want all of it?"]);
  assert.equal(w.engine.item(a).state, "open");
});

test("the sorter can close an item as done with a reason: state done, the sorter as actor, one state-set event", async (t) => {
  const w = world(t);
  const [a, b] = await sortedTwo(w, [{ item: 1, close: { reason: "shipped in v1" } }]);
  await w.engine.tick();
  assert.equal(w.engine.item(a).state, "done");
  assert.equal(events(w, a, "state-set").length, 1);
  assert.equal(events(w, a, "state-set")[0].data, JSON.stringify({ state: "done", reason: "shipped in v1" }));
  assert.equal(actorOfLast(w, a, "state-set").kind, "sorter");
  assert.equal(w.engine.item(b).state, "open", "the other item is untouched");
  assert.equal(sql(w, "SELECT sort_due_at FROM item WHERE id=?", a).sort_due_at, null);
});

test("a sorter entry with close and another choice is refused whole: one choice per item", async (t) => {
  const w = world(t);
  const a = await idOf(w, "Alpha");
  await sortWith(w, [{ item: 1, priority: "high", close: { reason: "shipped" } }]);
  assert.deepEqual([w.engine.item(a).state, w.engine.item(a).priority], ["open", null]);
  assert.match(w.warnings.join("\n"), /a sorter choice for #1 was discarded: one choice per item/);
});

test("closing an item the box had paused for the sorter ends the hold with it", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  await sortWith(w, [{ item: 1, close: { reason: "the work is finished" } }]);
  assert.deepEqual([w.engine.item(id).state, w.engine.item(id).held], ["done", null]);
  assert.deepEqual(waitsOf(w), []);
});

test("an entry the format refuses is logged with the first schema rule it broke", async (t) => {
  const w = world(t);
  await idOf(w, "Alpha");
  await sortWith(w, [{ item: 1, state: "done" }]);
  assert.match(w.warnings.join("\n"), /the sort batch for .*: 1 entries didn't match the format \(items #1\): #1 \/state additionalProperties/);
});

test("a dated item is hidden and wakes nothing until its date; then it is visible and due for sorting", async (t) => {
  const w = world(t);
  const date = new Date(T0 + 7 * 24 * HOUR).toISOString().slice(0, 10);
  const r = await w.engine.file(filer("a"), { title: "Check signup conversion", why: "a week after launch", notBefore: date });
  assert.equal((await w.engine.read(you, {})).items.length, 0, "hidden");
  assert.equal((await w.engine.read(you, { includeHidden: true })).items.length, 1);
  assert.equal(w.engine.deadlineOf(r.item.id), null);
  assert.equal(sql(w, "SELECT sort_due_at FROM item WHERE id=?", r.item.id).sort_due_at, null);
  w.now += 6 * 24 * HOUR;
  await w.engine.tick();
  assert.equal((await w.engine.read(you, {})).items.length, 0, "still hidden");
  w.now += 2 * 24 * HOUR;
  await w.engine.tick();
  assert.equal((await w.engine.read(you, {})).items.length, 1);
  assert.equal(events(w, r.item.id, "due").length, 1);
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", r.item.id).sort_due_at);
  assert.ok(w.engine.deadlineOf(r.item.id) > w.now);
  await w.engine.tick();
  assert.equal(events(w, r.item.id, "due").length, 1, "due once");
});

test("a dropped or finished item's waiting launches are ended, not left waiting for ever", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.set(you, { item: id, state: "dropped", reason: "not needed" });
  assert.equal(w.engine.dispatchRows(id)[0].state, "ended");
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0);
});

test("recovery closes out a launched row whose task ended while the box was down", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const spec = w.launches[0];
  w.jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "done", tracker: spec.tracker });
  w.restart();
  await w.engine.start();
  assert.equal(w.engine.dispatchRows(id)[0].state, "ended");
  assert.equal(events(w, id, "work-ended").length, 1);
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
});

test("an item whose code landed and that has no label open is done", async (t) => {
  const { w, id } = await itemBuilding(t, { landed: async (_project, versions) => versions.length > 0 });
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b" }));
  await w.engine.tick();
  assert.equal(w.engine.item(id).state, "active", "L4 is still open");
  await w.engine.label(you, { item: id, remove: ["L4"], note: "merged" });
  await w.engine.dispatchDue();
  for (const l of w.launches.slice(1)) await w.engine.jobEnded(endJob(w, l));
  await w.engine.tick();
  assert.equal(w.engine.item(id).state, "done");
  assert.equal(events(w, id, "shipped").length, 1);
});

test("the timer is armed for the earliest wake and re-armed after a write", async (t) => {
  const w = world(t);
  await idOf(w);
  assert.ok(w.timers.length > 0);
  assert.equal(w.timers.at(-1), Math.min(SORT_DEBOUNCE_MS, UNSORTED_MS), "the sort pause comes before the 48 hour deadline");
});

test("a sweep or recovery pass that runs while a launch is still in flight never launches it a second time", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  let release;
  w.launchResult = () => new Promise((resolve) => { release = () => resolve({ ok: true }); });
  const slow = w.engine.dispatchDue();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.engine.dispatchRows(id)[0].state, "claimed");
  await Promise.all([w.engine.recover(), w.engine.dispatchDue(), w.engine.tick()]);
  assert.equal(w.launches.length, 1, "the one launch in flight is the only launch");
  assert.equal(w.engine.dispatchRows(id)[0].state, "claimed", "recovery left the row to its own launch");
  release();
  await slow;
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
  assert.equal(w.launches.length, 1);
});

test("a launch the user declined holds the item with a question and is not asked again until the hold is cleared", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  w.launchResult = () => ({ ok: false, code: "DECLINED", error: "The user declined the task" });
  await w.engine.dispatchDue();
  assert.equal(w.engine.item(id).held.reason, "scope");
  assert.equal(w.engine.dispatchRows(id)[0].state, "waiting");
  w.now += HOUR;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "not asked again while held");
  w.launchResult = () => ({ ok: true });
  await w.engine.set(you, { item: id, ask: null });
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
});

test("a handler that names nothing next still closes its own label (and says what it did)", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "n" });
  await w.engine.dispatchDue();
  const done = await w.engine.label(dutyOf(id, labelId(w, "L2")), { item: id, note: "nothing more to do here" });
  assert.deepEqual(done.item.labels, []);
  assert.equal(events(w, id, "handler-report").length, 1);
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  assert.equal(w.engine.item(id).held, null, "it closed its label, so nothing is held for a missing next step");
});

// ---------------------------------------------------------------------------
// review round: read scope, claims, stale answers, no-ops, provenance, versions, duties
// ---------------------------------------------------------------------------
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const nextTurn = () => new Promise((r) => setTimeout(r, 5));

test("reads are scoped: with no project known a non-user caller lists nothing; another project's items are not found; a dated item is hidden from a detail read until its date", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Visible item");
  const date = new Date(T0 + 3 * 24 * HOUR).toISOString().slice(0, 10);
  const dated = (await w.engine.file(you, { title: "Later check", why: "w", notBefore: date })).item.id;
  const noProject = { ...filer("x"), project: null };
  await rejects(w.engine.read(noProject, {}), "NOT_ALLOWED", /project couldn't be determined/);
  await rejects(w.engine.read(noProject, { item: id }), "NOT_FOUND");
  await rejects(w.engine.read({ ...filer("x"), project: "elsewhere" }, { item: id }), "NOT_FOUND");
  assert.deepEqual((await w.engine.read({ ...filer("x"), project: "elsewhere" }, {})).items, [], "another project's list holds none of this project's items");
  assert.deepEqual((await w.engine.read(filer("x"), {})).items.map((i) => i.id), [id]);
  // before the date: neither list nor detail shows it; asked for, it does
  await rejects(w.engine.read(filer("x"), { item: dated }), "NOT_FOUND");
  await rejects(w.engine.read(you, { item: dated }), "NOT_FOUND");
  assert.equal((await w.engine.read(filer("x"), { item: dated, includeHidden: true })).item.id, dated);
  w.now += 4 * 24 * HOUR;
  assert.equal((await w.engine.read(filer("x"), { item: dated })).item.id, dated, "after its date it reads like any item");
});

test("the actor of every event keeps the verified source message and the assistant that answered it", async (t) => {
  const w = world(t);
  const r = await w.engine.file({ ...you, sourceMessageId: "msg_user_1", principal: "build" }, { title: "From the user's words", why: "w" });
  const actor = JSON.parse(events(w, r.item.id, "created")[0].actor);
  assert.deepEqual([actor.kind, actor.sourceMessageId, actor.principal], ["you", "msg_user_1", "build"]);
});

test("two one-at-a-time labels queued before the same pass run one after the other; an unflagged label still launches beside them", async (t) => {
  const { w, id } = await worldWithSecondFlagged(t);
  await w.engine.label(you, { item: id, add: ["L3", "L6", "L1"], note: "n" });
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.map((l) => l.label.name).sort(), ["L1", "L3"], "one flagged label and the unflagged one");
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2, "the second flagged label waits while the first runs");
  await w.engine.label(dutyOf(id, labelId(w, "L3")), { item: id, note: "done" }); // its handler closes its label, then ends
  await w.engine.jobEnded(endJob(w, w.launches.find((l) => l.label.name === "L3")));
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.map((l) => l.label.name).sort(), ["L1", "L3", "L6"]);
});

test("competing claimants that start from the same stale list cannot both win: one row, or two flagged rows of one item, goes to exactly one", async (t) => {
  const { w, id } = await worldWithSecondFlagged(t);
  await w.engine.label(you, { item: id, add: ["L3", "L6"], note: "n" });
  const [a, b] = w.engine.dispatchRows(id);
  const stale = [a.id, b.id]; // both listed as waiting before either is claimed
  const first = w.engine.claim(stale[0]), second = w.engine.claim(stale[1]);
  assert.ok(first, "one claimant wins");
  assert.equal(second, null, "the other flagged row of the same item can't");
  assert.equal(w.engine.claim(stale[0]), null, "and a row already claimed is claimed once");
  assert.deepEqual(w.engine.dispatchRows(id).map((r) => r.state), ["claimed", "waiting"]);
  // a row whose item was held or closed since it was listed is not claimed either
  const other = await idOf(w, "Another");
  await w.engine.label(you, { item: other, add: ["L1"], note: "n" });
  const [row] = w.engine.dispatchRows(other);
  await w.engine.set(you, { item: other, ask: { reason: "scope", text: "wait" } });
  assert.equal(w.engine.claim(row.id), null);
});

test("blocked rows don't hide an unrelated launch behind them", async (t) => {
  const seed = { ...SETUP, labels: [...SETUP.labels, { name: "L6", handlers: ["h6"], next: [], oneAtATime: true }] };
  const w = world(t, { setupData: seed });
  for (let n = 0; n < 22; n++) {
    const id = await idOf(w, `Blocked ${n}`, filer(`f${n}`));
    await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
    await w.engine.dispatchDue(); // L3 is now running for this item
    await w.engine.label(you, { item: id, add: ["L6"], note: "n" }); // and L6 waits behind it
  }
  const free = await idOf(w, "Unrelated", filer("free"));
  await w.engine.label(you, { item: free, add: ["L1"], note: "n" });
  const before = w.launches.length;
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.slice(before).map((l) => l.label.name), ["L1"], "the 22 blocked rows ahead of it do not hide it");
});

test("a handler of an earlier round can't close the next round of its label", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "round 1" });
  await w.engine.dispatchDue();
  await w.engine.label(you, { item: id, remove: ["L2"], note: "again" });
  await w.engine.label(you, { item: id, add: ["L2"], note: "round 2" });
  const oldHandler = { ...dutyOf(id, labelId(w, "L2")), round: 1 };
  await rejects(w.engine.label(oldHandler, { item: id, note: "late", next: "L3" }), "NOT_ALLOWED", /round of "L2" is over/);
  assert.deepEqual(w.engine.item(id).labels.map((l) => [l.name, l.round]), [["L2", 2]], "round 2 is still open");
  const current = await w.engine.label({ ...oldHandler, round: 2 }, { item: id, note: "mine", next: "L3" });
  assert.deepEqual(current.item.labels.map((l) => l.name), ["L3"]);
});

test("a task that ends while its launch is still being acknowledged cannot be marked launched under the ids that replaced it", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  const [row] = w.engine.dispatchRows(id);
  w.launchResult = async (spec) => {
    // the task ends (cut off) before the launch call has returned: the row is relaunched under new ids
    await w.engine.jobEnded(endJob(w, spec, { status: "failed", endReason: "stalled" }));
    return { ok: true };
  };
  await w.engine.dispatchDue();
  const after = w.engine.dispatchRows(id)[0];
  assert.equal(after.state, "waiting", "the late acknowledgement didn't launch the replacement");
  assert.notEqual(after.job_id, row.job_id);
  assert.equal(events(w, id, "work-started").length, 0);
  w.launchResult = () => ({ ok: true });
  w.now += 15 * MIN; // the retry's delay
  await w.engine.dispatchDue();
  assert.deepEqual([w.launches.at(-1).ids.jobId, w.engine.dispatchRows(id)[0].state], [after.job_id, "launched"]);
});

test("recovery that read a job while it ended settles nothing under the old ids", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  w.launchResult = () => { throw new Error("connection lost"); };
  await w.engine.dispatchDue();
  const spec = w.launches[0];
  w.jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "running", tracker: spec.tracker });
  let engine;
  const other = w.restart({ jobById: async (jobId) => {
    const job = w.jobs.get(jobId) ?? null;
    // while the store is being read the task ends (cut off), its row is relaunched under new ids, and that launch is claimed (its outcome unknown)
    await engine.jobEnded(endJob(w, spec, { status: "failed", endReason: "stalled" }));
    w.launchResult = () => { throw new Error("connection lost"); };
    w.now += 15 * MIN; // the retry's delay
    await engine.dispatchDue();
    return job;
  } });
  engine = other;
  await other.recover();
  const row = other.dispatchRows(id)[0];
  assert.equal(row.state, "claimed", "the old read does not mark the replacement launched");
  assert.notEqual(row.job_id, spec.ids.jobId);
  assert.equal(events(w, id, "work-started").length, 0);
});

async function staleWorld(t) {
  const w = world(t);
  const id = await idOf(w, "Alpha");
  w.now += SORT_DEBOUNCE_MS + 1;
  const gate = deferred();
  w.askResult = () => gate.promise;
  const pass = w.engine.tick();
  await nextTurn(); // the sorter's call is in flight
  const answer = (choices) => { gate.resolve({ ok: true, text: JSON.stringify(choices) }); return pass; };
  return { w, id, answer };
}
for (const [name, act, check] of [
  ["an owner change", (w, id) => w.engine.set(you, { item: id, owner: "h2" }), (w, id) => assert.equal(w.engine.item(id).owner, "h2")],
  ["a hold", (w, id) => w.engine.set(you, { item: id, ask: { reason: "scope", text: "which?" } }), (w, id) => assert.equal(w.engine.item(id).held.text, "which?")],
  ["a drop", (w, id) => w.engine.set(you, { item: id, state: "dropped", reason: "not needed" }), (w, id) => assert.equal(w.engine.item(id).state, "dropped")],
  ["a new label", (w, id) => w.engine.label(you, { item: id, add: ["L2"], note: "n" }), (w, id) => assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L2"])],
]) {
  test(`a sorter's late answer doesn't overwrite ${name} made meanwhile`, async (t) => {
    const { w, id, answer } = await staleWorld(t);
    await act(w, id);
    await answer([{ item: 1, priority: "high", owner: "h1", labels: ["L1"] }]);
    check(w, id);
    assert.equal(w.engine.item(id).priority, null, "the sorter's priority was not applied");
    assert.equal(w.engine.item(id).labels.some((l) => l.name === "L1"), false, "nor its label");
  });
}

for (const [name, choice] of [["a drop", { item: 1, drop: { reason: "duplicate" } }], ["a close", { item: 1, close: { reason: "shipped" } }], ["a question for the user", { item: 1, ask: { reason: "scope", text: "which part?" } }]]) {
  test(`a sorter's late ${name} doesn't apply over an owner change made meanwhile`, async (t) => {
    const { w, id, answer } = await staleWorld(t);
    await w.engine.set(you, { item: id, owner: "h2" });
    await answer([choice]);
    assert.deepEqual([w.engine.item(id).state, w.engine.item(id).held, w.engine.item(id).owner], ["open", null, "h2"]);
  });
}

test("a sorter's late answer doesn't overwrite a new suggestion, and the new suggestion keeps the item due", async (t) => {
  const { w, id, answer } = await staleWorld(t);
  const before = sql(w, "SELECT sort_due_at FROM item WHERE id=?", id).sort_due_at;
  w.now += 1_000;
  await w.engine.suggest(filer("late"), { item: id, priority: "urgent" });
  await answer([{ item: 1, priority: "low" }]);
  assert.equal(w.engine.item(id).priority, null);
  const due = sql(w, "SELECT sort_due_at FROM item WHERE id=?", id).sort_due_at;
  assert.ok(due && due !== before, "the wake the new suggestion made was not cleared by the pass that didn't see it");
});

test("a chaser's late answer doesn't hold or count an item that made progress meanwhile", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set(you, { item: id, priority: "normal" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += ACTIVE_MS + 1;
  const gate = deferred();
  w.askResult = () => gate.promise;
  const pass = w.engine.tick();
  await nextTurn();
  await w.engine.label(dutyOf(id, labelId(w, "L1")), { item: id, remove: ["L1"], note: "done: progress" }); // progress while the call is in flight
  gate.resolve({ ok: true, text: JSON.stringify([{ item: 1, ask: { reason: "scope", text: "is it stuck?" } }]) });
  await pass;
  assert.equal(w.engine.item(id).held, null);
  assert.equal(events(w, id, "chased").length, 0);
});

test("a late 'landed' answer doesn't finish an item that was dropped or got a new label meanwhile", async (t) => {
  for (const act of [(w, id) => w.engine.set(you, { item: id, state: "dropped", reason: "gone" }), (w, id) => w.engine.label(you, { item: id, add: ["L1"], note: "more" })]) {
    const gate = deferred();
    const { w, id } = await itemBuilding(t, { landed: () => gate.promise });
    await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b" }));
    await w.engine.label(you, { item: id, remove: ["L4"], note: "merged" });
    await w.engine.dispatchDue();
    for (const l of w.launches.slice(1)) await w.engine.jobEnded(endJob(w, l));
    const pass = w.engine.tick();
    await nextTurn();
    await act(w, id);
    gate.resolve(true);
    await pass;
    assert.notEqual(w.engine.item(id).state, "done");
    assert.equal(events(w, id, "shipped").length, 0);
  }
});

test("writing the owner or state an item already has changes nothing; a real change still restarts the clock", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set(you, { item: id, priority: "normal", owner: "h1" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += ACTIVE_MS + 1;
  w.askResult = () => ({ ok: true, text: "[]" });
  await w.engine.tick();
  assert.equal(sql(w, "SELECT chase_count FROM item WHERE id=?", id).chase_count, 1);
  const deadline = w.engine.deadlineOf(id);
  const eventsBefore = events(w, id).length;
  await w.engine.set(you, { item: id, owner: "h1" });
  await w.engine.set(you, { item: id, state: "open" }); // an item with work under way is active: "open" asks for the state it has not
  await w.engine.set(you, { item: id, owner: "h1", priority: "normal" });
  assert.equal(events(w, id).length, eventsBefore, "no event for a repeated write");
  assert.equal(w.engine.deadlineOf(id), deadline);
  assert.equal(sql(w, "SELECT chase_count FROM item WHERE id=?", id).chase_count, 1);
  await w.engine.set(you, { item: id, owner: "h2" });
  assert.equal(sql(w, "SELECT chase_count FROM item WHERE id=?", id).chase_count, 0, "a real owner change is progress");
  assert.equal(w.engine.deadlineOf(id), w.now + ACTIVE_MS);
  w.now += 1000;
  await w.engine.set(you, { item: id, state: "done" });
  assert.equal(w.engine.item(id).state, "done");
  const afterDone = events(w, id).length;
  await w.engine.set(you, { item: id, state: "done" });
  assert.equal(events(w, id).length, afterDone, "done again is not a change");
});

test("work for an item no person is behind is background work; a person's item, or one a handoff linked to a request, is not; usage is booked only for the first", async (t) => {
  const charged = [];
  const w = world(t, { chargeBackground: async (job) => { charged.push(job.id); } });
  const agentOnly = await idOf(w, "Found by a task", filer("a"));
  const personal = await idOf(w, "Asked for by the user", you);
  const linked = await idOf(w, "Found by a routine", routine("run-9"));
  await w.engine.linkWork({ item: linked, project: P, jobId: "job_handoff", requestId: "req_1" });
  for (const id of [agentOnly, personal, linked]) await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.map((l) => l.background), [true, false, false], "agent-only work is background");
  for (const spec of w.launches) await w.engine.jobEnded(endJob(w, spec));
  assert.deepEqual(charged, [w.launches[0].ids.jobId], "only the agent-only task's usage is booked");
});

test("a handoff naming an item is linked to it without being part of the launch; an unknown item says so and starts nothing", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  const linked = await w.engine.linkWork({ item: "#1", project: P, jobId: "job_h1", requestId: "req_7" });
  assert.equal(linked.item.id, id);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item_link WHERE item_id=? AND kind IN ('job','request')", id).n, 2);
  assert.equal(w.engine.item(id).state, "active");
  assert.equal(events(w, id, "work-started").length, 1);
  await rejects(w.engine.linkWork({ item: "#99", project: P, jobId: "job_h2" }), "NOT_FOUND");
  assert.equal(w.launches.length, 0, "the tracker launched nothing");
});

test("jobsOnItem lists the tasks linked to an item by number or id (handoffs and dispatches); an unknown item throws", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  assert.deepEqual(w.engine.jobsOnItem({ item: "#1", project: P }), []);
  await w.engine.linkWork({ item: "#1", project: P, jobId: "job_h1" });
  await w.engine.linkWork({ item: id, project: P, jobId: "job_h2" });
  assert.deepEqual(w.engine.jobsOnItem({ item: "#1", project: P }).sort(), ["job_h1", "job_h2"]);
  assert.deepEqual(w.engine.jobsOnItem({ item: id, project: null }).sort(), ["job_h1", "job_h2"]);
  assert.throws(() => w.engine.jobsOnItem({ item: "#99", project: P }), /No item/);
});

test("only the handler of a one-at-a-time label makes a code version; a parallel handler's commit runs no rule", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1", "L3"], note: "n" });
  await w.engine.dispatchDue();
  const parallel = w.launches.find((l) => l.label.name === "L1");
  await w.engine.jobEnded(endJob(w, parallel, { worktree: "/wt/p", baseSha: "a", endHead: "b" }));
  assert.equal(events(w, id, "code-version").length, 0);
  assert.equal(w.engine.item(id).labels.some((l) => l.name === "L4"), false, "the rule for L3 didn't fire");
});

test("the first commit of a folder that had none is a code version; so is a worktree commit; a task that left the same head is not", async (t) => {
  const { w, id } = await itemBuilding(t);
  await w.engine.jobEnded(endJob(w, w.launches[0], { startedBare: true, endHead: "c".repeat(40), branch: null, parentDirectory: "/repo" }));
  const [v] = events(w, id, "code-version").map((e) => JSON.parse(e.data));
  assert.deepEqual([v.commitSha, v.directory, v.branch], ["c".repeat(40), "/repo", null]);
  const other = await idOf(w, "Other");
  await w.engine.label(you, { item: other, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches.at(-1), { endHead: "d".repeat(40) })); // in place, but not a folder that started bare
  assert.equal(events(w, other, "code-version").length, 0);
});

test("shipping asks the landed check with each version's branch and folder", async (t) => {
  const seen = [];
  const w = world(t, { landed: async (project, versions) => { seen.push([project, versions]); return false; } });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b".repeat(40), branch: "agent/dev/x", parentDirectory: "/repo" }));
  await w.engine.label(you, { item: id, remove: ["L4"], note: "ok" });
  await w.engine.tick();
  assert.deepEqual(seen.at(-1), [P, [{ commitSha: "b".repeat(40), branch: "agent/dev/x", directory: "/repo" }]]);
  assert.equal(w.engine.item(id).state, "active", "not landed: not done");
});

test("one sweep hands every item's landed check the same pass (so a repository's tip is read once); the next sweep gets a new one", async (t) => {
  const passes = [];
  const w = world(t, { landed: async (_project, _versions, pass) => { passes.push(pass); return false; } });
  const ids = [await idOf(w, "First"), await idOf(w, "Second")];
  for (const [n, id] of ids.entries()) {
    await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
    await w.engine.dispatchDue();
    await w.engine.jobEnded(endJob(w, w.launches[n], { worktree: `/wt/${n}`, baseSha: "a", endHead: String(n + 1).repeat(40), branch: `agent/dev/${n}`, parentDirectory: "/repo" }));
    await w.engine.label(you, { item: id, remove: ["L4"], note: "ok" });
  }
  passes.length = 0;
  await w.engine.tick();
  assert.equal(passes.length, 2, "both items were asked");
  assert.ok(passes[0]?.tips instanceof Map);
  assert.equal(passes[0], passes[1], "one pass for the whole sweep");
  await w.engine.tick();
  assert.notEqual(passes[2], passes[0], "a new sweep reads the tips again");
});

test("seats are a project's own: the same agent can take a label in one project and not in another", async (t) => {
  const seatsOf = { "proj-1": new Set(["h1", "h2", "h3", "h4"]), "proj-2": new Set(["h2"]) };
  const w = world(t, { hasSeat: async (project, slug) => seatsOf[project]?.has(slug) === true });
  const one = await idOf(w, "In project one");
  await w.engine.label(you, { item: one, add: ["L1"], note: "n" });
  const two = (await w.engine.file({ ...you, project: "proj-2" }, { title: "In project two", why: "w" })).item.id;
  await rejects(w.engine.label({ ...you, project: "proj-2" }, { item: two, add: ["L1"], note: "n" }), "NO_HANDLER");
  await w.engine.label({ ...you, project: "proj-2" }, { item: two, add: ["L2"], note: "n" });
  assert.equal(w.engine.dispatchRows(two)[0].handler, "h2");
});

test("duties follow the project's team: capabilities are read per project, a duty whose agent left the project returns to Manta, and a free duty goes to the one seated claimant", async (t) => {
  const team = { "proj-1": [{ slug: "sorter", duties: ["sort"] }], "proj-2": [{ slug: "other", duties: ["sort", "chase"] }] };
  const left = new Set();
  const w = world(t, { capabilities: async (project) => [...teamFor(SETUP), ...(team[project] ?? [])].filter((c) => !left.has(c.slug)), hasSeat: async (_p, slug) => !left.has(slug) });
  await idOf(w);
  await w.engine.file({ ...you, project: "proj-2" }, { title: "Two", why: "w" });
  const duty = (project, d) => sql(w, "SELECT agent_slug FROM duty WHERE project_slug=? AND duty=?", project, d)?.agent_slug ?? null;
  assert.deepEqual([duty("proj-1", "sort"), duty("proj-1", "chase"), duty("proj-2", "sort"), duty("proj-2", "chase")], ["sorter", null, "other", "other"]);
  left.add("sorter"); // removed from the project
  await w.engine.reconcileDuties();
  assert.equal(duty("proj-1", "sort"), null, "the duty returned to Manta");
  team["proj-1"] = [{ slug: "newcomer", duties: ["sort"] }];
  left.clear();
  await w.engine.reconcileDuties();
  assert.equal(duty("proj-1", "sort"), "newcomer", "a free duty goes to the one seated claimant");
  team["proj-1"] = [{ slug: "newcomer", duties: ["sort"] }, { slug: "second", duties: ["sort"] }];
  sql(w, "DELETE FROM duty WHERE project_slug='proj-1'");
  await w.engine.reconcileDuties();
  assert.equal(duty("proj-1", "sort"), null, "two claimants: Manta keeps it");
});

// ---------------------------------------------------------------------------
// round 2: approvals, episodes, Manta's labels, classification, first use
// ---------------------------------------------------------------------------
test("an approval that comes after the item was dropped, or its label closed, admits no task; an item only held keeps its launch", async (t) => {
  for (const [name, act, ended] of [
    ["dropped", (w, id) => w.engine.set(you, { item: id, state: "dropped", reason: "no longer needed" }), true],
    ["label closed", (w, id) => w.engine.label(you, { item: id, remove: ["L1"], note: "not needed" }), true],
    ["held", (w, id) => w.engine.set(you, { item: id, ask: { reason: "scope", text: "wait" } }), false],
  ]) {
    const w = world(t);
    const id = await idOf(w, name);
    await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
    const gate = deferred();
    // the host's launch: waits for the user's approval, then asks the tracker whether it is still wanted before the task is admitted
    w.launchResult = async (spec) => { await gate.promise; return w.engine.stillWanted(spec) ? { ok: true } : { ok: false, code: "NOT_WANTED", error: "This work isn't wanted any more" }; };
    const pass = w.engine.dispatchDue();
    await nextTurn();
    await act(w, id);
    gate.resolve();
    await pass;
    const row = w.engine.dispatchRows(id)[0];
    assert.equal(w.jobs.size, 0, `${name}: no task was admitted`);
    assert.equal(row.state, ended ? "ended" : "waiting", name);
    assert.equal(events(w, id, "work-started").length, 0, name);
  }
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  w.launchResult = (spec) => (w.engine.stillWanted(spec) ? { ok: true } : { ok: false, code: "NOT_WANTED" });
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched", "approved and still wanted: it starts");
});

test("a handler's report can't close the next round even while its seat lookup is in flight", async (t) => {
  const gate = deferred();
  let hold = false;
  const w = world(t, { hasSeat: async () => { if (hold) await gate.promise; return true; } });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "round 1" });
  await w.engine.dispatchDue();
  hold = true;
  const late = w.engine.label({ ...dutyOf(id, labelId(w, "L2")), round: 1 }, { item: id, note: "late report", next: "L3" }).then(() => "closed", (e) => e.code);
  await nextTurn();
  hold = false;
  await w.engine.label(you, { item: id, remove: ["L2"], note: "again" });
  await w.engine.label(you, { item: id, add: ["L2"], note: "round 2" });
  gate.resolve();
  assert.equal(await late, "NOT_ALLOWED");
  assert.deepEqual(w.engine.item(id).labels.map((l) => [l.name, l.round]), [["L2", 2]], "round 2 is still open");
  assert.equal(w.engine.dispatchRows(id).filter((r) => r.round === 2 && r.state === "waiting").length, 1, "and keeps its queued launch");
});

test("build, report as told, end with a different head: the next step follows exactly once; a newer round of the label is not touched", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  // the handler does as its brief says: reports through tracker_label (closing its own label), then its task ends on a new commit
  await w.engine.label({ ...dutyOf(id, labelId(w, "L3")), round: 1 }, { item: id, note: "built it" });
  assert.deepEqual(w.engine.item(id).labels, []);
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b".repeat(40) }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
  assert.equal(w.engine.dispatchRows(id).filter((r) => r.handler === "h4").length, 1, "exactly one successor");
  assert.equal(events(w, id, "code-version").length, 1);
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b".repeat(40) }));
  assert.equal(w.engine.dispatchRows(id).filter((r) => r.handler === "h4").length, 1, "a repeated end adds nothing");
  // a newer round of the label is open when the earlier round's task ends: its version doesn't touch it and adds nothing
  const other = await idOf(w, "Other");
  await w.engine.label(you, { item: other, add: ["L3"], note: "round 1" });
  await w.engine.dispatchDue();
  const first = w.launches.at(-1);
  await w.engine.label(you, { item: other, remove: ["L3"], note: "restart" });
  await w.engine.label(you, { item: other, add: ["L3"], note: "round 2" });
  await w.engine.jobEnded(endJob(w, first, { worktree: "/wt/y", baseSha: "a", endHead: "c".repeat(40) }));
  assert.deepEqual(w.engine.item(other).labels.map((l) => [l.name, l.round]), [["L3", 2]], "round 2 is untouched");
  assert.equal(w.engine.dispatchRows(other).filter((r) => r.handler === "h4").length, 0);
});

test("an item dropped while its handler is finishing still settles the dispatch and books the task's usage; the version is recorded and no step is added to the closed item", async (t) => {
  const charged = [];
  const w = world(t, { chargeBackground: async (job) => { charged.push(job.id); } });
  for (const reported of [true, false]) {
    const id = await idOf(w, reported ? "Reported then dropped" : "Dropped while building", filer("a")); // filed by an agent: background work
    await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
    await w.engine.dispatchDue();
    const spec = w.launches.at(-1);
    if (reported) await w.engine.label({ ...dutyOf(id, labelId(w, "L3")), round: 1 }, { item: id, note: "built it" });
    await w.engine.set(you, { item: id, state: "dropped", reason: "superseded" }); // dropped while the job winds down
    const out = await w.engine.jobEnded(endJob(w, spec, { worktree: "/wt/x", baseSha: "a", endHead: "b".repeat(40) }));
    assert.equal(out.handled, true, String(reported));
    assert.equal(w.engine.dispatchRows(id).find((r) => r.job_id === spec.ids.jobId).state, "ended", "the dispatch is settled");
    assert.equal(events(w, id, "work-ended").length, 1);
    assert.equal(events(w, id, "code-version").length, 1, "the version is still a fact of the item");
    assert.equal(w.engine.dispatchRows(id).filter((r) => r.handler === "h4").length, 0, "nothing is started for a closed item");
    assert.equal(w.engine.item(id).state, "dropped");
    assert.ok(charged.includes(spec.ids.jobId), "its usage is booked on the background budget");
  }
  assert.equal(charged.length, 2);
});

test("a label only Manta handles: when its settings let it act, it is asked once in the project's chat and its answer closes the label; with no chat, or when settings say ask or never, the item waits on the user, and the user's answer closes the label", async (t) => {
  const posts = [];
  const make = (mode, post) => world(t, { mantaDecision: async () => mode, postToManta: async (p) => { posts.push(p); return post; } });
  for (const mode of ["auto", "tell"]) {
    posts.length = 0;
    const w = make(mode, { ok: true });
    const id = await idOf(w);
    await w.engine.label(you, { item: id, add: ["L5"], note: "ready" });
    assert.equal(w.engine.item(id).held, null, mode);
    await w.engine.dispatchDue();
    await w.engine.dispatchDue();
    assert.equal(posts.length, 1, `${mode}: asked once`);
    assert.match(posts[0].text, /which only you handle/);
    assert.equal(posts[0].itemId, id, "the question names its item, which becomes the message's source reference");
    assert.equal(posts[0].messageId, w.engine.dispatchRows(id)[0].message_id, "under the id the row minted: a retry is the same message");
    assert.equal(w.launches.length, 0, "the tracker started no task and merged nothing");
    // the turn that answers the question may close that label, and nothing else
    const turn = w.engine.mantaTurn(posts[0].messageId);
    assert.deepEqual(turn, { project: P, itemId: id, labelId: labelId(w, "L5"), round: 1 });
    assert.equal(w.engine.mantaTurn("msg_unknown"), null);
    await w.engine.label({ kind: "duty", id: "manta", filerKind: "agent", filerId: "manta", ...turn }, { item: id, note: "merged as the settings allow" });
    assert.deepEqual(w.engine.item(id).labels, []);
  }
  // no chat open for Manta: the item waits on the user instead
  const noChat = make("auto", { ok: false, code: "NO_CHAT" });
  const a = await idOf(noChat);
  await noChat.engine.label(you, { item: a, add: ["L5"], note: "ready" });
  await noChat.engine.dispatchDue();
  assert.match(noChat.engine.item(a).held.text, /no chat of this project is open for Manta/);
  posts.length = 0;
  // ask and never: held, truthfully; the user's answer closes the label
  for (const [mode, text] of [["ask", /waiting on your OK/], ["never", /merging is set to never/], [null, /waiting on your OK/]]) {
    const w = make(mode, { ok: true });
    const id = await idOf(w);
    await w.engine.label(you, { item: id, add: ["L5"], note: "ready" });
    assert.match(w.engine.item(id).held.text, text, String(mode));
    assert.equal(w.engine.dispatchRows(id).length, 0);
    await w.engine.set(you, { item: id, ask: null });
    assert.deepEqual(w.engine.item(id).labels, [], `${mode}: the answer closed the label`);
    assert.equal(w.engine.item(id).held, null);
  }
  assert.equal(posts.length, 0, "nothing was posted for ask, never or unreadable settings");
});

test("answering a hold that isn't about a Manta-only label leaves that label's pending ask to Manta alone; answering the hold that IS about it still closes it", async (t) => {
  const posts = [];
  const w = world(t, { mantaDecision: async () => "auto", postToManta: async (p) => { posts.push(p); return { ok: true }; } });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L5"], note: "ready" }); // Manta's ask is queued, not yet posted
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "which part is ready?" } }); // an unrelated question holds the item
  await w.engine.dispatchDue();
  assert.equal(posts.length, 0, "held: nothing is asked of Manta meanwhile");
  await w.engine.set(you, { item: id, ask: null }); // the user answers it
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L5"], "the label is still open: the answer was not about it");
  await w.engine.dispatchDue();
  assert.equal(posts.length, 1, "the pending ask resumes and is posted once");
  // a hold that IS about the label (the user's settings say ask): the answer handles it, as before
  const ask = world(t, { mantaDecision: async () => "ask" });
  const other = await idOf(ask, "Second");
  await ask.engine.label(you, { item: other, add: ["L5"], note: "ready" });
  assert.equal(ask.engine.item(other).held.reason, "user-visible");
  await ask.engine.set(you, { item: other, ask: null });
  assert.deepEqual(ask.engine.item(other).labels, []);
});

test("the user can give a project's sorting, chasing or one label's handling to a seated agent in chat: it stays in that project, survives the team pass, and never seats anyone", async (t) => {
  const seated = [];
  const w = world(t, { seedSeats: async (project, slugs) => { seated.push([project, slugs]); } });
  w.seats = new Set(["h1", "h2", "h3", "h4"]); // the team as the box has it: Manta holds no seat (it is not a specialist), so a duty it holds must survive the seat check
  await idOf(w); // P is set up (its first use seats the setup's default handlers: that call is not ours)
  await w.engine.file({ ...you, project: "proj-2" }, { title: "Elsewhere", why: "w" });
  seated.length = 0;
  const dutiesOf = (project) => w.store.trackerHandle().all("SELECT duty, label_id, agent_slug FROM duty WHERE project_slug=? ORDER BY duty, COALESCE(label_id,'')", project).map((r) => [r.duty, r.label_id, r.agent_slug]);
  const elsewhere = dutiesOf("proj-2");
  // chasing and sorting go to a seated agent; a label's handler too
  const chase = await w.engine.duty(you, { duty: "chase", agent: "h2" });
  assert.deepEqual({ project: chase.project, duty: chase.duty, agent: chase.agent, changed: chase.changed }, { project: P, duty: "chase", agent: "h2", changed: true });
  await w.engine.duty(you, { duty: "handle", label: "l2", agent: "h1" });
  assert.equal((await w.engine.duty(you, { duty: "chase", agent: "h2" })).changed, false, "the same again changes nothing");
  // it survives the pass that follows the team, and the other project is untouched
  await w.engine.reconcileDuties();
  assert.deepEqual(dutiesOf(P).filter(([d]) => d === "chase").map((r) => r[2]), ["h2"]);
  assert.equal(sql(w, "SELECT agent_slug FROM duty WHERE project_slug=? AND duty='handle' AND label_id=?", P, labelId(w, "L2")).agent_slug, "h1");
  assert.deepEqual(dutiesOf("proj-2"), elsewhere, "another project's duties are not changed");
  // the new handler is the one a label launches
  const id = await idOf(w, "Needs handling");
  await w.engine.label(you, { item: id, add: ["L2"], note: "n" });
  await w.engine.dispatchDue();
  assert.equal(w.launches.at(-1).handler, "h1");
  // handing sorting back to Manta is kept too (the team pass doesn't give it to the one agent that can take it again)
  await w.engine.duty(you, { duty: "sort", agent: "manta" });
  await w.engine.reconcileDuties();
  assert.equal(sql(w, "SELECT agent_slug FROM duty WHERE project_slug=? AND duty='sort'", P).agent_slug, "manta");
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: "[]" });
  const instructionsAsked = [];
  const again = w.restart({ instructionsFor: async (duty, project, slug) => { instructionsAsked.push([duty, slug]); return ""; } });
  await idOf(w, "To sort");
  w.now += SORT_DEBOUNCE_MS + 1;
  await again.tick();
  const sorts = instructionsAsked.filter(([d]) => d === "sort");
  assert.ok(sorts.length >= 1 && sorts.every(([, slug]) => slug === null), "Manta sorts: the batches are built with no agent's instructions");
  // refusals: an agent with no seat gets nothing and is not seated; a label that isn't there; Manta can't take a label; only the user
  w.seats = new Set(["h1", "h2"]);
  await rejects(w.engine.duty(you, { duty: "chase", agent: "h3" }), "NO_HANDLER", /no seat in this project/);
  assert.equal(dutiesOf(P).find(([d]) => d === "chase")[2], "h2", "nothing changed");
  await rejects(w.engine.duty(you, { duty: "handle", label: "Nope", agent: "h1" }), "INVALID", /No label "Nope"/);
  await rejects(w.engine.duty(you, { duty: "handle", label: "L1", agent: "manta" }), "INVALID");
  await rejects(w.engine.duty(you, { duty: "dance", agent: "h1" }), "INVALID");
  await rejects(w.engine.duty(filer("a"), { duty: "chase", agent: "h1" }), "NOT_ALLOWED", /Only the user/);
  await rejects(w.engine.duty({ kind: "sorter", id: "h1" }, { duty: "chase", agent: "h1" }), "NOT_ALLOWED");
  assert.deepEqual(seated, [], "no seat was added or restored by any of this");
  // an agent that leaves the project loses its duty back to Manta (the team pass), as before
  w.seats = new Set(["h1"]);
  await again.reconcileDuties();
  assert.equal(dutiesOf(P).some(([d, , a]) => d === "chase" && a === "h2"), false);
});

test("an agent-only launch stays classified as background after a request is linked to its item, and its usage is booked against that", async (t) => {
  const charged = [];
  const w = world(t, { chargeBackground: async (job) => { charged.push(job.id); } });
  const id = await idOf(w, "Found by a task", filer("a"));
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  assert.equal(w.launches[0].background, true);
  assert.equal(w.engine.dispatchRows(id)[0].background, 1, "persisted on the launch");
  await w.engine.linkWork({ item: id, project: P, jobId: "job_other", requestId: "req_late" }); // a person links a request while it runs
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  assert.deepEqual(charged, [w.launches[0].ids.jobId], "still booked: it was admitted as background work");
  // and the other way: admitted as ordinary work, it is never booked, whatever happens to its links
  const personal = await idOf(w, "Asked for", you);
  await w.engine.label(you, { item: personal, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  assert.equal(w.launches.at(-1).background, false);
  await w.engine.jobEnded(endJob(w, w.launches.at(-1)));
  assert.equal(charged.length, 1);
});

test("first use of a project seats the setup's default handlers (never Manta's own label) once; a configured project is left alone", async (t) => {
  const seated = [];
  const w = world(t, { seedSeats: async (project, slugs) => { seated.push([project, [...slugs].sort()]); } });
  await idOf(w, "First item");
  await w.engine.file(you, { title: "Second item", why: "w" });
  await w.engine.file({ ...you, project: "proj-2" }, { title: "Other project", why: "w" });
  assert.deepEqual(seated, [[P, ["h1", "h2", "h3", "h4"]], ["proj-2", ["h1", "h2", "h3", "h4"]]], "once per project, at its first item, without 'manta'");
});

test("the sorter is offered only labels somebody can take, and a choice discarded as invalid keeps the item's wake", async (t) => {
  const w = world(t, { hasSeat: async (_p, slug) => slug !== "h3" });
  const id = await idOf(w, "Alpha");
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 1, priority: "high", labels: ["L3"] }]) });
  await w.engine.tick();
  assert.doesNotMatch(w.asks[0], /"L3"/, "a label nobody can take is not offered");
  assert.match(w.asks[0], /"L2"/);
  assert.equal(w.engine.item(id).priority, null, "naming it anyway discards the choice");
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", id).sort_due_at, "and the wake is not consumed");
});

// ---------------------------------------------------------------------------
// the setup comes from the box, the labels from the agents
// ---------------------------------------------------------------------------
const parsed = (data) => parseSetup(JSON.stringify(data)); // what the box's reader hands the engine
test("an install with no setup and no declared labels runs cleanly: items are filed, sorted and chased with no labels offered, and a label can't be added", async (t) => {
  const w = world(t, { setup: async () => ({ labels: [], rules: [] }), capabilities: async () => [] });
  const id = await idOf(w, "Plain item");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM label").n, 0);
  assert.equal(w.engine.item(id).state, "open");
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 1, priority: "normal" }]) });
  await w.engine.tick();
  assert.match(w.asks[0], /Labels .*: none\./, "the sorter is told there are no labels");
  assert.equal(w.engine.item(id).priority, "normal", "it sorts");
  await rejects(w.engine.label(you, { item: id, add: ["Anything"], note: "n" }), "INVALID", /No label "Anything" in this project. Labels: none/);
  // chased: an unsorted item with a stalled clock
  const other = await idOf(w, "Never sorted");
  w.now += UNSORTED_MS + 1;
  w.askResult = () => ({ ok: true, text: "[]" });
  await w.engine.tick();
  assert.equal(events(w, other, "chased").length, 1);
  assert.deepEqual(w.warnings, [], "nothing was reported as wrong");
});

test("a project offers the labels its seated agents declare, with the extras the box setup holds by name; a declaration the setup doesn't know is offered with none", async (t) => {
  const setup = { labels: [{ name: "Known", handlers: ["a1"], next: ["Later"], oneAtATime: true }, { name: "Later", handlers: ["a2"] }, { name: "Never declared", handlers: ["a9"] }], rules: [{ kind: "code-version", while: "Known", add: "Later" }] };
  const w = world(t, { setup: async () => parsed(setup), capabilities: async () => [{ slug: "a1", duties: ["handle known"] }, { slug: "a2", duties: ["handle Later", "sort"] }, { slug: "a3", duties: ["handle Unlisted"] }] });
  await idOf(w);
  const rows = w.store.trackerHandle().all("SELECT name, handlers, one_at_a_time AS one, next FROM label ORDER BY name");
  assert.deepEqual(rows.map((r) => [r.name, JSON.parse(r.handlers), r.one]), [["Known", ["a1"], 1], ["Later", ["a2"], 0], ["Unlisted", ["a3"], 0]], "no label nobody declares; the setup's spelling and flags win");
  const known = rows.find((r) => r.name === "Known"), later = w.store.trackerHandle().get("SELECT id FROM label WHERE name='Later'");
  assert.deepEqual(JSON.parse(known.next), [later.id]);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM label_rule").n, 1);
  assert.equal(sql(w, "SELECT agent_slug FROM duty WHERE duty='sort'").agent_slug, "a2");
});

test("a label declared after the project was set up is offered at the next pass, and one no longer declared is kept", async (t) => {
  let declared = [{ slug: "a1", duties: ["handle First"] }];
  const w = world(t, { setup: async () => parsed({ labels: [{ name: "First", handlers: ["a1"], next: ["Second"] }, { name: "Second", handlers: ["a2"] }], rules: [] }), capabilities: async () => declared });
  await idOf(w);
  assert.deepEqual(w.store.trackerHandle().all("SELECT name FROM label").map((r) => r.name), ["First"]);
  declared = [{ slug: "a2", duties: ["handle Second"] }]; // a1 left the project, a2 joined
  await w.engine.reconcileDuties();
  assert.deepEqual(w.store.trackerHandle().all("SELECT name FROM label ORDER BY name").map((r) => r.name), ["First", "Second"]);
  const first = w.store.trackerHandle().get("SELECT next FROM label WHERE name='First'");
  assert.equal(JSON.parse(first.next).length, 1, "First may now be followed by Second");
});

test("a label only Manta handles comes from the setup alone; a setup that can't be read leaves the project as it is and says so", async (t) => {
  let broken = false;
  const w = world(t, { setup: async () => { if (broken) throw new Error("the tracker setup isn't valid JSON (x)"); return parsed({ labels: [{ name: "Mine", handlers: ["manta"] }], rules: [] }); }, capabilities: async () => [] });
  await idOf(w);
  assert.deepEqual(w.store.trackerHandle().all("SELECT name, handlers FROM label").map((r) => [r.name, JSON.parse(r.handlers)]), [["Mine", ["manta"]]]);
  broken = true;
  w.engine.stop();
  const fresh = await w.engine.file({ ...you, project: "proj-2" }, { title: "In a new project", why: "w" });
  assert.equal(fresh.ok, true, "filing still works");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM label WHERE project_slug='proj-2'").n, 0, "nothing was set up from a setup that couldn't be read");
  assert.match(w.warnings.join("\n"), /isn't valid JSON \(x\); proj-2 is left as it is/);
});

// ---------------------------------------------------------------------------
// PR2: what Fleet reads, the one-line notes, and the user's own moves
// ---------------------------------------------------------------------------
test("an agent that declares nothing is read from its description: a label the setup names, written there as a phrase, is one it can handle", async (t) => {
  const setup = { labels: [{ name: "Alpha step", handlers: [], next: [] }, { name: "Beta", handlers: [] }], rules: [] };
  const w = world(t, { setup: async () => parsed(setup), capabilities: async () => [
    { slug: "a1", duties: [], description: "Does the alpha step, and writes it up." },
    { slug: "a2", duties: [], description: "Sorts data and chases invoices." }, // "sort"/"chase" in prose say nothing about the tracker
    { slug: "a3", duties: ["handle Beta"], description: "Mentions the alpha step, but declared its own" },
  ] });
  await idOf(w);
  const handlers = Object.fromEntries(w.store.trackerHandle().all("SELECT name, handlers FROM label").map((r) => [r.name, JSON.parse(r.handlers)]));
  assert.deepEqual(handlers, { "Alpha step": ["a1"], Beta: ["a3"] });
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM duty").n, 0, "nothing was read into sorting or chasing from prose");
});

test("a project's first use leaves one read-back note, a conflict note for two claimants, and each is handed to Manta once; a leaver's note names where its work went", async (t) => {
  const team = [{ slug: "h1", duties: ["handle L1", "sort"] }, { slug: "h2", duties: ["handle L2", "sort", "chase"] }, { slug: "h3", duties: ["chase"] }];
  const w = world(t, { capabilities: async () => team });
  await idOf(w);
  const notes = w.store.trackerHandle().all("SELECT kind, key FROM tracker_note ORDER BY kind");
  assert.deepEqual(notes.map((n) => n.kind), ["conflict", "conflict", "readback"], "sorting and chasing each have two claimants");
  const first = w.engine.takeNotes(P);
  assert.match(first, /Tracker notes for this chat/);
  assert.match(first, /The tracker is now set up for this project/);
  assert.match(first, /@h1 and @h2 can both sort new items/);
  assert.match(first, /@h2 and @h3 can both chase stuck items/);
  assert.match(first, /never use the words label, duty or workflow/);
  assert.equal(w.engine.takeNotes(P), null, "told once");
  await w.engine.reconcileDuties();
  assert.equal(w.engine.takeNotes(P), null, "a later pass doesn't say it again");
  assert.equal(w.engine.takeNotes("other-project"), null, "another project's chat hears nothing of it");
  // the user settles sorting: no sort duty is open any more; then an agent leaves
  await w.engine.duty(you, { duty: "chase", agent: "h3" });
  w.seats = new Set(["h1", "h2"]);
  await w.engine.reconcileDuties();
  const left = w.engine.takeNotes(P);
  assert.match(left, /@h3 is no longer on this project, so chase stuck items goes back to you \(Manta\)/);
});

test("an unresolved conflict becomes a question for the user after a day with no chat; choosing ends it, and being told in chat keeps it from becoming one", async (t) => {
  const team = [{ slug: "h1", duties: ["sort"] }, { slug: "h2", duties: ["sort"] }];
  const w = world(t, { capabilities: async () => team });
  await idOf(w);
  assert.deepEqual(w.engine.fleetView().waits.filter((x) => x.reason === "duty-conflict"), [], "not before a day");
  w.now += DAY + 1;
  const waits = () => w.engine.fleetView().waits.filter((x) => x.reason === "duty-conflict");
  assert.deepEqual(waits().map((x) => [x.project, x.duty, x.agents, x.itemId, x.number]), [[P, "sort", ["h1", "h2"], null, null]]);
  await w.engine.duty(you, { duty: "sort", agent: "h2" });
  assert.deepEqual(waits(), [], "the user's choice ends it");
  // told in chat: it is the user's to answer there, not a second entry on the page
  const t2 = world(t, { capabilities: async () => team });
  await idOf(t2);
  t2.engine.takeNotes(P);
  t2.now += DAY + 1;
  assert.deepEqual(t2.engine.fleetView().waits, []);
});

test("an item with no project leaves a note for any chat, stops being a note once placed, and is held for the user after a day", async (t) => {
  const w = world(t);
  const a = (await w.engine.file({ ...filer("a"), project: null }, { title: "Loose end one", why: "no project known" })).item;
  const b = (await w.engine.file({ ...filer("a"), project: null }, { title: "Loose end two", why: "no project known" })).item;
  const text = w.engine.takeNotes(P);
  assert.match(text, new RegExp(`An item has no project: "Loose end one" \\(item ${a.id}\\)`));
  assert.match(text, new RegExp(`tracker_set \\(item "${a.id}", project "proj-1"\\)`), "the chat's own project is the candidate");
  assert.match(text, /ask the user in one line which project/);
  assert.equal(w.engine.takeNotes("another"), null, "said once, in the first chat");
  // placed by the user's side: nothing left to say about it
  await w.engine.set({ ...you, project: null }, { item: a.id, project: P });
  // a day later the other one is still nowhere: it is the user's to place
  w.now += DAY + 1;
  await w.engine.tick();
  assert.equal(w.engine.item(b.id).held.reason, "no-project");
  assert.equal(w.engine.item(a.id).held, null, "the placed one is not held");
  const wait = w.engine.fleetView().waits.find((x) => x.itemId === b.id);
  assert.deepEqual({ number: wait.number, project: wait.project, reason: wait.reason, text: wait.text }, { number: null, project: null, reason: "no-project", text: "" });
});

test("the Fleet read: counts per project, the item a running task is for, and what the user is asked", async (t) => {
  const w = world(t);
  const open = await idOf(w, "Waiting its turn");
  const building = await idOf(w, "Being built");
  await w.engine.label(you, { item: building, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const spec = w.launches.at(-1);
  const held = await idOf(w, "Needs a call");
  await w.engine.set(you, { item: held, ask: { reason: "scope", text: "which part?" } });
  await w.engine.label(you, { item: held, add: ["L3"], note: "x" }).catch(() => {});
  const dated = (await w.engine.file(filer("a"), { title: "Check later", why: "w", parent: "#1", notBefore: "2000-01-01" })).item;
  w.now = T0 + 1;
  const v = w.engine.fleetView();
  assert.equal(v.projects[P].active, 1, "the one with a task running");
  assert.equal(v.projects[P].open + v.projects[P].active, 4, "all four visible items");
  assert.deepEqual(w.engine.itemsOfJobs([spec.ids.jobId]), { [spec.ids.jobId]: { number: 2, title: "Being built" } });
  const wait = v.waits.find((x) => x.itemId === held);
  assert.deepEqual({ reason: wait.reason, text: wait.text, title: wait.title, number: wait.number }, { reason: "scope", text: "which part?", title: "Needs a call", number: 3 });
  assert.ok(Number.isFinite(wait.since));
  // a dated item is not counted until its date; a closed one never is
  const future = (await w.engine.file(filer("a"), { title: "Later still", why: "w", notBefore: "2099-01-01" })).item;
  await w.engine.set(you, { item: open, state: "dropped", reason: "no longer needed" });
  const after = w.engine.fleetView().projects[P];
  assert.equal(after.open + after.active, 3);
  assert.ok(dated && future);
  // a handoff that names an item links its task: the row shows the item too
  await w.engine.linkWork({ item: "#3", project: P, jobId: "job_handoff" });
  assert.deepEqual(w.engine.itemsOfJobs(["job_handoff"]).job_handoff, { number: 3, title: "Needs a call" });
});

/** The sorter had its day and settled nothing: the pass hands its bookkeeping holds to the project's lead. */
async function afterADay(w) {
  w.now += DAY + 5000;
  await w.engine.tick();
}

/** An item with a task running that stops moving: chased twice, then held `stuck` in the third pass (the clock is left where that pass was). */
async function itemHeldStuck(w) {
  const id = await idOf(w, "Gone quiet");
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const progressAt = w.now;
  w.now += UNSORTED_MS + 1;
  for (let k = 0; k < 3; k++) { w.askResult = () => ({ ok: true, text: "[]" }); await w.engine.tick(); if (k < 2) w.now += ACTIVE_MS + 1; }
  return { id, progressAt };
}

test("a stuck item, a handler that finished without naming what comes next and a label that came back a third time are never in the user's list, at any age: after the sorter's day they are the lead's", async (t) => {
  const w = world(t, { hasSeat: async (_p, slug) => slug !== "h2" });
  const stuck = (await itemHeldStuck(w)).id;
  assert.equal(w.engine.item(stuck).held.reason, "stuck");
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches.at(-1)));
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  const looping = await idOf(w, "Loops");
  await w.engine.label(you, { item: looping, add: ["L1"], note: "n" });
  await cameBackTwice(w, looping);
  assert.equal(w.engine.item(looping).held.reason, "label-repeat");
  for (const days of [0, 1, 3, 30]) {
    if (days) { w.now += days * DAY; await w.engine.tick(); }
    assert.deepEqual(waitsOf(w), [], `not in the user's list after ${days} days`);
  }
  for (const item of [stuck, id, looping]) assert.ok(w.engine.item(item).held.manta.leadAt, "the lead's hold");
});

test("the agent page's line: what an agent does in each project, from the duties and the labels it handles", async (t) => {
  const w = world(t, { capabilities: async () => teamFor(SETUP).map((c) => (c.slug === "h1" ? { ...c, duties: [...c.duties, "sort", "chase"] } : c)) });
  await idOf(w);
  await w.engine.file({ ...you, project: "proj-2" }, { title: "Elsewhere", why: "w" });
  await w.engine.duty({ ...you, project: "proj-2" }, { duty: "chase", agent: "h1" });
  const line = await w.engine.agentLine("h1");
  assert.deepEqual({ sort: line.sort.sort(), chase: line.chase.sort(), handle: line.handle }, { sort: [P, "proj-2"], chase: [P, "proj-2"], handle: [{ label: "L1", projects: [P, "proj-2"] }] });
  assert.equal(await w.engine.agentLine("nobody"), null);
  const h3 = await w.engine.agentLine("h3");
  assert.deepEqual(h3, { sort: [], chase: [], handle: [{ label: "L3", projects: [P, "proj-2"] }] });
});

test("the items a routine run filed (or filed again) are listed for its report", async (t) => {
  const w = world(t);
  const a = (await w.engine.file(routine("run-9"), { title: "Slow signup", why: "measured" })).item;
  await w.engine.file(routine("run-9"), { title: "Slow signup", why: "measured" }); // again
  await w.engine.file(routine("run-9"), { title: "Broken link", why: "404" });
  await w.engine.file(routine("run-8"), { title: "Another run's", why: "x" });
  assert.deepEqual(w.engine.itemsOfRun("run-9").map((i) => [i.number, i.title, i.project]), [[1, "Slow signup", P], [2, "Broken link", P]]);
  assert.equal(w.engine.itemsOfRun("run-none").length, 0);
  assert.ok(a.id);
});

test("placing an item the tracker escalated for having no project clears that question in the same write, so the decision goes away and the item sorts; any other hold survives", async (t) => {
  const w = world(t);
  const a = (await w.engine.file({ ...filer("a"), project: null }, { title: "Loose end", why: "no project known" })).item;
  const b = (await w.engine.file({ ...filer("a"), project: null }, { title: "Loose and asked", why: "no project known" })).item;
  w.now += DAY + 1;
  await w.engine.tick();
  assert.equal(w.engine.item(a.id).held.reason, "no-project");
  assert.equal(w.engine.fleetView().waits.filter((x) => x.reason === "no-project").length, 2);
  // an item held for something else as well: the user's question about it is not answered by placing it
  await w.engine.set({ ...you, project: null }, { item: b.id, ask: null });
  await w.engine.set({ ...you, project: null }, { item: b.id, ask: { reason: "scope", text: "which part?" } });
  await w.engine.set({ ...you, project: null }, { item: a.id, project: P });
  await w.engine.set({ ...you, project: null }, { item: b.id, project: P });
  assert.equal(w.engine.item(a.id).held, null, "the no-project hold went with the placement");
  assert.equal(w.engine.item(b.id).held.reason, "scope", "an unrelated hold stays");
  assert.deepEqual(w.engine.fleetView().waits.map((x) => [x.itemId, x.reason]), [[b.id, "scope"]], "the decision for the placed item disappears");
  // and it sorts like any other item
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: w.engine.item(a.id).number, priority: "high" }]) });
  await w.engine.tick();
  assert.equal(w.engine.item(a.id).priority, "high");
});

test("items nobody can take are each held, and none of them is ever a question for the user", async (t) => {
  const w = world(t);
  w.seats = new Set(["h1", "h2", "h3"]); // nobody holds L4: a finished build lands on it through the rule, and the item is held
  const held = async (title, project) => {
    const caller = { ...you, project };
    const id = (await w.engine.file(caller, { title, why: "w" })).item.id;
    await w.engine.label(caller, { item: id, add: ["L3"], note: "n" });
    await w.engine.dispatchDue();
    await w.engine.jobEnded(endJob(w, w.launches.at(-1), { worktree: "/wt/x", baseSha: "a", endHead: "b" }));
    w.now += 1000;
    return id;
  };
  const ids = [await held("One", P), await held("Two", P), await held("Three", P), await held("Four", "proj-2")];
  for (const id of ids) assert.equal(w.engine.item(id).held?.reason, "no-handler", "every item keeps its own hold");
  assert.deepEqual(waitsOf(w), [], "the sorter has them first");
  await afterADay(w);
  assert.deepEqual(waitsOf(w), [], "and then the lead");
  for (const id of ids) assert.ok(w.engine.item(id).held.manta.leadAt);
});

test("the user's owner corrections apply every time, one after another", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  for (const owner of ["x", "y", "x", "y"]) assert.equal((await w.engine.set(you, { item: id, owner })).item.owner, owner);
  assert.equal(events(w, id, "owner-set").length, 4);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Fleet's per-project split of the open items (docs/screens/fleet-tracker-counts/): every visible open item is in exactly one part
// ---------------------------------------------------------------------------------------------------------------------------
/** What Fleet passes: the tasks running now. By default the ones the fake job store holds as running (a paused or ended one is not). */
const runningNow = (w) => ({ runningJobIds: new Set([...w.jobs.values()].filter((j) => j.status === "running").map((j) => j.id)) });
const split = (w, opts = runningNow(w)) => w.engine.fleetView(opts).projects[P].work;
const ZERO = { running: 0, waiting: 0, waitingBackground: 0, waitingMarks: [], manta: [], noNext: 0, noNextSorting: 0, noNextItems: [], toDo: 0, you: 0 };
/** An item whose handler (L1) started and closed its label with no next one, and whose task has ended: started, nothing open after it. */
async function itemWithNoNextStep(w, title = "Finished its step") {
  const id = await idOf(w, title);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.label(dutyOf(id, labelId(w, "L1")), { item: id, note: "done" });
  await w.engine.jobEnded(endJob(w, w.launches.at(-1)));
  return id;
}

test("split: an item nobody has started is 'to do'", async (t) => {
  const w = world(t);
  await idOf(w);
  assert.deepEqual(split(w), { ...ZERO, toDo: 1 });
});

test("split: an item whose handler's task is running is 'running', and a queued next step that is not running is 'waiting' with the marker it waits on", async (t) => {
  const { w } = await itemBuilding(t);
  const queued = await idOf(w, "Queued behind");
  await w.engine.label(you, { item: queued, add: ["L1"], note: "n" }); // not dispatched yet
  assert.deepEqual(split(w), { ...ZERO, running: 1, waiting: 1, waitingMarks: [{ label: "L1", count: 1 }] });
});

test("split: a task that is paused, or ended before the tracker caught up, is not running; resumed, it is again", async (t) => {
  const { w, id } = await itemBuilding(t);
  const job = w.jobs.get(w.launches[0].ids.jobId);
  assert.equal(w.engine.dispatchRows(id)[0].state, "launched");
  assert.deepEqual(split(w), { ...ZERO, running: 1 });
  job.status = "paused"; // the dispatch row still says launched
  assert.deepEqual(split(w), { ...ZERO, waiting: 1, waitingBackground: 0, waitingMarks: [{ label: "L3", count: 1 }] });
  job.status = "running"; // resumed: same job id
  assert.deepEqual(split(w), { ...ZERO, running: 1 });
  job.status = "done"; // finished, and jobEnded has not run yet
  assert.deepEqual(split(w), { ...ZERO, waiting: 1, waitingMarks: [{ label: "L3", count: 1 }] });
  assert.deepEqual(split(w, { runningJobIds: new Set() }), split(w), "the same answer from the page's own running list");
});

test("split: of the waiting items, only those no person is behind count as background work", async (t) => {
  const w = world(t);
  const byUser = await idOf(w, "Asked for by the user", you);
  const byAgent = await idOf(w, "Found by an agent", filer("a"));
  for (const id of [byUser, byAgent]) await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  assert.deepEqual(split(w), { ...ZERO, waiting: 2, waitingBackground: 1, waitingMarks: [{ label: "L1", count: 2 }] });
});

test("split: an item in a step only Manta does is counted under the project's own marker, not as waiting", async (t) => {
  const w = world(t, { mantaDecision: async () => "auto", postToManta: async () => ({ ok: true }) });
  for (const title of ["One", "Two"]) await w.engine.label(you, { item: await idOf(w, title), add: ["L5"], note: "ready" });
  assert.deepEqual(split(w), { ...ZERO, manta: [{ label: "L5", count: 2 }] });
});

test("split: a started item with nothing open after its last step is 'no next step', and the box names at most four of them", async (t) => {
  const w = world(t);
  const ids = [];
  for (let n = 1; n <= 6; n++) ids.push(await itemWithNoNextStep(w, `Step ${n}`));
  assert.deepEqual(split(w), { ...ZERO, noNext: 6, noNextSorting: 6, noNextItems: [1, 2, 3, 4] });
});

test("split: of the items with no next step, only those due for the sorter are counted as sorting: an older one, or one whose last step was terminal, is not", async (t) => {
  const w = world(t);
  const old = await idOf(w, "Old item without a label");
  w.store.trackerHandle().run("UPDATE item SET state_category='active', sort_due_at=NULL WHERE id=?", old); // as it was before sorting came back
  await itemWithNoNextStep(w, "Fresh round"); // a step that allows a next one ended: due for the sorter
  const last = await idOf(w, "Ended at the last step");
  await w.engine.label(you, { item: last, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  clearDue(w, last);
  await w.engine.label(dutyOf(last, labelId(w, "L3")), { item: last, note: "done" });
  await w.engine.jobEnded(endJob(w, w.launches.at(-1))); // L3 allows no next label: nothing follows it
  assert.equal(dueAt(w, last), null);
  assert.deepEqual(split(w), { ...ZERO, noNext: 3, noNextSorting: 1, noNextItems: [1, 2, 3] });
});

test("split: an agent-filed item with a task that is paused, or ended before the tracker caught up, is not held by the budget: only a launch still queued is", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Found by an agent", filer("a"));
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  assert.equal(split(w).waitingBackground, 1, "queued, not started: the budget can hold it back");
  await w.engine.dispatchDue();
  const job = w.jobs.get(w.launches[0].ids.jobId);
  job.status = "paused";
  assert.deepEqual(split(w), { ...ZERO, waiting: 1, waitingMarks: [{ label: "L1", count: 1 }] });
});

test("split: an item held for the user is counted once, as 'you', whatever else is true of it", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Needs a call");
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "which part?" } });
  assert.deepEqual(split(w), { ...ZERO, you: 1 });
});

test("split: an item a chat handed over counts as running while that task runs, and is 'no next step' once it doesn't", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Handed over");
  await w.engine.linkWork({ item: "#1", project: P, jobId: "job_handoff" });
  assert.deepEqual(split(w, { runningJobIds: new Set(["job_handoff"]) }), { ...ZERO, running: 1 });
  assert.deepEqual(split(w, { runningJobIds: new Set() }), { ...ZERO, noNext: 1, noNextSorting: 1, noNextItems: [1] });
  assert.ok(id);
});

test("split: the parts add up to the open items, and a project that has had items but has none open is still listed, with zeros", async (t) => {
  const w = world(t);
  await idOf(w, "To do");
  await itemWithNoNextStep(w, "No next step");
  const v = w.engine.fleetView().projects[P];
  const s = v.work;
  assert.equal(s.toDo + s.noNext + s.running + s.waiting + s.you + s.manta.length, v.open + v.active);
  for (const n of [1, 2]) await w.engine.set(you, { item: `#${n}`, state: "done" });
  assert.deepEqual(w.engine.fleetView().projects[P], { open: 0, active: 0, dueFollowUps: 0, work: ZERO });
});

// ---------------------------------------------------------------------------------------------------------------------------
// A round that ends with no next step goes back to the sorter (from now on; items already without a label are left alone)
// ---------------------------------------------------------------------------------------------------------------------------
const dueAt = (w, id) => sql(w, "SELECT sort_due_at FROM item WHERE id=?", id).sort_due_at;
const clearDue = (w, id) => w.store.trackerHandle().run("UPDATE item SET sort_due_at=NULL WHERE id=?", id);
/** Opens a step on the item, lets a day pass with no progress, and has the chaser (not the sorter) answer with a scope question `text`. */
async function chaserAsks(w, id, text) {
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  clearDue(w, id);
  w.now += ACTIVE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 1, ask: { reason: "scope", text } }]) });
  await w.engine.tick();
  assert.ok(w.asks.some((p) => /made no progress/.test(p)), "the chaser ran");
}

// the sort that is due runs, and the sorter answers with L2 as the next step
const sorterPicksL2 = async (w) => {
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 1, priority: "normal", labels: ["L2"] }]) });
  await w.engine.tick();
};

test("a handler's round that ends with no label added makes the item due for the sorter, which then picks a next step", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Needs a next step");
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  clearDue(w, id); // the sorting that came with filing is over
  await w.engine.label(dutyOf(id, labelId(w, "L1")), { item: id, note: "done" });
  assert.equal(dueAt(w, id), null, "not yet: the task is still ending, and a code version may still add the next step");
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  assert.equal(dueAt(w, id), T0, "due as a new item is");
  await sorterPicksL2(w);
  assert.equal(w.asks.length, 1);
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L2"], "the sorter picked a next step");
  assert.equal(dueAt(w, id), null);
});

test("an idle handler that named no next label is not sent to the sorter at its job's end: the nudge flow decides, and a late close with no next label finally does", async (t) => {
  const { w, id, spec, state } = await itemHandled(t); // L2 allows a next label
  clearDue(w, id);
  await w.engine.jobEnded(endJob(w, spec));
  assert.equal(state.nudges.length, 1, "the owed completion is nudged once");
  assert.equal(dueAt(w, id), null, "not enrolled at the raw job end, with the nudge pending");
  state.working = true;
  w.now += 600_000;
  await w.engine.tick();
  assert.equal(dueAt(w, id), null, "nor while the nudged turn runs");
  state.working = false;
  state.answered = true; // its turn has ended with a reply, and still no label
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  assert.equal(dueAt(w, id), w.now, "the hold is the sorter's to settle: the item is due for it");
  await w.engine.label(lateOf(spec), { item: id, note: "approved, nothing follows" });
  assert.equal(w.engine.item(id).held, null, "the late label clears the round's hold");
  assert.equal(dueAt(w, id), w.now, "and the round is finally settled with no label: the item is due for the sorter");
});

test("a late close with no next label enrols the item when the round was not held, too", async (t) => {
  const { w, id, spec, state } = await itemHandled(t, { working: true });
  clearDue(w, id);
  await w.engine.jobEnded(endJob(w, spec)); // still working: nothing owed is settled, nothing held
  assert.equal(dueAt(w, id), null);
  await w.engine.label(lateOf(spec), { item: id, note: "done" });
  assert.equal(dueAt(w, id), w.now);
  assert.equal(state.nudges.length, 0);
});

test("a late close of a terminal round (no label allowed after it) enrols nothing and clears the item's pending sorter entry", async (t) => {
  const { w, id } = await itemBuilding(t, { nudge: async () => {}, nudgeState: async () => "found", sessionWorking: async () => false, lastReport: async () => "Built it." }); // L3 lists no next label
  const spec = w.launches[0];
  await w.engine.jobEnded(endJob(w, spec));
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  w.store.trackerHandle().run("UPDATE item SET sort_due_at=? WHERE id=?", T0, id); // an earlier entry, from before the round began
  await w.engine.label(lateOf(spec), { item: id, note: "shipped" });
  assert.equal(w.engine.item(id).held, null);
  assert.equal(dueAt(w, id), null, "the sorter would otherwise re-label finished work");
});

test("a terminal round that settles late doesn't clear a sort requested by a newer round that ended meanwhile (parallel handlers, jobs settling out of order)", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Two handlers");
  await w.engine.label(you, { item: id, add: ["L3", "L1"], note: "n" }); // L3 lists no next label, L1 lists some
  await w.engine.dispatchDue();
  const [terminal, nonTerminal] = ["L3", "L1"].map((name) => w.launches.find((l) => l.label.name === name));
  assert.ok(terminal && nonTerminal, "both handlers started");
  clearDue(w, id); // the sorting that came with filing is over
  await w.engine.label(dutyOf(id, labelId(w, "L3")), { item: id, note: "shipped" }); // the terminal one reports first, its job is still winding down
  w.now += 60_000;
  await w.engine.label(dutyOf(id, labelId(w, "L1")), { item: id, note: "done" });
  await w.engine.jobEnded(endJob(w, nonTerminal)); // closed with no next label: a fresh sort request, newer than the terminal round
  const requested = dueAt(w, id);
  assert.equal(requested, w.now);
  w.now += 60_000;
  await w.engine.jobEnded(endJob(w, terminal)); // the older, terminal job settles last
  assert.equal(dueAt(w, id), requested, "the newer sort request is kept");
  await sorterPicksL2(w);
  assert.equal(w.asks.length, 1, "the sorter is asked");
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L2"], "and the item has a next step");
});

test("a round closed by the user's side with no next label also makes the item due", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "n" });
  clearDue(w, id);
  await w.engine.label(you, { item: id, remove: ["L2"], note: "settled" });
  assert.equal(dueAt(w, id), T0);
});

test("a round that ends with a next label added, or that leaves the item held, makes nothing due", async (t) => {
  const w = world(t);
  // a next label named in the same call
  const a = await idOf(w, "Has a next step");
  await w.engine.label(you, { item: a, add: ["L1"], note: "n" });
  clearDue(w, a);
  await w.engine.label(you, { item: a, remove: ["L1"], next: "L2", note: "n" });
  assert.equal(dueAt(w, a), null);
  // a code version's rule adds the next label when the task ends
  const { w: w2, id } = await itemBuilding(t);
  clearDue(w2, id);
  await w2.engine.label(dutyOf(id, labelId(w2, "L3")), { item: id, note: "built" });
  await w2.engine.jobEnded(endJob(w2, w2.launches[0], { worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(w2.engine.item(id).labels.map((l) => l.name), ["L4"]);
  assert.equal(dueAt(w2, id), null);
  // a handler that never closed its label holds the item: the user's question, not the sorter's
  const w3 = world(t);
  const held = await idOf(w3, "Left open");
  await w3.engine.label(you, { item: held, add: ["L1"], note: "n" });
  await w3.engine.dispatchDue();
  clearDue(w3, held);
  await w3.engine.jobEnded(endJob(w3, w3.launches[0]));
  assert.equal(w3.engine.item(held).held.reason, "no-next-label");
  assert.equal(dueAt(w3, held), w3.now, "the hold is the sorter's to settle: the item is due for it");
  // an item held for another question when its handler closes its round: the question comes first
  const w4 = world(t);
  const asked = await idOf(w4, "Asked while building");
  await w4.engine.label(you, { item: asked, add: ["L1"], note: "n" });
  await w4.engine.dispatchDue();
  await w4.engine.set(you, { item: asked, ask: { reason: "scope", text: "which part?" } });
  clearDue(w4, asked);
  await w4.engine.label(dutyOf(asked, labelId(w4, "L1")), { item: asked, note: "done" });
  await w4.engine.jobEnded(endJob(w4, w4.launches[0]));
  assert.equal(w4.engine.item(asked).held.reason, "scope");
  assert.equal(dueAt(w4, asked), null);
});

test("an item that already had no label is not sent to the sorter: only a round that ends now is", async (t) => {
  const w = world(t);
  const old = await idOf(w, "Old item without a label");
  w.store.trackerHandle().run("UPDATE item SET state_category='active', sort_due_at=NULL WHERE id=?", old); // as it was before this change
  const fresh = await itemWithNoNextStep(w, "Fresh round");
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: "[]" });
  await w.engine.tick();
  assert.equal(w.asks.length, 1);
  assert.match(w.asks[0], /Fresh round/);
  assert.doesNotMatch(toDecide(w.asks[0]), /Old item without a label/);
  assert.equal(dueAt(w, old), null);
  assert.ok(fresh);
});

// A manta-handled label that allows a next one (the shared SETUP's only Manta label, L5, is terminal)
const SETUP_MANTA_NEXT = { ...SETUP, labels: [...SETUP.labels, { name: "L6", handlers: ["manta"], next: ["L3"], oneAtATime: false }] };

test("answering a question that closed the item's only Manta-only label, which allows a next one, sends it to the sorter, but any other answer does not", async (t) => {
  const w = world(t, { mantaDecision: async () => "ask", setupData: SETUP_MANTA_NEXT });
  const a = await idOf(w, "Asked about its step");
  await w.engine.label(you, { item: a, add: ["L6"], note: "ready" }); // the user's setting says ask: held about that label
  assert.equal(w.engine.item(a).held.reason, "user-visible");
  clearDue(w, a);
  await w.engine.set(you, { item: a, ask: null });
  assert.deepEqual(w.engine.item(a).labels, []);
  assert.equal(dueAt(w, a), T0);
  // an answer to a scope question closes no round
  const b = await idOf(w, "Asked about its scope");
  await w.engine.set(you, { item: b, ask: { reason: "scope", text: "which part?" } });
  clearDue(w, b);
  await w.engine.set(you, { item: b, ask: null });
  assert.equal(dueAt(w, b), null);
});

test("a terminal round (its label allows no next one) is never sent to the sorter, by any of the three ways a round ends", async (t) => {
  // 1. the user's answer closes a held terminal Manta-only label
  const w = world(t, { mantaDecision: async () => "ask" });
  const a = await idOf(w, "Held at the last step");
  await w.engine.label(you, { item: a, add: ["L5"], note: "ready" });
  assert.ok(dueAt(w, a), "the filing sort is still pending when the terminal round begins");
  await w.engine.set(you, { item: a, ask: null });
  assert.deepEqual(w.engine.item(a).labels, []);
  assert.equal(dueAt(w, a), null);
  // 2. someone other than the handler closes it
  const b = await idOf(w, "Closed by the user");
  await w.engine.label(you, { item: b, add: ["L3"], note: "n" });
  assert.ok(dueAt(w, b));
  await w.engine.label(you, { item: b, remove: ["L3"], note: "settled" });
  assert.equal(dueAt(w, b), null);
  // 3. its handler closes it and the task ends with no code version
  const c = await idOf(w, "Handler at the last step");
  await w.engine.label(you, { item: c, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  assert.ok(dueAt(w, c));
  await w.engine.label(dutyOf(c, labelId(w, "L3")), { item: c, note: "done" });
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  assert.equal(dueAt(w, c), null);
});

test("work that landed after a held terminal step is closed out, not restarted by the sorter", async (t) => {
  const w = world(t, { mantaDecision: async () => "ask", landed: async (_project, versions) => versions.length > 0 });
  const id = await idOf(w, "Built and merged");
  // the sorting that came with filing is NOT cleared by hand: it is still pending all the way to the closeout
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.label(dutyOf(id, labelId(w, "L3")), { item: id, note: "built" });
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
  await w.engine.label(you, { item: id, remove: ["L4"], next: "L5", note: "reviewed" }); // the terminal step, which asks the user
  assert.equal(w.engine.item(id).held.reason, "user-visible");
  await w.engine.set(you, { item: id, ask: null }); // merged: the user's answer
  assert.deepEqual(w.engine.item(id).labels, []);
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify([{ item: 1, priority: "normal", labels: ["L1"] }]) });
  await w.engine.tick();
  assert.equal(w.asks.length, 0, "the sorter was not asked about work that is finished");
  assert.equal(w.engine.item(id).state, "done");
  assert.equal(events(w, id, "shipped").length, 1);
});


// ---------------------------------------------------------------------------------------------------------------------------
// The tracker's own bookkeeping holds go to the project's sorter first; only real asks (and the ones sent back) reach the user
// ---------------------------------------------------------------------------------------------------------------------------
const waitsOf = (w) => w.engine.fleetView().waits;
const sortWith = async (w, choices) => {
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify(choices) });
  await w.engine.tick();
};
/** An item whose L1 handler finished without naming what comes next (its last report in the hold). */
async function itemHeldForNoNext(t, extra = {}) {
  const w = world(t, { lastReport: async () => "Next: ready to ship", ...extra });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  return { w, id };
}
/** L1 open on the item: closed and added again, twice more. The third add is the one the box holds (`label-repeat`). */
async function cameBackTwice(w, id) {
  await w.engine.label(you, { item: id, remove: ["L1"], note: "x" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "again" });
  await w.engine.label(you, { item: id, remove: ["L1"], note: "x" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "third" });
}

test("a handler that ends without naming what comes next is held for the sorter, not the user; the sorter's next step closes the step the hold was about, clears the hold and starts the new one", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  assert.equal(w.engine.item(id).held.reason, "no-next-label");
  assert.ok(w.engine.item(id).held.manta.since, "the hold is marked as Manta's");
  assert.deepEqual(waitsOf(w), [], "not in the user's list");
  assert.ok(dueAt(w, id), "the sorter is woken for it");
  assert.equal(w.engine.fleetView().projects[P].work.you, 0);
  await sortWith(w, [{ item: 1, priority: "normal", labels: ["L2"] }]);
  assert.match(w.asks.at(-1), /"stopped":"The handler of \\"L1\\" finished #1 without saying what comes next\. Its last report: Next: ready to ship"/, "the prompt carries the hold's sentence and the handler's report");
  assert.match(w.asks.at(-1), /was paused by the box/);
  const item = w.engine.item(id);
  assert.equal(item.held, null);
  assert.deepEqual(item.labels.map((l) => l.name), ["L2"], "the old step is closed and the new one is open");
  assert.equal(events(w, id, "answered").length, 1);
  assert.equal(JSON.parse(events(w, id, "answered")[0].data).by, "sorter");
  assert.equal(dueAt(w, id), null);
  assert.deepEqual(waitsOf(w), []);
  await w.engine.dispatchDue();
  assert.equal(w.launches.at(-1).label.name, "L2", "work resumes");
});

test("a stuck item the sorter drops is never in the user's list; the sorter's pick of a repeating label is not held at once, the next real third repeat goes straight to the lead", async (t) => {
  // drop
  const w = world(t);
  const { id } = await itemHeldStuck(w);
  assert.equal(w.engine.item(id).held.reason, "stuck");
  assert.deepEqual(waitsOf(w), []);
  await sortWith(w, [{ item: 1, drop: { reason: "nobody needs it" } }]);
  assert.equal(w.engine.item(id).state, "dropped");
  assert.deepEqual(waitsOf(w), []);
  // the same label a third time: the sorter picks it again. Its pick is applied (one more try for the step), never held in the same breath
  const r = world(t);
  const item = await idOf(r, "Loops");
  await r.engine.label(you, { item, add: ["L1"], note: "first" });
  await cameBackTwice(r, item);
  assert.equal(r.engine.item(item).held.reason, "label-repeat");
  assert.deepEqual(waitsOf(r), []);
  await sortWith(r, [{ item: 1, priority: "normal", labels: ["L1"] }]);
  assert.equal(r.engine.item(item).held, null, "the pick stands");
  assert.deepEqual(r.engine.item(item).labels.map((l) => l.name), ["L1"]);
  assert.equal(events(r, item, "held-to-lead").length, 0);
  assert.deepEqual(waitsOf(r), []);
  // counted from the pick (its own add is the first): the third add after it is held, and nothing happened in between, so the lead has it at once
  await r.engine.label(you, { item, remove: ["L1"], note: "x" });
  await r.engine.label(you, { item, add: ["L1"], note: "second after the pick" });
  assert.equal(r.engine.item(item).held, null, "the second add after the pick is allowed");
  await r.engine.label(you, { item, remove: ["L1"], note: "x" });
  await r.engine.label(you, { item, add: ["L1"], note: "third after the pick" });
  const again = r.engine.item(item).held;
  assert.equal(again.reason, "label-repeat");
  assert.ok(again.manta.leadAt, "handed to the lead at once: the sorter just chose this step");
  assert.equal(events(r, item, "held-to-lead").length, 1);
  assert.deepEqual(waitsOf(r), [], "and never the user's");
});

test("when the sorter asks the user, that real ask is in the user's list in the sorter's words and is not marked as sent back", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "Should this cover the mobile app too?" } }]);
  assert.equal(w.engine.item(id).held.reason, "scope");
  assert.equal(w.engine.item(id).held.manta, undefined);
  const waits = waitsOf(w);
  assert.deepEqual(waits.map((x) => [x.itemId, x.reason, x.text]), [[id, "scope", "Should this cover the mobile app too?"]]);
  assert.equal(waits[0].afterManta, undefined);
  assert.equal(dueAt(w, id), null);
});

test("a bookkeeping hold the sorter doesn't settle within a day (budget paused) goes to the project's lead once, keeping its reason and its original time; it is never the user's", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  const since = w.engine.item(id).held.since;
  w.now += SORT_DEBOUNCE_MS + 1;
  await w.engine.tick(); // the budget says wait: nothing is decided
  assert.ok(w.asks.length > 0);
  assert.equal(w.engine.item(id).held.manta.leadAt, undefined);
  w.now += DAY - SORT_DEBOUNCE_MS;
  await w.engine.tick();
  const held = w.engine.item(id).held;
  assert.deepEqual({ reason: held.reason, since: held.since, leadAt: held.manta.leadAt }, { reason: "no-next-label", since, leadAt: w.now });
  assert.deepEqual(waitsOf(w), []);
  await w.engine.tick();
  assert.equal(events(w, id, "held-to-lead").length, 1, "once");
  assert.equal(dueAt(w, id), null);
});

test("holds that are real asks reach the user at once and are never shown to the sorter", async (t) => {
  const w = world(t, { mantaDecision: async () => "never", postToManta: async () => ({ ok: true }) });
  const [a, b, c] = [await idOf(w, "Priority question"), await idOf(w, "Scope question"), await idOf(w, "Needs a visible change")];
  await w.engine.set(you, { item: a, ask: { reason: "priority", text: "How urgent?" } });
  await w.engine.set(you, { item: b, ask: { reason: "scope", text: "Which part?" } });
  await w.engine.label(you, { item: c, add: ["L5"], note: "ready" }); // merging is set to never: waits for the user
  const [d, e] = [await idOf(w, "Declined launch"), await idOf(w, "Unplaced")];
  w.launchResult = () => ({ ok: false, code: "DECLINED", error: "The user declined the task" });
  await w.engine.label(you, { item: d, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const reasons = Object.fromEntries(waitsOf(w).map((x) => [x.itemId, x.reason]));
  assert.deepEqual(reasons, { [a]: "priority", [b]: "scope", [c]: "user-visible", [d]: "scope" });
  assert.ok(waitsOf(w).every((x) => x.afterManta === undefined));
  for (const id of [a, b, c, d]) assert.equal(w.engine.item(id).held.manta, undefined);
  w.now += SORT_DEBOUNCE_MS + 1;
  w.asks.length = 0;
  w.askResult = () => ({ ok: true, text: "[]" });
  await w.engine.tick();
  for (const title of ["Priority question", "Scope question", "Needs a visible change", "Declined launch"]) assert.ok(!w.asks.map(toDecide).join("\n").includes(`"title":"${title}"`), `${title} was not offered to the sorter`);
  assert.ok(e);
});

test("a bookkeeping hold written before this rule is handed to the sorter by the first pass, its day starting then; it is not in the user's list", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  const raw = JSON.parse(sql(w, "SELECT held FROM item WHERE id=?", id).held);
  delete raw.manta;
  w.store.trackerHandle().run("UPDATE item SET held=?, sort_due_at=NULL WHERE id=?", JSON.stringify(raw), id); // as it was stored before
  w.now += 3 * HOUR;
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.manta.since, w.now);
  assert.ok(w.engine.item(id).held.since < w.now, "the hold's own time is kept");
  assert.equal(dueAt(w, id), w.now);
  assert.deepEqual(waitsOf(w), []);
});

test("the work split counts an item held for the sorter or the lead as 'with Manta', never as waiting on the user", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  assert.deepEqual(split(w, { runningJobIds: new Set() }), { ...ZERO, noNext: 1, noNextSorting: 1, noNextItems: [1] });
  w.now += DAY + SORT_DEBOUNCE_MS;
  await w.engine.tick();
  assert.deepEqual(split(w, { runningJobIds: new Set() }), { ...ZERO, noNext: 1, noNextSorting: 1, noNextItems: [1] }, "once it is the lead's it is still not waiting on the user");
  assert.ok(id);
});

test("answering a bookkeeping hold clears the sorter's wake for it", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  assert.ok(dueAt(w, id));
  await w.engine.set(you, { item: id, ask: null });
  assert.equal(w.engine.item(id).held, null);
  assert.equal(dueAt(w, id), null);
});

// ---------------------------------------------------------------------------------------------------------------------------
// A bookkeeping hold never takes a question away from the user (PR #1907 owner review, finding 1)
// ---------------------------------------------------------------------------------------------------------------------------
test("a scope question stays the user's when a label comes back a third time: it is not replaced, not marked as Manta's and never shown to the sorter", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Spend question");
  await w.engine.label(you, { item: id, add: ["L1"], note: "first" });
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "OK to spend $5?" } });
  const before = w.engine.item(id).held;
  const dueBefore = dueAt(w, id); // the item was filed unsorted, so it is due anyway; the hold must not change that
  await cameBackTwice(w, id);
  const held = w.engine.item(id).held;
  assert.deepEqual(held, before, "the question is exactly as it was");
  assert.equal(held.reason, "scope");
  assert.equal(held.manta, undefined);
  assert.equal(dueAt(w, id), dueBefore, "the hold did not wake the sorter");
  assert.deepEqual(waitsOf(w).map((x) => [x.itemId, x.reason, x.text, x.afterManta]), [[id, "scope", "OK to spend $5?", undefined]]);
  const kept = events(w, id, "held-kept");
  assert.equal(kept.length, 1);
  assert.deepEqual(JSON.parse(kept[0].data), { reason: "label-repeat", text: '"L1" came back a third time on #1' });
  await sortWith(w, [{ item: 1, priority: "normal", labels: ["L2"] }]);
  assert.ok(!w.asks.join("\n").includes("Spend question"), "never offered to the sorter");
  assert.equal(w.engine.item(id).held.reason, "scope");
  assert.equal(events(w, id, "answered").length, 0);
});

test("a hold the lead already owns stays as it is, with its mark, when a label nobody can take lands afterwards", async (t) => {
  const w = world(t);
  w.seats = new Set(["h1", "h2", "h3"]); // nobody holds L4
  const id = await idOf(w, "Gone quiet");
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  w.now += UNSORTED_MS + 1;
  for (let k = 0; k < 3; k++) { w.askResult = () => ({ ok: true, text: "[]" }); await w.engine.tick(); if (k < 2) w.now += ACTIVE_MS + 1; }
  assert.equal(w.engine.item(id).held.reason, "stuck");
  await afterADay(w); // the sorter had its day: the hold is the lead's now
  const before = w.engine.item(id).held;
  assert.ok(before.manta.leadAt);
  // the running task ends on a new commit: the box's rule adds a label nobody can take
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"], "the label still lands");
  // the label that landed has no handler: that hold replaces the old one, and the lead owns it at once (never the user's)
  const held = w.engine.item(id).held;
  assert.equal(held.reason, "no-handler");
  assert.ok(held.manta.leadAt, "the lead owns the replacement at once");
  assert.deepEqual(waitsOf(w), []);
  assert.equal(dueAt(w, id), null);
});

test("a bookkeeping hold that replaces another one the sorter hasn't settled keeps the older start, so repeats don't postpone the day it has", async (t) => {
  const { w, id } = await itemHeldForNoNext(t);
  const started = w.engine.item(id).held.manta.since;
  w.now += 3 * HOUR;
  await cameBackTwice(w, id);
  const held = w.engine.item(id).held;
  assert.equal(held.reason, "label-repeat", "the newer hold replaced the older");
  assert.equal(held.manta.since, started);
  assert.equal(held.manta.leadAt, undefined);
  w.now += DAY - 3 * HOUR; // a day after the FIRST hold reached the sorter
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.manta.leadAt, w.now, "the first day still counts");
  assert.equal(events(w, id, "held-to-lead").length, 1);
});

test("a no-handler hold is settled by the sorter: the label nobody could take is closed, the hold is cleared and the new step is open", async (t) => {
  const w = world(t);
  w.seats = new Set(["h1", "h2", "h3"]); // nobody holds L4
  const id = await idOf(w, "Built");
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.equal(w.engine.item(id).held.reason, "no-handler");
  assert.ok(w.engine.item(id).held.manta.since);
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
  assert.deepEqual(waitsOf(w), []);
  await sortWith(w, [{ item: 1, priority: "normal", labels: ["L1"] }]);
  const item = w.engine.item(id);
  assert.equal(item.held, null);
  assert.deepEqual(item.labels.map((l) => l.name), ["L1"], "L4 is closed and the new step is open");
  assert.equal(JSON.parse(events(w, id, "answered")[0].data).by, "sorter");
  assert.deepEqual(waitsOf(w), []);
  assert.equal(dueAt(w, id), null);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Needs you holds only what the user alone can answer, and it goes when the work moves on (docs/reviews/2026-12-14-slots-queue-needs-you-topics.md §A)
// ---------------------------------------------------------------------------------------------------------------------------
/** An item that built code (one version) and now has only L5 (a label only Manta handles) open: the user's setting is unreadable, so it waits on them. */
async function itemReadyToShip(t, extra = {}) {
  const { w, id } = await itemBuilding(t, extra);
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b" }));
  await w.engine.label(you, { item: id, remove: ["L4"], add: ["L5"], note: "ready" });
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L5"]);
  assert.equal(w.engine.item(id).held.reason, "user-visible");
  return { w, id };
}

test("A1: an item whose code landed with only a label Manta handles open is shipped: that label closes with it and its hold clears", async (t) => {
  const { w, id } = await itemReadyToShip(t, { landed: async (_project, versions) => versions.length > 0 });
  await w.engine.tick();
  const item = w.engine.item(id);
  assert.equal(item.state, "done");
  assert.equal(item.held, null);
  assert.deepEqual(item.labels, []);
  assert.equal(events(w, id, "shipped").length, 1);
  const removed = events(w, id, "label-removed").map((e) => JSON.parse(e.data)).filter((d) => d.label === "L5");
  assert.equal(removed.length, 1, "the Manta label is closed by the shipping");
  assert.deepEqual(waitsOf(w), []);
});

test("A1: the same item stays open and held while its code has not landed", async (t) => {
  const { w, id } = await itemReadyToShip(t, { landed: async () => false });
  await w.engine.tick();
  const item = w.engine.item(id);
  assert.equal(item.state, "active");
  assert.equal(item.held.reason, "user-visible");
  assert.deepEqual(item.labels.map((l) => l.name), ["L5"]);
  assert.equal(events(w, id, "shipped").length, 0);
});

test("A1: a label an agent handles still keeps the landed check from running", async (t) => {
  const { w, id } = await itemBuilding(t, { landed: async () => true });
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b" }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
  await w.engine.tick();
  assert.equal(w.engine.item(id).state, "active");
  assert.equal(events(w, id, "shipped").length, 0);
});

test("A2: a question for the user lapses when work happened on the item after it was asked; one with no work since stays", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "Which part?" } });
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "scope", "no work since the question: it stays");
  assert.equal(events(w, id, "answered").length, 0);
  await w.engine.jobEnded(endJob(w, w.launches[0]));
  await w.engine.tick();
  assert.equal(w.engine.item(id).held?.reason === "scope", false, "the question is gone");
  const [facts] = events(w, id, "answered").map((e) => ({ actor: JSON.parse(e.actor), data: JSON.parse(e.data) }));
  assert.deepEqual(facts.actor, { kind: "system", id: "facts" });
  assert.equal(facts.data.by, "facts");
  assert.equal(facts.data.reason, "scope");
  assert.ok(waitsOf(w).every((x) => x.reason !== "scope"));
});

test("A2: a question about a step lapses when that step is closed; a new question after it stands", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L5"], note: "ready" });
  assert.equal(w.engine.item(id).held.reason, "user-visible");
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "user-visible", "the step is still open");
  await w.engine.label(you, { item: id, remove: ["L5"], note: "done elsewhere" });
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null);
  assert.equal(JSON.parse(events(w, id, "answered")[0].data).by, "facts");
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "Another question" } });
  await w.engine.tick();
  assert.equal(w.engine.item(id).held.reason, "scope", "a later question is a new hold");
});

const factsAnswers = (w, id) => events(w, id, "answered").map((e) => JSON.parse(e.data)).filter((d) => d.by === "facts");

for (const [how, close] of [
  ["closed", (w, id) => w.engine.set(you, { item: id, state: "done" })],
  ["dropped", (w, id) => w.engine.set(you, { item: id, state: "dropped", reason: "not needed" })],
  ["merged into another", async (w, id) => w.engine.set(you, { item: id, mergeInto: await idOf(w, "Other") })],
]) {
  test(`A2: a question for the user on an item that is ${how} lapses with one facts answer and its reason, and the sweep adds no second`, async (t) => {
    const w = world(t);
    const id = await idOf(w, "First");
    await w.engine.set(you, { item: id, ask: { reason: "scope", text: "Which part?" } });
    await close(w, id);
    assert.equal(w.engine.item(id).held, null);
    const [facts, ...more] = factsAnswers(w, id);
    assert.equal(facts.reason, "scope");
    assert.ok(facts.why, "it says why");
    assert.equal(more.length, 0);
    await w.engine.tick();
    await w.engine.tick();
    assert.equal(factsAnswers(w, id).length, 1, "the sweep doesn't report it again");
  });
}

test("A2: a question for the user on an item the landed check ships lapses with one facts answer and its reason", async (t) => {
  const { w, id } = await itemReadyToShip(t, { landed: async (_project, versions) => versions.length > 0 });
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(w.engine.item(id).state, "done");
  const [facts, ...more] = factsAnswers(w, id);
  assert.equal(facts.reason, "user-visible");
  assert.ok(facts.why, "it says why");
  assert.equal(more.length, 0);
});

test("A2: a question on an item that was merged into another lapses", async (t) => {
  const w = world(t);
  const [a, b] = [await idOf(w, "First"), await idOf(w, "Second")];
  await w.engine.set(you, { item: a, ask: { reason: "scope", text: "Which?" } });
  await w.engine.set(you, { item: a, mergeInto: b });
  await w.engine.tick();
  assert.equal(sql(w, "SELECT held FROM item WHERE id=?", a).held, null);
});

/** The user answered a scope question about an item (and a priority one before it, when `before`), a day ago; the item is due for the sorter. */
async function itemAnswered(t, { first = "Which part?", before = null, extra = {} } = {}) {
  const w = world(t, extra);
  const id = await idOf(w, "Needs a decision");
  if (before) { await w.engine.set(you, { item: id, ask: before }); await w.engine.set(you, { item: id, ask: null }); }
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: first } });
  await w.engine.set(you, { item: id, ask: null });
  w.now += DAY;
  return { w, id };
}

test("A2: the same question the user answered within 7 days isn't asked again by the sorter, even worded with other case and punctuation; the sorter is told of the answer", async (t) => {
  const { w, id } = await itemAnswered(t);
  await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "which part??" } }]);
  assert.equal(w.engine.item(id).held, null);
  assert.match(w.asks.at(-1), /The user answered a question about this item on \d{4}-\d\d-\d\d \(\\"Which part\?\\"\)\. Don't ask it again/);
  assert.ok(events(w, id, "commented").some((e) => /not asked again/.test(JSON.parse(e.data).text)));
});

test("A2: a different question with the same reason gets through, and so does the same question after 7 days", async (t) => {
  const { w, id } = await itemAnswered(t);
  await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "Should the export include archived rows too?" } }]);
  assert.equal(w.engine.item(id).held?.text, "Should the export include archived rows too?");
  const late = await itemAnswered(t);
  late.w.now += 7 * DAY;
  await sortWith(late.w, [{ item: 1, ask: { reason: "scope", text: "Which part?" } }]);
  assert.equal(late.w.engine.item(late.id).held?.text, "Which part?");
  assert.doesNotMatch(late.w.asks.at(-1), /The user answered a question/);
});

test("A2: only the same question is suppressed: a reversed direction, another target or a negation gets through; case and punctuation don't make a new one", async (t) => {
  const asked = "Should we migrate from PostgreSQL to MySQL?";
  for (const text of ["Should we migrate from MySQL to PostgreSQL?", "Should we migrate from PostgreSQL to SQLite?", "Should we not migrate from PostgreSQL to MySQL?"]) {
    const { w, id } = await itemAnswered(t, { first: asked });
    await sortWith(w, [{ item: 1, ask: { reason: "scope", text } }]);
    assert.equal(w.engine.item(id).held?.text, text, text);
  }
  const { w, id } = await itemAnswered(t, { first: asked });
  await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "should we MIGRATE from postgresql, to mysql??" } }]);
  assert.equal(w.engine.item(id).held, null);
});

test("A2: an answer to a question of another reason in between doesn't let the first question through", async (t) => {
  const { w, id } = await itemAnswered(t, { first: "Which part?", before: null });
  // a priority question was answered after the scope one
  await w.engine.set(you, { item: id, ask: { reason: "priority", text: "How urgent is it?" } });
  await w.engine.set(you, { item: id, ask: null });
  await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "Which part?" } }]);
  assert.equal(w.engine.item(id).held, null, "still the answered question");
  assert.match(w.asks.at(-1), /How urgent is it\?/);
  assert.match(w.asks.at(-1), /Which part\?/, "both answers are in the sorter's notes");
});

test("A2: the chaser isn't allowed to ask the same answered question either; a different one stands", async (t) => {
  for (const [text, held] of [["Which part?", null], ["Is the deadline still Friday?", "Is the deadline still Friday?"]]) {
    const { w, id } = await itemAnswered(t);
    await chaserAsks(w, id, text);
    assert.equal(w.engine.item(id).held?.text ?? null, held);
  }
});

test("A2: answering many other questions in 7 days doesn't let an answered one through again, for the sorter or the chaser", async (t) => {
  for (const who of ["sorter", "chaser"]) {
    const { w, id } = await itemAnswered(t, { first: "Which part?" });
    for (const text of ["alpha beta gamma", "delta epsilon zeta", "eta theta iota", "kappa lambda mu", "nu xi omicron", "pi rho sigma"]) {
      await w.engine.set(you, { item: id, ask: { reason: "scope", text } });
      await w.engine.set(you, { item: id, ask: null });
    }
    if (who === "sorter") await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "Which part?" } }]);
    else {
      await chaserAsks(w, id, "Which part?");
    }
    assert.equal(w.engine.item(id).held, null, `${who}: still the answered question`);
  }
});

/** A real handler transition: the handler of L4 closes it and names L5 (a step only Manta handles; nobody has said yes, so the user is asked). */
async function approvalRequestedByHandler(t, extra = {}) {
  const { w, id } = await itemBuilding(t, extra);
  await w.engine.jobEnded(endJob(w, w.launches[0], { worktree: "/wt/x", baseSha: "a", endHead: "b" })); // a version: L4 follows L3
  await w.engine.dispatchDue();
  const l4 = w.launches.find((l) => l.label.name === "L4");
  await w.engine.label(dutyOf(id, l4.label.id), { item: id, next: "L5", note: "approved; ready to ship" });
  assert.equal(w.engine.item(id).held.reason, "user-visible");
  assert.equal(events(w, id, "handler-report").length, 1, "the report is written in the same call as the hold");
  return { w, id, l4 };
}

test("A2: a handler that closes its step and names one that needs the user's OK keeps that approval: it survives the report it came with, and the next sweeps", async (t) => {
  const { w, id } = await approvalRequestedByHandler(t);
  for (let k = 0; k < 3; k++) { w.now += HOUR; await w.engine.tick(); }
  assert.equal(w.engine.item(id).held?.reason, "user-visible");
  assert.equal(events(w, id, "answered").length, 0);
  assert.ok(waitsOf(w).some((x) => x.itemId === id && x.reason === "user-visible"));
});

test("A2: the approval stays when the handler's task then ends, done or failed; a failed or cut-off end never lapses a question", async (t) => {
  const { w, id, l4 } = await approvalRequestedByHandler(t);
  await w.engine.jobEnded(endJob(w, l4, { status: "failed", endReason: "stalled" }));
  await w.engine.tick();
  assert.equal(w.engine.item(id).held?.reason, "user-visible");
  // a plain question too: a failed end is not the work moving on
  const q = world(t);
  const item = await idOf(q);
  await q.engine.label(you, { item, add: ["L1"], note: "n" });
  await q.engine.dispatchDue();
  await q.engine.set(you, { item, ask: { reason: "scope", text: "Which part?" } });
  await q.engine.jobEnded(endJob(q, q.launches[0], { status: "failed", error: "boom", endReason: "stalled" }));
  await q.engine.tick();
  assert.equal(q.engine.item(item).held?.reason, "scope");
});

test("A2: a commit left by a handler whose task failed never lapses a question; the same commit from a task that succeeded does", async (t) => {
  for (const [status, kept] of [["failed", true], ["done", false]]) {
    const w = world(t);
    const id = await idOf(w);
    await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
    await w.engine.dispatchDue();
    await w.engine.set(you, { item: id, ask: { reason: "scope", text: "Which part?" } });
    await w.engine.jobEnded(endJob(w, w.launches[0], { status, error: status === "failed" ? "boom" : undefined, worktree: "/wt/x", baseSha: "a", endHead: "b".repeat(40) }));
    assert.equal(events(w, id, "code-version").length, 1, `${status}: the version is still a fact of the item`);
    await w.engine.tick();
    assert.equal(w.engine.item(id).held?.reason === "scope", kept, status);
  }
});

test("A2: a question stays when the task that asked it then ends, with a commit or not, and the next step waits for the answer", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const [asker] = w.launches;
  const caller = { ...dutyOf(id, asker.label.id), jobId: asker.ids.jobId };
  await w.engine.set(caller, { item: id, ask: { reason: "user-visible", text: "May projects lose access?" } });
  await w.engine.label(caller, { item: id, next: "L2", note: "spec written" });
  await w.engine.jobEnded(endJob(w, asker, { worktree: "/wt/x", baseSha: "a", endHead: "b".repeat(40) }));
  for (let k = 0; k < 2; k++) { w.now += HOUR; await w.engine.tick(); }
  assert.equal(w.engine.item(id).held?.text, "May projects lose access?");
  assert.equal(events(w, id, "answered").length, 0);
  assert.equal(w.launches.length, 1, "nothing is started while it waits");
  await w.engine.answerWait(answerOf(w, id, { answer: "yes" }));
  await w.engine.tick();
  assert.equal(w.launches.length, 2, "the answer lets the next step start");
});

test("A2: one set that closes an item and clears its question writes one answered event", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "Which part?" } });
  await w.engine.set(you, { item: id, state: "done", ask: null });
  assert.equal(w.engine.item(id).held, null);
  assert.equal(events(w, id, "answered").length, 1);
});

test("A2: the approval goes when its own step is closed, whatever else happened", async (t) => {
  const { w, id } = await approvalRequestedByHandler(t);
  await w.engine.label(you, { item: id, remove: ["L5"], note: "merged by the user" });
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null);
  assert.equal(JSON.parse(events(w, id, "answered").at(-1).data).by, "facts");
});

test("A3: a hold caused by the sorter's own pick (a third repeat) goes to the lead in the same pass, never to the user", async (t) => {
  const r = world(t);
  const item = await idOf(r, "Loops");
  await r.engine.label(you, { item, add: ["L1"], note: "first" });
  await cameBackTwice(r, item);
  await sortWith(r, [{ item: 1, priority: "normal", labels: ["L1"] }]); // the pick: the first add of the new count
  await r.engine.label(you, { item, remove: ["L1"], note: "x" });
  await r.engine.label(you, { item, add: ["L1"], note: "second after the pick" });
  await r.engine.label(you, { item, remove: ["L1"], note: "x" });
  // the item is paused for the sorter for another reason, and the sorter picks L1 once more: that add is the third since the first pick
  const now = r.now;
  r.store.trackerHandle().run("UPDATE item SET held=?, sort_due_at=? WHERE id=?", JSON.stringify({ reason: "stuck", text: "stuck", since: now, manta: { since: now } }), now, item);
  await sortWith(r, [{ item: 1, priority: "normal", labels: ["L1"] }]);
  const held = r.engine.item(item).held;
  assert.equal(held.reason, "label-repeat");
  assert.ok(held.manta.leadAt, "the sorter's pick wrote this hold: it is the lead's at once (the sorter just chose this step)");
  assert.equal(events(r, item, "held-to-lead").length, 1);
});

test("A4: the sorter and the chaser are told what the user lets agents do, and not to ask about it", async (t) => {
  const policy = { edit_code: "auto", handoff: "auto", merge: "auto", deploy: "tell", publish: "tell", send_external: "tell", delete_data: "tell", spend: "ask", settings: "never", agent_change: "tell", learn_preference: "tell" };
  const w = world(t, { autonomyPolicy: async () => policy });
  await idOf(w, "Needs a merge");
  await sortWith(w, []);
  const sort = w.asks.at(-1);
  assert.match(sort, /What the user lets agents do/);
  assert.match(sort, /- Done without asking: .*merge work into another branch/);
  assert.match(sort, /- Done, and the user is told afterwards: .*deploy or release anything.*delete or overwrite data/);
  assert.match(sort, /- Ask first \(only after the user says yes\): spend money or buy anything\./);
  assert.match(sort, /- Never done: change Manta's settings\./);
  assert.match(sort, /Never ask the user about an action listed under "Done without asking" or "Done, and the user is told afterwards"/);
  assert.match(sort, /A recoverable update of production data .* is an action agents take themselves, never a question to the user/);
  // the chaser
  const c = world(t, { autonomyPolicy: async () => policy });
  const id = await idOf(c, "Quiet");
  await c.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await c.engine.dispatchDue();
  c.now += UNSORTED_MS + 1;
  c.askResult = () => ({ ok: true, text: "[]" });
  await c.engine.tick();
  assert.match(c.asks.find((p) => /made no progress/.test(p)), /Never ask the user about an action listed under "Done without asking"/);
});

test("A4: settings that can't be read are not guessed at: no limits are claimed", async (t) => {
  const w = world(t, { autonomyPolicy: async () => { throw new Error("config unreadable"); } });
  await idOf(w, "Something");
  await sortWith(w, []);
  assert.doesNotMatch(w.asks.at(-1), /What the user lets agents do/);
  assert.ok(w.warnings.some((m) => /autonomy settings/.test(m)));
});

// ---------------------------------------------------------------------------------------------------------------------------
// Needs you: answer inline, dismiss, refresh or expire (spec 2026-12-14-needs-you-answer-inline §4, §5, §7)
// ---------------------------------------------------------------------------------------------------------------------------
const waitFor = (w, id) => {
  const wait = w.engine.fleetView().waits.find((x) => x.itemId === id);
  assert.ok(wait, "the question is in the user's list");
  return wait;
};
const answerOf = (w, id, patch = {}) => { const x = waitFor(w, id); return { waitId: x.waitId, holdSeq: x.holdSeq, ...patch }; };
const answeredEvents = (w, id) => events(w, id, "answered").map((e) => ({ actor: JSON.parse(e.actor), data: JSON.parse(e.data) }));
const eventCount = (w, id) => events(w, id).length;
const noChatPosts = () => { const posts = []; return { posts, postToManta: async (p) => { posts.push(p); return { ok: true }; } }; };
/** The handler of an open L2 round asked the user a question (a duty caller with the job's identity), and its task was stopped. */
async function handlerAsked(t, extra = {}) {
  const { w, id, spec } = await itemHandled(t, extra);
  const caller = { kind: "duty", project: P, itemId: id, labelId: spec.label.id, round: spec.round, id: "h2", jobId: spec.ids.jobId, filerKind: "agent", filerId: "h2", capKey: "root" };
  await w.engine.set(caller, { item: id, ask: { reason: "scope", text: "Only the API, or the UI too?" } });
  await w.engine.jobEnded(endJob(w, spec, { status: "stopped" }));
  return { w, id, spec };
}

/** A world whose lead chat takes a post: an answer on the sorter's route is carried out by the lead. */
const answering = (t) => world(t, { postToManta: async () => ({ ok: true }) });

test("AC-1: an inline answer clears the hold, is recorded as the user's, and rides on the queued task's prompt; no chat gets a message", async (t) => {
  const { posts, postToManta } = noChatPosts();
  const w = world(t, { postToManta });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: "Which part should it cover?" } });
  assert.equal(waitFor(w, id).next.kind, "resume");
  assert.equal(waitFor(w, id).next.agent, "h1");
  const r = await w.engine.answerWait(answerOf(w, id, { answer: "Only the API" }));
  assert.deepEqual(r, { ok: true, route: "resume" });
  assert.equal(w.engine.item(id).held, null);
  const [a] = answeredEvents(w, id);
  assert.deepEqual(a.actor, { kind: "you", id: "user" });
  assert.deepEqual({ by: a.data.by, via: a.data.via, answer: a.data.answer, route: a.data.route, reason: a.data.reason, question: a.data.question }, { by: "you", via: "needs-you", answer: "Only the API", route: "resume", reason: "scope", question: "Which part should it cover?" });
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "the queued row launches on the next dispatch");
  assert.match(w.launches[0].prompt, /The user answered a question on this item \(\d{4}-\d{2}-\d{2}\): “Which part should it cover\?” → “Only the API”\./);
  assert.deepEqual(posts, [], "no chat received a message");
});

test("AC-2: the answer to a question a handler asked, with its step still open and no task running, adds a new round of that step for the same handler, whose prompt carries the answer", async (t) => {
  const { w, id } = await handlerAsked(t);
  assert.equal(waitFor(w, id).next.kind, "resume");
  assert.equal(w.engine.dispatchRows(id).filter((d) => d.state === "waiting").length, 0, "nothing queued before the answer");
  assert.deepEqual(await w.engine.answerWait(answerOf(w, id, { answer: "The API only" })), { ok: true, route: "resume" });
  const rows = w.engine.dispatchRows(id);
  assert.deepEqual(rows.map((d) => [d.round, d.handler, d.state]), [[1, "h2", "ended"], [2, "h2", "waiting"]]);
  assert.deepEqual(w.engine.item(id).labels.map((l) => [l.name, l.round]), [["L2", 2]], "the step is open again, as round 2");
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.equal(w.launches[1].round, 2);
  assert.match(w.launches[1].prompt, /“Only the API, or the UI too\?” → “The API only”/);
});

test("a step's task is told of the user's answers newer than the step's previous round, never an older one again", async (t) => {
  const w = answering(t);
  const id = await idOf(w);
  const chaser = { kind: "chaser", id: "x" };
  await w.engine.set(chaser, { item: id, ask: { reason: "scope", text: "First question?" } });
  await w.engine.answerWait(answerOf(w, id, { answer: "first answer" }));
  await w.engine.label(you, { item: id, add: ["L2"], note: "n" });
  await w.engine.dispatchDue();
  assert.match(w.launches[0].prompt, /“First question\?” → “first answer”/, "round 1 hears every answer so far");
  const spec = w.launches[0];
  await w.engine.set({ kind: "duty", project: P, itemId: id, labelId: spec.label.id, round: 1, id: "h2", jobId: spec.ids.jobId, filerKind: "agent", filerId: "h2", capKey: "root" }, { item: id, ask: { reason: "scope", text: "Second question?" } });
  await w.engine.jobEnded(endJob(w, spec, { status: "stopped" }));
  await w.engine.answerWait(answerOf(w, id, { answer: "second answer" }));
  await w.engine.dispatchDue();
  assert.equal(w.launches[1].round, 2);
  assert.match(w.launches[1].prompt, /“Second question\?” → “second answer”/);
  assert.doesNotMatch(w.launches[1].prompt, /first answer/);
});

test("AC-3 (needs-you B): an answer with no open step and no queued task is posted once to the project's lead chat, with the question, the choice and the item; the sorter is not woken and has no note for it", async (t) => {
  const { posts, postToManta } = noChatPosts();
  const w = world(t, { postToManta });
  const id = await idOf(w);
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "priority", text: "How urgent is this?", options: ["Now", "Later"] } });
  w.store.trackerHandle().run("UPDATE item SET sort_due_at=NULL WHERE id=?", id);
  assert.equal(waitFor(w, id).next.kind, "sorter");
  assert.deepEqual(await w.engine.answerWait(answerOf(w, id, { choice: "Now" })), { ok: true, route: "sorter" });
  assert.equal(dueAt(w, id), null, "the sorter is not woken: it could not carry the answer out");
  assert.equal(w.engine.item(id).held, null);
  assert.equal(posts.length, 1, "one post");
  assert.equal(posts[0].createChat, true, "a chat is made when none is open");
  assert.equal(posts[0].itemId, id);
  assert.match(posts[0].text, /#1 .*How urgent is this\?.*Now/);
  assert.equal(answeredEvents(w, id)[0].data.route, "lead");
  await w.engine.tick();
  assert.equal(posts.length, 1, "a later pass doesn't send it again");
  assert.equal(w.asks.length, 0, "no sorter call");
});

test("AC-3 (needs-you B): a post that can't be sent is kept and sent again at the next pass as the same message; a refused one says so once", async (t) => {
  let up = false;
  const sent = [];
  const w = world(t, { postToManta: async (p) => { if (!up) throw new Error("the chat is down"); sent.push(p); return { ok: true }; } });
  const id = await idOf(w);
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "priority", text: "How urgent is this?" } });
  await w.engine.answerWait(answerOf(w, id, { answer: "Before Friday" }));
  assert.equal(sent.length, 0);
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(w.warnings.filter((m) => /couldn't tell the lead chat/.test(m)).length, 1, "said once");
  up = true;
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(sent.length, 1, "sent once it can be");
  assert.match(sent[0].text, /Before Friday/);
});

test("needs-you AC7: after the user's answer the same step added again is not 'the third time'", async (t) => {
  const w = world(t, { postToManta: async () => ({ ok: true }) });
  const id = await idOf(w, "Goes round");
  await w.engine.label(you, { item: id, add: ["L1"], note: "first" });
  await w.engine.label(you, { item: id, remove: ["L1"], note: "x" });
  await w.engine.label(you, { item: id, add: ["L1"], note: "second" });
  await w.engine.label(you, { item: id, remove: ["L1"], note: "x" });
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: "Which part?" } });
  await w.engine.answerWait(answerOf(w, id, { answer: "Only the API" }));
  await w.engine.label(you, { item: id, add: ["L1"], note: "third, but after the answer" });
  assert.equal(w.engine.item(id).held, null, "not held as a third repeat");
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L1"]);
});

test("needs-you AC7: the user's answer restarts the chase count, so the next chase doesn't hold the item stuck", async (t) => {
  const { w, id } = await itemBuilding(t, { postToManta: async () => ({ ok: true }) });
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: "Which part?" } });
  w.store.trackerHandle().run("UPDATE item SET chase_count=2 WHERE id=?", id);
  await w.engine.answerWait(answerOf(w, id, { answer: "Only the API" }));
  assert.equal(sql(w, "SELECT chase_count AS n FROM item WHERE id=?", id).n, 0, "the chase count restarts");
  w.now += ACTIVE_MS + 1;
  await w.engine.tick(); // the chaser's turn
  assert.equal(w.engine.item(id).held, null, "not held stuck");
});

test("AC-4: the answer to a question about a step only Manta handles asks Manta again with the answer (in a chat made when none is open) and does not close the step; the lead's own answer in chat still does", async (t) => {
  const { posts, postToManta } = noChatPosts();
  const w = world(t, { mantaDecision: async () => "ask", postToManta });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L5"], note: "ready" });
  assert.equal(w.engine.item(id).held.reason, "user-visible");
  const wait = waitFor(w, id);
  assert.deepEqual({ kind: wait.next.kind, step: wait.next.step }, { kind: "manta-step", step: "L5" });
  assert.deepEqual(await w.engine.answerWait(answerOf(w, id, { answer: "Yes, merge it" })), { ok: true, route: "manta-step" });
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L5"], "the step stays open: Manta closes it");
  assert.equal(w.engine.item(id).held, null);
  assert.equal(posts.length, 0, "queued, not posted yet");
  await w.engine.dispatchDue();
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /answered: “Yes, merge it”/);
  assert.equal(posts[0].createChat, true, "with no chat open, a new led chat is made in the project's folder");
  assert.equal(posts[0].itemId, id);
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L5"], "still open after the ask");
  // the posted turn is the one that may close the step
  assert.deepEqual(w.engine.mantaTurn(posts[0].messageId), { project: P, itemId: id, labelId: labelId(w, "L5"), round: 1 });
  // the lead answering in a chat (tracker_set ask:null) is as before: the answer closes the step
  const lead = world(t, { mantaDecision: async () => "ask", postToManta: async () => ({ ok: true }) });
  const b = await idOf(lead);
  await lead.engine.label(you, { item: b, add: ["L5"], note: "ready" });
  await lead.engine.set(you, { item: b, ask: null });
  assert.deepEqual(lead.engine.item(b).labels, []);
});

test("AC-5: a duty conflict is settled with the user's own duty change, and a project question places the item", async (t) => {
  const team = [{ slug: "h1", duties: ["sort"] }, { slug: "h2", duties: ["sort"] }];
  const w = world(t, { capabilities: async () => team, projectChoices: async () => [{ slug: P, name: "Proj" }] });
  await idOf(w);
  w.now += DAY + 1;
  const conflict = w.engine.fleetView().waits.find((x) => x.reason === "duty-conflict");
  assert.deepEqual([conflict.waitId, conflict.choiceOnly, conflict.next.kind], [`duty:${P}:sort`, true, "apply"]);
  assert.deepEqual(await w.engine.answerWait({ waitId: conflict.waitId, holdSeq: conflict.holdSeq, choice: "h2" }), { ok: true, route: "apply" });
  assert.equal(sql(w, "SELECT agent_slug AS a FROM duty WHERE project_slug=? AND duty='sort' AND label_id IS NULL", P).a, "h2");
  assert.equal(w.engine.fleetView().waits.some((x) => x.reason === "duty-conflict"), false, "it left Needs you");
  await rejects(w.engine.answerWait({ waitId: conflict.waitId, holdSeq: conflict.holdSeq, choice: "h1" }), "STALE");
  // no project
  const loose = (await w.engine.file({ ...filer("a"), project: null }, { title: "Loose end", why: "no project known" })).item;
  w.now += DAY + 1;
  await w.engine.tick();
  const wait = waitFor(w, loose.id);
  assert.deepEqual([wait.reason, wait.choiceOnly, wait.next.kind], ["no-project", true, "apply"]);
  await rejects(w.engine.answerWait({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "not-a-project" }), "INVALID");
  assert.deepEqual(await w.engine.answerWait({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: P }), { ok: true, route: "apply" });
  const placed = w.engine.item(loose.id);
  assert.deepEqual([placed.project, placed.held], [P, null]);
  assert.equal(answeredEvents(w, loose.id)[0].data.choice, P);
});

test("AC-6: a model's ask keeps its options and recommendation on the hold and on the wire; a recommendation outside the options is refused; none is added when the model gave none", async (t) => {
  const w = world(t, { postToManta: async () => ({ ok: true }) });
  const a = await idOf(w, "One");
  const b = await idOf(w, "Two");
  const c = await idOf(w, "Three");
  await w.engine.set(you, { item: a, ask: { reason: "scope", text: "Which part?", options: ["A", "B"], recommended: "B" } });
  const wire = waitFor(w, a);
  assert.deepEqual([wire.options, wire.recommended, wire.question, wire.choiceOnly], [["A", "B"], "B", "Which part?", undefined]);
  await w.engine.set(you, { item: b, ask: { reason: "scope", text: "Which part?", options: ["A", "B"] } });
  assert.deepEqual([waitFor(w, b).options, "recommended" in waitFor(w, b)], [["A", "B"], false]);
  await w.engine.set(you, { item: c, ask: { reason: "scope", text: "Which part?" } });
  assert.deepEqual(["options" in waitFor(w, c), "recommended" in waitFor(w, c)], [false, false]);
  await rejects(w.engine.set(you, { item: c, ask: { reason: "scope", text: "Q?", options: ["A", "B"], recommended: "C" } }), "INVALID", /recommended/);
  await rejects(w.engine.set(you, { item: c, ask: { reason: "scope", text: "Q?", recommended: "A" } }), "INVALID", /recommended/);
  // the choice that is sent is one of the options, as given
  await rejects(w.engine.answerWait(answerOf(w, a, { choice: "C" })), "INVALID", /options/);
  assert.deepEqual(await w.engine.answerWait(answerOf(w, a, { choice: "B" })), { ok: true, route: "sorter" });
  assert.equal(answeredEvents(w, a)[0].data.choice, "B");
  // a sorter's ask with options reaches the hold too (the answered item is due for it)
  await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "Which one?", options: ["X", "Y"], recommended: "X" } }]);
  assert.deepEqual([waitFor(w, a).question, waitFor(w, a).options, waitFor(w, a).recommended], ["Which one?", ["X", "Y"], "X"]);
});

test("AC-7: dismissing records it as the user's, makes the sorter due, and the same question is not asked again within 7 days; dismissing a no-project question drops the item", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: "Which part should it cover?" } });
  w.store.trackerHandle().run("UPDATE item SET sort_due_at=NULL WHERE id=?", id);
  assert.deepEqual(await w.engine.dismissWait(answerOf(w, id)), { ok: true, route: "sorter" });
  assert.equal(w.engine.item(id).held, null);
  assert.equal(answeredEvents(w, id)[0].data.dismissed, true);
  assert.equal(answeredEvents(w, id)[0].data.by, "you");
  assert.equal(dueAt(w, id), T0);
  // the sorter asks the very same question: refused as a comment, no hold
  await sortWith(w, [{ item: 1, ask: { reason: "scope", text: "Which part should it cover?" } }]);
  assert.equal(w.engine.item(id).held, null);
  assert.match(w.asks.at(-1), /dismissed a question about this item on \d{4}-\d{2}-\d{2} \(\\"Which part should it cover\?\\"\) as no longer relevant\. Don't ask it again\./);
  assert.equal(events(w, id, "commented").length, 1, "refused: a comment, no hold");
  // no project: the only question the item can have, dismissed, drops it
  const loose = (await w.engine.file({ ...filer("a"), project: null }, { title: "Loose end", why: "no project known" })).item;
  w.now += DAY + 1;
  await w.engine.tick();
  assert.deepEqual(await w.engine.dismissWait(answerOf(w, loose.id)), { ok: true, route: "apply" });
  const dropped = w.engine.item(loose.id);
  assert.deepEqual([dropped.state, dropped.dropReason, dropped.held], ["dropped", "dismissed by the user", null]);
});

test("AC-7: dismissing a question about a step only Manta handles closes the step with the note; dismissing a handler's question starts no new round and hands the item to the sorter", async (t) => {
  const { w, id } = await itemWaitingOnOk(t);
  assert.deepEqual(await w.engine.dismissWait(answerOf(w, id)), { ok: true, route: "manta-step" });
  assert.deepEqual(w.engine.item(id).labels, []);
  assert.equal(events(w, id, "label-removed").some((e) => JSON.parse(e.data).note === "dismissed by the user"), true);
  const h = await handlerAsked(t);
  assert.deepEqual(await h.w.engine.dismissWait(answerOf(h.w, h.id)), { ok: true, route: "resume" });
  assert.deepEqual(h.w.engine.dispatchRows(h.id).map((d) => d.round), [1], "no new round");
  assert.ok(dueAt(h.w, h.id), "the item goes to the sorter");
});

test("AC-8: an answer for a question that has moved on is refused STALE with the reason, and nothing is written", async (t) => {
  const w = answering(t);
  const id = await idOf(w);
  const chaser = { kind: "chaser", id: "x" };
  await w.engine.set(chaser, { item: id, ask: { reason: "scope", text: "First question?" } });
  const old = answerOf(w, id, { answer: "x" });
  await w.engine.set(chaser, { item: id, ask: { reason: "scope", text: "A different question?" } });
  assert.ok(waitFor(w, id).holdSeq > old.holdSeq);
  const before = eventCount(w, id);
  await rejects(w.engine.answerWait(old), "STALE", /changed/);
  await rejects(w.engine.dismissWait(old), "STALE");
  assert.deepEqual([eventCount(w, id), w.engine.item(id).held.text], [before, "A different question?"], "nothing was written");
  // answered meanwhile (on another device), then lapsed by the facts: each says why
  const first = answerOf(w, id, { answer: "from the phone" });
  await w.engine.answerWait(first);
  await rejects(w.engine.answerWait({ ...first, answer: "from the desktop" }), "STALE", /another device/);
  await rejects(w.engine.answerWait({ waitId: id, holdSeq: 1, answer: "x" }), "STALE");
  await w.engine.set(you, { item: id, state: "dropped", reason: "no longer needed" });
  await rejects(w.engine.answerWait(first), "STALE", /closed/);
  await rejects(w.engine.answerWait({ waitId: "itm_nope", holdSeq: 1, answer: "x" }), "NOT_FOUND");
  await rejects(w.engine.answerWait({ waitId: id, holdSeq: 1 }), "INVALID");
  await rejects(w.engine.answerWait({ waitId: id, holdSeq: 1, answer: "a", choice: "b" }), "INVALID");
  await rejects(w.engine.answerWait({ waitId: id, holdSeq: 1, answer: "x".repeat(1001) }), "INVALID");
});

test("AC-8: a question the facts lapsed says so", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: "Which part?" } });
  const shown = answerOf(w, id, { answer: "x" });
  await w.engine.linkWork({ item: id, project: P, jobId: "job_from_a_chat" }); // work started on the item: the question lapses on the next pass
  await w.engine.tick();
  await rejects(w.engine.answerWait(shown), "STALE", /lapsed: work moved on/);
});

test("AC-9: a question the box asked is kept on the list by the facts alone, at 24 and 48 hours, with no model call and an event each; at 72 hours nothing changes", async (t) => {
  const { w, id } = await itemWaitingOnOk(t); // "waiting on your OK": the box's own question about an open step
  const since = w.engine.item(id).held.since;
  const recheckAsks = () => w.askOpts.filter((o) => o?.kind === "recheck").length;
  await w.engine.tick();
  assert.deepEqual([w.engine.item(id).held.refreshes ?? 0, events(w, id, "refreshed").length], [0, 0], "not before 24 hours");
  for (const [hours, n] of [[24, 1], [48, 2]]) {
    w.now = T0 + hours * HOUR;
    await w.engine.tick();
    const held = w.engine.item(id).held;
    assert.deepEqual([held.refreshes, held.checkedAt, held.surfacedAt, held.since, events(w, id, "refreshed").length], [n, w.now, w.now, since, n], `at ${hours} h`);
    assert.equal(waitFor(w, id).refreshes, n);
    assert.equal(waitFor(w, id).surfacedAt, w.now);
  }
  w.now = T0 + 72 * HOUR;
  await w.engine.tick();
  assert.deepEqual([w.engine.item(id).held.refreshes, events(w, id, "refreshed").length], [2, 2], "the cap: no more bumps, no event");
  assert.equal(recheckAsks(), 0, "no model call for a box-made question");
  assert.notEqual(w.engine.item(id).held, null, "it stays on the list: never expired at the cap");
});

/** Three items of the project, each held by the chaser's question (a model-made hold), all asked at T0. */
async function threeModelHolds(t, extra = {}) {
  const w = world(t, { ...extra });
  const ids = [];
  for (const title of ["One", "Two", "Three"]) {
    const id = await idOf(w, title);
    await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: `Question about ${title}?` } });
    ids.push(id);
  }
  return { w, ids };
}
const recheckReply = (w, verdicts) => { w.askResult = (prompt) => (/re-check questions/.test(prompt) ? verdicts() : { ok: true, text: "[]" }); };
const rechecks = (w) => w.askOpts.filter((o) => o?.kind === "recheck").length;

test("AC-10: the model-made questions due in one project are re-checked in ONE call: keep refreshes, expire clears the hold with the reason and makes the item due for the sorter", async (t) => {
  const { w, ids } = await threeModelHolds(t);
  w.store.trackerHandle().run("UPDATE item SET sort_due_at=NULL");
  recheckReply(w, () => ({ ok: true, text: JSON.stringify([{ item: 1, decision: "keep", why: "still open" }, { item: 2, decision: "expire", why: "it shipped in another item" }]) }));
  w.now = T0 + 25 * HOUR;
  await w.engine.tick();
  assert.equal(rechecks(w), 1, "exactly one call for three due questions");
  const prompt = w.asks.find((p) => /re-check questions/.test(p));
  assert.match(prompt, /Question about One\?/);
  assert.match(prompt, /Question about Three\?/);
  assert.deepEqual([w.engine.item(ids[0]).held.refreshes, events(w, ids[0], "refreshed").length], [1, 1], "keep");
  assert.equal(JSON.parse(events(w, ids[0], "refreshed")[0].data).why, "still open");
  assert.equal(w.engine.item(ids[1]).held, null, "expire clears the hold");
  assert.deepEqual(answeredEvents(w, ids[1]).map((e) => [e.actor, e.data.by, e.data.why]), [[{ kind: "system", id: "recheck" }, "recheck", "it shipped in another item"]]);
  assert.equal(dueAt(w, ids[1]), w.now, "the item goes to the sorter");
  assert.deepEqual([w.engine.item(ids[2]).held.refreshes ?? 0, answeredEvents(w, ids[2]).length], [0, 0], "no decision for it: untouched, asked again next pass");
});

test("AC-10: a budget refusal, a failed call and an unreadable reply change no question and write no event; a model never expires a question for want of an answer", async (t) => {
  const { w, ids } = await threeModelHolds(t);
  const snapshot = () => ids.map((id) => [JSON.stringify(w.engine.item(id).held), eventCount(w, id)]);
  const before = snapshot();
  assert.ok(before.every(([held]) => held));
  w.now = T0 + 25 * HOUR;
  for (const [answer, wait] of [[{ ok: false, code: "budget" }, BUDGET_RETRY_MS], [{ ok: false, code: "unavailable" }, 31 * 60_000], [{ ok: true, text: "I think they are all fine." }, 31 * 60_000]]) {
    const calls = rechecks(w);
    recheckReply(w, () => answer);
    await w.engine.tick();
    assert.equal(rechecks(w), calls + 1, JSON.stringify(answer));
    assert.deepEqual(snapshot(), before, `no hold changed and no event was written after ${JSON.stringify(answer)}`);
    w.now += wait + 1;
  }
});

test("AC-10: an answer for a question that changed meanwhile is dropped", async (t) => {
  const { w, ids } = await threeModelHolds(t);
  w.now = T0 + 25 * HOUR;
  recheckReply(w, () => {
    // the user answers item 1 while the model is thinking
    w.store.trackerHandle().run("UPDATE item SET held=NULL WHERE id=?", ids[0]);
    w.store.trackerHandle().run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", ids[0], "answered", JSON.stringify({ kind: "you", id: "user" }), JSON.stringify({ by: "you", via: "needs-you" }), w.now);
    return { ok: true, text: JSON.stringify([{ item: 1, decision: "expire", why: "x" }]) };
  });
  await w.engine.tick();
  assert.deepEqual(answeredEvents(w, ids[0]).map((e) => e.data.by), ["you"], "the model's late decision wrote nothing");
});

test("the View item read gives the item, its open steps, its question and its last 20 events oldest first; an unknown item is NOT_FOUND", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L2"], note: "go" });
  await w.engine.dispatchDue();
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: "Which part?" } });
  for (let n = 0; n < 25; n++) await w.engine.comment(you, { item: id, text: `note ${n}` });
  const { item } = w.engine.itemDetail(id);
  assert.deepEqual([item.id, item.number, item.project, item.title, item.why, item.state, item.question], [id, 1, P, "Something is wrong", "because", "active", "Which part?"]);
  assert.deepEqual(item.steps, [{ name: "L2", round: 1, note: "go" }]);
  assert.equal(item.events.length, 20);
  assert.deepEqual(item.events.map((e) => e.seq), [...item.events.map((e) => e.seq)].sort((a, b) => a - b), "oldest first");
  assert.deepEqual([item.events.at(-1).kind, item.events.at(-1).who, item.events.at(-1).note], ["commented", "you", "note 24"]);
  assert.throws(() => w.engine.itemDetail("itm_nope"), (e) => e.code === "NOT_FOUND");
  const h = await handlerAsked(t);
  const ended = h.w.engine.itemDetail(h.id).item.events.find((e) => e.kind === "work-ended");
  assert.deepEqual([ended.who, ended.agent, ended.step], ["box", "h2", "L2"]);
});

test("every wait carries its answer fields: the token, the sentence, the next kind with the agent or step, when it last reached the user", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set(you, { item: id, ask: { reason: "scope", text: "Which part?" } });
  const x = waitFor(w, id);
  assert.deepEqual([x.waitId, x.holdSeq > 0, x.question, x.next, x.surfacedAt, x.refreshes], [id, true, "Which part?", { kind: "sorter" }, w.engine.item(id).held.since, 0]);
});


// ---------------------------------------------------------------------------------------------------------------------
// the settle check (spec 2026-12-15 §5, AC-8 … AC-13): a question the user's settings already answer is settled by Manta
// ---------------------------------------------------------------------------------------------------------------------
const sorterCall = { kind: "sorter", id: "s", project: P };
const chaserCall = { kind: "chaser", id: "c", project: P };
const AUTONOMOUS_POLICY = effectivePolicy({ mode: "autonomous", overrides: { spend: "tell" } });
const BALANCED_POLICY = effectivePolicy({ mode: "balanced" });
const settleReply = (over = {}) => ({ ok: true, text: JSON.stringify([{ id: 1, option: "Close it", kind: "close-item", regression: false, userOnly: false, product: false, projectForbids: false, why: "the fix shipped", ...over }]) });
const CLOSE_ASK = { reason: "scope", text: "The CLI fix is published as ethernal-cli 2.4.0, so can this item be closed?", options: ["Close it", "Keep it open"], recommended: "Close it", act: { kind: "close-item" } };
const settleWorld = (t, extra = {}) => world(t, { settleChecks: true, autonomyPolicy: async () => AUTONOMOUS_POLICY, ...extra });
const notesOf = (w) => w.engine.takeNotes(P);

test("AC-8: the chaser's ask that says it would close the item (act close-item, recommended) is settled with NO model call: the item is done, one answer by Manta is recorded, one note is queued, and Needs you does not list it", async (t) => {
  const w = settleWorld(t);
  const id = await idOf(w);
  await w.engine.set(chaserCall, { item: id, ask: CLOSE_ASK });
  assert.deepEqual(waitsOf(w), [], "while the check has not looked at it, it is nobody's question");
  assert.equal(w.engine.item(id).held.settle.pending, true);
  await w.engine.tick();
  assert.deepEqual(w.settleAsks, [], "no model call");
  const item = w.engine.item(id);
  assert.equal(item.state, "done");
  assert.equal(item.held, null);
  const [a] = events(w, id, "answered").map((e) => JSON.parse(e.data));
  assert.deepEqual({ by: a.by, via: a.via, kind: a.kind, level: a.level, choice: a.choice, reason: a.reason, question: a.question }, { by: "manta", via: "settle", kind: "close-item", level: "tracker", choice: "Close it", reason: "scope", question: CLOSE_ASK.text });
  assert.equal(JSON.parse(events(w, id, "answered")[0].actor).id, "manta");
  const note = notesOf(w);
  assert.match(note, /I settled #1 myself/);
  assert.match(note, /closed it/);
  assert.match(note, /Say “undo #1” to reopen it and have me ask you\./);
  assert.equal(notesOf(w), null, "said once");
  assert.deepEqual(waitsOf(w), []);
});

test("AC-8 (a wait): the answer that is only to wait changes nothing but hides the item for a day, then it is looked at again", async (t) => {
  const w = settleWorld(t);
  const id = await idOf(w);
  await w.engine.set(chaserCall, { item: id, ask: { reason: "scope", text: "The Mac is unreachable: wait, ship unverified, or drop it?", options: ["Wait for the Mac", "Ship unverified", "Drop it"], recommended: "Wait for the Mac", act: { kind: "wait" } } });
  await w.engine.tick();
  assert.equal(w.engine.item(id).held, null);
  assert.equal(w.engine.item(id).state, "open");
  assert.equal(sql(w, "SELECT not_before AS n FROM item WHERE id=?", id).n, w.now + DAY);
  assert.deepEqual(w.settleAsks, []);
});

test("AC-9: a merge under Autonomous is settled through Manta in the project's chat, after the model's project check; under Balanced it goes to the user with no model call; unreadable settings go to the user", async (t) => {
  const posts = [];
  const ask = { reason: "user-visible", text: "The fix is approved and green. Merge it now, or tell me what's holding it?", options: ["Merge it", "Hold it"], recommended: "Merge it", act: { kind: "merge" } };
  // Autonomous
  const a = settleWorld(t, { postToManta: async (p) => { posts.push(p); return { ok: true }; } });
  a.settleResult = () => settleReply({ option: "Merge it", kind: "merge" });
  const ida = await idOf(a);
  await a.engine.set(sorterCall, { item: ida, ask });
  await a.engine.tick();
  assert.equal(a.settleAsks.length, 1, "the one project check");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].project, P);
  assert.match(posts[0].text, /^Settled under your settings \(done without asking\): “The fix is approved and green\./);
  assert.match(posts[0].text, /→ “Merge it”\. Do it, then report in one line\.$/);
  assert.equal(a.engine.item(ida).held, null);
  const ans = events(a, ida, "answered").map((e) => JSON.parse(e.data))[0];
  assert.deepEqual([ans.by, ans.kind, ans.level], ["manta", "merge", "auto"]);
  assert.match(notesOf(a), /I settled #1 myself \(done without asking\): Merge it/);
  // Balanced: merge = ask
  const b = settleWorld(t, { autonomyPolicy: async () => BALANCED_POLICY, postToManta: async (p) => { posts.push(p); return { ok: true }; } });
  const idb = await idOf(b);
  await b.engine.set(sorterCall, { item: idb, ask });
  await b.engine.tick();
  assert.deepEqual(b.settleAsks, [], "no model call");
  assert.deepEqual(waitsOf(b).map((x) => [x.itemId, x.reason]), [[idb, "user-visible"]]);
  // unreadable settings
  const c = settleWorld(t, { autonomyPolicy: async () => { throw new Error("config unreadable"); }, postToManta: async (p) => { posts.push(p); return { ok: true }; } });
  const idc = await idOf(c);
  await c.engine.set(sorterCall, { item: idc, ask });
  await c.engine.tick();
  assert.deepEqual(c.settleAsks, []);
  assert.deepEqual(waitsOf(c).map((x) => x.itemId), [idc]);
  assert.equal(posts.length, 1, "only the Autonomous one told Manta");
});

test("AC-9: an action outside the tracker is not settled when Manta can't be told (no chat of the project is open): the user is asked as before", async (t) => {
  const w = settleWorld(t, { postToManta: async () => ({ ok: false, code: "NO_CHAT" }) });
  w.settleResult = () => settleReply({ option: "Merge it", kind: "merge" });
  const id = await idOf(w);
  await w.engine.set(sorterCall, { item: id, ask: { reason: "user-visible", text: "Merge it now?", options: ["Merge it", "Hold it"], recommended: "Merge it", act: { kind: "merge" } } });
  await w.engine.tick();
  assert.equal(events(w, id, "answered").length, 0);
  assert.deepEqual(waitsOf(w).map((x) => x.itemId), [id]);
});

const MERGE_NOW = { reason: "user-visible", text: "Merge it now?", options: ["Merge it", "Hold it"], recommended: "Merge it", act: { kind: "merge" } };
test("AC-9: the project's written rules that can't be read are not 'no rules': a merge is the user's, Manta is told nothing; a close needs no rules and is still settled", async (t) => {
  const posts = [];
  const w = settleWorld(t, { postToManta: async (p) => { posts.push(p); return { ok: true }; }, rulesFor: async () => { throw new Error("disk error"); } });
  w.settleResult = () => settleReply({ option: "Merge it", kind: "merge" });
  const id = await idOf(w);
  await w.engine.set(sorterCall, { item: id, ask: MERGE_NOW });
  await w.engine.tick();
  assert.deepEqual(posts, []);
  assert.equal(events(w, id, "answered").length, 0);
  assert.deepEqual(waitsOf(w).map((x) => x.itemId), [id]);
  const c = settleWorld(t, { rulesFor: async () => { throw new Error("disk error"); } });
  const cid = await idOf(c);
  await c.engine.set(chaserCall, { item: cid, ask: CLOSE_ASK });
  await c.engine.tick();
  assert.equal(c.engine.item(cid).state, "done");
});

test("AC-9: a question replaced while the model was deciding is neither acted on nor recorded: Manta is told nothing and no answer is written for the old question", async (t) => {
  const posts = [];
  const w = settleWorld(t, { postToManta: async (p) => { posts.push(p); return { ok: true }; } });
  const id = await idOf(w);
  await w.engine.set(sorterCall, { item: id, ask: MERGE_NOW });
  const NEXT = { reason: "scope", text: "Which of the two screens comes first?", options: ["The list", "The detail"] };
  let replaced = false;
  w.settleResult = async () => {
    if (!replaced) { replaced = true; await w.engine.set(sorterCall, { item: id, ask: NEXT }); } // another ask takes the hold's place during the model call
    return settleReply({ option: "Merge it", kind: "merge" });
  };
  await w.engine.tick();
  assert.equal(replaced, true);
  assert.deepEqual(posts, [], "nothing is sent to Manta for a question that is no longer the hold");
  assert.equal(events(w, id, "answered").length, 0, "nothing is recorded");
  assert.doesNotMatch(notesOf(w) ?? "", /I settled/, "and nothing is said");
  assert.equal(w.engine.item(id).held.text, NEXT.text, "the new question is the hold");
});

test("AC-10: a regression, a product call, a user-only thing, no clear answer, and a project that forbids it each reach the user — and the model's refusal, failure or unreadable reply too", async (t) => {
  const cases = [
    ["regression", { reason: "scope", text: "Ship and accept the failing test?", options: ["Ship it", "Hold"], recommended: "Ship it", act: { kind: "deploy", regression: true } }, null],
    ["product", { reason: "user-visible", text: "Add a notice to the empty dashboard?", options: ["Yes", "No"], recommended: "Yes", act: { kind: "product" } }, null],
    ["user-only", { reason: "user-visible", text: "Does the reel play on your phone?", options: ["Yes", "No"], act: { kind: "user-only" } }, null],
    ["no clear answer", { reason: "scope", text: "Merge it now or later?", options: ["Now", "Later"], act: { kind: "merge" } }, null],
    ["project forbids", { reason: "user-visible", text: "Cut the release?", options: ["Cut it", "Wait"], recommended: "Cut it", act: { kind: "deploy" } }, () => settleReply({ option: "Cut it", kind: "deploy", projectForbids: true })],
    ["model refuses (no act)", { reason: "scope", text: "Close it?" }, () => ({ ok: false, code: "unavailable" })],
    ["model gives nonsense (no act)", { reason: "scope", text: "Close it?" }, () => ({ ok: true, text: "sure, why not" })],
  ];
  for (const [name, ask, reply] of cases) {
    const w = settleWorld(t, { postToManta: async () => ({ ok: true }) });
    if (reply) w.settleResult = reply;
    const id = await idOf(w, name);
    await w.engine.set(sorterCall, { item: id, ask });
    await w.engine.tick();
    assert.equal(events(w, id, "answered").length, 0, name);
    assert.equal(w.engine.item(id).state, "open", name);
    assert.deepEqual(waitsOf(w).map((x) => [x.itemId, x.reason]), [[id, ask.reason]], `${name}: the question is the user's`);
    assert.equal(w.engine.item(id).held.settle.pending, undefined, name);
  }
});

test("AC-10: a routing choice (a project for an unplaced item) is never settled, and the sorter's and chaser's own calls are not affected by the check", async (t) => {
  const w = settleWorld(t);
  const id = (await w.engine.file({ ...you, project: null }, { title: "Unplaced", why: "w" })).item.id;
  w.now += DAY + 1;
  await w.engine.tick();
  assert.deepEqual(waitsOf(w).map((x) => [x.itemId, x.reason]), [[id, "no-project"]]);
  assert.deepEqual(w.settleAsks, []);
});

test("AC-11: a bookkeeping hold is never read by the settle check: it is the lead's, and no model is asked about it", async (t) => {
  const w = settleWorld(t, { postToManta: async () => ({ ok: true }) });
  const { id } = await itemHeldStuck(w);
  assert.equal(w.engine.item(id).held.reason, "stuck");
  w.now += DAY + SORT_DEBOUNCE_MS + 1;
  await w.engine.tick();
  assert.deepEqual(w.settleAsks, [], "the check was not asked");
  assert.equal(w.engine.item(id).held.reason, "stuck");
  assert.ok(w.engine.item(id).held.manta.leadAt);
  assert.equal(events(w, id, "answered").length, 0);
  assert.deepEqual(waitsOf(w), []);
});

test("a question the check never got to (a crash left the mark) is the user's after 15 minutes", async (t) => {
  const w = settleWorld(t);
  const id = await idOf(w);
  await w.engine.set(sorterCall, { item: id, ask: { reason: "scope", text: "Close it?" } });
  w.settleResult = () => { throw new Error("never answers"); };
  w.now += 16 * 60_000;
  await w.engine.tick();
  assert.deepEqual(waitsOf(w).map((x) => x.itemId), [id]);
});

test("AC-13: \"undo #N\" reopens what Manta did, writes settle-undone and holds the original question for the user — even though the same question was settled a moment ago", async (t) => {
  const w = settleWorld(t);
  const id = await idOf(w);
  await w.engine.set(chaserCall, { item: id, ask: CLOSE_ASK });
  await w.engine.tick();
  assert.equal(w.engine.item(id).state, "done");
  // only the user, in words, can undo it
  await rejects(w.engine.set(sorterCall, { item: id, undoSettle: true }), "NOT_ALLOWED");
  await rejects(w.engine.set(filer("a"), { item: id, undoSettle: true }), "NOT_ALLOWED");
  const out = await w.engine.set(you, { item: id, undoSettle: true });
  assert.equal(out.undone, true);
  assert.equal(out.outside, false);
  const item = w.engine.item(id);
  assert.equal(item.state, "open");
  assert.equal(item.held.reason, "scope");
  assert.equal(item.held.text, CLOSE_ASK.text);
  assert.deepEqual(item.held.options, CLOSE_ASK.options);
  assert.equal(item.held.recommended, "Close it");
  assert.equal(events(w, id, "settle-undone").length, 1);
  assert.deepEqual(JSON.parse(events(w, id, "settle-undone")[0].data), { by: "you", question: CLOSE_ASK.text, kind: "close-item" });
  assert.deepEqual(waitsOf(w).map((x) => [x.itemId, x.reason, x.text]), [[id, "scope", CLOSE_ASK.text]], "the question is the user's, as it was asked");
  await w.engine.tick();
  assert.equal(events(w, id, "answered").length, 1, "not settled a second time");
  assert.equal(waitsOf(w).length, 1);
  await rejects(w.engine.set(you, { item: id, undoSettle: true }), "INVALID", /already undone/);
});

test("AC-13: undoing a settled wait clears the day's hiding; undoing something that was never settled is refused; an outside action's undo says it is Manta's to revert", async (t) => {
  const w = settleWorld(t, { postToManta: async () => ({ ok: true }) });
  const id = await idOf(w);
  await rejects(w.engine.set(you, { item: id, undoSettle: true }), "INVALID", /hasn't settled/);
  await w.engine.set(chaserCall, { item: id, ask: { reason: "scope", text: "Wait for it?", options: ["Wait", "Drop it"], recommended: "Wait", act: { kind: "wait" } } });
  await w.engine.tick();
  assert.ok(sql(w, "SELECT not_before AS n FROM item WHERE id=?", id).n > w.now);
  await w.engine.set(you, { item: id, undoSettle: true });
  assert.equal(sql(w, "SELECT not_before AS n FROM item WHERE id=?", id).n, null);
  const m = settleWorld(t, { postToManta: async () => ({ ok: true }) });
  m.settleResult = () => settleReply({ option: "Merge it", kind: "merge" });
  const mid = await idOf(m);
  await m.engine.set(sorterCall, { item: mid, ask: { reason: "user-visible", text: "Merge it now?", options: ["Merge it", "Hold"], recommended: "Merge it", act: { kind: "merge" } } });
  await m.engine.tick();
  const undone = await m.engine.set(you, { item: mid, undoSettle: true });
  assert.deepEqual([undone.outside, undone.kind], [true, "merge"]);
});

test("a settled answer by Manta does not arm the 7-day re-ask guard (only the user's answers do), and answering a settled question says Manta already settled it", async (t) => {
  const w = settleWorld(t);
  const id = await idOf(w);
  await w.engine.set(chaserCall, { item: id, ask: CLOSE_ASK });
  await w.engine.tick();
  const wait = { waitId: id, holdSeq: 1 };
  await rejects(w.engine.answerWait({ ...wait, choice: "Close it" }), "STALE", /Manta already settled it/);
  // the same question can be asked again, and is looked at again
  await w.engine.set(you, { item: id, state: "open" });
  await w.engine.set(chaserCall, { item: id, ask: CLOSE_ASK });
  assert.equal(w.engine.item(id).held.reason, "scope", "the ask was not refused as a repeat of an answer the user gave");
});

test("without the check turned on, an ask is the user's at once, exactly as before", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set(chaserCall, { item: id, ask: CLOSE_ASK });
  assert.equal(w.engine.item(id).held.settle, undefined);
  assert.deepEqual(waitsOf(w).map((x) => x.itemId), [id]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Needs you holds only what the user must answer (spec 2026-12-17 needs-you-signal): the lead owns bookkeeping and failures, is told once, and the hold lapses when the item moves
// ---------------------------------------------------------------------------------------------------------------------------
/** A world with a recording lead chat (`w.posts`; `w.chat = false` closes it). */
function leadWorld(t, extra = {}) {
  const w = world(t, {
    lastReport: async () => "Next: ready to ship",
    postToManta: async (p) => { if (w.chat === false) return { ok: false, code: "NO_CHAT" }; w.posts.push({ ...p, at: w.now }); return { ok: true }; },
    ...extra,
  });
  w.posts = [];
  return w;
}
/** An item (in `project`) whose L1 handler finished without naming what comes next: held for the sorter, which has not had its turn yet. */
async function itemWithNoNext(w, title = "Handler done", project = P) {
  const caller = { ...you, project };
  const id = (await w.engine.file(caller, { title, why: "w" })).item.id;
  await w.engine.label(caller, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches.at(-1)));
  return id;
}
/** The same, a day on: the sorter didn't settle it, so the hold is the lead's and it has been told (one post). */
async function itemWithLead(t, extra) {
  const w = leadWorld(t, extra);
  const id = await itemWithNoNext(w);
  await afterADay(w);
  return { w, id };
}
const lapsedFacts = (w, id) => events(w, id, "answered").map((e) => JSON.parse(e.data)).filter((d) => d.by === "facts");

test("needs-you AC3: a held item the sorter's reply leaves out is the lead's in that same pass; a pass that got no answer hands nothing over", async (t) => {
  const w = leadWorld(t);
  const id = await itemWithNoNext(w);
  assert.ok(dueAt(w, id));
  w.now += SORT_DEBOUNCE_MS + 1;
  await w.engine.tick(); // the budget refuses: nothing was decided, nothing is handed over
  assert.ok(w.asks.length > 0);
  assert.equal(w.engine.item(id).held.manta.leadAt, undefined, "no decision, no hand-over (the day's timer is the backstop)");
  await sortWith(w, [{ item: 99, priority: "normal" }]); // an answer that says nothing about this item
  const held = w.engine.item(id).held;
  assert.equal(held.manta.leadAt, w.now, "left out: the lead's now");
  assert.equal(events(w, id, "held-to-lead").length, 1);
  assert.equal(dueAt(w, id), null, "nothing is due for the sorter any more");
  assert.deepEqual(waitsOf(w), []);
});

test("needs-you AC4: five held items in two projects make exactly one post per project, listing them; a sixth item joins the next post, an hour on", async (t) => {
  const w = leadWorld(t);
  const ids = [await itemWithNoNext(w, "One"), await itemWithNoNext(w, "Two"), await itemWithNoNext(w, "Three"), await itemWithNoNext(w, "Four", "proj-2"), await itemWithNoNext(w, "Five", "proj-2")];
  await afterADay(w);
  const [first, second] = [w.posts.find((p) => p.project === P), w.posts.find((p) => p.project === "proj-2")];
  assert.equal(w.posts.length, 2, "one post per project");
  assert.deepEqual([[...first.text.matchAll(/^- #(\d+)/gm)].map((m) => m[1]), [...second.text.matchAll(/^- #(\d+)/gm)].map((m) => m[1])], [["1", "2", "3"], ["1", "2"]]);
  assert.equal(first.createChat, true, "a chat is made when none is open");
  assert.match(first.text, /Close it \(tracker_set done or dropped, with a reason\), close the step \(tracker_label\), split it \(file the parts, then close this one\), relaunch it on an agent or model \(agent_handoff naming the item\), or ask the user one real question\./);
  const sixth = await itemWithNoNext(w, "Six");
  await sortWith(w, []); // the sorter leaves it out: the lead's now, ten minutes after the project's post
  assert.equal(w.engine.item(sixth).held.manta.leadAt, w.now);
  assert.equal(w.posts.length, 2, "less than an hour since this project's post: it waits");
  w.now += HOUR;
  await w.engine.tick();
  assert.equal(w.posts.length, 3);
  assert.deepEqual([...w.posts[2].text.matchAll(/^- #(\d+)/gm)].map((m) => m[1]), [String(w.engine.item(sixth).number)], "only the item that wasn't listed yet");
  assert.ok(ids.length === 5);
});

test("needs-you AC4: a post that finds no chat or fails is tried again with the same message id and lists nothing twice once it goes through", async (t) => {
  const w = leadWorld(t);
  await itemWithNoNext(w);
  w.chat = false;
  w.now += DAY + 5000;
  await w.engine.tick();
  assert.equal(w.posts.length, 0);
  const tried = [];
  w.engine.stop();
  const again = w.restart({ postToManta: async (p) => { tried.push(p.messageId); return { ok: false, code: "NO_CHAT" }; } });
  await again.tick();
  await again.tick();
  assert.equal(tried.length, 2);
  assert.equal(tried[0], tried[1], "a retry is the same message");
  w.restart({ postToManta: async (p) => { tried.push(p.messageId); w.posts.push(p); return { ok: true }; } });
  await w.engine.tick();
  assert.equal(tried[2], tried[0], "and so is the one that finally goes through");
  assert.equal(w.posts.length, 1);
  await w.engine.tick();
  assert.equal(w.posts.length, 1, "listed once");
});

test("needs-you AC4: an item is listed once, and once more if it is still held 72 hours later; then the box stays quiet", async (t) => {
  const { w, id } = await itemWithLead(t);
  assert.equal(w.posts.length, 1);
  w.now += 71 * HOUR;
  await w.engine.tick();
  assert.equal(w.posts.length, 1, "not yet");
  w.now += 2 * HOUR;
  await w.engine.tick();
  assert.equal(w.posts.length, 2, "the reminder");
  assert.match(w.posts[1].text, /Still waiting after 3 days/);
  assert.match(w.posts[1].text, /#1 /);
  for (const days of [3, 10, 60]) { w.now += days * DAY; await w.engine.tick(); }
  assert.equal(w.posts.length, 2, "never a third time");
  assert.equal(w.engine.item(id).held.manta.leadAt != null, true, "and it is still the lead's, never the user's");
  assert.deepEqual(waitsOf(w), []);
});

test("needs-you AC4: the plan-limit posts and these posts share one hourly cap per project, whichever comes first", async (t) => {
  const limited = { limited: true, provider: "codex", label: "Codex", resetsAt: T0 + 4 * DAY, source: "refusal" };
  const waitsForPlan = async (w) => {
    const id = await idOf(w, "Waits for the plan");
    await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
    await w.engine.dispatchDue();
  };
  // a limit post first: the lead's own post waits out the hour
  const a = leadWorld(t, { limitForHandler: async () => (a.limitOn ? limited : null) });
  const handlerDone = await itemWithNoNext(a, "Handler done");
  a.now += DAY - 10 * MIN;
  a.limitOn = true;
  await waitsForPlan(a);
  assert.equal(a.posts.length, 1, "the limit post");
  assert.match(a.posts[0].text, /plan is at its limit/);
  assert.equal(a.engine.lastLimitPostAt(P), a.now);
  a.now += 10 * MIN + 5000; // the sorter's day is over: the hold is the lead's, 10 minutes after the limit post
  await a.engine.tick();
  assert.ok(a.engine.item(handlerDone).held.manta.leadAt);
  assert.equal(a.posts.length, 1, "the hour's one post is spent");
  a.now += HOUR;
  await a.engine.tick();
  assert.equal(a.posts.length, 2);
  assert.match(a.posts[1].text, /^- #1 /m);
  // the other way round: the lead's post first, then a limit post
  const b = leadWorld(t, { limitForHandler: async () => (b.limitOn ? limited : null) });
  await itemWithNoNext(b, "Handler done");
  await afterADay(b);
  assert.equal(b.posts.length, 1);
  assert.equal(b.engine.lastLimitPostAt(P), b.now, "the book's last post counts the lead's post");
  b.limitOn = true;
  await waitsForPlan(b);
  assert.equal(b.posts.length, 1, "the limit post waits: the hour's one post is spent");
  b.now += HOUR;
  await b.engine.dispatchDue();
  assert.equal(b.posts.length, 2, "an hour on, it goes");
  assert.match(b.posts[1].text, /plan is at its limit/);
});

test("needs-you AC5: a hold the lead owns lapses on closure, a label added, a label removed, a handoff naming the item, a code version, a priority and the user's answer; a comment or a chaser's pass leaves it", async (t) => {
  const movers = {
    closure: (w, id) => w.engine.set(you, { item: id, state: "dropped", reason: "not needed" }),
    "label added": (w, id) => w.engine.label(you, { item: id, add: ["L2"], note: "go on" }),
    "label removed": (w, id) => w.engine.label(you, { item: id, remove: ["L1"], note: "done" }),
    handoff: (w, id) => w.engine.linkWork({ item: id, project: P, jobId: "job_from_a_chat" }),
    priority: (w, id) => w.engine.set(you, { item: id, priority: "high" }),
    // events the box writes from a task's end and the user's chat answer: written as the box writes them
    "code version": (w, id) => w.store.trackerHandle().run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "code-version", "{}", JSON.stringify({ commitSha: "a".repeat(40) }), w.now),
    "user's answer": (w, id) => w.store.trackerHandle().run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "answered", JSON.stringify({ kind: "you", id: "user" }), "{}", w.now),
  };
  for (const [name, move] of Object.entries(movers)) {
    const { w, id } = await itemWithLead(t);
    assert.ok(w.engine.item(id).held.manta.leadAt, `${name}: the lead's`);
    await move(w, id);
    await w.engine.tick();
    assert.equal(w.engine.item(id).held, null, `${name}: the hold lapsed`);
    assert.equal(lapsedFacts(w, id).length, 1, `${name}: reported once, by the facts`);
  }
  const { w, id } = await itemWithLead(t);
  await w.engine.comment({ kind: "chaser", id: "x" }, { item: id, text: "Any news?" });
  w.store.trackerHandle().run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "chased", JSON.stringify({ kind: "chaser", id: "x" }), "{}", w.now);
  await w.engine.tick();
  assert.ok(w.engine.item(id).held, "a comment and a chaser's pass don't move the item");
  assert.deepEqual(lapsedFacts(w, id), []);
});

test("needs-you AC6: while a task a chat handed the item to is running, the item's waiting launch is not started; it starts once that task ends", async (t) => {
  const running = new Set();
  const w = world(t, { runningJobs: async () => running });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.linkWork({ item: id, project: P, jobId: "job_from_a_chat" });
  running.add("job_from_a_chat");
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0, "not started beside the running handoff");
  assert.equal(w.engine.dispatchRows(id)[0].state, "waiting");
  running.clear();
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "launchable once the handoff ended");
  // a job store that can't be read is not 'nothing is running'
  const u = world(t, { runningJobs: async () => { throw new Error("the job store is unreadable"); } });
  const other = await idOf(u);
  await u.engine.label(you, { item: other, add: ["L1"], note: "n" });
  await u.engine.linkWork({ item: other, project: P, jobId: "job_from_a_chat" });
  await u.engine.dispatchDue();
  assert.equal(u.launches.length, 0);
  assert.ok(u.warnings.some((m) => /couldn't read which tasks are running/.test(m)));
  // an item that no chat handed to a task is never held back by this
  const plain = await idOf(u, "Plain");
  await u.engine.label(you, { item: plain, add: ["L1"], note: "n" });
  await u.engine.dispatchDue();
  assert.equal(u.launches.length, 1);
});

test("needs-you AC6: a handoff that is still queued for a slot keeps the item's tracker launch from starting too, as a running one does", async (t) => {
  const records = [{ id: "job_from_a_chat", status: "queued" }, { id: "job_running", status: "running" }, { id: "job_done", status: "done" }];
  assert.deepEqual([...liveJobIds(records)].sort(), ["job_from_a_chat", "job_running"], "the live tasks are the running and the queued ones");
  assert.equal(liveJobIds(null).size, 0);
  const w = world(t, { runningJobs: async () => liveJobIds(records) });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.linkWork({ item: id, project: P, jobId: "job_from_a_chat" });
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0, "the handoff is queued: not started beside it");
  records[0].status = "running";
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0, "and still not once it runs");
  records[0].status = "done";
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "launchable once the handoff has ended");
});

/** An item whose task used up its launches in the round (the cap's hold), with its handler's plan limited or not (`w.plan`). */
async function itemWhoseTaskFailed(t) {
  const w = leadWorld(t, { limitForHandler: async () => w.plan ?? null, formatTime: () => "Mon 21 Dec 23:02" });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  const h = w.store.trackerHandle();
  h.run("UPDATE dispatch SET state='waiting', next_at=? WHERE item_id=?", w.now, id);
  for (let k = 0; k < 3; k++) h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "work-started", "{}", JSON.stringify({ label: "L1", round: 1, jobId: `job_${k}` }), w.now - (k + 2) * 2 * HOUR);
  w.now += HOUR;
  await w.engine.dispatchDue();
  return { w, id };
}

test("needs-you AC8: a task that used its launches is the lead's at once (reason task-failed, with the failure in words), never in Needs you; with its plan still at its limit it is named under the limit", async (t) => {
  const { w, id } = await itemWhoseTaskFailed(t);
  const held = w.engine.item(id).held;
  assert.equal(held.reason, "task-failed");
  assert.match(held.text, /"L1" on #1 stopped 4 times/);
  assert.ok(held.manta.leadAt);
  assert.deepEqual(waitsOf(w), []);
  w.plan = { limited: true, provider: "codex", label: "Codex", resetsAt: T0 + 4 * DAY };
  await w.engine.tick();
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /Stopped on the Codex limit \(until Mon 21 Dec 23:02\) before the breaker existed: #1\./);
  assert.doesNotMatch(w.posts[0].text, /stopped 4 times/, "named once, under the limit");
  const plain = await itemWhoseTaskFailed(t);
  await plain.w.engine.tick();
  assert.match(plain.w.posts[0].text, /^- #1 “Something is wrong”: The task for "L1" on #1 stopped 4 times/m, "with no limit it is listed with its sentence");
});

test("needs-you cleanup: the holds the old rules sent to the user are the lead's after one pass, by facts; a real ask and a step only Manta handles stay; a second pass changes nothing", async (t) => {
  const w = leadWorld(t, { mantaDecision: async () => "ask" });
  const h = w.store.trackerHandle();
  const [escalated, failed, ask, mantaStep] = [await idOf(w, "Escalated"), await idOf(w, "Failed"), await idOf(w, "Asked"), await idOf(w, "Manta step")];
  // as the old build wrote them
  h.run("UPDATE item SET held=?, sort_due_at=NULL WHERE id=?", JSON.stringify({ reason: "label-repeat", text: "x", since: T0, subject: "L1", manta: { since: T0, escalatedAt: T0 + DAY }, settle: { checked: true }, refreshes: 2, surfacedAt: T0 }), escalated);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", escalated, "held", JSON.stringify({ kind: "system", id: "tracker" }), "{}", T0);
  await w.engine.label(you, { item: failed, add: ["L1"], note: "n" });
  await w.engine.dispatchDue(); // the row is a handler's launch for round 1 of L1
  h.run("UPDATE item SET held=? WHERE id=?", JSON.stringify({ reason: "user-visible", text: "The task for \"L1\" on #2 stopped 4 times", since: T0, labelId: labelId(w, "L1"), round: 1, subject: "L1" }), failed);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", failed, "held", JSON.stringify({ kind: "system", id: "dispatcher" }), "{}", T0);
  await w.engine.set(you, { item: ask, ask: { reason: "scope", text: "Which part?" } });
  await w.engine.label(you, { item: mantaStep, add: ["L5"], note: "ready" }); // "waits for your OK": a step only Manta handles, written by the user's own call
  // "No chat of this project is open for Manta to act in": written by the dispatcher about a step's round, but the round's only launch row is Manta's, so it is a real question
  const noChat = await idOf(w, "No chat open");
  await w.engine.label(you, { item: noChat, add: ["L5"], note: "ready" });
  h.run("INSERT INTO dispatch(id,item_id,label_id,round,state,handler,job_id,session_id,message_id,completion_message_id,next_at,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", "dsp_manta_row", noChat, labelId(w, "L5"), 1, "ended", "manta", "job_m", "ses_m", "msg_m", "msg_m2", T0, null);
  h.run("UPDATE item SET held=? WHERE id=?", JSON.stringify({ reason: "user-visible", text: "\"L5\" on #5 waits for you: no chat of this project is open for Manta to act in", since: T0, labelId: labelId(w, "L5"), round: 1, subject: "L5" }), noChat);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", noChat, "held", JSON.stringify({ kind: "system", id: "dispatcher" }), "{}", T0);
  const noChatBefore = w.engine.item(noChat).held;
  const before = w.engine.item(ask).held;
  await w.engine.tick();
  assert.deepEqual(w.engine.item(noChat).held, noChatBefore, "a question the dispatcher asked about a step only Manta handles is not a task failure: it stays the user's");
  assert.equal(events(w, noChat, "held-to-lead").length, 0);
  const one = w.engine.item(escalated).held;
  assert.deepEqual([one.reason, one.manta.since, one.manta.leadAt, one.manta.escalatedAt, one.settle, one.refreshes, one.surfacedAt], ["label-repeat", T0, w.now, undefined, undefined, undefined, undefined]);
  const two = w.engine.item(failed).held;
  assert.deepEqual([two.reason, two.manta.leadAt, two.labelId != null, two.text], ["task-failed", w.now, true, "The task for \"L1\" on #2 stopped 4 times"]);
  assert.deepEqual(w.engine.item(ask).held, before, "a real ask is untouched");
  assert.equal(w.engine.item(mantaStep).held.reason, "user-visible", "a question about a step only Manta handles stays the user's");
  assert.deepEqual(waitsOf(w).map((x) => x.itemId).sort(), [ask, mantaStep, noChat].sort());
  assert.equal(events(w, escalated, "held-to-lead").length, 1);
  assert.equal(events(w, failed, "held-to-lead").length, 1);
  const total = sql(w, "SELECT COUNT(*) AS n FROM item_event").n;
  await w.engine.tick();
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item_event").n, total, "idempotent");
});

// ---- a full box: no launch is prepared for a row already waiting for a slot ------------------------------------

/** `n` items with a step open, each refused once for want of a slot and due again. */
async function waitingForSlot(t, n, extra = {}) {
  const box = { free: true, asked: 0 };
  const w = world(t, { slotFree: async () => (box.asked++, box.free), ...extra });
  w.launchResult = () => ({ ok: false, code: "CAPACITY", error: "limit" });
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = await idOf(w, `Item ${i}`, filer(`agent-${i}`));
    await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
    ids.push(id);
    w.now += 1000;
  }
  while (w.engine.dispatchRows(ids.at(-1))[0].attempts === 0) await w.engine.dispatchDue();
  w.now += 11 * 60_000; // every back-off has run out
  w.launches.length = 0;
  return { w, ids, box };
}
const waitRow = (w, id) => sql(w, "SELECT w.kind AS kind, w.reason AS reason, w.since AS since, d.attempts AS attempts, d.next_at AS nextAt FROM tracker_wait w JOIN dispatch d ON d.id=w.dispatch_id WHERE d.item_id=?", id);

test("a full box: 200 rows waiting for a slot cause no launch, and keep their reason, since and attempts", async (t) => {
  const { w, ids, box } = await waitingForSlot(t, 200);
  const before = waitRow(w, ids[0]);
  box.free = false;
  for (let pass = 0; pass < 3; pass++) await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0);
  const after = waitRow(w, ids[0]);
  assert.deepEqual({ ...after, nextAt: 0 }, { ...before, nextAt: 0 });
  assert.equal(after.nextAt, w.now + 60_000);
});

test("a slot freed with 200 waiting: one launch, the oldest, and no refused one", async (t) => {
  const { w, ids, box } = await waitingForSlot(t, 200);
  box.free = false;
  await w.engine.dispatchDue();
  // a task the tracker did not start ends: its slot is free all the same, and the waiting rows are due at once
  box.free = true;
  w.launchResult = () => ((box.free = false), { ok: true });
  await w.engine.jobEnded({ id: "job_of_a_chat", status: "done" });
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.map((s) => s.itemId), [ids[0]]);
});

test("a full box: a new row still hears why, and rows waiting for something else are tried as before", async (t) => {
  const { w, box } = await waitingForSlot(t, 1);
  box.free = false;
  const fresh = await idOf(w, "New");
  await w.engine.label(you, { item: fresh, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.map((s) => s.itemId), [fresh]);
  assert.equal(waitRow(w, fresh).kind, "slots");
  const budget = await idOf(w, "Budget", filer("agent-budget"));
  w.launchResult = (spec) => (spec.itemId === budget ? { ok: false, code: "BUDGET", error: "wait" } : { ok: false, code: "CAPACITY", error: "limit" });
  await w.engine.label(you, { item: budget, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  w.now += 11 * 60_000;
  w.launches.length = 0;
  await w.engine.dispatchDue();
  assert.deepEqual(w.launches.map((s) => s.itemId), [budget]);
});

test("a slot question that can't be answered is said, and the launches are tried as before", async (t) => {
  const { w } = await waitingForSlot(t, 1);
  await w.restart({ slotFree: async () => { throw new Error("unreadable"); } }).dispatchDue();
  assert.equal(w.launches.length, 1);
  assert.match(w.warnings.join("\n"), /couldn't tell whether a task slot is free.*unreadable/);
});

test("production wiring: the tracker asks the task engine for a slot, and hears every task's end", () => {
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  assert.ok(index.includes("slotFree: () => delegateEngine.trackerSlotFree(),"));
  assert.ok(index.includes("    if (trackerJobEndedSink) await Promise.resolve(trackerJobEndedSink(job))"));
});

// ---- the overview reads only what is shown ---------------------------------------------------------------------

/** Held, queued (with and without a person behind it), handed over, dated, and a duty conflict: one of each. */
async function overviewWorld(t) {
  const w = world(t, { capabilities: async () => [{ slug: "h1", duties: ["handle L1", "sort"] }, { slug: "h2", duties: ["sort"] }] });
  w.launchResult = () => ({ ok: false, code: "CAPACITY", error: "limit" });
  const held = await idOf(w, "Held");
  await w.engine.set(you, { item: held, ask: { reason: "scope", text: "which part?" } });
  const queue = async (title, caller) => {
    const id = await idOf(w, title, caller);
    await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
    return id;
  };
  await queue("Queued for agents", filer("a"));
  await queue("Queued for you", you);
  const linked = await queue("Queued for a request", filer("b"));
  w.store.trackerHandle().run("INSERT INTO item_link(item_id,kind,ref) VALUES (?,'request','req_1')", linked);
  await w.engine.dispatchDue();
  await w.engine.linkWork({ item: await idOf(w, "Handed over"), project: P, jobId: "job_on" });
  await w.engine.linkWork({ item: await idOf(w, "Handed to a task that ended"), project: P, jobId: "job_off" });
  await w.engine.file(filer("c"), { title: "Dated", why: "w", notBefore: "2099-01-01" });
  w.now += DAY + 1;
  return { w, held };
}

test("overview: the questions alone are the same as with the counts, and every item is counted where it stands", async (t) => {
  const { w, held } = await overviewWorld(t);
  const full = w.engine.fleetView({ runningJobIds: new Set(["job_on"]) });
  assert.deepEqual(w.engine.fleetView({ only: "waits" }), { waits: full.waits });
  assert.deepEqual(full.waits.map((x) => [x.itemId, x.reason]).sort(), [[null, "duty-conflict"], [held, "scope"]]);
  assert.deepEqual(full.projects[P], {
    open: 4, active: 2, dueFollowUps: 0,
    work: { ...ZERO, you: 1, running: 1, waiting: 3, waitingBackground: 1, waitingMarks: [{ label: "L1", count: 3 }], noNext: 1, noNextSorting: 1, noNextItems: [6], oldestWait: { since: T0, kind: "slots" } },
  });
});

test("overview: the number of queries grows with neither the queued tasks nor the history", async (t) => {
  const { w } = await overviewWorld(t);
  let queries = 0;
  const count = () => {
    const real = createRequestStore({ path: w.path, now: () => w.now });
    const h = real.trackerHandle();
    const counted = (fn) => (...a) => (queries++, fn(...a));
    const engine = w.restart({ requestStore: { ...real, trackerHandle: () => ({ ...h, get: counted(h.get), all: counted(h.all) }) } });
    queries = 0;
    engine.fleetView({ runningJobIds: new Set(["job_on"]) });
    return queries;
  };
  const before = count();
  for (let i = 0; i < 30; i++) {
    const id = await idOf(w, `More ${i}`, filer(`more-${i}`));
    await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
    await w.engine.linkWork({ item: id, project: P, jobId: `job_more_${i}` });
  }
  assert.equal(count(), before);
});

// ---------------------------------------------------------------------------------------------------------------------------
// iPhone app C2: a spoken answer to a question the tracker holds
// ---------------------------------------------------------------------------------------------------------------------------
test("C2: a spoken, unconfirmed answer that needs a tap is refused and nothing changes; confirmed, it goes through", async (t) => {
  const { posts, postToManta } = noChatPosts();
  const w = world(t, { postToManta, autonomyPolicy: async () => ({ deploy: "ask" }) });
  const id = await idOf(w);
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "priority", text: "Deploy it now?", options: ["Deploy", "Don't"], recommended: "Deploy", act: { kind: "deploy" } } });
  assert.equal(waitFor(w, id).actKind, "deploy");
  const before = { events: eventCount(w, id), held: w.engine.item(id).held, rows: w.engine.dispatchRows(id) };
  await rejects(w.engine.answerWait(answerOf(w, id, { choice: "Deploy", via: "voice" })), "CONFIRM_REQUIRED");
  assert.deepEqual({ events: eventCount(w, id), held: w.engine.item(id).held, rows: w.engine.dispatchRows(id) }, before);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_lead_post").n, 0);
  assert.deepEqual(posts, [], "no action ran");
  assert.equal((await w.engine.answerWait(answerOf(w, id, { choice: "Deploy", via: "voice", confirmed: true }))).ok, true);
  assert.equal(posts.length, 1);
});

test("C2: an unknown kind or unreadable settings need a tap; a wait doesn't; a stale question is still refused as stale", async (t) => {
  const { postToManta } = noChatPosts();
  let policy = async () => ({ deploy: "auto" });
  const w = world(t, { postToManta, autonomyPolicy: () => policy() });
  const ask = async (title, act) => {
    const id = await idOf(w, title);
    await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "priority", text: `${title}?`, options: ["Yes", "No"], ...(act ? { recommended: "Yes", act } : {}) } });
    return id;
  };
  const unknown = await ask("Nobody said what this does");
  await rejects(w.engine.answerWait(answerOf(w, unknown, { choice: "Yes", via: "voice" })), "CONFIRM_REQUIRED");
  const auto = await ask("Deploy under auto", { kind: "deploy" });
  policy = async () => { throw new Error("unreadable"); };
  await rejects(w.engine.answerWait(answerOf(w, auto, { choice: "Yes", via: "voice" })), "CONFIRM_REQUIRED");
  policy = async () => ({ deploy: "auto" });
  await rejects(w.engine.answerWait({ ...answerOf(w, auto, { choice: "Yes", via: "voice" }), holdSeq: 1 }), "STALE");
  assert.equal((await w.engine.answerWait(answerOf(w, auto, { choice: "Yes", via: "voice" }))).ok, true);
});

test("C2: an Auto recommendation doesn't open the other choice on a tracker hold: refused picked or typed, nothing changes; the recommended one passes", async (t) => {
  const { posts, postToManta } = noChatPosts();
  const w = world(t, { postToManta, autonomyPolicy: async () => ({ edit_code: "auto", deploy: "ask" }) });
  const id = await idOf(w);
  await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "priority", text: "Fix or deploy?", options: ["Fix it first", "Deploy it now"], recommended: "Fix it first", act: { kind: "edit_code" } } });
  const before = { events: eventCount(w, id), held: w.engine.item(id).held, rows: w.engine.dispatchRows(id) };
  for (const said of [{ choice: "Deploy it now" }, { answer: "Deploy it now" }, { answer: "go ahead and ship" }]) {
    await rejects(w.engine.answerWait(answerOf(w, id, { ...said, via: "voice" })), "CONFIRM_REQUIRED");
  }
  assert.deepEqual({ events: eventCount(w, id), held: w.engine.item(id).held, rows: w.engine.dispatchRows(id) }, before);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_lead_post").n, 0);
  assert.deepEqual(posts, []);
  assert.equal((await w.engine.answerWait(answerOf(w, id, { choice: "Fix it first", via: "voice" }))).ok, true);
  assert.equal(posts.length, 1);
});

// Voice mode §6: an answer given in a call (`via: "voice-call"`, the box only)
test("voice-call: a tracker hold goes through the lock: merge at Ask and no classification are refused and nothing changes, a product choice goes", async (t) => {
  const { posts, postToManta } = noChatPosts();
  let policy = async () => ({ merge: "ask" });
  const w = world(t, { postToManta, autonomyPolicy: () => policy() });
  const ask = async (title, act) => {
    const id = await idOf(w, title);
    await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "priority", text: `${title}?`, options: ["Yes", "No"], recommended: "Yes", ...(act ? { act } : {}) } });
    return id;
  };
  const refused = async (id, said = { choice: "Yes" }) => {
    const before = { events: eventCount(w, id), held: w.engine.item(id).held, rows: w.engine.dispatchRows(id) };
    for (const confirmed of [undefined, true]) await rejects(w.engine.answerWait(answerOf(w, id, { ...said, via: "voice-call", ...(confirmed ? { confirmed } : {}) })), "CONFIRM_REQUIRED");
    assert.deepEqual({ events: eventCount(w, id), held: w.engine.item(id).held, rows: w.engine.dispatchRows(id) }, before);
  };
  await refused(await ask("Merge the branch", { kind: "merge" }));
  await refused(await ask("Nobody said what this does"));
  const product = await ask("Centre it", { kind: "product" });
  await refused(product, { answer: "something of my own" });
  policy = async () => { throw new Error("unreadable"); };
  await refused(product);
  assert.deepEqual(posts, []);
  policy = async () => ({ merge: "ask" });
  assert.equal((await w.engine.answerWait(answerOf(w, product, { choice: "No", via: "voice-call" }))).ok, true);
  assert.equal(posts.length, 1);
});

test("voice-call: a held question that names a deploy needs a tap with deploy at Ask and none at Auto, though classed as product", async (t) => {
  const { posts, postToManta } = noChatPosts();
  let level = "ask";
  const w = world(t, { postToManta, autonomyPolicy: async () => ({ deploy: level }) });
  for (const text of ["Approve the new layout and deploy it to production?", "The new layout is ready. Ship it?"]) {
    level = "ask";
    const id = await idOf(w, text);
    await w.engine.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "priority", text, options: ["Yes", "No"], recommended: "Yes", act: { kind: "product" } } });
    const sent = posts.length;
    await rejects(w.engine.answerWait(answerOf(w, id, { choice: "Yes", via: "voice-call" })), "CONFIRM_REQUIRED");
    assert.equal(posts.length, sent, text);
    level = "auto";
    assert.equal((await w.engine.answerWait(answerOf(w, id, { choice: "Yes", via: "voice-call" }))).ok, true, text);
  }
});

test("voice-call: a duty conflict is never settled by voice, confirmed or not", async (t) => {
  const team = [{ slug: "h1", duties: ["sort"] }, { slug: "h2", duties: ["sort"] }];
  const w = world(t, { capabilities: async () => team });
  await idOf(w);
  w.now += DAY + 1;
  const conflicts = () => w.engine.fleetView().waits.filter((x) => x.reason === "duty-conflict");
  const [conflict] = conflicts();
  for (const confirmed of [undefined, true]) {
    await rejects(w.engine.answerWait({ waitId: conflict.waitId, holdSeq: conflict.holdSeq, choice: "h2", via: "voice-call", confirmed }), "CONFIRM_REQUIRED");
  }
  assert.equal(conflicts().length, 1, "still the user's to settle");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM duty WHERE project_slug=? AND duty='sort' AND label_id IS NULL", P).n, 0);
});

// ---- nothing that may have gone out is repeated (failed-tasks design, brief 3): the gate in front of the retry ----

/** A build task that ran out of time, its retry delay over; `w.may` is what the gate answers. */
async function failedOnce(t, extra = {}) {
  const gate = { asked: [], may: "checking" };
  const { w, id } = await itemBuilding(t, { mayRepeat: async (a) => (gate.asked.push(a), gate.may), ...extra });
  const spec = w.launches[0];
  const job = { id: spec.ids.jobId, status: "failed", endReason: "time-limit", tracker: spec.tracker };
  w.jobs.set(job.id, job);
  assert.equal(gate.asked.length, 0, "a first launch repeats nothing");
  await w.engine.jobEnded(job);
  w.now += 2 * HOUR; // past the retry delay
  return { w, id, gate, job };
}

test("a retry waits for the gate: not launched while it checks, launched on yes", async (t) => {
  const { w, gate, job } = await failedOnce(t);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1);
  assert.deepEqual(gate.asked, [{ jobId: job.id, how: "retry", ran: { sessionId: null, started: false } }]);
  gate.may = "yes";
  w.now += 60_001;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
});

for (const [may, why] of [["ask", "part of it may already have gone out"], ["done", "already went out"]]) {
  test(`a retry the gate answers "${may}" is never launched; the lead has the item`, async (t) => {
    const { w, id, gate } = await failedOnce(t);
    gate.may = may;
    await w.engine.dispatchDue();
    w.now += DAY;
    await w.engine.sweep();
    assert.equal(w.launches.length, 1);
    assert.match(sql(w, "SELECT held FROM item WHERE id=?", id).held, new RegExp(why));
  });
}

test("with failure recovery on, a retry held for want of anywhere else to say it is told to the lead", async (t) => {
  const { w, id, gate } = await failedOnce(t, { recoveryOwnsFailures: true });
  gate.may = "hold";
  await w.engine.dispatchDue();
  w.now += DAY;
  await w.engine.sweep();
  assert.equal(w.launches.length, 1);
  assert.match(sql(w, "SELECT held FROM item WHERE id=?", id).held, /part of it may already have gone out/);
});

/** The failed run as the work records it (the binder writes these on a box): what "Run again" reads. */
const recordFailedRun = (w, itemId, jobId) => w.store.trackerHandle().run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,ended_at) VALUES (?,?,?,?,?,?,?,?,?)", jobId, itemId, P, "task", "filed", "Build", "failed", w.now, w.now);

test("the user's own Run again starts without asking the gate", async (t) => {
  const { w, id, gate, job } = await failedOnce(t, { isInfrastructureEnd: () => false });
  gate.may = "ask";
  recordFailedRun(w, id, job.id);
  w.engine.rerun(you, { item: id });
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.deepEqual(gate.asked, []);
});

test("an automatic retry after the user's Run again asks the gate", async (t) => {
  const { w, id, gate } = await failedOnce(t, { isInfrastructureEnd: (job) => job.endReason === "time-limit" });
  gate.may = "yes"; // the first retry
  await w.engine.dispatchDue();
  w.launches.length = 1; // keep counting from the run that fails for good
  const second = { id: [...w.jobs.keys()].at(-1), status: "failed", tracker: w.jobs.get([...w.jobs.keys()].at(-1)).tracker };
  w.jobs.set(second.id, second);
  await w.engine.jobEnded(second);
  recordFailedRun(w, id, second.id);
  w.engine.rerun(you, { item: id });
  w.now += HOUR; // past the spacing between launches
  await w.engine.dispatchDue();
  const clicked = w.launches.at(-1);
  const third = { id: clicked.ids.jobId, status: "failed", endReason: "time-limit", tracker: clicked.tracker };
  w.jobs.set(third.id, third);
  await w.engine.jobEnded(third);
  w.now += 2 * HOUR;
  gate.asked.length = 0;
  gate.may = "ask";
  await w.engine.dispatchDue();
  assert.deepEqual(gate.asked.map((a) => a.jobId), [third.id]);
  assert.equal(w.launches.length, 2);
});

test("a plan-limited task with no calls still starts after its record was cleaned up", async (t) => {
  const resetsAt = T0 + 3 * HOUR;
  const limit = { limited: true, provider: "codex", label: "Codex", resetsAt, source: "refusal" };
  const read = [];
  let w;
  // the real gate, over a job store that no longer holds the failed run
  const gate = createRepeatGate({
    loadJobs: async () => [],
    readHistory: async (sid) => (read.push(sid), [{ type: "assistant", content: [] }]),
    folderExists: () => false,
    check: async () => assert.fail("nothing to check"),
    log: { log() {}, warn() {} },
  });
  const made = await itemBuilding(t, { mayRepeat: gate.mayRepeat, isInfrastructureEnd: () => true, limitOfJob: () => limit, limitForHandler: async () => (w && w.now < resetsAt ? limit : null) });
  w = made.w;
  const id = made.id;
  const spec = w.launches[0];
  const job = { id: spec.ids.jobId, status: "failed", error: "usage limit", childSessionID: "ses_child", submittedAt: T0, tracker: spec.tracker };
  w.jobs.set(job.id, job);
  await w.engine.jobEnded(job);
  w.jobs.delete(job.id);
  w.now = resetsAt + HOUR;
  await w.engine.dispatchDue();
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.deepEqual(read, ["ses_child"]);
});

// ---- a launch refused because the box is full ----

test("a task refused because the box is full is tried again within a minute, however often; each try carries its number", async (t) => {
  const w = world(t);
  w.launchResult = () => ({ ok: false, code: "CAPACITY", error: "full" });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  for (let i = 0; i < 7; i++) {
    await w.engine.dispatchDue();
    w.now += 60_000;
  }
  assert.deepEqual(w.launches.map((s) => s.tracker.tries), [1, 2, 3, 4, 5, 6, 7]);
});

// An item the box filed for a task somebody already started (a handoff that named none) is not new work: the sorter adds no step to it unless the chat or the user asks.
async function ownRunItem(t, title = "Review the change") {
  const w = world(t);
  await w.engine.ensureProject(P);
  const { createRunBinder } = await import("../work/runItem.mjs");
  const binder = createRunBinder({ seam: w.engine.workSeam, identify: async () => ({ slug: P }), now: () => w.now, log: { warn() {} } });
  const { item } = await binder.bindRun({ id: "job_own", origin: "delegate", title, titleSource: "given", status: "running", createdAt: w.now, projectKey: P });
  return { w, id: item.id, number: item.number };
}
const sortNow = async (w, choices) => {
  w.now += SORT_DEBOUNCE_MS + 1;
  w.askResult = () => ({ ok: true, text: JSON.stringify(choices) });
  await w.engine.tick();
};
const labelsOn = (w, id) => w.engine.item(id).labels.map((l) => l.name);

test("the sorter adds no step to an item filed for a chat's own task; it still sorts it", async (t) => {
  const { w, id, number } = await ownRunItem(t);
  await sortNow(w, [{ item: number, priority: "high", labels: ["L1"] }]);
  assert.equal(w.engine.item(id).priority, "high");
  assert.deepEqual(labelsOn(w, id), []);
  assert.equal(w.launches.length, 0);
  assert.match(w.asks[0], /"noStep":true/);
  assert.match(w.asks[0], /give it no labels/);
});

test("a step is added to such an item when the user or the chat asks for one", async (t) => {
  const chat = { kind: "filer", project: P, filerKind: "agent", filerId: "h1" };
  for (const caller of [you, lead, chat]) {
    const { w, id, number } = await ownRunItem(t);
    await w.engine.suggest(caller, { item: id, labels: ["L1"] });
    await sortNow(w, [{ item: number, priority: "normal", labels: ["L1"] }]);
    assert.deepEqual(labelsOn(w, id), ["L1"], caller.kind);
  }
});

test("a task's, a routine's, the chaser's or a note-only suggestion is not the chat asking", async (t) => {
  for (const [caller, input] of [[filer("h1"), { labels: ["L1"] }], [routine("run-9"), { labels: ["L1"] }], [you, { note: "shipped" }]]) {
    const { w, id, number } = await ownRunItem(t);
    await w.engine.suggest(caller, { item: id, ...input });
    await sortNow(w, [{ item: number, priority: "normal", labels: ["L1"] }]);
    assert.deepEqual(labelsOn(w, id), [], JSON.stringify(input));
  }
});

test("once the user has put a step on such an item, the sorter picks the next one as for any item", async (t) => {
  const { w, id, number } = await ownRunItem(t);
  await w.engine.label(you, { item: id, add: ["L1"] });
  await w.engine.label(you, { item: id, remove: ["L1"], note: "done" });
  await sortNow(w, [{ item: number, priority: "normal", labels: ["L2"] }]);
  assert.deepEqual(labelsOn(w, id), ["L2"]);
});

test("a stuck own-task item goes to the lead, not settled by a priority the sorter can add no step to", async (t) => {
  const { w, id, number } = await ownRunItem(t);
  await sortNow(w, [{ item: number, priority: "normal" }]);
  w.askResult = () => ({ ok: true, text: "[]" });
  for (let n = 0; n < 5 && !w.engine.item(id).held; n++) { w.now += ACTIVE_MS * 2; await w.engine.tick(); }
  assert.equal(w.engine.item(id).held.reason, "stuck");
  await sortNow(w, [{ item: number, priority: "high", labels: ["L1"] }]);
  const item = w.engine.item(id);
  assert.equal(item.held?.reason, "stuck", "the hold stands for the lead");
  assert.ok(item.held.manta.leadAt);
  assert.deepEqual(item.labels, []);
});

test("itemFacts says what a waiting question needs: state, when it closed, and what it was merged into", async (t) => {
  const w = world(t);
  const id = await idOf(w, "First thing");
  const other = await idOf(w, "Second thing");
  assert.deepEqual(w.engine.itemFacts({ itemId: id }), { id, number: 1, project: P, state: "open", mergedInto: null, closedAt: null });
  assert.equal(w.engine.itemFacts({ project: P, number: 2 }).id, other);
  w.now += 1000;
  await w.engine.set(you, { item: id, mergeInto: other });
  assert.deepEqual(w.engine.itemFacts({ itemId: id }), { id, number: 1, project: P, state: "dropped", mergedInto: 2, closedAt: w.now });
  assert.equal(w.engine.itemFacts({ itemId: "itm_nope" }), null);
  assert.equal(w.engine.itemFacts({ project: P, number: 99 }), null);
});

// ---- what is worth an item (the shared filing rule), and merged content ----

test("a handler's brief carries the filing rule", async (t) => {
  const { w } = await itemBuilding(t);
  assert.ok(w.launches[0].prompt.includes(FILING_RULE));
  assert.match(w.launches[0].prompt, /tracker_file/);
});

test("a handler can add a line to another open item of its project, but suggests nothing else there", async (t) => {
  const { w, id } = await itemBuilding(t);
  const other = await idOf(w, "Other");
  const handler = dutyOf(id, labelId(w, "L3"));
  await w.engine.suggest(handler, { item: other, note: "also seen on the second screen" });
  assert.equal(JSON.parse(events(w, other, "suggested")[0].data).note, "also seen on the second screen");
  await rejects(w.engine.suggest(handler, { item: other, priority: "high", note: "n" }), "NOT_ALLOWED", /another item/);
  await rejects(w.engine.suggest(handler, { item: other, labels: ["L1"] }), "NOT_ALLOWED", /another item/);
  await rejects(w.engine.suggest({ ...handler, project: "proj-2" }, { item: other, note: "n" }), "NOT_FOUND");
});

test("a merged item's title and why stay as a note on the item that survives", async (t) => {
  const w = world(t);
  const a = await idOf(w, "Alpha");
  const b = (await w.engine.file(you, { title: "Beta", why: "it happened twice today" })).item.id;
  await w.engine.set(you, { item: b, mergeInto: a });
  const notes = events(w, a, "commented").map((e) => JSON.parse(e.data).text);
  assert.deepEqual(notes, ["Merged in #2: Beta. it happened twice today"]);
});

test("a merge and a choice on its target in the same batch both apply, in either order", async (t) => {
  const w = world(t);
  const [a, b] = [await idOf(w, "Alpha"), await idOf(w, "Beta")];
  await sortWith(w, [{ item: 2, mergeInto: 1 }, { item: 1, priority: "high" }]);
  assert.equal(w.engine.item(a).priority, "high");
  assert.equal(w.engine.item(b).mergedInto, 1);
});

// ---- what an agent finds while working on an agent-filed item is a line on that item, not a new item ----

/** An item filed by an agent, with a task started for it; `handler` is that task's caller. */
async function nestedWork(t, filedBy = filer("finder")) {
  const w = world(t);
  const id = await idOf(w, "Agent item", filedBy);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  await w.engine.dispatchDue();
  return { w, id, handler: dutyOf(id, labelId(w, "L1")) };
}
const itemCount = (w) => sql(w, "SELECT COUNT(*) AS n FROM item").n;
const linesOf = (w, id) => events(w, id, "commented").map((e) => JSON.parse(e.data).text);
const finding = { title: "Also broken", why: "seen today" };

test("a finding from work on an agent-filed item becomes a line on it, and the answer says so", async (t) => {
  const { w, id, handler } = await nestedWork(t);
  const r = await w.engine.file(handler, finding);
  assert.equal(itemCount(w), 1);
  assert.deepEqual(linesOf(w, id), ["Found while working on this: Also broken. seen today"]);
  assert.equal(r.filed, false);
  assert.match(r.message, /#1/);
  assert.match(r.message, /don't file it again or elsewhere/);
});

test("any task working on the item counts, however it was started, and a dated finding keeps its date", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Agent item", filer("finder"));
  await w.engine.linkWork({ item: id, project: P, jobId: "job-of-a" });
  await w.engine.file(filer("a"), { ...finding, notBefore: "2099-01-02" });
  assert.equal(itemCount(w), 1);
  assert.deepEqual(linesOf(w, id), ["Found while working on this: Also broken. seen today (not before 2099-01-02)"]);
});

test("the same finding sent twice adds one line", async (t) => {
  const { w, id, handler } = await nestedWork(t);
  await w.engine.file(handler, finding);
  await w.engine.file(handler, { title: "also broken!", why: "Seen today." });
  assert.equal(linesOf(w, id).length, 1);
  await w.engine.file(handler, { title: finding.title, why: "another thing under the same title" });
  assert.equal(linesOf(w, id).length, 2);
});

test("a problem named as serious is filed as an item; another word is refused", async (t) => {
  const { w, id, handler } = await nestedWork(t);
  await rejects(w.engine.file(handler, { ...finding, serious: "urgent" }), "INVALID", /security, privacy, money or data-loss/);
  const r = await w.engine.file(handler, { ...finding, serious: "data-loss" });
  assert.equal(r.item.title, "Also broken");
  assert.equal(itemCount(w), 2);
  assert.deepEqual(linesOf(w, id), []);
  assert.equal(JSON.parse(events(w, r.item.id, "created")[0].data).serious, "data-loss");
});

test("work on the user's item or a routine's files as before, and so do the user and Manta", async (t) => {
  for (const filedBy of [you, routine("run-1")]) {
    const { w, handler } = await nestedWork(t, filedBy);
    await w.engine.file(handler, finding);
    assert.equal(itemCount(w), 2, filedBy.kind);
  }
  const { w } = await nestedWork(t);
  await w.engine.file(you, finding);
  await w.engine.file({ kind: "lead", project: P, id: "manta", filerKind: "agent", filerId: "manta" }, { title: "From the lead", why: "w" });
  await w.engine.file(filer("elsewhere"), { title: "Not working on any item", why: "w" });
  assert.equal(itemCount(w), 4);
});

test("a finding from work on an item since merged lands on the item that survived", async (t) => {
  const { w, id, handler } = await nestedWork(t);
  const other = await idOf(w, "Older");
  await w.engine.set(you, { item: id, mergeInto: other });
  await w.engine.file(handler, finding);
  assert.ok(linesOf(w, other).includes("Found while working on this: Also broken. seen today"));
});

// ---- one look at the lines of a finished item ----

/** A finished agent-filed item with `n` findings noted on it (the handler's task found them). */
async function finishedWithLines(t, n = 2) {
  const { w, id, handler } = await nestedWork(t);
  for (let k = 1; k <= n; k += 1) await w.engine.file(handler, { title: `Finding ${k}`, why: `${"long ".repeat(90)}end of ${k}` });
  return { w, id, handler };
}
const finish = async (w, id) => { await w.engine.set(you, { item: id, state: "done" }); await w.engine.tick(); };
const looks = (w) => w.store.trackerHandle().all("SELECT * FROM item WHERE filer_kind='box' AND filer_id='look' ORDER BY number");

test("a finished agent item with lines gets one child item holding them all", async (t) => {
  const { w, id } = await finishedWithLines(t);
  await finish(w, id);
  const [look] = looks(w);
  assert.equal(looks(w).length, 1);
  assert.equal(look.title, "Look at what was found while working on #1");
  assert.equal(look.parent_id, id);
  assert.ok(look.why.length <= 500);
  const texts = linesOf(w, look.id);
  assert.equal(texts.length, 2);
  assert.ok(texts[0].endsWith("end of 1") && texts[1].endsWith("end of 2"), "in full");
});

test("closing by the facts counts, and it is once per item ever", async (t) => {
  const { w, id } = await finishedWithLines(t);
  w.store.trackerHandle().run("UPDATE item SET state_category='done' WHERE id=?", id); // whoever closed it
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(looks(w).length, 1);
  await w.engine.set(you, { item: looks(w)[0].id, state: "done" });
  await w.engine.set(you, { item: id, state: "open" });
  await finish(w, id);
  assert.equal(looks(w).length, 1);
});

test("a dropped or merged item and an item without lines get no look", async (t) => {
  const dropped = await finishedWithLines(t);
  await dropped.w.engine.set(you, { item: dropped.id, state: "dropped", reason: "r" });
  await dropped.w.engine.tick();
  assert.equal(looks(dropped.w).length, 0);
  const merged = await finishedWithLines(t);
  await merged.w.engine.set(you, { item: merged.id, mergeInto: await idOf(merged.w, "Survivor") });
  await merged.w.engine.tick();
  assert.equal(looks(merged.w).length, 0);
  const bare = await nestedWork(t);
  await finish(bare.w, bare.id);
  assert.equal(looks(bare.w).length, 0);
});

test("lines of an item merged away are looked at when the survivor is done", async (t) => {
  const { w, id } = await finishedWithLines(t, 1);
  const other = await idOf(w, "Survivor");
  await w.engine.set(you, { item: id, mergeInto: other });
  await finish(w, other);
  assert.deepEqual(linesOf(w, looks(w)[0].id).map((l) => l.slice(-8)), ["end of 1"]);
});

test("what is found while working on a look item stays a line, and a look item gets no look of its own", async (t) => {
  const { w, id } = await finishedWithLines(t);
  await finish(w, id);
  const [look] = looks(w);
  await w.engine.linkWork({ item: look.id, project: P, jobId: "job-of-look" });
  const before = itemCount(w);
  await w.engine.file(filer("x", { jobId: "job-of-look" }), finding);
  assert.equal(itemCount(w), before);
  await finish(w, look.id);
  assert.equal(looks(w).length, 1);
});

test("the sorter reads every line of a look item, and what it keeps reaches the handler with all of them", async (t) => {
  const { w, id } = await finishedWithLines(t, 25);
  await finish(w, id);
  const [look] = looks(w);
  await sortWith(w, [{ item: look.number, priority: "normal", labels: ["L1"], note: `Only finding 2. ${"detail ".repeat(60)}the end` }]);
  const prompt = w.asks.at(-1);
  for (let k = 1; k <= 25; k += 1) assert.ok(prompt.includes(`end of ${k}`), `line ${k} in the sorter's prompt`);
  assert.match(prompt, /"gathered":true/);
  await w.engine.dispatchDue();
  const brief = w.launches.at(-1).prompt;
  for (let k = 1; k <= 25; k += 1) assert.ok(brief.includes(`end of ${k}`), `line ${k} in the handler's brief`);
  assert.match(brief, /Do only what is worth doing:[^\n]*the end/);
});

test("the sorter is given the project's other open items and may merge into one", async (t) => {
  const w = world(t);
  const old = await idOf(w, "Older open item");
  await w.engine.set(you, { item: old, priority: "normal" });
  const shut = await idOf(w, "Closed item");
  await w.engine.set(you, { item: shut, state: "done" });
  const fresh = await idOf(w, "Newcomer");
  await sortWith(w, [{ item: 3, mergeInto: 1 }]);
  const others = JSON.parse(/Other open items[^\n]*\n(\[.*\])/.exec(w.asks[0])[1]);
  assert.deepEqual(others, [{ item: 1, title: "Older open item" }]);
  assert.equal(w.engine.item(fresh).mergedInto, 1);
  assert.ok(linesOf(w, old).some((l) => l.startsWith("Merged in #3: Newcomer")));
});

test("the other open items are the hundred changed last, of this project only", async (t) => {
  const w = world(t);
  for (let k = 0; k < 103; k += 1) { w.now += 1000; await w.engine.set(you, { item: await idOf(w, `Item ${k}`), priority: "low" }); }
  await w.engine.file({ ...you, project: "proj-2" }, { title: "Elsewhere", why: "w" });
  await idOf(w, "Newcomer");
  await sortWith(w, []);
  const ask = w.asks.find((a) => a.includes("Newcomer"));
  const others = JSON.parse(/Other open items[^\n]*\n(\[.*\])/.exec(ask)[1]);
  assert.equal(others.length, 100);
  assert.deepEqual([others[0].title, others.at(-1).title], ["Item 102", "Item 3"]);
});

test("a routine's run and Manta answering the tracker's question file as before, whatever item they are on", async (t) => {
  const { w, id } = await nestedWork(t);
  await w.engine.linkWork({ item: id, project: P, jobId: "job-of-r" });
  // the callers agents.mjs builds: a routine's job, and Manta's turn on the tracker's own question (no job)
  await w.engine.file({ kind: "filer", project: P, filerKind: "agent", filerId: "dev", jobId: "job-of-r", routineId: "rt_1", capKey: "job-of-r" }, finding);
  await w.engine.file({ kind: "duty", project: P, itemId: id, labelId: labelId(w, "L1"), round: 1, id: "manta", filerKind: "agent", filerId: "manta", sourceMessageId: "msg_q", principal: "build" }, { title: "From Manta", why: "w" });
  assert.equal(itemCount(w), 3);
  assert.deepEqual(linesOf(w, id), []);
});

test("work on an item already closed files as before, except a look item's", async (t) => {
  const { w, id, handler } = await nestedWork(t);
  await w.engine.set(you, { item: id, state: "done" });
  await w.engine.file(handler, finding);
  assert.equal(itemCount(w), 2);
  assert.deepEqual(linesOf(w, id), []);
  const done = await finishedWithLines(t, 1);
  await finish(done.w, done.id);
  const [look] = looks(done.w);
  await done.w.engine.linkWork({ item: look.id, project: P, jobId: "job-of-look" });
  await done.w.engine.set(you, { item: look.id, state: "done" });
  const before = itemCount(done.w);
  await done.w.engine.file(filer("x", { jobId: "job-of-look" }), finding);
  assert.equal(itemCount(done.w), before);
  assert.equal(linesOf(done.w, look.id).length, 2);
});

test("the sorter may not merge the user's item or a serious one into a lesser one; it stays due", async (t) => {
  const { w, handler } = await nestedWork(t);
  const lesser = await idOf(w, "Lesser", filer("a"));
  const mine = await idOf(w, "Asked by the user");
  const serious = (await w.engine.file(handler, { title: "Leak", why: "today", serious: "privacy" })).item;
  const numbers = [mine, serious.id].map((i) => w.engine.item(i).number);
  await sortWith(w, numbers.map((item) => ({ item, mergeInto: w.engine.item(lesser).number })));
  assert.match(w.asks.at(-1), /"serious":"privacy"/);
  assert.match(w.asks.at(-1), /Never merge an item filedBy "user", or one with "serious"/);
  for (const id of [mine, serious.id]) {
    assert.equal(w.engine.item(id).mergedInto, null);
    assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", id).sort_due_at);
  }
});

test("the user's and serious items can be merged into one another, and a lesser one into them", async (t) => {
  const { w, handler } = await nestedWork(t);
  const serious = (await w.engine.file(handler, { title: "Leak", why: "today", serious: "privacy" })).item;
  const mine = await idOf(w, "Asked by the user");
  const lesser = await idOf(w, "Lesser", filer("a"));
  const n = (id) => w.engine.item(id).number;
  await sortWith(w, [{ item: n(mine), mergeInto: n(serious.id) }, { item: n(lesser), mergeInto: n(serious.id) }]);
  assert.equal(w.engine.item(mine).mergedInto, n(serious.id));
  assert.equal(w.engine.item(lesser).mergedInto, n(serious.id));
});


test("an item reopened after a merge stands for itself again, and merging back the other way doesn't stop the pass", async (t) => {
  const { w, id, handler } = await finishedWithLines(t, 1);
  const other = await idOf(w, "Older");
  await w.engine.set(you, { item: id, mergeInto: other });
  await w.engine.set(you, { item: id, state: "open" });
  await w.engine.file(handler, finding);
  assert.equal(linesOf(w, id).length, 2, "its own again");
  await w.engine.set(you, { item: other, mergeInto: id });
  await finish(w, id);
  assert.equal(linesOf(w, looks(w)[0].id).length, 2);
});

test("a merge mark left on an open item by an older version is not followed, and goes when something is merged into it", async (t) => {
  const { w, id } = await finishedWithLines(t, 1);
  const other = await idOf(w, "Older");
  w.store.trackerHandle().run("UPDATE item SET merged_into=? WHERE id=?", other, id);
  await w.engine.set(you, { item: other, mergeInto: id });
  assert.equal(w.engine.item(id).mergedInto, null);
  await w.engine.set(you, { item: id, state: "dropped", reason: "r" });
  await w.engine.tick();
  assert.equal(looks(w).length, 0);
});

test("the sorter can't merge a look item, or anything into one, and isn't offered one", async (t) => {
  const { w, id } = await finishedWithLines(t);
  await finish(w, id);
  const [look] = looks(w);
  const other = await idOf(w, "Newcomer", filer("a"));
  await sortWith(w, [{ item: look.number, mergeInto: w.engine.item(other).number }, { item: w.engine.item(other).number, mergeInto: look.number }]);
  assert.equal(w.engine.item(look.id).state, "open");
  assert.equal(w.engine.item(other).state, "open");
  await w.engine.set(you, { item: look.id, priority: "low" });
  w.now += 3_600_000;
  await idOf(w, "Another", filer("a"));
  await sortWith(w, []);
  assert.ok(w.asks.at(-1).includes("Another"));
  assert.ok(!w.asks.at(-1).includes(look.title));
});

test("an open item reported again as serious counts as serious", async (t) => {
  const { w } = await nestedWork(t);
  const weak = { title: "Leak", why: "maybe" };
  const again = filer("b");
  const first = (await w.engine.file(again, weak)).item;
  assert.equal((await w.engine.file(again, { ...weak, serious: "privacy" })).deduped, true);
  const lesser = await idOf(w, "Lesser", filer("a"));
  await sortWith(w, [{ item: first.number, mergeInto: w.engine.item(lesser).number }]);
  assert.match(w.asks.at(-1), /"serious":"privacy"/);
  assert.equal(w.engine.item(first.id).state, "open");
});

test("with failure recovery on, a task that used its retries raises no hold: its failure's own question asks", async (t) => {
  const w = world(t, { recoveryOwnsFailures: true });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L1"], note: "n" });
  for (let i = 0; i < 4; i++) {
    await w.engine.dispatchDue();
    await w.engine.jobEnded(endJob(w, w.launches.at(-1), { status: "failed", endReason: "stalled" }));
    w.now += 130 * MIN;
  }
  assert.equal(w.launches.length, 4, "the original and three retries, as before");
  assert.equal(w.engine.dispatchRows(id)[0].state, "ended");
  assert.equal(w.engine.item(id).held, null);
});

// #662: a project with no folder on the box (Box) can start no task, so nothing is filed there and an item already there asks for a project
test("an item filed into a project with no folder is stored unplaced, never under that project", async (t) => {
  const w = world(t, { hasFolder: async (p) => p !== "box-1", projectChoices: async () => [{ slug: P, name: "Proj" }, { slug: "box-1", name: "Box" }] });
  const fromBox = (await w.engine.file({ ...filer("a"), project: "box-1" }, { title: "Found in Manta's chat", why: "w" })).item;
  assert.equal(fromBox.project, null);
  const named = (await w.engine.file(you, { project: "box-1", title: "Named Box", why: "w" })).item;
  assert.equal(named.project, null);
  assert.equal((await w.engine.file(filer("a"), { title: "A real one", why: "w" })).item.project, P);
});

test("a task closes what it filed in the project it works in, or unplaced, though it runs in another; another task can't", async (t) => {
  const w = world(t, { hasFolder: async (p) => p !== "box-1" });
  const task = (project, capKey = "job_1") => ({ ...filer("a"), project, jobId: capKey, capKey });
  for (const project of [P, "box-1"]) {
    const { id } = (await w.engine.file(task(project), { title: `Found in ${project}`, why: "w" })).item;
    await rejects(w.engine.set(task("box-1", "job_2"), { item: id, state: "done" }), "NOT_FOUND");
    await w.engine.set(task("box-1"), { item: id, state: "done" });
    assert.equal(w.engine.item(id).state, "done");
  }
});

test("the same thing filed again with no project, after the first was placed, is that item seen again: nothing new to ask", async (t) => {
  const w = world(t);
  const nowhere = (id) => ({ ...filer("a"), project: null, jobId: id, capKey: id });
  const first = (await w.engine.file(nowhere("job_1"), { title: "Backup fails", why: "w" })).item;
  await w.engine.set({ ...you, project: null }, { item: first.id, project: P });
  const again = await w.engine.file(nowhere("job_2"), { title: "Backup fails", why: "w" });
  assert.deepEqual([again.deduped, again.item.id], [true, first.id]);
  // (another agent's filing with the same key is its own item)
  const keyed = (await w.engine.file(nowhere("job_4"), { title: "Keyed", why: "w", dedupeKey: "k" })).item;
  await w.engine.set({ ...you, project: null }, { item: keyed.id, project: P });
  assert.equal((await w.engine.file({ ...nowhere("job_5"), filerId: "b" }, { title: "Other", why: "w", dedupeKey: "k" })).deduped, false);
  await w.engine.set(you, { item: first.id, state: "done" });
  assert.equal((await w.engine.file(nowhere("job_3"), { title: "Backup fails", why: "w" })).deduped, false);
});

test("an item in a project with no folder asks which project instead of retrying, and the answer moves it there and starts it", async (t) => {
  const folders = new Set([P, "box-1"]);
  const w = world(t, { hasFolder: async (p) => folders.has(p), projectChoices: async () => [{ slug: P, name: "Proj" }, { slug: "box-1", name: "Box" }] });
  const id = await idOf(w, "Stuck in Box", { ...you, project: "box-1" });
  await w.engine.label({ ...you, project: "box-1" }, { item: id, add: ["L1"], note: "n" });
  folders.delete("box-1");
  await w.engine.tick();
  w.now += DAY;
  await w.engine.tick();
  assert.equal(w.launches.length, 0, "no task is tried where none can start");
  assert.deepEqual([w.engine.item(id).project, w.engine.item(id).held.reason], ["box-1", "no-project"]);
  const wait = w.engine.fleetView().waits.find((x) => x.itemId === id);
  assert.deepEqual([wait.reason, wait.choiceOnly, wait.next.kind], ["no-project", true, "apply"]);
  await rejects(w.engine.answerWait({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "box-1" }), "INVALID", /no folder/);
  assert.deepEqual(await w.engine.answerWait({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: P }), { ok: true, route: "apply" });
  assert.deepEqual([w.engine.item(id).project, w.engine.item(id).held], [P, null]);
  await w.engine.tick();
  assert.deepEqual(w.launches.map((s) => s.project), [P]);
});

test("placing or moving an item into a project with no folder is refused; moving one out answers its 'which project' question", async (t) => {
  const folders = new Set([P, "box-1"]);
  const w = world(t, { hasFolder: async (p) => folders.has(p), projectChoices: async () => [{ slug: P, name: "Proj" }, { slug: "box-1", name: "Box" }] });
  const id = await idOf(w, "Stuck", { ...you, project: "box-1" });
  await w.engine.label({ ...you, project: "box-1" }, { item: id, add: ["L1"], note: "n" });
  folders.delete("box-1");
  await w.engine.tick();
  const mine = await idOf(w, "Mine");
  await rejects(w.engine.set(you, { item: mine, project: "box-1" }), "INVALID", /no folder/);
  await w.engine.set({ ...you, project: null }, { item: id, project: P });
  assert.deepEqual([w.engine.item(id).project, w.engine.item(id).held], [P, null]);
});

test("a period's events are read by the events' own project, from item_event_feed, and may be narrowed to some kinds", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.set(you, { item: id, state: "done", reason: "shipped by hand" });
  const h = w.store.trackerHandle();
  const statements = [];
  const spied = createTrackerEngine({ requestStore: { ...w.store, trackerHandle: () => ({ ...h, all: (q, ...args) => (statements.push([q, args]), h.all(q, ...args)) }) }, autoKick: false });
  const period = { project: P, from: 0, to: w.now };
  const every = spied.eventsBetween(you, period);
  assert.deepEqual([...new Set(every.map((e) => e.kind))], ["created", "state-set"]);
  assert.deepEqual(spied.eventsBetween(you, { ...period, kinds: ["state-set", "shipped"] }).map((e) => [e.kind, e.itemId, e.data.state]), [["state-set", id, "done"]]);
  assert.equal(statements.length, 2);
  for (const [query, args] of statements) {
    const plan = h.all(`EXPLAIN QUERY PLAN ${query}`, ...args).map((r) => r.detail).join(" | ");
    assert.match(plan, /SEARCH e USING INDEX item_event_feed \(project_slug=\? AND kind=\? AND at>\? AND at<\?\)/);
  }
});
