import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseJobLocations, sweepEndedJobLocations, directoriesOfJob } from "./jobLocations.mjs";

const job = (id, status, extra = {}) => ({ id, status, parentDirectory: "/p/main", executionDirectory: `/p/${id}`, worktree: `/p/${id}`, ...extra });

// A fake opencode: the folders it holds a location for, the sessions running (id → folder), and a record of every eviction.
function world({ jobs = [], loaded = [], running = {}, disposeFails = [], unreadable = [] } = {}) {
  const disposed = [];
  const deps = {
    load: async () => jobs,
    listLoadedLocations: async () => loaded,
    listActiveIds: async () => Object.keys(running),
    readSession: async (id) => (unreadable.includes(id) ? { state: "unknown" } : { state: "found", session: { id, directory: running[id] } }),
    disposeLocation: async (dir) => {
      if (disposeFails.includes(dir)) throw Object.assign(new Error("opencode disposeLocation 500: boom"), { status: 500 });
      disposed.push(dir);
    },
    log: () => {},
  };
  return { deps, disposed };
}

test("a task's own folder is its worktree; the project folder it was started from is never its own", () => {
  assert.deepEqual(directoriesOfJob(job("a", "done")), ["/p/a"]);
  assert.deepEqual(directoriesOfJob({ id: "b", status: "done", parentDirectory: "/p/main", executionDirectory: "/p/main/", worktree: null }), []);
  assert.deepEqual(directoriesOfJob({ id: "c", status: "done", parentDirectory: "/p/main", executionDirectory: "/p/review-checkout", worktree: "/p/c" }).sort(), ["/p/c", "/p/review-checkout"]);
});

test("a finished task's folder is evicted; the running task's folder in the same project and the project's own folder are not", async () => {
  const w = world({ jobs: [job("ended", "done"), job("live", "running")], loaded: ["/p/main", "/p/ended", "/p/live"], running: { s1: "/p/live" } });
  const r = await releaseJobLocations(["/p/ended"], w.deps);
  assert.deepEqual(w.disposed, ["/p/ended"]);
  assert.deepEqual(r.disposed, ["/p/ended"]);

  // asked about the live job's folder too (a caller that got it wrong): the guard holds
  const r2 = await releaseJobLocations(["/p/live"], w.deps);
  assert.deepEqual(w.disposed, ["/p/ended"], "the running job's folder was not evicted");
  assert.deepEqual(r2.kept, [{ directory: "/p/live", reason: "a task that has not ended uses it" }]);
});

test("a folder a session is running in is kept even when its task ended (the user reopened it)", async () => {
  const w = world({ jobs: [job("ended", "done")], running: { s9: "/p/ended" } });
  const r = await releaseJobLocations(["/p/ended"], w.deps);
  assert.deepEqual(w.disposed, []);
  assert.equal(r.kept[0].reason, "a session is running in it");
});

test("when opencode can't say what runs, nothing is evicted and the reason says so", async () => {
  const w = world({ jobs: [job("ended", "done")], running: { s1: "/elsewhere" }, unreadable: ["s1"] });
  const r = await releaseJobLocations(["/p/ended"], w.deps);
  assert.deepEqual(w.disposed, []);
  assert.match(r.kept[0].reason, /couldn't read/);
  const failing = world({ jobs: [job("ended", "done")] });
  failing.deps.listActiveIds = async () => { throw new Error("down"); };
  const r2 = await releaseJobLocations(["/p/ended"], failing.deps);
  assert.deepEqual(failing.disposed, []);
  assert.match(r2.kept[0].reason, /couldn't list the running sessions/);
});

test("a failed eviction is reported and the next folder is still tried; it never throws", async () => {
  const lines = [];
  const w = world({ jobs: [job("a", "done"), job("b", "done")], disposeFails: ["/p/a"] });
  w.deps.log = (m) => lines.push(m);
  const r = await releaseJobLocations(["/p/a", "/p/b"], w.deps);
  assert.deepEqual(w.disposed, ["/p/b"]);
  assert.match(r.kept[0].reason, /eviction failed.*boom/);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\/p\/a.*boom/);
});

test("the sweep evicts folders of ended tasks and folders that no longer exist, and nothing else", async () => {
  const base = await mkdtemp(join(tmpdir(), "manta-job-locations-"));
  try {
    const gone = join(base, "deleted-checkout"); // never created
    const mainDir = join(base, "main");
    const endedDir = join(base, "ended");
    const liveDir = join(base, "live");
    const otherDir = join(base, "other-project");
    for (const d of [mainDir, endedDir, liveDir, otherDir]) await mkdir(d);
    const jobs = [
      job("ended", "done", { parentDirectory: mainDir, executionDirectory: endedDir, worktree: endedDir }),
      job("live", "running", { parentDirectory: mainDir, executionDirectory: liveDir, worktree: liveDir }),
    ];
    const w = world({ jobs, loaded: [mainDir, endedDir, liveDir, otherDir, gone], running: { s1: liveDir } });
    const r = await sweepEndedJobLocations(w.deps);
    assert.deepEqual(w.disposed.sort(), [endedDir, gone].sort());
    assert.deepEqual(r.disposed.sort(), [endedDir, gone].sort());
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a folder that no longer exists but a task that has not ended still names is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "manta-job-locations-"));
  try {
    const gone = join(base, "not-created-yet");
    const w = world({ jobs: [job("starting", "running", { executionDirectory: gone, worktree: gone })], loaded: [gone] });
    await sweepEndedJobLocations(w.deps);
    assert.deepEqual(w.disposed, []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the sweep reads the running sessions only when there is something to evict, and a failed list of locations is reported, not swallowed", async () => {
  const w = world({ jobs: [job("live", "running")], loaded: ["/p/main", "/p/live"], running: { s1: "/p/live" } });
  let listed = 0;
  w.deps.listActiveIds = async () => { listed++; return []; };
  // (/p/main and /p/live exist? neither is a candidate: main is no task's own folder, live is running)
  const r = await sweepEndedJobLocations({ ...w.deps, directoryExists: async () => true });
  assert.equal(listed, 0);
  assert.deepEqual(r.disposed, []);

  const lines = [];
  w.deps.listLoadedLocations = async () => { throw new Error("opencode is down"); };
  w.deps.log = (m) => lines.push(m);
  const r2 = await sweepEndedJobLocations(w.deps);
  assert.deepEqual(r2.disposed, []);
  assert.match(lines[0], /couldn't list the folders opencode holds.*opencode is down/);
});
