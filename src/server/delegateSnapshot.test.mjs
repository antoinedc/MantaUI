// The delegate jobs store is read by many read-only callers per minute. They share ONE parsed, frozen snapshot that is
// re-read only when the file changed; callers that mutate and save keep a fresh parse. (2026-11-30 outage: the store was
// parsed on every call, ~42% of the main thread.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadJobs, loadJobsShared, saveJobs, jobsSnapshotStats, createDelegateEngine } from "./delegate.mjs";
import { createDelegateView } from "./delegateView.mjs";

const rec = (id, extra = {}) => ({ id, name: id, status: "done", childSessionID: `ses_${id}`, parentSessionID: "ses_parent", attempt: 1, createdAt: 1, jobProgress: { steps: [1, 2] }, ...extra });

function store(jobs) {
  const dir = mkdtempSync(join(tmpdir(), "djobs-"));
  const path = join(dir, "delegate-jobs.json");
  writeFileSync(path, JSON.stringify({ jobs }));
  return { dir, path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("N shared reads of an unchanged store parse it once and share one frozen list", async () => {
  const s = store([rec("a"), rec("b")]);
  const before = jobsSnapshotStats().reads;
  const first = await loadJobsShared(s.path);
  for (let i = 0; i < 40; i++) assert.equal(await loadJobsShared(s.path), first);
  assert.equal(jobsSnapshotStats().reads - before, 1);
  assert.equal(first.length, 2);
  // the test runners deep-freeze: any mutation of the shared snapshot throws
  assert.throws(() => first.push(rec("c")), TypeError);
  assert.throws(() => {
    first[0].status = "failed";
  }, TypeError);
  assert.throws(() => {
    first[0].jobProgress.steps.push(3);
  }, TypeError);
  s.done();
});

test("the engine's own write and an external change are both seen by the next shared read", async () => {
  const s = store([rec("a")]);
  assert.equal((await loadJobsShared(s.path)).length, 1);

  await saveJobs([rec("a"), rec("b")], s.path); // in-process write
  assert.deepEqual((await loadJobsShared(s.path)).map((j) => j.id), ["a", "b"]);

  writeFileSync(s.path, JSON.stringify({ jobs: [rec("z")] })); // external writer, different size
  assert.deepEqual((await loadJobsShared(s.path)).map((j) => j.id), ["z"]);

  writeFileSync(s.path, JSON.stringify({ jobs: [rec("y")] })); // external writer, SAME size, later mtime
  const later = new Date(Date.now() + 10_000);
  utimesSync(s.path, later, later);
  assert.deepEqual((await loadJobsShared(s.path)).map((j) => j.id), ["y"]);
  s.done();
});

test("a missing or damaged store reads as no jobs and is not cached", async () => {
  const s = store([rec("a")]);
  writeFileSync(s.path, "{ nope");
  assert.deepEqual(await loadJobsShared(s.path), []);
  await saveJobs([rec("ok")], s.path);
  assert.deepEqual((await loadJobsShared(s.path)).map((j) => j.id), ["ok"]);
  rmSync(s.path);
  assert.deepEqual(await loadJobsShared(s.path), []);
  s.done();
});

test("a mutating caller gets its own list over the shared records: it can replace, add and remove, never edit one in place", async () => {
  const s = store([rec("a"), rec("b")]);
  const shared = await loadJobsShared(s.path);
  const seen = async () => (await loadJobs(s.path)).map((j) => [j.id, j.status]);
  const before = jobsSnapshotStats().reads;

  const mine = await loadJobs(s.path);
  assert.notEqual(mine, shared, "a mutating caller never gets the shared list");
  assert.equal(mine[0], shared[0], "the records are the shared ones: nothing was parsed again");
  assert.equal(jobsSnapshotStats().reads, before);
  assert.throws(() => {
    mine[1].status = "stopped";
  }, TypeError);
  assert.throws(() => mine[1].jobProgress.steps.push(3), TypeError);

  mine[0] = { ...mine[0], status: "failed" };
  mine.push(rec("c"));
  assert.deepEqual(await seen(), [["a", "done"], ["b", "done"]], "nothing is seen before it is saved");
  assert.equal(shared.length, 2);

  await assert.rejects(saveJobs([...mine, { id: "bad", n: 1n }], s.path), TypeError); // a save that fails
  assert.deepEqual(await seen(), [["a", "done"], ["b", "done"]], "a failed save changes nothing");

  await saveJobs(mine, s.path);
  assert.deepEqual(await seen(), [["a", "failed"], ["b", "done"], ["c", "done"]]);
  assert.deepEqual((await loadJobsShared(s.path)).map((j) => j.status), ["failed", "done", "done"]);
  s.done();
});

test("the engine's read-only record list is the shared snapshot (and `load` stays an override)", async () => {
  const s = store([rec("a")]);
  const engine = createDelegateEngine({ storePath: s.path });
  const before = jobsSnapshotStats().reads;
  const first = await engine.loadRecords();
  for (let i = 0; i < 25; i++) assert.equal(await engine.loadRecords(), first);
  assert.equal(jobsSnapshotStats().reads - before, 1);

  const injected = [rec("inj")];
  const engine2 = createDelegateEngine({ storePath: s.path, load: async () => injected });
  assert.equal(await engine2.loadRecords(), injected);
  s.done();
});

test("the job views the engine publishes read through the shared snapshot too", async () => {
  const s = store([rec("a", { status: "running" }), rec("b", { status: "running", childSessionID: "ses_b2" })]);
  const published = [];
  const engine = createDelegateEngine({ storePath: s.path, publish: (e) => published.push(e), setTimer: (fn) => { Promise.resolve().then(fn); return {}; }, clearTimer: () => {} });
  await engine.loadRecords();
  const before = jobsSnapshotStats().reads;
  for (let i = 0; i < 10; i++) {
    engine.jobViews.notify("a");
    engine.jobViews.notify("b");
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(jobsSnapshotStats().reads - before, 0, "publishing a view must not parse the store");
  s.done();
});

test("delegate view: many lookups over one snapshot scan the records once (per-snapshot index)", async () => {
  const records = Array.from({ length: 200 }, (_, i) => rec(`j${i}`));
  let touched = 0;
  const watched = records.map((r) => new Proxy(r, { get: (t, k) => (k === "childSessionID" ? (touched++, t[k]) : t[k]) }));
  const view = createDelegateView({ loadJobs: async () => watched, listProjects: async () => [], listModels: async () => [] });
  for (let i = 0; i < 30; i++) {
    const out = await view.jobForSession(`ses_j${i}`);
    assert.equal(out.readOnly, true);
  }
  assert.equal((await view.jobForSession("ses_nobody")).readOnly, false);
  assert.ok(touched <= records.length * 2, `index built once, not per call (touched ${touched})`);
});

test("delegate view: the newest round of a session still wins through the index", async () => {
  const records = [
    rec("old", { childSessionID: "ses_x", attempt: 1, supersededBy: "new", status: "done" }),
    rec("new", { childSessionID: "ses_x", attempt: 2, status: "running" }),
  ];
  const view = createDelegateView({ loadJobs: async () => records, listProjects: async () => [], listModels: async () => [] });
  const out = await view.jobForSession("ses_x");
  assert.equal(out.job.id, "new");
  await assert.rejects(view.assertWritable("ses_x"));
});
