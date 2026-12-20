import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, readdir, rm, writeFile, mkdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonSync, writeJsonAtomic, settleJsonWrites, removeStaleTempFiles, removeStaleTempFilesUnder, createDiskFullReporter, createStoreBackup } from "./jsonStore.mjs";

async function tmpDir() {
  const dir = await mkdtemp(join(tmpdir(), "manta-jsonstore-test-"));
  return dir;
}

// 1. readJsonSync on a missing file returns the fallback.
test("readJsonSync on a missing file returns the fallback", async () => {
  const dir = await tmpDir();
  const missing = join(dir, "nope.json");
  assert.deepEqual(readJsonSync(missing, { ok: true }), { ok: true });
  assert.deepEqual(readJsonSync(missing, []), []);
  assert.equal(readJsonSync(missing, null), null);
  await rm(dir, { recursive: true, force: true });
});

// 2. readJsonSync on a file containing invalid JSON returns the fallback and
//    does not throw.
test("readJsonSync on invalid JSON returns the fallback and does not throw", async () => {
  const dir = await tmpDir();
  const path = join(dir, "bad.json");
  await writeFile(path, "{ this is not json }}}");
  assert.deepEqual(readJsonSync(path, { fallback: true }), { fallback: true });
  assert.deepEqual(readJsonSync(path, []), []);
  await rm(dir, { recursive: true, force: true });
});

// 3. readJsonSync round-trips a value written by writeJsonAtomic.
test("readJsonSync round-trips a value written by writeJsonAtomic", async () => {
  const dir = await tmpDir();
  const path = join(dir, "rt.json");
  const value = { jobs: [{ id: "a", n: 1 }, { id: "b", n: 2 }] };
  await writeJsonAtomic(path, JSON.stringify(value, null, 2));
  assert.deepEqual(readJsonSync(path, null), value);
  await rm(dir, { recursive: true, force: true });
});

// 4. writeJsonAtomic with mode: 0o600 produces a file whose mode is 0600.
test("writeJsonAtomic with mode 0o600 produces a 0600 file", async () => {
  const dir = await tmpDir();
  const path = join(dir, "secret.json");
  await writeJsonAtomic(path, JSON.stringify({ secrets: [] }, null, 2), { mode: 0o600 });
  const mode = (await stat(path)).mode & 0o777;
  assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
  await rm(dir, { recursive: true, force: true });
});

// 5. writeJsonAtomic creates a missing parent directory.
test("writeJsonAtomic creates a missing parent directory", async () => {
  const dir = await tmpDir();
  const path = join(dir, "nested", "deep", "store.json");
  await writeJsonAtomic(path, JSON.stringify({ x: 1 }));
  assert.deepEqual(readJsonSync(path, null), { x: 1 });
  await rm(dir, { recursive: true, force: true });
});

// 6. Writing over an existing file replaces it and leaves no temp file behind
//    in the directory.
test("writeJsonAtomic replaces an existing file and leaves no temp behind", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  await writeJsonAtomic(path, JSON.stringify({ v: 1 }));
  await writeJsonAtomic(path, JSON.stringify({ v: 2, more: true }));

  // Content is the latest write.
  assert.deepEqual(readJsonSync(path, null), { v: 2, more: true });

  // No temp files remain alongside the final file.
  const entries = await readdir(dir);
  const temps = entries.filter((e) => e.startsWith("store.json.tmp"));
  assert.deepEqual(temps, []);

  await rm(dir, { recursive: true, force: true });
});

// Extra: a default-mode write (no mode supplied) does not throw and is
// readable — guards the no-mode branch.
test("writeJsonAtomic without a mode writes and is readable", async () => {
  const dir = await tmpDir();
  const path = join(dir, "plain.json");
  await writeJsonAtomic(path, JSON.stringify({ hooks: [] }, null, 2));
  assert.deepEqual(readJsonSync(path, null), { hooks: [] });
  await rm(dir, { recursive: true, force: true });
});

test("removeStaleTempFiles removes this store's old temp files only: not a fresh one, not another store's, not the store", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  await writeFile(path, "{}");
  const mk = async (name, ageMs) => {
    const f = join(dir, name);
    await writeFile(f, "partial");
    const t = new Date(Date.now() - ageMs);
    await utimes(f, t, t);
  };
  await mk("store.json.tmp-1-100-a", 3600_000);
  await mk("store.json.tmp-1-101-b", 11 * 60_000);
  await mk("store.json.tmp-1-102-c", 60_000);
  await mk("other.json.tmp-1-100-a", 3600_000);
  await mk("store.json.bak", 3600_000);
  assert.equal(await removeStaleTempFiles(path), 2);
  assert.deepEqual((await readdir(dir)).sort(), ["other.json.tmp-1-100-a", "store.json", "store.json.bak", "store.json.tmp-1-102-c"]);
  assert.equal(await removeStaleTempFiles(path), 0, "nothing left to remove");
  assert.equal(await removeStaleTempFiles(join(dir, "nowhere", "x.json")), 0, "no such folder: nothing was ever written");
  await rm(dir, { recursive: true, force: true });
});

// ---- a failed write leaves no temp file (item #78: 978 zero-byte leftovers filled the root disk) ----

const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

test("writeJsonAtomic removes its temp file when the write fails after the file was created, and rethrows", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  const io = {
    writeFile: async (file) => {
      await writeFile(file, ""); // the open() succeeded and made a zero-byte file; the data then did not fit
      throw enospc();
    },
  };
  await assert.rejects(writeJsonAtomic(path, "{}", { io }), { code: "ENOSPC" });
  assert.deepEqual(await readdir(dir), [], "no store, no temp file");
  await rm(dir, { recursive: true, force: true });
});

test("writeJsonAtomic removes its temp file when the rename fails, and leaves the old store as it was", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  await mkdir(path); // a rename of a file onto a directory fails for real
  await assert.rejects(writeJsonAtomic(path, "{}"));
  assert.deepEqual(await readdir(dir), ["store.json"], "only the directory that was in the way");
  await rm(dir, { recursive: true, force: true });
});

test("writeJsonAtomic reports a full disk through the injected reporter, with the store's path, and still rethrows", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  const seen = [];
  const io = { writeFile: async () => { throw enospc(); }, onDiskFull: async (p) => seen.push(p) };
  await assert.rejects(writeJsonAtomic(path, "{}", { io }), { code: "ENOSPC" });
  assert.deepEqual(seen, [path]);
  await rm(dir, { recursive: true, force: true });
});

test("the disk-full reporter logs one line per store per hour, with the free space", async () => {
  let t = 1_000_000;
  const lines = [];
  const report = createDiskFullReporter({ now: () => t, log: (m) => lines.push(m), freeBytes: async () => 5 * 1024 * 1024 });
  await report("/x/devices.json");
  await report("/x/devices.json");
  await report("/x/topology.json");
  t += 59 * 60_000;
  await report("/x/devices.json");
  assert.equal(lines.length, 2, "devices.json once, topology.json once");
  assert.equal(lines[0], "[jsonStore] devices.json not saved: disk full (5 MB free in /x)");
  t += 2 * 60_000;
  await report("/x/devices.json");
  assert.equal(lines.length, 3, "an hour later it is reported again");
});

test("removeStaleTempFilesUnder sweeps the leftovers of every store in a state dir, two folders down too, and leaves fresh ones and other files", async () => {
  const dir = await tmpDir();
  await mkdir(join(dir, "routines", "abc"), { recursive: true });
  const mk = async (rel, ageMs, body = "") => {
    const f = join(dir, rel);
    await writeFile(f, body);
    const t = new Date(Date.now() - ageMs);
    await utimes(f, t, t);
  };
  await mk("devices.json", 3600_000, "{}");
  await mk("devices.json.tmp-12-1797532764987-4u3", 3600_000);
  await mk("seat-assignments.json.tmp-12-1797532764987-4u4", 3600_000);
  await mk("delegate-jobs.json.live.tmp-12-1797532781355-4ud", 3600_000, "partial");
  await mk("routines/abc/memory.md.tmp-12-1797532764987-4u5", 3600_000);
  await mk("topology.json.tmp-backup-12-1797532764987", 3600_000);
  await mk("devices.json.tmp-12-1797532764987-4u6", 60_000); // a write in flight
  await mk("notes.tmp-draft.txt", 3600_000); // not ours
  assert.equal(await removeStaleTempFilesUnder(dir), 5);
  assert.deepEqual((await readdir(dir)).sort(), ["devices.json", "devices.json.tmp-12-1797532764987-4u6", "notes.tmp-draft.txt", "routines"]);
  assert.deepEqual(await readdir(join(dir, "routines", "abc")), []);
  assert.equal(await removeStaleTempFilesUnder(join(dir, "nowhere")), 0, "no such folder: nothing to sweep");
  await rm(dir, { recursive: true, force: true });
});

// ---- the one-time backup before a store is first rewritten destructively ----

const DAY1 = Date.UTC(2026, 11, 3, 12);
const backupsIn = async (dir) => (await readdir(dir)).filter((n) => n.includes(".pre-compact-"));

test("createStoreBackup: the first ensure() copies the original bytes beside the store, named by date, durably", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  const original = JSON.stringify({ jobs: [1, 2, 3] }, null, 2);
  await writeFile(path, original);
  const r = await createStoreBackup(path, { now: () => DAY1 }).ensure();
  assert.equal(r.ok, true);
  assert.equal(r.status, "created");
  assert.deepEqual(await backupsIn(dir), ["store.json.pre-compact-2026-12-03"]);
  assert.equal(await readFile(join(dir, "store.json.pre-compact-2026-12-03"), "utf-8"), original);
  assert.deepEqual((await readdir(dir)).sort(), ["store.json", "store.json.pre-compact-2026-12-03"], "no temp file is left");
  await rm(dir, { recursive: true, force: true });
});

test("createStoreBackup: an existing backup — from any day, and from a previous process — is never overwritten, and the store may be rewritten", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  await writeFile(path, "ORIGINAL");
  await createStoreBackup(path, { now: () => DAY1 }).ensure();
  await writeFile(path, "REWRITTEN BY THE FIRST MIGRATION");
  for (const day of [DAY1, DAY1 + 40 * 86_400_000]) {
    const r = await createStoreBackup(path, { now: () => day }).ensure(); // a later start: a new process, a new day
    assert.deepEqual([r.ok, r.status], [true, "exists"]);
  }
  assert.deepEqual(await backupsIn(dir), ["store.json.pre-compact-2026-12-03"]);
  assert.equal(await readFile(join(dir, "store.json.pre-compact-2026-12-03"), "utf-8"), "ORIGINAL");
  await rm(dir, { recursive: true, force: true });
});

test("createStoreBackup: no store yet is nothing to lose; a failed copy leaves no file and says no; a disk with no room is not copied onto", async () => {
  const dir = await tmpDir();
  const path = join(dir, "store.json");
  assert.deepEqual(await createStoreBackup(path).ensure(), { ok: true, status: "none" });
  await writeFile(path, "x".repeat(1000));
  const logs = [];
  const full = createStoreBackup(path, { now: () => DAY1, log: (m) => logs.push(m), copy: async (from, to) => { await writeFile(to, "partial"); throw new Error("ENOSPC: no space left on device"); } });
  const r = await full.ensure();
  assert.equal(r.ok, false);
  assert.match(r.error, /ENOSPC/);
  assert.deepEqual((await readdir(dir)).sort(), ["store.json"], "the partial copy is gone");
  await full.ensure();
  assert.equal(logs.length, 1, "the same failure is reported once, not every minute");
  let copies = 0;
  const tight = createStoreBackup(path, { now: () => DAY1, log: () => {}, freeBytes: async () => 1000 + 10, headroomBytes: 64, copy: async () => { copies++; } });
  const t = await tight.ensure();
  assert.equal(t.ok, false);
  assert.match(t.error, /free/);
  assert.equal(copies, 0, "nothing was copied: there is clearly no room");
  const ok = await createStoreBackup(path, { now: () => DAY1, freeBytes: async () => 1000 + 64, headroomBytes: 64 }).ensure();
  assert.equal(ok.ok, true, "exactly enough room is enough");
  await rm(dir, { recursive: true, force: true });
});

test("settleJsonWrites waits for a write that was started and not awaited (a shutdown must not drop it)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jsonstore-settle-"));
  try {
    const file = join(dir, "later.json");
    const started = writeJsonAtomic(file, JSON.stringify({ n: 1 })); // not awaited, like a background store write
    await settleJsonWrites();
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { n: 1 });
    await started;
    await settleJsonWrites(); // nothing pending: returns
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("settleJsonWrites does not throw for a write that failed; the caller still gets the failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jsonstore-settle-fail-"));
  try {
    const blocker = join(dir, "file");
    await writeFile(blocker, "x");
    const failed = writeJsonAtomic(join(blocker, "child.json"), "{}"); // the parent is a file: ENOTDIR
    const outcome = failed.then(() => null, (e) => e);
    await settleJsonWrites();
    assert.ok(await outcome, "the writer's own promise rejected");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
