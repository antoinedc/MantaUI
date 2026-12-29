// The jobs store, kept small and read cheaply (the 2026-12-03 slowdown: a 10.6 MB pretty-printed file, 271 superseded copies, parsed
// again and again on the main thread). Real files in a temp dir; no opencode, no tmux.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync, rmSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveJobs, loadJobs, loadJobsStrictShared, loadJobsShared, jobsSnapshotStats, compactJobsStore, createDelegateEngine, startJob, loadJobsStrict, sweepDelegateJobs } from "./delegate.mjs";

const NOW = 1_700_000_000_000;
const dir = () => mkdtempSync(join(tmpdir(), "jobs-diet-"));
const rec = (id, over = {}) => ({
  id, name: id, prompt: "p".repeat(400), parentSessionID: "ses_p", parentDirectory: "/repo", childSessionID: `ses_${id}`, status: "done", launchState: "running",
  worktree: null, windowIndex: null, cleanedUp: true, finishedAt: NOW - 1000, completionDelivery: "delivered",
  permission: Array.from({ length: 40 }, (_, i) => ({ permission: "bash", pattern: `/x/${i}`, action: "allow" })),
  launch: { text: "t".repeat(2000), messageId: `msg_${id}`, model: null, continuation: false }, ...over,
});
// 20 sessions, each with a chain of rounds, like the store of a box used for weeks
const chains = () => {
  const out = [];
  for (let s = 0; s < 20; s++) {
    for (let r = 0; r < 4; r++) out.push(rec(`s${s}r${r}`, { childSessionID: `ses_s${s}`, finishedAt: NOW - 5000 + r, ...(r < 3 ? { supersededBy: `s${s}r${r + 1}`, basePermission: [{ permission: "x", pattern: "y", action: "allow" }], projectPatterns: ["z".repeat(500)] } : {}) }));
  }
  return out;
};

test("saveJobs writes compact JSON (the file is read by programs only)", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  await saveJobs([rec("a")], path);
  const text = readFileSync(path, "utf-8");
  assert.ok(!text.includes("\n"), "no indentation");
  assert.equal(JSON.parse(text).jobs[0].id, "a");
  rmSync(d, { recursive: true });
});

test("compactJobsStore: an old store comes down to what retention keeps, a second run changes nothing, and what resume / continue read is still there", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  const jobs = chains();
  writeFileSync(path, JSON.stringify({ jobs }, null, 2)); // as older releases wrote it
  const before = readFileSync(path).length;
  const res = await compactJobsStore({ storePath: path, now: () => NOW });
  assert.equal(res.error, undefined);
  const after = JSON.parse(readFileSync(path, "utf-8")).jobs;
  assert.equal(after.length, 40, "per session: the live round and ONE superseded round");
  assert.ok(readFileSync(path).length < before / 4, `${before} → ${readFileSync(path).length}`);
  const live = after.find((j) => j.id === "s0r3");
  assert.equal(live.permission, undefined, "the child's creation rules are not needed by a finished record");
  assert.equal(live.launch.text, undefined);
  assert.equal(live.launch.messageId, "msg_s0r3", "which message belongs to which round stays");
  assert.equal(live.prompt.length, 400, "the round's own text stays");
  const old = after.find((j) => j.id === "s0r2");
  assert.equal(old.supersededBy, "s0r3");
  assert.equal(old.projectPatterns, undefined);
  assert.equal(after.find((j) => j.id === "s0r3").supersededBy, undefined);
  const again = await compactJobsStore({ storePath: path, now: () => NOW });
  assert.deepEqual([again.pruned, again.slimmed], [0, 0], "idempotent");
  rmSync(d, { recursive: true });
});

test("compactJobsStore removes the temp files an interrupted write left, but not a fresh one", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  writeFileSync(path, JSON.stringify({ jobs: [rec("a")] }));
  const stale = join(d, "delegate-jobs.json.tmp-1-1-a");
  const fresh = join(d, "delegate-jobs.json.tmp-2-2-b");
  const other = join(d, "routines.json.tmp-1-1-a");
  for (const f of [stale, fresh, other]) writeFileSync(f, "partial");
  const old = new Date(Date.now() - 3600_000);
  utimesSync(stale, old, old);
  utimesSync(other, old, old);
  const res = await compactJobsStore({ storePath: path, now: () => NOW });
  assert.equal(res.leftovers, 1);
  assert.deepEqual(readdirSync(d).filter((n) => !n.includes(".pre-compact-")).sort(), ["delegate-jobs.json", "delegate-jobs.json.live", "delegate-jobs.json.tmp-2-2-b", "routines.json.tmp-1-1-a"], "only this store's stale leftover went (the live progress file is part of the store)");
  rmSync(d, { recursive: true });
});

test("compactJobsStore is non-fatal: a store it cannot write is reported and left as it was; a damaged one is not touched", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  const text = JSON.stringify({ jobs: chains() }, null, 2);
  writeFileSync(path, text);
  const res = await compactJobsStore({ storePath: path, now: () => NOW, save: async () => { throw new Error("disk full"); } });
  assert.match(res.error, /disk full/);
  assert.equal(readFileSync(path, "utf-8"), text);
  writeFileSync(path, "{ torn");
  const res2 = await compactJobsStore({ storePath: path, now: () => NOW });
  assert.equal(res2.error, undefined);
  assert.equal(readFileSync(path, "utf-8"), "{ torn", "an unreadable store is never overwritten with an empty one");
  rmSync(d, { recursive: true });
});

test("loadJobsStrictShared: a missing file is [], anything else that isn't a store throws — and the parse is shared with the lenient reader", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  assert.deepEqual(await loadJobsStrictShared(path), [], "never written");
  writeFileSync(path, "{ torn");
  await assert.rejects(() => loadJobsStrictShared(path), "unreadable is not empty");
  writeFileSync(path, JSON.stringify({ nothing: true }));
  await assert.rejects(() => loadJobsStrictShared(path), /well-formed/);
  assert.deepEqual(await loadJobsShared(path), [], "the lenient reader still reads it as empty");
  await saveJobs([rec("a"), rec("b")], path);
  const reads0 = jobsSnapshotStats().reads;
  const first = await loadJobsStrictShared(path);
  for (let i = 0; i < 30; i++) assert.equal(await loadJobsStrictShared(path), first);
  assert.equal(await loadJobsShared(path), first);
  assert.equal(jobsSnapshotStats().reads - reads0, 1, "31 strict reads and a lenient one: one parse");
  assert.deepEqual(first.map((j) => j.id), ["a", "b"]);
  await saveJobs([rec("c")], path);
  assert.deepEqual((await loadJobsStrictShared(path)).map((j) => j.id), ["c"], "a write is seen by the next read");
  rmSync(d, { recursive: true });
});

test("the engine's strict reads (Needs you, Fleet, the lead's checks) stop re-parsing the store; a registration still reads its own copy", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  await saveJobs([rec("a", { childSessionID: "ses_a", completionOwner: "manta" })], path);
  const engine = createDelegateEngine({ storePath: path, publish: () => {}, now: () => NOW });
  const reads0 = jobsSnapshotStats().reads;
  for (let i = 0; i < 25; i++) {
    assert.equal((await engine.loadRecordsStrict()).length, 1);
    assert.equal(await engine.jobSessionState("ses_a"), "ended");
  }
  assert.equal(jobsSnapshotStats().reads - reads0, 1);
  writeFileSync(path, "{ torn");
  await assert.rejects(() => engine.loadRecordsStrict(), "still strict");
  await assert.rejects(() => engine.jobSessionState("ses_a"));
  rmSync(d, { recursive: true });
});

// ---- the first destructive migration is preceded by a copy of the original ----

const backupsOf = (d) => readdirSync(d).filter((n) => n.includes(".pre-compact-"));

test("compactJobsStore: the first migration copies the ORIGINAL bytes beside the store once; later starts never replace that copy", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  const original = JSON.stringify({ jobs: chains() }, null, 2);
  writeFileSync(path, original);
  const res = await compactJobsStore({ storePath: path, now: () => NOW });
  assert.equal(res.error ?? res.skipped, undefined);
  assert.equal(JSON.parse(readFileSync(path, "utf-8")).jobs.length, 40, "it was migrated");
  const [name] = backupsOf(d);
  assert.match(name, /^delegate-jobs\.json\.pre-compact-\d{4}-\d{2}-\d{2}$/);
  assert.equal(readFileSync(join(d, name), "utf-8"), original, "the backup is the store as the previous release left it");
  // a later start finds more to drop: the backup stays the original
  await saveJobs([...JSON.parse(readFileSync(path, "utf-8")).jobs, ...chains().slice(0, 4).map((j) => ({ ...j, id: `${j.id}x`, childSessionID: "ses_late" }))], path);
  await compactJobsStore({ storePath: path, now: () => NOW });
  assert.deepEqual(backupsOf(d), [name]);
  assert.equal(readFileSync(join(d, name), "utf-8"), original);
  rmSync(d, { recursive: true });
});

test("compactJobsStore: a store with nothing to migrate is not copied", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  writeFileSync(path, JSON.stringify({ jobs: [rec("a", { permission: undefined, launch: { messageId: "m" } })] }));
  await compactJobsStore({ storePath: path, now: () => NOW });
  assert.deepEqual(backupsOf(d), []);
  rmSync(d, { recursive: true });
});

test("a backup that can't be made means NO rewrite — by the boot compaction and by the sweep — and the server still starts", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  const original = JSON.stringify({ jobs: chains() }, null, 2);
  writeFileSync(path, original);
  const asked = [];
  const backupStore = { ensure: async () => (asked.push(1), { ok: false, error: "no space left on device" }) };
  const res = await compactJobsStore({ storePath: path, now: () => NOW, backupStore });
  assert.equal(res.skipped, "no space left on device");
  assert.equal(readFileSync(path, "utf-8"), original, "not one byte of the store changed");
  assert.equal(res.error, undefined, "not a failure: the server starts as usual");
  // the minute-by-minute sweep must not do the migration behind its back
  await sweepDelegateJobs({ storePath: path, load: () => loadJobs(path), save: (jobs) => saveJobs(jobs, path), publish: () => {}, now: () => NOW, backupStore, listProjects: async () => [], listActiveIds: async () => [], readSession: async () => ({ state: "missing" }) });
  assert.equal(readFileSync(path, "utf-8"), original);
  assert.ok(asked.length >= 2, "asked again at the sweep");
  // once the copy can be made, the next pass migrates
  const res2 = await compactJobsStore({ storePath: path, now: () => NOW });
  assert.equal(res2.skipped, undefined);
  assert.equal(JSON.parse(readFileSync(path, "utf-8")).jobs.length, 40);
  rmSync(d, { recursive: true });
});

test("admitted launches parse the store only when it changed, and each still sees what is on disk", async () => {
  const d = dir();
  await saveJobs([rec("a")]); // the default store (the test sandbox's): where an admitted launch reads
  const path = join(process.env.MANTA_STATE_HOME, ".manta", "delegate-jobs.json");
  const parse = JSON.parse;
  let parses = 0;
  const reads0 = jobsSnapshotStats().reads;
  const seen = [];
  const wired = Object.fromEntries(["createChildSession", "moveSession", "sendChildPrompt", "newWindow", "listProjects"].map((k) => [k, async () => assert.fail(`${k}: a refused launch makes nothing`)]));
  const launch = () => startJob({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: "ses_p", parentDirectory: d, prompt: "do it", admit: (jobs) => (seen.push(jobs.map((j) => j.id).join()), "not now") }, wired);
  JSON.parse = (text, ...r) => (String(text).startsWith('{"jobs":') && parses++, parse(text, ...r));
  try {
    for (let i = 0; i < 20; i++) assert.equal((await launch()).error, "not now");
  } finally {
    JSON.parse = parse;
  }
  assert.ok(parses + jobsSnapshotStats().reads - reads0 <= 1, `${parses} parses and ${jobsSnapshotStats().reads - reads0} snapshot reads`);
  // another process's write, a damaged file, a file without a list, no file
  writeFileSync(path, JSON.stringify({ jobs: [rec("b")], gen: "other" }));
  await launch();
  assert.equal(seen.at(-1), "b", "a write by another process is seen on the next read");
  const list = await loadJobsStrict();
  list.push(rec("c"));
  assert.equal((await loadJobsStrict()).length, 1, "the list is the caller's own");
  writeFileSync(path, "{ torn");
  assert.match((await launch()).error, /Couldn't read the task list/);
  writeFileSync(path, JSON.stringify({ nothing: true }));
  assert.match((await launch()).error, /Couldn't read the task list/);
  rmSync(path);
  await launch();
  assert.equal(seen.at(-1), "", "a missing file is empty");
  rmSync(d, { recursive: true });
});

test("trackerSlotFree: the box's cap, the tracker's share and a chat's queued task each say no", async () => {
  const d = dir();
  const path = join(d, "delegate-jobs.json");
  const engine = createDelegateEngine({ storePath: path, publish: () => {}, now: () => NOW });
  const running = (n, extra) => Array.from({ length: n }, (_, i) => rec(`r${i}`, { status: "running", ...extra }));
  for (const [jobs, free] of [
    [[], "box"],
    [running(9), "box"],
    [running(10), null],
    [running(7, { tracker: { itemId: "i" } }), "box"],
    [running(8, { tracker: { itemId: "i" } }), null], // the tracker's share is full, the box is not
    [[rec("q", { status: "queued" })], null],
    [[rec("q", { status: "queued", waitReason: "budget" })], "box"],
  ]) {
    await saveJobs(jobs, path);
    assert.equal(await engine.trackerSlotFree(), free, JSON.stringify(jobs.map((j) => [j.id, j.status])));
  }
  rmSync(d, { recursive: true });
});
