# Owner review, round 2: clean worktrees go after 24 h

VERDICT: SIGN OFF
COMMIT: `01c37e1b6` = `476ce7d49` + main `7224e2e71` (this note is the only change after it)
UNVERIFIED: nothing was run against this box's own job records or service.

## Checked
1. `tool-delegate.md`: main's 50-record text and the patch's "removed later by the worktree GC" are both there.
2. The late-file test: with `!ctx.force ||` removed, 53 pass and that test alone fails.
3. Merge of main: one conflict, in `worktree-gc.md`. Kept the branch's schedule / log line and main's "only `git worktree prune`" bullet (#234).
4. #2136 with the 24 h pass. Throwaway probe on real git repositories: the disk disappears under a running job, the job ends, the lock pass, the
   sweep at 25 h and the prune run, the disk comes back. Four cases (parent folder missing / empty `MANTA_WORKTREE_ROOT`, clean / dirty), all pass:
   folder not recreated, record not marked gone, git registration kept; after the remount the clean one goes and the dirty one stays.
   Unchanged documented gap: a worktree beside a repository directly in an empty mount point reads as gone (record only, files untouched).
5. #2137 changes what a failed restore says, not what is removed.

Tests, Freestyle, Node 26: worktreeGc / worktreeLock / worktreeClaims / jobRetention / local / delegate* 926 of 926; typecheck and lint clean;
server suite 11,524: 11,513 pass, 0 fail, 11 skipped.

## #275 / #344: this branch merges first
Main has no "command still running" rule: at a task's end it removes a clean folder at once, running command or not. This branch does not
change that. It only adds a later removal of what was kept, for clean folders with no live process in them. So it does not depend on #275.

When #275 (`004227ede`) merges second it must, in the same PR (this closes #344):
1. Make the worktree GC ask #275's own check (`jobCommandsMayRun`) under the session lock, before the window is closed, at 24 h and at 14 days.
   "Running" and "can't be read" both keep folder and window. Ask only when the folder exists, so a record whose folder is gone can still be closed.
2. Keep `commands-running` as the reason on the record while that check says so. The GC must not replace it with `dirty`, `in-use` or another
   reason first, because #275's own retry selects records by it.
3. Resolve `finishV2CleanupLocked` as: #275's check first, then this branch's cleanup with its real reason saved. Drop #275's generic `"kept"`; a
   folder kept for another reason is retried by the GC.
4. Test at 25 h and 15 days: a command whose working directory is elsewhere, and an unreadable list, keep folder, window and reason; once the
   command has ended the clean folder goes.
