// Keeps the agents' scratch folder (/tmp/opencode) on the data volume, where the box's disk cleanup can see it (item #78).
//
// On a box with a separate data volume, /tmp/opencode is a LINK to a folder on that volume (the root disk is small). On 2026-12-13 the
// link was deleted, the next opencode start re-created /tmp/opencode as a real folder on root, and 2-3 GB of scratch piled up there
// where no cleanup looked: root ran out of space. This module is the self-heal: at server start, and every ten minutes after, it makes
// sure the link is there again.
//
// What it knows: the volume folder to link to. It learns it by itself the first time it sees a working link (and a box's disk guard may
// write the same one-line record), and keeps it in `~/.manta/scratch-link.json`. A box that never had a link has no record and is left
// alone: there is nothing to restore.
//
// Safe by construction: a real folder is only moved while nobody is using it (no file changed in the last 15 minutes, no process with
// its working folder inside, /proc readable), nothing is ever overwritten (a name on both sides keeps both), the volume folder is never
// created (a volume that isn't mounted must not make root fuller), and a move that stops half way loses nothing: every entry is in
// exactly one place, and the next run continues.

import { lstat, readlink, stat, readdir, rename, cp, rm, rmdir, symlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { statePath } from "../shared/paths.mjs";

export const SCRATCH_LINK_PATH = "/tmp/opencode";
const QUIET_MS = 15 * 60_000;
const WALK_BUDGET_MS = 20_000;
const EVERY_MS = 10 * 60_000;

const errText = (e) => String(e?.message ?? e);

// rename; across filesystems (the whole point here) that is EXDEV, so copy and then remove. A failed copy removes its partial copy: the
// original is untouched until the copy is complete.
async function defaultMove(from, to) {
  try {
    await rename(from, to);
  } catch (e) {
    if (e?.code !== "EXDEV") throw e;
    try {
      await cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    } catch (c) {
      await rm(to, { recursive: true, force: true });
      throw c;
    }
    await rm(from, { recursive: true });
  }
}

async function exists(p) {
  try {
    await lstat(p);
    return true;
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
}

async function isDirectory(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
}

// "recent": something under `dir` changed within `quietMs`; "quiet": nothing did; "unknown": the walk didn't finish in its budget.
async function activity(dir, { quietMs, now, deadline }) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === "ENOENT") return "quiet";
    throw e;
  }
  for (const entry of entries) {
    if (now() > deadline) return "unknown";
    const p = join(dir, entry.name);
    let st;
    try {
      st = await lstat(p);
    } catch (e) {
      if (e?.code === "ENOENT") continue; // gone since the listing: somebody is working here
      throw e;
    }
    if (now() - st.mtimeMs < quietMs) return "recent";
    if (entry.isDirectory()) {
      const inner = await activity(p, { quietMs, now, deadline });
      if (inner !== "quiet") return inner;
    }
  }
  return "quiet";
}

// Does any process have its working folder in `dir`? "unknown" when /proc can't be listed. A process of another user whose cwd can't be
// read is not ours to protect (this box's agents all run as the box's user).
async function processInside(dir, procRoot) {
  let pids;
  try {
    pids = await readdir(procRoot);
  } catch {
    return "unknown";
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let cwd;
    try {
      cwd = await readlink(join(procRoot, pid, "cwd"));
    } catch (e) {
      if (e?.code === "ENOENT" || e?.code === "EACCES" || e?.code === "EPERM" || e?.code === "ESRCH") continue;
      throw e;
    }
    if (cwd === dir || cwd.startsWith(dir + sep)) return "inside";
  }
  return "none";
}

async function moveContents({ from, to, move, stamp }) {
  for (const name of await readdir(from)) {
    let dest = join(to, name);
    if (await exists(dest)) dest = join(to, `${name}.from-root-${stamp}`);
    await move(join(from, name), dest);
  }
}

/**
 * One pass. Returns `{ status, error? }`:
 * "no-record" (no volume folder known: nothing to restore) · "ok" (already a working link) · "linked" (the link was missing and is back) ·
 * "relinked" (a real folder was moved to the volume and replaced by the link) · "busy" (in use, or that can't be ruled out: left as is) ·
 * "target-missing" (the volume folder isn't there: left as is) · "failed" (`error` says why: left as is, nothing lost).
 */
export async function ensureScratchLink({
  linkPath = SCRATCH_LINK_PATH,
  recordPath = statePath("scratch-link.json"),
  procRoot = "/proc",
  quietMs = QUIET_MS,
  now = Date.now,
  move = defaultMove,
  log = (m) => console.warn(m),
} = {}) {
  try {
    const record = readJsonSync(recordPath, null);
    const remembered = typeof record?.target === "string" && record.target ? record.target : null;

    let st = null;
    try {
      st = await lstat(linkPath);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }

    if (st?.isSymbolicLink()) {
      const target = resolve(dirname(linkPath), await readlink(linkPath));
      if (!(await isDirectory(target))) return { status: "target-missing" };
      if (target !== remembered) await writeJsonAtomic(recordPath, JSON.stringify({ target }, null, 2));
      return { status: "ok" };
    }
    if (!remembered) return { status: "no-record" };
    if (!(await isDirectory(remembered))) return { status: "target-missing" };

    if (!st) {
      await symlink(remembered, linkPath);
      return { status: "linked" };
    }
    if (!st.isDirectory()) return { status: "failed", error: `${linkPath} is neither a link nor a folder` };

    const quiet = await activity(linkPath, { quietMs, now, deadline: now() + WALK_BUDGET_MS });
    if (quiet !== "quiet") return { status: "busy" };
    if ((await processInside(linkPath, procRoot)) !== "none") return { status: "busy" };

    await moveContents({ from: linkPath, to: remembered, move, stamp: new Date(now()).toISOString().replace(/[:.]/g, "-") });
    try {
      await rmdir(linkPath);
    } catch (e) {
      if (e?.code === "ENOTEMPTY") return { status: "busy" }; // something was written meanwhile: the next run moves it too
      throw e;
    }
    await symlink(remembered, linkPath);
    log(`[scratch-link] ${linkPath} is a link to ${remembered} again; its contents were moved there`);
    return { status: "relinked" };
  } catch (e) {
    return { status: "failed", error: errText(e) };
  }
}

/**
 * Runs `ensureScratchLink` now and every ten minutes, logging a line only when the outcome changes (a box whose volume is full would
 * otherwise repeat the same failure all day). The timer never keeps the process alive. Returns a stop function.
 */
export function startScratchLinkKeeper(opts = {}) {
  const log = opts.log ?? ((m) => console.warn(m));
  let last = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await ensureScratchLink({ ...opts, log });
      const key = `${r.status}:${r.error ?? ""}`;
      if (key !== last && !["ok", "no-record", "relinked"].includes(r.status)) {
        log(`[scratch-link] ${opts.linkPath ?? SCRATCH_LINK_PATH}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
      }
      last = key;
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), opts.everyMs ?? EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
