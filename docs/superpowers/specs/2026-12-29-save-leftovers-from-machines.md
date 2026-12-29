# Save what an ended task leaves on a machine (2026-12-29)

Reviewed at 517fbad5 by reading; the only thing run was the reference's shape (below). **Choice: yes, the box saves it**, on the reference `keptWork.mjs` already uses.
Display approval and the own-server warning are still with the user. The new wording can ship alone.

## The six points
| # | Verdict | Approach |
|---|---|---|
| 1 Save at the end | Yes | Second upload in the worker's `finish`, after secrets are cleared and after the branch's upload, whatever that one's outcome |
| 2 Follow-up starts with the files | Yes, required | Machine still there: its folder is the truth, nothing applied. New machine: files sent with the base. Box: `restoreWorktree` already applies them |
| 3 Keep 7 days only if not saved | Yes | `workLeftOn(git)` is false once the box confirmed the save; the 4 h / 7 day rule then follows |
| 4 Drop from the list once on the box | **Dropped** | A refused branch is saved by 1. Costs: sandboxes paused before the update stay listed, 7 days at most |
| 5 Ended tasks only | Yes, small | `taskOf` also returns whether the task is paused; `sandboxes.mjs` filters before counting |
| 6 Tell the chat | Yes | `keptNote`: files, "saved on the box until <date>", or today's sentence when not saved |

## Contract
- **State:** made by `keptWork.save`: tree = folder, parent 1 = HEAD, parent 2 = index commit. Commits on other branches, and the task's branch if
  its upload failed, become extra parents of the *index* commit, so one reference carries all. Tried in a scratch repository: `git stash apply` still restores it.
- **Route:** `PUT /worker/v1/runs/:jobId/:attempt/kept.bundle` with `x-manta-head`. Exactly one ref. The box derives `refs/manta/kept/<jobId>` from the
  run; the machine never names a destination. An earlier different state moves to `<ref>.<sha12>`, as today.
- **Checks:** those of `bundles.receive`: live holder, quarantine, `fsckObjects`, 200 MB upload, 1 GB unpacked, history shared with the base, holder
  asked again before the ref moves. Plus: commit shape (2 parents, parent 2 descends from parent 1). The box sets the 30 days from its own clock:
  a machine's commit date is not trusted, and `expire` reads that date, so the box writes the final commit itself from the received tree and parents.
- **Result:** optional `git.kept: { sha }`, sent only after a 200. The coordinator stores the confirmed sha (`delivery` table, key `kept:<runKey>`: no
  migration) and ignores a claim that differs.
- **Follow-up:** optional `workdir.kept: { sha, head }`; `base.bundle` includes that commit. Applied only on a fresh checkout whose branch is at `head`.
  Otherwise nothing is applied and the task is told. The reference is dropped only at a later confirmed end, never when it is sent.
- **Clean end after an earlier save:** the old state is retired, so it is never applied later over newer work.
- **Not saved** (`unsaved-too-large`, `unsaved-in-progress`, `unsaved-nested-repo`, `save-failed`, no contact, 4xx): today's behaviour, 7 days and listed.
- **Mixed versions:** old box answers 404: not saved. Old worker sends no `git.kept`: as today. No manual step.
- **D16 becomes:** "Nobody commits to the task's branch for the agent. What is in no commit is saved beside it, on a reference of the box."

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
HYPOTHESIS: the hour explains them. Rival: a command detached from OpenCode's list, which the rule can't see. The records
(`~/.manta/coordinator.sqlite`) are not on the machine this was written on.
**Separate fix:** at the hour, stop the commands, then wake the task once: "these were stopped; commit your work and say what is unverified". The
next end settles. In the shared `decideEnd`, so box and machines agree.

## Overlap
Neither sibling Tech Lead branch was on the remote, so their content is **not checked**. Likely clashes, from open items:
| Work | Shared files |
|---|---|
| #1102 placement anywhere, #1104 follow-ups on a machine, #1105 routines | `remoteJobs.mjs`, `delegate.mjs` (`roundToMachine`, `nextRound`), `recovery.mjs` |
| #440 GPT on Freestyle | `remoteJobs.mjs` `submit`, `freestyle.mjs`; not the save itself |
Brief A can start now. Brief B starts after #1104 merges. #1104 must keep `roundToMachine`'s refusal when saved work exists, until B lifts it.

## Briefs for @dev
All: no new control. Targeted tests while iterating; builds and the full check on Freestyle VMs, the latter once at the end. On return: @tech-lead.

**A. Save (M).** `keptWork.mjs`, `src/worker/{git,runner}.mjs`, `bundles.mjs`, `gateway.mjs`, `constants.mjs`, `frames.mjs`, protocol README.
1. Move the parts of `keptWork.mjs` the worker needs out of its `local.mjs` import; no behaviour change, own commit.
2. Save, route, confirmed sha. `workLeftOn` is not changed here. `folderGit` (box folder) saves nothing. Add a conformance scenario and a planted defect.
3. `expire` runs about weekly, in the repositories of the job records: check a project whose tasks only ran on machines is among them.
Must save: edited, deleted, staged, new and binary files; a refused branch; commits on another branch and a detached HEAD.
Must stay unsaved: over 200 MB, half a merge, nested repository, cut upload, old box. Must refuse: second ref, foreign run, unrelated history.
A alone changes nothing a user sees: machines **keep their 7 days** and stay listed until B, or a follow-up would lose the files.

**B. Restore, shorter keep, chat line (M, after A and #1104).** `remoteJobs.mjs`, `delegate.mjs`, `recovery.mjs`, `runReducer.mjs` (`workLeftOn`), `machines.mjs`, worker checkout.
Must show: follow-up on a new sandbox, an own server and the box each start with the files; same machine applies nothing; moved branch is told;
a second follow-up works; a clean end retires the state. Then `workLeftOn` (so the 4 h rule, and the page's list) and `keptNote`.
**Live check:** a cloud task ends with one uncommitted file; the page stays silent, the chat names it; after the sandbox is gone a follow-up has it.

**C. Page (S, only once the user approves the display).** `sandboxes.mjs`, `serversView.ts`, `SandboxParts.tsx`, `workers.mjs` `taskOf`: words of
`docs/screens/servers/decisions.md` and point 5. Load `modern-web-guidance` first. Independent of A and B.
**C2 (S, only if approved separately).** Own-server row: `ownPlugin.mjs`, `serversApi.mjs`, `servers.ts`, `ServersParts.tsx`; keep today's `unsaved` titles.

**D. The hour (S, independent).** `jobEnd.mjs`, `runner.mjs`, the box's caller in `delegate.mjs` (merge before or after B, not beside it). First count in the
records, read-only: results with the "stopped" line against those that only say they wait. If most lack the line, stop and return to @tech-lead.
