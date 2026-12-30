// saveWork.mjs, the save a machine makes (spec 2026-12-29-save-leftovers-from-machines, "in the plain save"). Real git repositories in a
// throwaway folder; what was saved is laid over a fresh checkout of another clone, as a follow-up would find it.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitRun } from "../server/gitExec.mjs";
import { createKeptWork } from "../server/keptWork.mjs";
import { createSaveWork } from "./saveWork.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sha = (cwd, rev = "HEAD") => git(cwd, "rev-parse", rev).trim();
const statusOf = (dir) => git(dir, "status", "--porcelain", "--untracked-files=all");
const { saveAnyway } = createSaveWork({ git: gitRun, addTimeoutMs: 60_000 });
const kept = createKeptWork({ git: gitRun });

/** A machine's clone on the task's branch; `base` is what the box holds. */
async function machine(t) {
  const top = await realpath(await mkdtemp(join(tmpdir(), "save-test-")));
  t.after(() => rm(top, { recursive: true, force: true }));
  const repo = join(top, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [name, text] of [["edit.txt", "one\n"], ["gone.txt", "gone\n"], ["both.txt", "v1\n"], [".gitignore", "*.log\n"]]) await writeFile(join(repo, name), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "checkout", "-q", "-b", "task");
  const base = sha(repo);
  const save = () => saveAnyway({ worktree: repo, taskId: "job-1", savedAt: Date.now(), have: [base] });
  return { top, repo, base, save };
}

async function write(dir, path, text) {
  await mkdir(join(dir, path, ".."), { recursive: true });
  await writeFile(join(dir, path), text);
}

/** The saved state laid over a fresh checkout of its HEAD, in a clone of its own. */
async function restore({ top, repo }, state) {
  const fresh = join(top, "fresh");
  execFileSync("git", ["clone", "-q", "--no-local", repo, fresh], { stdio: "pipe" });
  git(fresh, "fetch", "-q", "origin", "refs/manta/kept/job-1:refs/manta/kept/job-1");
  const found = await kept.find(fresh, "job-1");
  assert.equal(found.sha, state.sha);
  git(fresh, "checkout", "-q", "--detach", found.head);
  await kept.apply(fresh, found);
  return fresh;
}
const read = (dir, path) => readFile(join(dir, path), "utf8");

test("it imports only Node's own modules: the box sends the file to machines as it is", async () => {
  const source = await readFile(new URL("./saveWork.mjs", import.meta.url), "utf8");
  const imported = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.ok(imported.length);
  assert.deepEqual(imported.filter((m) => !m.startsWith("node:")), []);
});

test("nothing to save: a clean folder whose commits the box holds, ignored files aside", async (t) => {
  const s = await machine(t);
  await write(s.repo, "debug.log", "ignored\n");
  assert.equal(await s.save(), null);
});

test("edits, deletions, staged, new and binary files come back on a fresh checkout; the folder and branch are untouched", async (t) => {
  const s = await machine(t);
  await write(s.repo, "edit.txt", "two\n");
  await rm(join(s.repo, "gone.txt"));
  await write(s.repo, "both.txt", "v2 staged\n");
  git(s.repo, "add", "both.txt");
  await write(s.repo, "both.txt", "v3 not staged\n");
  await write(s.repo, "dir/new file.txt", "new\n");
  await writeFile(join(s.repo, "pic.bin"), Buffer.from([0, 255, 1, 0]));
  const before = statusOf(s.repo);
  const state = await s.save();
  assert.deepEqual(Object.keys(state), ["sha"], "saved whole");
  assert.equal(statusOf(s.repo), before);
  assert.equal(sha(s.repo), s.base);

  const fresh = await restore(s, state);
  assert.equal(statusOf(fresh), before);
  assert.equal(git(fresh, "show", ":both.txt"), "v2 staged\n");
  assert.equal(await read(fresh, "dir/new file.txt"), "new\n");
  assert.deepEqual([...(await readFile(join(fresh, "pic.bin")))], [0, 255, 1, 0]);
});

test("commits of other branches and of a detached HEAD come with the reference", async (t) => {
  const s = await machine(t);
  git(s.repo, "checkout", "-q", "-b", "side");
  await write(s.repo, "side.txt", "side\n");
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "side");
  const side = sha(s.repo);
  git(s.repo, "checkout", "-q", "--detach", "task");
  await write(s.repo, "loose.txt", "loose\n");
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "loose");
  const loose = sha(s.repo);
  const state = await s.save();
  const fresh = await restore(s, state);
  // (only the kept reference was fetched on top of the branches: a detached commit is on no branch)
  assert.equal(sha(fresh, `${state.sha}^1`), loose);
  assert.equal(git(fresh, "show", `${side}:side.txt`), "side\n");
  git(fresh, "merge-base", "--is-ancestor", side, state.sha);
});

test("the task's branch that the box does not hold rides along when another branch is checked out", async (t) => {
  const s = await machine(t);
  await write(s.repo, "done.txt", "done\n");
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "not delivered");
  const tip = sha(s.repo);
  git(s.repo, "checkout", "-q", "main");
  const state = await s.save();
  git(s.repo, "merge-base", "--is-ancestor", tip, state.sha);
});

test("stash entries come with the reference, their new files too; the folder and the stash are untouched", async (t) => {
  const s = await machine(t);
  await write(s.repo, "edit.txt", "stashed edit\n");
  git(s.repo, "stash", "-q");
  await write(s.repo, "new.txt", "stashed new file\n");
  git(s.repo, "stash", "-q", "-u");
  const [second, first] = git(s.repo, "stash", "list", "--format=%H").trim().split("\n");
  const state = await s.save();
  assert.deepEqual(Object.keys(state), ["sha"], "saved whole");
  assert.equal(git(s.repo, "stash", "list", "--format=%H"), `${second}\n${first}\n`);
  assert.equal(statusOf(s.repo), "");
  const fresh = await restore(s, state);
  git(fresh, "stash", "apply", "-q", first);
  git(fresh, "stash", "apply", "-q", second);
  assert.equal(await read(fresh, "edit.txt"), "stashed edit\n");
  assert.equal(await read(fresh, "new.txt"), "stashed new file\n");
});

test("a stash made with --all is carried without the files git ignores", async (t) => {
  const s = await machine(t);
  await write(s.repo, "edit.txt", "stashed edit\n");
  await write(s.repo, "new.txt", "stashed new file\n");
  await write(s.repo, "debug.log", "ignored\n");
  git(s.repo, "stash", "-q", "--all");
  const whole = sha(s.repo, "refs/stash^3");
  const state = await s.save();
  const fresh = await restore(s, state);
  assert.throws(() => git(fresh, "cat-file", "-e", whole), "the commit that holds the ignored file did not come");
  git(fresh, "stash", "apply", "-q", `${state.sha}^2^2`);
  assert.equal(await read(fresh, "edit.txt"), "stashed edit\n");
  assert.equal(await read(fresh, "new.txt"), "stashed new file\n");
  assert.equal(existsSync(join(fresh, "debug.log")), false);
});

test("a stash entry over the size limit stays behind and is named; the rest is saved", async (t) => {
  const s = await machine(t);
  const MB = 1024 * 1024;
  await write(s.repo, "huge.bin", "");
  await truncate(join(s.repo, "huge.bin"), 201 * MB);
  git(s.repo, "stash", "-q", "-u");
  await write(s.repo, "small.txt", "small\n");
  const state = await s.save();
  assert.deepEqual(state.left, { count: 1, files: [{ path: "stash@{0}", bytes: 201 * MB }] });
  assert.equal(git(s.repo, "show", `${state.sha}:small.txt`), "small\n");
  assert.throws(() => git(s.repo, "merge-base", "--is-ancestor", "refs/stash", state.sha));
});

async function conflict(s) {
  git(s.repo, "checkout", "-q", "-b", "other", s.base);
  await write(s.repo, "edit.txt", "theirs\n");
  git(s.repo, "commit", "-q", "-am", "theirs");
  const theirs = sha(s.repo);
  git(s.repo, "checkout", "-q", "task");
  await write(s.repo, "edit.txt", "ours\n");
  git(s.repo, "commit", "-q", "-am", "ours");
  return theirs;
}

test("a half-done merge is saved as the files are, conflict marks included, with the other side as a parent", async (t) => {
  const s = await machine(t);
  const theirs = await conflict(s);
  assert.throws(() => git(s.repo, "merge", "-q", "other"));
  // (the other branch is gone: only the merge still names its commit)
  git(s.repo, "branch", "-q", "-D", "other");
  const before = statusOf(s.repo);
  const state = await s.save();
  assert.deepEqual(state.notes, ["a merge was half done"]);
  assert.equal(state.left, undefined);
  assert.equal(statusOf(s.repo), before, "the merge is still half done in the folder");
  git(s.repo, "merge-base", "--is-ancestor", theirs, state.sha);
  const fresh = await restore(s, state);
  assert.match(await read(fresh, "edit.txt"), /<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other/);
});

test("a half-done rebase is saved", async (t) => {
  const s = await machine(t);
  await conflict(s);
  assert.throws(() => git(s.repo, "rebase", "-q", "other"));
  const state = await s.save();
  assert.deepEqual(state.notes, ["a rebase was half done"]);
  assert.match(git(s.repo, "show", `${state.sha}:edit.txt`), /<<<<<<< /);
});

test("a file only marked to be added comes back with its content", async (t) => {
  const s = await machine(t);
  await write(s.repo, "later.txt", "later\n");
  git(s.repo, "add", "-N", "later.txt");
  const state = await s.save();
  assert.equal(state.left, undefined);
  assert.equal(await read(await restore(s, state), "later.txt"), "later\n");
});

async function innerRepo(s, path) {
  const dir = join(s.repo, path);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  await write(dir, "lib.txt", "lib\n");
  await write(dir, ".gitignore", "built/\n");
  await write(dir, "built/out.txt", "out\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "lib");
  await write(dir, "uncommitted.txt", "u\n");
  return dir;
}

for (const [how, prepare] of [
  ["left untracked", () => {}],
  ["without a commit of its own", async (s) => git(join(s.repo, "vendor/lib"), "update-ref", "-d", "HEAD")],
  ["added as a pointer", (s) => git(s.repo, "add", "vendor/lib")],
  ["committed as a pointer", (s) => (git(s.repo, "add", "vendor/lib"), git(s.repo, "commit", "-q", "-m", "pointer"))],
]) {
  test(`a repository inside the folder, ${how}, is saved by its files and its own ignore rules`, async (t) => {
    const s = await machine(t);
    await innerRepo(s, "vendor/lib");
    await prepare(s);
    const state = await s.save();
    assert.deepEqual(state.notes, ["vendor/lib: its files are saved, its own commit history is not"]);
    assert.equal(state.left, undefined);
    const fresh = await restore(s, state);
    assert.equal(await read(fresh, "vendor/lib/lib.txt"), "lib\n");
    assert.equal(await read(fresh, "vendor/lib/uncommitted.txt"), "u\n");
    assert.equal(existsSync(join(fresh, "vendor/lib/built")), false);
    assert.equal(existsSync(join(fresh, "vendor/lib/.git")), false);
  });
}

test("a submodule with changes makes the save not whole; an unchanged one does not", async (t) => {
  const s = await machine(t);
  const lib = await mkdtemp(join(s.top, "lib-"));
  git(lib, "init", "-q", "-b", "main");
  await write(lib, "lib.txt", "lib\n");
  git(lib, "add", "-A");
  git(lib, "commit", "-q", "-m", "lib");
  git(s.repo, "submodule", "add", "-q", lib, "sub");
  git(s.repo, "commit", "-q", "-m", "sub");
  const unchanged = await saveAnyway({ worktree: s.repo, taskId: "job-1", savedAt: Date.now(), base: sha(s.repo), have: [sha(s.repo)] });
  assert.equal(unchanged, null);
  await write(s.repo, "sub/lib.txt", "changed\n");
  assert.deepEqual((await s.save()).left, { count: 1, files: [{ path: "sub", bytes: 0 }] });
  git(join(s.repo, "sub"), "commit", "-q", "-am", "only in the submodule");
  git(s.repo, "add", "sub");
  assert.deepEqual((await s.save()).left, { count: 1, files: [{ path: "sub", bytes: 0 }] });
});

test("over 200 MB of new files: the biggest stay behind, the rest is saved and what is left is named", async (t) => {
  const s = await machine(t);
  const MB = 1024 * 1024;
  for (const [name, mb] of [["huge.bin", 201], ["staged.bin", 202], ["marked.bin", 203]]) {
    await write(s.repo, name, "");
    await truncate(join(s.repo, name), mb * MB);
  }
  // (staged and marked by their names only: hashing them is not what is tested)
  git(s.repo, "add", "-N", "marked.bin");
  await write(s.repo, "small.txt", "small\n");
  await write(s.repo, "edit.txt", "two\n");
  git(s.repo, "add", "staged.bin");
  const state = await s.save();
  assert.deepEqual(state.left, {
    count: 3,
    files: [
      { path: "marked.bin", bytes: 203 * MB },
      { path: "staged.bin", bytes: 202 * MB },
      { path: "huge.bin", bytes: 201 * MB },
    ],
  });
  assert.equal(git(s.repo, "ls-tree", "-r", "--name-only", state.sha), ".gitignore\nboth.txt\nedit.txt\ngone.txt\nsmall.txt\n");
  assert.equal(git(s.repo, "ls-tree", "-r", "--name-only", `${state.sha}^2`), ".gitignore\nboth.txt\nedit.txt\ngone.txt\n");
  assert.equal(existsSync(join(s.repo, "huge.bin")), true, "the folder keeps it");
});

test("only the first 20 files left behind are named; all are counted", async (t) => {
  const s = await machine(t);
  for (let i = 0; i < 25; i++) {
    await write(s.repo, `b${i}.bin`, "");
    await truncate(join(s.repo, `b${i}.bin`), 201 * 1024 * 1024);
  }
  const { left } = await s.save();
  assert.equal(left.count, 25);
  assert.equal(left.files.length, 20);
});

test("a second save keeps the earlier state under a name of its own", async (t) => {
  const s = await machine(t);
  await write(s.repo, "a.txt", "a\n");
  const first = await s.save();
  await write(s.repo, "a.txt", "b\n");
  const second = await s.save();
  assert.equal(sha(s.repo, "refs/manta/kept/job-1"), second.sha);
  assert.equal(sha(s.repo, `refs/manta/kept/job-1.${first.sha.slice(0, 12)}`), first.sha);
});

test("a repository inside a repository inside the folder is saved too", async (t) => {
  const s = await machine(t);
  const outer = await innerRepo(s, "vendor/lib");
  await innerRepo({ repo: outer }, "deps/dep");
  const fresh = await restore(s, await s.save());
  assert.equal(await read(fresh, "vendor/lib/deps/dep/uncommitted.txt"), "u\n");
});

/** The task starts from a commit that holds a submodule, `sub`; `base` is that commit. */
async function withSubmodule(t) {
  const s = await machine(t);
  const lib = await mkdtemp(join(s.top, "lib-"));
  git(lib, "init", "-q", "-b", "main");
  await write(lib, "lib.txt", "lib\n");
  git(lib, "add", "-A");
  git(lib, "commit", "-q", "-m", "lib");
  git(s.repo, "submodule", "add", "-q", lib, "sub");
  git(s.repo, "commit", "-q", "-m", "sub");
  const base = sha(s.repo);
  const save = () => saveAnyway({ worktree: s.repo, taskId: "job-1", savedAt: Date.now(), base, have: [base] });
  return { ...s, lib, base, save };
}
const NOT_SUB = { count: 1, files: [{ path: "sub", bytes: 0 }] };

test("an empty submodule checkout is not reported; a draft written into it is, beside what is saved", async (t) => {
  const s = await withSubmodule(t);
  git(s.repo, "submodule", "deinit", "-q", "-f", "sub");
  assert.equal(await s.save(), null);
  await write(s.repo, "sub/draft.txt", "draft\n");
  assert.deepEqual((await s.save())?.left, NOT_SUB);
  await write(s.repo, "edit.txt", "two\n");
  const state = await s.save();
  assert.deepEqual(state.left, NOT_SUB);
  assert.equal(await read(await restore(s, state), "edit.txt"), "two\n");
});

test("a submodule commit whose pointer the parent committed is reported, also when the parent's commit is on the box", async (t) => {
  const s = await withSubmodule(t);
  await write(s.repo, "sub/lib.txt", "changed\n");
  git(join(s.repo, "sub"), "commit", "-q", "-am", "only in the submodule");
  git(s.repo, "commit", "-q", "-am", "pointer");
  const delivered = () => saveAnyway({ worktree: s.repo, taskId: "job-1", savedAt: Date.now(), base: s.base, have: [sha(s.repo)] });
  assert.deepEqual((await delivered())?.left, NOT_SUB);
  git(s.repo, "submodule", "deinit", "-q", "-f", "sub");
  assert.deepEqual((await delivered())?.left, NOT_SUB, "the commit is in no checkout, and on the machine only");
});

test("a changed submodule pointer on another branch is reported", async (t) => {
  const s = await withSubmodule(t);
  git(s.repo, "checkout", "-q", "-b", "side");
  await write(s.repo, "sub/lib.txt", "changed\n");
  git(join(s.repo, "sub"), "commit", "-q", "-am", "only in the submodule");
  git(s.repo, "commit", "-q", "-am", "pointer");
  git(s.repo, "checkout", "-q", "task");
  git(s.repo, "submodule", "update", "-q");
  assert.deepEqual((await s.save()).left, NOT_SUB);
});

test("a draft in a submodule's own empty submodule is reported", async (t) => {
  const s = await withSubmodule(t);
  const deep = await mkdtemp(join(s.top, "deep-"));
  git(deep, "init", "-q", "-b", "main");
  git(deep, "commit", "-q", "--allow-empty", "-m", "deep");
  git(s.lib, "submodule", "add", "-q", deep, "inner");
  git(s.lib, "commit", "-q", "-m", "inner");
  git(join(s.repo, "sub"), "pull", "-q");
  git(s.repo, "commit", "-q", "-am", "bump");
  const base = sha(s.repo);
  const save = () => saveAnyway({ worktree: s.repo, taskId: "job-1", savedAt: Date.now(), base, have: [base] });
  assert.equal(await save(), null);
  await write(s.repo, "sub/inner/draft.txt", "draft\n");
  assert.deepEqual((await save())?.left, NOT_SUB);
});

test("a nested repository's tracked files are saved even when its ignore rules match them; ignored output is not", async (t) => {
  const s = await machine(t);
  const dir = await innerRepo(s, "lib");
  await write(dir, ".gitignore", "built/\nlib.txt\n*.fix\n");
  await write(dir, "data.fix", "fixture\n");
  git(dir, "add", "-f", ".gitignore", "data.fix");
  git(dir, "commit", "-q", "-m", "ignore");
  await write(dir, "lib.txt", "edited\n");
  await write(dir, "other.fix", "output\n");
  assert.match(git(dir, "status", "--porcelain"), / M lib\.txt/);
  const state = await s.save();
  assert.equal(state.left, undefined);
  const fresh = await restore(s, state);
  assert.equal(await read(fresh, "lib/lib.txt"), "edited\n");
  assert.equal(await read(fresh, "lib/data.fix"), "fixture\n");
  assert.equal(existsSync(join(fresh, "lib/other.fix")), false);
  assert.equal(existsSync(join(fresh, "lib/built")), false);
  assert.equal(existsSync(join(fresh, "lib/.git")), false);
});

test("a staged version counts beside the working one, also when the file was deleted after", async (t) => {
  const s = await machine(t);
  const MB = 1024 * 1024;
  for (const [name, mb] of [["shrunk.bin", 201], ["removed.bin", 202]]) {
    await write(s.repo, name, "");
    await truncate(join(s.repo, name), mb * MB);
    git(s.repo, "add", name);
  }
  await write(s.repo, "shrunk.bin", "tiny\n");
  await rm(join(s.repo, "removed.bin"));
  await write(s.repo, "small.txt", "small\n");
  const state = await s.save();
  assert.deepEqual(state.left, {
    count: 2,
    files: [
      { path: "removed.bin", bytes: 202 * MB },
      { path: "shrunk.bin", bytes: 201 * MB + 5 },
    ],
  });
  const fresh = await restore(s, state);
  assert.equal(await read(fresh, "small.txt"), "small\n");
  assert.equal(git(s.repo, "ls-tree", "-r", "--name-only", `${state.sha}^2`), ".gitignore\nboth.txt\nedit.txt\ngone.txt\n");
});

test("a staged and a working version that fit only one at a time are not both taken", async (t) => {
  const s = await machine(t);
  const MB = 1024 * 1024;
  await write(s.repo, "two.bin", "");
  await truncate(join(s.repo, "two.bin"), 120 * MB);
  git(s.repo, "add", "two.bin");
  await truncate(join(s.repo, "two.bin"), 121 * MB);
  assert.deepEqual((await s.save()).left, { count: 1, files: [{ path: "two.bin", bytes: 241 * MB }] });
});
