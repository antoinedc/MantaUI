// worktree.mjs — pure logic backing the "auto-create a git worktree when
// creating a new chat session (window)" feature (BET-246). Two functions:
//
//   deriveWorktree       — pick a non-colliding { path, branch } pair for
//                          a worktree: a sibling of the repo root, or under
//                          an explicit worktree root when one is given.
//   isWorktreeDirtyError — classify git's "worktree remove" stderr so the
//                          renderer can decide whether to confirm a force.
//
// The slug comes from the one shared slug function, slugifyProjectName in
// projectName.mjs (BET-1115).
//
// Pure + framework-free (no fs, no fetch). Imports `node:path` only for the
// pure `dirname` / `basename` helpers — the I/O lives in
// src/server/local.mjs (gitAddWorktree / gitRemoveWorktree).

import { dirname, basename } from "node:path";
import { slugifyProjectName } from "./projectName.mjs";

/**
 * Compute the { path, branch } for a worktree of `repoRoot`.
 *
 *   parent = `root` when given (absolute, validated by the caller), else
 *   dirname(repoRoot); base = basename(repoRoot).
 *   baseSlug = slugifyProjectName(name).
 *   branch candidates: baseSlug, baseSlug-2, baseSlug-3, ...
 *   path  candidates: `${parent}/${base}-${candidate}`, same suffix in lockstep.
 *   Return the first candidate where neither `dirExists(path)` nor
 *   `branchExists(branch)` is true.
 *
 * Pure: the caller injects the `dirExists` / `branchExists` predicates so
 * this function can be unit-tested without spawning git or touching the
 * filesystem. Mirrors deriveSubagentName's collision loop.
 *
 * @param {object} input
 * @param {string} input.repoRoot     absolute path to the git repo top-level
 * @param {string} input.name         session/window name to derive from
 * @param {string} [input.root]       directory to hold the worktree instead of
 *                                    the repo's own parent directory
 * @param {(p: string) => boolean} input.dirExists
 * @param {(b: string) => boolean} input.branchExists
 * @returns {{ path: string, branch: string }}
 */
export function deriveWorktree({ repoRoot, name, root, dirExists, branchExists }) {
  const base = basename(repoRoot);
  const parent = root || dirname(repoRoot);
  const baseSlug = slugifyProjectName(name) || "session";
  let candidate = baseSlug;
  let n = 2;
  while (
    dirExists(`${parent}/${base}-${candidate}`) ||
    branchExists(candidate)
  ) {
    candidate = `${baseSlug}-${n}`;
    n += 1;
  }
  return { path: `${parent}/${base}-${candidate}`, branch: candidate };
}

/**
 * Classify git's "worktree remove" stderr to detect the dirty-checkout case
 * (uncommitted / untracked content blocks the safe remove and requires the
 * user to confirm `--force`). Lives here so the renderer never has to
 * string-match git output — gitRemoveWorktree in src/server/local.mjs returns
 * the discriminated `{ removed:false, reason:"dirty" }` for this case.
 *
 * Match shape (paraphrased): git's stderr ends with the line
 *   "fatal: '<path>' contains modified or untracked files, use --force to delete it"
 * when refusing a safe remove. We test for both signals (the "use --force"
 * call-to-action AND a modified/untracked mention) to keep false positives
 * away from other errors that happen to mention "force".
 *
 * @param {string} stderr
 * @returns {boolean}
 */
export function isWorktreeDirtyError(stderr) {
  if (typeof stderr !== "string" || !stderr) return false;
  const hasForceHint = stderr.includes("use --force");
  const hasDirtyHint =
    stderr.includes("modified") || stderr.includes("untracked");
  return hasForceHint && hasDirtyHint;
}

/** The refusal code of a checkout that has no room (or ran out of room): callers and the tracker name the wait by it. */
export const NO_SPACE = "NO_SPACE";

/** Free space a checkout must leave on the disk besides its own size (the floor agent trials use). */
export const WORKTREE_DISK_FLOOR_BYTES = 2 * 1024 ** 3;

/**
 * Did this failure come from a full disk? A code is read first (our own NO_SPACE, the OS's ENOSPC, errno -28); git reports through
 * its stderr text only, so "No space left on device" is the fallback. The one place that knows these words.
 *
 * @param {unknown} err an Error, or the text of one
 * @returns {boolean}
 */
export function isNoSpaceError(err) {
  if (!err) return false;
  if (typeof err === "object") {
    const e = /** @type {{ code?: unknown, errno?: unknown, message?: unknown }} */ (err);
    if (e.code === NO_SPACE || e.code === "ENOSPC" || e.errno === -28) return true;
    return /no space left on device/i.test(String(e.message ?? ""));
  }
  return /no space left on device/i.test(String(err));
}

/**
 * Bytes a checkout of a tree will write: the blob sizes of `git ls-tree -r -l --full-tree <rev>` output
 * (`<mode> <type> <sha> <size>\t<path>`). A submodule's commit line has no size ("-") and is skipped.
 *
 * @param {string} lsTreeOutput
 * @returns {number}
 */
export function checkoutBytesOf(lsTreeOutput) {
  let total = 0;
  for (const m of String(lsTreeOutput ?? "").matchAll(/^\S+ blob \S+ +(\d+)\t/gm)) total += Number(m[1]);
  return total;
}
