// heapSnapshots.mjs — what manta-server leaves behind when it runs out of memory, and how that is kept from filling the disk.
//
// WHY. manta-server crashed twice on 2026-11-30 with "JavaScript heap out of memory" and all that was left was a stack trace. V8 can
// write ONE heap snapshot just before it dies of that (`v8.setHeapSnapshotNearHeapLimit(1)`), into the directory named by node's
// `--diagnostic-dir`. The supervisors (systemd unit, LaunchAgent, install.sh's nohup fallback) start node with
// `--diagnostic-dir=<~/.manta/heap-snapshots>` only; THIS module turns the snapshot on, at every server start, and only when the disk can
// hold it. A snapshot is about as big as the heap (limit ~4.3 GB here) and writing one onto a nearly full disk makes things worse, so:
//   free space on the snapshot directory's filesystem (statfs, after the retention sweep) >= heap limit x 1.5 + 1 GiB  -> enabled,
//   otherwise it is left off and ONE journal line says so with the numbers. It is decided once per start; not re-checked while running.
// (A static `--heapsnapshot-near-heap-limit` flag could not make that per-start decision. Without a `--diagnostic-dir` the snapshot would
// land in the working directory, so a process not started with one never enables it.)
//
// PRIVACY. A heap snapshot is the process's memory: it can contain box tokens, secrets and conversation text. The directory is 0700,
// and nothing reads, uploads or sends these files anywhere — they are for a person on the box.
//
// RETENTION. Keep the newest 1, delete anything older than 14 days; the sweep runs at server start, before the room check, so an old
// snapshot's space is counted as it stands.

import { chmod, lstat, mkdir, readdir, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { getHeapStatistics, setHeapSnapshotNearHeapLimit } from "node:v8";
import { statePath } from "../shared/paths.mjs";

export const HEAP_SNAPSHOT_DIRNAME = "heap-snapshots";
export const HEAP_SNAPSHOT_KEEP = 1;
export const HEAP_SNAPSHOT_MAX_AGE_MS = 14 * 24 * 3600 * 1000;

/** The default directory: `<state home>/.manta/heap-snapshots` (the supervisors pass the same path to `--diagnostic-dir`). */
export function heapSnapshotDir() {
  return statePath(HEAP_SNAPSHOT_DIRNAME);
}

/** The `--diagnostic-dir=` this process was started with (argv, else NODE_OPTIONS), if any — where V8 will actually write. */
function diagnosticDirOf(execArgv, env = process.env) {
  const fromList = (list) => {
    for (const a of list) {
      if (typeof a === "string" && a.startsWith("--diagnostic-dir=") && a.length > "--diagnostic-dir=".length) {
        return a.slice("--diagnostic-dir=".length);
      }
    }
    return null;
  };
  return fromList(execArgv ?? []) ?? fromList(String(env?.NODE_OPTIONS ?? "").split(/\s+/));
}

/** Create the directory 0700 (parents as needed) and tighten one that already exists with looser permissions. */
export async function prepareHeapSnapshotDir(dir = heapSnapshotDir()) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

/**
 * Keep the newest `keep` snapshot(s) that are younger than `maxAgeMs`; delete every other regular `*.heapsnapshot` file in `dir`.
 * Nothing else is touched (other files, sub-directories and symlinks are left alone — a symlink is never followed). A missing
 * directory is an empty result; a delete that fails is reported in `failed`, never thrown.
 * @returns {Promise<{kept: {path:string,size:number,mtimeMs:number}[], removed: string[], failed: {path:string,error:string}[]}>}
 */
export async function sweepHeapSnapshots({
  dir = heapSnapshotDir(),
  now = Date.now(),
  keep = HEAP_SNAPSHOT_KEEP,
  maxAgeMs = HEAP_SNAPSHOT_MAX_AGE_MS,
  unlink: unlinkFile = unlink,
} = {}) {
  const out = { kept: [], removed: [], failed: [] };
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return out;
  }
  const found = [];
  for (const name of names) {
    if (!name.endsWith(".heapsnapshot")) continue;
    const path = join(dir, name);
    try {
      const st = await lstat(path);
      if (!st.isFile()) continue;
      found.push({ path, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // vanished between readdir and lstat
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const f of found) {
    if (out.kept.length < keep && now - f.mtimeMs <= maxAgeMs) {
      out.kept.push(f);
      continue;
    }
    try {
      await unlinkFile(f.path);
      out.removed.push(f.path);
    } catch (e) {
      out.failed.push({ path: f.path, error: e?.message ?? String(e) });
    }
  }
  return out;
}

const gb = 1024 * 1024 * 1024;
const mb = 1024 * 1024;
function humanSize(bytes) {
  return bytes >= gb ? `${(bytes / gb).toFixed(1)} GB` : `${(bytes / mb).toFixed(1)} MB`;
}

/** The one journal line that says a snapshot from an earlier process is on disk. */
export function formatHeapSnapshotNotice({ path, size, mtimeMs }) {
  return `[heap-snapshots] a heap snapshot from a previous crash is on this box: ${path} (${humanSize(size)}, written ${new Date(mtimeMs).toISOString()}). It contains process memory — keep it private; it is deleted after 14 days or when a newer one is written.`;
}

/** Free space a snapshot needs: the heap limit x 1.5 + 1 GiB (the snapshot is about heap-sized; the rest is headroom for the box). */
export function snapshotRoomNeeded(heapLimit) {
  return Math.ceil((Number(heapLimit) || 0) * 1.5) + gb;
}

/**
 * Is there room for a snapshot on `dir`'s filesystem? Free = what an unprivileged process may use (`bavail` x `bsize`).
 * A statfs that fails means room cannot be proven, so it is a "no" (never thrown).
 * @returns {Promise<{enabled: boolean, free?: number, needed: number, error?: string}>}
 */
export async function heapSnapshotRoom({ dir, heapLimit = getHeapStatistics().heap_size_limit, statfs: statfsFn = statfs } = {}) {
  const needed = snapshotRoomNeeded(heapLimit);
  try {
    const st = await statfsFn(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(free)) return { enabled: false, needed, error: "statfs returned no usable numbers" };
    return { enabled: free >= needed, free, needed };
  } catch (e) {
    return { enabled: false, needed, error: e?.message ?? String(e) };
  }
}

/**
 * Server start: make the directory, sweep it, log one line for the surviving snapshot (it can only be from a previous process), then
 * decide whether a snapshot may be written if this process runs out of memory — and if so turn it on. Not enabled (one line says why,
 * with the numbers) when the process has no --diagnostic-dir, when free space is below `heapSnapshotRoom`'s threshold, or when the
 * V8 call fails. Never throws.
 * @returns {Promise<{kept: object[], removed: string[], failed: object[], enabled: boolean}>}
 */
export async function handleHeapSnapshotsAtBoot({
  dir,
  now = Date.now(),
  execArgv = process.execArgv,
  env = process.env,
  heapLimit,
  statfs: statfsFn,
  setNearHeapLimit = setHeapSnapshotNearHeapLimit,
  log = (l) => console.log(l),
  warn = (l) => console.warn(l),
} = {}) {
  const diagnosticDir = diagnosticDirOf(execArgv, env);
  const target = dir ?? diagnosticDir ?? heapSnapshotDir();
  const result = { kept: [], removed: [], failed: [], enabled: false };
  try {
    await prepareHeapSnapshotDir(target);
    const r = await sweepHeapSnapshots({ dir: target, now });
    Object.assign(result, r);
    for (const f of r.failed) warn(`[heap-snapshots] could not delete ${f.path}: ${f.error}`);
    for (const k of r.kept) log(formatHeapSnapshotNotice(k));
    if (!diagnosticDir) {
      log(`[heap-snapshots] out-of-memory snapshot DISABLED: this process was not started with --diagnostic-dir, so V8 would write it into the working directory (the service definition is patched on the next update).`);
      return result;
    }
    const room = await heapSnapshotRoom({ dir: target, heapLimit, ...(statfsFn ? { statfs: statfsFn } : {}) });
    if (!room.enabled) {
      const why = room.error
        ? `could not read the free space of ${target} (${room.error}); needs ${humanSize(room.needed)}`
        : `free ${humanSize(room.free)} on the filesystem of ${target}, needs ${humanSize(room.needed)} (heap limit x 1.5 + 1 GB)`;
      log(`[heap-snapshots] out-of-memory snapshot DISABLED: ${why}. Decided at start; a crash will leave no snapshot.`);
      return result;
    }
    setNearHeapLimit(1);
    result.enabled = true;
    return result;
  } catch (e) {
    warn(`[heap-snapshots] could not prepare ${target}: ${e?.message ?? e}`);
    return result;
  }
}
