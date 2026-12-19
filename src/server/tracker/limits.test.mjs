// A plan at its limit, in the tracker (spec docs/superpowers/specs/2026-12-17-unattended-work-reliability.md §4.B, AC-B1…B5): rows wait for the reset
// instead of launching into the wall, no hold is written, each project's lead chat is told once, and launches are capped. Labels are neutral (L1…L5),
// as in engine.test.mjs. Nothing here picks a model: the fakes only say whether a handler's plan is at its limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { HOUR, createTrackerEngine } from "./engine.mjs";
import { LAUNCHES_PER_ROUND, LIMIT_JITTER_MAX_MS, jitterOf } from "./limits.mjs";
import { formatResetTime } from "../providerLimits.mjs";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const P = "proj-1";
const P2 = "proj-2";
const SETUP = {
  labels: [
    { name: "L1", handlers: ["h1"], next: ["L2"], oneAtATime: false },
    { name: "L2", handlers: ["h2"], next: [], oneAtATime: false },
  ],
  rules: [],
};
const RESETS = T0 + 4 * 24 * HOUR; // the plan is at its limit for 4 days
const CODEX = { limited: true, provider: "codex", label: "Codex", resetsAt: RESETS, source: "refusal" };
const fmt = (ms) => formatResetTime(ms, "UTC");

/** The engine's fakes: a launch that records the spec and starts a job, a chat that may be closed, and the plan limit of each handler (what `limitForHandler` answers). */
function fakesOf(w) {
  const startJob = (spec) => { w.jobs.set(spec.ids.jobId, { id: spec.ids.jobId, status: "running", tracker: spec.tracker }); };
  return {
    launch: async (spec) => { w.launches.push(spec); const out = await w.launchResult(spec); if (out?.ok) startJob(spec); return out; },
    jobById: async (id) => w.jobs.get(id) ?? null,
    limitForHandler: async (slug) => w.limits.get(slug) ?? (w.roomAt != null ? { limited: false, roomAt: w.roomAt } : null), // (no limit on record and no reading: nothing is known)
    postToManta: async (post) => { if (!w.chat) return { ok: false, code: "NO_CHAT" }; w.posts.push({ ...post, at: w.now }); return { ok: true }; },
    ask: async (prompt, opts) => { w.asks.push(prompt); w.askOpts.push(opts); return { ok: false, code: "budget" }; },
    log: { warn: (m) => w.warnings.push(m), info: (m) => w.lines.push(m) },
  };
}

function world(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-tracker-limit-"));
  const path = join(dir, "state.sqlite");
  const w = { now: T0, launches: [], jobs: new Map(), asks: [], askOpts: [], posts: [], lines: [], warnings: [], limits: new Map(), chat: true, launchResult: () => ({ ok: true }), path };
  const make = (overrides = {}) => {
    const store = createRequestStore({ path, now: () => w.now });
    const engine = createTrackerEngine({
      ...fakesOf(w),
      requestStore: store, now: () => w.now, autoKick: false, formatTime: fmt, setup: async () => SETUP,
      capabilities: async () => [{ slug: "h2", duties: ["handle L2"] }, { slug: "h1", duties: ["handle L1"] }],
      ensureTrackerSession: async (project, existing) => existing ?? `ses_tracker_${project}`,
      setTimer: () => ({ unref() {} }), clearTimer: () => {},
      ...extra, ...overrides,
    });
    return { store, engine };
  };
  Object.assign(w, make(), { make });
  t.after(() => { w.engine.stop(); w.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}

const as = (project) => ({ kind: "you", id: "user", project });
const itemIn = async (w, project, title) => (await w.engine.file(as(project), { title, why: "because" })).item.id;
const label = (w, project, item, name = "L1") => w.engine.label(as(project), { item, add: [name], note: "n" });
const sql = (w, text, ...args) => w.store.trackerHandle().get(text, ...args);
const sqlAll = (w, text, ...args) => w.store.trackerHandle().all(text, ...args);
const exec = (w, text, ...args) => w.store.trackerHandle().run(text, ...args);
const events = (w, id, kind) => sqlAll(w, "SELECT * FROM item_event WHERE item_id=?" + (kind ? " AND kind=?" : ""), ...(kind ? [id, kind] : [id]));
const endJob = (w, spec, patch = {}) => ({ id: spec.ids.jobId, status: "done", tracker: spec.tracker, ...patch });
const lineCount = (w, re) => w.lines.filter((l) => re.test(l)).length;

/** Five items marked L1 (the handler's plan is at its limit): three in one project, two in another. */
async function fiveItems(w) {
  const ids = [];
  for (const [project, n] of [[P, 3], [P2, 2]]) for (let k = 1; k <= n; k += 1) { const id = await itemIn(w, project, `Item ${project} ${k}`); await label(w, project, id); ids.push({ id, project }); }
  return ids;
}

test("AC-B1: with the plan at its limit, five items marked for its handler across two projects start no task, wait until the reset time (plus a spread), hold nothing, and each project's lead chat is told once", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  const items = await fiveItems(w);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0, "no session is created to find out what the box already knows");
  for (const { id } of items) {
    const row = w.engine.dispatchRows(id)[0];
    assert.equal(row.state, "waiting");
    assert.equal(row.attempts, 0, "no attempt was spent");
    assert.equal(row.next_at, RESETS + jitterOf(row.id), "waits until the reset time plus its own spread");
    assert.ok(row.next_at - RESETS < LIMIT_JITTER_MAX_MS);
    assert.equal(w.engine.item(id).held, null, "a plan limit is never a question for the user");
    assert.deepEqual({ ...sql(w, "SELECT kind, reason FROM tracker_wait WHERE dispatch_id=?", row.id) }, { kind: "limit", reason: `the Codex plan is at its limit until ${fmt(RESETS)}` });
  }
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM item WHERE held IS NOT NULL").n, 0, "0 Needs-you holds");
  // exactly one post per project, in its own lead chat, with its items and the reset time
  assert.equal(w.posts.length, 2);
  const [p1, p2] = [w.posts.find((p) => p.project === P), w.posts.find((p) => p.project === P2)];
  assert.match(p1.text, new RegExp(`^The Codex plan is at its limit until ${fmt(RESETS)}\\. These items wait for it: #1, #2, #3 \\(L1, @h1\\)\\. Relaunch any of them on another agent or model if they shouldn't wait\\.$`));
  assert.match(p2.text, /These items wait for it: #1, #2 \(L1, @h1\)\./);
  assert.notEqual(p1.messageId, p2.messageId);
  assert.match(p1.messageId, /^msg_[0-9a-f]{32}$/);
  // a later pass says nothing more and launches nothing
  await w.engine.tick();
  await w.engine.dispatchDue();
  assert.equal(w.posts.length, 2);
  assert.equal(w.launches.length, 0);
  assert.equal(lineCount(w, /^\[supervise\] breaker item=/), 5, "one breaker line per row");
  assert.equal(lineCount(w, /^\[supervise\] tell-lead project=/), 2, "one tell-lead line per post");
  assert.match(w.lines.find((l) => l.startsWith("[supervise] tell-lead") && l.includes(P2)), /project=proj-2 provider=codex items=2 resets=2027-/);
});

test("AC-B2: nothing launches on the limited handler before the reset time; after it, each row starts exactly once", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  const items = await fiveItems(w);
  await w.engine.dispatchDue();
  for (const at of [T0 + HOUR, T0 + 2 * 24 * HOUR, RESETS - 1]) { w.now = at; await w.engine.dispatchDue(); await w.engine.tick(); }
  assert.equal(w.launches.length, 0, "not at any time before the reset");
  // the limit lifts at the reset time; every row has started by the end of the spread
  w.limits.clear();
  w.now = RESETS + LIMIT_JITTER_MAX_MS;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 5);
  assert.deepEqual(new Set(w.launches.map((l) => l.itemId)), new Set(items.map((i) => i.id)));
  assert.ok(w.launches.every((l) => l.handler === "h1"), "the handler is the one each row names: nothing is ever swapped");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_limit").n, 0, "off the book once launched");
});

test("a row waiting for a refused budget ('exhausted') on a limited plan is reclassified as a limit wait and its lead is told (AC-B5 in miniature)", async (t) => {
  const w = world(t);
  w.launchResult = () => ({ ok: false, code: "BUDGET", error: "The background budget says to wait (exhausted)" });
  const id = await itemIn(w, P, "Old waiting row");
  await label(w, P, id);
  await w.engine.dispatchDue();
  assert.equal(sql(w, "SELECT kind FROM tracker_wait").kind, "budget");
  assert.equal(w.posts.length, 0);
  w.limits.set("h1", CODEX); // the plan is known to be at its limit
  await w.engine.tick();
  assert.deepEqual({ ...sql(w, "SELECT kind FROM tracker_wait") }, { kind: "limit" });
  assert.equal(w.engine.dispatchRows(id)[0].next_at, RESETS + jitterOf(w.engine.dispatchRows(id)[0].id));
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /These items wait for it: #1 \(L1, @h1\)/);
  const before = w.launches.length;
  w.now += 5 * MIN;
  await w.engine.tick();
  assert.equal(w.launches.length, before, "no further launch is attempted into the wall");
});

test("AC-B2: a task that dies on the plan's limit (its record says so, with a reset time on record) waits for the reset: no retry spent, no hold, the lead told; a failure that isn't the plan is still a retry", async (t) => {
  const R2 = RESETS + 2 * 24 * HOUR;
  const w = world(t, { limitOfJob: (job) => (/usage limit/.test(job.error ?? "") ? { ...CODEX, resetsAt: w.reset } : null) });
  w.reset = RESETS;
  const id = await itemIn(w, P, "Builds");
  await label(w, P, id);
  await w.engine.dispatchDue(); // launched: nothing was known yet
  const first = w.launches[0];
  w.now += 10_000;
  await w.engine.jobEnded(endJob(w, first, { status: "failed", error: "The usage limit has been reached", jobProgress: { usage: { tokens: 0 } } }));
  const row = w.engine.dispatchRows(id)[0];
  assert.deepEqual([row.state, row.relaunched, row.attempts], ["waiting", 0, 0], "not a retry");
  assert.equal(row.next_at, RESETS + jitterOf(row.id));
  assert.notEqual(row.job_id, first.ids.jobId, "a new task, with new ids, for after the reset");
  assert.equal(w.engine.item(id).held, null);
  assert.equal(events(w, id, "work-retried").length, 0);
  assert.equal(JSON.parse(events(w, id, "work-ended")[0].data).limit, "codex");
  assert.equal(w.posts.length, 0, "told at the next pass, not inside the end");
  w.limits.set("h1", { ...CODEX, resetsAt: RESETS }); // (the refusal is on record by now)
  await w.engine.tick();
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /#1 \(L1, @h1\)/);
  // the reset comes, the task starts, the plan refuses again with a new reset time: still a wait, never a retry, never a hold
  w.limits.clear();
  w.now = RESETS + LIMIT_JITTER_MAX_MS;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  w.reset = R2;
  w.now += 5_000;
  await w.engine.jobEnded(endJob(w, w.launches[1], { status: "failed", error: "The usage limit has been reached", jobProgress: { usage: { tokens: 0 } } }));
  assert.deepEqual([w.engine.dispatchRows(id)[0].state, w.engine.dispatchRows(id)[0].relaunched, w.engine.dispatchRows(id)[0].next_at], ["waiting", 0, R2 + jitterOf(w.engine.dispatchRows(id)[0].id)]);
  assert.equal(w.engine.item(id).held, null);
  // another failure of a task (it stalled) is still a retry
  const other = await itemIn(w, P, "Stalls");
  await label(w, P, other);
  await w.engine.dispatchDue();
  await w.engine.jobEnded(endJob(w, w.launches.find((l) => l.itemId === other), { status: "failed", endReason: "stalled" }));
  assert.equal(w.engine.dispatchRows(other)[0].relaunched, 1);
});

test("AC-B3: an item joining the same episode within the hour goes into the next post, not a post of its own; the reset is told once per project", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  await fiveItems(w);
  await w.engine.dispatchDue();
  assert.equal(w.posts.length, 2);
  w.now += 20 * MIN;
  const late = await itemIn(w, P, "The sixth item");
  await label(w, P, late);
  await w.engine.dispatchDue();
  await w.engine.tick();
  assert.equal(w.posts.length, 2, "not alone, not within the hour");
  w.now += 41 * MIN; // an hour after the first post
  await w.engine.tick();
  assert.equal(w.posts.length, 3);
  const next = w.posts[2];
  assert.equal(next.project, P);
  assert.match(next.text, /#1, #2, #3, #4 \(L1, @h1\)/, "the sixth item (#4 of its project) is in the post");
  assert.equal(w.posts.filter((p) => p.project === P2).length, 1, "the other project's items did not change: nothing more for it");
  assert.notEqual(next.messageId, w.posts[0].messageId, "a second message, not a repeat of the first");
  // the limit resets: one short post per project saying the rows start again
  w.limits.clear();
  w.now = RESETS + 1;
  await w.engine.tick();
  await w.engine.tick();
  const resets = w.posts.slice(3);
  assert.equal(resets.length, 2);
  assert.deepEqual(resets.map((p) => p.project).sort(), [P, P2]);
  assert.match(resets.find((p) => p.project === P).text, /^The Codex plan limit has reset\. These items no longer wait for it and start again: #1, #2, #3, #4 \(L1, @h1\)\.$/);
  w.now += 3 * HOUR;
  await w.engine.tick();
  assert.equal(w.posts.length, 5, "said once");
});

test("a limit that lifts before its reset time (the meter reads below 100 %) starts the rows within the spread, and the reset is told then", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  const ids = await fiveItems(w);
  await w.engine.dispatchDue();
  w.limits.clear();
  w.now += 2 * HOUR;
  w.roomAt = w.now; // a poller reading taken now, after the rows were parked, says the plan has room
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0, "started within the spread, not all in one second");
  w.now += LIMIT_JITTER_MAX_MS;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, ids.length);
  assert.equal(w.posts.filter((p) => /has reset/.test(p.text)).length, 2);
});

test("no chat open: the lead is told at the first pass after one is, once; an unreadable plan limit leaves rows as they are", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  w.chat = false;
  const id = await itemIn(w, P, "No chat yet");
  await label(w, P, id);
  await w.engine.dispatchDue();
  await w.engine.tick();
  assert.equal(w.posts.length, 0);
  assert.equal(w.engine.item(id).held, null, "never a hold for want of a chat");
  w.chat = true;
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(w.posts.length, 1);
  // the limit can't be read this time: the parked row stays parked (an unreadable fact is never "no limit")
  const next = w.engine.dispatchRows(id)[0].next_at;
  w.limits = { get() { throw new Error("the meter is unreadable"); } };
  w.now += HOUR;
  await w.engine.dispatchDue();
  assert.equal(w.engine.dispatchRows(id)[0].next_at, next);
  assert.equal(w.launches.length, 0);
  assert.ok(w.warnings.some((m) => /couldn't read the plan limit of h1/.test(m)));
});

test("AC-B2: a label round is launched at most once an hour and at most four times, whatever the reason", async (t) => {
  const w = world(t);
  const id = await itemIn(w, P, "Flaky");
  await label(w, P, id);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1);
  const row = () => w.engine.dispatchRows(id)[0];
  // the row is made due 10 minutes after its launch by something other than a retry (a recovery, a clock): it is not launched again within the hour
  exec(w, "UPDATE dispatch SET state='waiting', next_at=?, claimed_at=NULL WHERE id=?", T0 + 10 * MIN, row().id);
  w.now = T0 + 10 * MIN;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "launched 10 minutes ago");
  assert.equal(row().next_at, T0 + HOUR, "made due an hour after the last launch");
  w.now = T0 + HOUR;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2);
  // it stops once; two more launches are on record (as if recoveries had made them): a fifth never happens, and the item is held once with the last failure in the words
  await w.engine.jobEnded(endJob(w, w.launches[1], { status: "failed", endReason: "stalled", error: "stalled: the last one" }));
  for (const at of [T0 + 2 * HOUR, T0 + 3 * HOUR]) exec(w, "INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "work-started", "{}", JSON.stringify({ label: "L1", round: 1, jobId: `job_${at}` }), at);
  w.now = T0 + 5 * HOUR;
  await w.engine.dispatchDue();
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 2, "no third launch from this world's point of view: the round already has " + LAUNCHES_PER_ROUND);
  const held = w.engine.item(id).held;
  assert.equal(held.reason, "task-failed");
  assert.match(held.text, /"L1" on #1 stopped 4 times \(tried again 3 times\), the last time because: stalled: the last one/);
  assert.equal(events(w, id, "held").length, 1, "held once");
});

test("a known plan limit is not chased: an active item that went back to waiting for it for days is neither asked about nor held as stuck, while a stalled item of a plan with room still is", async (t) => {
  const w = world(t, { limitOfJob: () => CODEX });
  const waits = await itemIn(w, P, "Waits for the plan");
  const stalls = await itemIn(w, P, "Stalled elsewhere");
  for (const id of [waits, stalls]) await w.engine.set(as(P), { item: id, priority: "normal" });
  await label(w, P, waits, "L1");
  await label(w, P, stalls, "L2");
  await w.engine.dispatchDue(); // both start (the item becomes active); the first then dies on the plan's limit
  assert.equal(w.launches.length, 2);
  await w.engine.jobEnded(endJob(w, w.launches.find((l) => l.itemId === waits), { status: "failed", error: "The usage limit has been reached", jobProgress: { usage: { tokens: 0 } } }));
  assert.equal(w.engine.dispatchRows(waits)[0].state, "waiting");
  w.limits.set("h1", CODEX);
  w.now += 3 * 24 * HOUR;
  await w.engine.tick();
  await w.engine.tick();
  const chased = w.asks.filter((_, n) => w.askOpts[n]?.kind === "chase");
  assert.ok(chased.length >= 1, "the control: the item whose plan has room is chased");
  assert.ok(chased.every((prompt) => prompt.includes("Stalled elsewhere") && !prompt.includes("Waits for the plan")), "the limit-waiting item is not in any chase");
  assert.equal(w.engine.item(waits).held, null);
});

test("Fleet says a plan-limit wait with its end and whose plan; the long-wait note to Manta never speaks of it", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  const id = await itemIn(w, P, "Waits");
  await label(w, P, id);
  await w.engine.dispatchDue();
  assert.deepEqual(w.engine.fleetView().projects[P].work.oldestWait, { since: T0, kind: "limit", until: RESETS, label: "Codex" });
  w.engine.takeNotes(P);
  w.now += 5 * HOUR;
  await w.engine.tick();
  assert.equal(w.engine.takeNotes(P), null, "no 'has waited N h' note for a wait the lead was told about in one post");
});

/** Closes the engine and store of a world and opens new ones over the same file, as a restart does: the in-memory limit fact is gone (`w.limits` is emptied by the caller). */
function restart(w) {
  w.engine.stop();
  w.store.close();
  Object.assign(w, w.make());
}

test("a restart mid-episode keeps the parked rows parked and says nothing: the lost limit fact and a missing meter reading are never room; the real reset is told once", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  await fiveItems(w);
  await w.engine.dispatchDue();
  assert.equal(w.posts.length, 2);
  const before = sqlAll(w, "SELECT id, next_at AS at FROM dispatch WHERE state='waiting' ORDER BY id");
  restart(w);
  w.limits.clear(); // the boot pass: no limit on record, the meter has not read yet
  for (const minutes of [1, 5, 11, 30, 90]) {
    w.now = T0 + minutes * MIN;
    await w.engine.tick();
    await w.engine.dispatchDue();
  }
  assert.equal(w.launches.length, 0, "nothing is released within the spread");
  assert.deepEqual(sqlAll(w, "SELECT id, next_at AS at FROM dispatch WHERE state='waiting' ORDER BY id"), before, "every row still waits for the stored reset time");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_limit").n, 5, "still on the book");
  assert.equal(w.posts.length, 2, "no false 'has reset', no second 'at its limit'");
  assert.equal(w.posts.filter((p) => /has reset/.test(p.text)).length, 0);
  // a reading that was taken BEFORE the rows were parked says nothing about now
  w.roomAt = T0 - 1;
  w.now = T0 + 3 * HOUR;
  await w.engine.tick();
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_limit").n, 5);
  // the stored reset time passes: the rows start within the spread and each project is told once
  w.roomAt = null;
  w.now = RESETS + 1;
  await w.engine.tick();
  assert.equal(w.posts.filter((p) => /has reset/.test(p.text)).length, 2);
  w.now = RESETS + LIMIT_JITTER_MAX_MS;
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 5);
});

test("a reading taken after the rows were parked that shows room releases them even across a restart; the reset is told", async (t) => {
  const w = world(t);
  w.limits.set("h1", CODEX);
  await fiveItems(w);
  await w.engine.dispatchDue();
  restart(w);
  w.limits.clear();
  w.now = T0 + 2 * HOUR;
  w.roomAt = w.now;
  await w.engine.tick();
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_limit").n, 0);
  assert.equal(w.posts.filter((p) => /has reset/.test(p.text)).length, 2);
});

test("a limit that is on again after its reset was told clears the told flag, so the real reset is told; and a limit that flaps is told at most once an hour per project, reset posts included", async (t) => {
  const w = world(t);
  w.launchResult = () => ({ ok: false, code: "BUDGET", error: "wait" }); // released rows are refused again: the item stays waiting through the flapping
  const id = await itemIn(w, P, "Flaps");
  await label(w, P, id);
  w.limits.set("h1", CODEX);
  await w.engine.dispatchDue();
  assert.equal(w.posts.length, 1);
  const flag = () => sql(w, "SELECT reset_posted_at AS at FROM tracker_limit_post WHERE project_slug=?", P).at;
  // lifted after the hour: the reset is told and the flag is set
  w.now += 61 * MIN;
  w.limits.clear();
  w.roomAt = w.now;
  await w.engine.tick();
  assert.equal(w.posts.length, 2);
  assert.ok(flag() != null, "told");
  // on again (the same reset time): the flag is cleared
  w.now += MIN;
  w.roomAt = null;
  w.limits.set("h1", CODEX);
  await w.engine.tick();
  assert.equal(flag(), null, "that reset was not the real one");
  // flapping for three hours: never more than one post an hour for the project
  for (let n = 0; n < 18; n += 1) {
    w.now += 10 * MIN;
    if (n % 2 === 0) { w.limits.clear(); w.roomAt = w.now; } else { w.roomAt = null; w.limits.set("h1", CODEX); }
    await w.engine.tick();
  }
  // the real reset, with the limit on until then: told once
  w.roomAt = null;
  w.limits.set("h1", CODEX);
  await w.engine.tick();
  const times = w.posts.filter((p) => p.project === P).map((p) => p.at);
  for (let n = 1; n < times.length; n += 1) assert.ok(times[n] - times[n - 1] >= HOUR, `posts ${n - 1} and ${n} are ${(times[n] - times[n - 1]) / MIN} minutes apart`);
  assert.ok(times.length <= 5, `${times.length} posts in about four hours`);
  assert.equal(w.engine.lastLimitPostAt(P), Math.max(...times), "the book says when the project was last told");
  w.limits.clear();
  w.now = RESETS + 1;
  await w.engine.tick();
  assert.equal(w.posts.filter((p) => p.project === P && /has reset/.test(p.text)).at(-1).at, RESETS + 1);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// A handler pinned to OpenCode Go whose plan is at its limit: the user is asked, and the answer is carried out for that row only
// (spec docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md FR-001, FR-002, FR-006, FR-009, FR-010; AC 1, 3, 4, 9, 11, 12).
// ---------------------------------------------------------------------------------------------------------------------------------------------
const GO_LIMIT = { limited: true, provider: "opencode-go", label: "OpenCode Go", resetsAt: RESETS, source: "meter", window: "weekly" };

test("a row parked before launch because its handler's pinned Go model is limited asks the user once; a later pass in the same episode asks nothing; the lead's post says the user is asked", async (t) => {
  const asks = [];
  const w = world(t, { askPinnedLimit: async (a) => { asks.push(a); return { asked: asks.length === 1, exists: asks.length > 1 }; } });
  w.limits.set("h1", GO_LIMIT);
  const id = await itemIn(w, P, "Plan the page");
  await label(w, P, id);
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 0);
  assert.equal(asks.length, 1, "one question for the row");
  const row = w.engine.dispatchRows(id)[0];
  assert.deepEqual([asks[0].work, asks[0].handler, asks[0].limit.resetsAt, asks[0].project, asks[0].number, asks[0].title, asks[0].parentSessionId], [{ kind: "row", id: row.id }, "h1", RESETS, P, 1, "Plan the page", `ses_tracker_${P}`]);
  assert.ok(sql(w, "SELECT asked_at FROM tracker_pin_ask WHERE dispatch_id=?", row.id).asked_at != null, "the row is marked as asked about");
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /^The OpenCode Go plan is at its limit until .*\. These items wait for it: #1 \(L1, @h1\)\. The user is asked whether to run #1 on another model; don't relaunch it on another model yourself\.$/);
  assert.doesNotMatch(w.posts[0].text, /Relaunch any of them/);
  w.now += 5 * MIN;
  await w.engine.tick();
  await w.engine.dispatchDue();
  assert.equal(asks.length, 1, "the same row in the same episode is not asked again");
});

test("a row on another provider's limit, or one the box decided not to ask about, never asks and the lead's post is the old one", async (t) => {
  const asks = [];
  const w = world(t, { askPinnedLimit: async (a) => { asks.push(a); return { asked: false, why: "no other model can run the work" }; } });
  w.limits.set("h1", CODEX);
  const a = await itemIn(w, P, "On Codex");
  await label(w, P, a);
  await w.engine.dispatchDue();
  assert.equal(asks.length, 0, "a Codex limit behaves as before");
  w.limits.set("h1", GO_LIMIT);
  const b = await itemIn(w, P2, "On Go, nowhere else to go");
  await label(w, P2, b);
  await w.engine.dispatchDue();
  assert.equal(asks.length, 2, "now on Go's limit: both rows of the handler are looked at, and the box answers that it asks about neither");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_pin_ask").n, 0, "nothing was asked, so nothing is marked");
  assert.match(w.posts.find((p) => p.project === P2).text, /Relaunch any of them on another agent or model if they shouldn't wait\.$/);
});

test("a task that died on Go's limit and was parked asks at the next pass; a failing ask is logged and the row simply waits", async (t) => {
  const asks = [];
  const w = world(t, { limitOfJob: () => GO_LIMIT, askPinnedLimit: async (a) => { asks.push(a); throw new Error("boom"); } });
  const id = await itemIn(w, P, "Builds");
  await label(w, P, id);
  await w.engine.dispatchDue();
  const first = w.launches[0];
  w.now += 10_000;
  await w.engine.jobEnded(endJob(w, first, { status: "failed", error: "OpenCode Go usage limit reached (weekly)", jobProgress: { usage: { tokens: 0 } } }));
  assert.equal(w.engine.dispatchRows(id)[0].state, "waiting");
  w.limits.set("h1", GO_LIMIT); // (the refusal is on record by now)
  await w.engine.tick();
  assert.equal(asks.length, 1);
  assert.ok(w.warnings.some((m) => /couldn't ask about the plan limit of #1: boom/.test(m)));
  assert.equal(w.engine.dispatchRows(id)[0].state, "waiting");
  assert.equal(w.launches.length, 1, "nothing was launched on any model");
});

test("launchOn: a limit-parked row leaves the book and launches once, now, on the model the user chose; its next launch is the handler's own again", async (t) => {
  const w = world(t, { askPinnedLimit: async () => ({ asked: true }) });
  w.limits.set("h1", GO_LIMIT);
  const id = await itemIn(w, P, "Plan the page");
  await label(w, P, id);
  await w.engine.dispatchDue();
  const row = w.engine.dispatchRows(id)[0];
  assert.equal(w.engine.limitWorkState(row.id), "stopped");
  assert.deepEqual(w.engine.launchOn(row.id, "anthropic/claude-sonnet-5-5"), { ok: true });
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_limit").n, 0, "off the book");
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1, "launched now, while the plan is still at its limit");
  assert.equal(w.launches[0].model, "anthropic/claude-sonnet-5-5");
  assert.equal(w.launches[0].handler, "h1");
  assert.equal(w.launches[0].ids.jobId, row.job_id, "the row's own task");
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_pin_ask").n, 0, "the chosen model was used by this launch only");
  // the reset comes: the row is not launched a second time
  w.limits.clear();
  w.now = RESETS + LIMIT_JITTER_MAX_MS;
  await w.engine.tick();
  await w.engine.dispatchDue();
  assert.equal(w.launches.length, 1);
  assert.equal(w.engine.limitWorkState(row.id), "moved-on");
  // the agent's next new task is spec'd with no model of its own: the handler's setting decides
  const next = await itemIn(w, P, "Next task");
  await label(w, P, next);
  await w.engine.dispatchDue();
  assert.equal(w.launches.at(-1).model, undefined);
});

test("launchOn: a row that isn't waiting on the limit any more, or doesn't exist, refuses and launches nothing", async (t) => {
  const w = world(t, { askPinnedLimit: async () => ({ asked: true }) });
  const id = await itemIn(w, P, "Starts at once");
  await label(w, P, id);
  await w.engine.dispatchDue(); // no limit on record: launched
  const row = w.engine.dispatchRows(id)[0];
  assert.deepEqual(w.engine.launchOn(row.id, "anthropic/claude-sonnet-5-5"), { ok: false, state: "moved-on" });
  assert.deepEqual(w.engine.launchOn("dsp_nothing", "anthropic/claude-sonnet-5-5"), { ok: false, state: "gone" });
  assert.equal(w.launches.length, 1);
  assert.equal(sql(w, "SELECT COUNT(*) AS n FROM tracker_pin_ask").n, 0);
});

test("a row parked on Go's limit before this build (no question yet) gets its question on the first pass after the upgrade, with no other step", async (t) => {
  const asks = [];
  const w = world(t, { askPinnedLimit: async (a) => { asks.push(a.work.id); return { asked: true }; } });
  w.limits.set("h1", GO_LIMIT);
  const id = await itemIn(w, P, "Parked long ago");
  await label(w, P, id);
  await w.engine.dispatchDue();
  const rowId = w.engine.dispatchRows(id)[0].id;
  assert.deepEqual(asks, [rowId]);
  // a restart: a new engine over the same store, the limit fact read again; the row is still parked and is asked about once more (the store dedupes)
  exec(w, "DELETE FROM tracker_pin_ask");
  const again = w.make();
  t.after(() => { again.engine.stop(); again.store.close(); });
  await again.engine.dispatchDue();
  assert.deepEqual(asks, [rowId, rowId]);
});
