import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBundles } from "../coordinator/workers/bundles.mjs";
import { createKeptWork } from "../server/keptWork.mjs";
import { createGit } from "./git.mjs";
import { commit, git, makeRemote } from "./testServer.mjs";

// A follow-up round that starts with what an earlier one left: the box's real save and `createBundles`, the machine's real git.
const BINARY = Buffer.from([0, 1, 2, 255, 0, 10]);
const branch = "task/one";

/** The status of a folder, the index and the folder each by its own letter. */
const status = (dir) => git(dir, "status", "--porcelain", "--untracked-files=all");

async function world(t, { seeded = false, prepare } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-restore-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const box = makeRemote(join(root, "box"));
  mkdirSync(join(box.dir, "sub"));
  for (const name of ["edit.txt", "gone.txt", "staged.txt", "sub/gone.txt"]) box.commit(name, `${name}\n`);
  prepare?.(box);
  const base = box.head();
  const kept = createKeptWork({ git: async (args, { env } = {}) => ({ stdout: execFileSync("git", args, { env: { ...process.env, ...env }, encoding: "utf8", stdio: "pipe" }) }) });
  /** What a task left in a folder of the box at `base`, saved → its commit. */
  async function save(taskId, mess) {
    const folder = join(root, `folder-${taskId}`);
    git(box.dir, "worktree", "add", "-q", "--detach", folder, base);
    // left alone by the task, as in a folder older than the second it was checked out in: the save keeps the committed bytes
    if (existsSync(join(folder, "win.md"))) git(folder, "update-index", "--assume-unchanged", "win.md");
    mess(folder);
    assert.equal(await kept.save({ worktree: folder, taskId, savedAt: Date.now() }), null);
    return { folder, sha: git(box.dir, "rev-parse", `refs/manta/kept/${taskId}`) };
  }
  const left = await save("one", (dir) => {
    writeFileSync(join(dir, "edit.txt"), "edited\n");
    rmSync(join(dir, "gone.txt"));
    writeFileSync(join(dir, "staged.txt"), "in the index\n");
    git(dir, "add", "staged.txt");
    writeFileSync(join(dir, "staged.txt"), "in the folder\n");
    writeFileSync(join(dir, "new.txt"), "new\n");
    writeFileSync(join(dir, "blob.bin"), BINARY);
  });

  const store = { tx: (fn) => fn(), getDelivered: () => null, putDelivered: () => {} };
  const bundles = createBundles({ store, repoDir: () => box.dir, tmpRoot: () => join(root, "box-tmp"), fetchForge: async () => ({ repo: box.dir, branch: "main" }) });
  const asked = [];
  let run;
  let down = false;
  const api = async (path) => {
    const url = new URL(path, "http://box");
    asked.push(url.pathname);
    if (down) return new Response("no", { status: 500 });
    let body = null;
    const sent = await bundles.base(run, (url.searchParams.get("have") ?? "").split(",").filter(Boolean), async (stream) => {
      body = Buffer.concat(await stream.toArray());
    });
    return new Response(sent ? body : null, { status: sent ? 200 : 204 });
  };
  const repo = join(root, "machine", "repo");
  if (seeded) execFileSync("git", ["clone", "-q", "--no-local", "--single-branch", box.dir, repo]);
  const warnings = [];
  const machine = createGit({ repo, api, tmp: join(root, "tmp"), log: (_, m) => warnings.push(m) });
  /** The machine is replaced: the same place, nothing of the earlier one in it. */
  const fresh = () => rmSync(repo, { recursive: true, force: true });
  const checkout = (saved, baseSha = base) => {
    const workdir = { source: "bundle", branch, baseSha, ...(saved ? { kept: saved } : {}) };
    run = { key: "j:2", params: { workdir } };
    return machine.checkout({ jobId: "j", attempt: 2, workdir });
  };
  return { box, base, repo, machine, left, save, checkout, asked, warnings, fresh, goDown: () => (down = true), goUp: () => (down = false) };
}

function cameBack(w) {
  assert.equal(status(w.repo), status(w.left.folder));
  assert.equal(readFileSync(join(w.repo, "edit.txt"), "utf8"), "edited\n");
  assert.equal(existsSync(join(w.repo, "gone.txt")), false);
  assert.equal(git(w.repo, "show", ":staged.txt"), "in the index");
  assert.equal(readFileSync(join(w.repo, "staged.txt"), "utf8"), "in the folder\n");
  assert.equal(readFileSync(join(w.repo, "new.txt"), "utf8"), "new\n");
  assert.deepEqual(readFileSync(join(w.repo, "blob.bin")), BINARY);
  assert.equal(git(w.repo, "rev-parse", `refs/heads/${branch}`), w.base, "no commit on the task's branch");
}

function cleanAt(w, sha) {
  assert.equal(status(w.repo), "");
  assert.equal(git(w.repo, "rev-parse", "HEAD"), sha);
  assert.equal(readFileSync(join(w.repo, "edit.txt"), "utf8"), "edit.txt\n");
}

test("a new machine gets the saved files back, uncommitted", async (t) => {
  const w = await world(t);
  const out = await w.checkout({ sha: w.left.sha, head: w.base });
  assert.equal(out.restored, "applied");
  cameBack(w);
});

test("a machine that already has the base commit still fetches the saved state", async (t) => {
  const w = await world(t, { seeded: true });
  assert.equal((await w.checkout({ sha: w.left.sha, head: w.base })).restored, "applied");
  assert.equal(w.asked.length, 1);
  cameBack(w);
});

test("a folder that applied the save is the truth on the next round: left as it is", async (t) => {
  const w = await world(t);
  const saved = { sha: w.left.sha, head: w.base };
  await w.checkout(saved);
  writeFileSync(join(w.repo, "edit.txt"), "the folder's own\n");
  const asked = w.asked.length;
  assert.equal((await w.checkout(saved)).restored, "there");
  assert.equal(readFileSync(join(w.repo, "edit.txt"), "utf8"), "the folder's own\n");
  assert.equal(w.asked.length, asked);
});

test("a save that did not come is not taken for there on the next round in the same folder; a fresh machine restores it", async (t) => {
  const w = await world(t, { seeded: true });
  const saved = { sha: w.left.sha, head: w.base };
  w.goDown();
  assert.equal((await w.checkout(saved)).restored, "failed");
  for (const round of [2, 3]) {
    assert.equal((await w.checkout(saved)).restored, "failed", `round ${round}`);
    cleanAt(w, w.base);
  }
  w.goUp();
  w.fresh();
  assert.equal((await w.checkout(saved)).restored, "applied");
  cameBack(w);
});

test("a folder a round worked in without the save is left as it is, whether its branch moved or not", async (t) => {
  const w = await world(t);
  await w.checkout();
  writeFileSync(join(w.repo, "edit.txt"), "the folder's own\n");
  assert.equal((await w.checkout({ sha: w.left.sha, head: w.base })).restored, "failed");
  git(w.repo, "commit", "-qam", "more");
  assert.equal((await w.checkout({ sha: w.left.sha, head: w.base })).restored, "moved");
  assert.equal(readFileSync(join(w.repo, "edit.txt"), "utf8"), "the folder's own\n");
  assert.equal(existsSync(join(w.repo, "new.txt")), false);
});

test("the branch moved since the save: nothing is applied", async (t) => {
  const w = await world(t);
  const tip = w.box.commit("later.txt", "l\n");
  assert.equal((await w.checkout({ sha: w.left.sha, head: w.base }, tip)).restored, "moved");
  cleanAt(w, tip);
});

for (const seeded of [false, true]) {
  test(`the box no longer has the commit (machine with the base: ${seeded}): the code comes, and the failure is said`, async (t) => {
    const w = await world(t, { seeded });
    assert.equal((await w.checkout({ sha: "f".repeat(40), head: w.base })).restored, "failed");
    cleanAt(w, w.base);
  });
}

test("the box does not answer and the machine has the base: the round goes on without the saved files", async (t) => {
  const w = await world(t, { seeded: true });
  w.goDown();
  assert.equal((await w.checkout({ sha: w.left.sha, head: w.base })).restored, "failed");
  cleanAt(w, w.base);
  assert.match(w.warnings.join("\n"), /could not be fetched/);
});

test("an apply that fails half way leaves a clean checkout", async (t) => {
  const w = await world(t, { seeded: true });
  // one parent only: the files are laid down, then there is no index to read back
  const broken = git(w.box.dir, "commit-tree", `${w.left.sha}^{tree}`, "-p", w.base, "-m", "broken");
  writeFileSync(join(w.repo, "of-the-image.txt"), "kept\n");
  assert.equal((await w.checkout({ sha: broken, head: w.base })).restored, "failed");
  assert.equal(status(w.repo), "?? of-the-image.txt");
  assert.equal(git(w.repo, "rev-parse", "HEAD"), w.base);
  assert.equal(readFileSync(join(w.repo, "gone.txt"), "utf8"), "gone.txt\n");
  assert.equal(existsSync(join(w.repo, "blob.bin")), false);
  assert.match(w.warnings.join("\n"), /could not be applied/);
});

test("the base bundle carries the named saved state, no other task's", async (t) => {
  const w = await world(t);
  const other = await w.save("two", (dir) => writeFileSync(join(dir, "secret.txt"), "other\n"));
  await w.checkout({ sha: w.left.sha, head: w.base });
  git(w.repo, "cat-file", "-e", w.left.sha);
  assert.throws(() => git(w.repo, "cat-file", "-e", other.sha));
});

test("without saved work, checkout answers as before and brings none", async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.checkout(), { path: w.repo, baseSha: w.base });
  assert.throws(() => git(w.repo, "cat-file", "-e", w.left.sha));
  cleanAt(w, w.base);
});

test("saved work that is not named by commit ids is refused", async (t) => {
  const w = await world(t);
  await assert.rejects(w.checkout({ sha: "--all", head: w.base }), /not a commit id/);
});

/** A save that only deletes one tracked file, in a folder of its own. */
const deletion = (w) => w.save("del", (dir) => rmSync(join(dir, "sub", "gone.txt")));

/** `git` on the PATH becomes a script that runs `script` first and then, unless that exited, the real git. */
function fakeGit(t, script) {
  const bin = mkdtempSync(join(tmpdir(), "manta-fake-git-"));
  const path = process.env.PATH;
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nREAL='${real}'\n${script}\nexec "$REAL" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  const undo = () => {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  };
  t.after(undo);
  return undo;
}
/** Runs `then` in place of the call that lays the saved files down. */
const onApply = (then) => `case "$*" in *"read-tree --reset"*) "$REAL" "$@"; ${then};; esac`;

test("a saved deletion is applied in a folder that can be written", async (t) => {
  const w = await world(t, { seeded: true });
  const saved = await deletion(w);
  assert.equal((await w.checkout({ sha: saved.sha, head: w.base })).restored, "applied");
  assert.equal(existsSync(join(w.repo, "sub", "gone.txt")), false);
  assert.equal(status(w.repo), status(saved.folder));
});

const root = process.getuid?.() === 0 && "root unlinks in a read-only folder; the exit-0 case below covers it";
test("a deletion git cannot make is not called restored", { skip: root }, async (t) => {
  const w = await world(t, { seeded: true });
  const saved = await deletion(w);
  chmodSync(join(w.repo, "sub"), 0o555);
  try {
    assert.equal((await w.checkout({ sha: saved.sha, head: w.base })).restored, "failed");
    assert.equal(readFileSync(join(w.repo, "sub", "gone.txt"), "utf8"), "sub/gone.txt\n");
    cleanAt(w, w.base);
  } finally {
    chmodSync(join(w.repo, "sub"), 0o755);
  }
});

test("git exiting 0 with a file it left behind is not called restored", async (t) => {
  const w = await world(t, { seeded: true });
  const saved = await deletion(w);
  fakeGit(t, onApply(`mkdir -p '${join(w.repo, "sub")}'; echo sub/gone.txt > '${join(w.repo, "sub", "gone.txt")}'; echo "warning: unable to unlink" >&2; exit 0`));
  assert.equal((await w.checkout({ sha: saved.sha, head: w.base })).restored, "failed");
  cleanAt(w, w.base);
  assert.match(w.warnings.join("\n"), /could not be applied/);
});

test("a failed apply that cannot be undone fails the checkout, is not saved, and is not taken for a usable folder", async (t) => {
  const w = await world(t, { seeded: true });
  const undo = fakeGit(t, `${onApply("exit 128")}\nfor a; do [ "$a" = reset ] && { echo "fatal: no space left" >&2; exit 128; }; done`);
  const saved = { sha: w.left.sha, head: w.base };
  await assert.rejects(w.checkout(saved), { code: "half_restored" });
  assert.equal(readFileSync(join(w.repo, "edit.txt"), "utf8"), "edited\n", "the folder is partly restored");
  assert.deepEqual(await w.machine.keep({ jobId: "j", attempt: 2, baseSha: w.base }), { kept: null });
  undo();
  const asked = w.asked.length;
  await assert.rejects(w.checkout(saved), { code: "half_restored" });
  await assert.rejects(w.checkout(), { code: "half_restored" });
  assert.deepEqual(await w.machine.keep({ jobId: "j", attempt: 3, baseSha: w.base }), { kept: null });
  assert.equal(w.asked.length, asked, "nothing was sent");
});

/** A file committed with CRLF under a rule that says LF: git itself reports it as changed when it reads it again. */
function unnormalised(box) {
  box.commit("win.md", "a\r\nb\r\n");
  box.commit(".gitattributes", "*.md text eol=lf\n");
}

test("a repository with a file git sees as changed in any checkout is restored all the same", async (t) => {
  const w = await world(t, { prepare: unnormalised });
  assert.equal(git(w.box.dir, "rev-parse", `${w.left.sha}:win.md`), git(w.box.dir, "rev-parse", `${w.base}:win.md`));
  assert.equal((await w.checkout({ sha: w.left.sha, head: w.base })).restored, "applied");
  assert.equal(readFileSync(join(w.repo, "edit.txt"), "utf8"), "edited\n");
});

test("and a failed apply there is still undone", async (t) => {
  const w = await world(t, { seeded: true, prepare: unnormalised });
  fakeGit(t, onApply("exit 128"));
  assert.equal((await w.checkout({ sha: w.left.sha, head: w.base })).restored, "failed");
  assert.equal(readFileSync(join(w.repo, "edit.txt"), "utf8"), "edit.txt\n");
});
