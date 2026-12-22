// The git lock a running job's worktree carries, against REAL git (the behaviour that matters is git's own refusal).
// The replay of 2026-12-16: a chat cleanup ran `git worktree remove --force <wt>` over a running job's worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAddWorktree, gitRemoveWorktree } from "./local.mjs";
import { gitRun } from "./gitExec.mjs";
import { reconcileV2Jobs } from "./delegate.mjs";
import { jobLockReason, jobLockJobId, parseWorktreeLocks, lockReasonOf, lockJobWorktree, unlockMantaWorktree } from "./worktreeLock.mjs";

async function withRepo(fn) {
  const dir = await mkdtemp(join(tmpdir(), "manta-wtlock-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(repo);
    const sh = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe", encoding: "utf8" });
    sh("init", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a");
    sh("add", ".");
    sh("commit", "-m", "init");
    await fn({ repo, sh });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const refusal = (fn) => {
  try {
    fn();
  } catch (e) {
    return String(e.stderr ?? e.message);
  }
  return null;
};

test("a worktree made for a job is locked at creation, and the commands of 16 Dec refuse or keep it", async () => {
  await withRepo(async ({ repo, sh }) => {
    const { path } = await gitAddWorktree({ cwd: repo, name: "task", lockReason: jobLockReason("job_1") });
    assert.equal(await lockReasonOf(gitRun, repo, path), "manta job job_1 running");

    // `git worktree remove --force <wt>`: refused, the directory stays
    const err = refusal(() => sh("worktree", "remove", "--force", path));
    assert.match(err ?? "", /locked/);
    assert.ok(existsSync(path));

    // the directory removed behind git's back: `git worktree prune` keeps the registration (and says why)
    await rm(path, { recursive: true, force: true });
    sh("worktree", "prune");
    assert.equal(await lockReasonOf(gitRun, repo, path), "manta job job_1 running");
  });
});

test("a worktree made without a lock reason stays unlocked (an interactive session's worktree is not a job's)", async () => {
  await withRepo(async ({ repo }) => {
    const { path } = await gitAddWorktree({ cwd: repo, name: "plain" });
    assert.equal(await lockReasonOf(gitRun, repo, path), null);
  });
});

test("Manta's own remove of an ended run's worktree lifts Manta's lock first; the caller of a plain remove is still refused", async () => {
  await withRepo(async ({ repo }) => {
    const { path } = await gitAddWorktree({ cwd: repo, name: "task", lockReason: jobLockReason("job_2") });
    await assert.rejects(gitRemoveWorktree({ path, force: false }), /locked/);
    assert.ok(existsSync(path));
    assert.deepEqual(await gitRemoveWorktree({ path, force: false }, { unlockManta: true }), { removed: true });
    assert.equal(existsSync(path), false);
  });
});

test("a job's worktree created under MANTA_WORKTREE_ROOT is locked at creation, unlocked, and re-locked in place", async () => {
  await withRepo(async ({ repo, sh }) => {
    const root = join(repo, "..", "data", "worktrees");
    const { path, branch } = await gitAddWorktree(
      { cwd: repo, name: "task", lockReason: jobLockReason("job_root") },
      { env: { MANTA_WORKTREE_ROOT: root } },
    );
    assert.equal(path, join(root, "repo-task"));
    assert.equal(await lockReasonOf(gitRun, repo, path), "manta job job_root running");
    assert.equal(await unlockMantaWorktree(gitRun, repo, path), true);
    assert.equal(await lockReasonOf(gitRun, repo, path), null);
    assert.equal(await lockJobWorktree(gitRun, repo, path, "job_root"), "locked");
    assert.equal(await lockReasonOf(gitRun, repo, path), "manta job job_root running");
    // The restore shape: directory gone while locked, unlock + remove that registration, then add --lock at the same root path from its branch
    await rm(path, { recursive: true, force: true });
    await unlockMantaWorktree(gitRun, repo, path);
    await gitRun(["-C", repo, "worktree", "remove", path]);
    await gitRun(["-C", repo, "worktree", "add", "--lock", "--reason", jobLockReason("job_root"), path, branch]);
    assert.equal(existsSync(path), true);
    assert.equal(await lockReasonOf(gitRun, repo, path), "manta job job_root running");
    assert.deepEqual(await gitRemoveWorktree({ path, force: false }, { unlockManta: true }), { removed: true });
    assert.equal(existsSync(path), false);
  });
});

test("Manta's remove never lifts a lock that is not Manta's", async () => {
  await withRepo(async ({ repo, sh }) => {
    const { path } = await gitAddWorktree({ cwd: repo, name: "theirs" });
    sh("worktree", "lock", "--reason", "on a usb stick", path);
    await assert.rejects(gitRemoveWorktree({ path, force: false }, { unlockManta: true }), /locked/);
    assert.equal(await lockReasonOf(gitRun, repo, path), "on a usb stick");
  });
});

test("lockJobWorktree locks an unlocked worktree once, leaves Manta's and foreign locks alone; unlockMantaWorktree lifts only Manta's", async () => {
  await withRepo(async ({ repo, sh }) => {
    const { path } = await gitAddWorktree({ cwd: repo, name: "task" });
    assert.equal(await lockJobWorktree(gitRun, repo, path, "job_3"), "locked");
    assert.equal(await lockReasonOf(gitRun, repo, path), "manta job job_3 running");
    assert.equal(await lockJobWorktree(gitRun, repo, path, "job_3"), "held");
    assert.equal(await unlockMantaWorktree(gitRun, repo, path), true);
    assert.equal(await lockReasonOf(gitRun, repo, path), null);
    assert.equal(await unlockMantaWorktree(gitRun, repo, path), false, "nothing to lift");

    sh("worktree", "lock", "--reason", "mine", path);
    assert.equal(await lockJobWorktree(gitRun, repo, path, "job_3"), "foreign");
    assert.equal(await unlockMantaWorktree(gitRun, repo, path), false);
    assert.equal(await lockReasonOf(gitRun, repo, path), "mine");
  });
});

test("the reason names the job and only Manta's wording reads back as a job id", () => {
  assert.equal(jobLockJobId(jobLockReason("job_9f")), "job_9f");
  assert.equal(jobLockJobId("manta job x running now"), null);
  assert.equal(jobLockJobId("on a usb stick"), null);
  assert.equal(jobLockJobId(""), null);
});

test("parseWorktreeLocks reads locked entries with and without a reason", () => {
  const out = parseWorktreeLocks(
    "worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /wt/a\nHEAD bbb\nbranch refs/heads/a\nlocked manta job j1 running\n\nworktree /wt/b\nHEAD ccc\ndetached\nlocked\n",
  );
  assert.deepEqual([...out.entries()], [["/wt/a", "manta job j1 running"], ["/wt/b", ""]]);
});

// (with the folders above it gone too, its disk may not be mounted: it is not put back, tracker #242)
for (const [what, parts, back] of [["its folder", ["repo-task"], true], ["its folder and the folders above it", ["gone", "deeper", "repo-task"], false]]) {
  test(`${back ? "putting" : "not putting"} a job's worktree back after ${what} disappeared forgets no other missing worktree (an unmounted volume)`, async () => {
    await withRepo(async ({ repo, sh }) => {
      const path = join(repo, "..", ...parts);
      sh("worktree", "add", "-q", "--lock", "--reason", jobLockReason("job_r"), "-b", "job/r", path);
      const away = join(repo, "..", "volume", "away");
      sh("worktree", "add", "-q", "-b", "job/away", away);
      await rm(join(repo, "..", parts[0]), { recursive: true, force: true });
      await rm(join(repo, "..", "volume"), { recursive: true, force: true });
      let jobs = [{ id: "job_r", engine: "v2", status: "running", launchState: "running", childSessionID: "ses_r", parentDirectory: repo, worktree: path, branch: "job/r" }];

      await reconcileV2Jobs({ load: async () => jobs, save: async (next) => { jobs = next; }, gitRun });

      assert.equal(existsSync(path), back);
      assert.ok(sh("worktree", "list", "--porcelain").includes(`/${parts.join("/")}\n`), "the job's own registration is there");
      assert.equal(await lockReasonOf(gitRun, repo, path), "manta job job_r running");
      assert.match(sh("worktree", "list", "--porcelain").toString(), /\/volume\/away\n/, "the other registration is still there");
    });
  });
}
