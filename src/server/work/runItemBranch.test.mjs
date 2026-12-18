// A1.6: the "same branch" rule (R3b) reads the branch of the folder a run starts from with real git, and ignores a detached HEAD, a folder that is
// not a repository and the repository's default branch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentBranch, isDefaultBranch } from "../agents.mjs";
import { createRunBinder } from "./runItem.mjs";
import { P, runWorld } from "./runItemWorld.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();

/** A repository on `main` with one commit and a `feature` branch; the folders to start runs from are returned by name. */
function repos(t) {
  const root = mkdtempSync(join(tmpdir(), "manta-work-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  git(repo, "branch", "feature");
  const detached = join(root, "detached");
  git(repo, "worktree", "add", "-q", "--detach", detached);
  const onFeature = join(root, "on-feature");
  git(repo, "worktree", "add", "-q", onFeature, "feature");
  const plain = join(root, "plain");
  mkdirSync(plain);
  return { repo, onFeature, detached, plain, missing: join(root, "nothing-here") };
}

test("A1.6 the branch read: a branch, the default branch, a detached HEAD, a folder that is no repository, a folder that is not there", async (t) => {
  const r = repos(t);
  assert.equal(await currentBranch(r.onFeature), "feature");
  assert.equal(await currentBranch(r.repo), "main");
  assert.equal(await currentBranch(r.detached), null);
  assert.equal(await currentBranch(r.plain), null);
  assert.equal(await currentBranch(r.missing), null);
  assert.equal(await isDefaultBranch(r.repo, "main"), true);
  assert.equal(await isDefaultBranch(r.onFeature, "feature"), false);
});

test("A1.6 R3b matches an earlier run's branch from a folder on it, and nothing else files-over it", async (t) => {
  const r = repos(t);
  const w = runWorld(t);
  const binder = createRunBinder({ seam: w.engine.workSeam, now: () => w.now, log: { warn() {} }, identify: async () => ({ slug: P }), branchOf: currentBranch, isDefaultBranch });
  // earlier runs: one on `feature`, one whose branch is `main` (a read-only run in the default branch's own folder records no branch, but a bad row must still not match)
  const onFeature = w.job({ branch: "feature", title: "Feature work" });
  const onMain = w.job({ branch: "main", title: "Main work" });
  const feature = (await binder.bindRun(onFeature)).item;
  const main = (await binder.bindRun(onMain)).item;
  const start = async (parentDirectory, title) => (await binder.bindRun(w.job({ parentDirectory, title }))).item;
  assert.equal((await start(r.onFeature, "Look again")).id, feature.id, "the folder is on an earlier run's branch");
  for (const [folder, why] of [[r.repo, "the default branch"], [r.detached, "a detached HEAD"], [r.plain, "no repository"], [r.missing, "no folder"]]) {
    const filed = await start(folder, `Fresh work for ${why}`);
    assert.notEqual(filed.id, feature.id, why);
    assert.notEqual(filed.id, main.id, why);
    assert.equal(filed.how, "filed", why);
  }
});
