// The jobs store is two files (spec 2026-12-17-send-responsiveness §4.4.2): `delegate-jobs.json` (the whole list, 3+ MB on the live box) is
// rewritten only for a change that matters (a launch, an end, a result, a slot); what a RUNNING job changes all the time (activity, model,
// progress, to-do list, milestones, usage) goes to the small `delegate-jobs.json.live`. Before: the big file was re-read, re-parsed and
// rewritten ~17 times a minute, ~170 ms of frozen main thread each.
//
// These tests use the REAL store (the per-process sandbox state dir), through the same default deps the box runs with.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, rmSync, statSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { statePath } from "../shared/paths.mjs";
import { defaultJobProgress } from "./jobProgressView.mjs";
import { loadJobs, loadJobsStrict, loadJobsShared, loadJobsStrictShared, saveJobs, tickActivity, setJobLabel, repointJobSessions, jobsSnapshotStats, VOLATILE_KEYS } from "./delegate.mjs";

const MAIN = statePath("delegate-jobs.json");
const LIVE = `${MAIN}.live`;
const mainDoc = () => JSON.parse(readFileSync(MAIN, "utf-8"));
const liveDoc = () => JSON.parse(readFileSync(LIVE, "utf-8"));

const FILLER = "x".repeat(2000); // the finished records are the bulk of the real file
const done = (i) => ({ id: `done${i}`, name: `done${i}`, status: "done", engine: "v2", completionOwner: "manta", childSessionID: `ses_done${i}`, parentSessionID: "ses_p", attempt: 1, createdAt: 1, finishedAt: 2, result: FILLER, jobProgress: { ...defaultJobProgress(), milestones: [{ text: "m", at: 1 }] } });
const running = (i, extra = {}) => ({
  id: `run${i}`, name: `run${i}`, status: "running", engine: "v2", origin: "delegate", completionOwner: "manta", childSessionID: `ses_run${i}`, parentSessionID: "ses_p",
  attempt: 1, createdAt: 1, startedAt: 1, launchState: "running", baseCeilingMs: 4 * 3600_000, ceilingMs: 4 * 3600_000, extensions: [], ceilingWarnedFor: null, endReason: null,
  endedBlocked: false, lastProgressAt: null, activity: "starting", model: "anthropic/claude-a", jobProgress: defaultJobProgress(), ...extra,
});
const seed = async (...extra) => {
  rmSync(LIVE, { force: true });
  await saveJobs([running(1), running(2), running(3), done(1), done(2), done(3), ...extra]);
};
beforeEach(() => {
  rmSync(MAIN, { force: true });
  rmSync(LIVE, { force: true });
});
const modelMsg = (model) => ({ info: { providerID: "anthropic", modelID: model }, parts: [] });

test("VOLATILE_KEYS are exactly the fields a running job changes by itself", () => {
  assert.deepEqual([...VOLATILE_KEYS].sort(), ["activity", "jobProgress", "lastProgressAt", "model"]);
});

test("progress changes (activity ticks, model stamps, label reports) never rewrite the main store; they are on disk when the call returns", async () => {
  await seed();
  const mainBytes = readFileSync(MAIN);
  const gen = mainDoc().gen;

  for (let i = 0; i < 10; i++) {
    await tickActivity({ listMessages: async () => [modelMsg(`m-${i}`)] }); // activity + model of all three running jobs change
    assert.equal(await setJobLabel("run2", `step ${i}`, {}, {}), true);
    // durable at once: a cold read of the files (no cache) already has this tick
    const cold = (await loadJobs()).find((j) => j.id === "run2");
    assert.equal(cold.model, `anthropic/m-${i}`);
    assert.equal(cold.jobProgress.label, `step ${i}`);
  }

  assert.equal(mainDoc().gen, gen, "the main store was not rewritten");
  assert.ok(readFileSync(MAIN).equals(mainBytes), "not one byte of it changed");
  assert.equal(liveDoc().gen, gen, "the live file belongs to that main store");
  assert.ok(statSync(LIVE).size < 5_000, `the live file is small (${statSync(LIVE).size} bytes)`);
  assert.deepEqual(Object.keys(liveDoc().jobs).sort(), ["run1", "run2", "run3"], "only running records are in it");
});

test("every reader sees the latest progress: loadJobs, loadJobsStrict and both shared snapshots; terminal records are untouched", async () => {
  await seed();
  await tickActivity({ listMessages: async () => [modelMsg("latest")] });
  await setJobLabel("run1", "what it is doing now", {}, {});
  for (const read of [loadJobs, loadJobsStrict, loadJobsShared, loadJobsStrictShared]) {
    const jobs = await read();
    const r1 = jobs.find((j) => j.id === "run1");
    assert.equal(r1.jobProgress.label, "what it is doing now", read.name);
    assert.equal(r1.model, "anthropic/latest", read.name);
    assert.equal(jobs.length, 6, read.name);
    assert.equal(jobs.find((j) => j.id === "done1").result, FILLER, read.name);
  }
  // a shared reader that asks again with nothing changed gets the same list back (no re-parse, no re-merge)
  const a = await loadJobsShared();
  const reads = jobsSnapshotStats().reads;
  assert.equal(await loadJobsShared(), a);
  assert.equal(jobsSnapshotStats().reads, reads);
  // ...and the next progress change shows without the main file having been read again
  await setJobLabel("run1", "next", {}, {});
  const b = await loadJobsShared();
  assert.notEqual(b, a);
  assert.equal(b.find((j) => j.id === "run1").jobProgress.label, "next");
  assert.equal(jobsSnapshotStats().reads, reads, "the 3 MB main file was not parsed again");
});

test("a change that matters is a full save, on disk before it returns, and carries the latest progress with it", async () => {
  await seed();
  const gen = mainDoc().gen;
  await setJobLabel("run1", "before the move", {}, {});
  assert.equal(mainDoc().gen, gen);

  // a critical write (a record re-pointed at another parent session: the same path every launch / end / stop takes)
  assert.equal(await repointJobSessions({ fromSessionId: "ses_p", toSessionId: "ses_q", child: false }, {}), 6);

  assert.notEqual(mainDoc().gen, gen, "the main store was rewritten");
  const main = mainDoc().jobs;
  assert.ok(main.every((j) => j.parentSessionID === "ses_q"));
  assert.equal(main.find((j) => j.id === "run1").jobProgress.label, "before the move", "the full save includes the progress made before it");
  assert.equal(liveDoc().gen, mainDoc().gen, "and the live file was re-made for it");
  // progress after it goes to the small file again
  const gen2 = mainDoc().gen;
  await setJobLabel("run1", "after the move", {}, {});
  assert.equal(mainDoc().gen, gen2);
  assert.equal((await loadJobs()).find((j) => j.id === "run1").jobProgress.label, "after the move");
});

test("a job that ends keeps its final progress: the terminal record is saved whole into the main store", async () => {
  await seed();
  await setJobLabel("run1", "last words", {}, {});
  const jobs = await loadJobs();
  const i = jobs.findIndex((j) => j.id === "run1");
  jobs[i] = { ...jobs[i], status: "done", finishedAt: 9, result: "ok" }; // what finishV2Job saves
  await saveJobs(jobs);
  assert.equal(mainDoc().jobs.find((j) => j.id === "run1").jobProgress.label, "last words");
  assert.deepEqual(Object.keys(liveDoc().jobs).sort(), ["run2", "run3"], "a finished job leaves the live file");
});

test("a legacy running record (no liveness fields) is completed by one full save, then its progress is progress-only again", async () => {
  await seed({ ...running(4), baseCeilingMs: undefined, ceilingMs: undefined, extensions: undefined, jobProgress: undefined });
  const gen = mainDoc().gen;
  assert.equal(await setJobLabel("run4", "first touch", {}, {}), true);
  assert.notEqual(mainDoc().gen, gen, "the defaults it lacked are a change that matters");
  const gen2 = mainDoc().gen;
  assert.equal(mainDoc().jobs.find((j) => j.id === "run4").ceilingMs, 4 * 3600_000);
  await setJobLabel("run4", "second", {}, {});
  assert.equal(mainDoc().gen, gen2);
  assert.equal((await loadJobs()).find((j) => j.id === "run4").jobProgress.label, "second");
});

test("a store written by an older release (no generation, no live file) takes one full save, loses nothing, then keeps the split", async () => {
  writeFileSync(MAIN, JSON.stringify({ jobs: [running(1), done(1)] })); // as every release before this one wrote it
  assert.equal(mainDoc().gen, undefined);
  assert.equal(await setJobLabel("run1", "upgraded", {}, {}), true);
  assert.equal(typeof mainDoc().gen, "string");
  assert.equal(mainDoc().jobs.length, 2);
  const gen = mainDoc().gen;
  await setJobLabel("run1", "again", {}, {});
  assert.equal(mainDoc().gen, gen);
  assert.equal((await loadJobs()).find((j) => j.id === "run1").jobProgress.label, "again");
});

test("a crash between the two renames of a full save leaves a live file that is IGNORED, never one that mixes two saves", async () => {
  await seed();
  await setJobLabel("run1", "old label", {}, {});
  const staleLive = readFileSync(LIVE, "utf-8"); // the live file of save A
  const jobs = await loadJobs();
  const i = jobs.findIndex((j) => j.id === "run1");
  jobs[i] = { ...jobs[i], jobProgress: { ...defaultJobProgress(), label: "saved by B" } };
  await saveJobs(jobs); // save B: main (gen B) then live (gen B)
  writeFileSync(LIVE, staleLive); // the crash: B's main landed, B's live did not
  const seen = (await loadJobs()).find((j) => j.id === "run1");
  assert.equal(seen.jobProgress.label, "saved by B", "the main store's own progress, not the stale overlay");
  assert.equal((await loadJobsStrict()).find((j) => j.id === "run1").jobProgress.label, "saved by B");
});

test("an unreadable live file falls back to the main store and says so (never silently)", async () => {
  await seed();
  await setJobLabel("run1", "x", {}, {});
  writeFileSync(LIVE, "{ torn");
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    const jobs = await loadJobs();
    assert.equal(jobs.length, 6);
    assert.equal(jobs.find((j) => j.id === "run1").jobProgress.label, "", "the main store's copy");
  } finally {
    console.warn = orig;
  }
  assert.ok(warns.some((w) => /delegate-jobs\.json\.live/.test(w)), warns.join("|"));
});

test("a damaged live file is warned about by the shared snapshot readers too, and they fall back to the main store", async () => {
  await seed();
  await setJobLabel("run1", "x", {}, {});
  writeFileSync(LIVE, '{"gen":"g","jobs":'); // torn (a different tear from the one above: a warning is said once per cause)
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    for (const read of [loadJobsShared, loadJobsStrictShared]) {
      const jobs = await read();
      assert.equal(jobs.length, 6);
      assert.equal(jobs.find((j) => j.id === "run1").jobProgress.label, "", "the main store's copy");
    }
  } finally {
    console.warn = orig;
  }
  assert.equal(warns.filter((w) => /delegate-jobs\.json\.live/.test(w)).length, 1, `said once, not on every read: ${warns.join("|")}`);
});

test("a full save whose small live write fails after the main write landed warns instead of throwing", async () => {
  await seed();
  rmSync(LIVE, { force: true });
  mkdirSync(LIVE); // the live file can't be replaced: a directory is in its way
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    await saveJobs([running(1, { activity: "after" }), done(1)]); // must not throw: the main store holds everything
    assert.deepEqual(mainDoc().jobs.map((j) => j.id), ["run1", "done1"], "the main write landed");
    assert.equal((await loadJobs()).find((j) => j.id === "run1").activity, "after", "readers see the main store's copy");
  } finally {
    console.warn = orig;
    rmSync(LIVE, { recursive: true, force: true });
  }
  assert.ok(warns.some((w) => /delegate-jobs\.json\.live/.test(w)), warns.join("|"));
});

test("CRASH: the process is killed the instant a progress update returns; a cold start has it. Same for a change that matters", async () => {
  await seed();
  const child = (body) => {
    const delegate = fileURLToPath(new URL("./delegate.mjs", import.meta.url));
    const code = `import * as d from ${JSON.stringify(delegate)}; ${body}; process.kill(process.pid, "SIGKILL");`;
    return spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: process.env, timeout: 60_000 });
  };

  const a = child(`await d.setJobLabel("run3", "written just before the crash", {}, {}); await d.tickActivity({ listMessages: async () => [{ info: { providerID: "anthropic", modelID: "crashed-here" }, parts: [] }] })`);
  assert.equal(a.signal, "SIGKILL", String(a.stderr));
  const cold = (await loadJobs()).find((j) => j.id === "run3");
  assert.equal(cold.jobProgress.label, "written just before the crash");
  assert.equal(cold.model, "anthropic/crashed-here");

  const b = child(`await d.repointJobSessions({ fromSessionId: "ses_p", toSessionId: "ses_after_crash", child: false }, {})`);
  assert.equal(b.signal, "SIGKILL", String(b.stderr));
  const jobs = await loadJobs();
  assert.ok(jobs.every((j) => j.parentSessionID === "ses_after_crash"), "the full save is complete on disk");
  assert.equal(jobs.find((j) => j.id === "run3").jobProgress.label, "written just before the crash", "and still carries the progress");
  assert.ok(!existsSync(`${MAIN}.tmp-0`), "(no temp file is ever the store)");
});
