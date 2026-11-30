// heapSnapshots.mjs — what manta-server leaves behind when it runs out of memory, and how that is kept from filling the disk.
//
// WHY. manta-server crashed twice on 2026-11-30 with "JavaScript heap out of memory" and all that was left was a stack trace. The
// supervisors (systemd unit, LaunchAgent, install.sh's nohup fallback) now start node with
//   --heapsnapshot-near-heap-limit=1 --diagnostic-dir=<~/.manta/heap-snapshots>
// so V8 writes ONE snapshot just before it dies. Nothing here takes the snapshot; this module only (a) makes sure the directory
// exists and is private, (b) keeps it small, (c) makes a snapshot from a previous crash visible in the journal.
//
// PRIVACY. A heap snapshot is the process's memory: it can contain box tokens, secrets and conversation text. The directory is 0700,
// and nothing reads, uploads or sends these files anywhere — they are for a person on the box.
//
// DISK. A snapshot is the size of the heap (several GB on this box), so: keep the newest 1, delete anything older than 14 days. The
// sweep runs at server start, so while a process is dying the previous snapshot is still on disk (peak: two).

import { chmod, lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";

export const HEAP_SNAPSHOT_FLAG = "--heapsnapshot-near-heap-limit";
export const HEAP_SNAPSHOT_DIRNAME = "heap-snapshots";
export const HEAP_SNAPSHOT_KEEP = 1;
export const HEAP_SNAPSHOT_MAX_AGE_MS = 14 * 24 * 3600 * 1000;

/** The default directory: `<state home>/.manta/heap-snapshots` (the supervisors pass the same path to `--diagnostic-dir`). */
export function heapSnapshotDir() {
  return statePath(HEAP_SNAPSHOT_DIRNAME);
}

/** The `--diagnostic-dir=` this process was started with, if any (so the sweep looks where V8 actually writes). */
function diagnosticDirOf(execArgv) {
  for (const a of execArgv ?? []) {
    if (typeof a === "string" && a.startsWith("--diagnostic-dir=") && a.length > "--diagnostic-dir=".length) {
      return a.slice("--diagnostic-dir=".length);
    }
  }
  return null;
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

/**
 * Server start: make the directory, sweep it, and log one line for the surviving snapshot (it can only be from a previous process).
 * A process that was not started with the flag says so once — an existing box whose unit has not been patched yet. Never throws.
 */
export async function handleHeapSnapshotsAtBoot({
  dir = diagnosticDirOf(process.execArgv) ?? heapSnapshotDir(),
  now = Date.now(),
  execArgv = process.execArgv,
  log = (l) => console.log(l),
  warn = (l) => console.warn(l),
} = {}) {
  try {
    if (!(execArgv ?? []).some((a) => typeof a === "string" && a.startsWith(HEAP_SNAPSHOT_FLAG))) {
      warn(`[heap-snapshots] this process was started without ${HEAP_SNAPSHOT_FLAG}: an out-of-memory crash will NOT leave a snapshot (the service definition is patched on the next update).`);
    }
    await prepareHeapSnapshotDir(dir);
    const r = await sweepHeapSnapshots({ dir, now });
    for (const f of r.failed) warn(`[heap-snapshots] could not delete ${f.path}: ${f.error}`);
    for (const k of r.kept) log(formatHeapSnapshotNotice(k));
    return r;
  } catch (e) {
    warn(`[heap-snapshots] could not prepare ${dir}: ${e?.message ?? e}`);
    return { kept: [], removed: [], failed: [] };
  }
}
