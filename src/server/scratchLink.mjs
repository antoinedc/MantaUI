// Keeps the agents' scratch folder (/tmp/opencode) on the data volume, where the box's disk cleanup can see it (item #78).
//
// On a box with a separate data volume, /tmp/opencode is a LINK to a folder on that volume (the root disk is small). On 2026-12-13 the
// link was deleted, the next opencode start re-created /tmp/opencode as a real folder on root, and 2-3 GB of scratch piled up there
// where no cleanup looked: root ran out of space. This module is the self-heal for the deleted link: at server start, and every ten
// minutes after, it puts a MISSING link back.
//
// What it knows: the volume folder to link to. It learns it by itself the first time it sees a working link (and a box's disk guard may
// write the same one-line record), and keeps it in `~/.manta/scratch-link.json`. A box that never had a link has no record and is left
// alone: there is nothing to restore.
//
// What it never does: touch a real /tmp/opencode folder. A live server must not move, copy, rename or remove the contents of a folder
// that running jobs are writing into (a write landing during a move leaves older scratch files only on the volume, missing from the
// folder the job still uses). Creating a link where there is nothing can't disrupt any job, so that is the only change it makes. A real
// folder is reported as "needs-relink" and stays as it is; relinking it is a one-time step done while the box is idle.
//
// The volume folder is never created (a volume that isn't mounted must not make root fuller).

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
 * "needs-relink" (a real folder is there: left exactly as it is) · "target-missing" (the volume folder isn't there: left as is) ·
 * "failed" (`error` says why: left as is).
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
    if (!remembered) return { status: "no-record" };
    if (!(await isDirectory(remembered))) return { status: "target-missing" };

    if (!st) {
      await symlink(remembered, linkPath);
      return { status: "linked" };
    }
    if (!st.isDirectory()) return { status: "failed", error: `${linkPath} is neither a link nor a folder` };
    return { status: "needs-relink" };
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
      const r = await ensureScratchLink(opts);
      const key = `${r.status}:${r.error ?? ""}`;
      if (key !== last && !["ok", "no-record"].includes(r.status)) {
        const hint = r.status === "needs-relink" ? " (a real folder, left as it is: relink it to the data volume while the box is idle)" : "";
        log(`[scratch-link] ${opts.linkPath ?? SCRATCH_LINK_PATH}: ${r.status}${r.error ? ` (${r.error})` : ""}${hint}`);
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
