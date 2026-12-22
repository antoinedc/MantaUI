import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitRunner } from "./gitExec.mjs";
import { startSnapshotGc, sweepSnapshotStores, unmountedDisks } from "./snapshotGc.mjs";

const git = createGitRunner();
const HOUR = 3600 * 1000;
const tomorrow = () => Date.now() + 25 * HOUR; // every store made now has been untouched for 25 h by then

/** A throwaway OpenCode data folder; `store` makes one undo store for `worktree` the way OpenCode lays it out. */
function box(t) {
  const root = mkdtempSync(join(tmpdir(), "snapshot-gc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const snapshotDir = join(root, "data", "snapshot");
  const projects = join(root, "projects");
  mkdirSync(snapshotDir, { recursive: true });
  mkdirSync(projects);
  let n = 0;
  const store = (worktree, { dir = snapshotDir, config = true } = {}) => {
    const path = join(dir, "project-id", `${++n}`.padStart(40, "0"));
    mkdirSync(path, { recursive: true });
    execFileSync("git", ["init", "--bare", "-q", path]);
    if (config) execFileSync("git", ["config", "-f", join(path, "config"), "core.worktree", worktree]);
    mkdirSync(join(path, "objects", "ab"), { recursive: true });
    writeFileSync(join(path, "objects", "ab", "cd"), "x".repeat(10_000));
    return path;
  };
  const sweep = (opts = {}) =>
    sweepSnapshotStores({ snapshotDir, git, loadedDirs: async () => [], activeAreas: async () => [], disks: async () => [], now: tomorrow, log: () => {}, ...opts });
  return { root, snapshotDir, projects, store, sweep };
}

test("only the store of a deleted folder goes: live, missing-parent and loaded ones stay", async (t) => {
  const b = box(t);
  const live = join(b.projects, "live");
  mkdirSync(live);
  const gone = b.store(join(b.projects, "deleted"));
  const kept = [b.store(live), b.store(join(b.root, "no-disk", "task")), b.store(join(b.projects, "loaded"))];
  const res = await b.sweep({ loadedDirs: async () => [join(b.projects, "loaded", "packages", "a")] });
  assert.equal(existsSync(gone), false);
  for (const k of kept) assert.equal(existsSync(k), true);
  assert.equal(res.removed, 1);
  assert.ok(res.freedBytes >= 10_000);
  assert.deepEqual(res.kept, { "folder-exists": 1, "parent-missing": 1, loaded: 1 });
  assert.match(res.line, /^\[snapshot-gc\] removed 1 undo stores, .* freed, kept 3 \(/);
});

test("a parent that is no longer a folder counts as missing", async (t) => {
  const b = box(t);
  writeFileSync(join(b.root, "file"), "");
  const s = b.store(join(b.root, "file", "task"));
  const res = await b.sweep();
  assert.equal(existsSync(s), true);
  assert.deepEqual(res.kept, { "parent-missing": 1 });
});

test("a folder a running task or a busy session uses keeps its store", async (t) => {
  const b = box(t);
  const s = b.store(join(b.projects, "queued-continuation"));
  const res = await b.sweep({ activeAreas: async () => [join(b.projects, "queued-continuation")] });
  assert.equal(existsSync(s), true);
  assert.deepEqual(res.kept, { "in-use": 1 });
});

test("a loaded folder reached through a symlinked path still counts as loaded", async (t) => {
  const b = box(t);
  symlinkSync(b.projects, join(b.root, "link"));
  const s = b.store(join(b.projects, "gone"));
  await b.sweep({ loadedDirs: async () => [join(b.root, "link", "gone")] });
  assert.equal(existsSync(s), true);
  const viaLink = b.store(join(b.root, "link", "gone-2"));
  await b.sweep({ loadedDirs: async () => [join(b.projects, "gone-2")] });
  assert.equal(existsSync(viaLink), true);
});

test("a store touched in the last 24 h stays (a continued task keeps its undo for a day)", async (t) => {
  const b = box(t);
  const s = b.store(join(b.projects, "gone"));
  const res = await b.sweep({ now: () => Date.now() + 23 * HOUR });
  assert.equal(existsSync(s), true);
  assert.deepEqual(res.kept, { recent: 1 });
});

test("a folder recreated while the store is being looked at keeps it", async (t) => {
  const b = box(t);
  const folder = join(b.projects, "continued");
  const s = b.store(folder);
  let reads = 0;
  const res = await b.sweep({
    now: (() => {
      let t0 = tomorrow();
      return () => (t0 += 2000); // the in-use list is read again before the removal
    })(),
    loadedDirs: async () => {
      if (++reads === 2) mkdirSync(folder);
      return [];
    },
  });
  assert.equal(existsSync(s), true);
  assert.deepEqual(res.kept, { "folder-exists": 1 });
});

test("a store with no readable core.worktree stays", async (t) => {
  const b = box(t);
  const none = b.store("", { config: false });
  const relative = b.store("some/relative");
  const res = await b.sweep();
  assert.ok(existsSync(none) && existsSync(relative));
  assert.deepEqual(res.kept, { "no-worktree": 2 });
});

test("the data folder's symlink is followed, none below it", async (t) => {
  const b = box(t);
  const s = b.store(join(b.projects, "gone"));
  const linked = join(b.root, "linked-snapshot");
  symlinkSync(b.snapshotDir, linked);
  const elsewhere = join(b.root, "elsewhere");
  const outside = b.store(join(b.projects, "gone-too"), { dir: elsewhere });
  symlinkSync(join(elsewhere, "project-id"), join(b.snapshotDir, "linked-project"));
  symlinkSync(outside, join(b.snapshotDir, "project-id", "linked-store"));
  await b.sweep({ snapshotDir: linked });
  assert.equal(existsSync(s), false);
  assert.equal(existsSync(outside), true);
  assert.equal(existsSync(join(b.snapshotDir, "project-id", "linked-store")), true);
});

test("a folder on a configured disk that isn't mounted keeps its store, even with its parent there", async (t) => {
  const b = box(t);
  const s = b.store(join(b.projects, "on-the-disk"));
  const res = await b.sweep({ disks: async () => [b.projects] });
  assert.equal(existsSync(s), true);
  assert.deepEqual(res.kept, { "disk-not-mounted": 1 });
});

test("unmountedDisks: fstab entries that are not in the mount table", async (t) => {
  const b = box(t);
  const fstab = join(b.root, "fstab");
  const mounts = join(b.root, "mounts");
  writeFileSync(fstab, "# /mnt/commented x\nUUID=1 / ext4 defaults 0 1\n/swapfile none swap sw 0 0\n/dev/a /mnt/on ext4 nofail 0 0\n/dev/b /mnt/my\\040disk ext4 nofail 0 0\n");
  writeFileSync(mounts, "/dev/root / ext4 rw 0 0\n/dev/a /mnt/on ext4 rw 0 0\n");
  assert.deepEqual(await unmountedDisks({ fstab, mounts }), ["/mnt/my disk"]);
  assert.deepEqual(await unmountedDisks({ fstab: join(b.root, "absent"), mounts }), []);
});

test("nothing is removed when the loaded folders or the running work can't be read", async (t) => {
  const b = box(t);
  const s = b.store(join(b.projects, "gone"));
  for (const broken of ["loadedDirs", "activeAreas", "disks"]) {
    const res = await b.sweep({ [broken]: async () => Promise.reject(new Error("down")) });
    assert.match(res.line, /run skipped: .*down/);
    assert.equal(existsSync(s), true);
  }
});

test("a time-boxed run stops and counts what is left; a leftover of an interrupted removal goes next time", async (t) => {
  const b = box(t);
  const stores = [1, 2].map((i) => b.store(join(b.projects, `gone-${i}`)));
  const res = await b.sweep({ maxRunMs: -1 });
  assert.deepEqual(res.kept, { budget: 2 });
  const leftover = join(b.snapshotDir, "project-id", "f".repeat(40) + ".manta-removing");
  mkdirSync(leftover);
  const next = await b.sweep();
  assert.equal(next.removed, 3);
  for (const s of [...stores, leftover]) assert.equal(existsSync(s), false);
});

test("no snapshot folder (undo copies off) is a quiet no-op", async (t) => {
  const b = box(t);
  const res = await b.sweep({ snapshotDir: join(b.root, "absent") });
  assert.equal(res.removed, 0);
  assert.equal(res.skippedRun, null);
});

test("startSnapshotGc needs its readers and runs on demand", async (t) => {
  assert.throws(() => startSnapshotGc({}), /is required/);
  const b = box(t);
  const s = b.store(join(b.projects, "gone"));
  const gc = startSnapshotGc({ snapshotDir: b.snapshotDir, git, loadedDirs: async () => [], activeAreas: async () => [], disks: async () => [], now: tomorrow, log: () => {} });
  t.after(() => gc.stop());
  await gc.runNow();
  assert.equal(existsSync(s), false);
});
