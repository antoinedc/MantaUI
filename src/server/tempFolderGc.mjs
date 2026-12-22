// tempFolderGc.mjs — keeps opencode's scratch folder from filling the disk (tracker item #67).
//
// WHY. opencode hands every run a scratch folder; on a box whose scratch lives on a big volume it is per-run junk that nothing removed:
// one dev box grew ~7 GB a week and filled its disk.
//
// WHICH FOLDERS. ONLY the ones named in MANTA_TEMP_GC_DIRS (PATH-style list). With none named the sweeper does nothing: `/tmp/opencode` and
// any other shared scratch folder where people keep working files (checkouts, reports, scripts) is never swept unless a box names it.
//
// WHAT IT DELETES. Only TOP-LEVEL entries of a configured folder, and only when the WHOLE entry is idle: the newest time of any file or
// link anywhere inside it — the later of its modification and its status-change time, so an unpacked or copied file that kept an old mtime
// still counts as new — is older than 48 h. A directory's own mtime is ignored on purpose: it is bumped by every delete, so a half-removed
// entry would otherwise look fresh for another 48 h. Age is checked AGAIN on every file at delete time: a file written after the scan stops
// the delete, and the entry is left as "changed".
//
// WHAT IT NEVER DELETES. An entry that is a git checkout or contains one (a `.git` file or folder), or contains a `.keep-temp-gc` file;
// the folder itself; anything outside it (a symlink is removed as a link, never followed — neither the entry itself
// nor one nested inside); an entry that a live process holds (its working directory, an open file, or a bound unix socket, read from /proc);
// an entry that holds the working area of a running task or busy session; an entry owned by another user; an entry containing another
// filesystem (a mount). If the work areas or the process list cannot be read the run deletes nothing — it never guesses.
//
// BOUNDS. Async I/O in batches with a yield between batches (the main thread is never held), and per run: a time limit, a node-count limit
// for the scan and a freed-bytes limit. A tree not finished when a limit hits is left (partly emptied) for the next run.
//
// ONE LOG LINE per run: removed / bytes freed / skipped with the reason. No setting, no UI.

import { lstat, readdir, readFile, readlink, realpath, rmdir, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { startPoller } from "./startPoller.mjs";

export const TEMP_GC_MAX_AGE_MS = 48 * 3600 * 1000;
export const TEMP_GC_INTERVAL_MS = 60 * 60 * 1000;
export const TEMP_GC_BOOT_DELAY_MS = 60 * 1000;
export const TEMP_GC_MAX_RUN_MS = 45 * 1000;
export const TEMP_GC_MAX_NODES = 400_000;
export const TEMP_GC_MAX_FREED_BYTES = 8 * 1024 ** 3;
export const TEMP_GC_BATCH = 64;
/** A folder to sweep must have at least this many path levels: `/mnt/vol/dev-cache` (3) is a parent of other things; `/mnt/vol/dev-cache/scratch` (4) is a scratch folder. */
export const TEMP_GC_MIN_ROOT_DEPTH = 4;
/** An entry containing a file with this name is never deleted. */
export const TEMP_GC_KEEP_FILE = ".keep-temp-gc";
/** The folders to sweep, separated like PATH. The only way a folder gets swept; an ops seam, not a user setting. */
export const TEMP_GC_DIRS_ENV = "MANTA_TEMP_GC_DIRS";

const gb = 1024 ** 3;
const mb = 1024 ** 2;
export const humanBytes = (n) => (n >= gb ? `${(n / gb).toFixed(1)} GB` : `${(n / mb).toFixed(1)} MB`);
const isGone = (e) => e?.code === "ENOENT" || e?.code === "ENOTDIR";
const yieldToLoop = () => new Promise((r) => setImmediate(r));

/** The folders to sweep: exactly what `MANTA_TEMP_GC_DIRS` names. None named, none swept. */
export function configuredTempRoots({ env = process.env } = {}) {
  return String(env?.[TEMP_GC_DIRS_ENV] ?? "")
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
}

const pathDepth = (p) => p.split(sep).filter(Boolean).length;
const isAtOrInside = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

/**
 * Resolve candidate folders to real paths and refuse the ones that must never be swept: a relative path; one with fewer than
 * `TEMP_GC_MIN_ROOT_DEPTH` levels (`/home`, `/usr`, a volume's parent); one that is, or contains, the filesystem root, the home folder, the
 * system temp folder or any project folder (sweeping those would delete the user's work). A folder that does not exist is skipped silently.
 * `projectFolders` is read each time and a failure to read it refuses every folder: a guard that can't be checked is not skipped.
 * @returns {Promise<{roots: string[], refused: {path: string, reason: string}[]}>}
 */
export async function resolveTempRoots(candidates, { home = homedir(), tmp = tmpdir(), projectFolders = async () => [], realpathFn = realpath } = {}) {
  const roots = [];
  const refused = [];
  const real = async (p) => {
    try {
      return await realpathFn(p);
    } catch {
      return resolve(p);
    }
  };
  let protectedPaths;
  try {
    protectedPaths = [];
    for (const p of ["/", home, tmp, ...((await projectFolders()) ?? [])]) {
      if (typeof p === "string" && isAbsolute(p)) protectedPaths.push(await real(p));
    }
  } catch (e) {
    return { roots, refused: (candidates ?? []).map((c) => ({ path: String(c), reason: `could not read the project folders (${e?.message ?? e})` })) };
  }
  for (const c of candidates ?? []) {
    if (typeof c !== "string" || !isAbsolute(c)) {
      refused.push({ path: String(c), reason: "not an absolute path" });
      continue;
    }
    if (pathDepth(resolve(c)) < TEMP_GC_MIN_ROOT_DEPTH) {
      refused.push({ path: c, reason: `too close to the filesystem root (fewer than ${TEMP_GC_MIN_ROOT_DEPTH} levels)` });
      continue;
    }
    let path;
    try {
      path = await realpathFn(c);
    } catch (e) {
      if (isGone(e)) continue;
      refused.push({ path: c, reason: `unreadable: ${e?.message ?? e}` });
      continue;
    }
    const inside = protectedPaths.find((p) => isAtOrInside(p, path));
    if (pathDepth(path) < TEMP_GC_MIN_ROOT_DEPTH) refused.push({ path: c, reason: `resolves to ${path}, too close to the filesystem root` });
    else if (inside) refused.push({ path: c, reason: `is, or contains, ${inside} (the filesystem root, the home folder, the system temp folder or a project folder)` });
    else if (!roots.includes(path)) roots.push(path);
  }
  return { roots, refused };
}

/** Paths bound by unix sockets, from the text of /proc/net/unix (the path is the last column of a bound socket's line). */
export function parseUnixSocketPaths(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    const p = cols.length >= 8 ? cols.slice(7).join(" ") : "";
    if (p.startsWith("/")) out.push(p.replace(/ \(deleted\)$/, ""));
  }
  return out;
}

/**
 * Every path a live process holds: its working directory, each open file and each bound unix socket (read from /proc). A process we may
 * not look into (another user's) is counted, not guessed at. `supported: false` when the list can't be read at all (no /proc, or not even
 * our own process visible): the caller must then delete nothing.
 * @returns {Promise<{supported: boolean, paths: Set<string>, processes: number, unreadable: number}>}
 */
export async function scanHeldPaths({ procDir = "/proc", readdirFn = readdir, readlinkFn = readlink, readFileFn = readFile, batch = TEMP_GC_BATCH } = {}) {
  const paths = new Set();
  let pids;
  try {
    pids = (await readdirFn(procDir)).filter((n) => /^[0-9]+$/.test(n));
  } catch {
    return { supported: false, paths, processes: 0, unreadable: 0 };
  }
  let readable = 0;
  let unreadable = 0;
  const add = (target) => {
    if (typeof target === "string" && target.startsWith("/")) paths.add(target.replace(/ \(deleted\)$/, ""));
  };
  const one = async (pid) => {
    const base = join(procDir, pid);
    let fds;
    try {
      fds = await readdirFn(join(base, "fd"));
    } catch (e) {
      if (!isGone(e)) unreadable++;
      return;
    }
    readable++;
    try {
      add(await readlinkFn(join(base, "cwd")));
    } catch {
      // the process exited, or its cwd is not ours to read: the fds below still count
    }
    for (const fd of fds) {
      try {
        add(await readlinkFn(join(base, "fd", fd)));
      } catch {
        // closed since the listing
      }
    }
  };
  for (let i = 0; i < pids.length; i += batch) {
    await Promise.all(pids.slice(i, i + batch).map(one));
    await yieldToLoop();
  }
  if (readable === 0) return { supported: false, paths, processes: pids.length, unreadable };
  try {
    for (const p of parseUnixSocketPaths(await readFileFn(join(procDir, "net", "unix"), "utf8"))) add(p);
  } catch {
    // no socket table: sockets with an open file or cwd are still covered above
  }
  return { supported: true, paths, processes: pids.length, unreadable };
}

/**
 * The folders running work uses: every task that has not ended (its worktree and folders) and every busy session's folder. Both readers
 * are injected; a reader that throws makes the whole answer throw, so the sweep deletes nothing rather than guess.
 */
export function createActiveAreas({ loadJobs, listActiveSessionIds, sessionDirectory }) {
  return async () => {
    const areas = [];
    for (const j of (await loadJobs()) ?? []) {
      if (j?.status === "done" || j?.status === "failed" || j?.status === "stopped") continue;
      for (const f of [j?.worktree, j?.cwd, j?.parentDirectory]) if (typeof f === "string" && f) areas.push(f);
    }
    for (const sid of (await listActiveSessionIds()) ?? []) {
      const d = sessionDirectory(sid);
      if (typeof d === "string" && d) areas.push(d);
    }
    return areas;
  };
}

/** The first path segment under `root` that `p` is at or inside, or null (including when `p` is the root or above it). */
function topEntryOf(root, p) {
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (typeof p !== "string" || !p.startsWith(prefix)) return null;
  const rest = p.slice(prefix.length);
  const i = rest.indexOf(sep);
  const name = i < 0 ? rest : rest.slice(0, i);
  return name || null;
}

/**
 * Sweep the given folders once. Never throws.
 * @param {object} o
 * @param {string[]} o.roots                      already resolved real folders (see resolveTempRoots)
 * @param {() => Promise<string[]>} o.activeAreas  folders running work uses; rejects → nothing is deleted
 * @param {boolean} [o.dryRun]                    list what would go, delete nothing
 * @returns {Promise<{dryRun: boolean, skippedRun: string|null, removed: number, freedBytes: number, skipped: Record<string, number>, wouldRemove: {path: string, bytes: number}[], scanned: number, line: string}>}
 */
export async function sweepTempFolders({
  roots,
  activeAreas,
  dryRun = false,
  now = Date.now,
  maxAgeMs = TEMP_GC_MAX_AGE_MS,
  maxRunMs = TEMP_GC_MAX_RUN_MS,
  maxNodes = TEMP_GC_MAX_NODES,
  maxFreedBytes = TEMP_GC_MAX_FREED_BYTES,
  batch = TEMP_GC_BATCH,
  held = scanHeldPaths,
  fs = {},
  uid = process.getuid?.(),
  log = (l) => console.log(l),
} = {}) {
  const f = { lstat, readdir, rmdir, unlink, realpath, ...fs };
  const startedAt = now();
  const phase1Deadline = startedAt + maxRunMs / 2;
  const deadline = startedAt + maxRunMs;
  const cutoff = startedAt - maxAgeMs;
  const res = { dryRun, skippedRun: null, removed: 0, freedBytes: 0, skipped: {}, wouldRemove: [], scanned: 0, line: "" };
  const skip = (reason, n = 1) => void (res.skipped[reason] = (res.skipped[reason] ?? 0) + n);
  let visited = 0;
  let firstError = null;
  let heldInfo = null;
  const nodeBytes = (st) => (typeof st.blocks === "number" ? st.blocks * 512 : st.size);
  // The later of modified and status-changed: unpacked or copied files keep an old mtime but get a fresh ctime.
  const touched = (st) => Math.max(st.mtimeMs, st.ctimeMs ?? 0);
  // A folder that is, or contains, a git checkout, or carries the keep file, is somebody's working folder.
  const protectedBy = (names) => (names.includes(TEMP_GC_KEEP_FILE) ? "kept" : names.includes(".git") ? "git-checkout" : null);

  const finish = () => {
    const parts = Object.entries(res.skipped).map(([k, v]) => `${k}=${v}`);
    const skippedTotal = Object.values(res.skipped).reduce((a, b) => a + b, 0);
    const body = res.skippedRun
      ? `run skipped: ${res.skippedRun}`
      : `${dryRun ? "would remove" : "removed"} ${dryRun ? res.wouldRemove.length : res.removed} entries, ${humanBytes(dryRun ? res.wouldRemove.reduce((a, w) => a + w.bytes, 0) : res.freedBytes)} ${dryRun ? "to free" : "freed"}, skipped ${skippedTotal}${parts.length ? ` (${parts.join(", ")})` : ""}, scanned ${res.scanned} entries in ${roots.length} folder(s)`;
    res.line = `[temp-gc] ${dryRun ? "dry-run: " : ""}${body}, ${now() - startedAt} ms${firstError ? ` [first error: ${firstError}]` : ""}`;
    try {
      log(res.line);
    } catch {
      // logging must never fail the server
    }
    return res;
  };

  // lstat a batch of names in `dir` at once; one that vanished meanwhile is dropped.
  const lstatBatch = async (dir, names) =>
    (
      await Promise.all(
        names.map(async (n) => {
          const p = join(dir, n);
          try {
            return { p, st: await f.lstat(p) };
          } catch (e) {
            if (isGone(e)) return null;
            throw e;
          }
        }),
      )
    ).filter(Boolean);

  // Walk one entry: newest file mtime, size, owner and mount checks. Stops at the first file newer than the cutoff (the entry is in use).
  async function measure(path, topStat, rootDev) {
    const m = { newest: 0, bytes: 0, files: 0, verdict: null };
    const visit = (st) => {
      visited++;
      m.bytes += nodeBytes(st);
      if (uid !== undefined && st.uid !== uid) m.verdict = "other-owner";
      else if (st.dev !== rootDev) m.verdict = "mount";
      else if (!st.isDirectory()) {
        m.files++;
        if (touched(st) > m.newest) m.newest = touched(st);
        if (touched(st) > cutoff) m.verdict = "recent";
      }
    };
    visit(topStat);
    if (m.verdict) return m;
    const stack = topStat.isDirectory() ? [path] : [];
    while (stack.length) {
      const dir = stack.pop();
      let names;
      try {
        names = await f.readdir(dir);
      } catch (e) {
        if (isGone(e)) continue;
        throw e;
      }
      m.verdict = protectedBy(names);
      if (m.verdict) return m;
      for (let i = 0; i < names.length; i += batch) {
        if (now() > phase1Deadline || visited > maxNodes) {
          m.verdict = "budget";
          return m;
        }
        const sts = await lstatBatch(dir, names.slice(i, i + batch));
        for (const s of sts) {
          visit(s.st);
          if (m.verdict) return m;
          if (visited > maxNodes) {
            m.verdict = "budget";
            return m;
          }
          if (s.st.isDirectory()) stack.push(s.p);
        }
        await yieldToLoop();
      }
    }
    // a tree with no file or link at all (only empty folders): its own time is all there is
    if (m.files === 0) {
      m.newest = topStat.mtimeMs;
      if (m.newest > cutoff) m.verdict = "recent";
    }
    return m;
  }

  // Remove a tree bottom-up in batches; symlinks are unlinked, never followed. Every file is judged again as it is reached: one touched
  // since the cutoff (written after the scan), or a keep file / checkout that appeared, stops the delete. Returns "done" | "budget" | "changed".
  async function removeTree(dir) {
    const names = await f.readdir(dir);
    if (protectedBy(names)) return "changed";
    for (let i = 0; i < names.length; i += batch) {
      if (now() > deadline || res.freedBytes >= maxFreedBytes) return "budget";
      const sts = await lstatBatch(dir, names.slice(i, i + batch));
      if (sts.some((x) => !x.st.isDirectory() && touched(x.st) > cutoff)) return "changed";
      await Promise.all(
        sts
          .filter((s) => !s.st.isDirectory())
          .map(async (s) => {
            try {
              await f.unlink(s.p);
              res.freedBytes += nodeBytes(s.st);
            } catch (e) {
              if (!isGone(e)) throw e;
            }
          }),
      );
      for (const s of sts.filter((x) => x.st.isDirectory())) {
        const r = await removeTree(s.p);
        if (r !== "done") return r;
      }
      await yieldToLoop();
    }
    try {
      const st = await f.lstat(dir);
      await f.rmdir(dir);
      res.freedBytes += nodeBytes(st);
    } catch (e) {
      if (e?.code === "ENOTEMPTY") return "changed";
      if (!isGone(e)) throw e;
    }
    return "done";
  }

  // A top-level file or link entry: looked at again right before it goes.
  async function removeFile(path) {
    const st = await f.lstat(path);
    if (touched(st) > cutoff) return "changed";
    await f.unlink(path);
    res.freedBytes += nodeBytes(st);
    return "done";
  }

  if (!Array.isArray(roots) || roots.length === 0) {
    res.skippedRun = "no folder to sweep";
    return finish();
  }

  let areas;
  try {
    areas = (await activeAreas()) ?? [];
  } catch (e) {
    res.skippedRun = `could not read the running work (${e?.message ?? e})`;
    return finish();
  }
  const areaPaths = [];
  for (const a of areas) {
    if (typeof a !== "string" || !isAbsolute(a)) continue;
    areaPaths.push(resolve(a));
    try {
      areaPaths.push(await f.realpath(a));
    } catch {
      // a folder that is gone holds nothing
    }
  }

  for (const root of roots) {
    let names;
    let rootStat;
    try {
      rootStat = await f.lstat(root);
      names = await f.readdir(root);
    } catch (e) {
      if (!isGone(e)) skip("error");
      continue;
    }
    if (protectedBy(names)) {
      skip(protectedBy(names), names.length);
      res.scanned += names.length;
      continue;
    }
    // Oldest top-level time first: those are the likely deletions, and the budget then runs out on the busy entries, not the stale ones.
    const tops = [];
    for (let i = 0; i < names.length; i += batch) {
      const got = await Promise.all(
        names.slice(i, i + batch).map(async (n) => {
          const p = join(root, n);
          try {
            return { name: n, path: p, st: await f.lstat(p) };
          } catch {
            return null;
          }
        }),
      );
      tops.push(...got.filter(Boolean));
      await yieldToLoop();
    }
    tops.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
    res.scanned += tops.length;

    const candidates = [];
    let examined = 0;
    for (const t of tops) {
      if (now() > phase1Deadline || visited > maxNodes) break;
      examined++;
      let m;
      try {
        m = await measure(t.path, t.st, rootStat.dev);
      } catch {
        skip("error");
        continue;
      }
      if (m.verdict === "budget") {
        skip("budget");
        continue;
      }
      if (m.verdict) skip(m.verdict);
      else candidates.push({ ...t, bytes: m.bytes });
    }
    if (examined < tops.length) skip("budget", tops.length - examined);
    if (candidates.length === 0) continue;

    // Read what is in use only now, right before acting, so the answer is as fresh as it can be.
    let h;
    try {
      h = heldInfo ??= await held();
    } catch (e) {
      res.skippedRun = `could not read the process list (${e?.message ?? e})`;
      continue;
    }
    if (!h?.supported) {
      res.skippedRun = "the process list cannot be read here (no /proc), so nothing can be proven unused";
      continue;
    }
    const heldNames = new Set();
    for (const p of h.paths) {
      const n = topEntryOf(root, p);
      if (n) heldNames.add(n);
    }
    const areaNames = new Set();
    for (const p of areaPaths) {
      const n = topEntryOf(root, p);
      if (n) areaNames.add(n);
    }

    for (const c of candidates) {
      if (heldNames.has(c.name)) {
        skip("in-use");
        continue;
      }
      if (areaNames.has(c.name)) {
        skip("active-area");
        continue;
      }
      if (dryRun) {
        res.wouldRemove.push({ path: c.path, bytes: c.bytes });
        continue;
      }
      if (now() > deadline || res.freedBytes >= maxFreedBytes) {
        skip("budget");
        continue;
      }
      try {
        const r = c.st.isDirectory() ? await removeTree(c.path) : await removeFile(c.path);
        if (r === "done") res.removed++;
        else skip(r);
      } catch (e) {
        skip("error");
        firstError ??= `${c.path}: ${e?.code ?? e?.message ?? e}`;
      }
    }
  }
  return finish();
}

/**
 * Start the sweeper: once shortly after boot, then every hour. Never throws and never keeps the process alive.
 * @returns {{ stop: () => void, runNow: () => Promise<unknown> }}
 */
export function startTempFolderGc({
  candidates = configuredTempRoots(),
  activeAreas,
  projectFolders,
  intervalMs = TEMP_GC_INTERVAL_MS,
  bootDelayMs = TEMP_GC_BOOT_DELAY_MS,
  log = (l) => console.log(l),
  warn = (...a) => console.warn(...a),
  ...sweepOpts
} = {}) {
  if (typeof activeAreas !== "function") throw new Error("startTempFolderGc: activeAreas is required");
  if (typeof projectFolders !== "function") throw new Error("startTempFolderGc: projectFolders is required");
  // No folder named: nothing to do, no timer, no log line.
  if (!Array.isArray(candidates) || candidates.length === 0) return { stop() {}, runNow: async () => null };
  let running = false;
  const run = async () => {
    if (running) return null;
    running = true;
    try {
      const { roots, refused } = await resolveTempRoots(candidates, { projectFolders });
      for (const r of refused) warn(`[temp-gc] not sweeping ${r.path}: ${r.reason}`);
      return await sweepTempFolders({ ...sweepOpts, roots, activeAreas, log });
    } finally {
      running = false;
    }
  };
  const poller = startPoller(run, { intervalMs, label: "temp-gc", immediate: false });
  const boot = setTimeout(() => void run().catch((e) => warn("[temp-gc] boot run failed:", e?.message ?? e)), bootDelayMs);
  boot.unref();
  return {
    stop() {
      clearTimeout(boot);
      poller.stop();
    },
    runNow: run,
  };
}
