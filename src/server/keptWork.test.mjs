// keptWork.mjs (tracker #642, brief B4 of docs/reviews/2026-12-22-fix-design-no-trash-left-behind.md). Real git repositories in a throwaway folder.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitRun } from "./gitExec.mjs";
import { KEPT_MAX_AGE_MS, createKeptWork } from "./keptWork.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const statusOf = (dir) => git(dir, "status", "--porcelain", "--untracked-files=all");
const refs = (repo) => git(repo, "for-each-ref", "--format=%(refname)", "refs/manta/kept").split("\n").filter(Boolean);
const keptWork = createKeptWork({ git: gitRun });

async function sandbox(t) {
  const top = await realpath(await mkdtemp(join(tmpdir(), "kept-test-")));
  t.after(() => rm(top, { recursive: true, force: true }));
  const repo = join(top, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [name, text] of [["edit.txt", "one\n"], ["gone.txt", "gone\n"], ["staged-gone.txt", "sg\n"], ["run.sh", "echo\n"], ["both.txt", "v1\n"], [".gitignore", "node_modules/\n*.log\n"]]) await writeFile(join(repo, name), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(top, "repo-task");
  git(repo, "worktree", "add", "-q", "-b", "task", wt);
  return { top, repo, wt };
}

/** The design's matrix: edit, delete, staged delete, mode change, staged file, partly staged, symlink, new file, and an ignored one. */
async function dirty(wt) {
  await writeFile(join(wt, "edit.txt"), "two\n");
  await rm(join(wt, "gone.txt"));
  git(wt, "rm", "-q", "staged-gone.txt");
  await chmod(join(wt, "run.sh"), 0o755);
  await writeFile(join(wt, "staged.txt"), "staged\n");
  git(wt, "add", "staged.txt");
  await writeFile(join(wt, "both.txt"), "v2 staged\n");
  git(wt, "add", "both.txt");
  await writeFile(join(wt, "both.txt"), "v3 not staged\n");
  await symlink("edit.txt", join(wt, "link"));
  await mkdir(join(wt, "dir"));
  await writeFile(join(wt, "dir", "new file.txt"), "new\n");
  await writeFile(join(wt, "debug.log"), "ignored\n");
}

const putBack = async ({ repo, wt }, taskId) => {
  const kept = await keptWork.find(repo, taskId);
  git(repo, "worktree", "add", "-q", wt, kept.branch);
  await keptWork.apply(wt, kept);
  return kept;
};

test("save touches neither folder nor branch; removing and restoring gives back the same status and content", async (t) => {
  const s = await sandbox(t);
  await dirty(s.wt);
  const before = statusOf(s.wt);
  const head = git(s.wt, "rev-parse", "HEAD");
  assert.equal(await keptWork.save({ worktree: s.wt, taskId: "aaaa1111", savedAt: Date.now() }), null);
  assert.equal(statusOf(s.wt), before, "the folder is as it was");
  assert.equal(git(s.wt, "rev-parse", "HEAD"), head);
  assert.deepEqual(refs(s.repo), ["refs/manta/kept/aaaa1111"]);

  await keptWork.remove(s.repo, s.wt);
  assert.equal(existsSync(s.wt), false);
  assert.match(git(s.repo, "branch", "--list", "task"), /task/);

  await putBack(s, "aaaa1111");
  assert.equal(statusOf(s.wt), before);
  assert.equal(await readFile(join(s.wt, "both.txt"), "utf8"), "v3 not staged\n");
  assert.equal(git(s.wt, "show", ":both.txt"), "v2 staged\n");
  assert.equal(await readFile(join(s.wt, "dir", "new file.txt"), "utf8"), "new\n");
  assert.equal(existsSync(join(s.wt, "debug.log")), false, "ignored files are not saved");
});

test("a commit no branch holds is saved and comes back detached", async (t) => {
  const s = await sandbox(t);
  git(s.wt, "checkout", "-q", "--detach");
  await writeFile(join(s.wt, "c.txt"), "c\n");
  git(s.wt, "add", "c.txt");
  git(s.wt, "commit", "-q", "-m", "detached");
  const head = git(s.wt, "rev-parse", "HEAD").trim();
  assert.equal(await keptWork.save({ worktree: s.wt, taskId: "bbbb2222", savedAt: Date.now() }), null);
  await keptWork.remove(s.repo, s.wt);
  const kept = await keptWork.find(s.repo, "bbbb2222");
  assert.equal(kept.branch, null);
  assert.equal(kept.head, head);
  assert.equal(kept.machine, undefined, "saved by the box");
});

for (const [name, reason, make] of [
  ["unmerged files", "unsaved-in-progress", async ({ repo, wt }) => {
    await writeFile(join(repo, "edit.txt"), "main side\n");
    git(repo, "commit", "-qam", "main");
    await writeFile(join(wt, "edit.txt"), "task side\n");
    git(wt, "commit", "-qam", "task");
    assert.throws(() => git(wt, "merge", "-q", "main"));
  }],
  ["a rebase in progress", "unsaved-in-progress", async ({ repo, wt }) => {
    await writeFile(join(repo, "edit.txt"), "main side\n");
    git(repo, "commit", "-qam", "main");
    await writeFile(join(wt, "edit.txt"), "task side\n");
    git(wt, "commit", "-qam", "task");
    assert.throws(() => git(wt, "rebase", "-q", "main"));
    git(wt, "checkout", "--theirs", "edit.txt");
    git(wt, "add", "edit.txt"); // resolved, not continued
  }],
  ["a file only marked to be added", "unsaved-in-progress", async ({ wt }) => {
    await writeFile(join(wt, "later.txt"), "x\n");
    git(wt, "add", "-N", "later.txt");
  }],
  ["a nested repository", "unsaved-nested-repo", async ({ wt }) => {
    await mkdir(join(wt, "inner"));
    git(join(wt, "inner"), "init", "-q");
    await writeFile(join(wt, "inner", "f"), "f\n");
  }],
  ["201 MB of new files", "unsaved-too-large", async ({ wt }) => {
    await writeFile(join(wt, "big.bin"), "");
    await truncate(join(wt, "big.bin"), 201 * 1024 * 1024);
  }],
]) {
  test(`${name}: not saved (${reason})`, async (t) => {
    const s = await sandbox(t);
    await make(s);
    const before = statusOf(s.wt);
    assert.equal(await keptWork.save({ worktree: s.wt, taskId: "cccc3333", savedAt: Date.now() }), reason);
    assert.deepEqual(refs(s.repo), []);
    assert.equal(statusOf(s.wt), before);
  });
}

test("a write that fails during save (full disk) says save-failed, leaves no reference and no temporary file", async (t) => {
  const s = await sandbox(t);
  await dirty(s.wt);
  const failing = createKeptWork({
    git: (args, opts) => (args.includes("commit-tree") ? Promise.reject(new Error("git exited 128: fatal: No space left on device")) : gitRun(args, opts)),
    warn: () => {},
  });
  assert.equal(await failing.save({ worktree: s.wt, taskId: "dddd4444", savedAt: Date.now() }), "save-failed");
  assert.deepEqual(refs(s.repo), []);
  const admin = git(s.wt, "rev-parse", "--absolute-git-dir").trim();
  assert.deepEqual(readdirSync(admin).filter((f) => f.startsWith("manta-kept")), []);
});

test("saving again after a removal cut half way keeps the first, complete state; a changed state keeps both", async (t) => {
  const s = await sandbox(t);
  await dirty(s.wt);
  const before = statusOf(s.wt);
  const save = () => keptWork.save({ worktree: s.wt, taskId: "eeee5555", savedAt: Date.now() });
  assert.equal(await save(), null);
  const treeOf = async () => git(s.repo, "rev-parse", `${(await keptWork.find(s.repo, "eeee5555")).sha}^{tree}`);
  const first = await treeOf();
  await rm(join(s.wt, "dir"), { recursive: true }); // what an interrupted `git worktree remove` leaves
  await rm(join(s.wt, "edit.txt"));
  assert.equal(await save(), null);
  assert.equal(await treeOf(), first);
  assert.equal(refs(s.repo).length, 1);
  await keptWork.remove(s.repo, s.wt);
  await putBack(s, "eeee5555");
  assert.equal(statusOf(s.wt), before);

  await writeFile(join(s.wt, "newer.txt"), "newer\n");
  assert.equal(await save(), null);
  assert.notEqual(await treeOf(), first);
  assert.equal(refs(s.repo).length, 2, "the earlier state is still held");
});

test("a saved state is dropped 30 days after it was saved, not before", async (t) => {
  const s = await sandbox(t);
  const now = Date.now();
  await dirty(s.wt);
  const day = 24 * 3600 * 1000;
  await keptWork.save({ worktree: s.wt, taskId: "old00000", savedAt: now - 31 * day });
  await keptWork.save({ worktree: s.wt, taskId: "young000", savedAt: now - 29 * day });
  assert.equal(KEPT_MAX_AGE_MS, 30 * day);
  assert.equal(await keptWork.expire(join(s.repo, ".git"), now), 1);
  assert.deepEqual(refs(s.repo), ["refs/manta/kept/young000"]);
});

test("installed packages git ignores are removed; other ignored files stay", async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.wt, "node_modules", "x"), { recursive: true });
  await writeFile(join(s.wt, "node_modules", "x", "i.js"), "1\n");
  await mkdir(join(s.wt, "sub", "node_modules"), { recursive: true });
  await writeFile(join(s.wt, "sub", "node_modules", "i.js"), "1\n");
  await writeFile(join(s.wt, "sub", "kept.txt"), "mine\n");
  await writeFile(join(s.wt, "debug.log"), "mine\n");
  assert.equal(await keptWork.removePackages(s.wt), true);
  assert.equal(existsSync(join(s.wt, "node_modules")), false);
  assert.equal(existsSync(join(s.wt, "sub", "node_modules")), false);
  assert.equal(existsSync(join(s.wt, "sub", "kept.txt")), true);
  assert.equal(existsSync(join(s.wt, "debug.log")), true);
});

test("a sparse checkout comes back with the same status: files outside it are not shown as deleted", async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.repo, "in"));
  await mkdir(join(s.repo, "out"));
  await writeFile(join(s.repo, "in", "f"), "in\n");
  await writeFile(join(s.repo, "out", "f"), "out\n");
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "folders");
  git(s.repo, "sparse-checkout", "set", "in");
  const wt = join(s.top, "repo-sparse");
  git(s.repo, "worktree", "add", "-q", "-b", "sparse", wt);
  await writeFile(join(wt, "in", "f"), "edited\n");
  await writeFile(join(wt, "in", "new"), "new\n");
  const before = statusOf(wt);
  assert.equal(await keptWork.save({ worktree: wt, taskId: "ffff6666", savedAt: Date.now() }), null);
  await keptWork.remove(s.repo, wt);
  await putBack({ repo: s.repo, wt }, "ffff6666");
  assert.equal(statusOf(wt), before);
  assert.equal(existsSync(join(wt, "out", "f")), false);
});

test("a file modified since the last save is saved anew, not taken for the same state", async (t) => {
  const s = await sandbox(t);
  await dirty(s.wt);
  const save = () => keptWork.save({ worktree: s.wt, taskId: "abab7777", savedAt: Date.now() });
  assert.equal(await save(), null);
  await writeFile(join(s.wt, "edit.txt"), "three\n");
  assert.equal(await save(), null);
  assert.equal(refs(s.repo).length, 2);
  await keptWork.remove(s.repo, s.wt);
  await putBack(s, "abab7777");
  assert.equal(await readFile(join(s.wt, "edit.txt"), "utf8"), "three\n");
});

test("saving the same state again starts its 30 days again", async (t) => {
  const s = await sandbox(t);
  const now = Date.now();
  await dirty(s.wt);
  const save = (savedAt) => keptWork.save({ worktree: s.wt, taskId: "cdcd8888", savedAt });
  assert.equal(await save(now - 29 * 24 * 3600 * 1000), null);
  assert.equal(await save(now), null);
  assert.equal(await keptWork.expire(join(s.repo, ".git"), now + 2 * 24 * 3600 * 1000), 0);
  assert.equal(refs(s.repo).length, 1);
});
