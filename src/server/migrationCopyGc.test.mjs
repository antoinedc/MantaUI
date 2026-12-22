// migrationCopyGc.mjs (tracker #199). Every test builds real files under a throwaway dir; nothing touches the state folder.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, rm, symlink } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCopy, sweepMigrationCopies, startMigrationCopyGc, COPY_RETENTION_DAYS } from "./migrationCopyGc.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2027-03-01T12:00:00Z");
const dayOf = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10);

test("the retention period is 60 days", () => {
  assert.equal(COPY_RETENTION_DAYS, 60);
});

test("classifyCopy: the request store's pre-v<N> copies carry their date", () => {
  assert.equal(classifyCopy("state.sqlite.pre-v3-2026-12-07").dayMs, Date.parse("2026-12-07T00:00:00Z"));
  assert.equal(classifyCopy("state.sqlite.pre-v4-2026-12-07-2").dayMs, Date.parse("2026-12-07T00:00:00Z"));
  assert.equal(classifyCopy("state.sqlite.pre-v12-2027-01-31").dayMs, Date.parse("2027-01-31T00:00:00Z"));
});

test("classifyCopy: the topic store's pre-resort copies carry their date", () => {
  assert.equal(classifyCopy("state.sqlite.pre-resort-v2-2026-12-12").dayMs, Date.parse("2026-12-12T00:00:00Z"));
  assert.equal(classifyCopy("state.sqlite.pre-resort-vcleanup-batch-2026-12-14").dayMs, Date.parse("2026-12-14T00:00:00Z"));
});

test("classifyCopy: a covered name with no readable date is undated, never dated", () => {
  assert.deepEqual(classifyCopy("state.sqlite.pre-v4-garbage"), { dayMs: null });
  assert.deepEqual(classifyCopy("state.sqlite.pre-v4-2026-13-45"), { dayMs: null });
  assert.deepEqual(classifyCopy("state.sqlite.pre-v4-2026-02-30"), { dayMs: null });
  assert.deepEqual(classifyCopy("state.sqlite.pre-resort-2026-12-12"), { dayMs: null });
});

test("classifyCopy: everything else is not a covered copy", () => {
  for (const n of [
    "state.sqlite",
    "state.sqlite-wal",
    "state.sqlite-shm",
    "state.sqlite.pre-v4-2026-12-07.tmp",
    "state.sqlite.pre-resort-v2-2026-12-12.tmp-4242",
    "notes-pre-v4-2026-01-01",
    "state.sqlite.pre-v4-2026-12-07.bak",
    "delegate-jobs.json.pre-compact-2026-01-01",
    "auth.json.pre-hostfix-074202",
    "routines.json.bak-pre-folderfix-20261217",
    "other.sqlite.pre-v4-2026-01-01",
  ]) assert.equal(classifyCopy(n), null, n);
});

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "migration-copy-gc-"));
  const requests = join(root, "requests");
  const topics = join(root, "topics");
  await mkdir(requests);
  await mkdir(topics);
  const put = (dir, name, bytes = 10) => writeFile(join(dir, name), "x".repeat(bytes));
  return { root, requests, topics, put, ls: async (d) => (await readdir(d)).sort(), done: () => rm(root, { recursive: true, force: true }) };
}

const run = (s, extra = {}) => {
  const lines = [];
  const warns = [];
  const p = sweepMigrationCopies({ dirs: [s.requests, s.topics], now: () => NOW, log: (l) => lines.push(l), warn: (...a) => warns.push(a.join(" ")), ...extra });
  return p.then((res) => ({ res, lines, warns }));
};

test("US-1: copies past the period go, with one log line each; the live store and other files stay", async () => {
  const s = await sandbox();
  try {
    await s.put(s.requests, "state.sqlite", 100);
    await s.put(s.requests, "state.sqlite-wal");
    await s.put(s.requests, "state.sqlite-shm");
    await s.put(s.requests, "state.sqlite.pre-v4-2026-12-07", 17 * 1024);
    await s.put(s.requests, "other.txt");
    await s.put(s.topics, "state.sqlite", 100);
    await s.put(s.topics, "state.sqlite.pre-resort-v2-2026-12-12");
    await s.put(s.topics, "migration-report.md");
    const { lines, warns } = await run(s);
    assert.deepEqual(await s.ls(s.requests), ["other.txt", "state.sqlite", "state.sqlite-shm", "state.sqlite-wal"]);
    assert.deepEqual(await s.ls(s.topics), ["migration-report.md", "state.sqlite"]);
    assert.equal(lines.length, 2);
    assert.match(lines.find((l) => l.includes("pre-v4")), /state\.sqlite\.pre-v4-2026-12-07.*17\.0 KB.*84 days/);
    assert.match(lines.find((l) => l.includes("pre-resort")), /state\.sqlite\.pre-resort-v2-2026-12-12/);
    assert.deepEqual(warns, []);
  } finally {
    await s.done();
  }
});

test("US-2: a copy 59 days old and one from today stay, nothing is logged", async () => {
  const s = await sandbox();
  try {
    await s.put(s.requests, `state.sqlite.pre-v4-${dayOf(59)}`);
    await s.put(s.topics, `state.sqlite.pre-resort-v2-${dayOf(0)}`);
    const { lines, warns } = await run(s);
    assert.equal((await s.ls(s.requests)).length, 1);
    assert.equal((await s.ls(s.topics)).length, 1);
    assert.deepEqual([lines, warns], [[], []]);
  } finally {
    await s.done();
  }
});

test("the period is counted from the date in the name, not the file's time: a fresh file with an old name goes, an old file with a new name stays", async () => {
  const s = await sandbox();
  try {
    await s.put(s.requests, `state.sqlite.pre-v4-${dayOf(61)}`); // just written, so a new mtime
    await s.put(s.requests, `state.sqlite.pre-v3-${dayOf(1)}`);
    await run(s);
    assert.deepEqual(await s.ls(s.requests), [`state.sqlite.pre-v3-${dayOf(1)}`]);
  } finally {
    await s.done();
  }
});

test("US-3: pre-compact copies, hand-made backups and look-alikes are never deleted, whatever their age", async () => {
  const s = await sandbox();
  try {
    const keep = ["delegate-jobs.json.pre-compact-2026-01-01", "auth.json.pre-hostfix-074202", "routines.json.bak-pre-folderfix-20261217", "notes-pre-v4-2026-01-01", "state.sqlite.pre-v4-2026-01-01.tmp"];
    for (const n of keep) await s.put(s.requests, n);
    await s.put(s.topics, "state.sqlite.pre-resort-v2-2026-01-01.tmp-77");
    // a copy dated long ago but NOT in a store folder is out of reach
    const other = join(s.root, "elsewhere");
    await mkdir(other);
    await s.put(other, "state.sqlite.pre-v4-2026-01-01");
    await run(s);
    assert.deepEqual(await s.ls(s.requests), [...keep].sort());
    assert.deepEqual(await s.ls(s.topics), ["state.sqlite.pre-resort-v2-2026-01-01.tmp-77"]);
    assert.deepEqual(await s.ls(other), ["state.sqlite.pre-v4-2026-01-01"]);
  } finally {
    await s.done();
  }
});

test("a directory or a symlink with a covered name is left alone", async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.requests, "state.sqlite.pre-v4-2026-01-01"));
    await s.put(s.requests, "target");
    await symlink(join(s.requests, "target"), join(s.requests, "state.sqlite.pre-v3-2026-01-01"));
    await run(s);
    assert.deepEqual(await s.ls(s.requests), ["state.sqlite.pre-v3-2026-01-01", "state.sqlite.pre-v4-2026-01-01", "target"]);
  } finally {
    await s.done();
  }
});

test("a copy with no readable date is left, and named once in the log (not again on later runs)", async () => {
  const s = await sandbox();
  try {
    await s.put(s.requests, "state.sqlite.pre-v4-garbage");
    const seen = new Set();
    const a = await run(s, { undatedSeen: seen });
    const b = await run(s, { undatedSeen: seen });
    assert.deepEqual(await s.ls(s.requests), ["state.sqlite.pre-v4-garbage"]);
    assert.equal(a.warns.length, 1);
    assert.match(a.warns[0], /state\.sqlite\.pre-v4-garbage.*no readable date/);
    assert.deepEqual(b.warns, []);
  } finally {
    await s.done();
  }
});

test("US-4: a copy that can't be deleted is logged with its reason, the others are still swept, the next run tries again", async () => {
  const s = await sandbox();
  try {
    await s.put(s.requests, "state.sqlite.pre-v3-2026-01-01");
    await s.put(s.requests, "state.sqlite.pre-v4-2026-01-02");
    await s.put(s.topics, "state.sqlite.pre-resort-v2-2026-01-03");
    let failing = true;
    const { unlink } = await import("node:fs/promises");
    const guarded = async (p) => {
      if (failing && p.endsWith("pre-v3-2026-01-01")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return unlink(p);
    };
    const first = await run(s, { unlink: guarded });
    assert.deepEqual(await s.ls(s.requests), ["state.sqlite.pre-v3-2026-01-01"]);
    assert.deepEqual(await s.ls(s.topics), []);
    assert.equal(first.warns.length, 1);
    assert.match(first.warns[0], /pre-v3-2026-01-01.*EACCES/);
    failing = false;
    await run(s, { unlink: guarded });
    assert.deepEqual(await s.ls(s.requests), []);
  } finally {
    await s.done();
  }
});

test("a store folder that does not exist yet is skipped without a message; an unreadable one is warned about and the other still runs", async () => {
  const s = await sandbox();
  try {
    await s.put(s.topics, "state.sqlite.pre-resort-v2-2026-01-01");
    const gone = await run(s, { dirs: [join(s.root, "nope"), s.topics] });
    assert.deepEqual(gone.warns, []);
    assert.deepEqual(await s.ls(s.topics), []);

    await s.put(s.topics, "state.sqlite.pre-resort-v2-2026-01-02");
    const file = join(s.root, "afile");
    await writeFile(file, "x");
    const bad = await run(s, { dirs: [file, s.topics] });
    assert.equal(bad.warns.length, 1);
    assert.match(bad.warns[0], /afile/);
    assert.deepEqual(await s.ls(s.topics), []);
  } finally {
    await s.done();
  }
});

async function until(cond) {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition not reached");
}

test("US-5: it sweeps at start and then again on its interval, and not after stop()", async () => {
  const s = await sandbox();
  try {
    await s.put(s.requests, "state.sqlite.pre-v4-2026-01-01");
    const lines = [];
    const gc = startMigrationCopyGc({ dirs: [s.requests, s.topics], now: () => NOW, intervalMs: 30, log: (l) => lines.push(l), warn: () => {} });
    await until(() => lines.length >= 1); // the start sweep
    // a copy that crosses the period later is removed by a later run, with no restart
    await s.put(s.topics, "state.sqlite.pre-resort-v2-2026-01-02");
    await until(() => lines.length >= 2);
    gc.stop();
    assert.deepEqual(await s.ls(s.topics), []);
    await new Promise((r) => setTimeout(r, 100)); // let a tick already in flight finish
    await s.put(s.topics, "state.sqlite.pre-resort-v2-2026-01-03");
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(await s.ls(s.topics), ["state.sqlite.pre-resort-v2-2026-01-03"], "no run after stop()");
  } finally {
    await s.done();
  }
});

test("the default folders are the request and topic store folders, through statePath, and the daily cadence is 24 h", () => {
  const src = readFileSync(new URL("./migrationCopyGc.mjs", import.meta.url), "utf8");
  assert.match(src, /statePath\("requests"\)/);
  assert.match(src, /statePath\("topics"\)/);
  assert.match(src, /MIGRATION_COPY_GC_INTERVAL_MS = 24 \* 3600 \* 1000/);
});

test("index.mjs starts the sweep at boot", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(src, /import \{ startMigrationCopyGc \} from "\.\/migrationCopyGc\.mjs"/);
  assert.match(src, /startMigrationCopyGc\(\)/);
});
