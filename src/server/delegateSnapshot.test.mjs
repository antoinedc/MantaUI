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

test("mutating paths keep a private, mutable parse and their saves reach shared readers", async () => {
  const s = store([rec("a"), rec("b")]);
  const shared = await loadJobsShared(s.path);

  const fresh = await loadJobs(s.path);
  assert.notEqual(fresh, shared, "a mutating caller never gets the shared list");
  fresh[0] = { ...fresh[0], status: "failed" }; // the read-modify-write shape of every mutator
  fresh[1].status = "stopped";
  assert.equal(shared[0].status, "done", "the snapshot is untouched by a mutator's private copy");
  await saveJobs(fresh, s.path);

  const after = await loadJobsShared(s.path);
  assert.deepEqual(after.map((j) => j.status), ["failed", "stopped"]);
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
