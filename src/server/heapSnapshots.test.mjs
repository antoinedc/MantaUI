import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, utimesSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import {
  HEAP_SNAPSHOT_FLAG,
  HEAP_SNAPSHOT_KEEP,
  HEAP_SNAPSHOT_MAX_AGE_MS,
  heapSnapshotDir,
  prepareHeapSnapshotDir,
  sweepHeapSnapshots,
  formatHeapSnapshotNotice,
  handleHeapSnapshotsAtBoot,
} from "./heapSnapshots.mjs";

const DAY = 24 * 3600 * 1000;
const tmp = () => mkdtempSync(join(tmpdir(), "manta-heapsnap-"));
function snap(dir, name, { ageMs = 0, now, bytes = 10 } = {}) {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(bytes, 1));
  const t = new Date(now - ageMs);
  utimesSync(p, t, t);
  return p;
}

// --- the flag really makes V8 leave a snapshot behind (AC: "verify the flag really works") ----------------------------

test("node with --heapsnapshot-near-heap-limit=1 + --diagnostic-dir leaves a .heapsnapshot when it runs out of memory", () => {
  const dir = tmp();
  try {
    const r = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=48",
        `${HEAP_SNAPSHOT_FLAG}=1`,
        `--diagnostic-dir=${dir}`,
        "-e",
        "const keep = []; for (;;) keep.push(new Array(50_000).fill({ a: Math.random() }));",
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    assert.notEqual(r.status, 0, `the child must have died (stderr: ${String(r.stderr).slice(-300)})`);
    assert.match(String(r.stderr), /heap out of memory/i, "it must have died of the heap limit, not something else");
    const files = readdirSync(dir).filter((f) => f.endsWith(".heapsnapshot"));
    assert.equal(files.length, 1, `exactly one snapshot expected, got ${JSON.stringify(readdirSync(dir))}`);
    assert.ok(statSync(join(dir, files[0])).size > 1000, "the snapshot has content");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same child WITHOUT the flag leaves nothing (the test above proves the flag, not a side effect)", () => {
  const dir = tmp();
  try {
    const r = spawnSync(
      process.execPath,
      ["--max-old-space-size=48", `--diagnostic-dir=${dir}`, "-e", "const keep = []; for (;;) keep.push(new Array(50_000).fill({ a: Math.random() }));"],
      { encoding: "utf8", timeout: 120_000 },
    );
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- where the snapshots land -------------------------------------------------------------------------------------------

test("heapSnapshotDir is under the state home (statePath), not a fresh homedir join", () => {
  assert.equal(heapSnapshotDir(), statePath("heap-snapshots"));
});

test("prepareHeapSnapshotDir creates the directory 0700 and tightens one that is looser", async () => {
  const base = tmp();
  try {
    const dir = join(base, "a", "heap-snapshots");
    await prepareHeapSnapshotDir(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    // pre-existing, world-readable
    const loose = join(base, "loose");
    mkdirSync(loose, { mode: 0o755 });
    await prepareHeapSnapshotDir(loose);
    assert.equal(statSync(loose).mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// --- retention ----------------------------------------------------------------------------------------------------------

test("retention constants: newest 1, 14 days", () => {
  assert.equal(HEAP_SNAPSHOT_KEEP, 1);
  assert.equal(HEAP_SNAPSHOT_MAX_AGE_MS, 14 * DAY);
});

test("sweep keeps only the newest snapshot and deletes the older ones", async () => {
  const dir = tmp();
  const now = Date.now();
  try {
    snap(dir, "Heap.old1.heapsnapshot", { ageMs: 3 * DAY, now });
    const newest = snap(dir, "Heap.new.heapsnapshot", { ageMs: 1 * DAY, now });
    snap(dir, "Heap.old2.heapsnapshot", { ageMs: 2 * DAY, now });
    const r = await sweepHeapSnapshots({ dir, now });
    assert.deepEqual(readdirSync(dir), ["Heap.new.heapsnapshot"]);
    assert.equal(r.kept.length, 1);
    assert.equal(r.kept[0].path, newest);
    assert.equal(r.removed.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweep deletes even the newest snapshot once it is older than 14 days", async () => {
  const dir = tmp();
  const now = Date.now();
  try {
    snap(dir, "Heap.a.heapsnapshot", { ageMs: 15 * DAY, now });
    snap(dir, "Heap.b.heapsnapshot", { ageMs: 20 * DAY, now });
    const r = await sweepHeapSnapshots({ dir, now });
    assert.deepEqual(readdirSync(dir), []);
    assert.deepEqual(r.kept, []);
    assert.equal(r.removed.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweep keeps a snapshot that is just inside 14 days", async () => {
  const dir = tmp();
  const now = Date.now();
  try {
    snap(dir, "Heap.a.heapsnapshot", { ageMs: 14 * DAY - 60_000, now });
    const r = await sweepHeapSnapshots({ dir, now });
    assert.equal(r.kept.length, 1);
    assert.equal(existsSync(join(dir, "Heap.a.heapsnapshot")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweep touches nothing but regular .heapsnapshot files (other files, subdirs, symlinks stay)", async () => {
  const dir = tmp();
  const outside = tmp();
  const now = Date.now();
  try {
    snap(dir, "notes.txt", { ageMs: 40 * DAY, now });
    snap(dir, "report.json", { ageMs: 40 * DAY, now });
    mkdirSync(join(dir, "sub.heapsnapshot"));
    const target = snap(outside, "precious.heapsnapshot", { ageMs: 40 * DAY, now });
    symlinkSync(target, join(dir, "link.heapsnapshot"));
    await sweepHeapSnapshots({ dir, now });
    assert.deepEqual(readdirSync(dir).sort(), ["link.heapsnapshot", "notes.txt", "report.json", "sub.heapsnapshot"]);
    assert.equal(existsSync(target), true, "a symlink target outside the dir is never followed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("sweep of a missing directory is a no-op, and a delete that fails is reported, not thrown", async () => {
  const base = tmp();
  try {
    const r = await sweepHeapSnapshots({ dir: join(base, "nope"), now: Date.now() });
    assert.deepEqual(r, { kept: [], removed: [], failed: [] });
    const dir = join(base, "d");
    mkdirSync(dir);
    const now = Date.now();
    snap(dir, "Heap.a.heapsnapshot", { ageMs: 1 * DAY, now });
    snap(dir, "Heap.b.heapsnapshot", { ageMs: 2 * DAY, now });
    const r2 = await sweepHeapSnapshots({
      dir,
      now,
      unlink: async () => {
        throw new Error("EPERM");
      },
    });
    assert.equal(r2.failed.length, 1);
    assert.equal(r2.removed.length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// --- the line that gets noticed -----------------------------------------------------------------------------------------

test("formatHeapSnapshotNotice names path, size and time", () => {
  const line = formatHeapSnapshotNotice({ path: "/h/.manta/heap-snapshots/Heap.x.heapsnapshot", size: 3 * 1024 * 1024 * 1024, mtimeMs: Date.UTC(2026, 10, 30, 15, 0, 0) });
  assert.match(line, /^\[heap-snapshots\]/);
  assert.match(line, /\/h\/\.manta\/heap-snapshots\/Heap\.x\.heapsnapshot/);
  assert.match(line, /3\.0 GB/);
  assert.match(line, /2026-11-30T15:00:00/);
  assert.match(line, /previous (crash|run)/i);
});

test("boot: prepares the dir, sweeps, and logs ONE line for the surviving snapshot", async () => {
  const base = tmp();
  const dir = join(base, "heap-snapshots");
  const now = Date.now();
  try {
    mkdirSync(dir);
    snap(dir, "Heap.old.heapsnapshot", { ageMs: 3 * DAY, now });
    snap(dir, "Heap.new.heapsnapshot", { ageMs: 1 * DAY, now, bytes: 2048 });
    const logs = [];
    await handleHeapSnapshotsAtBoot({ dir, now, execArgv: [`${HEAP_SNAPSHOT_FLAG}=1`, `--diagnostic-dir=${dir}`], log: (l) => logs.push(l), warn: (l) => logs.push(`WARN ${l}`) });
    assert.deepEqual(readdirSync(dir), ["Heap.new.heapsnapshot"]);
    const notices = logs.filter((l) => l.includes("Heap.new.heapsnapshot"));
    assert.equal(notices.length, 1, JSON.stringify(logs));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("boot: no snapshot, no notice; a process that was NOT started with the flag says so once", async () => {
  const base = tmp();
  const dir = join(base, "heap-snapshots");
  try {
    const logs = [];
    await handleHeapSnapshotsAtBoot({ dir, now: Date.now(), execArgv: [], log: (l) => logs.push(l), warn: (l) => logs.push(l) });
    assert.equal(logs.filter((l) => /previous/i.test(l)).length, 0);
    assert.equal(logs.filter((l) => l.includes(HEAP_SNAPSHOT_FLAG)).length, 1, JSON.stringify(logs));
    const armed = [];
    await handleHeapSnapshotsAtBoot({ dir, now: Date.now(), execArgv: [`${HEAP_SNAPSHOT_FLAG}=1`], log: (l) => armed.push(l), warn: (l) => armed.push(l) });
    assert.equal(armed.filter((l) => l.includes("NOT")).length, 0, JSON.stringify(armed));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("boot never throws, even when the directory cannot be created", async () => {
  const base = tmp();
  try {
    writeFileSync(join(base, "file"), "x");
    const logs = [];
    await handleHeapSnapshotsAtBoot({ dir: join(base, "file", "heap"), now: Date.now(), execArgv: [], log: (l) => logs.push(l), warn: (l) => logs.push(l) });
    assert.ok(logs.some((l) => /heap-snapshots/.test(l)));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
