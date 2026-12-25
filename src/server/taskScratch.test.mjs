// taskScratch.test.mjs — one scratch folder per task (no-trash design 2026-12-22, brief B3). Real git, throwaway folders only.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createScratchRetention, removeKeepingWork, removeTaskScratch, taskScratchDir } from "./scratchRetention.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" }).toString();

/** A scratch root holding one task's folder, plus a repository with a remote outside the root. */
async function world(t) {
  const base = await mkdtemp(join(tmpdir(), "manta-task-scratch-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "opencode");
  const worktree = join(base, "repo-task");
  const dir = taskScratchDir(worktree, { root });
  await mkdir(dir, { recursive: true });
  const remote = join(base, "remote.git");
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  const repo = join(base, "repo");
  git(base, "clone", "-q", remote, repo);
  await writeFile(join(repo, "a.txt"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "origin", "HEAD:main");
  const lines = [];
  const log = { log: (...a) => lines.push(a.join(" ")), warn: (...a) => lines.push(a.join(" ")) };
  const remove = () => removeTaskScratch(worktree, { root, log });
  const clone = (name) => {
    git(base, "clone", "-q", remote, join(dir, name));
    return join(dir, name);
  };
  return { base, root, worktree, dir, remote, repo, lines, log, remove, clone };
}

test("two tasks get different folders, short enough for a socket path, and the same task always the same one", () => {
  const a = taskScratchDir("/w/repo-a", { root: "/tmp/opencode" });
  assert.match(a, /^\/tmp\/opencode\/task-[0-9a-f]{8}$/);
  assert.equal(taskScratchDir("/w/repo-a", { root: "/tmp/opencode" }), a);
  assert.notEqual(taskScratchDir("/w/repo-b", { root: "/tmp/opencode" }), a);
});

test("500 temp folders and loose files go with the task; another task's folder stays", async (t) => {
  const w = await world(t);
  for (let i = 0; i < 500; i++) await mkdir(join(w.dir, `manta-test-home-${i}`));
  await writeFile(join(w.dir, "run.log"), "x");
  const other = taskScratchDir(join(w.base, "repo-other"), { root: w.root });
  await mkdir(other);
  await w.remove();
  assert.equal(existsSync(w.dir), false);
  assert.equal(existsSync(other), true);
});

test("a task that never made a scratch folder is left alone without a word", async (t) => {
  const w = await world(t);
  await rm(w.dir, { recursive: true });
  await w.remove();
  assert.deepEqual(w.lines, []);
});

test("a clone with nothing local goes", async (t) => {
  const w = await world(t);
  w.clone("copy");
  await w.remove();
  assert.equal(existsSync(w.dir), false);
});

for (const [name, dirty] of [
  ["a local-only commit", async (c) => { await writeFile(join(c, "b.txt"), "b"); git(c, "add", "."); git(c, "commit", "-q", "-m", "mine"); }],
  ["a commit only on a detached head", async (c) => { git(c, "checkout", "-q", "--detach"); git(c, "commit", "-q", "--allow-empty", "-m", "mine"); }],
  ["a changed file", async (c) => writeFile(join(c, "a.txt"), "changed")],
  ["a new file", async (c) => writeFile(join(c, "new.txt"), "new")],
  ["a stash", async (c) => { await writeFile(join(c, "a.txt"), "changed"); git(c, "stash", "-q"); }],
]) {
  test(`a clone with ${name} is kept; the rest of the folder goes`, async (t) => {
    const w = await world(t);
    const c = w.clone("copy");
    await dirty(c);
    await mkdir(join(w.dir, "junk"));
    await writeFile(join(w.dir, "junk", "x"), "x");
    await w.remove();
    assert.equal(existsSync(join(c, "a.txt")), true);
    assert.deepEqual(readdirSync(w.dir), ["copy"]);
    assert.ok(w.lines.some((l) => l.includes(c)), "the kept checkout is named");
  });
}

test("a clean linked worktree goes through git worktree remove; its branch stays", async (t) => {
  const w = await world(t);
  git(w.repo, "worktree", "add", "-q", "-b", "scratch-branch", join(w.dir, "wt"));
  await w.remove();
  assert.equal(existsSync(w.dir), false);
  assert.doesNotMatch(git(w.repo, "worktree", "list"), /\[scratch-branch\]/);
  assert.match(git(w.repo, "branch"), /scratch-branch/);
});

test("removing one linked worktree never prunes the repository's other missing ones", async (t) => {
  const w = await world(t);
  const elsewhere = join(w.base, "unmounted");
  git(w.repo, "worktree", "add", "-q", "-b", "other", elsewhere);
  await rm(elsewhere, { recursive: true });
  git(w.repo, "worktree", "add", "-q", "-b", "scratch-branch", join(w.dir, "wt"));
  await w.remove();
  assert.match(git(w.repo, "worktree", "list"), /unmounted/);
});

test("a dirty linked worktree and one on a commit no branch holds are kept", async (t) => {
  const w = await world(t);
  git(w.repo, "worktree", "add", "-q", "-b", "dirty-branch", join(w.dir, "dirty"));
  await writeFile(join(w.dir, "dirty", "new.txt"), "x");
  git(w.repo, "worktree", "add", "-q", "--detach", join(w.dir, "loose"));
  git(join(w.dir, "loose"), "commit", "-q", "--allow-empty", "-m", "only here");
  await w.remove();
  assert.deepEqual(readdirSync(w.dir).sort(), ["dirty", "loose"]);
});

test("a clone another worktree elsewhere depends on is kept", async (t) => {
  const w = await world(t);
  const c = w.clone("copy");
  git(c, "worktree", "add", "-q", "-b", "outside", join(w.base, "outside"));
  await w.remove();
  assert.equal(existsSync(join(c, "a.txt")), true);
});

test("a checkout git can't be asked about is kept", async (t) => {
  const w = await world(t);
  const c = w.clone("copy");
  await writeFile(join(c, ".git", "HEAD"), "garbage");
  await w.remove();
  assert.equal(existsSync(join(c, "a.txt")), true);
});

test("a symlink in the folder goes as a link; what it points to stays", async (t) => {
  const w = await world(t);
  await symlink(w.repo, join(w.dir, "link"));
  await w.remove();
  assert.equal(existsSync(w.dir), false);
  assert.equal(existsSync(join(w.repo, "a.txt")), true);
});

test("the hourly sweep keeps an idle clone with a local-only commit, and removes the idle files beside it", async (t) => {
  const w = await world(t);
  const c = w.clone("copy");
  git(c, "commit", "-q", "--allow-empty", "-m", "mine");
  await writeFile(join(w.dir, "old.log"), "x");
  const sweeper = createScratchRetention({ root: w.root, now: () => Date.now() + 25 * 3_600_000, busyDirs: async () => [], log: w.log });
  const r = await sweeper.sweep();
  assert.equal(existsSync(join(c, "a.txt")), true);
  assert.equal(existsSync(join(w.dir, "old.log")), false);
  assert.equal(r.removed, 0);
  assert.equal(r.kept, 1);
  assert.equal(r.checkouts, 1);
});

// TMPDIR is <task folder>/tmp: what tools and tests make there is throwaway, git or not. What the agent put beside it by name is judged.
test("checkouts a test run left in the task's tmp/ go with everything else; a clone put beside it with local work stays", async (t) => {
  const w = await world(t);
  const tmp = join(w.dir, "tmp");
  await mkdir(tmp);
  git(tmp, "init", "-q", "fixture");
  git(join(tmp, "fixture"), "commit", "-q", "--allow-empty", "-m", "only here");
  git(tmp, "clone", "-q", w.remote, "fixture-clone");
  await writeFile(join(tmp, "fixture-clone", "dirty.txt"), "x");
  git(join(tmp, "fixture"), "worktree", "add", "-q", "-b", "wt", join(tmp, "fixture-wt"));
  await mkdir(join(tmp, "broken"));
  await writeFile(join(tmp, "broken", ".git"), "gitdir: /nowhere/.git/worktrees/x\n");
  const mine = w.clone("mine");
  git(mine, "commit", "-q", "--allow-empty", "-m", "mine");
  await w.remove();
  assert.deepEqual(readdirSync(w.dir), ["mine"]);
});

test("a dirty worktree of a repository outside the folder stays, even under tmp/", async (t) => {
  const w = await world(t);
  await mkdir(join(w.dir, "tmp"));
  git(w.repo, "worktree", "add", "-q", "-b", "work", join(w.dir, "tmp", "wt"));
  await writeFile(join(w.dir, "tmp", "wt", "new.txt"), "x");
  await w.remove();
  assert.equal(existsSync(join(w.dir, "tmp", "wt", "new.txt")), true);
});

for (const [name, makeInner] of [
  ["a clone with a local-only commit", (w, at) => {
    git(w.base, "clone", "-q", w.remote, at);
    git(at, "commit", "-q", "--allow-empty", "-m", "mine");
  }],
  ["a dirty linked worktree", async (w, at) => {
    git(w.repo, "worktree", "add", "-q", "-b", "inner", at);
    await writeFile(join(at, "new.txt"), "x");
  }],
]) {
  test(`a clean linked worktree stays when its ignored folder holds ${name}`, async (t) => {
    const w = await world(t);
    await writeFile(join(w.repo, ".gitignore"), "ignored/\n");
    git(w.repo, "add", ".");
    git(w.repo, "commit", "-q", "-m", "ignore");
    const outer = join(w.dir, "outer");
    git(w.repo, "worktree", "add", "-q", "-b", "outer", outer);
    const inner = join(outer, "ignored", "inner");
    await mkdir(join(outer, "ignored"));
    await makeInner(w, inner);
    await w.remove();
    assert.equal(existsSync(join(inner, "a.txt")), true);
    assert.equal(existsSync(join(outer, "a.txt")), true);
    assert.ok(w.lines.some((l) => l.includes(inner)), "the kept checkout is named");
  });
}

test("a dirty worktree under tmp/ of a clone put beside tmp/ stays", async (t) => {
  const w = await world(t);
  await mkdir(join(w.dir, "tmp"));
  const mine = w.clone("mine");
  git(mine, "worktree", "add", "-q", "-b", "work", join(w.dir, "tmp", "wt"));
  await writeFile(join(w.dir, "tmp", "wt", "new.txt"), "x");
  await w.remove();
  assert.equal(existsSync(join(w.dir, "tmp", "wt", "new.txt")), true);
});

test("the hourly sweep treats tmp/ as throwaway only in a task's folder", async (t) => {
  const w = await world(t);
  const fixture = async (entry) => {
    const at = join(w.root, entry, "tmp", "fixture");
    await mkdir(at, { recursive: true });
    git(at, "init", "-q");
    await writeFile(join(at, "new.txt"), "x");
    return at;
  };
  const inTask = await fixture("task-0badcafe");
  const elsewhere = await fixture("my-work");
  await createScratchRetention({ root: w.root, now: () => Date.now() + 25 * 3_600_000, busyDirs: async () => [], log: w.log }).sweep();
  assert.equal(existsSync(inTask), false);
  assert.equal(existsSync(join(elsewhere, "new.txt")), true);
});

/** A clone in tmp/ with a worktree at `at` whose commit only that clone holds (dirty, so the worktree itself stays). */
async function cloneInTmpWithWorktree(w, at) {
  await mkdir(join(w.dir, "tmp"), { recursive: true });
  const c = w.clone(join("tmp", "copy"));
  git(c, "worktree", "add", "-q", "-b", "work", at);
  git(at, "commit", "-q", "--allow-empty", "-m", "only here");
  await writeFile(join(at, "new.txt"), "x");
  return c;
}

const sweepLater = (w, root = w.root) =>
  createScratchRetention({ root, now: () => Date.now() + 25 * 3_600_000, busyDirs: async () => [], log: w.log }).sweep();

for (const [where, place] of [
  ["outside the task's folder", (w) => join(w.base, "outside")],
  ["beside tmp/", (w) => join(w.dir, "wt")],
]) {
  test(`a clone in tmp/ that a worktree ${where} needs stays, with that worktree's history`, async (t) => {
    const w = await world(t);
    const at = place(w);
    await cloneInTmpWithWorktree(w, at);
    await w.remove();
    assert.match(git(at, "log", "--format=%s"), /^only here$/m);
  });
}

test("the hourly sweep keeps a clone in tmp/ that a worktree outside needs", async (t) => {
  const w = await world(t);
  const at = join(w.base, "outside");
  await cloneInTmpWithWorktree(w, at);
  await sweepLater(w);
  assert.match(git(at, "log", "--format=%s"), /^only here$/m);
});

test("a worktree path written relative to its admin folder still counts", async (t) => {
  const w = await world(t);
  const at = join(w.base, "outside");
  const c = await cloneInTmpWithWorktree(w, at);
  const admin = join(c, ".git", "worktrees", "outside");
  await writeFile(join(admin, "gitdir"), `${relative(admin, join(at, ".git"))}\n`);
  await w.remove();
  assert.equal(existsSync(join(c, "a.txt")), true);
});

test("a clone in tmp/ whose outside worktree is gone goes", async (t) => {
  const w = await world(t);
  const at = join(w.base, "outside");
  await cloneInTmpWithWorktree(w, at);
  await rm(at, { recursive: true });
  await w.remove();
  assert.equal(existsSync(w.dir), false);
});

// macOS: the temp folder is reached through a symlink, while git records real paths
for (const [name, run] of [
  ["a task's end", (w, root) => removeTaskScratch(w.worktree, { root, log: w.log })],
  ["the hourly sweep", sweepLater],
]) {
  test(`through a symlinked temp path, ${name} still removes tmp/'s own clone and worktree`, async (t) => {
    const w = await world(t);
    await cloneInTmpWithWorktree(w, join(w.dir, "tmp", "wt"));
    // the sweep refuses a root that is itself a link, so the link is one level up
    await symlink(w.base, join(w.base, "via"));
    await run(w, join(w.base, "via", "opencode"));
    assert.equal(existsSync(w.dir), false);
  });
}

test("a clone in tmp/ whose worktrees can't be read is kept", async (t) => {
  const w = await world(t);
  await mkdir(join(w.dir, "tmp"));
  const c = w.clone(join("tmp", "copy"));
  git(c, "worktree", "add", "-q", "-b", "work", join(w.base, "outside"));
  const fs = {
    ...fsp,
    readFile: async (path, ...a) => {
      if (String(path).endsWith(join("worktrees", "outside", "gitdir"))) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return readFile(path, ...a);
    },
  };
  const kept = await removeKeepingWork(w.dir, { throwaway: join(w.dir, "tmp"), fs, log: w.log });
  assert.deepEqual(kept, [c]);
  assert.equal(existsSync(join(c, "a.txt")), true);
});
