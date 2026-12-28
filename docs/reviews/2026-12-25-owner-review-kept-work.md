# Owner review: a task's unsaved work is kept small (B4, #642)

```
VERDICT: SIGN OFF
COMMIT: 91470d7eb01c548e2c0a2d5c18ae31bb2692df7b
CHANGES: none
NEXT: @dev or the lead merges main (with #415 in it) into the branch as in section 3, runs the full check once, then the lead merges.
```

Spec: `2026-12-22-fix-design-no-trash-left-behind.md`, section 5 and brief B4.

## 1. Can unsaved work be lost?

No realistic path found. I ran the module on real git (2.43) with 15 cases of my own, not the builder's, and compared `git status` and every file before and after.

| Case | Result |
|---|---|
| Staged then edited again; staged new file then deleted; staged rename; force-added ignored file | saved, comes back identical |
| Odd file names, executable bit, folder replaced by a file | saved, identical |
| New files while git is set to hide them; leftover index lock from a killed git | saved, identical |
| Merge conflict; merge resolved but not committed; rebase stopped | not saved, folder stays untouched |
| 201 MB of new files; nested repository | not saved, folder stays untouched |
| Unreadable file (even with `add.ignoreErrors`); failing required filter; `safecrlf` refusal | `save-failed`, folder untouched, no reference left |
| Line endings with `autocrlf` | saved; endings normalised, as a commit does |
| File hidden from git with `skip-worktree`, then edited | the hidden edit is not saved. `git status` doesn't show it either, and today's cleanup of a clean folder already drops it |

- The removal is only reached after the save succeeded, in all three removers (task end, 14-day sweep, undone continuation).
- **Ignored files** (local settings, build output) go with the folder. Settled in section 5; the continued task is told.
- **Change from the spec, accepted:** the 30 days count from the save, not the task's end. Otherwise old work would be saved and dropped in one run.

## 2. The reviewer's notes: all accepted

- **(a) Removal killed midway, follow-up before the next pass: accept.** It needs the server or git killed during the removal, then a follow-up
  before the next cleanup pass. The work stays on its reference for 30 days. I checked that the lasting variant (undeletable files, e.g. left by a
  container) doesn't fall in this gap: in 40 real removals stopped that way, git had dropped the checkout's registration every time, so the
  follow-up is refused with the reference named.
- **(b) No test for "folder inside another repository": accept.** The check is one comparison, read here, and round 3 checked the behaviour.
  Without it the failure needs a half-removed folder and a projects folder that is itself a repository.
- **(c) Folder gone before the killed-command notice (#368): accept.** Same as clean tasks today: #368 decides that a task whose folder is gone is
  over. The work is on its reference and a follow-up brings it back.

New, also accepted: an ended task's folder that somebody locked by hand is saved again at every 5-minute retry. Harmless, a few small git objects each time.

## 3. Combining with #415 (`fb690dd37a`)

**Order at a task's end:** nothing of the task runs or holds the folder → save the unsaved work → remove the folder → remove the scratch → mark the record cleaned.
If the save or the removal doesn't succeed, stop there: folder **and** scratch stay.

Two text conflicts. I made this merge, and the result passes typecheck, lint and the 878 tests of the ten related files.

**`src/server/delegate.mjs`, `reclaimStaleWorktree`.** Replace the conflict with exactly:

```js
      const unsaved = await remove(job);
      if (unsaved) return await keep(unsaved);
      // last: only a folder that is gone, its unsaved work on the task's reference, gives up its scratch
      if (job.worktree) await deps.removeTaskScratch?.(job.worktree);
```

Trap: keeping both sides as they stand calls `remove(job)` twice; putting the scratch line before the `unsaved` check deletes the scratch of a folder that stays.

**`src/server/index.mjs`, the delegate engine's dependencies.** Keep both, in this order (a test of #415 reads this text):

```js
  heldPaths: scanHeldPaths,
  keptWork: createKeptWork({ git: (args, opts) => gitRun(args, opts) }),
  // a task's own temp folder goes with its worktree
  removeTaskScratch,
```

**Merged by git, check they are there:** in `cleanupTerminalJobLocked` the scratch line comes after the whole save / remove block, just before
`if (!checksProcesses && ...releaseHolders`. The scratch lines in `deleteJobLocked` and `forgetRemovedFolder` are unchanged.

**Add this test** at the end of `src/server/delegateWorktreeLock.test.mjs`. It passes on the merge above and fails when the scratch line is put before the `unsaved` check:

```js
test("a task's scratch goes last: the work is on its reference and the folder gone; a folder that stays keeps it", async () => {
  await withKept(async (v) => {
    const { w, sh } = v;
    const seen = [];
    w.deps.removeTaskScratch = async (folder) => void seen.push([existsSync(folder), keptRefs(sh).length]);
    await endDirty(v);
    assert.deepEqual(seen, [[false, 1]]);
  });
  await withKept(async (v) => {
    const { w } = v;
    const seen = [];
    w.deps.removeTaskScratch = async (folder) => void seen.push(folder);
    w.deps.keptWork.save = async () => "save-failed";
    const { job } = await endDirty(v);
    // the later sweep's way: its `remove` answers why the folder stays
    const later = await reclaimStaleWorktree(job.id, w.deps, { isStale: () => true, guard: async () => null, afterClose: async () => null, remove: async () => "save-failed" });
    assert.deepEqual([later, seen, existsSync(job.worktree)], [{ reclaimed: false, reason: "save-failed" }, [], true]);
  });
});
```

## 4. After the merge: live check

End a throwaway task with one edited and one new file. Within 15 minutes its folder and scratch are gone and `git for-each-ref refs/manta/kept`
lists it. Send it a follow-up: both files are back, the reference is gone, and the task was told to reinstall dependencies.

## 5. Not checked

The full suite on the merge with #415 (the final check covers it); macOS; a real power cut between save and removal; the real folders on the box
(this ran on an isolated machine); a real container leaving root-owned files (simulated with a read-only folder).
