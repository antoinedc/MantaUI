import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, utimesSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import {
  HEAP_SNAPSHOT_KEEP,
  HEAP_SNAPSHOT_MAX_AGE_MS,
  heapSnapshotDir,
  prepareHeapSnapshotDir,
  sweepHeapSnapshots,
  formatHeapSnapshotNotice,
  handleHeapSnapshotsAtBoot,
  heapSnapshotRoom,
  snapshotRoomNeeded,
} from "./heapSnapshots.mjs";

const GiB = 1024 ** 3;
const MODULE_URL = new URL("./heapSnapshots.mjs", import.meta.url).href;

const DAY = 24 * 3600 * 1000;
const tmp = () => mkdtempSync(join(tmpdir(), "manta-heapsnap-"));
function snap(dir, name, { ageMs = 0, now, bytes = 10 } = {}) {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(bytes, 1));
  const t = new Date(now - ageMs);
  utimesSync(p, t, t);
  return p;
}

// --- V8 really writes the snapshot into --diagnostic-dir, via the runtime API the server calls at start -----------------

const ALLOCATE = "const keep = []; for (;;) keep.push(new Array(50_000).fill({ a: Math.random() }));";

test("a child that runs handleHeapSnapshotsAtBoot (real statfs, real v8) and then runs out of memory leaves ONE .heapsnapshot in --diagnostic-dir", () => {
  const dir = tmp();
  try {
    const r = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=48",
        `--diagnostic-dir=${dir}`,
        "--input-type=module",
        "-e",
        `import { handleHeapSnapshotsAtBoot } from ${JSON.stringify(MODULE_URL)};
         const r = await handleHeapSnapshotsAtBoot({ log: () => {}, warn: (l) => console.error(l) });
         if (!r.enabled) { console.error("NOT ENABLED " + JSON.stringify(r)); process.exit(3); }
         ${ALLOCATE}`,
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    assert.notEqual(r.status, 3, `boot decided against the snapshot: ${r.stderr}`);
    assert.match(String(r.stderr), /heap out of memory/i, "it must have died of the heap limit, not something else");
    const files = readdirSync(dir).filter((f) => f.endsWith(".heapsnapshot"));
    assert.equal(files.length, 1, `exactly one snapshot expected, got ${JSON.stringify(readdirSync(dir))}`);
    assert.ok(statSync(join(dir, files[0])).size > 1000, "the snapshot has content");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a child whose boot finds no room (injected statfs) logs it and leaves NOTHING when it runs out of memory", () => {
  const dir = tmp();
  try {
    const r = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=48",
        `--diagnostic-dir=${dir}`,
        "--input-type=module",
        "-e",
        `import { handleHeapSnapshotsAtBoot } from ${JSON.stringify(MODULE_URL)};
         await handleHeapSnapshotsAtBoot({ statfs: async () => ({ bavail: 10, bsize: 4096 }), log: console.error, warn: console.error });
         ${ALLOCATE}`,
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    assert.notEqual(r.status, 0);
    assert.match(String(r.stderr), /heap-snapshots\] .*DISABLED/);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("control: the same child that never enables the snapshot leaves nothing (the first test proves the runtime call, not a side effect)", () => {
  const dir = tmp();
  try {
    const r = spawnSync(process.execPath, ["--max-old-space-size=48", `--diagnostic-dir=${dir}`, "-e", ALLOCATE], { encoding: "utf8", timeout: 120_000 });
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- is there room? ------------------------------------------------------------------------------------------------------

test("needed room = heap limit x 1.5 + 1 GiB", () => {
  assert.equal(snapshotRoomNeeded(4 * GiB), 7 * GiB);
  assert.equal(snapshotRoomNeeded(0), GiB);
});

test("heapSnapshotRoom: enabled exactly when free (bavail x bsize) >= needed, with the numbers", async () => {
  const limit = 4 * GiB; // needs 7 GiB
  const at = (freeBytes) => async () => ({ bavail: freeBytes / 4096, bsize: 4096 });
  const enough = await heapSnapshotRoom({ dir: "/x", heapLimit: limit, statfs: at(7 * GiB) });
  assert.deepEqual(enough, { enabled: true, free: 7 * GiB, needed: 7 * GiB });
  const short = await heapSnapshotRoom({ dir: "/x", heapLimit: limit, statfs: at(7 * GiB - 4096) });
  assert.equal(short.enabled, false);
  assert.equal(short.free, 7 * GiB - 4096);
  assert.equal(short.needed, 7 * GiB);
  // uses bavail (what an unprivileged process may use), not bfree
  const r = await heapSnapshotRoom({ dir: "/x", heapLimit: limit, statfs: async () => ({ bavail: 1, bfree: 10 ** 9, bsize: 4096 }) });
  assert.equal(r.enabled, false);
});

test("heapSnapshotRoom: a statfs that fails means no room can be proven -> disabled, never thrown", async () => {
  const r = await heapSnapshotRoom({
    dir: "/x",
    heapLimit: 4 * GiB,
    statfs: async () => {
      throw new Error("ENOSYS");
    },
  });
  assert.equal(r.enabled, false);
  assert.match(r.error, /ENOSYS/);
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

const roomy = async () => ({ bavail: 100 * GiB / 4096, bsize: 4096 });

test("boot: prepares the dir, sweeps, enables the snapshot, and logs ONE line for the surviving snapshot", async () => {
  const base = tmp();
  const dir = join(base, "heap-snapshots");
  const now = Date.now();
  try {
    mkdirSync(dir);
    snap(dir, "Heap.old.heapsnapshot", { ageMs: 3 * DAY, now });
    snap(dir, "Heap.new.heapsnapshot", { ageMs: 1 * DAY, now, bytes: 2048 });
    const logs = [];
    const calls = [];
    const r = await handleHeapSnapshotsAtBoot({
      dir,
      now,
      execArgv: [`--diagnostic-dir=${dir}`],
      statfs: roomy,
      heapLimit: 4 * GiB,
      setNearHeapLimit: (n) => calls.push(n),
      log: (l) => logs.push(l),
      warn: (l) => logs.push(`WARN ${l}`),
    });
    assert.deepEqual(readdirSync(dir), ["Heap.new.heapsnapshot"]);
    assert.equal(logs.filter((l) => l.includes("Heap.new.heapsnapshot")).length, 1, JSON.stringify(logs));
    assert.equal(logs.filter((l) => /DISABLED/.test(l)).length, 0, "enabled: nothing to complain about");
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(calls, [1], "V8 is told to write exactly one snapshot");
    assert.equal(r.enabled, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("boot: free space is measured AFTER the sweep, so a deleted old snapshot's space counts", async () => {
  const base = tmp();
  const dir = join(base, "heap-snapshots");
  const now = Date.now();
  try {
    mkdirSync(dir);
    const old = snap(dir, "Heap.old.heapsnapshot", { ageMs: 20 * DAY, now });
    let sawOldWhenMeasured = null;
    await handleHeapSnapshotsAtBoot({
      dir,
      now,
      execArgv: [`--diagnostic-dir=${dir}`],
      heapLimit: 4 * GiB,
      statfs: async () => {
        sawOldWhenMeasured = existsSync(old);
        return { bavail: 100 * GiB / 4096, bsize: 4096 };
      },
      setNearHeapLimit: () => {},
      log: () => {},
      warn: () => {},
    });
    assert.equal(sawOldWhenMeasured, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("boot: not enough room -> the snapshot is NOT enabled and ONE line says so with free and needed", async () => {
  const base = tmp();
  const dir = join(base, "heap-snapshots");
  try {
    const logs = [];
    const calls = [];
    const r = await handleHeapSnapshotsAtBoot({
      dir,
      execArgv: [`--diagnostic-dir=${dir}`],
      heapLimit: 4 * GiB,
      statfs: async () => ({ bavail: (4.1 * GiB) / 4096, bsize: 4096 }),
      setNearHeapLimit: (n) => calls.push(n),
      log: (l) => logs.push(l),
      warn: (l) => logs.push(l),
    });
    assert.deepEqual(calls, [], "V8 is never told to take a snapshot");
    assert.equal(r.enabled, false);
    const lines = logs.filter((l) => /DISABLED/.test(l));
    assert.equal(lines.length, 1, JSON.stringify(logs));
    assert.match(lines[0], /^\[heap-snapshots\]/);
    assert.match(lines[0], /free 4\.1 GB/);
    assert.match(lines[0], /needs 7\.0 GB/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("boot: a process not started with --diagnostic-dir never enables it (V8 would write into the working directory)", async () => {
  const base = tmp();
  const dir = join(base, "heap-snapshots");
  try {
    const logs = [];
    const calls = [];
    const r = await handleHeapSnapshotsAtBoot({
      dir,
      execArgv: [],
      env: {},
      heapLimit: 4 * GiB,
      statfs: roomy,
      setNearHeapLimit: (n) => calls.push(n),
      log: (l) => logs.push(l),
      warn: (l) => logs.push(l),
    });
    assert.deepEqual(calls, []);
    assert.equal(r.enabled, false);
    assert.equal(logs.filter((l) => /DISABLED/.test(l) && l.includes("--diagnostic-dir")).length, 1, JSON.stringify(logs));
    // --diagnostic-dir given through NODE_OPTIONS counts
    const viaEnv = [];
    await handleHeapSnapshotsAtBoot({
      dir,
      execArgv: [],
      env: { NODE_OPTIONS: `--diagnostic-dir=${dir}` },
      heapLimit: 4 * GiB,
      statfs: roomy,
      setNearHeapLimit: (n) => viaEnv.push(n),
      log: () => {},
      warn: () => {},
    });
    assert.deepEqual(viaEnv, [1]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("boot never throws, even when the directory cannot be created or the V8 call fails", async () => {
  const base = tmp();
  try {
    writeFileSync(join(base, "file"), "x");
    const logs = [];
    await handleHeapSnapshotsAtBoot({ dir: join(base, "file", "heap"), execArgv: [], log: (l) => logs.push(l), warn: (l) => logs.push(l) });
    assert.ok(logs.some((l) => /heap-snapshots/.test(l)));
    const dir = join(base, "ok");
    const logs2 = [];
    const r = await handleHeapSnapshotsAtBoot({
      dir,
      execArgv: [`--diagnostic-dir=${dir}`],
      heapLimit: GiB,
      statfs: roomy,
      setNearHeapLimit: () => {
        throw new Error("boom");
      },
      log: (l) => logs2.push(l),
      warn: (l) => logs2.push(l),
    });
    assert.equal(r.enabled, false);
    assert.ok(logs2.some((l) => /boom/.test(l)));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
