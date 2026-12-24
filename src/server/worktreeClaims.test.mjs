// A background job's branch and folder stay its own while its record is kept (a follow-up restores or reuses them), against REAL git.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAddWorktree, gitRemoveWorktree } from "./local.mjs";
import { gitRun } from "./gitExec.mjs";
import { saveJobs } from "./delegate.mjs";
import { statePath } from "../shared/paths.mjs";

const sh = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe", encoding: "utf8" }).trim();

async function makeRepo(path) {
  await mkdir(path);
  sh(path, "init", "-b", "main");
  await writeFile(join(path, "a.txt"), "a");
  sh(path, "add", ".");
  sh(path, "commit", "-m", "init");
  return path;
}

async function withRepo(fn) {
  const dir = await mkdtemp(join(tmpdir(), "manta-wtclaim-"));
  try {
    await fn({ dir, repo: await makeRepo(join(dir, "repo")) });
  } finally {
    await saveJobs([]);
    await rm(dir, { recursive: true, force: true });
  }
}

// A finished job whose clean-up removed its worktree and branch; its record is still kept.
async function cleanedUpJob(cwd, name = "fix-bug") {
  const { path, branch } = await gitAddWorktree({ cwd, name });
  await gitRemoveWorktree({ path, force: false });
  return { id: "job_old", status: "done", parentDirectory: cwd, worktree: path, branch, cleanedUp: true };
}

test("a new job does not take the branch or folder of a finished job that is still kept", async () => {
  await withRepo(async ({ repo }) => {
    const old = await cleanedUpJob(repo);
    await saveJobs([old]);
    const next = await gitAddWorktree({ cwd: repo, name: "fix-bug" });
    assert.equal(next.branch, "fix-bug-2");
    assert.equal(next.path, `${repo}-fix-bug-2`);
  });
});

test("the branch stays the job's own when the newer job starts from another checkout of the repository", async () => {
  await withRepo(async ({ dir, repo }) => {
    const other = join(dir, "other");
    sh(repo, "worktree", "add", "-b", "side", other);
    await saveJobs([await cleanedUpJob(repo)]);
    const next = await gitAddWorktree({ cwd: other, name: "fix-bug" });
    assert.equal(next.branch, "fix-bug-2");
  });
});

test("a job kept for another repository does not take the name away", async () => {
  await withRepo(async ({ dir, repo }) => {
    const unrelated = await makeRepo(join(dir, "unrelated"));
    await saveJobs([await cleanedUpJob(unrelated)]);
    const next = await gitAddWorktree({ cwd: repo, name: "fix-bug" });
    assert.equal(next.branch, "fix-bug");
  });
});

test("the name is free again once the job's record is gone", async () => {
  await withRepo(async ({ repo }) => {
    await saveJobs([await cleanedUpJob(repo)]);
    await saveJobs([]);
    const next = await gitAddWorktree({ cwd: repo, name: "fix-bug" });
    assert.equal(next.branch, "fix-bug");
  });
});

test("same-named repositories sharing one worktree root don't take a kept job's folder", async () => {
  await withRepo(async ({ dir, repo }) => {
    await mkdir(join(dir, "x"));
    const namesake = await makeRepo(join(dir, "x", "repo"));
    const root = join(dir, "worktrees");
    const env = { ...process.env, MANTA_WORKTREE_ROOT: root };
    const old = await gitAddWorktree({ cwd: namesake, name: "fix-bug" }, { env });
    await gitRemoveWorktree({ path: old.path, force: false });
    await saveJobs([{ id: "job_old", status: "done", parentDirectory: namesake, worktree: old.path, branch: old.branch }]);
    const next = await gitAddWorktree({ cwd: repo, name: "fix-bug" }, { env });
    assert.equal(next.path, join(root, "repo-fix-bug-2"));
  });
});

test("a kept job whose checkout is gone still keeps its branch", async () => {
  await withRepo(async ({ dir, repo }) => {
    const other = join(dir, "other");
    sh(repo, "worktree", "add", "-b", "side", other);
    await saveJobs([await cleanedUpJob(other)]);
    sh(repo, "worktree", "remove", other);
    const next = await gitAddWorktree({ cwd: repo, name: "fix-bug" });
    assert.equal(next.branch, "fix-bug-2");
  });
});

// The add lock is held while the records are read, so the cost must follow the folders, not the number of kept records.
test("git is asked about each kept folder once, however many records name it", async () => {
  await withRepo(async ({ dir, repo }) => {
    const unrelated = await makeRepo(join(dir, "unrelated"));
    const gone = join(dir, "gone");
    const job = (parentDirectory, i) => ({ id: `job_${i}`, status: "done", parentDirectory, branch: `kept-${i}` });
    await saveJobs([unrelated, unrelated, unrelated, gone, gone, gone].map(job));
    const asked = [];
    const git = (args, opts) => {
      if (args.includes("--git-common-dir")) asked.push(args[1]);
      return gitRun(args, opts);
    };
    await gitAddWorktree({ cwd: repo, name: "fix-bug" }, { git });
    assert.deepEqual(asked.sort(), [gone, repo, unrelated].sort());
  });
});

test("an unreadable job store refuses the worktree and creates nothing", async () => {
  await withRepo(async ({ repo }) => {
    await writeFile(statePath("delegate-jobs.json"), "{ not json");
    await assert.rejects(gitAddWorktree({ cwd: repo, name: "fix-bug" }), SyntaxError);
    assert.equal(sh(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads"), "main");
    assert.equal(sh(repo, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
  });
});
