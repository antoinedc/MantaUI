// worktreeGc.mjs (tracker item #69). Real git repositories and worktrees in a throwaway folder; the job store and tmux are in memory; nothing here
// touches the box's own projects, jobs or windows.
import { createKeptWork } from "./keptWork.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTerminalJob, reclaimStaleWorktree, sweepDelegateJobs, withRequestCheckout } from "./delegate.mjs";
import { statePath } from "../shared/paths.mjs";
import { gitRun } from "./gitExec.mjs";
import { gitRemoveWorktree } from "./local.mjs";
import { markTaskWorktree } from "./worktreeLock.mjs";
import {
  WORKTREE_GC_MAX_AGE_MS,
  pruneWorktreeMetadata,
  startWorktreeGc,
  staleWorktreeJobs,
  sweepStaleWorktrees,
} from "./worktreeGc.mjs";

const DAY = 24 * 3600 * 1000;
const hasProc = existsSync("/proc/self/fd");
const NONE_HELD = async () => ({ supported: true, paths: new Set(), processes: 1, unreadable: 0 });
const NO_AREAS = async () => [];
const NO_PROJECTS = async () => [];

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const branchesOf = (repo) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean);
const worktreesOf = (repo) => git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));

/** A repo `<top>/p/repo` with one commit, plus helpers to add sibling worktrees the way the engine names them. */
async function sandbox() {
  const top = await realpath(await mkdtemp(join(tmpdir(), "wtgc-test-")));
  const base = join(top, "p");
  const repo = join(base, "repo");
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "init");
  const addWorktree = async (slug, { dirty = false, commit = false } = {}) => {
    const path = join(base, `repo-${slug}`);
    git(repo, "worktree", "add", "-q", "-b", slug, path);
    if (commit) {
      await writeFile(join(path, "work.txt"), "committed work\n");
      git(path, "add", "work.txt");
      git(path, "commit", "-q", "-m", "work");
    }
    if (dirty) await writeFile(join(path, "uncommitted.txt"), "not committed\n");
    return path;
  };
  return { top, base, repo, addWorktree, done: () => rm(top, { recursive: true, force: true }) };
}

const NOW = Date.now();
let seq = 0;
/** A finished job whose dirty worktree was kept. `ageDays` is how long ago it finished. */
const job = (worktree, over = {}) => {
  const n = ++seq;
  return {
    id: `job${n}`, name: `n${n}`, childSessionID: `ses_${n}`, parentSessionID: "ses_p", parentDirectory: worktree ? worktree.replace(/-[^/-]+$/, "") : "/x",
    status: "done", origin: "delegate", finishedAt: NOW - 15 * DAY, completionDelivery: "delivered", cleanedUp: false,
    worktree, tmuxSession: "proj", windowIndex: n, ...over,
  };
};

/** The engine's real `reclaimStaleWorktree` over an in-memory store and a fake tmux. */
function world(jobs, { owner = "job" } = {}) {
  const state = { jobs: jobs.map((j) => ({ ...j })), killed: [] };
  const deps = {
    load: async () => state.jobs.map((j) => ({ ...j })),
    save: async (j) => {
      state.jobs = j;
    },
    listProjects: async () => [{ tmuxSession: "proj", windows: state.jobs.filter((j) => j.windowIndex != null).map((j) => ({ index: j.windowIndex, opencodeSessionId: j.childSessionID })) }],
    getWindowOption: async () => owner,
    killWindow: async (input) => {
      state.killed.push(input);
    },
  };
  return { state, deps, engine: { reclaimStaleWorktree: (id, steps) => reclaimStaleWorktree(id, deps, steps) }, rec: (id) => state.jobs.find((j) => j.id === id) };
}

const sweep = (w, opts = {}) =>
  sweepStaleWorktrees({
    engine: w.engine,
    loadJobs: w.deps.load,
    activeAreas: NO_AREAS,
    projectFolders: NO_PROJECTS,
    git: gitRun,
    held: NONE_HELD,
    home: "/nonexistent-home",
    tmp: "/nonexistent-tmp",
    log: () => {},
    ...opts,
  });

// ---------------------------------------------------------------------------------------------------------------------------------------
// which records
// ---------------------------------------------------------------------------------------------------------------------------------------

test("a record is stale 14 days after the job ended: 13 days keeps its worktree, 15 days releases it", () => {
  const young = job("/p/repo-a", { finishedAt: NOW - 13 * DAY });
  const old = job("/p/repo-b", { finishedAt: NOW - 15 * DAY });
  assert.deepEqual(staleWorktreeJobs([young, old], NOW).map((j) => j.id), [old.id]);
  assert.equal(WORKTREE_GC_MAX_AGE_MS, 14 * DAY);
});

test("only a finished, kept, delivered, non-observed record with an absolute worktree and nothing newer on it is stale", () => {
  const ok = job("/p/repo-ok");
  const keepers = [
    job("/p/repo-running", { status: "running", finishedAt: undefined }),
    job("/p/repo-paused", { status: "paused", finishedAt: undefined }),
    job("/p/repo-noend", { finishedAt: undefined }),
    job("/p/repo-cleaned", { cleanedUp: true }),
    job("/p/repo-superseded", { supersededBy: "x" }),
    job("/p/repo-observed", { origin: "observed" }),
    job("/p/repo-pending", { completionDelivery: "pending" }),
    job("/p/repo-deferred", { completionDelivery: "deferred" }),
    job(null),
    job("relative/repo-x"),
  ];
  assert.deepEqual(staleWorktreeJobs([ok, ...keepers], NOW).map((j) => j.id), [ok.id]);
});

test("a worktree a newer record also uses, or whose session a newer round continues, is not stale", () => {
  const first = job("/p/repo-shared", { childSessionID: "ses_s" });
  const newer = job("/p/repo-shared", { childSessionID: "ses_other", finishedAt: NOW - DAY });
  assert.deepEqual(staleWorktreeJobs([first, newer], NOW), []);
  const round2 = job("/p/repo-two", { childSessionID: "ses_s2", status: "running", finishedAt: undefined, cleanedUp: undefined });
  assert.deepEqual(staleWorktreeJobs([job("/p/repo-one", { childSessionID: "ses_s2" }), round2], NOW), []);
});

test("one record per folder, oldest first", () => {
  const a = job("/p/repo-a", { finishedAt: NOW - 20 * DAY });
  const dup = job("/p/repo-a", { finishedAt: NOW - 30 * DAY, childSessionID: a.childSessionID });
  const b = job("/p/repo-b", { finishedAt: NOW - 40 * DAY });
  assert.deepEqual(staleWorktreeJobs([a, b, dup], NOW).map((j) => j.worktree), ["/p/repo-b", "/p/repo-a"]);
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// the sweep
// ---------------------------------------------------------------------------------------------------------------------------------------

test("removes the kept worktree of a job that ended 15 days ago, closes its window, marks the record cleaned up, and leaves the branch with its commits", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("done-work", { commit: true });
    const j = job(wt);
    const w = world([j]);
    const r = await sweep(w);
    assert.equal(r.removed, 1);
    assert.equal(existsSync(wt), false);
    assert.deepEqual(worktreesOf(s.repo), [s.repo], "git no longer lists it");
    assert.ok(branchesOf(s.repo).includes("done-work"), "the branch is never deleted");
    assert.match(git(s.repo, "log", "--format=%s", "done-work"), /work/);
    assert.deepEqual(w.state.killed, [{ sessionName: "proj", windowIndex: j.windowIndex }]);
    assert.equal(w.rec(j.id).cleanedUp, true);
    assert.equal(w.rec(j.id).cleanupReason, "stale-reclaimed");
  } finally {
    await s.done();
  }
});

test("a worktree with uncommitted changes (the ones kept forever) goes too, counted in the log line; its branch stays", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("dirty-work", { dirty: true });
    const w = world([job(wt)]);
    const lines = [];
    const r = await sweep(w, { log: (l) => lines.push(l) });
    assert.equal(existsSync(wt), false);
    assert.equal(r.removed, 1);
    assert.equal(r.removedDirty, 1);
    assert.ok(branchesOf(s.repo).includes("dirty-work"));
    assert.deepEqual(lines.length, 1);
    assert.match(lines[0], /^\[worktree-gc\] removed 1 worktrees \(1 with uncommitted changes\)/);
  } finally {
    await s.done();
  }
});

test("a dirty worktree whose job ended 13 days ago is kept whole, window included", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("recent", { dirty: true });
    const w = world([job(wt, { finishedAt: NOW - 13 * DAY })]);
    const r = await sweep(w);
    assert.equal(r.removed, 0);
    assert.equal(r.considered, 0);
    assert.equal(existsSync(join(wt, "uncommitted.txt")), true);
    assert.deepEqual(w.state.killed, []);
  } finally {
    await s.done();
  }
});

test("age comes from when the job ended, not from file times: a freshly touched worktree of an old job goes, an untouched one of a young job stays", async () => {
  const s = await sandbox();
  try {
    const touched = await s.addWorktree("touched");
    const untouched = await s.addWorktree("untouched");
    const long = new Date(NOW - 100 * DAY);
    await utimes(untouched, long, long);
    await utimes(join(untouched, "a.txt"), long, long);
    const w = world([job(touched), job(untouched, { finishedAt: NOW - DAY / 2 })]);
    await sweep(w);
    assert.equal(existsSync(touched), false);
    assert.equal(existsSync(untouched), true);
  } finally {
    await s.done();
  }
});

test("never removes a worktree a running task works in (its folder, or the repository it was started from, is inside)", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("busy");
    const running = job(null, { status: "running", finishedAt: undefined, cleanedUp: undefined, worktree: null, cwd: join(wt, "src"), parentDirectory: wt });
    const w = world([job(wt), running]);
    const r = await sweep(w, { activeAreas: async () => [wt] });
    assert.equal(existsSync(wt), true);
    assert.equal(r.skipped["active-area"], 1);
    assert.deepEqual(w.state.killed, [], "its window is not closed either");
    assert.equal(w.rec(w.state.jobs[0].id).cleanedUp, false);
  } finally {
    await s.done();
  }
});

test("never removes a worktree something live holds; the window the job owned is closed first, so its own shell does not count", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("held");
    const w = world([job(wt)]);
    const r = await sweep(w, { held: async () => ({ supported: true, paths: new Set([join(wt, "node_modules/x/file.js")]), processes: 3, unreadable: 0 }) });
    assert.equal(existsSync(wt), true);
    assert.equal(r.skipped["in-use"], 1);
    assert.equal(w.rec(w.state.jobs[0].id).cleanedUp, false, "the record is kept for the next run");
  } finally {
    await s.done();
  }
});

test("keeps a worktree that a real process has as its working directory (real /proc)", { skip: !hasProc }, async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("cwd-held");
    const holder = spawn("sleep", ["30"], { cwd: wt, stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const w = world([job(wt)]);
      const r = await sweep(w, { held: undefined });
      assert.equal(existsSync(wt), true);
      assert.equal(r.skipped["in-use"], 1);
    } finally {
      holder.kill();
    }
  } finally {
    await s.done();
  }
});

test("a window a person opened (not stamped as the job's) is not closed, and its shell in the folder keeps the worktree", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("user-window");
    const w = world([job(wt)], { owner: "user" });
    const r = await sweep(w, { held: async () => ({ supported: true, paths: new Set([wt]), processes: 1, unreadable: 0 }) });
    assert.deepEqual(w.state.killed, []);
    assert.equal(r.skipped["in-use"], 1);
    assert.equal(existsSync(wt), true);
  } finally {
    await s.done();
  }
});

test("only a linked worktree git itself lists is removed: the repository's own checkout, a plain folder and a git repo of its own stay", async () => {
  const s = await sandbox();
  try {
    const plain = join(s.base, "repo-plain");
    await mkdir(plain);
    await writeFile(join(plain, "keep.txt"), "x");
    const other = join(s.base, "repo-other");
    await mkdir(other);
    git(other, "init", "-q");
    const w = world([job(s.repo), job(plain), job(other)]);
    const r = await sweep(w);
    assert.equal(r.removed, 0);
    assert.equal(r.skipped["not-a-worktree"], 3);
    assert.equal(existsSync(join(s.repo, "a.txt")), true);
    assert.equal(existsSync(join(plain, "keep.txt")), true);
    assert.equal(existsSync(other), true);
  } finally {
    await s.done();
  }
});

test("only a sibling of its repository named <repo>-…: a worktree somewhere else, or named otherwise, stays", async () => {
  const s = await sandbox();
  try {
    const elsewhere = join(s.top, "elsewhere", "repo-away");
    git(s.repo, "worktree", "add", "-q", "-b", "away", elsewhere);
    const misnamed = join(s.base, "scratch");
    git(s.repo, "worktree", "add", "-q", "-b", "scratch", misnamed);
    const w = world([job(elsewhere), job(misnamed)]);
    const r = await sweep(w);
    assert.equal(r.removed, 0);
    assert.equal(r.skipped["outside-root"], 2);
    assert.equal(existsSync(elsewhere), true);
    assert.equal(existsSync(misnamed), true);
  } finally {
    await s.done();
  }
});

// MANTA_WORKTREE_ROOT (tracker #228): new worktrees are `<root>/<repo>-…`, not beside the repo.
test("with MANTA_WORKTREE_ROOT set, an old worktree under the root is removed, and so is a sibling made before it was set", async () => {
  const s = await sandbox();
  try {
    const root = join(s.top, "wtroot");
    const link = join(s.top, "wtroot-link"); // the root may be reached through a symlink
    const underRoot = join(root, "repo-moved");
    git(s.repo, "worktree", "add", "-q", "-b", "moved", underRoot);
    await symlink(root, link);
    const sibling = await s.addWorktree("before");
    const w = world([job(underRoot, { parentDirectory: s.repo }), job(sibling)]);
    const r = await sweep(w, { env: { MANTA_WORKTREE_ROOT: `${link}/` } });
    assert.equal(r.removed, 2, r.line);
    assert.equal(existsSync(underRoot), false);
    assert.equal(existsSync(sibling), false);
    assert.ok(branchesOf(s.repo).includes("moved"), "the branch stays");
  } finally {
    await s.done();
  }
});

test("with MANTA_WORKTREE_ROOT set, only `<repo>-…` folders directly in the root are removed", async () => {
  const s = await sandbox();
  try {
    const root = join(s.top, "wtroot");
    const misnamed = join(root, "other-x");
    const nested = join(root, "sub", "repo-nested");
    const elsewhere = join(s.top, "notroot", "repo-x");
    for (const [branch, path] of [["m", misnamed], ["n", nested], ["e", elsewhere]]) git(s.repo, "worktree", "add", "-q", "-b", branch, path);
    const w = world([misnamed, nested, elsewhere].map((p) => job(p, { parentDirectory: s.repo })));
    const r = await sweep(w, { env: { MANTA_WORKTREE_ROOT: root } });
    assert.equal(r.removed, 0);
    assert.equal(r.skipped["outside-root"], 3, r.line);
    for (const p of [misnamed, nested, elsewhere]) assert.equal(existsSync(p), true);
  } finally {
    await s.done();
  }
});

test("a relative MANTA_WORKTREE_ROOT is reported in the log line; siblings are still removed", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("sib");
    const r = await sweep(world([job(wt)]), { env: { MANTA_WORKTREE_ROOT: "worktrees" } });
    assert.equal(r.removed, 1);
    assert.match(r.line, /\[first error: MANTA_WORKTREE_ROOT must be an absolute path/);
  } finally {
    await s.done();
  }
});

// MANTA_WORKTREE_ROOT on a volume that did not mount, while the root folder itself is there (tracker #231): it is the mount point, or a new job's
// `git worktree add` recreated it. The old worktree's parent exists, so only the root tells it apart from a deleted folder.
for (const [how, recreate] of [
  ["the root is the empty mount point", async (s, root) => mkdir(root)],
  ["a new job recreated the root", async (s, root) => git(s.repo, "worktree", "add", "-q", "-b", "newer", join(root, "repo-newer"))],
]) {
  test(`unmounted MANTA_WORKTREE_ROOT, ${how}: the old worktree keeps its record, window and git metadata, and is reclaimed once the volume is back`, async () => {
    const s = await sandbox();
    try {
      const root = join(s.top, "wtroot");
      const old = join(root, "repo-old");
      git(s.repo, "worktree", "add", "-q", "-b", "old", old);
      await writeFile(join(old, "uncommitted.txt"), "not committed\n");
      await rename(root, join(s.top, "volume"));
      await recreate(s, root);
      const env = { MANTA_WORKTREE_ROOT: root };
      const j = job(old, { parentDirectory: s.repo });
      const w = world([j]);

      const r = await sweep(w, { env });
      assert.equal(r.removed, 0, r.line);
      assert.equal(r.skipped["missing-under-root"], 1, r.line);
      assert.equal(w.rec(j.id).cleanedUp, false, "the record stays, so retention cannot delete it");
      assert.deepEqual(w.state.killed, []);

      const lines = [];
      const pruned = await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, maxAgeMs: 0, env, log: (l) => lines.push(l) });
      assert.ok(worktreesOf(s.repo).includes(old), "git still knows the worktree");
      assert.equal(pruned.pruned, 0);
      assert.match(lines[0], /0 failed, 0 skipped \(parent folder missing\), 1 skipped \(missing under MANTA_WORKTREE_ROOT\)/);

      // the volume comes back over the folder that was there meanwhile
      await rm(root, { recursive: true });
      await rename(join(s.top, "volume"), root);
      assert.match(git(old, "status", "--short"), /uncommitted\.txt/);
      const again = await sweep(w, { env });
      assert.equal(again.removed, 1, again.line);
      assert.equal(existsSync(old), false);
      assert.equal(w.rec(j.id).cleanedUp, true);
    } finally {
      await s.done();
    }
  });
}

test("the same holds when MANTA_WORKTREE_ROOT is a symlink to the volume", async () => {
  const s = await sandbox();
  try {
    const volume = join(s.top, "wtroot");
    const link = join(s.top, "wtroot-link");
    const old = join(volume, "repo-old");
    git(s.repo, "worktree", "add", "-q", "-b", "old", old);
    await symlink(volume, link);
    await rename(volume, join(s.top, "volume.unmounted"));
    await mkdir(volume);
    const env = { MANTA_WORKTREE_ROOT: link };
    // the record names the path through the link (what `gitAddWorktree` hands out); git's metadata names the real one
    const w = world([job(join(link, "repo-old"), { parentDirectory: s.repo })]);
    const r = await sweep(w, { env });
    assert.equal(r.skipped["missing-under-root"], 1, r.line);
    await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, maxAgeMs: 0, env, log: () => {} });
    assert.ok(worktreesOf(s.repo).includes(old));
  } finally {
    await s.done();
  }
});

// A worktree under the root that git no longer lists was removed, not unmounted (tracker #237): an unmounted one stays listed.
for (const [how, linked] of [["the root itself", false], ["a symlink to the root", true]]) {
  test(`a worktree removed with \`git worktree remove\` under MANTA_WORKTREE_ROOT (${how}) is closed out: window closed, record marked`, async () => {
    const s = await sandbox();
    try {
      const real = join(s.top, "wtroot");
      await mkdir(real);
      const root = linked ? join(s.top, "wtroot-link") : real;
      if (linked) await symlink(real, root);
      const wt = join(root, "repo-removed");
      git(s.repo, "worktree", "add", "-q", "-b", "removed", wt);
      git(s.repo, "worktree", "remove", wt);
      const j = job(wt, { parentDirectory: s.repo });
      const w = world([j]);
      const r = await sweep(w, { env: { MANTA_WORKTREE_ROOT: root } });
      assert.equal(r.removed, 1, r.line);
      assert.equal(w.rec(j.id).cleanedUp, true);
      assert.deepEqual(w.state.killed, [{ sessionName: "proj", windowIndex: j.windowIndex }]);
      assert.ok(branchesOf(s.repo).includes("removed"), "the branch stays");
    } finally {
      await s.done();
    }
  });
}

test("a worktree missing under MANTA_WORKTREE_ROOT is kept when its repository can't be asked: folder gone, not a repository, or another repository", async () => {
  const s = await sandbox();
  try {
    const root = join(s.top, "wtroot");
    await mkdir(root);
    const plain = join(s.top, "plain");
    await mkdir(plain);
    const other = join(s.top, "other");
    await mkdir(other);
    git(other, "init", "-q");
    const jobs = [join(s.top, "deleted-repo"), plain, other, undefined].map((parentDirectory, i) => job(join(root, `repo-${i}`), { parentDirectory }));
    const w = world(jobs);
    const r = await sweep(w, { env: { MANTA_WORKTREE_ROOT: root } });
    assert.equal(r.removed, 0, r.line);
    assert.equal(r.skipped["missing-under-root"], 4, r.line);
    assert.match(r.line, /\[first error: .*repo-0: git exited/);
    for (const j of jobs) assert.equal(w.rec(j.id).cleanedUp, false);
    assert.deepEqual(w.state.killed, []);
  } finally {
    await s.done();
  }
});

test("with MANTA_WORKTREE_ROOT set, a gone sibling of its repository is still marked and pruned", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("vanished");
    await rm(wt, { recursive: true });
    const env = { MANTA_WORKTREE_ROOT: join(s.top, "wtroot") };
    const w = world([job(wt)]);
    const r = await sweep(w, { env });
    assert.equal(r.removed, 1, r.line);
    const pruned = await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, maxAgeMs: 0, env, log: () => {} });
    assert.equal(pruned.pruned, 1);
    assert.deepEqual(worktreesOf(s.repo), [s.repo]);
  } finally {
    await s.done();
  }
});

test("a symlink is never followed: the link is left and its target survives", async () => {
  const s = await sandbox();
  try {
    const target = await s.addWorktree("target");
    const link = join(s.base, "repo-link");
    await symlink(target, link);
    const w = world([job(link)]);
    const r = await sweep(w);
    assert.equal(r.skipped["not-a-folder"], 1);
    assert.equal(existsSync(join(target, "a.txt")), true);
  } finally {
    await s.done();
  }
});

test("never removes a folder that is, or contains, a project folder, the home folder or the system temp folder", async () => {
  const s = await sandbox();
  try {
    const projectWt = await s.addWorktree("project");
    const homeWt = await s.addWorktree("home");
    const tmpWt = await s.addWorktree("tmp");
    const w = world([job(projectWt), job(homeWt), job(tmpWt)]);
    const r = await sweep(w, { projectFolders: async () => [projectWt], home: join(homeWt, "me"), tmp: tmpWt });
    assert.equal(r.removed, 0);
    assert.equal(r.skipped.protected, 3);
    for (const p of [projectWt, homeWt, tmpWt]) assert.equal(existsSync(p), true);
  } finally {
    await s.done();
  }
});

test("removes nothing when the job records, the running work, the project list or the process list cannot be read", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("unreadable");
    const w = world([job(wt)]);
    const boom = async () => {
      throw new Error("boom");
    };
    const cases = [
      [{ loadJobs: boom }, /could not read the job records/],
      [{ activeAreas: boom }, /could not read the running work/],
      [{ projectFolders: boom }, /could not read the running work or the projects/],
    ];
    for (const [opts, re] of cases) {
      const r = await sweep(w, opts);
      assert.match(r.skippedRun, re);
      assert.equal(r.removed, 0);
      assert.match(r.line, /run skipped/);
    }
    const unsupported = await sweep(w, { held: async () => ({ supported: false, paths: new Set(), processes: 0, unreadable: 0 }) });
    assert.equal(unsupported.skipped["no-proc"], 1);
    assert.equal(existsSync(wt), true);
    assert.deepEqual(w.state.killed.length, 1, "(the window of a finished job is closed before the process list is read, as it is the job's own)");
  } finally {
    await s.done();
  }
});

test("a worktree folder that is already gone only has its record marked, so retention can prune it", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("vanished");
    await rm(wt, { recursive: true });
    const w = world([job(wt)]);
    const r = await sweep(w);
    assert.equal(r.removed, 1);
    assert.equal(w.rec(w.state.jobs[0].id).cleanedUp, true);
  } finally {
    await s.done();
  }
});

// A volume that did not mount: the folder is missing because its parent folder is, so the worktree is not known to be gone (tracker item #117).
test("a worktree folder whose parent folder is also missing (an unmounted volume) keeps its record, window and git metadata; once the volume is back it is removed", async () => {
  const s = await sandbox();
  try {
    // the whole project (repository and worktree, as siblings) lives on the volume
    const vol = join(s.top, "vol");
    const volRepo = join(vol, "repo");
    await mkdir(volRepo, { recursive: true });
    git(volRepo, "init", "-q", "-b", "main");
    await writeFile(join(volRepo, "a.txt"), "a\n");
    git(volRepo, "add", "a.txt");
    git(volRepo, "commit", "-q", "-m", "init");
    const onVolume = join(vol, "repo-vol");
    git(volRepo, "worktree", "add", "-q", "-b", "vol", onVolume);
    await rename(vol, join(s.top, "vol.unmounted"));
    const j = job(onVolume);
    const w = world([j]);
    const r = await sweep(w);
    assert.equal(r.removed, 0);
    assert.equal(r.skipped["parent-missing"], 1);
    assert.match(r.line, /parent-missing=1/);
    assert.equal(w.rec(j.id).cleanedUp, false, "the record stays, so retention cannot delete it");
    assert.deepEqual(w.state.killed, [], "the window is left alone");
    // the volume comes back: the same record is reclaimed normally
    await rename(join(s.top, "vol.unmounted"), vol);
    const again = await sweep(w);
    assert.equal(again.removed, 1);
    assert.equal(existsSync(onVolume), false);
    assert.equal(w.rec(j.id).cleanedUp, true);
  } finally {
    await s.done();
  }
});

test("a worktree git refuses to remove (locked) is kept, counted as an error, and the run goes on", async () => {
  const s = await sandbox();
  try {
    const locked = await s.addWorktree("locked");
    git(s.repo, "worktree", "lock", locked);
    const fine = await s.addWorktree("fine");
    const w = world([job(locked, { finishedAt: NOW - 30 * DAY }), job(fine)]);
    const r = await sweep(w);
    assert.equal(existsSync(locked), true);
    assert.equal(existsSync(fine), false);
    assert.equal(r.skipped.error, 1);
    assert.match(r.line, /\[first error: .*locked/);
    assert.equal(w.rec(w.state.jobs[0].id).cleanedUp, false);
  } finally {
    await s.done();
  }
});

test("a record that changed since the scan (the job was continued) keeps its worktree", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("continued");
    const j = job(wt);
    const w = world([j]);
    const real = w.engine.reclaimStaleWorktree;
    w.engine.reclaimStaleWorktree = async (id, steps) => {
      w.state.jobs.push(job(wt, { childSessionID: "ses_next", status: "running", finishedAt: undefined, cleanedUp: undefined }));
      return real(id, steps);
    };
    const r = await sweep(w);
    assert.equal(existsSync(wt), true);
    assert.equal(r.skipped.changed, 1);
    assert.deepEqual(w.state.killed, []);
  } finally {
    await s.done();
  }
});

test("a run has no removal limit, only the time limit; what is left is for the next run", async () => {
  const s = await sandbox();
  try {
    const paths = [];
    for (let i = 0; i < 22; i++) paths.push(await s.addWorktree(`w${i}`));
    const w = world(paths.map((p, i) => job(p, { finishedAt: NOW - (20 + i) * DAY })));
    const r = await sweep(w);
    assert.equal(r.removed, 22, r.line);

    const more = [await s.addWorktree("x0"), await s.addWorktree("x1")];
    const v = world(more.map((p) => job(p)));
    let elapsed = 0;
    const real = Date.now();
    const now = () => real + (elapsed += 400_000); // every look at the clock costs 400 s of a 600 s budget
    const timed = await sweep(v, { now });
    assert.ok(timed.skipped.budget >= 1, JSON.stringify(timed.skipped));
    assert.equal(timed.removed + timed.skipped.budget, 2);
  } finally {
    await s.done();
  }
});

test("a run that could not read the running work is tried again after a few minutes, not only at the next hour", async () => {
  const s = await sandbox();
  try {
    const p = await s.addWorktree("later");
    const w = world([job(p)]);
    let reads = 0;
    const lines = [];
    const gc = startWorktreeGc(startOpts({
      engine: w.engine, loadJobs: w.deps.load, held: NONE_HELD, home: "/nonexistent-home", tmp: "/nonexistent-tmp",
      activeAreas: async () => { if (++reads === 1) throw new Error("opencode is slow"); return []; },
      bootDelayMs: 5, intervalMs: 3_600_000, retryMs: 20, log: (l) => lines.push(l),
    }));
    await until(() => !existsSync(p));
    gc.stop();
    assert.match(lines[0], /run skipped/);
  } finally {
    await s.done();
  }
});

for (const [age, days] of [["25 hours", 25 / 24], ["15 days", 15]]) {
  test(`a task ${age} old whose command still runs (from another folder), or whose commands can't be read, keeps everything; then the clean folder goes`, async () => {
    const s = await sandbox();
    try {
      const p = await s.addWorktree("busy", { dirty: days > 14 });
      const j = job(p, { finishedAt: NOW - days * DAY, cleanupReason: "commands-running" });
      const w = world([j]);
      let shells = [{ status: "running", sessionID: j.childSessionID, cwd: "/elsewhere" }];
      w.deps.listRunningShells = async () => {
        if (shells instanceof Error) throw shells;
        return shells;
      };
      for (const state of [shells, new Error("opencode is slow")]) {
        shells = state;
        const r = await sweep(w);
        assert.equal(r.removed, 0, r.line);
        assert.ok(existsSync(p));
        assert.deepEqual(w.state.killed, []);
        assert.equal(w.rec(j.id).cleanupReason, "commands-running", "not replaced by dirty or in-use");
      }
      shells = [];
      const r = await sweep(w);
      assert.equal(r.removed, 1, r.line);
      assert.ok(!existsSync(p));
    } finally {
      await s.done();
    }
  });
}

test("a clean folder whose command still runs is asked before its window is closed, whatever its record says", async () => {
  const s = await sandbox();
  try {
    const p = await s.addWorktree("busy");
    const j = job(p);
    const w = world([j]);
    w.deps.listRunningShells = async () => [{ status: "running", sessionID: j.childSessionID }];
    const r = await sweep(w);
    assert.equal(r.removed, 0, r.line);
    assert.deepEqual(w.state.killed, []);
    assert.equal(w.rec(j.id).cleanupReason, "commands-running");
  } finally {
    await s.done();
  }
});

// -- a folder whose record is gone: only one that carries a task's mark --

const orphanSweep = (w, s, opts = {}) => sweep(w, { projectFolders: async () => [s.repo], loadJobsStrict: w.deps.load, ...opts });
const age = async (path, days) => {
  const t = new Date(Date.now() - days * DAY);
  await utimes(join(git(path, "rev-parse", "--absolute-git-dir").trim(), "manta-task"), t, t);
};
const marked = async (s, slug, id, { days = 2, ...opts } = {}) => {
  const p = await s.addWorktree(slug, opts);
  await markTaskWorktree(p, id);
  await age(p, days);
  return p;
};

test("a marked folder with no record left is removed once a day old; the branch stays", async () => {
  const s = await sandbox();
  try {
    const p = await marked(s, "lost", "job_gone", { commit: true });
    const r = await orphanSweep(world([]), s, { now: Date.now });
    assert.equal(r.removed, 1, r.line);
    assert.ok(!existsSync(p));
    assert.ok(branchesOf(s.repo).includes("lost"));
  } finally {
    await s.done();
  }
});

test("folders without the mark, young, dirty, held, locked, or still named by a record stay; an unreadable store removes nothing", async () => {
  const s = await sandbox();
  try {
    const plain = await s.addWorktree("plain");
    const young = await marked(s, "young", "job_young", { days: 0 });
    const dirty = await marked(s, "dirty", "job_dirty", { days: 30, dirty: true });
    const byId = await marked(s, "byid", "job_known");
    const byFolder = await marked(s, "byfolder", "job_old_round");
    const locked = await marked(s, "locked", "job_locked");
    git(s.repo, "worktree", "lock", locked);
    const w = world([job("/x/none", { id: "job_known", cleanedUp: true }), job(byFolder, { id: "job_newer", status: "running", finishedAt: null })]);
    const r = await orphanSweep(w, s, { now: Date.now });
    assert.equal(r.removed, 0, r.line);
    for (const p of [plain, young, dirty, byId, byFolder, locked]) assert.ok(existsSync(p), p);

    const held = await marked(s, "held", "job_held");
    const inUse = await orphanSweep(world([]), s, { now: Date.now, held: async () => ({ supported: true, paths: new Set([held]) }) });
    assert.ok(existsSync(held), inUse.line);

    const lost = await marked(s, "lost", "job_gone");
    const broken = await orphanSweep(world([]), s, { now: Date.now, loadJobsStrict: async () => { throw new Error("unreadable"); } });
    assert.ok(existsSync(lost), broken.line);
  } finally {
    await s.done();
  }
});

test("logs exactly one line per run, also when there is nothing to do", async () => {
  const lines = [];
  const r = await sweepStaleWorktrees({ engine: {}, loadJobs: async () => [], activeAreas: NO_AREAS, projectFolders: NO_PROJECTS, git: gitRun, log: (l) => lines.push(l) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[worktree-gc\] removed 0 worktrees \(0 with uncommitted changes\), skipped 0, 0 older than 14 days/);
  assert.equal(r.removed, 0);
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// the safe pass after 24 h, records with no outcome, and commits no branch holds (#354)
// ---------------------------------------------------------------------------------------------------------------------------------------

const HOUR = 3600 * 1000;
const ago = (hours, over = {}) => ({ finishedAt: NOW - hours * HOUR, ...over });
/** The record a server stop leaves behind: finished, result delivered, cleanup never ran. */
const NO_OUTCOME = { cleanedUp: undefined };
/** The task-end removal, as index.mjs wires it. */
const endCleanup = (w, j) => cleanupTerminalJob(j, { ...w.deps, gitRemoveWorktree: (input) => gitRemoveWorktree(input, { unlockManta: true }) });
const detachWithCommit = async (path) => {
  git(path, "checkout", "-q", "--detach");
  await writeFile(join(path, "loose.txt"), "on no branch\n");
  git(path, "add", "loose.txt");
  git(path, "commit", "-q", "-m", "loose");
  return git(path, "rev-parse", "HEAD").trim();
};

test("safe pass: a clean worktree kept at the end goes 24 h after the task ended, not before; its branch stays", async () => {
  const s = await sandbox();
  try {
    const due = await s.addWorktree("due", { commit: true });
    const early = await s.addWorktree("early");
    const w = world([job(due, ago(25)), job(early, ago(23))]);
    const lines = [];
    const r = await sweep(w, { log: (l) => lines.push(l) });
    assert.equal(existsSync(due), false);
    assert.equal(existsSync(early), true);
    assert.equal(r.removed, 1);
    assert.equal(r.removedSafe, 1);
    assert.ok(branchesOf(s.repo).includes("due"));
    assert.equal(w.state.jobs[0].cleanedUp, true);
    assert.equal(w.state.jobs[1].cleanedUp, false);
    assert.match(lines[0], /1 removed by the safe pass/);
  } finally {
    await s.done();
  }
});

test("safe pass: a worktree still dirty at 24 h keeps its folder, window and record, and says why; once clean it goes", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("still-dirty", { dirty: true });
    const w = world([job(wt, ago(25))]);
    const r = await sweep(w);
    assert.equal(existsSync(join(wt, "uncommitted.txt")), true);
    assert.deepEqual(w.state.killed, []);
    assert.equal(r.skipped.dirty, 1);
    assert.equal(w.state.jobs[0].cleanedUp, false);
    assert.equal(w.state.jobs[0].cleanupReason, "dirty");
    assert.match(r.line, /kept 1 \(dirty=1\)/);
    await rm(join(wt, "uncommitted.txt"));
    await sweep(w);
    assert.equal(existsSync(wt), false);
  } finally {
    await s.done();
  }
});

test("safe pass: a file that appears after the clean check is never force-removed before 14 days", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("written-late");
    const w = world([job(wt, ago(25))]);
    // `held` is read after the clean check and before the removal.
    const held = async () => {
      await writeFile(join(wt, "late.txt"), "not committed\n");
      return NONE_HELD();
    };
    const r = await sweep(w, { held });
    assert.equal(existsSync(join(wt, "late.txt")), true);
    assert.equal(r.removed, 0);
    assert.equal(w.state.jobs.length, 1);
    assert.equal(w.state.jobs[0].cleanedUp, false);
    assert.equal(w.state.jobs[0].cleanupReason, "remove-failed");
  } finally {
    await s.done();
  }
});

test("safe pass: a git-locked worktree keeps its window too", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("locked-young");
    git(s.repo, "worktree", "lock", wt);
    const w = world([job(wt, ago(25))]);
    const r = await sweep(w);
    assert.equal(existsSync(wt), true);
    assert.equal(r.skipped.locked, 1);
    assert.deepEqual(w.state.killed, []);
  } finally {
    await s.done();
  }
});

test("safe pass: a person's window on the folder, or a live process in it, keeps the worktree; the person's window stays open", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("someone-in-it");
    const w = world([job(wt, ago(25))], { owner: null });
    const r = await sweep(w, { held: async () => ({ supported: true, paths: new Set([wt]), processes: 1, unreadable: 0 }) });
    assert.equal(existsSync(wt), true);
    assert.equal(r.skipped["in-use"], 1);
    assert.deepEqual(w.state.killed, []);
    assert.equal(w.state.jobs[0].cleanupReason, "in-use");
  } finally {
    await s.done();
  }
});

test("safe pass: running, queued, paused, superseded, observed, undelivered and shared-folder records keep their worktree", async () => {
  const s = await sandbox();
  try {
    const cases = {
      running: { status: "running", finishedAt: undefined },
      queued: { status: "queued", finishedAt: undefined },
      paused: { status: "paused", finishedAt: undefined },
      superseded: { supersededBy: "x" },
      observed: { origin: "observed" },
      pending: { completionDelivery: "pending" },
      shared: {},
    };
    const paths = [];
    const jobs = [];
    for (const [slug, over] of Object.entries(cases)) {
      const p = await s.addWorktree(slug);
      paths.push(p);
      jobs.push(job(p, ago(25, over)));
    }
    jobs.push(job(paths.at(-1), ago(1)));
    const w = world(jobs);
    await sweep(w);
    assert.deepEqual(paths.filter((p) => !existsSync(p)), []);
    assert.deepEqual(w.state.killed, []);
  } finally {
    await s.done();
  }
});

test("a task whose cleanup never ran (server stopped) keeps its record on day 8, and the safe pass removes its worktree", async () => {
  const s = await sandbox();
  try {
    const clean = await s.addWorktree("cut-clean");
    const dirty = await s.addWorktree("cut-dirty", { dirty: true });
    const w = world([job(clean, ago(8 * 24, NO_OUTCOME)), job(dirty, ago(8 * 24, NO_OUTCOME))]);
    await sweepDelegateJobs({ ...w.deps, now: () => NOW });
    assert.equal(w.state.jobs.length, 2, "neither record was dropped");
    const r = await sweep(w);
    assert.equal(existsSync(clean), false);
    assert.equal(existsSync(dirty), true);
    assert.equal(r.removedSafe, 1);
    assert.equal(w.state.jobs[0].cleanedUp, true);
    assert.equal(w.state.jobs[1].cleanupReason, "dirty");
  } finally {
    await s.done();
  }
});

test("a task whose cleanup never ran goes on day 1; dirty at 14 days it is removed like a kept one", async () => {
  const s = await sandbox();
  try {
    const day1 = await s.addWorktree("cut-day1");
    const old = await s.addWorktree("cut-old", { dirty: true });
    const w = world([job(day1, ago(25, NO_OUTCOME)), job(old, ago(15 * 24, NO_OUTCOME))]);
    const r = await sweep(w);
    assert.equal(existsSync(day1), false);
    assert.equal(existsSync(old), false);
    assert.equal(git(s.repo, "show", `refs/manta/kept/${w.state.jobs[1].id}:uncommitted.txt`), "not committed\n", "saved before the forced removal");
    assert.equal(r.removedDirty, 1);
    assert.equal(r.removedSafe, 1);
  } finally {
    await s.done();
  }
});

test("safe pass: a launch that never started, a removal that failed and a folder already gone are all settled at 24 h", async () => {
  const s = await sandbox();
  try {
    const never = await s.addWorktree("never-started");
    const failed = await s.addWorktree("remove-failed");
    const gone = await s.addWorktree("gone-young");
    await rm(gone, { recursive: true });
    const w = world([
      job(never, ago(25, { status: "failed", launchState: "never_started", completionDelivery: "not-needed", cleanupReason: "kept" })),
      job(failed, ago(25, { cleanupReason: "remove-failed" })),
      job(gone, ago(25, NO_OUTCOME)),
    ]);
    const r = await sweep(w);
    assert.equal(r.removed, 3);
    assert.equal(existsSync(never) || existsSync(failed), false);
    assert.deepEqual(w.state.jobs.map((j) => j.cleanedUp), [true, true, true]);
  } finally {
    await s.done();
  }
});

test("commits no branch holds: the folder is not removed blind at the end or at 24 h; at 14 days they are saved on a reference first", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("detached");
    const sha = await detachWithCommit(wt);
    const j = job(wt, ago(25, NO_OUTCOME));
    const w = world([j]);
    assert.deepEqual(await endCleanup(w, j), { cleanedUp: false, reason: "unreferenced-commits" });
    assert.equal(existsSync(wt), true);
    assert.deepEqual(w.state.killed, []);
    const r = await sweep(w);
    assert.equal(r.skipped["unreferenced-commits"], 1);
    assert.equal(existsSync(wt), true);
    assert.deepEqual(w.state.killed, []);
    w.state.jobs[0].finishedAt = NOW - 15 * 24 * HOUR;
    assert.equal((await sweep(w)).removed, 1);
    assert.equal(existsSync(wt), false);
    assert.equal(git(s.repo, "rev-parse", `refs/manta/kept/${j.id}^1`).trim(), sha);
  } finally {
    await s.done();
  }
});

test("a detached worktree on a commit a tag or a remote branch holds is removed at the task's end", async () => {
  const s = await sandbox();
  try {
    for (const ref of ["refs/tags/t1", "refs/remotes/origin/r1"]) {
      const wt = await s.addWorktree(`held-by-${ref.split("/")[1]}`);
      const sha = await detachWithCommit(wt);
      git(s.repo, "update-ref", ref, sha);
      const j = job(wt, NO_OUTCOME);
      assert.equal((await endCleanup(world([j]), j)).cleanedUp, true, ref);
      assert.equal(existsSync(wt), false);
    }
  } finally {
    await s.done();
  }
});

test("at 14 days, work that can't be saved whole keeps its folder, and so does unsaved work under a person's window", async () => {
  const s = await sandbox();
  try {
    const nested = await s.addWorktree("nested");
    await mkdir(join(nested, "inner"));
    git(join(nested, "inner"), "init", "-q");
    await writeFile(join(nested, "inner", "f"), "f\n");
    const watched = await s.addWorktree("watched", { dirty: true });
    const w = world([job(nested)]);
    const r = await sweep(w);
    assert.equal(r.skipped["unsaved-nested-repo"], 1);
    assert.equal(existsSync(nested), true);
    assert.deepEqual(w.state.killed, []);
    const person = world([job(watched)], { owner: "user" });
    assert.equal((await sweep(person)).skipped["person-window"], 1);
    assert.equal(existsSync(watched), true);
  } finally {
    await s.done();
  }
});

test("at 14 days, a save that fails keeps the folder and its unsaved work", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("fulldisk", { dirty: true });
    const failing = createKeptWork({
      git: (args, opts) => (args.includes("commit-tree") ? Promise.reject(new Error("git exited 128: fatal: No space left on device")) : gitRun(args, opts)),
      warn: () => {},
    });
    const w = world([job(wt)]);
    const r = await sweep(w, { keptWork: failing });
    assert.equal(r.skipped["save-failed"], 1);
    assert.equal(r.removed, 0);
    assert.equal(existsSync(join(wt, "uncommitted.txt")), true);
    assert.equal(git(s.repo, "for-each-ref", "refs/manta/kept"), "");
  } finally {
    await s.done();
  }
});

test("the weekly prune drops work saved more than 30 days ago, not before", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("expiring", { dirty: true });
    const w = world([job(wt, { finishedAt: NOW - 31 * DAY })]);
    await sweep(w);
    assert.notEqual(git(s.repo, "for-each-ref", "refs/manta/kept"), "");
    const prune = (days) => pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, now: () => NOW + days * DAY, log: () => {} });
    assert.equal((await prune(29)).expired, 0);
    assert.equal((await prune(31)).expired, 1);
    assert.equal(git(s.repo, "for-each-ref", "refs/manta/kept"), "");
  } finally {
    await s.done();
  }
});

test("safe pass: 60 leftovers all go in one run", async () => {
  const s = await sandbox();
  try {
    const paths = [];
    for (let i = 0; i < 60; i++) paths.push(await s.addWorktree(`l${i}`));
    const w = world(paths.map((p) => job(p, ago(30))));
    assert.equal((await sweep(w)).removed, 60);
    assert.equal(paths.filter((p) => existsSync(p)).length, 0);
  } finally {
    await s.done();
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// the weekly prune
// ---------------------------------------------------------------------------------------------------------------------------------------

test("prune forgets the metadata of a worktree folder that is gone, once it is older than the limit; a recent one is left", async () => {
  const s = await sandbox();
  try {
    const gone = await s.addWorktree("gone");
    await rm(gone, { recursive: true });
    assert.equal(worktreesOf(s.repo).length, 2, "git still lists it");
    const lines = [];
    // the metadata was made just now: with the default 14-day expiry it stays
    await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, log: (l) => lines.push(l) });
    assert.equal(worktreesOf(s.repo).length, 2);
    // an expiry of 0 days prunes it
    const r = await pruneWorktreeMetadata({ folders: [s.repo, s.repo, join(s.base, "repo-gone"), "/nonexistent/x", "relative"], git: gitRun, maxAgeMs: 0, log: (l) => lines.push(l) });
    assert.deepEqual(worktreesOf(s.repo), [s.repo]);
    assert.equal(r.pruned, 1, "each repository once, folders that are gone or not in a repository skipped");
    assert.match(lines[1], /^\[worktree-gc\] prune: 1 repositories pruned, 0 failed/);
  } finally {
    await s.done();
  }
});

test("prune never removes a live worktree or a locked one", async () => {
  const s = await sandbox();
  try {
    const live = await s.addWorktree("live");
    const lockedGone = await s.addWorktree("lockedgone");
    git(s.repo, "worktree", "lock", lockedGone);
    await rm(lockedGone, { recursive: true });
    await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, maxAgeMs: 0, log: () => {} });
    assert.deepEqual(worktreesOf(s.repo).sort(), [s.repo, live, lockedGone].sort());
  } finally {
    await s.done();
  }
});

// A volume that did not mount: the worktrees' whole parent folder is missing, not just one worktree (tracker item #86).
test("prune skips a repository whose gone worktrees' parent folder is also missing (an unmounted volume), and counts it", async () => {
  const s = await sandbox();
  try {
    const vol = join(s.top, "vol");
    await mkdir(vol);
    const onVolume = join(vol, "repo-vol");
    git(s.repo, "worktree", "add", "-q", "-b", "vol", onVolume);
    const gone = await s.addWorktree("gone"); // its parent folder (p) exists: this one alone would be pruned
    await rm(gone, { recursive: true });
    await rename(vol, join(s.top, "vol.unmounted"));
    const lines = [];
    const r = await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, maxAgeMs: 0, log: (l) => lines.push(l) });
    assert.deepEqual(worktreesOf(s.repo).sort(), [s.repo, gone, onVolume].sort(), "nothing was forgotten, not even the one whose parent exists");
    assert.equal(r.pruned, 0);
    assert.equal(r.skipped, 1);
    assert.match(lines[0], /^\[worktree-gc\] prune: 0 repositories pruned, 0 failed, 1 skipped \(parent folder missing\)/);
    // the volume comes back: its worktree is a working checkout again
    await rename(join(s.top, "vol.unmounted"), vol);
    assert.match(git(onVolume, "status", "--short", "--branch"), /## vol/);
    // and with the parent folder present the same repository is pruned again
    const again = await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, maxAgeMs: 0, log: () => {} });
    assert.equal(again.pruned, 1);
    assert.deepEqual(worktreesOf(s.repo).sort(), [s.repo, onVolume].sort());
  } finally {
    await s.done();
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// start / interval
// ---------------------------------------------------------------------------------------------------------------------------------------

async function until(cond) {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition not reached");
}

const startOpts = (over = {}) => ({
  engine: {},
  loadJobs: async () => [],
  activeAreas: NO_AREAS,
  projectFolders: NO_PROJECTS,
  git: gitRun,
  prune: async () => ({}),
  ...over,
});

test("startWorktreeGc sweeps once shortly after boot, before the first hour is up", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("boot");
    const w = world([job(wt)]);
    const lines = [];
    const gc = startWorktreeGc(startOpts({ engine: w.engine, loadJobs: w.deps.load, held: NONE_HELD, home: "/nonexistent-home", tmp: "/nonexistent-tmp", bootDelayMs: 5, intervalMs: 3_600_000, log: (l) => lines.push(l) }));
    await until(() => lines.length >= 1);
    gc.stop();
    assert.match(lines[0], /removed 1 worktrees/);
    assert.equal(existsSync(wt), false);
  } finally {
    await s.done();
  }
});

test("startWorktreeGc then runs on its interval, and not after stop()", async () => {
  const lines = [];
  const gc = startWorktreeGc(startOpts({ bootDelayMs: 3_600_000, intervalMs: 30, log: (l) => lines.push(l) }));
  await until(() => lines.length >= 2);
  gc.stop();
  const n = lines.length;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(lines.length, n, "no run after stop()");
});

test("startWorktreeGc never runs two sweeps at once", async () => {
  let active = 0;
  let overlap = false;
  const loadJobs = async () => {
    overlap ||= ++active > 1;
    await new Promise((r) => setTimeout(r, 40));
    active--;
    return [];
  };
  const gc = startWorktreeGc(startOpts({ loadJobs, bootDelayMs: 3_600_000, intervalMs: 3_600_000, log: () => {} }));
  await Promise.all([gc.runNow(), gc.runNow(), gc.runNow()]);
  gc.stop();
  assert.equal(overlap, false);
});

test("the prune runs on the first run, then only once a week", async () => {
  let clock = NOW;
  let prunes = 0;
  const gc = startWorktreeGc(startOpts({ now: () => clock, prune: async () => void prunes++, bootDelayMs: 3_600_000, intervalMs: 3_600_000, log: () => {} }));
  await gc.runNow();
  assert.equal(prunes, 1, "once after boot");
  clock += 6 * DAY;
  await gc.runNow();
  assert.equal(prunes, 1, "not within the week");
  clock += 2 * DAY;
  await gc.runNow();
  assert.equal(prunes, 2, "again after the week");
  gc.stop();
});

test("a prune that fails is warned and tried again on the next run; the sweep result still comes back", async () => {
  const warns = [];
  let tries = 0;
  const gc = startWorktreeGc(startOpts({ prune: async () => { tries++; throw new Error("no git"); }, warn: (...a) => warns.push(a.join(" ")), bootDelayMs: 3_600_000, intervalMs: 3_600_000, log: () => {} }));
  const r = await gc.runNow();
  assert.equal(r.removed, 0);
  await gc.runNow();
  gc.stop();
  assert.equal(tries, 2);
  assert.match(warns[0], /prune failed: no git/);
});

test("startWorktreeGc needs every reader: a missing one throws at start, not at the first sweep", () => {
  for (const missing of ["engine", "loadJobs", "activeAreas", "projectFolders", "git"]) {
    assert.throws(() => startWorktreeGc(startOpts({ [missing]: undefined })), new RegExp(`${missing} is required`));
  }
});

test("index.mjs starts the worktree GC with the engine, the job records, the running-work readers and the project folders", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(src, /startWorktreeGc\(\{\s*engine: delegateEngine,\s*loadJobs: loadDelegateJobsShared,\s*activeAreas: createActiveAreas\(\{[\s\S]*?listActiveSessionIds: oc\.listActiveSessionIds[\s\S]*?sessionDirectory: oc\.cachedSessionDirectory[\s\S]*?projectFolders: async \(\) => \(await tmux\.listProjects\(\)\)/);
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// the engine step it relies on
// ---------------------------------------------------------------------------------------------------------------------------------------

test("reclaimStaleWorktree: a guard that refuses touches nothing; a step order of guard → close window → check → remove → mark", async () => {
  const j = job("/p/repo-x");
  const w = world([j]);
  const calls = [];
  const steps = (over = {}) => ({
    isStale: () => true,
    guard: async () => {
      calls.push("guard");
      return null;
    },
    afterClose: async () => {
      calls.push(`afterClose(killed=${w.state.killed.length})`);
      return null;
    },
    remove: async () => {
      calls.push("remove");
    },
    ...over,
  });
  const refused = await reclaimStaleWorktree(j.id, w.deps, steps({ guard: async () => "protected" }));
  assert.deepEqual(refused, { reclaimed: false, reason: "protected" });
  assert.deepEqual(w.state.killed, []);
  const notStale = await reclaimStaleWorktree(j.id, w.deps, steps({ isStale: () => false }));
  assert.deepEqual(notStale, { reclaimed: false, reason: "changed" });
  assert.deepEqual(await reclaimStaleWorktree("nope", w.deps, steps()), { reclaimed: false, reason: "changed" });
  assert.equal(w.rec(j.id).cleanedUp, false);
  calls.length = 0;
  assert.deepEqual(await reclaimStaleWorktree(j.id, w.deps, steps()), { reclaimed: true });
  assert.deepEqual(calls, ["guard", "afterClose(killed=1)", "remove"]);
  assert.equal(w.rec(j.id).cleanedUp, true);
});

test("reclaimStaleWorktree: a failed removal leaves the record kept and rethrows", async () => {
  const j = job("/p/repo-y");
  const w = world([j]);
  await assert.rejects(
    reclaimStaleWorktree(j.id, w.deps, { isStale: () => true, guard: async () => null, afterClose: async () => null, remove: async () => { throw new Error("disk says no"); } }),
    /disk says no/,
  );
  assert.equal(w.rec(j.id).cleanedUp, false);
});

// A marked folder somebody has since made their own stays, ignored files and all (owner review of B2)
for (const [what, makeOwn] of [
  ["moved with `git worktree move`", async (s, p) => {
    const to = join(s.base, "repo-mine");
    git(s.repo, "worktree", "move", p, to);
    return to;
  }],
  ["copied and adopted with `git worktree repair`", async (s, p) => {
    const to = join(s.base, "repo-copy");
    execFileSync("cp", ["-a", p, to]);
    await rm(p, { recursive: true, force: true });
    git(s.repo, "worktree", "repair", to);
    return to;
  }],
  ["switched to another branch", async (_s, p) => {
    git(p, "switch", "-q", "-c", "mine");
    return p;
  }],
]) {
  test(`a marked folder with no record, ${what}, is somebody's own and stays`, async () => {
    const s = await sandbox();
    try {
      const made = await marked(s, "task", "job_gone", { days: 0 });
      const own = await makeOwn(s, made);
      await age(own, 2);
      await writeFile(join(s.repo, ".git", "info", "exclude"), ".env\n");
      await writeFile(join(own, ".env"), "SECRET=1\n");
      const r = await orphanSweep(world([]), s, { now: Date.now });
      assert.equal(r.removed, 0, r.line);
      assert.ok(existsSync(join(own, ".env")), r.line);
    } finally {
      await s.done();
    }
  });
}

test("REVIEW #642: commits no branch holds, of a task that ended 40 days ago, survive the first run after the update", async () => {
  const s = await sandbox();
  try {
    const wt = await s.addWorktree("olddetached");
    git(wt, "checkout", "-q", "--detach");
    await writeFile(join(wt, "work.txt"), "only copy\n");
    git(wt, "add", "work.txt");
    git(wt, "commit", "-q", "-m", "only copy");
    const sha = git(wt, "rev-parse", "HEAD").trim();
    const w = world([job(wt, { finishedAt: NOW - 40 * DAY })]);
    await sweep(w);
    await pruneWorktreeMetadata({ folders: [s.repo], git: gitRun, now: () => NOW, log: () => {} });
    const held = existsSync(wt) || git(s.repo, "for-each-ref", "--contains", sha) !== "";
    assert.equal(held, true, "neither a folder nor a reference holds the commit any more");
  } finally {
    await s.done();
  }
});

// ---------------------------------------------------------------------------
// Temporary request checkouts (<state>/request-checkouts/<root job id>)

/** A sandbox repo with one such checkout, made the way the engine makes it; `jobs` is the store the sweep reads. */
async function checkoutSandbox(rootId, { dirty = false } = {}) {
  const s = await sandbox();
  const directory = statePath("request-checkouts", rootId);
  git(s.repo, "worktree", "add", "-q", "--detach", directory, "main");
  if (dirty) await writeFile(join(directory, "uncommitted.txt"), "not committed\n");
  const done = async () => {
    await rm(directory, { recursive: true, force: true });
    await s.done();
  };
  return { ...s, directory, done };
}
const sweepCheckouts = (s, jobs, over = {}) => {
  const w = world(jobs);
  return sweepStaleWorktrees({
    engine: { ...w.engine, withRequestCheckout },
    loadJobs: w.deps.load,
    loadJobsStrict: w.deps.load,
    activeAreas: NO_AREAS,
    projectFolders: NO_PROJECTS,
    git: gitRun,
    held: NONE_HELD,
    env: {},
    log: () => {},
    ...over,
  });
};
const ended = (id, over = {}) => job(null, { id, finishedAt: NOW, cleanedUp: true, windowIndex: null, ...over });

test("the checkout left behind by an ended task is swept, at once", async () => {
  const s = await checkoutSandbox("job_ended");
  try {
    const r = await sweepCheckouts(s, [ended("job_ended")]);
    assert.equal(existsSync(s.directory), false);
    assert.deepEqual(worktreesOf(s.repo), [s.repo]);
    assert.equal(r.removed, 1);
  } finally {
    await s.done();
  }
});

test("a checkout no record names is swept too", async () => {
  const s = await checkoutSandbox("job_pruned");
  try {
    await sweepCheckouts(s, []);
    assert.equal(existsSync(s.directory), false);
  } finally {
    await s.done();
  }
});

for (const [what, records] of [
  ["running", [ended("job_live", { status: "running" })]],
  ["queued", [ended("job_live", { status: "queued" })]],
  ["paused", [ended("job_live", { status: "paused" })]],
  ["being placed", [ended("job_live", { status: "running", launchState: "placing" })]],
  ["continued by a later round", [ended("job_live"), ended("job_next", { rootJobId: "job_live", status: "running" })]],
]) {
  test(`the checkout of a task that is ${what} is kept`, async () => {
    const s = await checkoutSandbox("job_live");
    try {
      await sweepCheckouts(s, records);
      assert.equal(existsSync(s.directory), true);
    } finally {
      await s.done();
    }
  });
}

test("the checkout of an ended task with uncommitted changes is kept", async () => {
  const s = await checkoutSandbox("job_changed", { dirty: true });
  try {
    const r = await sweepCheckouts(s, [ended("job_changed")]);
    assert.equal(existsSync(join(s.directory, "uncommitted.txt")), true);
    assert.equal(r.skipped.dirty, 1);
  } finally {
    await s.done();
  }
});

test("a checkout something live holds, or running work uses, is kept; an unreadable job store removes nothing", async () => {
  const s = await checkoutSandbox("job_held");
  try {
    const jobs = [ended("job_held")];
    await sweepCheckouts(s, jobs, { held: async () => ({ supported: true, paths: new Set([s.directory]) }) });
    await sweepCheckouts(s, jobs, { activeAreas: async () => [s.directory] });
    await sweepCheckouts(s, jobs, { loadJobsStrict: async () => { throw new Error("unreadable"); } });
    assert.equal(existsSync(s.directory), true);
  } finally {
    await s.done();
  }
});

test("with MANTA_WORKTREE_ROOT set, a checkout left under it is swept, and so are day-old preparation files", async () => {
  const s = await sandbox();
  const root = join(s.top, "data");
  const directory = join(root, ".manta-request-checkouts", "job_gone");
  const old = join(root, ".manta-tmp", "manta-prepare-old");
  const fresh = join(root, ".manta-tmp", "manta-prepare-new");
  try {
    git(s.repo, "worktree", "add", "-q", "--detach", directory, "main");
    await mkdir(old, { recursive: true });
    await mkdir(fresh);
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    await utimes(old, twoDaysAgo, twoDaysAgo);
    await sweepCheckouts(s, [], { env: { MANTA_WORKTREE_ROOT: root }, now: Date.now });
    assert.equal(existsSync(directory), false);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(fresh), true);
  } finally {
    await s.done();
  }
});
