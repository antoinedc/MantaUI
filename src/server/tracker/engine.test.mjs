// The tracker engine against a real request store (schema 4 in a temp file). Labels in these tests are neutral on purpose (L1…L5):
// product code carries no label name, so a test that needed a real one would be testing the seed, not the engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { ACTIVE_MS, FILE_CAP_PER_PROJECT_DAY, HOUR, SORT_DEBOUNCE_MS, UNSORTED_MS, createTrackerEngine } from "./engine.mjs";

const T0 = 1_800_000_000_000;
const P = "proj-1";
const SEED = {
  labels: [
    { name: "L1", handlers: ["h1"], next: ["L2", "L3"], oneAtATime: false },
    { name: "L2", handlers: ["h2"], next: ["L3"], oneAtATime: false },
    { name: "L3", handlers: ["h3"], next: [], oneAtATime: true },
    { name: "L4", handlers: ["h4"], next: ["L5", "L3"], oneAtATime: false },
    { name: "L5", handlers: ["manta"], next: [], oneAtATime: false },
  ],
  rules: [{ kind: "code-version", while: "L3", add: "L4" }],
};

function world(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-tracker-"));
  const path = join(dir, "state.sqlite");
  const w = { now: T0, launches: [], jobs: new Map(), asks: [], timers: [], seats: null, launchResult: () => ({ ok: true }), askResult: () => ({ ok: false, code: "budget" }), warnings: [], path };
  const make = (overrides = {}) => {
    const store = createRequestStore({ path, now: () => w.now });
    const engine = createTrackerEngine({
      requestStore: store, seed: SEED, now: () => w.now, autoKick: false,
      hasSeat: async (_project, slug) => (w.seats ? w.seats.has(slug) : true),
      ensureTrackerSession: async (project, existing) => existing ?? `ses_tracker_${project}`,
      launch: async (spec) => {
        w.launches.push(spec);
        const out = await w.launchResult(spec);
        if (out?.ok) w.jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "running", tracker: spec.tracker });
        return out;
      },
      jobById: async (id) => w.jobs.get(id) ?? null,
      ask: async (prompt) => { w.asks.push(prompt); return w.askResult(prompt); },
      setTimer: (fn, ms) => { w.timers.push(ms); return { unref() {} }; }, clearTimer: () => {},
      log: { warn: (m) => w.warnings.push(m) },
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
const filer = (id, extra = {}) => ({ kind: "filer", project: P, filerKind: "agent", filerId: id, capKey: id, jobId: `job-of-${id}`, ...extra });
const routine = (runId) => ({ kind: "filer", project: P, filerKind: "routine", filerId: "routine-1", capKey: runId, runId });
const dutyOf = (itemId, labelId) => ({ kind: "duty", project: P, itemId, labelId, id: "h1", jobId: "j", filerKind: "agent", filerId: "h1", capKey: "h1-root" });
const idOf = async (w, title = "Something is wrong", caller = you) => (await w.engine.file(caller, { title, why: "because" })).item.id;
const labelId = (w, name) => w.store.trackerHandle().get("SELECT id FROM label WHERE project_slug=? AND name=?", P, name).id;
const events = (w, id, kind) => w.store.trackerHandle().all("SELECT * FROM item_event WHERE item_id=?" + (kind ? " AND kind=?" : ""), ...(kind ? [id, kind] : [id]));
const sql = (w, text, ...args) => w.store.trackerHandle().get(text, ...args);
const rejects = (promise, code, message) => assert.rejects(Promise.resolve(promise), (e) => { assert.equal(e.code, code); if (message) assert.match(e.message, message); return true; });
const endJob = (w, spec, patch = {}) => ({ id: spec.ids.jobId, status: "done", tracker: spec.tracker, ...patch });

test("filing stores an open item with no priority, keeps suggestions apart, writes a created event and makes sorting due", async (t) => {
  const w = world(t);
  const r = await w.engine.file(filer("a"), { title: "Fix the table", why: "it is wrong", suggestLabels: ["L2"], suggestPriority: "high" });
  assert.equal(r.deduped, false);
  assert.deepEqual({ state: r.item.state, priority: r.item.priority, number: r.item.number, labels: r.item.labels }, { state: "open", priority: null, number: 1, labels: [] });
  assert.deepEqual(r.item.suggested, { labels: ["L2"], priority: "high" });
  assert.equal(events(w, r.item.id, "created").length, 1);
  assert.ok(sql(w, "SELECT sort_due_at FROM item WHERE id=?", r.item.id).sort_due_at, "the sort batch is due");
  assert.equal(w.engine.deadlineOf(r.item.id), T0 + UNSORTED_MS, "an unsorted item has 48 hours");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM label WHERE project_slug=?", P).n, 5, "the project was seeded on its first item");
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
  // only the user answers or clears a question
  await w.engine.set(d, { item: id, ask: { reason: "scope", text: "which one?" } });
  await rejects(w.engine.set(d, { item: id, ask: null }), "NOT_ALLOWED");
  await w.engine.set(you, { item: id, ask: null });
  assert.equal(w.engine.item(id).held, null);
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

test("filing caps: three per job, three per routine run, thirty per project per day", async (t) => {
  const w = world(t);
  const job = filer("job-1");
  for (const n of [1, 2, 3]) await w.engine.file(job, { title: `Finding ${n}`, why: "w" });
  await rejects(w.engine.file(job, { title: "Finding 4", why: "w" }), "FILE_CAP", /already filed 3 items; put the rest in your report/);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item").n, 3, "nothing was stored for the refused one");
  for (const n of [1, 2, 3]) await w.engine.file(routine("run-1"), { title: `Routine finding ${n}`, why: "w" });
  await rejects(w.engine.file(routine("run-1"), { title: "Routine finding 4", why: "w" }), "FILE_CAP");
  assert.equal((await w.engine.file(routine("run-2"), { title: "Next run's finding", why: "w" })).ok, true, "a new run has its own three");
  // thirty a day for the project
  let n = 0;
  while (sql(w, "SELECT COUNT(*) AS c FROM item").c < FILE_CAP_PER_PROJECT_DAY) await w.engine.file(filer(`job-${100 + n}`), { title: `Bulk ${n++}`, why: "w" });
  await rejects(w.engine.file(filer("job-final"), { title: "One too many", why: "w" }), "FILE_CAP", /30 new items/);
  w.now += 25 * HOUR;
  assert.equal((await w.engine.file(filer("job-final"), { title: "One too many", why: "w" })).ok, true, "the day passed");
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

test("a handler that finishes without closing its label holds the item; a task cut off is launched once more, and only once", async (t) => {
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
  const second = w.launches[1];
  await w.engine.jobEnded(endJob(w, second, { status: "failed", endReason: "stalled" }));
  assert.equal(w.engine.dispatchRows(id)[0].state, "ended", "no third try");
  assert.equal(w.launches.length, 2);
  // a task that ended well but never said what comes next
  const other = await idOf(w, "Second item");
  await w.engine.label(you, { item: other, add: ["L2"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[2]));
  assert.equal(w.engine.item(other).held.reason, "no-next-label");
  // a duplicate end report changes nothing
  const before = events(w, other).length;
  await w.engine.jobEnded(endJob(w, w.launches[2]));
  assert.equal(events(w, other).length, before);
});

test("a code version from a handler's task closes the label the rule names and adds the next one, with one new launch", async (t) => {
  const w = world(t);
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0], { baseSha: "a".repeat(40), endHead: "b".repeat(40) }));
  assert.deepEqual(w.engine.item(id).labels.map((l) => l.name), ["L4"]);
  assert.equal(events(w, id, "code-version").length, 1);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  assert.equal(w.launches[1].label.name, "L4");
  assert.equal(w.engine.item(id).held, null, "closed by the rule, so nothing is held");
  // a task that ended on the commit it began on left no code version
  const other = await idOf(w, "Other");
  await w.engine.label(you, { item: other, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[2], { baseSha: "a".repeat(40), endHead: "a".repeat(40) }));
  assert.equal(events(w, other, "code-version").length, 0);
});

test("a label nobody can take is refused for a person, and for a rule it lands with the item held", async (t) => {
  const w = world(t);
  w.seats = new Set(["h1", "h2", "h3"]); // nobody holds L4
  const id = await idOf(w);
  await rejects(w.engine.label(you, { item: id, add: ["L4"], note: "n" }), "NO_HANDLER", /Pick another label/);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0], { baseSha: "a", endHead: "b" }));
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
  for (const id of ids) { await w.engine.set(you, { item: id, priority: "normal" }); await w.engine.label(you, { item: id, add: ["L1"], note: "n" }); }
  await w.engine.dispatchDue();
  w.now += ACTIVE_MS + 1;
  w.askResult = () => ({ ok: false, code: "budget" });
  await w.engine.tick();
  assert.equal(w.asks.length, 1, "one call for all three");
  assert.equal(events(w, ids[0], "chased").length, 0, "the budget said wait: nothing was counted");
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
  w.now += 31_000;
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
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item WHERE sort_due_at IS NOT NULL").n, 0, "every item had its turn");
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
  const w = world(t, { landed: async (_project, shas) => shas.length > 0 });
  const id = await idOf(w);
  await w.engine.label(you, { item: id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches[0], { baseSha: "a", endHead: "b" }));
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
