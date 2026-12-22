# Fix design: Manta leaves no trash behind (2026-12-22)

Reviewed: main @ 50f81972 (08547bf5 for merge checks), OpenCode 2.0.30 source, the box's records and disks, read-only, 21:15 to 22:10.
Choice: **tie everything a task makes to the task's life, and let the box remove it when the task's work is over. Sweeps are only the backstop.**
Off the table (user, 2026-12-22): more disk, moving files to the other disk, asking the user to clean up.

## 1. Page for the CTO

**Why a clean, finished task's folder survives.** The box calls a task "done" when its turn ends, even if a test run it started is still going. It
tries the cleanup once, at that moment. The folder is in use or has unsaved changes, so it stays. The task then wakes up, commits and really
finishes, and nobody tries again.
- 63 of the 72 finished tasks kept before 17:47 today ended with a command still running, and 4 of the 5 kept since. CONFIRMED.
- 70 of 76 kept finished tasks went on working after they were "done": half of them for 8 to 33 minutes, median 14. CONFIRMED.
- It is not about project size: MantaUI had the same case 15 times. Leasebot, Ronda and Envie show it more because their checks run longer.
- The fix was built this morning (#275), never merged, and now conflicts with main.

**What fills the disks.** The small disk fills with task folders and scratch: about 30 GB written and freed every day. The big one fills with two
things nobody was watching, about 1 GB a day together:
- conversation history: +0.51 GB a day, never deleted;
- hidden undo copies OpenCode keeps for each folder it ever opened: +0.46 GB a day. 7,282 of 7,362 belong to folders that no longer exist (7.9 GB).

**A correction.** Leasebot's "1.5 GB" folders really cost about 0.15 GB each: their packages are shared links to one store. Envie's 0.9 GB is real,
and 0.7 GB of it is screenshots and mockups. Envie's checkout grew from 577 to 920 MB in four days.

**Target, after a week at today's pace (ten tasks at once):**

| | Now (22:02) | Without the fix | Target |
|---|---|---|---|
| Small disk, used | 58.6 GB of 75, after today's hand cleaning; it hit 50 MB free on 21 Dec | full again within hours to days | 60 GB or less, never under 5 GB free |
| Big disk, used | 171 GB of 197, 21.5 GB free | +7.4 GB a week, full in about 20 days | 165 GB or less, and within 1 GB week over week |
| Left behind by a finished task | 0.1 to 0.9 GB for a day or more, plus undo data for good | same | 0 folders, 0 windows, 0 scratch within 15 min; a few MB if it had unsaved work |

**Order of work:** undo copies → end-of-work cleanup → one scratch place → unsaved work kept as a git reference → history limit → room check before
a start → smaller Envie checkouts → this box's own scripts.

## 2. Where every GB is

`du` counts shared links once per run, so project figures are real cost, not nominal. Growth is from the disk-watch log (19 to 22 Dec, 3.84 days)
or from creation dates.

### Small disk (75 GB)
| Source | Size | Growth | Kind | Fixed by |
|---|---|---|---|---|
| Task folders beside projects | 4.1 GB in 14 folders after today's hand cleaning (3.3 GB is ended Envie tasks) | 74 Envie folders opened in 24 h × 0.9 GB | trash once the task is over | B2, B4, B7 |
| `/tmp/opencode` | 4.4 GB, 1,100 entries | was 5.3 GB earlier today; about one day's output | about 4 GB trash | B3 |
| Rest of `/tmp` | 1.7 GB, 9,843 entries (3,970 are MantaUI test homes) | hundreds of entries a day | trash | B3, #2058 |
| Main checkouts (Envie 2.8, MantaUI 1.6, Cantina 1.4, Ronda 1.3 GB, …) | about 12 GB | slow | real | |
| `~/.local`, `~/.manta`, runners, package store | about 13 GB | slow | real or regenerable | |
| Other home folders, system, logs, swap file, folders I can't read | about 23 GB | flat | real | |

Written / freed per day: 28.8 / 22.6, 28.8 / 32.2, 29.4 / 28.4, 33.8 / 37.8 GB (sum of moves between 15-minute samples, so a lower bound).

### Big disk (197 GB)
| Source | Size | Growth | Kind | Fixed by |
|---|---|---|---|---|
| OpenCode history database | 15.4 GB | **+0.51 GB/day** | 58 % of messages are older than 30 days | B5 |
| OpenCode undo copies | 8.5 to 9.2 GB | **+0.46 GB/day** (10-day average) | 7.9 GB trash | **B1** |
| agentsview's second copy of the history | 6.1 GB | +0.09 GB/day | regenerable | B8 |
| Shared package store (`nm-store`), npm cache | 9.8 + 3.8 GB | capped at 20 and 4 GB | regenerable, in use | leave |
| yarn cache | 3.1 GB | slow | regenerable | leave |
| Worktrees made by hand by chats | about 9 GB (Envie 4.5 or so, Ethernal 3.3, others) | a few a day | clean ones are trash | B8 |
| `fsrun-tmp` | 0.94 GB from dead runs | about 0.1 GB/day | trash | B8 |
| `tmp-opencode-2026-12-22` (moved there today) | 2.7 GB | none | mostly trash | section 8 |
| Kept by hand: `offload` 21, `pilot1` 16 + its database, `knowledge-library` 11, `archive` 6, Cantina data 4, audits 5 | over 63 GB | flat | real; not touched | |

## 3. Root causes

1. **The end is judged too early, and only once.** `finishV2CleanupLocked` (`delegate.mjs:4529`) runs once in the task's tail. Nothing retries it but the
   24-hour sweep. CONFIRMED (section 1).
2. **Launches that never started keep a full folder on purpose** (`releaseLaunch`, `delegate.mjs:5312`, reason `kept`): 76 of the 109 failed records.
   CONFIRMED. #2146 makes these rarer.
3. **Unsaved work is protected by keeping the whole folder**, 0.1 to 0.9 GB for what is typically 1 MB. The box's own salvage folder shows it: 60 dirty
   folders, median 1 MB, 90th percentile 77 MB, largest 88 MB. CONFIRMED.
4. **The sweep can't catch up:** 20 removals per run, one run an hour, skipped whenever OpenCode is slow to answer. CONFIRMED (journal, 18:06 to 21:15).
5. **Scratch has no owner.** OpenCode tells every agent to use the same `/tmp/opencode`, so nothing can say whose a file is. CONFIRMED.
6. **OpenCode never deletes undo copies or conversations.** Its snapshot code only packs (`packages/core/src/snapshot.ts`). CONFIRMED.

General cause: **what a task makes isn't tied to the task's end, so every kind of leftover got its own sweeper, and most never shipped.**

## 4. Options

| Option | Right on this and its neighbours | Cost | Verdict |
|---|---|---|---|
| More and tighter sweeps (today's direction) | Always late, and must guess what is wanted. Tonight's 6-hour version can delete unsaved work | five sweepers to maintain | only as a backstop |
| Keep a task "running" until its commands end (#323) | Fixes the end, not scratch, undo data or unsaved work; reverses a decision of 5 Dec | small | not needed: B2 works with either answer |
| **Everything belongs to the task; retry at the real end; save unsaved work small** | Covers done, failed, cut-off, never-started and continued tasks, any project, any box | reuses the settle pass, the queue gate, the temp sweep and the shell hook | **choose** |
| Overlay or copy-on-write folders | Near-zero folders | needs root or another filesystem | reject |

## 5. How unsaved work is kept (settled, tried with real git 2.43)

Before removing a folder with changes, or whose last commit is on no branch, the box records its state as one commit on
`refs/manta/kept/<task id>`: tracked edits, deletions and new files, with the staged state as a second parent. It builds this in a temporary index,
so the branch and the folder are not touched. Then the folder goes.
- **Continuing the task** puts the folder back from its branch and reapplies that state. In my trial `git status` was identical before and after
  (edit, delete, mode change, staged file, symlink, new file). Also tried on a folder with a partial checkout: the saved commit was complete.
- **Not saved:** files git ignores. Removing a clean folder already drops those today. The resume message must say dependencies need installing.
- **Falls back to keeping the folder** when saving can't be complete: a nested git repository (git stores only a pointer, tried), over 200 MB of new
  files, a git error, or a folder a person has a window in. Ignored packages are still removed from it.
- Kept 30 days after the task's end. Today the 14-day sweep deletes such changes for good, so this is safer than now.

## 6. Build briefs, in order

Common to all: @dev; read this note and `docs/repo-notes/worktree-gc.md` first. No new setting, screen, message or notification. Must reach existing
boxes through the normal update. Heavy runs on Freestyle only; targeted tests while iterating, one full check at the end. A read that fails means
"keep". Never `git worktree prune` on a whole repository (#2133). Report: branch, commit, tests, deviations, unhandled cases.
**On return: send the branch to @tech-lead for owner review.**

### B1. Undo copies go with their folder (S, no dependency, stops 0.46 GB/day)
- **Goal:** OpenCode's undo data for a folder that no longer exists is removed.
- **Build:** an hourly pass over `<OpenCode data>/snapshot/<project>/<hash>`. Read the folder from the store's own git `core.worktree`. Remove the store
  when that folder is missing, its parent exists, OpenCode doesn't have it loaded, and the store has been untouched for 24 h (a continued task keeps
  its undo for a day). Time-boxed, yields, no count limit. One journal line: removed, bytes, kept by reason.
- **Settled:** missing parent = maybe an unmounted disk, keep (27 today). No readable `core.worktree` = keep. Follow the data folder's symlink; never
  follow one below it. Don't turn snapshots off: undo in live chats needs them.
- **Accept:** real stores made by OpenCode 2.0.30 for a deleted folder, a live one, a missing parent and a loaded one: only the first goes. Undo in a
  live chat still works. A folder recreated at the same path gets a new store. Independent case: a deleted agent-trial copy, not a task.
- **Live check:** first run removes about 6,400 stores, about 7.5 GB. A week later the snapshot folder is 1.5 GB or less.

### B2. A task's folder goes when its work is really over (S to M; after #248's review)
- **Goal:** folder and window are gone within 15 minutes of the task's last command and reply, whatever it ended as.
- **Start from** `004227ede` (#275), rebased by hand: `delegate.mjs` conflicts. Include #344 as decided in the 24 h owner review, and `fc53eb6b9` (#237).
- **Build:**
  1. Every settle pass retries **every** ended task not cleaned up, not only those kept for a running command. Condition: session idle, inbox
     empty, no command of its session running, no continuation planned or queued.
  2. Never-started launches use the same path once the session is proven absent or idle.
  3. At creation, write the task id into the worktree's own git admin folder. The hourly sweep then also covers a folder whose record is gone.
     Folders without that mark stay untouched.
  4. The hourly sweep: drop the limit of 20, keep the time limit, and retry a skipped run after 5 minutes.
- **Settled:** "running" or "can't be read" both keep. A window a person opened keeps today's handling. Folders with changes still stay until B4.
- **Accept:** real git and OpenCode: a task ends its turn during a 60 s command, wakes, commits, ends; folder and window go, branch stays. Same with an
  unreadable command list (kept, then removed), a follow-up sent during cleanup, a stopped task and a never-started one. Independent case: a routine run.
- **Corpus gate:** replay today's 76 kept finished records through old and new rules, one row each; explain every one still kept.

### B3. One scratch place per task (S to M)
- **Goal:** what a task writes outside its folder disappears with it.
- **Build:**
  1. At launch, make `/tmp/opencode/<8 characters of the task id>`. Keep it short: socket paths are limited to about 104 characters.
  2. In the manta plugin's existing shell hook (`lib/shellEnv.ts`), set `TMPDIR` to it when the command's folder is that task's worktree. Tests and
     tools then stop littering `/tmp` in every project, with no change there.
  3. Name it in the task's opening text, in place of OpenCode's "prefer /tmp/opencode" line: "deleted when the task ends; commit what must stay".
  4. Remove it with the folder in B2's path; make it again on a continuation.
  5. Backstop: the merged temp sweep (`tempFolderGc.mjs`) covers `<os temp>/opencode` by default, idle 24 h. It needs an explicit exception to its
     four-level path rule. Git checkouts in it: a clean linked worktree goes through `git worktree remove`; a clone goes only if it is clean, has no
     stash and every commit is on a remote branch; otherwise it stays and is counted.
- **Out of bounds:** no second sweeper. **Do not merge `116-rebuild-scratch-sweeper-onto` (21:47 tonight):** it deletes checkouts with unsaved work
  after 6 idle hours, ignores running tasks, and prunes whole repositories, which main forbids.
- **Accept:** a task whose test run makes 500 temp folders leaves none. Two tasks at once don't see each other's `TMPDIR`. A task without a worktree
  keeps the default. A chat's scratch survives 23 h. A clone with a local-only commit survives (this box has one: `r182/mtree`).

### B4. Unsaved work is kept small (M; after "Failed tasks, brief 3" is merged)
- **Goal:** a dirty, failed or cut-off task leaves a git reference, not a folder.
- **Build:** section 5, in one module with `save` and `restore`. `save` runs in B2's path when git refuses the removal. `restore` runs inside
  `restoreWorktree`, so every way of continuing a task gets it. Drop references 30 days after the end. The 14-day forced removal calls `save` first.
- **Coordinate with brief 3:** if the box will resume the task, cleanup waits; the successor owns the folder. If the resume is queued, saving and
  removing is fine. Replace "Uncommitted work is gone" where it no longer holds.
- **Accept:** the matrix I tried, plus unmerged files, a detached commit, a rebase in progress, a nested repository, 201 MB of new files, a full disk
  during `save` (folder stays) and a crash between save and removal (next pass finishes). Restored `git status` equals the saved one.

### B5. History stops growing (M; tracker #93)
- **Goal:** conversations idle for 30 days and not open go, as already specified and decided (`c8996ecb`).
- **Tech check, done here:** 468 k of 1,123 k messages are under 30 days old. 30 days at today's 0.51 GB/day is about 15 GB, today's size. So the file
  stays **flat at about 15 GB; it doesn't shrink**. Deletion goes through OpenCode's own session removal, never direct writes to its database.
- **Step 1:** measure the pace on a synthetic history the size of the real one, on Freestyle; the real history must not leave this box. Then list every
  store that holds a conversation id and show each is protected or tolerates a missing one.
- **Accept:** the spec's stories, plus: no new freeze lines during the first pass.
- **Note:** the one-time shrink (#2075) is live but waits for a moment with nothing running, which this box may never have.

### B6. Room before a start (M; tracker #58)
- **Goal:** the box never fills itself, and nobody is asked for anything.
- **Build:** at the existing gate for queued tasks (`queuedStartGate`), require checkout size + a reserve on the target disk. Reserve: 5 GB or 10 % of the
  disk, whichever is smaller. Take the size reading and its tests from #2048, not its refusal or its repository-wide prune.
  When short, in order: (1) run B2, B1 and B3's cleanups now; (2) shared scratch idle 6 h; (3) leave the task queued and look again when one ends.
  Running tasks are never stopped. With none running, one may start if its checkout fits with 1 GB to spare.
- **Settled:** direct launches join the queue instead of failing. The wait shows in the task's existing "waiting" text. No notification.
  A task that waited only for room isn't ended by the 24-hour queue limit.
- **Accept:** a small test disk and twelve launches: never under the reserve because of a checkout, all twelve finish, no retry loop, no leftover branch.

### B7. A task checks out only what it needs (S to M)
- **Goal:** a project can list paths its tasks don't need, and task folders are made without them.
- **Build:** if the start commit has `.manta/task-checkout-skip` (gitignore-style lines), create the worktree with git's sparse checkout. Same for a
  restored folder. Tell the task which paths are absent and the one command that brings one back. No file = today's behaviour.
- **Settled:** declared by the project, never guessed. It turns on git's per-worktree settings in that repository; check the project's own git tools accept it.
- **Accept:** commits and merges in such a folder keep the skipped files (commit tried); B4 saves and restores one.

### B8. This box only (S; Leasebot repo `scripts/box/`, shared repo `freestyle/`)
- `fs-run.sh`: use `$TMPDIR` when set, so a killed run's archive goes with its task. At start, delete `fsrun-tmp/tmp.*` older than 3 h, its 1 h + 2 h limits.
- `manta-disk-guard.sh`: stop sending "Box disk is low"; log only. Drop the check that wants `/tmp/opencode` on the other disk.
- `manta-disk-retention.sh`: once B2 to B4 are live, drop its task-worktree and opencode-tmp parts. Keep the part for worktrees made by hand.
- `dev-cache`: one-off folders and loose logs idle 7 days go, unless on the keep list (25 names today).
- `manta-disk-cleanup.sh`: the false "emergency npm purge" line (#140).
- agentsview: remove sessions the history no longer has, after B5.
- **Envie** (its own repo, after B7): list `saved-places/v1/review/shots/`, `review/evidence/`, `gtm/instagram/` and `design/`, minus what tests or
  builds read; its dev must check that first. A task's checkout goes from 920 to about 211 MB. Nothing moves and git keeps everything.

## 7. One list instead of the pile

**Pull requests and branches**
| | Do | Why |
|---|---|---|
| #2150 | finish first | Unloads idle folders, so ended tasks stop being held open. Already in its round |
| #2058 | merge | Approved, merges cleanly. Still useful for test runs outside tasks |
| #2002 | close | Duplicate of the merged temp sweep (#1953); B3 extends that one |
| `116-rebuild-scratch-sweeper-onto` | don't merge | Can delete unsaved work (B3) |
| #2024 | close | Half replaced by #2150; the other half links scratch to the other disk, now off the table |
| #2048 | close after B6 takes its size check | Conflicts, and uses the prune main now forbids |
| `004227ede` (#275) | finish as B2 | The actual fix |
| `fc53eb6b9` (#237) | finish inside B2 | Approved; its prerequisite #234 is merged; small conflict |
| `3c49481df` (#248) | finish its review, merge before B2 | Lets a task that committed nothing be continued |
| `e47c3be3` (#246, #78), `abf0acfbe` (#141), `1ddd07e6c` (#61), `a0ac3850a` (#82) | drop | Replaced by merged work, B2 or B4 |

**Tracker items**
| Item | Do |
|---|---|
| #275 | keep: B2 |
| #58 | keep: B6 |
| #93 | keep: B5 (tech check above) |
| #138 | keep: B7 and Envie's list |
| #140, #195 | keep: B8 |
| #197 | keep: B1 |
| #200 | closes when #2058 merges |
| #237, #344 | close into #275 |
| #61, #141, #196 | close: duplicates of #275; #141's cause is section 3 |
| #69, #192, #325 | close: done (#2008, #2081, #2138) |
| #95, #194 | close: the shrink is merged (#2075); growth is #93 |
| #82 | close: B2's mark covers future ones, section 8 the existing ones |
| #116, #205 | close: replaced by B3 |
| #78, #137, #246 | close: replaced by #2150 and B3 |
| #139 | close: duplicate of #140 |
| #345 | close: a symptom |
| #323 | stays the user's question; nothing here waits for it |

**Why they stalled**
1. Approved work waited for a merge nobody made: #78, #116, #137, #141, #200, #237 and #246 all sat at "ready to ship" or as an unmerged pull request.
2. Then main moved. #58 was rebased twice after approval; the branches here are 27 to 182 commits behind, in the same two files.
3. Each symptom got its own sweeper, and weekly audits filed it again (#61, #69, #82, #141, #196, #325 are one problem).
4. Nobody measured why folders were kept. #141 recorded the reason but stopped before using it.

So: one brief at a time in `delegate.mjs`, merged the day it is signed off.

## 8. What can go today

I deleted nothing but my own files. Check again right before removing: the box is busy.

**Safe, about 12.7 GB in all, nearly all on the big disk**
| What | Size | Why it is safe |
|---|---|---|
| Undo copies whose folder is gone, untouched for a day (6,409 at 22:15; command below, it takes 7 minutes) | 7.5 GB | They can only undo changes in folders that no longer exist |
| `dev-cache/fsrun-tmp/tmp.{0t7d,7y03,An4i,c0kK,DBKe,hE4w,LlSn,mqAK,p7Yb,PQf4,qzeI,s3X8,sb8B,Z56n}` | 0.94 GB | Upload archives of runs that died 26 to 185 h ago; no process holds them |
| `relocated/home-cache/.cache/`: `eth-{25v3,26,31,33,39,43,51,4244,bb,pm2,rel28,rel35,wei}`, `finreads/main-wt` | 2.1 GB | Clean worktrees, commit on the remote, 5 to 9 days idle |
| `dev-cache/{wt-227,wt-c12fix,wt-c12replay,r278-head}`, `dev-cache/opencode-tmp/deploy-main`, `relocated/leasebot-needs-review-a-lead-email-proces`, `relocated/leasebot-needs-review-a-plain-text-file-m` | 0.86 GB | Same checks |
| `dev-cache/tmp-opencode-2026-12-22/{i325-bui,354/node_modules}` | 0.5 GB | Clean clone whose commit is in the MantaUI repository; reinstallable packages |
| `/tmp/opencode/dev-b1-deps` (small disk) | 0.8 GB | Only installed packages and their lock file; no process in it |

Worktrees: `git -C <repo> worktree remove <path>`, never with `--force`; git then refuses if anything changed. Undo copies (prints; add the
delete after reading the list):
```
S=$(readlink -f ~/.local/share/opencode/snapshot)
find "$S" -mindepth 2 -maxdepth 2 -type d | while read -r d; do
  w=$(git config -f "$d/config" core.worktree) || continue
  [ -e "$w" ] || [ ! -d "$(dirname "$w")" ] || [ -n "$(find "$d" -mmin -1440 -print -quit)" ] || echo "$d"
done
```

**Doubtful: ask or look first**
- Ended tasks with unsaved changes: `envie-build-deploy-the-new-homepage` (22 files, 0.7 GB), `envie-reel-01-storyboard-static-shots` (1),
  `leasebot-c12-round-2-merge-main-in` (87), `leasebot-needs-build-manager-can-be-told` (3), `leasebot-finish-the-verdict-a-manager-s-a` (1),
  `leasebot-rules-saved-broader-than-the-man` (1), `ronda-owner-review-145-part-1-a` (1), `ronda-needs-build-plug-n-play-app-unde` (1).
- Clean, but only on a local branch: `envie-dish-reading-step-on-claude-haik` (0.9 GB), `leasebot-review-round-2-a-manager-s-answe`,
  `ronda-needs-build-root-run-workspace-m-2`, `dev-cache/wt-257`. Removing the folder keeps the branch; "pushed" is not met.
- Touched in the last 6 h: `envie-review-shared-links-on-enviemap` (0.9 GB, clean and pushed; can go once its chat is quiet), and
  `relocated/envie-{addresses,landing-align,notes-release,chip-width,build-a}` (4.5 GB), made by hand by chats.
- `eth-rel{29,30,32,33,34}` (0.8 GB, 7 to 23 changed files each) and `wt-rel` (0.8 GB, has local Cloudflare state).
- `dev-cache/l6-owner-merge` (0.6 GB) and `dev-cache/ronda-worktrees/review-603-94762`: their last commit is on no branch.
- `/tmp/opencode/a392` (1.7 GB, changed at 21:29) and the rest of `tmp-opencode-2026-12-22` (images, models, a Python environment, and clones
  whose commits I couldn't find in the main repositories: `r182/mtree`, `r182/tree`, `354/mantasrc`).
- `offload`, `pilot1`, `archive`, `knowledge-library`: large but flat, and not Manta's.

## 9. Proof that it holds

The lead creates a daily routine when B2 ships; it ends itself after seven clean days in a row.
1. Ended tasks older than 15 minutes with a folder or a `@manta-owner=job` window: **0**, except those listed as kept by section 5's fallback.
2. Scratch folders of ended tasks: **0**.
3. Undo stores whose folder is gone and untouched for 24 h: **0** after the hourly pass.
4. From `~/.manta/disk-watch/disk-free.log`: small disk never under 5 GB free; big disk within 1 GB week over week; history file no longer growing
   once B5's first pass is done.
5. Three real cases by hand: a task that ended during a test run, a failed one with unsaved changes that is then continued, and a second Envie task.

Baseline: 58.6 GB and 171.0 GB used, history 14,712 MB, undo copies 7,362 stores, 76 finished and 76 never-started records kept.
Any ended task still holding a folder on day 2 reopens B2.

## 10. What I would not build
- More disk, or anything that moves folders between disks.
- Another sweeper per kind of leftover.
- A storage screen, a setting, a "clean up" button or a low-disk message.
- Asking the model to clean up after itself as the mechanism.
- Guessing which files a project's tasks don't need.
- Deleting packages from live folders to save space: they are shared links, so it frees almost nothing.
- Stopping running tasks when space is low.
- Rewriting Envie's git history.

## 11. Decision for the user (recommendation first)
- **Finished tasks' own conversations go after 14 days instead of 30; chats stay at 30.** Roughly halves the history if the pace holds, and leaves room
  if it doubles. A task's result and report are stored elsewhere and stay. Until answered, B5 builds the 30 days already decided.

## Unverified
- How much of the history is tasks rather than chats: "roughly halves" assumes the two thirds in the 18 Dec spec.
- The small-disk target assumes ten tasks with at most half of them Envie's. With ten Envie tasks at once, B7 is needed to meet it.
- About 7 GB of the small disk is in folders I have no right to read.
- The job store drops records of tasks that were cleaned up, so I can't give the share of all tasks that leave a folder, only what kept ones have in common.
- "Forgotten" folders are read as deleted ones; a disk mounted elsewhere is covered only by the parent-folder rule.
