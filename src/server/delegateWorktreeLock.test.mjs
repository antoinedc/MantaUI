// The lock a running background job's worktree carries (worktreeLock.mjs; issue #78: a chat cleanup removed a running job's worktree).
// The world models git's worktree registry in memory: add (with --lock), list --porcelain, lock, unlock, remove. The real-git
// behaviour (that a locked worktree refuses `remove --force`) is in worktreeLock.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAddWorktree, gitRemoveWorktree } from "./local.mjs";
import { gitRun } from "./gitExec.mjs";
import { lockReasonOf } from "./worktreeLock.mjs";
import { createKeptWork } from "./keptWork.mjs";
import { initRepo } from "./fixtures/worktreeRepo.mjs";
import { jobStoreFakes, listProjectsFake, windowFakes, sayAndFinish, timelineFakes, worldMaps } from "./fixtures/delegateWorldFakes.mjs";
import { startJob, resumeJob, pauseJob, stopJob, continueJob, createDelegateEngine, reconcileV2Jobs, reconcileWorktreeLocks, buildCompletionText, reclaimStaleWorktree } from "./delegate.mjs";

const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const REPO = "/repo";
const MANTA = (id) => `manta job ${id} running`;

function world({ worktreeRoot = "/wt" } = {}) {
  const jobs = [];
  const calls = { create: [], move: [], send: [], window: [], kill: [], del: [], synth: [], abort: [], stamp: [], git: [], addWorktree: [], rmWorktree: [] };
  const { sessions, active, inboxes, timelines, messages, windows } = worldMaps({ parent: PARENT, repo: REPO });
  const state = { now: T0, nextWindow: 5, dirty: false, lockFails: false, branchGone: false, removeFails: false };
  // git's worktree registry: path → { branch, locked: reason | null }, and which of those directories exist on disk
  const registry = new Map();
  const onDisk = new Set([worktreeRoot]);
  const porcelain = () =>
    [`worktree ${REPO}\nHEAD aaa\nbranch refs/heads/main`, ...[...registry].map(([p, w]) => `worktree ${p}\nHEAD bbb\nbranch refs/heads/${w.branch}${w.locked === null ? "" : w.locked === "" ? "\nlocked" : `\nlocked ${w.locked}`}`)].join("\n\n") + "\n";

  const deps = {
    getWindowOption: async () => "job",
    sleep: async () => {},
    ...jobStoreFakes({ jobs, state }),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    newWindow: async (i) => {
      calls.window.push(i);
      const idx = state.nextWindow++;
      windows.push({ index: idx, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd });
      return { sessionId: i.existingSessionId, windowIndex: idx };
    },
    ...windowFakes({ calls, windows }),
    gitAddWorktree: async ({ cwd, name, lockReason }) => {
      calls.addWorktree.push({ cwd, name, lockReason });
      const path = `${worktreeRoot}/${name}`;
      registry.set(path, { branch: `job/${name}`, locked: typeof lockReason === "string" ? lockReason : null });
      onDisk.add(path);
      return { path, branch: `job/${name}` };
    },
    // the engine's remover: it lifts Manta's lock, refuses a dirty tree, and refuses any other lock (as git does)
    gitRemoveWorktree: async (i) => {
      calls.rmWorktree.push(i);
      if (state.removeFails) throw new Error("git exited 128: fatal: the cleanup could not run");
      const w = registry.get(i.path);
      if (w && w.locked !== null) {
        if (!/^manta job \S+ running$/.test(w.locked)) throw new Error(`git exited 128: fatal: cannot remove a locked working tree, lock reason: ${w.locked}`);
        w.locked = null;
      }
      if (state.dirty) return { removed: false, reason: "dirty" };
      registry.delete(i.path);
      onDisk.delete(i.path);
      return { removed: true };
    },
    gitRun: async (args) => {
      calls.git.push(args);
      const sub = args.slice(args.indexOf("worktree") + 1);
      if (args.includes("--verify")) return { stdout: "" };
      if (args.includes("rev-parse")) return { stdout: "abc123\n" };
      if (args.includes("diff")) return { stdout: "" };
      if (args.includes("worktree") && sub[0] === "list") return { stdout: porcelain() };
      if (args.includes("worktree") && sub[0] === "lock") {
        if (state.lockFails) throw new Error("git exited 128: fatal: cannot lock");
        registry.get(sub[sub.length - 1]).locked = sub[sub.indexOf("--reason") + 1];
        return { stdout: "" };
      }
      if (args.includes("worktree") && sub[0] === "unlock") {
        registry.get(sub[1]).locked = null;
        return { stdout: "" };
      }
      if (args.includes("worktree") && sub[0] === "remove") {
        const w = registry.get(sub[1]);
        if (!w) throw new Error(`git exited 128: fatal: '${sub[1]}' is not a working tree`);
        if (w.locked !== null) throw new Error("git exited 128: fatal: cannot remove a locked working tree");
        registry.delete(sub[1]);
        return { stdout: "" };
      }
      if (args.includes("worktree") && sub[0] === "add") {
        if (state.branchGone) throw new Error("git exited 128: fatal: invalid reference: job/gone");
        const lock = sub.includes("--lock") ? sub[sub.indexOf("--reason") + 1] : null;
        const [path, branch] = sub.filter((a, i) => i > 0 && !a.startsWith("--") && sub[i - 1] !== "--reason");
        if (registry.has(path)) throw new Error(`git exited 128: fatal: '${path}' is a missing but locked worktree; use 'add -f -f' to override, or 'unlock' and 'prune' or 'remove' to clear`);
        registry.set(path, { branch, locked: lock });
        onDisk.add(path);
        return { stdout: "" };
      }
      return { stdout: "" };
    },
    pathExists: (p) => onDisk.has(p),
    readSession: async (sid) => {
      const s = sessions.get(sid);
      return s ? { state: "found", session: structuredClone(s) } : { state: "missing" };
    },
    listActiveIds: async () => [...active],
    listChildSessions: async () => [],
    ...timelineFakes({ timelines, inboxes }),
    createChildSession: async (input) => {
      calls.create.push(input);
      sessions.set(input.id, { id: input.id, parentID: input.parentID, directory: REPO, agent: input.agent, permissions: input.permission });
      return { id: input.id };
    },
    moveSession: async (sid, directory) => {
      calls.move.push({ sid, directory });
      const s = sessions.get(sid);
      s.directory = directory;
      s.outcome = "succeeded";
      s.time = { idle: state.now };
    },
    sendChildPrompt: async (input) => {
      calls.send.push(input);
      timelines.set(input.sessionId, [...(timelines.get(input.sessionId) ?? []), { type: "user", id: input.messageID }]);
      active.add(input.sessionId);
      delete sessions.get(input.sessionId)?.outcome;
    },
    deleteSession: async (sid) => void sessions.delete(sid),
    postSynthetic: async (sid, body) => void calls.synth.push({ sid, body }),
    listMessages: async (sid) => messages.get(sid) ?? [],
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async (sid) => void calls.abort.push(sid),
    sessionExists: async (sid) => sessions.has(sid),
    oc: {},
  };
  return {
    deps,
    calls,
    registry,
    onDisk,
    state,
    sessions,
    get jobs() {
      return jobs;
    },
    job: (id) => jobs.find((j) => j.id === id),
    lockOf: (path) => (registry.has(path) ? registry.get(path).locked : undefined),
    ...sayAndFinish({ messages, sessions, active, state }),
  };
}

const raw = (type, sid) => ({ type, data: { sessionID: sid } });
const start = async (w, extra = {}) => {
  const res = await startJob({ prompt: "Fix the bug", name: "fix-the-bug", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: PARENT, parentDirectory: REPO, ...extra }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  return w.job(res.job.id);
};
const finishOk = async (w, job) => {
  w.say(job.childSessionID, "all done");
  w.finish(job.childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", job.childSessionID));
};
// run `fn` and hand back what it logged with console.warn
const warned = async (fn) => {
  const original = console.warn;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return lines;
};

test("a started job's worktree is created locked, with a reason that names the job", async () => {
  const w = world();
  const job = await start(w);
  assert.deepEqual(w.calls.addWorktree, [{ cwd: REPO, name: "fix-the-bug", lockReason: MANTA(job.id) }]);
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
});

test("a job that ends done has its worktree removed (Manta's remover lifts its own lock), a dirty one is kept UNLOCKED", async () => {
  const clean = world();
  const a = await start(clean);
  await finishOk(clean, a);
  assert.equal(clean.job(a.id).status, "done");
  assert.equal(clean.lockOf(a.worktree), undefined, "clean worktree removed");

  const dirty = world();
  dirty.state.dirty = true;
  const b = await start(dirty);
  await finishOk(dirty, b);
  assert.equal(dirty.job(b.id).status, "done");
  assert.equal(dirty.job(b.id).cleanedUp, false);
  assert.equal(dirty.lockOf(b.worktree), null, "kept for review, so the retention sweep may age it out: no run is in progress");
});

test("a stopped job's kept worktree is unlocked", async () => {
  const w = world();
  w.state.dirty = true;
  const job = await start(w);
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
  assert.equal((await stopJob(job.id, w.deps)).ok, true);
  assert.equal(w.job(job.id).status, "stopped");
  assert.equal(w.lockOf(job.worktree), null);
});

test("whatever the cleanup does, the run's end lifts the lock first: a stopped and a finished job whose cleanup fails are unlocked", async () => {
  for (const end of ["stopped", "done"]) {
    const w = world();
    w.state.removeFails = true;
    const job = await start(w);
    const lines = await warned(async () => {
      if (end === "stopped") await stopJob(job.id, w.deps);
      else await finishOk(w, job);
    });
    assert.equal(w.job(job.id).status, end);
    assert.equal(w.lockOf(job.worktree), null, `${end}: unlocked although the removal failed`);
    assert.ok(lines.some((m) => /cleanup gitRemoveWorktree failed/.test(m)));
  }
});

test("a failed job's kept worktree is unlocked", async () => {
  const w = world();
  w.state.dirty = true;
  const job = await start(w);
  w.finish(job.childSessionID, "failed", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.failed", job.childSessionID));
  assert.equal(w.job(job.id).status, "failed");
  assert.equal(w.lockOf(job.worktree), null);
});

test("a paused job's worktree is unlocked, and resuming locks it again", async () => {
  const w = world();
  const job = await start(w);
  await pauseJob(job.id, w.deps);
  w.finish(job.childSessionID, "interrupted", T0 + 3);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", job.childSessionID));
  assert.equal(w.job(job.id).status, "paused");
  assert.equal(w.lockOf(job.worktree), null, "parked: no run in progress");
  const res = await resumeJob(job.id, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.job(job.id).status, "running");
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
});

test("a new round on a finished job whose worktree was kept locks it for the round; when it was cleaned up it comes back locked", async () => {
  const kept = world();
  kept.state.dirty = true;
  const a = await start(kept);
  await finishOk(kept, a);
  assert.equal(kept.lockOf(a.worktree), null);
  const res = await continueJob(a.id, { prompt: "next round", sessionID: PARENT }, kept.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(kept.lockOf(a.worktree), MANTA(res.job.id));

  const gone = world();
  const b = await start(gone);
  await finishOk(gone, b);
  assert.equal(gone.lockOf(b.worktree), undefined, "cleanup removed it");
  const res2 = await continueJob(b.id, { prompt: "next round", sessionID: PARENT }, gone.deps);
  assert.equal(res2.ok, true, JSON.stringify(res2));
  assert.equal(gone.lockOf(b.worktree), MANTA(res2.job.id), "restored by the continuation, locked");
});

test("the record says why a cleanup at the task's end kept the worktree", async () => {
  const cases = [["dirty", { dirty: true }], ["remove-failed", { removeFails: true }]];
  for (const [reason, over] of cases) {
    const w = world();
    Object.assign(w.state, over);
    const job = await start(w);
    await warned(() => finishOk(w, job));
    assert.equal(w.job(job.id).cleanedUp, false);
    assert.equal(w.job(job.id).cleanupReason, reason);
  }
});

test("a task continued after the later cleanup removed its kept worktree gets it back from its branch", async () => {
  const w = world();
  w.state.dirty = true;
  const a = await start(w);
  await finishOk(w, a);
  const scratchGone = [];
  w.deps.removeTaskScratch = async (folder) => scratchGone.push(folder);
  const gone = await reclaimStaleWorktree(a.id, w.deps, {
    isStale: () => true,
    guard: async () => null,
    afterClose: async () => null,
    remove: async (j) => {
      w.registry.delete(j.worktree);
      w.onDisk.delete(j.worktree);
    },
  });
  assert.deepEqual(gone, { reclaimed: true });
  assert.deepEqual(scratchGone, [a.worktree]);
  const res = await continueJob(a.id, { prompt: "next round", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.onDisk.has(a.worktree), true);
  assert.equal(w.lockOf(a.worktree), MANTA(res.job.id));
});

test("a job's worktree under an external worktree root is locked, unlocked and restored from that root", async () => {
  const root = "/mnt/data/worktrees";
  const w = world({ worktreeRoot: root });
  const job = await start(w);
  assert.equal(job.worktree, `${root}/fix-the-bug`);
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
  // removed behind the running job's back: reconcile puts it back at the same root path, locked and recorded
  w.onDisk.delete(job.worktree);
  await warned(() => reconcileV2Jobs(w.deps));
  assert.equal(w.onDisk.has(job.worktree), true, "restored at its recorded path under the root");
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
  assert.equal(w.job(job.id).worktreeRestoredAt.length, 1);
  // dirty worktree kept at the end: the lock is lifted at the root path
  w.state.dirty = true;
  await finishOk(w, w.job(job.id));
  assert.equal(w.job(job.id).status, "done");
  assert.equal(w.lockOf(job.worktree), null);
});

// ---- reconcile (boot and every settle pass) ----

test("reconcile: a running job keeps its lock across a restart", async () => {
  const w = world();
  const job = await start(w);
  const before = w.calls.git.length;
  await reconcileV2Jobs(w.deps);
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
  assert.equal(w.calls.git.slice(before).some((a) => a.includes("lock") || a.includes("unlock")), false, "nothing is locked or unlocked again");
});

test("reconcile: a running job whose lock is missing gets it; a failure to lock is logged and retried next pass", async () => {
  const w = world();
  const job = await start(w);
  w.registry.get(job.worktree).locked = null;
  w.state.lockFails = true;
  const lines = await warned(() => reconcileV2Jobs(w.deps));
  assert.equal(w.lockOf(job.worktree), null);
  assert.ok(lines.some((m) => m.includes(job.id) && /locking the worktree/.test(m)), lines.join("\n"));
  w.state.lockFails = false;
  await reconcileV2Jobs(w.deps);
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
});

test("reconcile: Manta's stale lock on a job that is not running is lifted after a crash; a lock that is not Manta's is left alone", async () => {
  const w = world();
  const a = await start(w, { name: "one", prompt: "Fix the first bug" });
  const b = await start(w, { name: "two", prompt: "Write the second feature" });
  // both ended while Manta was down: the records are terminal, the worktrees are kept, the locks are still there
  for (const id of [a.id, b.id]) Object.assign(w.jobs.find((j) => j.id === id), { status: "failed", error: "x", finishedAt: T0, cleanedUp: false, completionDelivery: "delivered" });
  w.registry.get(b.worktree).locked = "on a usb stick";
  await reconcileV2Jobs(w.deps);
  assert.equal(w.lockOf(a.worktree), null);
  assert.equal(w.lockOf(b.worktree), "on a usb stick");
});

test("reconcile: a running job's worktree that was removed behind its back is put back from its branch, locked, and the job says so", async () => {
  const w = world();
  const job = await start(w);
  // `rm -rf` of the directory: git keeps the locked registration (the lock is why `git worktree prune` does not drop it)
  w.onDisk.delete(job.worktree);
  const lines = await warned(() => reconcileV2Jobs(w.deps));
  assert.equal(w.onDisk.has(job.worktree), true, "the directory is back");
  assert.equal(w.lockOf(job.worktree), MANTA(job.id));
  const after = w.job(job.id);
  assert.equal(after.status, "running");
  assert.equal(after.worktreeRestoredAt.length, 1);
  const note = after.jobProgress.milestones.map((m) => m.text).join("\n");
  assert.equal(note, `Uncommitted work is gone. Worktree removed mid-run, put back from ${job.branch}: ${job.worktree}`);
  assert.ok(lines.some((m) => m.includes(job.worktree) && m.includes(job.id)), "one log line names the path and the job");
  // the result the lead reads carries it too
  assert.match(buildCompletionText({ ...after, status: "done", result: "ok" }), /Worktree removed mid-run/);
  // a second pass finds nothing to do
  const n = w.calls.git.length;
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(job.id).worktreeRestoredAt.length, 1);
  assert.equal(w.calls.git.slice(n).some((a) => a.includes("add")), false);
});

test("reconcile: with a long path and branch name, the put-back note is cut at the path, never at the lost-work warning", async () => {
  const w = world({ worktreeRoot: `/home/someone/projects/${"a-long-folder-name/".repeat(6)}wt` });
  const job = await start(w, { name: "worktree put back note loses the uncommitted work warning" });
  w.onDisk.delete(job.worktree);
  await warned(() => reconcileV2Jobs(w.deps));
  const [{ text }] = w.job(job.id).jobProgress.milestones;
  assert.ok(text.startsWith(`Uncommitted work is gone. Worktree removed mid-run, put back from ${job.branch}: /home/someone/`), text);
  assert.equal(text.length, 160);
});

test("reconcile: a removed worktree whose branch is gone is reported on the job once, not retried every pass", async () => {
  const w = world();
  const job = await start(w);
  w.onDisk.delete(job.worktree);
  w.state.branchGone = true;
  const lines = await warned(async () => {
    await reconcileV2Jobs(w.deps);
    await reconcileV2Jobs(w.deps);
  });
  const after = w.job(job.id);
  assert.match(after.worktreeRestoreFailed, /invalid reference/);
  assert.equal(after.status, "running", "the job is not ended for it");
  // a directory that can't be reached is not a removed one: the note claims only that it is missing
  assert.match(after.jobProgress.milestones.map((m) => m.text).join("\n"), /Worktree is missing and could not be put back: fatal: invalid reference/);
  assert.equal(lines.filter((m) => m.includes("could not be restored")).length, 1);
});

test("reconcile: a folder that no longer exists is not asked for its worktrees, and is reported once, not every pass", async () => {
  const w = world();
  const dir = "/projects/removed-checkout";
  w.onDisk.add("/projects"); // the disk is there; only the folder was removed
  const record = { engine: "v2", launchState: "running", completionOwner: "manta", parentDirectory: dir, childSessionID: "ses_x" };
  w.jobs.push(
    { ...record, id: "gone0001", status: "done", cleanedUp: false, worktree: "/wt/one" },
    { ...record, id: "gone0002", status: "running", worktree: "/wt/two" },
  );
  const lines = await warned(async () => {
    await reconcileWorktreeLocks(w.deps);
    await reconcileWorktreeLocks(w.deps);
  });
  assert.deepEqual(w.calls.git.filter((a) => a.includes(dir)), []);
  assert.equal(lines.filter((m) => m.includes(dir)).length, 1, lines.join("\n"));
  // the folder is back: its locks are checked again
  w.onDisk.add(dir);
  await reconcileWorktreeLocks(w.deps);
  assert.ok(w.calls.git.some((a) => a.includes(dir) && a.includes("list")));
});

test("reconcile: a job in a folder with no worktree, and a session Manta only observes, are never locked or restored", async () => {
  const w = world();
  w.jobs.push(
    { id: "obs00001", status: "running", engine: "v2", origin: "observed", completionOwner: "opencode", worktree: "/wt/theirs", parentDirectory: REPO, childSessionID: "ses_o", launchState: "running" },
    { id: "bare0001", status: "running", engine: "v2", origin: "delegate", completionOwner: "manta", worktree: null, parentDirectory: REPO, childSessionID: "ses_b", launchState: "running" },
  );
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.git.some((a) => a.includes("lock") || a.includes("add") || a.includes("unlock")), false);
});

// ---- a worktree whose disk is not mounted (tracker #242): real git, a real folder moved away ----

// `<top>/repo` with its job worktrees under MANTA_WORKTREE_ROOT = `<top>/<root>`, on the "volume" `<top>/vol`.
async function withVolume(root, fn) {
  const top = await realpath(await mkdtemp(join(tmpdir(), "manta-unmounted-")));
  try {
    const { repo, sh } = await initRepo(top);
    const env = { MANTA_WORKTREE_ROOT: join(top, root) };
    const w = world();
    Object.assign(w.deps, {
      env,
      gitRun,
      pathExists: existsSync,
      gitAddWorktree: (input) => gitAddWorktree(input, { env }),
      gitRemoveWorktree: (input) => gitRemoveWorktree(input, { unlockManta: true }),
    });
    const vol = join(top, "vol");
    // unmounting leaves the empty mount point when the worktree root is the volume itself
    const unmount = async () => {
      await rename(vol, `${vol}.away`);
      if (root === "vol") await mkdir(vol);
    };
    const mount = async () => {
      await rm(vol, { recursive: true, force: true });
      await rename(`${vol}.away`, vol);
    };
    const startJobHere = (extra) => start(w, { parentDirectory: repo, ...extra });
    await fn({ w, repo, sh, unmount, mount, start: startJobHere });
  } finally {
    await rm(top, { recursive: true, force: true });
  }
}

// a finished job whose worktree was kept because it holds uncommitted work
async function keptJob({ w, start: startHere }, extra = {}) {
  const job = await startHere(extra);
  await writeFile(join(job.worktree, "uncommitted.txt"), "not committed yet");
  await finishOk(w, job);
  assert.equal(w.job(job.id).cleanedUp, false);
  return job;
}

const nextRound = (w, job) => continueJob(job.id, { prompt: "next round", sessionID: PARENT }, w.deps);
const registered = (sh, path) => sh("worktree", "list", "--porcelain").includes(`worktree ${path}\n`);

for (const [how, root] of [["the mount point is still there", "vol"], ["the parent folder is gone too, MANTA_WORKTREE_ROOT since unset", "vol/worktrees"]]) {
  test(`unmounted worktree disk, ${how}: a new round is refused with the reason and nothing is recreated; it runs on the uncommitted work once mounted`, async () => {
    await withVolume(root, async (v) => {
      const { w, repo, sh, unmount, mount } = v;
      const job = await keptJob(v);
      await unmount();
      // (only the mount-point case has the setting to go by: without it, the missing parent is what says the disk is away)
      if (root !== "vol") w.deps.env = {};
      const res = await nextRound(w, job);
      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.match(res.error, /disk may not be mounted/);
      assert.ok(res.error.includes(`git -C ${repo} worktree remove --force --force ${job.worktree}`), res.error);
      assert.equal(existsSync(job.worktree), false, "nothing was checked out on the mount point");
      assert.equal(registered(sh, job.worktree), true, "git still knows the worktree");
      assert.equal(w.jobs.length, 1, "the refused round left no record");
      assert.equal(w.job(job.id).supersededBy, undefined);

      await mount();
      const again = await nextRound(w, job);
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(await readFile(join(job.worktree, "uncommitted.txt"), "utf8"), "not committed yet");
    });
  });
}

test("unmounted worktree disk: a running job's worktree is not recreated; the job says so once, and is fine again once mounted", async () => {
  await withVolume("vol", async ({ w, repo, unmount, mount, start: startHere }) => {
    const job = await startHere();
    await writeFile(join(job.worktree, "uncommitted.txt"), "not committed yet");
    await unmount();
    await warned(async () => {
      await reconcileV2Jobs(w.deps);
      await reconcileV2Jobs(w.deps);
    });
    assert.equal(existsSync(job.worktree), false, "nothing was checked out on the mount point");
    const away = w.job(job.id);
    assert.equal(away.status, "running");
    assert.equal(away.worktreeRestoreFailed, undefined, "not a permanent failure");
    assert.equal(away.worktreeRestoredAt, undefined);
    const notes = away.jobProgress.milestones.filter((m) => /disk may not be mounted/.test(m.text));
    assert.equal(notes.length, 1, JSON.stringify(away.jobProgress.milestones));
    assert.equal(await lockReasonOf(gitRun, repo, job.worktree), MANTA(job.id));

    await mount();
    await reconcileV2Jobs(w.deps);
    assert.equal(await readFile(join(job.worktree, "uncommitted.txt"), "utf8"), "not committed yet");
  });
});

test("unmounted worktree disk: a round cut off before it was sent ends failed with the reason, and nothing is recreated", async () => {
  await withVolume("vol", async (v) => {
    const { w, sh, unmount } = v;
    const job = await keptJob(v);
    // what a restart leaves: the successor record written, nothing restored or sent yet
    const next = { ...w.job(job.id), id: "next0001", continues: job.id, attempt: 2, status: "running", finishedAt: null, completionDelivery: null, completionMessageId: null, cleanedUp: null, launchState: "uncertain", submittedAt: null, windowIndex: null, launch: { text: "again", model: null, messageId: "msg_again", continuation: true } };
    w.jobs[0] = { ...w.jobs[0], supersededBy: next.id };
    w.jobs.push(next);
    await unmount();
    await warned(() => reconcileV2Jobs(w.deps));
    assert.equal(w.job(next.id).status, "failed");
    assert.match(w.job(next.id).error, /disk may not be mounted/);
    assert.equal(existsSync(job.worktree), false);
    assert.equal(registered(sh, job.worktree), true);
  });
});

test("a worktree its cleanup removed is still put back under MANTA_WORKTREE_ROOT for a new round", async () => {
  await withVolume("vol", async ({ w, start: startHere }) => {
    const job = await startHere();
    // (a commit, so its cleanup keeps the branch)
    execFileSync("git", ["-C", job.worktree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "work"]);
    await finishOk(w, job);
    assert.equal(existsSync(job.worktree), false);
    const res = await nextRound(w, job);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(existsSync(job.worktree), true);
  });
});

// ---- unsaved work is kept on a git reference, not as a folder (tracker #642): real git ----

// the real engine with the kept-work module wired as index.mjs wires it
const withKept = (fn) =>
  withVolume("vol", async (v) => {
    v.w.deps.keptWork = createKeptWork({ git: gitRun, warn: () => {} });
    v.w.deps.heldPaths = async () => ({ supported: true, paths: new Set() });
    await fn(v);
  });
const statusOf = (dir) => execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
const keptRefs = (sh) => sh("for-each-ref", "--format=%(refname)", "refs/manta/kept").split("\n").filter(Boolean);
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: "pipe" });
const sentText = (w) => w.calls.send.at(-1).text;

// a job that commits something (so its branch stays), then leaves an edit and a new file
async function endDirty({ w, start: startHere }) {
  const job = await startHere();
  git(job.worktree, "commit", "--allow-empty", "-m", "work");
  await writeFile(join(job.worktree, "a.txt"), "edited");
  await writeFile(join(job.worktree, "new.txt"), "new");
  const status = statusOf(job.worktree);
  await finishOk(w, job);
  return { job, status };
}

test("a task that ends with unsaved work leaves no folder or window; continuing it puts the work back and says to reinstall", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const { job, status } = await endDirty(v);
    assert.equal(existsSync(job.worktree), false);
    assert.equal(w.job(job.id).cleanedUp, true);
    assert.equal(w.calls.kill.length, 1);
    assert.deepEqual(keptRefs(sh), [`refs/manta/kept/${job.id}`]);

    const res = await nextRound(w, job);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(statusOf(job.worktree), status);
    assert.match(sentText(w), /put back with its uncommitted work.*install dependencies again[\s\S]*next round/);
    assert.deepEqual(keptRefs(sh), []);
  });
});

test("a branch with new commits gets its folder back without the old work, and the task is told where it is", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const { job } = await endDirty(v);
    const moved = sh("commit-tree", `${job.branch}^{tree}`, "-p", job.branch, "-m", "someone else").trim();
    sh("update-ref", `refs/heads/${job.branch}`, moved);
    const res = await nextRound(w, job);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(statusOf(job.worktree), "");
    assert.match(sentText(w), new RegExp(`not reapplied.*refs/manta/kept/${job.id}`));
    assert.deepEqual(keptRefs(sh), [`refs/manta/kept/${job.id}`]);
  });
});

test("saved work that can't be laid back leaves no folder and stays saved; the next try has it", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const { job } = await endDirty(v);
    const { apply } = w.deps.keptWork;
    w.deps.keptWork.apply = async () => {
      throw new Error("No space left on device");
    };
    const res = await warnedResult(() => nextRound(w, job));
    assert.equal(res.ok, false);
    assert.match(res.error, /No space left on device/);
    assert.equal(existsSync(job.worktree), false);
    assert.equal(keptRefs(sh).length, 1);
    w.deps.keptWork.apply = apply;
    assert.equal((await nextRound(w, job)).ok, true);
    assert.equal(await readFile(join(job.worktree, "new.txt"), "utf8"), "new");
  });
});

test("a continuation refused after its folder was put back saves the work again and removes the folder", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const { job, status } = await endDirty(v);
    const { newWindow, runInWindow } = w.deps;
    const fail = async () => {
      throw new Error("tmux is gone");
    };
    Object.assign(w.deps, { newWindow: newWindow && fail, runInWindow: runInWindow && fail });
    const res = await warnedResult(() => nextRound(w, job));
    assert.equal(res.ok, false);
    assert.equal(existsSync(job.worktree), false);
    Object.assign(w.deps, { newWindow, runInWindow });
    assert.equal((await nextRound(w, job)).ok, true);
    assert.equal(statusOf(job.worktree), status);
    assert.equal(keptRefs(sh).length, 0);
  });
});

test("a person's window on the task keeps the folder as it is", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    w.deps.getWindowOption = async () => "user";
    w.deps.rebaseHolder = async () => {};
    w.deps.setWindowOption = async () => {};
    const { job } = await endDirty(v);
    assert.equal(existsSync(job.worktree), true);
    assert.equal(w.job(job.id).cleanupReason, "dirty");
    assert.deepEqual(keptRefs(sh), []);
  });
});

test("a nested repository keeps the folder, without its installed packages, and the next round is told", async () => {
  await withKept(async (v) => {
    const { w, sh, start: startHere } = v;
    const job = await startHere();
    await writeFile(join(job.worktree, ".gitignore"), "node_modules/\n");
    await mkdir(join(job.worktree, "node_modules"));
    await writeFile(join(job.worktree, "node_modules", "i.js"), "1");
    await mkdir(join(job.worktree, "inner"));
    git(join(job.worktree, "inner"), "init", "-q");
    await writeFile(join(job.worktree, "inner", "f"), "f");
    await finishOk(w, job);
    assert.equal(w.job(job.id).cleanupReason, "unsaved-nested-repo");
    assert.equal(existsSync(join(job.worktree, "inner", "f")), true);
    assert.equal(existsSync(join(job.worktree, "node_modules")), false);
    assert.deepEqual(keptRefs(sh), []);
    assert.equal((await nextRound(w, job)).ok, true);
    assert.match(sentText(w), /installed dependencies in your folder were removed/);
  });
});

test("a folder kept dirty before this release, or saved but not yet removed, goes on the next settle pass", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const keptWork = w.deps.keptWork;
    delete w.deps.keptWork; // the old server: the folder is kept
    const { job } = await endDirty(v);
    assert.equal(w.job(job.id).cleanupReason, "dirty");
    w.deps.keptWork = keptWork;
    // cut off between the save and the removal
    assert.equal(await keptWork.save({ worktree: job.worktree, taskId: job.id, savedAt: T0 }), null);
    w.state.now += 6 * 60_000; // (a refused removal is tried again after 5 minutes)
    await createDelegateEngine(w.deps).sweep();
    assert.equal(existsSync(job.worktree), false);
    assert.equal(w.job(job.id).cleanedUp, true);
    assert.equal(keptRefs(sh).length, 1, "the same state is not saved twice");
  });
});

test("a save that fails at the task's end keeps the folder and its work", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    w.deps.keptWork = createKeptWork({
      git: (args, opts) => (args.includes("commit-tree") ? Promise.reject(new Error("No space left on device")) : gitRun(args, opts)),
      warn: () => {},
    });
    const { job } = await endDirty(v);
    assert.equal(await readFile(join(job.worktree, "new.txt"), "utf8"), "new");
    assert.equal(w.job(job.id).cleanupReason, "save-failed");
    assert.equal(w.job(job.id).cleanedUp, false);
    assert.deepEqual(keptRefs(sh), []);
  });
});

test("a follow-up in a folder that was saved but not removed sets the saved state aside", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    w.deps.keptWork.remove = async () => {
      throw new Error("busy");
    };
    const { job } = await warnedResult(() => endDirty(v));
    assert.deepEqual(keptRefs(sh), [`refs/manta/kept/${job.id}`]);
    const res = await warnedResult(() => nextRound(w, job));
    assert.equal(res.ok, true, JSON.stringify(res));
    const refs = keptRefs(sh);
    assert.equal(refs.length, 1);
    assert.match(refs[0], new RegExp(`^refs/manta/kept/${job.id}\\.[0-9a-f]{12}$`));
  });
});

test("a commit no branch holds, made by a task that then ended, is there when the task is continued", async () => {
  await withKept(async (v) => {
    const { w, start: startHere } = v;
    const job = await startHere();
    git(job.worktree, "checkout", "--detach");
    git(job.worktree, "commit", "--allow-empty", "-m", "only copy");
    const sha = git(job.worktree, "rev-parse", "HEAD").trim();
    await finishOk(w, job);
    assert.equal(existsSync(job.worktree), false);
    assert.equal((await nextRound(w, job)).ok, true);
    assert.equal(git(job.worktree, "rev-parse", "HEAD").trim(), sha);
  });
});

test("REVIEW #642 round 2: a follow-up is not started without its saved work, untold, when git could only half remove the folder", { skip: process.getuid?.() === 0 }, async () => {
  await withKept(async (v) => {
    const { w, start: startHere } = v;
    const job = await startHere();
    await writeFile(join(job.worktree, ".gitignore"), "data/\n");
    git(job.worktree, "add", ".gitignore");
    git(job.worktree, "commit", "-m", "work");
    // what a container run as root leaves (or a read-only package cache): ignored files the box's user can't delete
    const data = join(job.worktree, "data");
    await mkdir(data);
    await writeFile(join(data, "f"), "x");
    await chmod(data, 0o555);
    await writeFile(join(job.worktree, "new.txt"), "new");
    try {
      await warnedResult(() => finishOk(w, job));
      const res = await warnedResult(() => nextRound(w, job));
      const told = !res.ok || /refs\/manta\/kept\//.test(sentText(w));
      assert.equal(existsSync(join(job.worktree, "new.txt")) || told, true, "the round started in a folder without the unsaved work, and nothing says where it is");
      // refused with the reference; once the folder is deleted, the next round gets the work back
      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.ok(res.error.includes(`refs/manta/kept/${job.id}`), res.error);
      assert.equal(w.jobs.length, 1, "the refused round left no record");
      await chmod(data, 0o755);
      await rm(job.worktree, { recursive: true, force: true });
      const again = await nextRound(w, job);
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(await readFile(join(job.worktree, "new.txt"), "utf8"), "new");
    } finally {
      await chmod(data, 0o755).catch(() => {});
    }
  });
});

test("work saved at a task's end is dated at the save, not at the task's end, so its 30 days start then", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const later = T0 + 40 * 24 * 3600 * 1000;
    // the clock has moved on by the time the ended task's folder is saved
    const before = w.deps.now;
    w.deps.now = () => (w.jobs[0]?.finishedAt == null ? before() : later);
    const { job } = await endDirty(v);
    assert.equal(w.job(job.id).finishedAt < later, true);
    assert.equal(sh("log", "-1", "--format=%ct", `refs/manta/kept/${job.id}`).trim(), String(Math.floor(later / 1000)));
  });
});

async function warnedResult(fn) {
  let result;
  await warned(async () => {
    result = await fn();
  });
  return result;
}

test("a task's scratch goes last: the work is on its reference and the folder gone; a folder that stays keeps it", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const seen = [];
    w.deps.removeTaskScratch = async (folder) => void seen.push([existsSync(folder), keptRefs(sh).length]);
    await endDirty(v);
    assert.deepEqual(seen, [[false, 1]]);
  });
  await withKept(async (v) => {
    const { w } = v;
    const seen = [];
    w.deps.removeTaskScratch = async (folder) => void seen.push(folder);
    w.deps.keptWork.save = async () => "save-failed";
    const { job } = await endDirty(v);
    // the later sweep's way: its `remove` answers why the folder stays
    const later = await reclaimStaleWorktree(job.id, w.deps, { isStale: () => true, guard: async () => null, afterClose: async () => null, remove: async () => "save-failed" });
    assert.deepEqual([later, seen, existsSync(job.worktree)], [{ reclaimed: false, reason: "save-failed" }, [], true]);
  });
});
