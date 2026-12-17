// tempFolderGc.mjs (tracker item #67). Every test builds a real folder tree under a throwaway dir and ages files with utimes; nothing here
// touches the box's real temp folders.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { lstat, lutimes, mkdir, mkdtemp, open, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  TEMP_GC_MAX_AGE_MS,
  createActiveAreas,
  configuredTempRoots,
  parseUnixSocketPaths,
  resolveTempRoots,
  scanHeldPaths,
  startTempFolderGc,
  sweepTempFolders,
} from "./tempFolderGc.mjs";

const HOUR = 3600_000;
const hasProc = existsSync("/proc/self/fd");
const NONE_HELD = async () => ({ supported: true, paths: new Set(), processes: 1, unreadable: 0 });
const NO_AREAS = async () => [];

async function sandbox() {
  const top = await realpath(await mkdtemp(join(tmpdir(), "tempgc-test-")));
  const base = join(top, "b");
  const root = join(base, "scratch"); // 4+ levels deep, like a real scratch folder
  await mkdir(root, { recursive: true });
  const outside = join(base, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "precious.txt"), "keep me");
  return { base, root, outside, done: () => rm(top, { recursive: true, force: true }) };
}

/** A file `ageH` hours old (parent folders created, and aged too, so only the FILE times differ in the tests that need it). */
async function put(root, rel, { ageH = 100, size = 10_000 } = {}) {
  const p = join(root, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, "x".repeat(size));
  const t = new Date(Date.now() - ageH * HOUR);
  await utimes(p, t, t);
  return p;
}
async function age(path, ageH) {
  const t = new Date(Date.now() - ageH * HOUR);
  await utimes(path, t, t);
}
const exists = (p) => lstat(p).then(() => true, () => false);

/**
 * lstat as it would answer for files that were really written long ago. The status-change time can't be set from user space (utimes
 * bumps it to now), so the aged fixtures report ctime = mtime; the tests that are about ctime use the real lstat.
 */
async function agedLstat(path) {
  const st = await lstat(path);
  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ctimeMs: st.mtimeMs });
}

function run(s, over = {}) {
  const lines = [];
  const { fs: fsOver, ...rest } = over;
  return sweepTempFolders({ roots: [s.root], activeAreas: NO_AREAS, held: NONE_HELD, log: (l) => lines.push(l), fs: { lstat: agedLstat, ...fsOver }, ...rest }).then((r) => ({ ...r, lines }));
}

test("removes an entry whose whole tree is older than 48 h, and reports the bytes freed", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "old-run/a/b/log.txt", { ageH: 60, size: 20_000 });
    await age(join(s.root, "old-run"), 60);
    const r = await run(s);
    assert.equal(await exists(join(s.root, "old-run")), false);
    assert.equal(r.removed, 1);
    assert.ok(r.freedBytes >= 20_000, `freed ${r.freedBytes}`);
  } finally {
    await s.done();
  }
});

test("a file entry (not a folder) older than 48 h is removed too", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "lone.log", { ageH: 60 });
    const r = await run(s);
    assert.equal(await exists(p), false);
    assert.equal(r.removed, 1);
  } finally {
    await s.done();
  }
});

test("measures the WHOLE tree: an old top folder with one fresh nested file is kept", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "busy/deep/er/old.txt", { ageH: 200 });
    const fresh = await put(s.root, "busy/deep/er/fresh.txt", { ageH: 1 });
    for (const d of ["busy/deep/er", "busy/deep", "busy"]) await age(join(s.root, d), 200);
    const r = await run(s);
    assert.equal(await exists(fresh), true);
    assert.equal(r.removed, 0);
    assert.equal(r.skipped.recent, 1);
  } finally {
    await s.done();
  }
});

test("the limit is 48 h: an entry last written 47 h ago stays, one 49 h ago goes", async () => {
  const s = await sandbox();
  try {
    assert.equal(TEMP_GC_MAX_AGE_MS, 48 * HOUR);
    const young = await put(s.root, "young/f.txt", { ageH: 47 });
    const old = await put(s.root, "older/f.txt", { ageH: 49 });
    await run(s);
    assert.equal(await exists(young), true);
    assert.equal(await exists(old), false);
  } finally {
    await s.done();
  }
});

test("a symlink entry is removed as a link: its target outside the folder survives", async () => {
  const s = await sandbox();
  try {
    await symlink(s.outside, join(s.root, "link-to-outside"));
    const t = new Date(Date.now() - 100 * HOUR);
    await lutimes(join(s.root, "link-to-outside"), t, t);
    const r = await run(s);
    assert.equal(await exists(join(s.root, "link-to-outside")), false);
    assert.equal(r.removed, 1);
    assert.equal(readFileSync(join(s.outside, "precious.txt"), "utf8"), "keep me");
  } finally {
    await s.done();
  }
});

test("a symlink inside an old tree is never followed", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "old/f.txt", { ageH: 100 });
    await symlink(s.outside, join(s.root, "old", "escape"));
    const t = new Date(Date.now() - 100 * HOUR);
    await lutimes(join(s.root, "old", "escape"), t, t);
    await age(join(s.root, "old"), 100);
    const r = await run(s);
    assert.equal(await exists(join(s.root, "old")), false);
    assert.equal(r.removed, 1);
    assert.equal(readFileSync(join(s.outside, "precious.txt"), "utf8"), "keep me");
  } finally {
    await s.done();
  }
});

test("a symlink entry is judged by its own time, not by what it points at", async () => {
  const s = await sandbox();
  try {
    await symlink(s.outside, join(s.root, "ln"));
    const t = new Date(Date.now() - 100 * HOUR);
    await lutimes(join(s.root, "ln"), t, t);
    await writeFile(join(s.outside, "fresh.txt"), "now");
    await run(s);
    assert.equal(await exists(join(s.root, "ln")), false, "the link, judged by its own time, is gone");
    assert.equal(await exists(join(s.outside, "fresh.txt")), true);
    assert.equal(await exists(join(s.outside, "precious.txt")), true);
  } finally {
    await s.done();
  }
});

test("never deletes the folder itself, even when every entry is old", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "a/f", { ageH: 100 });
    await put(s.root, "b/f", { ageH: 100 });
    const r = await run(s);
    assert.equal(r.removed, 2);
    assert.equal(await exists(s.root), true);
    assert.deepEqual(await readdir(s.root), []);
  } finally {
    await s.done();
  }
});

test("refuses to sweep `/`, the home folder, the system temp folder or a relative path", async () => {
  const { roots, refused } = await resolveTempRoots(["/", homedir(), tmpdir(), "relative/dir"]);
  assert.deepEqual(roots, []);
  assert.equal(refused.length, 4);
  assert.match(refused[3].reason, /absolute/);
});

test("resolves a folder that is a symlink to its real path, once, and skips a missing one silently", async () => {
  const s = await sandbox();
  try {
    await symlink(s.root, join(s.base, "alias"));
    const { roots, refused } = await resolveTempRoots([join(s.base, "alias"), s.root, join(s.base, "missing")]);
    assert.deepEqual(roots, [s.root]);
    assert.deepEqual(refused, []);
  } finally {
    await s.done();
  }
});

test("the folders swept are exactly the ones MANTA_TEMP_GC_DIRS names: none named, none swept (never /tmp/opencode by default)", () => {
  assert.deepEqual(configuredTempRoots({ env: {} }), []);
  assert.deepEqual(configuredTempRoots({ env: { MANTA_TEMP_GC_DIRS: "" } }), []);
  assert.deepEqual(configuredTempRoots({ env: { MANTA_TEMP_GC_DIRS: "/mnt/v/c/opencode-tmp:/mnt/v/c/other" } }), ["/mnt/v/c/opencode-tmp", "/mnt/v/c/other"]);
});

test("with no folder named the sweeper does nothing at all: no timer, no log line, nothing deleted", async () => {
  const lines = [];
  const gc = startTempFolderGc({ candidates: [], activeAreas: NO_AREAS, projectFolders: async () => [], held: NONE_HELD, bootDelayMs: 1, intervalMs: 10, log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await gc.runNow(), null);
  gc.stop();
  assert.deepEqual(lines, []);
});

test("refuses `/home`, `/usr` and the volume's parent `/mnt/HC_Volume_105783934/dev-cache`: too few levels", async () => {
  const { roots, refused } = await resolveTempRoots(["/home", "/usr", "/mnt/HC_Volume_105783934/dev-cache"]);
  assert.deepEqual(roots, []);
  assert.equal(refused.length, 3);
  for (const r of refused) assert.match(r.reason, /fewer than 4 levels/);
});

test("refuses a folder that contains the home folder, the system temp folder or a project folder, and accepts a sibling", async () => {
  const s = await sandbox();
  try {
    const c = s.root; // 4 levels deep, so only the containment rule is under test
    const proj = join(c, "p", "proj");
    const fakeHome = join(c, "h", "home");
    const fakeTmp = join(c, "t", "tmp");
    const ok = join(c, "ok");
    for (const d of [proj, fakeHome, fakeTmp, ok]) await mkdir(d, { recursive: true });
    const guard = { home: fakeHome, tmp: fakeTmp, projectFolders: async () => [proj] };
    const out = await resolveTempRoots([join(c, "p"), join(c, "h"), join(c, "t"), proj, ok], guard);
    assert.deepEqual(out.roots, [ok]);
    assert.equal(out.refused.length, 4);
    assert.match(out.refused[0].reason, /proj/);
    assert.match(out.refused[1].reason, /home/);
    assert.match(out.refused[2].reason, /tmp/);
    assert.match(out.refused[3].reason, /proj/);
  } finally {
    await s.done();
  }
});

test("a project list that can't be read refuses every folder", async () => {
  const s = await sandbox();
  try {
    const out = await resolveTempRoots([s.root], {
      projectFolders: async () => {
        throw new Error("tmux not answering");
      },
    });
    assert.deepEqual(out.roots, []);
    assert.match(out.refused[0].reason, /could not read the project folders \(tmux not answering\)/);
  } finally {
    await s.done();
  }
});

test("never deletes an entry that is a git checkout or contains one (a .git folder or file, at any depth)", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "checkout/.git/HEAD", { ageH: 100 });
    await put(s.root, "checkout/src/f.txt", { ageH: 100 });
    await put(s.root, "wrapper/deep/repo/.git", { ageH: 100 }); // a worktree's .git FILE
    await put(s.root, "wrapper/deep/repo/f.txt", { ageH: 100 });
    await put(s.root, "plain/f.txt", { ageH: 100 });
    for (const d of ["checkout/.git", "checkout/src", "checkout", "wrapper/deep/repo", "wrapper/deep", "wrapper", "plain"]) await age(join(s.root, d), 100);
    const r = await run(s);
    assert.equal(await exists(join(s.root, "checkout/src/f.txt")), true);
    assert.equal(await exists(join(s.root, "wrapper/deep/repo/f.txt")), true);
    assert.equal(await exists(join(s.root, "plain")), false);
    assert.equal(r.skipped["git-checkout"], 2);
    assert.equal(r.removed, 1);
  } finally {
    await s.done();
  }
});

test("never deletes an entry that contains a .keep-temp-gc file, at any depth", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "keepme/a/b/.keep-temp-gc", { ageH: 100, size: 0 });
    await put(s.root, "keepme/a/b/f.txt", { ageH: 100 });
    await put(s.root, "other/f.txt", { ageH: 100 });
    for (const d of ["keepme/a/b", "keepme/a", "keepme", "other"]) await age(join(s.root, d), 100);
    const r = await run(s);
    assert.equal(await exists(join(s.root, "keepme/a/b/f.txt")), true);
    assert.equal(await exists(join(s.root, "other")), false);
    assert.equal(r.skipped.kept, 1);
  } finally {
    await s.done();
  }
});

test("a folder that is itself a checkout, or carries the keep file, is left whole", async () => {
  for (const marker of [".git", ".keep-temp-gc"]) {
    const s = await sandbox();
    try {
      await put(s.root, marker, { ageH: 100, size: 1 });
      const f = await put(s.root, "old/f.txt", { ageH: 100 });
      await age(join(s.root, "old"), 100);
      await run(s);
      assert.equal(await exists(f), true, marker);
    } finally {
      await s.done();
    }
  }
});

test("a file written after the scan is never deleted: the delete step looks at every file's age again, and the entry is left 'changed'", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "busy/old1.txt", { ageH: 100 });
    await put(s.root, "busy/sub/old2.txt", { ageH: 100 });
    for (const d of ["busy/sub", "busy"]) await age(join(s.root, d), 100);
    let fresh;
    // `held` is read after the scan and before the first delete: the moment a process could write into an entry that looked idle
    const r = await run(s, {
      held: async () => {
        fresh = await put(s.root, "busy/sub/written-after-scan.txt", { ageH: 0 });
        return NONE_HELD();
      },
    });
    assert.equal(await exists(fresh), true);
    assert.equal(r.removed, 0);
    assert.equal(r.skipped.changed, 1);
    assert.equal(await exists(join(s.root, "busy")), true);
  } finally {
    await s.done();
  }
});

test("a top-level file written after the scan is not deleted either", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "lone.log", { ageH: 100 });
    const r = await run(s, {
      held: async () => {
        await utimes(p, new Date(), new Date());
        return NONE_HELD();
      },
    });
    assert.equal(await exists(p), true);
    assert.equal(r.skipped.changed, 1);
  } finally {
    await s.done();
  }
});

test("a keep file that appears after the scan stops the delete too", async () => {
  const s = await sandbox();
  try {
    const f = await put(s.root, "late/f.txt", { ageH: 100 });
    await age(join(s.root, "late"), 100);
    const r = await run(s, {
      held: async () => {
        await put(s.root, "late/.keep-temp-gc", { ageH: 100, size: 0 });
        return NONE_HELD();
      },
    });
    assert.equal(await exists(f), true);
    assert.equal(r.skipped.changed, 1);
  } finally {
    await s.done();
  }
});

test("age is the LATER of modified and status-changed time: a file with an old mtime but a fresh ctime (unpacked or copied) is new", async () => {
  const s = await sandbox();
  try {
    // utimes sets the mtime to 100 h ago and, as the kernel always does, the ctime to now: exactly an unpacked file
    const p = await put(s.root, "unpacked/f.txt", { ageH: 100 });
    await age(join(s.root, "unpacked"), 100);
    const real = await run(s, { fs: { lstat } });
    assert.equal(await exists(p), true);
    assert.equal(real.skipped.recent, 1);
    // the same tree, with ctime as old as mtime: it goes
    const aged = await run(s);
    assert.equal(await exists(p), false);
    assert.equal(aged.removed, 1);
  } finally {
    await s.done();
  }
});

test("keeps an entry an open file of a live process is in (real /proc)", { skip: !hasProc }, async () => {
  const s = await sandbox();
  let fh;
  try {
    const p = await put(s.root, "held/f.txt", { ageH: 100 });
    await age(join(s.root, "held"), 100);
    fh = await open(p, "r");
    const r = await sweepTempFolders({ roots: [s.root], activeAreas: NO_AREAS, fs: { lstat: agedLstat }, log: () => {} });
    assert.equal(await exists(p), true);
    assert.equal(r.skipped["in-use"], 1);
    assert.equal(r.removed, 0);
    await fh.close();
    fh = null;
    const r2 = await sweepTempFolders({ roots: [s.root], activeAreas: NO_AREAS, fs: { lstat: agedLstat }, log: () => {} });
    assert.equal(await exists(p), false, "once closed it is swept");
    assert.equal(r2.removed, 1);
  } finally {
    await fh?.close();
    await s.done();
  }
});

test("keeps an entry a live process has as its working directory (real /proc)", { skip: !hasProc }, async () => {
  const s = await sandbox();
  const cwd = join(s.root, "cwd-held", "sub");
  await mkdir(cwd, { recursive: true });
  const p = await put(s.root, "cwd-held/sub/f.txt", { ageH: 100 });
  for (const d of ["cwd-held/sub", "cwd-held"]) await age(join(s.root, d), 100);
  const child = spawn("sleep", ["30"], { cwd, stdio: "ignore" });
  try {
    await new Promise((r) => child.once("spawn", r));
    const r = await sweepTempFolders({ roots: [s.root], activeAreas: NO_AREAS, fs: { lstat: agedLstat }, log: () => {} });
    assert.equal(await exists(p), true);
    assert.equal(r.skipped["in-use"], 1);
  } finally {
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
    await s.done();
  }
});

test("keeps an entry holding a unix socket a process is listening on (real /proc)", { skip: !hasProc }, async () => {
  const s = await sandbox();
  const sock = join(s.root, "sockdir", "x.sock");
  await mkdir(dirname(sock), { recursive: true });
  const srv = createServer();
  try {
    await new Promise((r) => srv.listen(sock, r));
    const old = new Date(Date.now() - 100 * HOUR);
    await utimes(sock, old, old);
    await age(join(s.root, "sockdir"), 100);
    const r = await sweepTempFolders({ roots: [s.root], activeAreas: NO_AREAS, fs: { lstat: agedLstat }, log: () => {} });
    assert.equal(await exists(sock), true);
    assert.equal(r.skipped["in-use"], 1);
  } finally {
    await new Promise((r) => srv.close(r));
    await s.done();
  }
});

test("parses bound socket paths out of /proc/net/unix", () => {
  const text = [
    "Num       RefCount Protocol Flags    Type St Inode Path",
    "0000000000000000: 00000002 00000000 00010000 0001 01 12345 /tmp/opencode/tt.sock",
    "0000000000000000: 00000002 00000000 00010000 0001 01 12346 @abstract",
    "0000000000000000: 00000003 00000000 00000000 0001 03 12347",
    "0000000000000000: 00000002 00000000 00010000 0001 01 12348 /tmp/with space/s.sock (deleted)",
  ].join("\n");
  assert.deepEqual(parseUnixSocketPaths(text), ["/tmp/opencode/tt.sock", "/tmp/with space/s.sock"]);
});

test("scanHeldPaths reads cwd and open files of every process, counts the ones it may not read, and says unsupported when nothing is readable", async () => {
  const procs = {
    "/p": ["1", "2", "3", "self", "net"],
    "/p/1/fd": ["0", "3"],
    "/p/2/fd": "EACCES",
  };
  const links = { "/p/1/cwd": "/work/a", "/p/1/fd/0": "/dev/null", "/p/1/fd/3": "/tmp/opencode/x/log (deleted)" };
  const readdirFn = async (d) => {
    const v = procs[d];
    if (v === "EACCES") throw Object.assign(new Error("denied"), { code: "EACCES" });
    if (!v) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return v;
  };
  const readlinkFn = async (p) => {
    if (links[p]) return links[p];
    throw Object.assign(new Error("gone"), { code: "ENOENT" });
  };
  const readFileFn = async () => "h\n0: 1 0 0 1 1 5 /tmp/opencode/s.sock\n";
  const got = await scanHeldPaths({ procDir: "/p", readdirFn, readlinkFn, readFileFn });
  assert.equal(got.supported, true);
  assert.equal(got.unreadable, 1);
  assert.deepEqual([...got.paths].sort(), ["/dev/null", "/tmp/opencode/s.sock", "/tmp/opencode/x/log", "/work/a"]);
  const none = await scanHeldPaths({ procDir: "/p", readdirFn: async (d) => (d === "/p" ? ["2"] : readdirFn(d)), readlinkFn, readFileFn });
  assert.equal(none.supported, false);
  const noProc = await scanHeldPaths({ procDir: "/nope", readdirFn, readlinkFn, readFileFn });
  assert.equal(noProc.supported, false);
});

test("keeps an entry that holds the folder of a running task or a busy session", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "job-wt/repo/f.txt", { ageH: 100 });
    await put(s.root, "chat-dir/f.txt", { ageH: 100 });
    await put(s.root, "idle/f.txt", { ageH: 100 });
    const r = await run(s, { activeAreas: async () => [join(s.root, "job-wt", "repo"), join(s.root, "chat-dir")] });
    assert.equal(await exists(join(s.root, "job-wt/repo/f.txt")), true);
    assert.equal(await exists(join(s.root, "chat-dir/f.txt")), true);
    assert.equal(await exists(join(s.root, "idle")), false);
    assert.equal(r.skipped["active-area"], 2);
  } finally {
    await s.done();
  }
});

test("a running task whose folder is the sweep folder itself does not protect every entry", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "idle/f.txt", { ageH: 100 });
    const r = await run(s, { activeAreas: async () => [s.root, dirname(s.root)] });
    assert.equal(r.removed, 1);
  } finally {
    await s.done();
  }
});

test("active areas: tasks that have not ended and busy sessions, never ended tasks", async () => {
  const areas = await createActiveAreas({
    loadJobs: async () => [
      { status: "running", worktree: "/w/1", parentDirectory: "/p/1" },
      { status: "paused", worktree: "/w/2" },
      { status: "queued", parentDirectory: "/p/3", cwd: "/c/3" },
      { status: "done", worktree: "/w/done" },
      { status: "failed", worktree: "/w/failed" },
      { status: "stopped", worktree: "/w/stopped" },
    ],
    listActiveSessionIds: async () => ["s1", "s2"],
    sessionDirectory: (id) => (id === "s1" ? "/sess/1" : null),
  })();
  assert.deepEqual(areas.sort(), ["/c/3", "/p/1", "/p/3", "/sess/1", "/w/1", "/w/2"]);
});

test("deletes nothing when the running work cannot be read", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "old/f.txt", { ageH: 100 });
    const r = await run(s, {
      activeAreas: async () => {
        throw new Error("jobs store unreadable");
      },
    });
    assert.equal(await exists(p), true);
    assert.equal(r.removed, 0);
    assert.match(r.lines[0], /run skipped: could not read the running work \(jobs store unreadable\)/);
  } finally {
    await s.done();
  }
});

test("deletes nothing when no process list is available", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "old/f.txt", { ageH: 100 });
    const r = await run(s, { held: async () => ({ supported: false, paths: new Set(), processes: 0, unreadable: 0 }) });
    assert.equal(await exists(p), true);
    assert.match(r.lines[0], /run skipped: the process list cannot be read/);
  } finally {
    await s.done();
  }
});

test("dry run lists what would go and deletes nothing", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "old/f.txt", { ageH: 100, size: 30_000 });
    await put(s.root, "new/f.txt", { ageH: 1 });
    const r = await run(s, { dryRun: true });
    assert.equal(await exists(p), true);
    assert.equal(r.removed, 0);
    assert.deepEqual(r.wouldRemove.map((w) => w.path), [join(s.root, "old")]);
    assert.ok(r.wouldRemove[0].bytes >= 30_000);
    assert.match(r.lines[0], /^\[temp-gc\] dry-run: would remove 1 entries/);
  } finally {
    await s.done();
  }
});

test("logs exactly one line per run, with removed, freed and every skip reason", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "gone/f.txt", { ageH: 100, size: 50_000 });
    await put(s.root, "fresh/f.txt", { ageH: 1 });
    await put(s.root, "area/f.txt", { ageH: 100 });
    const r = await run(s, { activeAreas: async () => [join(s.root, "area")] });
    assert.equal(r.lines.length, 1);
    assert.match(r.lines[0], /^\[temp-gc\] removed 1 entries, \d+\.\d MB freed, skipped 2 \(.*recent=1.*\), scanned 3 entries in 1 folder\(s\), \d+ ms$/);
    assert.match(r.lines[0], /active-area=1/);
  } finally {
    await s.done();
  }
});

test("a run with nothing to sweep still logs one line", async () => {
  const lines = [];
  await sweepTempFolders({ roots: [], activeAreas: NO_AREAS, log: (l) => lines.push(l) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /run skipped: no folder to sweep/);
});

test("skips an entry owned by another user", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "theirs/f.txt", { ageH: 100 });
    const r = await run(s, { uid: process.getuid() + 1 });
    assert.equal(await exists(p), true);
    assert.equal(r.skipped["other-owner"], 1);
  } finally {
    await s.done();
  }
});

test("skips an entry that contains another filesystem (a mount)", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "has-mount/m/f.txt", { ageH: 100 });
    await age(join(s.root, "has-mount/m"), 100);
    await age(join(s.root, "has-mount"), 100);
    const r = await run(s, {
      fs: {
        lstat: async (x) => {
          const st = await agedLstat(x);
          return x === join(s.root, "has-mount", "m") ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 }) : st;
        },
      },
    });
    assert.equal(await exists(p), true);
    assert.equal(r.skipped.mount, 1);
  } finally {
    await s.done();
  }
});

test("stops at the time limit: the rest is left for the next run and the run does not throw", async () => {
  const s = await sandbox();
  try {
    for (let i = 0; i < 6; i++) await put(s.root, `old${i}/f.txt`, { ageH: 100 + i });
    const real = Date.now();
    let elapsed = 0;
    // every look at the clock costs 10 s of "run time": the 45 s budget is gone after a handful of calls
    const now = () => real + (elapsed += 10_000);
    const r = await run(s, { now });
    const left = (await readdir(s.root)).length;
    assert.ok(left > 0, "something is left");
    assert.ok(r.skipped.budget >= 1, JSON.stringify(r.skipped));
    assert.equal(r.removed + left, 6);
  } finally {
    await s.done();
  }
});

test("the scan has half the time budget: past it, nothing more is measured and nothing is deleted", async () => {
  const s = await sandbox();
  try {
    const p = await put(s.root, "old/f.txt", { ageH: 100 });
    const real = Date.now();
    let calls = 0;
    // the first look at the clock is the run's start; every later one is 60 % into the 45 s budget
    const now = () => (calls++ === 0 ? real : real + 0.6 * 45_000);
    const r = await run(s, { now });
    assert.equal(await exists(p), true);
    assert.equal(r.removed, 0);
    assert.equal(r.skipped.budget, 1);
  } finally {
    await s.done();
  }
});

test("the delete phase stops at the time limit part-way through an entry, which the next run finishes", async () => {
  const s = await sandbox();
  try {
    for (let i = 0; i < 40; i++) await put(s.root, `big/f${i}.txt`, { ageH: 100, size: 10 });
    await age(join(s.root, "big"), 100);
    const real = Date.now();
    let late = false;
    const first = await run(s, {
      batch: 8,
      now: () => (late ? real + 46_000 : real),
      fs: {
        unlink: async (x) => {
          late = true;
          return fsp.unlink(x);
        },
      },
    });
    assert.equal(first.removed, 0);
    assert.equal(first.skipped.budget, 1);
    const left = (await readdir(join(s.root, "big"))).length;
    assert.ok(left > 0 && left < 40, `left ${left}`);
    const second = await run(s);
    assert.equal(second.removed, 1);
    assert.equal(await exists(join(s.root, "big")), false);
  } finally {
    await s.done();
  }
});

test("stops at the freed-bytes limit", async () => {
  const s = await sandbox();
  try {
    for (let i = 0; i < 5; i++) await put(s.root, `old${i}/f.txt`, { ageH: 100 + i, size: 100_000 });
    const r = await run(s, { maxFreedBytes: 150_000 });
    const left = (await readdir(s.root)).length;
    assert.ok(r.removed >= 1 && r.removed < 5, `removed ${r.removed}`);
    assert.equal(left, 5 - r.removed);
    assert.ok(r.skipped.budget >= 1);
  } finally {
    await s.done();
  }
});

test("stops scanning at the node limit and deletes nothing it did not finish measuring", async () => {
  const s = await sandbox();
  try {
    for (let i = 0; i < 30; i++) await put(s.root, `big/f${i}.txt`, { ageH: 100, size: 10 });
    await age(join(s.root, "big"), 100);
    const r = await run(s, { maxNodes: 10 });
    assert.equal((await readdir(join(s.root, "big"))).length, 30);
    assert.equal(r.removed, 0);
    assert.equal(r.skipped.budget, 1);
  } finally {
    await s.done();
  }
});

test("an entry the run could not finish is finished by the next run (a half-emptied tree is not 'recent')", async () => {
  const s = await sandbox();
  try {
    for (let i = 0; i < 40; i++) await put(s.root, `big/d/f${i}.txt`, { ageH: 100, size: 10 });
    await age(join(s.root, "big/d"), 100);
    await age(join(s.root, "big"), 100);
    const first = await run(s, { maxFreedBytes: 1, batch: 8 });
    assert.equal(first.removed, 0);
    assert.equal(await exists(join(s.root, "big")), true);
    const second = await run(s);
    assert.equal(second.removed, 1);
    assert.equal(await exists(join(s.root, "big")), false);
  } finally {
    await s.done();
  }
});

test("works in batches: never more than `batch` file-system calls at once, and gives the event loop turns between batches", async () => {
  const s = await sandbox();
  try {
    for (let i = 0; i < 200; i++) await put(s.root, `old/f${i}.txt`, { ageH: 100, size: 10 });
    await age(join(s.root, "old"), 100);
    let inFlight = 0;
    let peak = 0;
    const wrap = (fn) => async (...a) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((r) => setImmediate(r));
        return await fn(...a);
      } finally {
        inFlight--;
      }
    };
    let loopTurns = 0;
    let spinning = true;
    const spin = () => {
      loopTurns++;
      if (spinning) setImmediate(spin);
    };
    spin();
    const r = await run(s, { batch: 16, fs: { lstat: wrap(agedLstat), unlink: wrap(fsp.unlink), readdir: wrap(fsp.readdir), rmdir: wrap(fsp.rmdir) } });
    spinning = false;
    assert.equal(r.removed, 1);
    assert.ok(peak <= 16, `peak concurrency ${peak}`);
    assert.ok(peak > 1, "it does run a batch at once");
    assert.ok(loopTurns >= 13, `event loop turns during the sweep: ${loopTurns}`);
  } finally {
    await s.done();
  }
});

async function until(cond) {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition not reached");
}

test("startTempFolderGc runs once shortly after boot, before the first hour is up", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "old/f.txt", { ageH: 100 });
    const lines = [];
    const gc = startTempFolderGc({ candidates: [s.root], activeAreas: NO_AREAS, projectFolders: async () => [], fs: { lstat: agedLstat }, held: NONE_HELD, bootDelayMs: 5, intervalMs: 3_600_000, log: (l) => lines.push(l) });
    await until(() => lines.length >= 1);
    gc.stop();
    assert.match(lines[0], /removed 1 entries/);
    assert.equal(await exists(join(s.root, "old")), false);
  } finally {
    await s.done();
  }
});

test("startTempFolderGc then runs on its interval, and not after stop()", async () => {
  const s = await sandbox();
  try {
    const lines = [];
    const gc = startTempFolderGc({ candidates: [s.root], activeAreas: NO_AREAS, projectFolders: async () => [], fs: { lstat: agedLstat }, held: NONE_HELD, bootDelayMs: 3_600_000, intervalMs: 30, log: (l) => lines.push(l) });
    await until(() => lines.length >= 2);
    gc.stop();
    const n = lines.length;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(lines.length, n, "no run after stop()");
  } finally {
    await s.done();
  }
});

test("startTempFolderGc refuses unsafe folders with a warning and still sweeps the safe ones", async () => {
  const s = await sandbox();
  try {
    await put(s.root, "old/f.txt", { ageH: 100 });
    const warns = [];
    const lines = [];
    const gc = startTempFolderGc({ candidates: [s.root, "/"], activeAreas: NO_AREAS, projectFolders: async () => [], fs: { lstat: agedLstat }, held: NONE_HELD, bootDelayMs: 5, intervalMs: 3_600_000, log: (l) => lines.push(l), warn: (...a) => warns.push(a.join(" ")) });
    await until(() => lines.length >= 1);
    gc.stop();
    assert.ok(warns.some((w) => /not sweeping \/: /.test(w)), warns.join("|"));
    assert.match(lines[0], /removed 1 entries/);
  } finally {
    await s.done();
  }
});

test("index.mjs starts the sweeper with the running-work readers", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(src, /startTempFolderGc\(\{[\s\S]*?activeAreas: createActiveAreas\(\{[\s\S]*?loadJobs: loadDelegateJobsShared[\s\S]*?listActiveSessionIds: oc\.listActiveSessionIds[\s\S]*?sessionDirectory: oc\.cachedSessionDirectory[\s\S]*?projectFolders: async \(\) => \(await tmux\.listProjects\(\)\)/);
});
