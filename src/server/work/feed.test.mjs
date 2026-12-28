// The project feed (spec 2026-12-18-work-modes-backend.md §3, §3.4; acceptance A3.1, A3.4, A3.5): work:project, work:activity, work:item on a real
// request store. Times are fixed; every expected value is worked out here from the fixture, never read back from the code's own output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { statePath } from "../../shared/paths.mjs";
import { feedFixture, T, MIN, HOUR, DAY, P } from "./feedFixture.mjs";
import { input } from "./artifactFixture.mjs";
import { WorkError, ACTIVITY_WINDOW_MS } from "./feed.mjs";
import { createBoxWorkFeed } from "./feedWiring.mjs";
import { createBoxHandedActions } from "./handedWiring.mjs";
import { createWorkVersions } from "./versions.mjs";

const you = { kind: "you", id: "user" };
const withFixture = (fn) => async () => { const w = feedFixture(); try { await fn(w); } finally { w.close(); } };

// ------------------------------------------------------------------------------------------------------------------------------------------- Now
test("A3.1 Now: two running runs on one item make ONE row with runs: 2; a queued run is not Now; the line is read from memory on every call", withFixture(async (w) => {
  const a = w.item({ number: 1, title: "Alpha", state: "active" });
  const b = w.item({ number: 2, title: "Beta", state: "active" });
  w.run({ job: "j1", item: a.id, model: "anthropic/sonnet", startedAt: T - 2 * HOUR, session: "ses_1" });
  w.run({ job: "j2", item: a.id, agent: "reviewer", agentName: "Reviewer", model: "openai/gpt", startedAt: T - 1 * HOUR });
  w.run({ job: "j3", item: b.id, startedAt: T - 3 * HOUR, session: "ses_3" });
  w.run({ job: "jq", item: b.id, status: "queued" });
  w.openLabel(a.id, "Build");
  const lines = { j1: "Reading the tests", j3: null };
  const feed = w.feed({ liveLine: (id) => lines[id] ?? null });
  const r = await feed.project({ project: P });
  assert.deepEqual(r.now.map((x) => [x.number, x.runs, x.jobId, x.agent, x.model, x.line, x.step, x.startedAt, x.sessionId]), [
    [2, 1, "j3", "dev", null, null, null, T - 3 * HOUR, "ses_3"], // the run that has gone longest speaks for the row; model null = Auto
    [1, 2, "j1", "dev", "anthropic/sonnet", "Reading the tests", "Build", T - 2 * HOUR, "ses_1"],
  ]);
  const before = w.queries.length;
  lines.j1 = "Running the tests";
  const again = await feed.project({ project: P });
  assert.equal(again.now[1].line, "Running the tests", "the line moves with no store write");
  assert.equal(w.queries.length, before, "and is read with no query");
}));

// ------------------------------------------------------------------------------------------------------------------------------------------- Next
test("A3.1 Next comes in the order queued, waits, scheduled; waits are folded one row per provider or kind with this project's count; open items with no step are not in it", withFixture(async (w) => {
  const q = w.item({ number: 1, title: "Queued run item", state: "active" });
  w.run({ job: "jq", item: q.id, status: "queued", agent: "dev", model: "openai/requested" });
  const d1 = w.item({ number: 2, title: "Waiting to launch", state: "active" });
  w.waiting({ item: d1.id, handler: "dev" });
  for (const [i, resetsAt] of [[3, T + 3 * DAY], [4, T + 2 * DAY], [5, T + 4 * DAY]]) w.waiting({ item: w.item({ number: i, state: "active" }).id, wait: "limit", limit: { provider: "openai", label: "Codex", resetsAt } });
  w.waiting({ item: w.item({ number: 6, state: "active" }).id, wait: "budget" });
  for (const i of [7, 8]) w.waiting({ item: w.item({ number: i, state: "active" }).id, wait: "slots" });
  const d2 = w.item({ number: 9, title: "Waiting for another reason", state: "active" });
  w.waiting({ item: d2.id, handler: "reviewer", wait: "other" });
  for (const [n, priority] of [[10, "low"], [11, "urgent"], [12, null], [13, "normal"]]) { // no step label, nothing scheduled to launch them
    const it = w.item({ number: n, title: `Open ${n}`, priority });
    w.event({ item: it.id, kind: "created", at: T - n * MIN });
  }
  w.item({ number: 14, title: "Later", priority: "urgent", notBefore: T + DAY });
  // another project's waits and runs are not counted here
  w.waiting({ item: w.item({ number: 15, project: "other", state: "active" }).id, wait: "slots" });
  const feed = w.feed({
    scheduled: async () => [{ project: P, id: "r2", name: "Nightly checks", nextAt: T + 8 * HOUR }, { project: P, id: "r1", name: "Morning look", nextAt: T + 2 * HOUR }, { project: "other", id: "r3", name: "Not mine", nextAt: T + HOUR }, { project: P, id: "r4", name: "Paused", nextAt: null }],
    agentModels: async () => ({ dev: "anthropic/configured", reviewer: null }),
  });
  const { next } = await feed.project({ project: P });
  assert.deepEqual(next, [
    { kind: "queued", queuedFor: "slot", itemId: q.id, number: 1, title: "Queued run item", agent: "dev", model: "openai/requested" }, // a run that exists and has no slot; the record's requested model wins
    { kind: "queued", queuedFor: "start", itemId: d1.id, number: 2, title: "Waiting to launch", agent: "dev", model: "anthropic/configured" }, // the tracker will start its step; else the agent's configured model
    { kind: "queued", queuedFor: "start", itemId: d2.id, number: 9, title: "Waiting for another reason", agent: "reviewer", model: null }, // else null = Auto; an `other` wait is not folded
    { kind: "wait", waitKind: "plan", scope: "project", project: P, title: null, provider: "Codex", count: 3, at: T + 2 * DAY }, // one row; until the earliest reset
    { kind: "wait", waitKind: "budget", scope: "project", project: P, title: null, count: 1 },
    { kind: "wait", waitKind: "slots", scope: "project", project: P, title: null, count: 2 }, // this project's two, not the box's three
    { kind: "scheduled", title: "Morning look", at: T + 2 * HOUR },
    { kind: "scheduled", title: "Nightly checks", at: T + 8 * HOUR },
  ]);
  assert.equal(next.some((r) => r.kind === "open"), false);
  // the open items are still readable: in the activity feed (created) and in the task panel
  const created = (await feed.activity({ project: P, limit: 100 })).rows.filter((r) => r.kind === "created");
  assert.deepEqual(created.map((r) => r.number), [10, 11, 12, 13].sort((a, b) => a - b), "newest first: #10 was created last");
  assert.equal((await feed.item({ project: P, item: 11 })).item.title, "Open 11");
}));

test("an item that is running is never also queued or waiting in Next (#235 twice), whatever its other rows say", withFixture(async (w) => {
  const both = w.item({ number: 235, title: "Running and waiting", state: "active" });
  w.run({ job: "go", item: both.id, status: "running", startedAt: T - HOUR });
  w.run({ job: "second", item: both.id, status: "queued", agent: "dev" }); // a second run of the same item waits for a slot
  w.waiting({ item: both.id, handler: "reviewer" }); // and its next step is waiting to start
  const slot = w.item({ number: 236, title: "Waits for a slot", state: "active" });
  w.waiting({ item: slot.id, wait: "slots" });
  const running = w.item({ number: 237, title: "Running with a wait", state: "active" });
  w.run({ job: "go2", item: running.id, status: "running", startedAt: T - HOUR });
  w.waiting({ item: running.id, wait: "slots" });
  const r = await w.feed().project({ project: P });
  assert.deepEqual(r.now.map((x) => x.number).sort(), [235, 237]);
  assert.deepEqual(r.next, [{ kind: "wait", waitKind: "slots", scope: "project", project: P, title: null, count: 1 }], "only #236 waits: the running items are in Now alone");
}));

test("a queued run and its item's waiting dispatch are one row, and an item with only a queued run is listed once", withFixture(async (w) => {
  const it = w.item({ number: 5, title: "Queued twice over", state: "active" });
  w.run({ job: "q", item: it.id, status: "queued", agent: "dev" });
  w.waiting({ item: it.id });
  const { next } = await w.feed().project({ project: P });
  assert.deepEqual(next.map((r) => [r.kind, r.queuedFor, r.number]), [["queued", "slot", 5]]);
}));

test("Next is at most 12 rows, queued first", withFixture(async (w) => {
  for (let i = 1; i <= 7; i++) w.item({ number: i, title: `Open ${i}`, priority: "normal" });
  for (let i = 30; i < 45; i++) w.waiting({ item: w.item({ number: i, state: "active" }).id });
  const { next } = await w.feed({ scheduled: async () => [{ project: P, id: "r", name: "Nightly", nextAt: T + HOUR }] }).project({ project: P });
  assert.equal(next.length, 12);
  assert.ok(next.every((r) => r.kind === "queued"), "the 15 waiting launches fill the cap; the routine and the open items come after");
}));

// ------------------------------------------------------------------------------------------------------------------------------------------- Earlier
function earlierFixture(w) {
  const mk = (number, title, state = "done") => w.item({ number, title, state });
  const s = [1, 2, 3, 4, 5].map((i) => mk(i, `Shipped ${i}`));
  s.forEach((it, i) => w.event({ item: it.id, kind: "shipped", at: T - (i + 1) * HOUR })); // 1h, 2h, 3h, 4h, 5h ago
  w.event({ item: mk(6, "Shipped before the look").id, kind: "shipped", at: T - 7 * HOUR });
  w.event({ item: w.item({ number: 7, title: "Other project", state: "done", project: "other" }).id, kind: "shipped", at: T - HOUR });
  const d = mk(8, "Decided");
  w.event({ item: d.id, kind: "answered", at: T - 30 * MIN, actor: you, data: { by: "you", choice: "Go" } });
  w.event({ item: d.id, kind: "answered", at: T - 40 * MIN, actor: you, data: { by: "you", answer: "Not now" } });
  w.event({ item: d.id, kind: "answered", at: T - 50 * MIN, actor: { kind: "system", id: "sorter" }, data: { by: "sorter" } }); // not a decision of yours
  const rt = w.item({ number: 9, title: "Nightly checks", state: "open" });
  w.run({ job: "chk1", item: rt.id, kind: "routine", status: "done", agent: "x", startedAt: T - 2 * HOUR, createdAt: T - 2 * HOUR, endedAt: T - 90 * MIN });
  w.run({ job: "task1", item: rt.id, kind: "task", status: "done", startedAt: T - 2 * HOUR, createdAt: T - 2 * HOUR, endedAt: T - 80 * MIN }); // a task, not a check
  const f1 = w.item({ number: 10, title: "Failed then passed", state: "active" });
  w.run({ job: "f1a", item: f1.id, status: "failed", createdAt: T - 5 * HOUR, endedAt: T - 3 * HOUR, endReason: "stalled" });
  w.run({ job: "f1b", item: f1.id, status: "done", createdAt: T - 2 * HOUR, endedAt: T - HOUR });
  const f2 = w.item({ number: 11, title: "Failed and left", state: "active" });
  w.run({ job: "f2a", item: f2.id, status: "failed", createdAt: T - 6 * HOUR, endedAt: T - 4 * HOUR });
  const f3 = w.item({ number: 12, title: "Passed before it failed", state: "active" });
  w.run({ job: "f3a", item: f3.id, status: "failed", createdAt: T - 5 * HOUR, endedAt: T - 2 * HOUR });
  w.run({ job: "f3b", item: f3.id, status: "done", createdAt: T - 4 * HOUR, endedAt: T - 3 * HOUR }); // began before the failure ended: not a later run
  return s;
}

test("A3.1 Earlier counts per the template: your answers only, routine runs that ended well, failures, and 'then passed' only when a LATER run of the same item succeeded", withFixture(async (w) => {
  earlierFixture(w);
  const since = T - 6 * HOUR;
  const feed = w.feed({ lastLooked: () => since });
  const { earlier } = await feed.project({ project: P });
  assert.equal(earlier.since, since);
  assert.deepEqual(earlier.counts, { shipped: 5, checks: 1, decisions: 2, failed: 3, failedThenPassed: 1 });
  // the largest kind names up to four of its items, newest first, and says how many more
  assert.deepEqual(earlier.names, { kind: "shipped", more: 1, items: [1, 2, 3, 4].map((i) => ({ itemId: `itm_envie_${i}`, number: i, title: `Shipped ${i}` })) });
  // "Show all N" is exactly the rows the activity read returns for the same window
  const act = await feed.activity({ project: P, after: since, limit: 100 });
  assert.equal(earlier.total, act.rows.length);
  assert.ok(earlier.total > 11, "more than the counted kinds: runs starting and ending, and so on");
}));

test("A3.1 a kind with nothing in it is absent from the counts, and failedThenPassed is absent when no failure passed later", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Only a failure", state: "active" });
  w.run({ job: "f", item: it.id, status: "failed", createdAt: T - 2 * HOUR, endedAt: T - HOUR });
  const { earlier } = await w.feed({ lastLooked: () => T - 3 * HOUR }).project({ project: P });
  assert.deepEqual(earlier.counts, { failed: 1 });
  assert.deepEqual(earlier.names, { kind: "failed", more: 0, items: [{ itemId: it.id, number: 1, title: "Only a failure" }] });
}));

test("Earlier: with recovery on, the line names the largest group other than failures; off, the failures as before", withFixture(async (w) => {
  for (const n of [1, 2]) {
    const it = w.item({ number: n, title: `Failure ${n}`, state: "active" });
    w.run({ job: `f${n}`, item: it.id, status: "failed", createdAt: T - 3 * HOUR, endedAt: T - 2 * HOUR });
  }
  const shipped = w.item({ number: 3, title: "Shipped one", state: "done" });
  w.event({ item: shipped.id, kind: "shipped", at: T - HOUR });
  const earlierWith = async (recovery) => (await w.feed({ lastLooked: () => T - 4 * HOUR, recovery }).project({ project: P })).earlier;
  assert.equal((await earlierWith(null)).names.kind, "failed");
  const on = await earlierWith({ nowRows: () => [], byItem: () => null });
  assert.deepEqual(on.names, { kind: "shipped", more: 0, items: [{ itemId: shipped.id, number: 3, title: "Shipped one" }] });
  assert.equal(on.counts.failed, 2, "the counts are as they were");
}));

test("Earlier: a failure a later run has started again (going, queued, or its item waiting to launch) is counted apart from one that passed or was left; a stopped later run starts nothing", withFixture(async (w) => {
  const failure = (number, endReason = "the run was cut off — opencode stopped before it finished") => {
    const it = w.item({ number, title: `Failure ${number}`, state: "active" });
    w.run({ job: `f${number}`, item: it.id, status: "failed", createdAt: T - 5 * HOUR, endedAt: T - 3 * HOUR, endReason });
    return it;
  };
  w.run({ job: "again-running", item: failure(1).id, status: "running", createdAt: T - 2 * HOUR });
  w.run({ job: "again-queued", item: failure(2).id, status: "queued", createdAt: T - 2 * HOUR });
  w.waiting({ item: failure(3).id });
  const passed = failure(4);
  w.run({ job: "again-queued-4", item: passed.id, status: "queued", createdAt: T - 2 * HOUR });
  w.run({ job: "then-done-4", item: passed.id, status: "done", createdAt: T - 2 * HOUR, endedAt: T - HOUR });
  failure(5); // nothing since
  w.run({ job: "stopped-6", item: failure(6).id, status: "stopped", createdAt: T - 2 * HOUR, endedAt: T - HOUR });
  const { earlier } = await w.feed({ lastLooked: () => T - 6 * HOUR }).project({ project: P });
  assert.deepEqual(earlier.counts, { failed: 6, failedThenPassed: 1, failedRetried: 3 });
}));

test("a failed run's row says how long it went, and the task's result keeps its raw end reason, unless an agent's report speaks for it", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Too long", state: "done" });
  w.run({ job: "slow", item: it.id, status: "failed", createdAt: T - 6 * HOUR, startedAt: T - 6 * HOUR, endedAt: T - 2 * HOUR, endReason: "time-limit" });
  w.run({ job: "fine", item: it.id, status: "done", kind: "task", createdAt: T - 6 * HOUR, startedAt: T - 6 * HOUR, endedAt: T - 5 * HOUR });
  const feed = w.feed();
  const rows = (await feed.activity({ project: P, limit: 100 })).rows.filter((r) => r.kind === "run-ended");
  assert.deepEqual(rows.map((r) => [r.jobId, r.status, r.text, r.durationMs]), [["slow", "failed", "time-limit", 4 * HOUR], ["fine", "done", undefined, undefined]]);
  const panel = await feed.item({ item: it.id });
  assert.deepEqual(panel.history.filter((h) => h.kind === "run-ended").map((h) => [h.status, h.durationMs]), [["failed", 4 * HOUR], ["done", undefined]]);
  assert.deepEqual(panel.result, { status: "failed", at: T - 2 * HOUR, text: "time-limit", endReason: "time-limit", durationMs: 4 * HOUR });
  w.event({ item: it.id, kind: "handler-report", at: T - 2 * HOUR - MIN, data: { note: "Stopped at the migration" } });
  const reported = await w.feed().item({ item: it.id });
  assert.deepEqual(reported.result, { status: "failed", at: T - 2 * HOUR, text: "Stopped at the migration" }, "the agent's own words are not replaced by the end reason");
}));

test("the task's last result is also read whole, for a reader that has to check it before cutting it", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Long report", state: "open" });
  const feed = w.feed();
  assert.equal(feed.taskResult({ project: P, item: it.id }), null, "no run has ended");
  w.run({ job: "done", item: it.id, status: "done", createdAt: T - 3 * HOUR, startedAt: T - 3 * HOUR, endedAt: T - 2 * HOUR });
  const note = `first line\n${"and more ".repeat(100)}end`;
  w.event({ item: it.id, kind: "handler-report", at: T - 2 * HOUR, data: { note } });
  assert.deepEqual(feed.taskResult({ project: P, item: it.id }), { status: "done", at: T - 2 * HOUR, text: note });
  assert.equal((await feed.item({ item: it.id })).result.text.length, 300, "the panel still cuts it");
}));

test("A3.1 on a tie the largest kind follows the template's order; names say 'N more' from the count", withFixture(async (w) => {
  const a = w.item({ number: 1, title: "A", state: "done" });
  const b = w.item({ number: 2, title: "B", state: "done" });
  w.event({ item: a.id, kind: "shipped", at: T - HOUR });
  w.event({ item: b.id, kind: "answered", at: T - HOUR, actor: you, data: { choice: "x" } });
  const { earlier } = await w.feed({ lastLooked: () => T - 2 * HOUR }).project({ project: P });
  assert.equal(earlier.names.kind, "shipped");
}));

test("A3.1 the boundary is the last look, at most 7 days back, else 24 hours; with nothing since, Earlier is null", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "S", state: "done" });
  w.event({ item: it.id, kind: "shipped", at: T - 23 * HOUR });
  const older = w.item({ number: 2, title: "Old", state: "done" });
  w.event({ item: older.id, kind: "shipped", at: T - 25 * HOUR });
  const ancient = w.item({ number: 3, title: "Ancient", state: "done" });
  w.event({ item: ancient.id, kind: "shipped", at: T - 8 * DAY });
  const feed = (mark) => w.feed({ lastLooked: () => mark });
  const never = (await feed(null).project({ project: P })).earlier;
  assert.deepEqual([never.since, never.counts], [T - DAY, { shipped: 1 }], "never looked: the last 24 hours");
  const long = (await feed(T - 30 * DAY).project({ project: P })).earlier;
  assert.deepEqual([long.since, long.counts], [T - 7 * DAY, { shipped: 2 }], "a look a month ago: at most 7 days back");
  assert.equal((await feed(T - MIN).project({ project: P })).earlier, null, "nothing since the last look: the row is not drawn");
  assert.equal((await feed(T - 2 * HOUR).project({ project: P })).lastLookedAt, T - 2 * HOUR);
}));

test("Earlier's 'and N more' counts tasks, not runs or events: one task that failed three times is one task", withFixture(async (w) => {
  const since = T - 6 * HOUR;
  // a single task failing three times
  const one = w.item({ number: 1, title: "Flaky build", state: "active" });
  for (let i = 0; i < 3; i++) w.run({ item: one.id, status: "failed", createdAt: T - (5 - i) * HOUR, endedAt: T - (5 - i) * HOUR + MIN });
  const alone = (await w.feed({ lastLooked: () => since }).project({ project: P })).earlier;
  assert.deepEqual(alone.counts, { failed: 3 }, "three failed runs");
  assert.deepEqual(alone.names, { kind: "failed", more: 0, items: [{ itemId: one.id, number: 1, title: "Flaky build" }] }, "one task: nothing more to say");
  // five tasks fail, the first of them three times: 7 runs, 5 tasks, 4 named
  for (let i = 2; i <= 5; i++) { const t = w.item({ number: i, title: `Task ${i}`, state: "active" }); w.run({ item: t.id, status: "failed", createdAt: T - HOUR, endedAt: T - 30 * MIN + i }); }
  const five = (await w.feed({ lastLooked: () => since }).project({ project: P })).earlier;
  assert.equal(five.counts.failed, 7);
  assert.deepEqual([five.names.items.length, five.names.more], [4, 1], "5 tasks, 4 named, 1 more (not 7 - 4)");
}));

test("Earlier's 'and N more' counts tasks for shipped too: two landings of one task are one task", withFixture(async (w) => {
  const since = T - 6 * HOUR;
  const tasks = [1, 2, 3, 4, 5].map((i) => w.item({ number: i, title: `Shipped ${i}`, state: "done" }));
  tasks.forEach((it, i) => w.event({ item: it.id, kind: "shipped", at: T - (i + 1) * HOUR }));
  w.event({ item: tasks[4].id, kind: "shipped", at: T - 30 * MIN }); // the fifth task lands twice
  const { earlier } = await w.feed({ lastLooked: () => since }).project({ project: P });
  assert.equal(earlier.counts.shipped, 6, "six landings");
  assert.deepEqual([earlier.names.items.length, earlier.names.more], [4, 1], "five tasks: four named, one more");
}));

test("status and facts come from W3's seam when it is wired, and are null until then", withFixture(async (w) => {
  const bare = await w.feed().project({ project: P });
  assert.deepEqual([bare.status, bare.facts, bare.lastLookedAt], [null, null, null]);
  const block = { status: { state: "quiet", rule: [] }, facts: { running: 0 } };
  const wired = await w.feed({ statusBlock: async (slug) => (slug === P ? block : null) }).project({ project: P });
  assert.deepEqual([wired.status, wired.facts], [block.status, block.facts]);
}));

// ------------------------------------------------------------------------------------------------------------------------------------------- the model per row (§3.4)
test("A3.4 every row with a run carries its model in the five cases of §3.4, from the tables alone (the job record is gone: no job reader is even given)", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Work", state: "active" });
  const rt = w.item({ number: 2, title: "A check", state: "open" });
  // 1. running (Now): the model the round runs on
  w.run({ job: "run", item: it.id, model: "anthropic/running", startedAt: T - HOUR });
  // 2. ended (history): the model it ran on
  w.run({ job: "ended", item: it.id, status: "done", model: "openai/ended", createdAt: T - 3 * HOUR, endedAt: T - 2 * HOUR });
  // 3. queued (Next): the record's requested model, else the agent's configured model, else Auto
  const asked = w.item({ number: 5, title: "Queued with a model", state: "active" });
  w.run({ job: "queued", item: asked.id, status: "queued", model: "google/requested", agent: "dev", createdAt: T - 30 * MIN });
  const bare = w.item({ number: 3, title: "No model", state: "active" });
  w.run({ job: "queued2", item: bare.id, status: "queued", model: null, agent: "agent-dev", createdAt: T - 20 * MIN }); // a launched run names its agent by the opencode key
  const none = w.item({ number: 4, title: "Nobody configured", state: "active" });
  w.run({ job: "queued3", item: none.id, status: "queued", model: null, agent: "stranger", createdAt: T - 10 * MIN });
  // 4. a routine run
  w.run({ job: "routine", item: rt.id, kind: "routine", status: "done", model: "xai/routine", createdAt: T - 4 * HOUR, endedAt: T - 3 * HOUR - 30 * MIN });
  // 5. an artifact: the producing run's model
  w.fx.book.record(input({ itemId: it.id, model: "mistral/artifact", agent: "dev", agentName: "Dev", createdAt: T - 90 * MIN, forUser: false }));
  const feed = w.feed({ liveLine: () => null, agentModels: async () => ({ dev: "anthropic/configured" }), lastLooked: () => T - 6 * HOUR });
  const r = await feed.project({ project: P });
  assert.equal(r.now[0].model, "anthropic/running");
  assert.deepEqual(r.next.filter((x) => x.kind === "queued").map((x) => [x.number, x.model]), [[5, "google/requested"], [3, "anthropic/configured"], [4, null]]);
  const rows = (await feed.activity({ project: P, limit: 100 })).rows;
  const modelOf = (kind, pick) => rows.find((x) => x.kind === kind && pick(x))?.model;
  assert.equal(modelOf("run-ended", (x) => x.number === 1), "openai/ended");
  assert.equal(modelOf("run-ended", (x) => x.number === 2), "xai/routine");
  assert.equal(modelOf("artifact", () => true), "mistral/artifact");
  const panel = await feed.item({ item: it.id });
  assert.deepEqual(panel.history.filter((h) => h.kind === "run-ended").map((h) => h.model), ["openai/ended"]);
  assert.equal(panel.now.model, "anthropic/running");
  assert.equal(panel.artifacts[0].model, "mistral/artifact");
}));

test("a run Auto routed carries the model that ran and an auto flag in Now, the activity feed and the task panel; a named model has no flag", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Work", state: "active" });
  w.run({ job: "auto-live", item: it.id, model: "anthropic/claude-sonnet-5-5", autoRouted: 1, startedAt: T - HOUR });
  w.run({ job: "auto-done", item: it.id, status: "done", model: "openai/gpt-6-sol", autoRouted: 1, createdAt: T - 4 * HOUR, endedAt: T - 3 * HOUR });
  w.run({ job: "named", item: it.id, status: "done", model: "openai/gpt-6-luna", autoRouted: 0, createdAt: T - 6 * HOUR, endedAt: T - 5 * HOUR });
  w.run({ job: "unknown", item: it.id, status: "done", model: null, autoRouted: 1, createdAt: T - 8 * HOUR, endedAt: T - 7 * HOUR });
  const feed = w.feed();
  const r = await feed.project({ project: P });
  assert.deepEqual([r.now[0].model, r.now[0].auto], ["anthropic/claude-sonnet-5-5", true]);
  const rows = (await feed.activity({ project: P, limit: 100 })).rows.filter((x) => x.kind === "run-ended" || x.kind === "run-started");
  const by = (job, kind) => rows.find((x) => x.jobId === job && x.kind === kind);
  assert.deepEqual([by("auto-done", "run-ended").model, by("auto-done", "run-ended").auto, by("auto-live", "run-started").auto], ["openai/gpt-6-sol", true, true]);
  assert.deepEqual([by("named", "run-ended").model, "auto" in by("named", "run-ended")], ["openai/gpt-6-luna", false]);
  assert.deepEqual([by("unknown", "run-ended").model, by("unknown", "run-ended").auto], [undefined, true], "no model recorded: the client says Auto");
  const panel = await feed.item({ item: it.id });
  const hist = (kind, model) => panel.history.find((h) => h.kind === kind && h.model === model);
  assert.equal(hist("run-ended", "openai/gpt-6-sol").auto, true);
  assert.equal("auto" in hist("run-ended", "openai/gpt-6-luna"), false);
  assert.deepEqual([panel.now.model, panel.now.auto], ["anthropic/claude-sonnet-5-5", true]);
}));

// ------------------------------------------------------------------------------------------------------------------------------------------- the activity page
/** one row of every source, with times that collide on purpose (equal times across sources, and within one source) */
function everySource(w) {
  const it = w.item({ number: 1, title: "Shared", state: "active" });
  const at = [T - 10 * MIN, T - 20 * MIN, T - 20 * MIN, T - 30 * MIN]; // ties at -20 min
  for (const [i, t] of at.entries()) {
    w.event({ item: it.id, kind: "shipped", at: t });
    w.event({ item: it.id, kind: "answered", at: t, actor: you, data: { choice: `c${i}` } });
    w.event({ item: it.id, kind: "created", at: t });
    w.run({ job: `r${i}`, item: it.id, status: "done", startedAt: t, createdAt: t, endedAt: t });
    w.request({ id: `req_${i}`, at: t });
    w.fx.book.record(input({ itemId: it.id, createdAt: t, forUser: false }));
  }
  return it;
}
const drain = async (feed, args, limit) => {
  const out = [];
  let cursor = null;
  for (let guard = 0; guard < 100; guard++) {
    const page = await feed.activity({ ...args, limit, ...(cursor ? { cursor } : {}) });
    out.push(...page.rows);
    cursor = page.nextCursor;
    if (!cursor) return out;
  }
  throw new Error("the cursor never ended");
};
const idOf = (r) => JSON.stringify(r);

test("A3.5 the cursor is stable: pages join with no duplicate and no gap, ties across and inside sources included", withFixture(async (w) => {
  everySource(w);
  const feed = w.feed();
  const whole = (await feed.activity({ project: P, limit: 100 })).rows;
  assert.equal(whole.length, 4 * 7, "7 rows per time: shipped, answered, created, a run start and end, a request, an artifact");
  assert.deepEqual(whole.map((r) => r.at), [...whole.map((r) => r.at)].sort((a, b) => b - a), "newest first");
  for (const limit of [1, 2, 3, 5, 7, 24]) assert.deepEqual((await drain(w.feed(), { project: P }, limit)).map(idOf), whole.map(idOf), `pages of ${limit}`);
}));

test("A3.5 rows inserted between page reads change nothing after the cursor: the pages still join exactly", withFixture(async (w) => {
  const it = everySource(w);
  const whole = (await w.feed().activity({ project: P, limit: 100 })).rows;
  let feed = w.feed();
  const first = await feed.activity({ project: P, limit: 5 });
  assert.ok(first.nextCursor);
  const [cursorAt] = first.nextCursor.split(":");
  // newer rows, and rows at the cursor's own time that sort BEFORE it (higher source rank): both are above the cursor
  w.clock.now = T + 5 * MIN;
  w.event({ item: it.id, kind: "shipped", at: T + MIN });
  w.request({ id: "req_new", at: T + MIN });
  w.run({ job: "rnew", item: it.id, status: "done", startedAt: T + MIN, createdAt: T + MIN, endedAt: T + MIN });
  w.event({ item: it.id, kind: "created", at: Number(cursorAt) }); // an event at the cursor's time is ranked above any request or artifact there
  feed = w.feed();
  const rest = [];
  let cursor = first.nextCursor;
  while (cursor) { const page = await feed.activity({ project: P, limit: 5, cursor }); rest.push(...page.rows); cursor = page.nextCursor; }
  assert.deepEqual([...first.rows, ...rest].map(idOf), whole.map(idOf), "every original row once, in order, and none of the new ones");
}));

test("A3.5 the window is at most 7 days: older rows are not returned however wide the request, and a cursor stays inside it", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Old and new", state: "done" });
  w.event({ item: it.id, kind: "shipped", at: T - 6 * DAY - 23 * HOUR });
  w.event({ item: it.id, kind: "shipped", at: T - 7 * DAY - HOUR });
  w.event({ item: it.id, kind: "shipped", at: T - 20 * DAY });
  const feed = w.feed();
  const wide = await feed.activity({ project: P, after: 0, limit: 100 });
  assert.deepEqual(wide.rows.map((r) => r.at), [T - 6 * DAY - 23 * HOUR]);
  const past = await feed.activity({ project: P, after: T - 30 * DAY, before: T - DAY, limit: 100 }); // a window of 29 days is cut to its newest 7
  assert.deepEqual(past.rows.map((r) => r.at), [T - 6 * DAY - 23 * HOUR, T - 7 * DAY - HOUR], "[T-8d, T-1d]: the 7 days before `before`; the row of 20 days ago is outside");
  assert.equal(ACTIVITY_WINDOW_MS, 7 * DAY);
}));

test("work:activity says what each source is: kinds, item, agent, model, status, a clipped line; the busy kinds and housekeeping are not rows", withFixture(async (w) => {
  const it = w.item({ number: 7, title: "The panel", state: "active" });
  const long = "x".repeat(300);
  w.event({ item: it.id, kind: "created", at: T - 9 * HOUR });
  w.event({ item: it.id, kind: "label-added", at: T - 8 * HOUR, data: { label: "L1" } });
  w.event({ item: it.id, kind: "work-started", at: T - 8 * HOUR });
  w.run({ job: "ok", item: it.id, status: "done", agent: "dev", agentName: "Dev", model: "m/ok", createdAt: T - 7 * HOUR, endedAt: T - 6 * HOUR });
  w.run({ job: "bad", item: it.id, status: "failed", agent: "dev", agentName: "Dev", model: "m/bad", createdAt: T - 5 * HOUR, endedAt: T - 4 * HOUR, endReason: long });
  w.run({ job: "gone", item: it.id, status: "lost", createdAt: T - 3 * HOUR, endedAt: T - 2 * HOUR });
  w.run({ job: "chk", item: it.id, kind: "routine", status: "done", createdAt: T - 90 * MIN, endedAt: T - 80 * MIN });
  w.event({ item: it.id, kind: "held", at: T - 3 * HOUR, data: { reason: "scope", text: "Should it also do Y?", since: 1 } });
  w.event({ item: it.id, kind: "held", at: T - 3 * HOUR - MIN, data: { reason: "stuck", text: "bookkeeping", since: 1 } }); // the lead's, not a question to you
  w.event({ item: it.id, kind: "held", at: T - 3 * HOUR - 2 * MIN, data: { reason: "scope", text: "being checked", since: 1, settle: { pending: true } } });
  w.event({ item: it.id, kind: "answered", at: T - 2 * HOUR - 30 * MIN, actor: you, data: { by: "you", choice: "Yes, do Y" } });
  w.event({ item: it.id, kind: "state-set", at: T - 20 * MIN, data: { state: "dropped", reason: "merged into #3" } });
  w.event({ item: it.id, kind: "state-set", at: T - 25 * MIN, data: { state: "open", reason: "nothing running" } }); // housekeeping flip
  const done = w.item({ number: 8, title: "Landed", state: "done" });
  w.event({ item: done.id, kind: "shipped", at: T - 15 * MIN });
  w.event({ item: done.id, kind: "state-set", at: T - 15 * MIN, data: { state: "done" } }); // written back to back with `shipped`: one line, not two
  w.request({ id: "req_1", title: "Can we log it in posthog?", at: T - 10 * HOUR });
  const old = w.fx.book.record(input({ itemId: it.id, createdAt: T - 100 * MIN, title: "old.txt", forUser: false, versionKey: "v:1" })).row;
  const art = w.fx.book.record(input({ itemId: it.id, createdAt: T - 50 * MIN, title: "new.txt", forUser: false, versionKey: "v:1", agent: "dev", agentName: "Dev", model: "m/art" })).row;
  const rows = (await w.feed().activity({ project: P, limit: 100 })).rows;
  const slim = rows.map(({ at, ...r }) => [at, r]);
  const task = { runKind: "task", itemId: it.id, number: 7, title: "The panel", agent: "dev", agentName: "Dev" };
  assert.deepEqual(slim, [
    [T - 15 * MIN, { kind: "shipped", itemId: done.id, number: 8, title: "Landed" }],
    [T - 20 * MIN, { kind: "closed", itemId: it.id, number: 7, title: "The panel", status: "stopped", text: "merged into #3" }],
    [T - 50 * MIN, { kind: "artifact", itemId: it.id, number: 7, title: "new.txt", artifactId: art.id, agent: "dev", agentName: "Dev", model: "m/art" }],
    [T - 80 * MIN, { kind: "run-ended", ...task, runKind: "routine", jobId: "chk", status: "done" }],
    [T - 90 * MIN, { kind: "run-started", ...task, runKind: "routine", jobId: "chk" }],
    [T - 2 * HOUR, { kind: "run-ended", ...task, jobId: "gone", status: "stopped" }], // lost: shown as stopped
    [T - 2 * HOUR - 30 * MIN, { kind: "answered", itemId: it.id, number: 7, title: "The panel", text: "Yes, do Y" }],
    [T - 3 * HOUR, { kind: "asked", itemId: it.id, number: 7, title: "The panel", text: "Should it also do Y?" }], // (the lead's hold and the one being checked are not asked of you)
    [T - 3 * HOUR, { kind: "run-started", ...task, jobId: "gone" }],
    [T - 4 * HOUR, { kind: "run-ended", ...task, jobId: "bad", model: "m/bad", status: "failed", durationMs: HOUR, text: `${"x".repeat(139)}…` }],
    [T - 5 * HOUR, { kind: "run-started", ...task, jobId: "bad", model: "m/bad" }],
    [T - 6 * HOUR, { kind: "run-ended", ...task, jobId: "ok", model: "m/ok", status: "done" }],
    [T - 7 * HOUR, { kind: "run-started", ...task, jobId: "ok", model: "m/ok" }],
    [T - 9 * HOUR, { kind: "created", itemId: it.id, number: 7, title: "The panel" }],
    [T - 10 * HOUR, { kind: "request", requestId: "req_1", title: "Can we log it in posthog?" }],
  ]);
  assert.notEqual(old.id, art.id);
}));

// ------------------------------------------------------------------------------------------------------------------------------------------- cache and seams
test("every read is cached until the store changes: a second read runs no statement, a write or a minute's age brings a fresh one", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "One", state: "active" });
  w.run({ job: "j", item: it.id });
  const feed = w.feed();
  await feed.project({ project: P });
  await feed.activity({ project: P });
  await feed.item({ item: it.id });
  const cold = w.queries.length;
  assert.ok(cold > 0);
  await feed.project({ project: P });
  await feed.activity({ project: P });
  assert.equal(w.queries.length, cold, "project and activity: from cache, no statement");
  await feed.item({ item: it.id });
  assert.equal(w.queries.length, cold + 1, "the task panel: one lookup of the item itself, then from cache");
  w.h.run("UPDATE item SET title='Renamed' WHERE id=?", it.id);
  const fresh = await feed.project({ project: P });
  assert.ok(w.queries.length > cold + 1);
  assert.equal(fresh.now[0].title, "Renamed");
  const warm = w.queries.length;
  w.clock.now += 61_000;
  await feed.project({ project: P });
  assert.ok(w.queries.length > warm, "a minute old: read again");
}));

test("an open-ended activity page is ONE cache entry however often it is read: it never crowds the project and task entries out", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "One", state: "active" });
  w.run({ job: "j", item: it.id });
  w.event({ item: it.id, kind: "created", at: T - MIN });
  const feed = w.feed();
  await feed.project({ project: P });
  await feed.item({ item: it.id });
  await feed.activity({ project: P });
  const warm = w.queries.length;
  for (let i = 1; i <= 100; i++) { w.clock.now = T + i; await feed.activity({ project: P }); } // the clock moves a millisecond between reads: the page asked for is the same one
  assert.equal(w.queries.length, warm, "a hundred reads, no statement");
  await feed.project({ project: P });
  assert.equal(w.queries.length, warm, "the project entry is still there");
  await feed.item({ item: it.id });
  assert.equal(w.queries.length, warm + 1, "so is the panel's (one lookup of the item itself)");
  // different questions are different entries
  await feed.activity({ project: P, limit: 10 });
  assert.ok(w.queries.length > warm + 1);
}));

test("the routines' next runs and the agents' models are read through their seams at most once a minute, however many projects ask", withFixture(async (w) => {
  const calls = { scheduled: 0, models: 0 };
  const feed = w.feed({ scheduled: async () => { calls.scheduled++; return []; }, agentModels: async () => { calls.models++; return {}; } });
  await Promise.all([feed.project({ project: "a" }), feed.project({ project: "b" }), feed.project({ project: "c" })]);
  assert.deepEqual(calls, { scheduled: 1, models: 1 });
  w.clock.now += 59_000;
  await feed.project({ project: "d" });
  assert.deepEqual(calls, { scheduled: 1, models: 1 });
  w.clock.now += 2_000;
  await feed.project({ project: "e" });
  assert.deepEqual(calls, { scheduled: 2, models: 2 });
}));

test("a seam that fails is an error the caller sees and is not cached", withFixture(async (w) => {
  let fail = true;
  const feed = w.feed({ scheduled: async () => { if (fail) throw new Error("registry down"); return []; } });
  await assert.rejects(feed.project({ project: P }), /registry down/);
  fail = false;
  assert.deepEqual((await feed.project({ project: P })).next, []);
}));

// ------------------------------------------------------------------------------------------------------------------------------------------- the task panel
test("work:item's result prefers the ended run's Result line over the note", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Export", state: "active" });
  w.run({ job: "r1", item: it.id, status: "done", createdAt: T - 2 * HOUR, endedAt: T - HOUR });
  w.event({ item: it.id, kind: "handler-report", at: T - HOUR - MIN, data: { note: "Branch x, commit abc, 4 tests pass" } });
  w.fx.handle.run("UPDATE item_run SET result_text=? WHERE job_id='r1'", "You can now export a report.");
  assert.deepEqual((await w.feed().item({ item: it.id })).result, { status: "done", at: T - HOUR, text: "You can now export a report." });
}));

test("work:item: header pill, started-from, now, result, history (newest first, who and which model), artifacts, runs", withFixture(async (w) => {
  const it = w.item({ number: 7, title: "Add a Report button", state: "active" });
  const reqId = w.request({ id: "req_src", title: "Report button", session: "ses_lead", messageId: "msg_9", at: T - 7 * HOUR });
  w.fx.linkRequest(it.id, reqId);
  w.event({ item: it.id, kind: "created", at: T - 6 * HOUR });
  w.run({ job: "r1", item: it.id, status: "done", agent: "designer", agentName: "Product designer", model: "openai/astra", title: "Design", createdAt: T - 5 * HOUR, endedAt: T - 4 * HOUR });
  w.event({ item: it.id, kind: "handler-report", at: T - 4 * HOUR - 30 * MIN, data: { note: "Spec written and the mockup is ready" } });
  w.event({ item: it.id, kind: "label-added", at: T - 4 * HOUR, data: {} });
  w.event({ item: it.id, kind: "held", at: T - 3 * HOUR, data: { reason: "scope", text: "Which one?", since: 1 } });
  w.event({ item: it.id, kind: "held", at: T - 3 * HOUR - 30 * MIN, data: { reason: "stuck", text: "bookkeeping" } });
  w.event({ item: it.id, kind: "answered", at: T - 2 * HOUR, actor: you, data: { choice: "The second" } });
  w.event({ item: it.id, kind: "answered", at: T - 2 * HOUR - 30 * MIN, actor: { kind: "system", id: "sorter" }, data: {} });
  w.run({ job: "r2", item: it.id, status: "running", agent: "dev", agentName: "Dev", model: "anthropic/sonnet", title: "Build", createdAt: T - HOUR, session: "ses_r2" });
  w.openLabel(it.id, "Build");
  w.fx.book.record(input({ itemId: it.id, createdAt: T - 40 * MIN, title: "mock-v1.html", forUser: true, versionKey: "k1" })); // replaced by the next one: not in the panel
  const a1 = w.fx.book.record(input({ itemId: it.id, createdAt: T - 30 * MIN, title: "mock.html", forUser: true, versionKey: "k1" })).row;
  const panel = await w.feed({ liveLine: (id) => (id === "r2" ? "Writing tests" : null) }).item({ item: "#7", project: P });
  assert.deepEqual(panel.item, { id: it.id, number: 7, title: "Add a Report button", state: "active" });
  assert.equal(panel.project, P); // where a failed-task alert leads on the phone
  assert.deepEqual(panel.header, { pill: "running", startedFrom: { requestId: "req_src", sessionId: "ses_lead", messageId: "msg_9" } });
  assert.deepEqual(panel.now, { itemId: it.id, number: 7, title: "Add a Report button", runs: 1, agent: "dev", agentName: "Dev", model: "anthropic/sonnet", startedAt: T - HOUR, line: "Writing tests", step: "Build", jobId: "r2", sessionId: "ses_r2" });
  assert.deepEqual(panel.result, { status: "done", at: T - 4 * HOUR, text: "Spec written and the mockup is ready" });
  assert.deepEqual(panel.history, [
    { at: T - HOUR, kind: "run-started", agent: "dev", agentName: "Dev", model: "anthropic/sonnet", text: "Build" },
    { at: T - 2 * HOUR, kind: "answered", text: "The second" },
    { at: T - 3 * HOUR, kind: "asked", text: "Which one?" },
    { at: T - 4 * HOUR, kind: "run-ended", agent: "designer", agentName: "Product designer", model: "openai/astra", status: "done" },
    { at: T - 4 * HOUR - 30 * MIN, kind: "report", text: "Spec written and the mockup is ready" },
    { at: T - 5 * HOUR, kind: "run-started", agent: "designer", agentName: "Product designer", model: "openai/astra", text: "Design" },
    { at: T - 6 * HOUR, kind: "created" },
  ]);
  assert.deepEqual(panel.artifacts.map((a) => a.id), [a1.id]);
  assert.deepEqual(panel.runs, [{ jobId: "r2", sessionId: "ses_r2", status: "running", live: true }, { jobId: "r1", sessionId: "ses_r1", status: "done", live: false }]);
}));

test("work:item shows one landing once: a done state-set right after shipped is skipped, the same rule as the activity feed; one further away is shown", withFixture(async (w) => {
  const landed = w.item({ number: 1, title: "Landed", state: "done" });
  w.event({ item: landed.id, kind: "created", at: T - 5 * HOUR });
  w.event({ item: landed.id, kind: "shipped", at: T - HOUR });
  w.event({ item: landed.id, kind: "state-set", at: T - HOUR, data: { state: "done" } }); // written back to back with `shipped`
  const later = w.item({ number: 2, title: "Closed later", state: "done" });
  w.event({ item: later.id, kind: "shipped", at: T - 4 * HOUR });
  w.event({ item: later.id, kind: "handler-report", at: T - 3 * HOUR, data: { note: "a" } });
  w.event({ item: later.id, kind: "handler-report", at: T - 2 * HOUR - 30 * MIN, data: { note: "b" } });
  w.event({ item: later.id, kind: "state-set", at: T - 2 * HOUR, data: { state: "done", reason: "closed by the lead" } });
  const between = w.item({ number: 3, title: "One event between", state: "done" });
  w.event({ item: between.id, kind: "shipped", at: T - 6 * HOUR });
  w.event({ item: between.id, kind: "handler-report", at: T - 6 * HOUR, data: { note: "c" } });
  w.event({ item: between.id, kind: "state-set", at: T - 6 * HOUR, data: { state: "done" } }); // two sequence numbers after `shipped`: still its closing half
  const feed = w.feed();
  assert.deepEqual((await feed.item({ item: between.id })).history.map((h) => h.kind), ["report", "shipped"]);
  assert.deepEqual((await feed.item({ item: landed.id })).history.map((h) => h.kind), ["shipped", "created"]);
  assert.deepEqual((await feed.item({ item: later.id })).history.map((h) => h.kind), ["closed", "report", "report", "shipped"], "three events apart: a closing of its own");
  // the activity feed says the same of the same two tasks
  const rows = (await feed.activity({ project: P, limit: 100 })).rows;
  assert.deepEqual(rows.filter((r) => r.itemId === landed.id).map((r) => r.kind), ["shipped", "created"]);
  assert.deepEqual(rows.filter((r) => r.itemId === later.id).map((r) => r.kind), ["closed", "shipped"]);
}));

test("work:item: the pill follows the facts (closed, a question for you, running, waiting for something outside, next)", withFixture(async (w) => {
  const feed = w.feed();
  const pill = async (item) => (await feed.item({ item: item.id })).header.pill;
  const base = (n, over = {}) => w.item({ number: n, state: "active", ...over });
  const running = base(1); w.run({ item: running.id });
  const asked = base(2, { held: { reason: "scope", text: "q?", since: 1 } }); w.run({ item: asked.id });
  const leadHold = base(3, { held: { reason: "stuck", text: "b", since: 1 } }); w.run({ item: leadHold.id });
  const queued = base(4); w.run({ item: queued.id, status: "queued" });
  const limited = base(5); w.waiting({ item: limited.id, wait: "limit", limit: { provider: "p", label: "P", resetsAt: T + HOUR } });
  const other = base(6); w.waiting({ item: other.id, wait: "other" });
  const done = base(7, { state: "done" }); w.run({ item: done.id, status: "done", endedAt: T - MIN });
  const dropped = base(8, { state: "dropped" });
  const open = base(9, { state: "open" });
  assert.deepEqual(await Promise.all([running, asked, leadHold, queued, limited, other, done, dropped, open].map(pill)),
    ["running", "needs-you", "running", "waiting", "waiting", "next", "done", "done", "next"]);
}));

test("work:item: history is the newest 50, artifacts the newest 10, runs the newest 20", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Busy", state: "active" });
  for (let i = 0; i < 60; i++) w.event({ item: it.id, kind: "handler-report", at: T - (60 - i) * MIN, data: { note: `report ${i}` } });
  for (let i = 0; i < 12; i++) w.fx.book.record(input({ itemId: it.id, createdAt: T - (12 - i) * MIN, forUser: false }));
  for (let i = 0; i < 25; i++) w.run({ item: it.id, status: "done", createdAt: T - (25 - i) * DAY / 100, endedAt: T - (25 - i) * DAY / 100 + 1 });
  const p = await w.feed().item({ item: it.id });
  assert.equal(p.history.length, 50);
  assert.equal(p.history[0].text, "report 59");
  assert.equal(p.artifacts.length, 10);
  assert.equal(p.runs.length, 20);
}));

test("work:item: an unknown task is a 404 with a sentence; a number needs its project; a task of another project is not found", withFixture(async (w) => {
  const it = w.item({ number: 3, title: "Mine" });
  const feed = w.feed();
  await assert.rejects(feed.item({ item: "itm_nope" }), (e) => e instanceof WorkError && e.rpcStatus === 404 && e.message === "Task not found");
  await assert.rejects(feed.item({ item: "#99", project: P }), (e) => e.rpcStatus === 404);
  await assert.rejects(feed.item({ item: "#3" }), (e) => e.rpcStatus === 400);
  await assert.rejects(feed.item({ item: it.id, project: "other" }), (e) => e.rpcStatus === 404);
  assert.equal((await feed.item({ item: 3, project: P })).item.id, it.id);
  assert.equal((await feed.item({ item: it.id })).item.number, 3);
}));

test("a project slug may carry dots, as the registry's do (W3's rule)", withFixture(async (w) => {
  const it = w.item({ number: 1, title: "Dotted", project: "my.app-1" });
  assert.equal((await w.feed().project({ project: "my.app-1" })).project, "my.app-1");
  assert.equal((await w.feed().item({ item: "#1", project: "my.app-1" })).item.id, it.id);
}));

test("bad input is a 400 with a sentence", withFixture(async (w) => {
  const feed = w.feed();
  for (const bad of [{}, { project: "Not A Slug" }, { project: 4 }]) await assert.rejects(feed.project(bad), (e) => e.rpcStatus === 400);
  for (const bad of [{ project: P, limit: 0 }, { project: P, limit: 101 }, { project: P, limit: 1.5 }, { project: P, cursor: "nope" }, { project: P, cursor: "5:z9" }, { project: P, after: -1 }, { project: P, before: "x" }]) {
    await assert.rejects(feed.activity(bad), (e) => e instanceof WorkError && e.rpcStatus === 400, JSON.stringify(bad));
  }
}));

// ------------------------------------------------------------------------------------------------------------------------------------------- load
test("A9.3 no file of the feed can read a store: no file-system, sqlite or process import, and none of the job store, the routines store, the opencode database or a transcript reader", () => {
  for (const f of ["feed.mjs", "feedSql.mjs", "feedRpc.mjs", "feedWiring.mjs"]) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
    const imports = [...src.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]);
    assert.deepEqual(imports.filter((m) => /delegate|routines|opencodeDb|dbTasks|jsonStore|opencode|^node:(fs|sqlite|child_process)|^(fs|child_process)(\/|$)/.test(m)), [], `${f} imports`);
  }
});

test("A9.3 with the job store, the routines store and the opencode database made unreadable, every read still answers: the feed never opens them", async () => {
  // a DIRECTORY where each file would be: opening it as a file throws at once, so a read that reached any of them would fail this test
  const xdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = statePath("xdg"); // (where opencodeDb.mjs looks for opencode.db: inside the sandbox)
  const trip = [statePath("delegate-jobs.json"), `${statePath("delegate-jobs.json")}.live`, statePath("routines.json"), join(statePath("xdg"), "opencode", "opencode.db")];
  for (const p of trip) mkdirSync(p, { recursive: true });
  const w = feedFixture();
  try {
    const it = w.item({ number: 1, title: "One", state: "active" });
    w.run({ job: "j", item: it.id, startedAt: T - HOUR });
    w.event({ item: it.id, kind: "shipped", at: T - MIN });
    const calls = { scheduled: 0, agents: 0 };
    const feed = createBoxWorkFeed({
      store: w.fx.store, versions: createWorkVersions({ publish: () => {} }), artifacts: w.fx.book, liveLine: () => null,
      scheduledWork: async () => { calls.scheduled++; return { routines: [] }; }, // the routines engine's own list: asked through the one-minute cache, never the file
      projectOfDirectory: async () => null, listAgents: async () => { calls.agents++; return []; }, now: () => T,
    });
    assert.equal((await feed.project({ project: P })).now.length, 1);
    assert.deepEqual((await feed.activity({ project: P })).rows.map((r) => r.kind), ["shipped", "run-started"]);
    assert.equal((await feed.item({ item: it.id })).header.pill, "running");
    assert.equal((await feed.project({ project: "other" })).now.length, 0);
    assert.deepEqual(calls, { scheduled: 1, agents: 1 }, "the only reads outside the request store are the two engine lists, once a minute");
  } finally {
    w.close();
    for (const p of trip) rmSync(p, { recursive: true, force: true });
    if (xdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = xdg;
  }
});

test("A9.3 the production wiring of Resume's verdicts: a screen read touches neither the job store, the opencode session reader, the disk nor git; the box's poller does, and a reader that throws offers less", async () => {
  const w = feedFixture();
  try {
    const it = w.item({ number: 1, title: "One", state: "active" });
    w.run({ job: "jf", item: it.id, status: "failed", createdAt: T - HOUR, startedAt: T - HOUR, endedAt: T - 5 * MIN, endReason: "the run was cut off — opencode stopped before it finished" });
    const record = { id: "jf", origin: "delegate", completionOwner: "manta", status: "failed", launchState: "running", childSessionID: "ses_jf", worktree: "/wt/x", branch: "fix-x", parentSessionID: "ses_chat" };
    const calls = { jobs: 0, session: 0, disk: 0, git: 0 };
    const changed = [];
    const versions = createWorkVersions({ publish: () => {} });
    let broken = false;
    const handed = createBoxHandedActions({
      handle: w.fx.handle, now: () => T, warn: () => {},
      delegate: { loadRecordsStrict: async () => { calls.jobs++; if (broken) throw new Error("job store unreadable"); return [record]; }, continueJob: async () => ({ ok: true }) },
      readSession: async () => { calls.session++; return { state: "found", session: { directory: "/wt/x" } }; },
      pathExists: () => { calls.disk++; return true; }, samePath: (a, b) => a === b, branchOf: async () => { calls.git++; return "fix-x"; },
      delivery: { canRedispatch: () => true, redispatch: async () => ({ ok: true }) },
      touch: (projects) => { changed.push(projects); versions.touch(projects); },
    });
    const feed = createBoxWorkFeed({ store: w.fx.store, versions, artifacts: w.fx.book, liveLine: () => null, scheduledWork: async () => ({ routines: [] }), projectOfDirectory: async () => null, listAgents: async () => [], handed, now: () => T });
    const actions = async () => [(await feed.activity({ project: P })).rows.find((r) => r.jobId === "jf").actions, (await feed.item({ item: it.id })).failure.actions];
    await feed.project({ project: P });
    assert.deepEqual(await actions(), [["run-again", "drop"], ["run-again", "drop"]], "not judged yet: no Resume, and no reader was asked");
    assert.deepEqual(calls, { jobs: 0, session: 0, disk: 0, git: 0 });
    await handed.refresh();
    assert.deepEqual(calls, { jobs: 1, session: 1, disk: 1, git: 1 }, "the poller reads, once per failed run");
    assert.deepEqual(changed, [[P]], "and the project's feed is told");
    assert.deepEqual(await actions(), [["resume", "run-again", "drop"], ["resume", "run-again", "drop"]]);
    assert.deepEqual(calls, { jobs: 1, session: 1, disk: 1, git: 1 }, "the screen reads are served from the verdict");
    // a store that can't be read: the next judging says no, tells the project, and nothing throws
    broken = true;
    await handed.refresh();
    assert.deepEqual(changed.at(-1), [P]);
    assert.deepEqual(await actions(), [["run-again", "drop"], ["run-again", "drop"]]);
  } finally {
    w.close();
  }
});
