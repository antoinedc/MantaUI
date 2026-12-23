import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureParentFolder } from "./parentFolder.mjs";
import { markTaskWorktree } from "./worktreeLock.mjs";

/** A box with one chat whose folder is gone, the project's main folder, the work's own folder and another project's. */
async function box(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "manta-parent-folder-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = (name) => join(root, name);
  for (const name of ["app", "app/routine", "other"]) await mkdir(dir(name), { recursive: true });
  const chat = { id: "ses_chat", directory: dir("deleted") };
  const w = { root, dir, chat, moves: [], active: [], projects: new Map([[dir("app"), "app"], [dir("app/routine"), "app"], [dir("other"), "other"]]), mains: { app: [dir("app")] } };
  w.deps = {
    readSession: async (id) => (id === chat.id ? { state: "found", session: { id, directory: chat.directory } } : { state: "missing" }),
    listActiveIds: async () => w.active,
    moveSession: async (id, to) => {
      w.moves.push([id, to]);
      await new Promise((r) => setTimeout(r, 10));
      chat.directory = to;
    },
    projectOf: async (d) => w.projects.get(d) ?? null,
    projectFolders: async (slug) => w.mains[slug] ?? [],
    unmountedDisks: async () => [],
    env: {},
    sleep: async () => {},
  };
  w.run = (input = {}) => ensureParentFolder({ sessionId: chat.id, project: "app", wanted: dir("app/routine"), ...input }, w.deps);
  return w;
}

test("a chat whose folder was deleted moves to the work's own folder", async (t) => {
  const w = await box(t);
  assert.deepEqual(await w.run(), { moved: true, directory: w.dir("app/routine") });
  assert.deepEqual(w.moves, [["ses_chat", w.dir("app/routine")]]);
});

test("a work folder that is gone too: the project's main folder", async (t) => {
  const w = await box(t);
  assert.deepEqual(await w.run({ wanted: w.dir("gone-too") }), { moved: true, directory: w.dir("app") });
});

test("a chat whose folder is there is left alone", async (t) => {
  const w = await box(t);
  w.chat.directory = w.dir("app");
  assert.deepEqual(await w.run(), { moved: false });
  assert.deepEqual(w.moves, []);
});

test("two launches at once make one move, and both go on", async (t) => {
  const w = await box(t);
  const [a, b] = await Promise.all([w.run(), w.run()]);
  assert.equal(w.moves.length, 1);
  assert.deepEqual([a.moved, b.moved, a.error, b.error], [true, false, undefined, undefined]);
});

test("volume not mounted: no move", async (t) => {
  await t.test("the folder above is missing too", async (t) => {
    const w = await box(t);
    w.chat.directory = w.dir("disk/repo");
    assert.deepEqual(await w.run(), { moved: false });
    assert.deepEqual(w.moves, []);
  });
  await t.test("an empty mount point the box knows of", async (t) => {
    const w = await box(t);
    w.deps.unmountedDisks = async () => [w.root];
    assert.deepEqual(await w.run(), { moved: false });
  });
  await t.test("the worktree root without its volume", async (t) => {
    const w = await box(t);
    w.deps.env = { MANTA_WORKTREE_ROOT: w.root };
    assert.deepEqual(await w.run(), { moved: false });
  });
});

test("a path that can't be read, or a link pointing nowhere, is not a deleted folder", async (t) => {
  const w = await box(t);
  w.deps.lstat = async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
  assert.deepEqual(await w.run(), { moved: false });
  delete w.deps.lstat;
  await symlink(w.dir("nowhere"), w.dir("link"));
  w.chat.directory = w.dir("link");
  assert.deepEqual(await w.run(), { moved: false });
});

test("a busy chat is not moved", async (t) => {
  const w = await box(t);
  w.active = ["ses_chat"];
  assert.deepEqual(await w.run(), { moved: false });
  assert.deepEqual(w.moves, []);
});

test("main folder gone too: nothing is moved and the reason names the folder", async (t) => {
  const w = await box(t);
  w.mains.app = [w.dir("main-gone")];
  const out = await w.run({ wanted: w.dir("gone-too") });
  assert.match(out.error, /deleted no longer exists, and there is no main folder of its project/);
  assert.deepEqual(w.moves, []);
});

test("a folder of another project is never chosen", async (t) => {
  const w = await box(t);
  assert.deepEqual(await w.run({ wanted: w.dir("other") }), { moved: true, directory: w.dir("app") });
});

test("the project the chat started in wins over the work's", async (t) => {
  const w = await box(t);
  w.deps.chatProjectOf = async () => "other";
  w.mains.other = [w.dir("other")];
  assert.deepEqual(await w.run(), { moved: true, directory: w.dir("other") });
});

test("another task's worktree is never chosen", async (t) => {
  const w = await box(t);
  const git = (...a) => execFileSync("git", ["-C", w.dir("app"), "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("worktree", "add", "-q", "-b", "job/x", w.dir("task"));
  await markTaskWorktree(w.dir("task"), "job_x");
  w.projects.set(w.dir("task"), "app");
  assert.deepEqual(await w.run({ wanted: w.dir("task") }), { moved: true, directory: w.dir("app") });
});

test("a move that never lands is thrown without a status (the launch tries again)", async (t) => {
  const w = await box(t);
  w.deps.moveSession = async () => {};
  w.deps.moveWait = { attempts: 3 };
  await assert.rejects(w.run(), (e) => /was not moved/.test(e.message) && e.status === undefined);
});
