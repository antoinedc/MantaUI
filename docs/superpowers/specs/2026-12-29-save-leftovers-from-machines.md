# Save what an ended task leaves on a machine (2026-12-29)

Reviewed at 517fbad5 by reading; the only thing run was the reference's shape (below). **Choice: yes, the box saves it**, on the reference `keptWork.mjs` already uses.

**The user's answers (29 Dec).** Display: "the idea is right but some of those scenario could be salvaged automatically by manta agent, assuming
users odn' want to lose thier work". Same warning for own servers: "No, Freestyle only". So: when the plain save fails, Manta rescues by itself, and
the page lists a Freestyle task only when that failed too. Own servers are saved like sandboxes; what fails there is told in the chat only.

## The six points
| # | Verdict | Approach |
|---|---|---|
| 1 Save at the end | Yes | Second upload in the worker's `finish`, after secrets are cleared and after the branch's upload, whatever that one's outcome |
| 2 Follow-up starts with the files | Yes, required | Machine still there: its folder is the truth, nothing applied. New machine: files sent with the base. Box: `restoreWorktree` already applies them |
| 3 Keep 7 days only if not saved | Yes | `workLeftOn(git)` is false once the box confirmed a whole save; the 4 h / 7 day rule then follows |
| 4 Drop from the list once on the box | Covered | Not a rule of its own: the box fetches what was left (rescue E), and the task leaves the list |
| 5 Ended tasks only | Yes, small | `taskOf` also returns whether the task is paused; `sandboxes.mjs` filters before counting |
| 6 Tell the chat | Yes | `keptNote`: files, "saved on the box until <date>", or what is missing |

## Contract
- **State:** made by `keptWork.save`: tree = folder, parent 1 = HEAD, parent 2 = index commit. Commits on other branches, and the task's branch if
  its upload failed, become extra parents of the *index* commit, so one reference carries all. Tried in a scratch repository: `git stash apply` still restores it. Stash entries ride the same way (30 Dec), without the ignored files of `stash --all`; they count as work on no branch, so the machine keeps its 7 days.
- **Route:** `PUT /worker/v1/runs/:jobId/:attempt/kept.bundle` with `x-manta-head`. Exactly one ref. The box derives `refs/manta/kept/<jobId>` from the
  run; the machine never names a destination. An earlier different state moves to `<ref>.<sha12>`, as today.
- **Checks:** those of `bundles.receive`: live holder, quarantine, `fsckObjects`, 200 MB upload, 1 GB unpacked, history shared with the base, holder
  asked again before the ref moves. Plus: commit shape (2 parents, parent 2 descends from parent 1). The box sets the 30 days from its own clock:
  a machine's commit date is not trusted, and `expire` reads that date, so the box writes the final commit itself from the received tree and parents.
- **Result:** optional `git.kept: { sha, left?, setAside?, notes? }`, sent only after a 200. `left`: files still only on the machine (first 20 names and sizes,
  and the count). Any `left` means **not fully saved**: 7 days, chat told. `setAside`: files the agent said can be made again (brief F). `notes`: see the rescue table. The coordinator stores the confirmed sha (`delivery` table, key `kept:<runKey>`: no
  migration) and ignores a claim that differs.
- **Follow-up:** optional `workdir.kept: { sha, head }`; `base.bundle` includes that commit. Applied only on a fresh checkout whose branch is at `head`.
  Otherwise nothing is applied and the task is told. The reference is dropped only at a later confirmed end, never when it is sent.
  The result says `git.restored`; a folder only partly restored is `git.halfRestored`, and its machine is deleted. An older worker takes such a run only where the task's folder still is.
- **Clean end after an earlier save:** the old state is retired, so it is never applied later over newer work.
- **Not saved, or not whole:** the rescue table below. Until a rescue succeeds: kept 7 days.
- **Quota:** an attempt over 1 GB of uploads has its credential revoked today. A `kept` upload that would pass it is refused (429) instead; the worker
  tries at most 3 times and stops at 413, 429 or 409.
- **Mixed versions:** old box answers 404: not saved. Old worker sends no `git.kept`: as today. No manual step.
- **D16 becomes:** "Nobody commits to the task's branch for the agent. What is in no commit is saved beside it, on a reference of the box."

## Rescue, case by case
How often each happens is **not known**: of the 19 checked, 18 held nothing and 1 an ordinary uncommitted fix, which the plain save covers.
| Case | Rescue without a model | Then |
|---|---|---|
| Half-done merge, rebase or `git add -N` | **In the plain save.** Files saved as they are, conflict marks included; the other side of the merge as one more parent | Saved. Note: "a merge was half done" |
| Repository inside the folder | **In the plain save.** Its files, by its own ignore rules, under its path. Its own commit history is not saved | Saved. Note names the folder and says its history isn't. Reason: usually a cloned library or a test repository |
| Submodule with changes | None (rare) | Page |
| Over 200 MB of new files | **In the plain save.** Biggest files left out until the rest fits | Task ended well: one model turn (F). Else page, with everything else saved |
| Folder not opened (the branch was rewritten) | **In the plain save.** The folder is there: it is saved all the same | Saved |
| Cut upload, box busy | Retried in `finish`, up to 3 times; tries made while the link was down don't count, as for the branch | Then the box fetches it (E) |
| Lost contact, worker revoked, 4xx, save failed | The box fetches it from the sandbox itself (E) | Page if that fails |
| Paused by an older release, before the update | The same fetch (E) | Page if that fails |
| Sandbox gone, or the provider's key removed | **Can't be rescued.** With the key back, E tries again | Page while a date is left; a deleted sandbox is not listed |
| Own server: any failure after the retries | None: its workspace stays 7 days and a follow-up goes back to it | Chat only |

Merge, `add -N` and nested repository were tried in a scratch repository with git 2.43: saved, and restored as plain files on a fresh checkout.

**E, the box fetches it (no model).** The box starts the sandbox with a 10-minute cap and the worker left off, puts the save script on it, runs it as the
worker's user, reads the bundle back, applies the same checks as an upload, and pauses it again. It needs no live task, worker or chat, so it also works
for old releases. First try at the sweep after the end (within 10 minutes), a second an hour later, then never again. One sandbox at a time, only with a
free place and room under the daily limit. A follow-up goes first.

**F, one model turn, before the task ends.** Only when files were left out for size, only for a task that ended well (never after stop, pause, a limit or
a failure). The machine is still up and the round still open, so nothing is woken, no chat is needed and the result goes out once. It uses the
one-time wake of brief D and **shares its count: one extra turn per round, whichever reason**. The message names the files: shrink what matters, or list
in `.git/info/exclude` what can be made again; do nothing else. Then the save runs once more. Files set aside this way are named in the chat, not on the page.
During that turn the coordinator refuses every Manta tool that isn't a read, publishing included, and a machine has no login to push with. The turn's
text never replaces the task's result. It has 10 minutes, inside the task's own time limit.

Why not wake the same task later instead: it needs a new round, a rebuilt context and a guard against repeating what may have gone out.

## Cost and cap
| Rescue | Each | Cap |
|---|---|---|
| In the plain save | Nothing extra | - |
| E, fetch | About $0.005 for 2 minutes, $0.023 at the cap ($0.135 an hour: 2 cores, 4 GB, 32 GB; prices in `spend.mjs`, read 23 Dec) | 2 tries of 10 minutes per task |
| F, model turn | About $0.15 with a warm cache, $0.85 cold | 1 per round |
| All 19 of today's list, by E | About $0.10, at most $0.86 | Once |

F assumes 150,000 tokens of context, 3 model calls and 2,000 tokens out, on Opus 5.6 at $4 in, $5 cache write, $0.20 cache read, $20 out per million
(research library, read 25 Dec). List prices: on a subscription it uses allowance. The context size is an assumption, not measured.

**Already paused sandboxes:** yes, by E, because it brings its own script. The list then empties within hours.
**Not built:** a submodule rescue, chunked uploads over 200 MB, a fetch from own servers, a second model turn.

## Words on the page
Lists a Freestyle task when both tries failed, or 24 hours after its end if no try could be made. Heading and column as in `docs/screens/servers/decisions.md`.
| Part | One | Several |
|---|---|---|
| Under it | Manta couldn’t save everything from this task by itself: what’s missing is deleted on that date, unless you ask Manta to continue the task first. | Manta couldn’t save everything from these tasks by itself: what’s missing is deleted on the date shown, unless you ask Manta to continue the task first. |
| Provider off | Without the key, Manta can’t reach this sandbox: what’s missing is deleted on that date, unless you save the key again and ask Manta to continue the task first. | Without the key, Manta can’t reach these sandboxes: what’s missing is deleted on the date shown, unless you save the key again and ask Manta to continue the task first. |

**In the chat:** "All 4 files it left are saved on the box until 28 Jan" · "3 of 5 files are saved. Not saved: dump.bin (640 MB), …; its machine is kept until 5 Jan" ·
"Not saved yet: Manta tries again by itself; its machine is kept until 5 Jan". A late success updates the task's record; a final failure is told to the chat once.

## Security
- Ignored files are not saved, and the chat is told so. Manta's secret files are removed before the save. A secret the agent wrote to a file git doesn't
  ignore *is* saved, on the box only: same exposure as a task run on the box.
- Never public: every push in the server names one commit and one branch (read: `agentPublish`, `shipPush`, `repoWriter`, `local.mjs`), and
  `latest.bundle` refuses names under `refs/`. Add a test that a saved reference stays off the remote after a publish. A person's own
  `git push --mirror` would send these references; that is already true today.
- Paths: git refuses unsafe trees on arrival (`fsckObjects`); files are only written out in a task's checkout, never in the project's folder.

## Options and libraries considered
| | Verdict |
|---|---|
| git bundle + `keptWork` | **Chosen**: transport, checks, expiry and restore exist |
| Commit leftovers onto the task's branch | No: could reach a public remote, and changes the agent's work |
| tar upload | No: new format, own path checks, no restore |
| rsync / object storage | No: needs a login or a vendor |

Upkeep: one route, two optional fields. Cost: at most 200 MB per task in the repository for 30 days; typical size not measured.

## Question 3: "done" while a test run was still going
**It still happens.** Main has had a rule since 000b4d68 (#2171): a task with running background commands stays open up to one hour. After that the
commands are stopped and the task ends as **done**, with a line at the end of its result (`jobEnd.mjs` rule 3; `runner.mjs` `conclude`). The agent
gets no turn to commit. Chats of 28 and 29 Dec report at least four tasks that ended while waiting for a check, after that merge (23 Dec).
The lead has since confirmed the hour in the box's records: at least 15 cases since 23 Dec (reported on the work item, not re-read here).
**Separate fix, being built as brief D:** at the hour, stop the commands, then wake the task once: "these were stopped; commit your work and say what is unverified". The
next end settles. In the shared `decideEnd`, so box and machines agree.

## Order
| Brief | Starts | Merges | Can run beside |
|---|---|---|---|
| D. One-time wake at the hour | Running now | First | A |
| **A. Save** | **Now** | After D (its last step edits a file D edits) | D, #1104, C |
| B. Restore, shorter keep, chat line | After A, D and #1104 (follow-ups on a machine) merged | | C |
| E. The box fetches what wasn't saved | After B | | C |
| C. Page | Any time | With or after E: its sentence isn't true before | A, B, E |
| F. Model turn for files too large | After D and B | Last | E, C |

Not checked: D's branch and the branches of #1102 and #1104 were not on the remote. #1104 must keep `roundToMachine`'s refusal when saved work exists,
until B lifts it. #1102 and #1105 (routines on machines) likely meet B in `remoteJobs.mjs` and `delegate.mjs`; #440 (GPT on Freestyle) meets E in `freestyle.mjs`.

## Briefs for @dev
All: no new control, no question to the user. No private names or ids: the repository is public. Targeted tests while iterating; builds and the full
check on Freestyle VMs, the latter once at the end. When a branch returns, send it to @tech-lead for owner review.

### A. Save (M). Start now
**Files:** new `src/shared/saveWork.mjs`; `src/server/keptWork.mjs`, `src/worker/git.mjs`, `src/coordinator/workers/{bundles,gateway}.mjs`,
`src/shared/workerProtocol/{constants,frames,workerJobReducer}.mjs` and its README, `tests/worker-conformance`; **last**, `src/worker/runner.mjs`.
1. Move the saving part of `keptWork.mjs` to `saveWork.mjs`, which imports **only Node's own modules**: the worker uses it, and E sends it to old sandboxes. No behaviour change, own commit.
2. Machines only: the "in the plain save" rows of the rescue table. Tasks on the box keep their folder in those cases, as today.
   How: a copy of the index and `add --all` for a half-done merge; for a nested repository a separate index with `--work-tree=<it>`, then `read-tree --prefix`. When the index can't be written as a tree, the working tree stands for it.
3. Route, checks, box-made commit and stored sha as in the contract. `folderGit` (a folder of the box) saves nothing.
4. `expire` runs about weekly in the repositories of the job records: check that a project whose tasks only ran on machines is among them.
5. After D merged, rebase, then wire it into `finish` (after secrets are cleared and the branch's upload) and send `git.kept`.
**Must save:** edited, deleted, staged, new and binary files; a refused branch; commits on another branch and a detached HEAD; each in-the-save row.
**Must say it isn't whole:** 201 MB of new files (rest saved, `left` right), changed submodule, cut upload, old box (404). **Must refuse:** second ref, foreign run, unrelated history, over quota (without revoking).
**Out of bounds:** `delegate.mjs`, `machines.mjs`, `workLeftOn`. A changes nothing a user sees: machines keep their 7 days and stay listed until B, or a follow-up would lose the files.

### B. Restore, shorter keep, chat line (M)
**Files:** `remoteJobs.mjs`, `delegate.mjs`, `recovery.mjs`, `runReducer.mjs` (`workLeftOn`: false only with a confirmed save and no `left`), `src/worker/git.mjs` (checkout), `ownPlugin.mjs` (its use of `workLeftOn`).
**Must show:** a follow-up on a new sandbox, an own server and the box each start with the files; the same machine applies nothing; a moved branch is told; a second follow-up works; a clean end retires the state; the three chat sentences, also for an own server.
**Live check:** a cloud task ends with one uncommitted file: the page stays silent, the chat names it, and after the sandbox is gone a follow-up has it.

### E. The box fetches what wasn't saved (M)
**Files:** new `src/coordinator/machines/rescue.mjs`; `machines.mjs`, `freestyle.mjs`, `client.mjs` (read a file, capped at 200 MB), `provider.mjs` and its contract test (`fetchWork`; an own server answers "can't"), `src/server/sandboxes.mjs`, `src/server/workers.mjs` (`taskOf` also says paused).
Kept on the machine's record before each try: count, time, failed for good. A restart never adds a try. The box reuses A's checks without the live-run one. Nothing from the sandbox's output goes into a log or sentence.
Also point 5 (a paused task isn't listed), the page's rule above, and the late news to the task's record and chat by the existing path (find it first; none was checked here).
**Must show, on the fake:** saved at the first try, at the second, failed twice (listed); a sandbox of an older release; daily limit reached (waits, no try spent); key removed and back; follow-up arriving during a fetch; always paused again, also after an error.
**Live check:** one real sandbox with a planted file. The list from before the update is empty, or each entry has a real reason.

### C. Page (S). Approved
**Files:** `src/renderer/settings/{serversView.ts,SandboxParts.tsx}` and their tests only. Load the `modern-web-guidance` skill first.
Headings, column and "tasks running" from `docs/screens/servers/decisions.md`; the sentences above. `sandboxes[].unsaved` keeps its shape. The own-server row stays as it is, its Remove dialog too.

### F. Model turn for files too large (S)
**Files:** `src/worker/runner.mjs`, `src/coordinator/workers/tools.mjs` (reads only during the turn), `keptNote` in `delegate.mjs`.
**Must show:** asked once, never after D's turn in the same round; a file shrunk is saved; a file set aside is named in the chat; nothing done: `left`, page; publish refused; the first result text kept; a stopped or failed task isn't asked.
**Weakest case of the set:** nobody has seen it happen. Before starting F, count `left` in the results since A shipped; none in two weeks: drop F, the page covers it.

## Unverified
D's code and its message; how often each case occurs; starting a paused sandbox with its worker off (checked by reading only); the path that posts a late line to a chat.
