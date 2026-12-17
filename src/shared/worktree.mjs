// worktree.mjs — pure logic backing the "auto-create a git worktree when
// creating a new chat session (window)" feature (BET-246). Two functions:
//
//   deriveWorktree       — pick a non-colliding { path, branch } pair for
//                          a sibling worktree next to the repo root.
//   isWorktreeDirtyError — classify git's "worktree remove" stderr so the
//                          renderer can decide whether to confirm a force.
//   isNoSpaceError       — is this error "the disk is full" (our own NO_SPACE
//                          code, an ENOSPC errno, or git's own words for it).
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
 * Compute the { path, branch } for a sibling worktree next to `repoRoot`.
 *
 *   parent = dirname(repoRoot); base = basename(repoRoot).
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
 * @param {(p: string) => boolean} input.dirExists
 * @param {(b: string) => boolean} input.branchExists
 * @returns {{ path: string, branch: string }}
 */
export function deriveWorktree({ repoRoot, name, dirExists, branchExists }) {
  const base = basename(repoRoot);
  const parent = dirname(repoRoot);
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

/**
 * Is this error "there is no room on the disk"? One place decides, so a caller never string-matches git output itself.
 * The error's `code` / errno comes first (our own `NO_SPACE`, node's `ENOSPC`, errno -28); git's words ("No space left on device",
 * what `git worktree add` prints when the disk fills mid-checkout) are only the fallback, because git is run as a child process
 * and reports through its stderr.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isNoSpaceError(err) {
  if (err == null) return false;
  const e = /** @type {{ code?: unknown, errno?: unknown, message?: unknown }} */ (typeof err === "object" ? err : { message: String(err) });
  if (e.code === "NO_SPACE" || e.code === "ENOSPC" || e.errno === -28 || e.errno === "ENOSPC") return true;
  return typeof e.message === "string" && /no space left on device/i.test(e.message);
}
