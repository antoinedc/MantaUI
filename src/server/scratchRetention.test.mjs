// scratchRetention.test.mjs — the hourly sweep of the agent scratch folder (/tmp/opencode). Hermetic: every case builds its own
// temp root and an injected clock; nothing here reads or deletes the real scratch folder.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as realFs from "node:fs/promises";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RETENTION_MS, createScratchRetention, scratchRoot, runningProcessCwds } from "./scratchRetention.mjs";

const HOUR = 3_600_000;
const quiet = () => ({ lines: [], warn(...a) { this.lines.push(["warn", ...a]); }, log(...a) { this.lines.push(["log", ...a]); } });
const sec = (ms) => ms / 1000;

async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), "manta-scratch-retention-"));
  const root = join(base, "opencode");
  await mkdir(root);
  return { base, root, cleanup: () => rm(base, { recursive: true, force: true }) };
}

/** Files are created "now" by the OS (mtime and ctime = real now); the injected clock decides how old that is. */
const clockAt = (offsetMs) => () => Date.now() + offsetMs;
const setMtime = (path, atMs) => utimes(path, sec(atMs), sec(atMs));

function make(root, over = {}) {
  const log = quiet();
  const sweeper = createScratchRetention({ root, now: clockAt(25 * HOUR), busyDirs: async () => [], log, ...over });
  return { sweeper, log };
}

test("retention is 24 hours", () => {
  assert.equal(RETENTION_MS, 24 * HOUR);
});

test("scratchRoot is the opencode folder inside the OS temp folder", () => {
  assert.equal(scratchRoot({ tmp: "/var/folders/x/T" }), "/var/folders/x/T/opencode");
  assert.equal(scratchRoot({ tmp: "/tmp" }), "/tmp/opencode");
});

test("a folder idle for 25 h is removed whole, nested files included", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "copy-of-main", "a", "b"), { recursive: true });
    await writeFile(join(s.root, "copy-of-main", "a", "b", "f.txt"), "hello");
    const { sweeper, log } = make(s.root);
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "copy-of-main")), false);
    assert.equal(r.removed, 1);
    assert.equal(r.kept, 0);
    assert.ok(r.bytes >= 5);
    assert.ok(log.lines.some((l) => l[0] === "log" && /removed 1/.test(l[1])));
  } finally {
    await s.cleanup();
  }
});

test("a folder whose only recent change is one file three levels deep is kept whole", async () => {
  const s = await sandbox();
  try {
    const dir = join(s.root, "checkout", "a", "b");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "recent.log"), "x");
    await writeFile(join(s.root, "checkout", "old.txt"), "x");
    const now = Date.now() + 25 * HOUR;
    // everything is stale (created at real now = 25 h before the clock) except this one file's mtime
    await setMtime(join(dir, "recent.log"), now - 1 * HOUR);
    // its ctime is also real-now (25 h old), so only the mtime keeps the folder alive
    const { sweeper } = make(s.root, { now: () => now });
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "checkout", "old.txt")), true, "the folder is kept whole, not file by file");
    assert.equal(existsSync(join(dir, "recent.log")), true);
    assert.equal(r.removed, 0);
    assert.equal(r.kept, 1);
  } finally {
    await s.cleanup();
  }
});

test("a loose file idle for 25 h is removed and a fresh one is kept", async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.root, "old.tgz"), "x");
    await writeFile(join(s.root, "fresh.log"), "x");
    const now = Date.now() + 25 * HOUR;
    await setMtime(join(s.root, "fresh.log"), now - HOUR);
    const { sweeper } = make(s.root, { now: () => now });
    await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "old.tgz")), false);
    // fresh.log's ctime is real-now (25 h old), its mtime is 1 h old: it stays
    assert.equal(existsSync(join(s.root, "fresh.log")), true);
  } finally {
    await s.cleanup();
  }
});

test("an extracted tarball (old mtimes, fresh ctime) is kept", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "node-v22", "bin"), { recursive: true });
    await writeFile(join(s.root, "node-v22", "bin", "node"), "x");
    const now = Date.now() + 1 * HOUR; // the files were created (ctime) 1 h ago on this clock
    for (const p of [join(s.root, "node-v22", "bin", "node"), join(s.root, "node-v22", "bin"), join(s.root, "node-v22")]) {
      await setMtime(p, now - 400 * 24 * HOUR); // the archive's own 400-day-old mtimes
    }
    const { sweeper } = make(s.root, { now: () => now });
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "node-v22", "bin", "node")), true);
    assert.equal(r.removed, 0);
  } finally {
    await s.cleanup();
  }
});

test("a symlink to a folder outside the root: the link goes, the target and its files stay", async () => {
  const s = await sandbox();
  try {
    const outside = join(s.base, "project");
    await mkdir(join(outside, "node_modules"), { recursive: true });
    await writeFile(join(outside, "node_modules", "x.js"), "x");
    await symlink(outside, join(s.root, "node_modules-link"));
    const { sweeper } = make(s.root);
    const r = await sweeper.sweep();
    assert.equal(r.removed, 1);
    assert.equal(existsSync(join(s.root, "node_modules-link")), false);
    assert.equal(existsSync(join(outside, "node_modules", "x.js")), true);
  } finally {
    await s.cleanup();
  }
});

test("a symlink inside an entry is not followed: a recent file behind it doesn't keep the entry", async () => {
  const s = await sandbox();
  try {
    const outside = join(s.base, "project");
    await mkdir(outside);
    await writeFile(join(outside, "fresh.txt"), "x");
    await mkdir(join(s.root, "work"));
    await symlink(outside, join(s.root, "work", "link"));
    const now = Date.now() + 25 * HOUR;
    await setMtime(join(outside, "fresh.txt"), now);
    const { sweeper } = make(s.root, { now: () => now });
    await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "work")), false);
    assert.equal(existsSync(join(outside, "fresh.txt")), true);
  } finally {
    await s.cleanup();
  }
});

test("a linked worktree entry is removed and the main repo forgets it", async () => {
  const s = await sandbox();
  try {
    const repo = join(s.base, "repo");
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, stdio: "pipe" }).toString();
    await mkdir(repo);
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("worktree", "add", "-q", "-b", "scratch-branch", join(s.root, "wt"));
    assert.match(git("worktree", "list"), /wt/);

    const { sweeper } = make(s.root);
    const r = await sweeper.sweep();

    assert.equal(r.removed, 1);
    assert.equal(existsSync(join(s.root, "wt")), false);
    assert.doesNotMatch(git("worktree", "list"), /wt/);
    // the branch is no longer "checked out" by a missing folder
    git("worktree", "add", "-q", join(s.base, "again"), "scratch-branch");
  } finally {
    await s.cleanup();
  }
});

test("a linked worktree whose repository can't be asked is kept, and the pass says why", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "wt"));
    await writeFile(join(s.root, "wt", ".git"), `gitdir: ${join(s.base, "nowhere", ".git", "worktrees", "wt")}\n`);
    const { sweeper, log } = make(s.root);
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "wt", ".git")), true);
    assert.equal(r.removed, 0);
    assert.equal(r.checkouts, 1);
    assert.ok(log.lines.some((l) => l[0] === "warn" && /keeping it/.test(l.join(" "))));
  } finally {
    await s.cleanup();
  }
});

test("a submodule-style .git file is not treated as a linked worktree", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "sub"));
    await writeFile(join(s.root, "sub", ".git"), "gitdir: ../.git/modules/sub\n");
    const calls = [];
    const { sweeper } = make(s.root, { git: async (args) => (calls.push(args), "") });
    await sweeper.sweep();
    assert.deepEqual(calls, []);
    assert.equal(existsSync(join(s.root, "sub")), false);
  } finally {
    await s.cleanup();
  }
});

test("the pass does nothing when the root is missing", async () => {
  const s = await sandbox();
  try {
    const { sweeper } = make(join(s.base, "nope"));
    const r = await sweeper.sweep();
    assert.equal(r.skipped, "missing");
  } finally {
    await s.cleanup();
  }
});

test("the pass does nothing when the root is a symlink", async () => {
  const s = await sandbox();
  try {
    const real = join(s.base, "real");
    await mkdir(real);
    await writeFile(join(real, "old.txt"), "x");
    await symlink(real, join(s.base, "link"));
    const { sweeper } = make(join(s.base, "link"));
    const r = await sweeper.sweep();
    assert.equal(r.skipped, "symlink");
    assert.equal(existsSync(join(real, "old.txt")), true);
  } finally {
    await s.cleanup();
  }
});

test("the pass does nothing when the root belongs to someone else", async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.root, "old.txt"), "x");
    const { sweeper } = make(s.root, { getuid: () => process.getuid() + 1 });
    const r = await sweeper.sweep();
    assert.equal(r.skipped, "not-owner");
    assert.equal(existsSync(join(s.root, "old.txt")), true);
  } finally {
    await s.cleanup();
  }
});

test("the pass does nothing when the platform has no user ids", async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.root, "old.txt"), "x");
    const { sweeper } = make(s.root, { getuid: null });
    assert.equal((await sweeper.sweep()).skipped, "not-owner");
    assert.equal(existsSync(join(s.root, "old.txt")), true);
  } finally {
    await s.cleanup();
  }
});

test("a removal that fails is logged and the rest of the pass continues", async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.root, "a-locked"), "x");
    await writeFile(join(s.root, "b-free"), "x");
    const fs = {
      ...realFs,
      rm: async (p, o) => {
        if (p.endsWith("a-locked")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return realFs.rm(p, o);
      },
    };
    const { sweeper, log } = make(s.root, { fs });
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "a-locked")), true);
    assert.equal(existsSync(join(s.root, "b-free")), false);
    assert.equal(r.removed, 1);
    assert.equal(r.failed, 1);
    assert.ok(log.lines.some((l) => l[0] === "warn" && /a-locked/.test(l.join(" ")) && /EACCES/.test(l.join(" "))));
  } finally {
    await s.cleanup();
  }
});

test("an unreadable folder inside an entry keeps the entry (it can't be proven idle) and is logged", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "weird", "inner"), { recursive: true });
    const fs = {
      ...realFs,
      readdir: async (p, o) => {
        if (p.endsWith("inner")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return realFs.readdir(p, o);
      },
    };
    const { sweeper, log } = make(s.root, { fs });
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "weird")), true);
    assert.equal(r.kept, 1);
    assert.equal(r.failed, 1);
    assert.ok(log.lines.some((l) => l[0] === "warn" && /weird/.test(l.join(" "))));
  } finally {
    await s.cleanup();
  }
});

test("an entry that is a running process's working folder is kept", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "dev-server", "src"), { recursive: true });
    await mkdir(join(s.root, "idle"));
    const { sweeper } = make(s.root, { busyDirs: async () => [join(s.root, "dev-server", "src")] });
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "dev-server")), true);
    assert.equal(existsSync(join(s.root, "idle")), false);
    assert.equal(r.kept, 1);
  } finally {
    await s.cleanup();
  }
});

test("a process working folder that only shares a name prefix with an entry doesn't keep it", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "app"));
    await mkdir(join(s.root, "app-2"));
    const { sweeper } = make(s.root, { busyDirs: async () => [join(s.root, "app-2")] });
    await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "app")), false);
    assert.equal(existsSync(join(s.root, "app-2")), true);
  } finally {
    await s.cleanup();
  }
});

test("when the process list can't be read nothing is deleted", async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.root, "old.txt"), "x");
    const { sweeper, log } = make(s.root, {
      busyDirs: async () => {
        throw new Error("no /proc");
      },
    });
    const r = await sweeper.sweep();
    assert.equal(existsSync(join(s.root, "old.txt")), true);
    assert.equal(r.removed, 0);
    assert.ok(log.lines.some((l) => l[0] === "warn" && /no \/proc/.test(l.join(" "))));
  } finally {
    await s.cleanup();
  }
});

test("runningProcessCwds lists a live process's working folder", { skip: process.platform !== "linux" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "manta-scratch-cwd-"));
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { cwd: dir, stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const real = await realFs.realpath(dir);
    assert.ok((await runningProcessCwds()).includes(real));
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pass stops when its walking budget is spent and the rest waits for the next hour", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.root, "a"));
    await mkdir(join(s.root, "b"));
    await mkdir(join(s.root, "c"));
    let t = 0;
    // each clock read costs 25 s: the first entry is walked inside the 60 s budget, the second is not started
    const { sweeper, log } = make(s.root, { monotonic: () => (t += 25_000) });
    const r = await sweeper.sweep();
    assert.equal(r.removed, 1);
    assert.equal(r.deferred, 2);
    assert.equal(existsSync(join(s.root, "a")), false);
    assert.equal(existsSync(join(s.root, "b")), true);
    assert.ok(log.lines.some((l) => /budget/.test(l.join(" "))));
  } finally {
    await s.cleanup();
  }
});

test("the sweeper only touches paths inside its root", async () => {
  const s = await sandbox();
  try {
    const outside = join(s.base, "manta-agent-trials-1000"); // a sibling, like the trial harness's own scratch base
    await mkdir(outside);
    await writeFile(join(outside, "case.json"), "x");
    await mkdir(join(s.root, "d", "e"), { recursive: true });
    await writeFile(join(s.root, "d", "e", "f"), "x");
    await symlink(outside, join(s.root, "link"));
    const seen = [];
    const spy = (name) => async (p, ...rest) => {
      seen.push(String(p));
      return realFs[name](p, ...rest);
    };
    const fs = { lstat: spy("lstat"), readdir: spy("readdir"), rm: spy("rm"), readFile: spy("readFile") };
    const { sweeper } = make(s.root, { fs });
    await sweeper.sweep();
    assert.ok(seen.length > 0);
    for (const p of seen) assert.ok(p === s.root || p.startsWith(`${s.root}/`), `touched ${p}`);
    assert.equal(existsSync(join(outside, "case.json")), true);
  } finally {
    await s.cleanup();
  }
});

test("nothing is logged when a pass deletes nothing", async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.root, "fresh"), "x");
    const { sweeper, log } = make(s.root, { now: () => Date.now() });
    const r = await sweeper.sweep();
    assert.equal(r.removed, 0);
    assert.deepEqual(log.lines, []);
  } finally {
    await s.cleanup();
  }
});
