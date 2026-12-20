// Keeps the agents' scratch folder (/tmp/opencode) linked to the data volume, where the box's disk cleanup can see it (item #78).
//
// On a box with a separate data volume, /tmp/opencode is a LINK to a folder on that volume (the root disk is small). On 2026-12-13 the
// link was deleted, the next opencode start re-created /tmp/opencode as a real folder on root, and 2-3 GB of scratch piled up there
// where no cleanup looked: root ran out of space. This module is the self-heal for the cheap half of that: at server start, and every
// ten minutes after, it puts a DELETED link back, so opencode never gets the chance to re-create a real folder.
//
// What it will not do: touch a real /tmp/opencode folder. Running jobs write there at any moment, and a move while they do strands
// files on one side or loses a write, so a real folder is only reported (once per change, in the server log) and left for a one-time
// re-link by hand while nothing runs. Nothing here ever moves, copies, overwrites or deletes a file.
//
// What it knows: the volume folder to link to. It learns it by itself the first time it sees a working link (and a box's disk guard may
// write the same one-line record), and keeps it in `~/.manta/scratch-link.json`. A box that never had a link has no record and is left
// alone: there is nothing to restore. The volume folder is never created (a volume that isn't mounted must not make root fuller).

import { lstat, readlink, stat, symlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { statePath } from "../shared/paths.mjs";

export const SCRATCH_LINK_PATH = "/tmp/opencode";
const EVERY_MS = 10 * 60_000;

const errText = (e) => String(e?.message ?? e);

async function isDirectory(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
}

/**
 * One pass. Returns `{ status, error? }`:
 * "no-record" (no volume folder known: nothing to restore) · "ok" (already a working link) · "linked" (the link was missing and is back) ·
 * "real-folder" (a real folder is there: left as is, a one-time re-link by hand is needed) · "target-missing" (the volume folder isn't
 * there: left as is) · "failed" (`error` says why: left as is).
 */
export async function ensureScratchLink({
  linkPath = SCRATCH_LINK_PATH,
  recordPath = statePath("scratch-link.json"),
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
    if (st && !st.isDirectory()) return { status: "failed", error: `${linkPath} is neither a link nor a folder` };
    if (!remembered) return { status: "no-record" };
    if (!(await isDirectory(remembered))) return { status: "target-missing" };
    if (st) return { status: "real-folder" };

    await symlink(remembered, linkPath);
    return { status: "linked" };
  } catch (e) {
    return { status: "failed", error: errText(e) };
  }
}

/**
 * One checker for the whole server: `ensureScratchLink` plus the log line (only when the outcome changes: a box whose volume is gone would
 * otherwise repeat the same line all day, and a real folder would be reported at every job launch). The keeper's timer and every job launch
 * share it, so they share the "last outcome" and the line is written once. Asks that arrive while a pass runs join it. Never throws.
 */
export function createScratchLinkChecker(opts = {}) {
  const log = opts.log ?? ((m) => console.warn(m));
  const linkPath = opts.linkPath ?? SCRATCH_LINK_PATH;
  let last = null;
  let inFlight = null;
  const pass = async () => {
    const r = await ensureScratchLink(opts);
    const key = `${r.status}:${r.error ?? ""}`;
    if (key !== last && !["ok", "no-record"].includes(r.status)) {
      log(
        r.status === "linked"
          ? `[scratch-link] ${linkPath} was gone: linked it to the data volume again`
          : r.status === "real-folder"
            ? `[scratch-link] ${linkPath} is a real folder on the root disk, not a link to the data volume: re-link it once by hand while no job runs`
            : `[scratch-link] ${linkPath}: ${r.status}${r.error ? ` (${r.error})` : ""}`,
      );
    }
    last = key;
    return r;
  };
  return () => (inFlight ??= pass().finally(() => { inFlight = null; }));
}

/**
 * Runs the checker now and every ten minutes. The timer never keeps the process alive. Pass `check` (from `createScratchLinkChecker`) to
 * share one with the job launches. Returns a stop function.
 */
export function startScratchLinkKeeper(opts = {}) {
  const check = opts.check ?? createScratchLinkChecker(opts);
  void check();
  const timer = setInterval(() => void check(), opts.everyMs ?? EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
