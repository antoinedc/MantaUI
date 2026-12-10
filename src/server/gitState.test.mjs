import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitRunner } from "./gitExec.mjs";
import { checkoutState, hasNothingToBranchFrom, HAS_COMMIT, NO_COMMIT, NO_REPOSITORY } from "./gitState.mjs";

// Real folders and real git, through the same runner the server uses.
const gitRun = createGitRunner();
const stateOf = (dir) => checkoutState((args) => gitRun(["-C", dir, ...args]));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });

test("a plain folder is no repository, a fresh repository has no commit, and one commit makes it a checkout git can branch from", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manta-gitstate-"));
  try {
    await writeFile(join(dir, "handbook.md"), "hello\n");
    assert.equal(await stateOf(dir), NO_REPOSITORY);
    assert.equal(hasNothingToBranchFrom(NO_REPOSITORY), true);

    git(dir, "init", "-q");
    assert.equal(await stateOf(dir), NO_COMMIT, "git init alone leaves nothing to branch from");
    assert.equal(hasNothingToBranchFrom(NO_COMMIT), true);

    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "first");
    assert.equal(await stateOf(dir), HAS_COMMIT);
    assert.equal(hasNothingToBranchFrom(HAS_COMMIT), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a git failure that says nothing about the folder is thrown, never read as 'no repository'", async () => {
  for (const message of ["git exited 128: fatal: detected dubious ownership in repository at '/x'", "git rev-parse timed out after 60s"]) {
    await assert.rejects(checkoutState(async () => { throw new Error(message); }), (e) => e.message === message);
  }
});

test("both runner shapes are understood: an execFile error (code, stderr) and the server runner's 'git exited N'", async () => {
  const execFileError = (code, stderr) => Object.assign(new Error("Command failed: git rev-parse"), { code, stderr });
  assert.equal(await checkoutState(async () => { throw execFileError(1, ""); }), NO_COMMIT);
  assert.equal(await checkoutState(async () => { throw execFileError(128, "fatal: not a git repository (or any of the parent directories): .git"); }), NO_REPOSITORY);
  assert.equal(await checkoutState(async () => { throw new Error("git exited 1: "); }), NO_COMMIT);
});
