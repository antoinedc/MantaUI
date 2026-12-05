# Projects that aren't git repositories — spec

Status: draft 1 for the founder (approval before anything is built), then @product-designer (wording and one display change, §9) and @dev
(build), checked by @reviewer. Written from main at `5eabb922`. Nothing is built until the founder has answered the blocking questions in §11.

Builds on:
- `docs/superpowers/specs/2026-12-05-no-team-specific-defaults.md` (same rule, applied to everything except git repositories; its branch-name
  and deploy-detection work stays there and is out of scope here).
- `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md` (tracking records facts, never a workflow).
- The repo `AGENTS.md` rules "NEVER ADD A CONTROL OR WORKFLOW STEP THE USER DIDN'T APPROVE" and "REQUEST TRACKING RECORDS FACTS, NEVER A
  WORKFLOW".

The user's words (2026-12-05):
- "no assumptions at all about any kind of user setup."
- On the git-repository assumption: "5 needs to be reworked too. Separate spec is ok"
- "when a user set up manta, the only thing that are hardcoded are the architect, dev and manta agents. the rest is his to setup. when talking
  with manta hsi model will decide how to setup the workflow"

## 1. Problem

**Story.** A user keeps their company handbook in a plain folder on the box, and their server notes in another. Neither is in git. They open
the handbook folder in Manta and ask "have Dev rewrite the onboarding page". Today one of three things happens, and none of them says why:
Dev is quietly started read-only and answers "I can't change files"; or, because every conversation is tracked automatically, the task never
starts at all and is shown as "couldn't confirm it started"; and either way Manta treats the handbook folder and the server-notes folder as the
same project ("Box"), so a project brief or a learned note written for one is handed to tasks in the other. A scheduled "make changes" routine
in that folder fails with "Make changes needs a git folder". The user's only way out today is to turn the folder into a git repository, which
is a setup decision Manta made for them.

**Who has it.** Anyone whose work isn't code in git: docs and writing folders, ops and config folders, data folders, projects kept in another
version-control system, and every new project made with Manta's own "New project" before its first commit.

**How we'll know it worked.**
- Outcome: zero tasks, trials or routine runs that fail or are silently downgraded because their folder isn't a git repository. Measured on
  the dev and staging boxes for two weeks after release: in `~/.manta/delegate-jobs.json`, jobs whose error contains "not a git repository",
  "needs a git folder" or "worktree creation failed" and whose folder is not inside a git repository; in `~/.manta/routines.json`, runs failed
  with "needs a git folder". Baseline: not measured (no counter today) [NEEDS CLARIFICATION: the lead can count the current stores once before
  release if a baseline is wanted]. Target: 0.
- Safety outcome: zero tasks in one non-git folder that receive another folder's project brief, learned rules or shared-knowledge briefing
  (checked by the tests of US-3).
- Must not get worse: everything a git project does today (own branch in its own checkout, code versions, branch-waiting facts, trial
  clones, routine worktrees) behaves exactly as before (US-6).

## 2. Appetite

Medium: about one week of build, two PRs (server, then wording/display). It rules out:
- Manta creating a git repository, a branch or a commit in a user's folder to make things work (that is the setup decision we are removing);
- a private copy of a non-git folder that is merged back into it afterwards (a merge engine for plain files; see §4 option B);
- restoring ("undoing") a task's changes in a non-git folder (needs stored file contents and a new control; §11 Q3);
- support for other version-control systems (Mercurial, Subversion, Jujutsu without git…): their folders are treated as plain folders and the
  agent may use the tool itself if it sees one;
- branch-name logic and deploy detection (`2026-12-05-no-team-specific-defaults.md`).

## 3. Scope

**In**
- A non-git folder is its own project (own brief, learned rules, shared knowledge, Fleet section, "Actions in this project" page).
- An agent that edits files works directly in a non-git project folder instead of being made read-only; the task is told the plain facts
  about where it works.
- Tracking records plain facts for such a task instead of a commit: which files changed in the folder while it ran.
- Trials of an agent in a non-git project run in a private copy of the folder's files.
- Routines with "Make changes" run in a non-git folder.
- A git repository with no commits yet (Manta's own "New project" makes one) works like any other git project or, where git can't, like a
  plain folder — never a failed start.
- The built-in agents' wording (Manta, Dev, Architect) and the agent "Works" setting stop presenting "own branch" and "commit" as the only way
  to work.
- The update path for existing boxes (automatic, §8.6).

**Out (no-gos)**
- Anything in §2's list, each for the reason given there.
- Changing how git projects work. Their isolation, branches, code versions and cleanup stay as they are.
- Removing git from Manta's own machinery (its knowledge store, self-update, trial clones of git projects). git the program is part of
  Manta's install (the Linux installer requires it); what is removed is the assumption that the user's project is a git repository.
- New user-facing controls. None is in scope; the ones that would be needed for the optional parts are listed as needing approval (§11).

**Accepted limits**
- Two tasks changing the same non-git folder at the same time can overwrite each other's edits → each task is told the fact that another task
  is working in that folder (FR-008); the lead's model decides what to do → acceptable because a person editing the folder at the same time
  has the same risk today, and serialising tasks would be Manta imposing a workflow (§11 Q2).
- The recorded "files changed" list covers every change in the folder while the task ran, including the user's own edits → the record says
  exactly that ("changed in the folder while the task ran"), never "the task changed" → acceptable: it is a true fact; attributing edits to a
  writer is not possible without a version-control system.
- A non-git folder too large to list within the budget (FR-011) gets the fact "changes couldn't be listed: the folder has more than N
  entries" → acceptable: the task still runs and reports in its own words.
- Notes, briefs and learned rules already saved under the shared "Box" project stay there and keep applying only to chats in the home folder
  (and other folders that stay "Box", FR-002) → acceptable: which folder each came from isn't recorded reliably; nothing is lost or moved
  to the wrong project.
- Learned preferences lose one signal (commit messages by someone else after the task) in non-git folders; the other four signals remain.
- Undo of a non-git task's changes isn't possible (OpenCode's own snapshots need git: "Filesystem snapshots require a Git repository.
  Outside one, /undo can still roll back conversation history, but it cannot restore files." — opencode.ai/docs/snapshots, fetched
  2026-12-05).

## 4. What the audit found

Read-only audit of `src/server`, `src/shared`, `src/renderer`, `src/main`, the plugins under `docs/opencode-plugins-v2` and the agent
templates, tests and fixtures excluded, on main `5eabb922`. "Fails how" was read from the code; the two marked * were traced through the
code path but not reproduced in a run.

| # | Where | What assumes git | What happens in a non-git folder today | Fails how |
|---|---|---|---|---|
| A1 | Project identity (`knowledge/identity.mjs`) | A project is a git checkout; a folder outside any repository is the pseudo-project `box` ("Box") | Every non-git folder on the box is ONE project | Wrong data, silent: briefs, learned rules, shared-knowledge notes and Fleet sections are shared between unrelated folders (a privacy/scope leak) |
| A2 | Agent tasks (`agents.mjs` `effectiveIsolation`) | An agent that edits files needs a git worktree | Dev (and any editing agent) is started read-only ("a chat folder that is not a git repository falls back to read-only work") | Silent downgrade: the agent can't edit and only learns it from its tools |
| A3 | Request tracking at launch (`requests/delivery.mjs` `jobPrepared` → `snapshots.cleanTree`) | The task's folder answers `git status` / `git rev-parse HEAD` | Every tracked task (tracking is automatic) in a non-git folder throws during launch* | Error, shown wrong: the launch is recorded as "couldn't confirm it started" |
| A4 | Request tracking at the end (`afterJobEnded`) | Output is a commit; "uncommitted changes" is `git status` | For a task that started, the end reading throws; a `done` job re-throws* | Error / no facts recorded |
| A5 | Request reports (`report`) | "checkout still what it began as" = commit + tree ids | The fact can't be computed | Silent: recorded as "changed" (`false`) |
| A6 | Agent trials (`agentTrials.mjs` `copyCheckout`) | A project copy is `git clone --local` | The copy fails | Error: "The copy of the project couldn't be made: …" |
| A7 | Routines "Make changes" (`routines.mjs`) | A run edits in its own git worktree | Refused | Error: '"Make changes" needs a git folder' |
| A8 | Task facts (`delegate.mjs` `readFilesChanged`, `readEndHead`) | Files changed = `git diff` against the start commit | `null` | Wrong data: Fleet says "No files changed" for a finished task that changed files (`agentsFleetTasks.mjs`) |
| A9 | Handoff to a named project (`agents.mjs` `usableFolders`) | A project's folders come from the registry, which records only git roots | The "Box" project has no folder, so a non-git project can't be named with `project` and isn't listed by `agent_projects` | Refusal "Name the project…" with nothing valid to name |
| A10 | "Actions in this project" (`projectActions.mjs`) | Scans only folders that are in a project | Skipped: "the folder is not in a project" | Silent: the task's limits miss the project's own commands |
| A11 | Plain `delegate` jobs | — | Already work in place when no worktree can be made | Works (the precedent this spec follows) |
| A12 | "New project" (`local.mjs` `createScratchProject`) | Initialises git with a branch named `main` | Makes a git repository with no commits (a setup decision taken for the user) | Empty repository: tracked launches fail at `rev-parse HEAD`* (A3) |
| A13 | Built-in agent texts | Dev: "commit to your branch as you go"; Manta: "Agents work on their own branch"; Architect: "isolation worktree: works on its own branch"; the agent template for new agents | Instructions describe a workflow the folder can't support | Wrong guidance |
| A14 | Agent "Works" setting wording | "own branch" / "read-only" | Describes a branch where there is none | Wrong wording |
| A15 | Learned preferences (`agentLearning.mjs`) | One signal reads later commits | Signal skipped | Silent, harmless |
| A16 | Branch-waiting facts (Fleet, weekly check-up) | A finished task leaves a branch | No branch: nothing waits | Correct (a non-git task's changes are already in the folder) |
| A17 | New-session "worktree" option, Explorer git status, `box_read` git tools, forge clone | git features offered only for git folders | Hidden, or `null` / "not a git repository" | Correct, unchanged |

## 5. Options for the two real choices

**Where an editing agent works in a non-git folder (decides A2, A6 is separate).**
- **A. In the folder itself, with a record of what changed (recommended).** What a person would do; already how plain `delegate` jobs work
  (A11). No copy, no merge. Risk: concurrent edits (accepted limit, FR-008).
- B. In a private copy, handed back by copying changed files over the folder when the original files are unchanged since the copy. Safer
  against concurrent edits, but it is a merge engine for plain files (conflicts, deletions, renames, permissions) and doubles disk use; the
  hand-back step is a workflow decision Manta would take for the user. Too big for the appetite.
- C. A hidden git repository kept by Manta outside the folder ("shadow" git, as OpenCode does for its snapshots) to give branches and undo.
  It recreates git under the hood for a folder whose owner chose not to use git, stores full file contents, and still needs a hand-back.
- (Rejected outright: initialising git in the user's folder.)

**What a non-git folder's project is (decides A1).**
- **A. The folder itself (recommended):** a non-git folder is the project `path:<real folder path>`, named after the folder. The home folder,
  the filesystem root and Manta's own folders stay "Box". It needs no other input and is what the user picked when they opened it.
- B. The nearest enclosing folder the user opened as a sidebar project, else the folder itself. Groups subfolder chats with their parent, but
  makes identity depend on the sidebar's state, which changes. §11 Q4.

## 6. User stories

**US-1 (P1) — Dev edits a non-git project.**
Given a project folder that is not inside any git repository and Dev's isolation is "worktree" /
When Manta hands Dev a task there (or Dev starts one from its own conversation) /
Then the task runs in that folder with file-edit and shell permissions, its opening prompt says it works directly in that folder and does not
mention a branch or committing, and it can create, change and delete files there;
And it is not started read-only; And no `.git` folder, branch or commit is created anywhere in that folder.

**US-2 (P1) — Tracking records facts, and the launch never fails because of git.**
Given tracking is on for the conversation (the default) and the task's folder is not a git repository /
When the task starts, changes `a.md`, adds `b.md`, deletes `c.md` and ends /
Then the launch is recorded as started, and at the end the request gains one "files changed in the folder while the task ran" fact listing
`a.md` changed, `b.md` added, `c.md` deleted, plus the usual "work ended" fact; no code version is recorded;
And Fleet shows "3 files changed" for it, not "No files changed";
And a task in a non-git folder that changed nothing records "no files changed in the folder";
And no file contents are read for this or stored anywhere.

**US-3 (P1) — Each non-git folder is its own project.**
Given two non-git folders `~/handbook` and `~/ops-notes`, with a Dev brief saved for `handbook` /
When a task runs in `~/ops-notes` /
Then its prompt carries no `handbook` brief, learned rule or shared-knowledge note, and Fleet lists the two folders as two projects named
"handbook" and "ops-notes";
And `agent_projects` lists both with their folders, and `agent_handoff` with `project` naming either starts the task in that folder;
And a chat in the home folder still belongs to "Box", as today.

**US-4 (P2) — Trials in a non-git project.**
Given the Architect runs a trial case in a non-git project /
When the case starts /
Then it runs in a private copy of the folder's files (same 0700 location, same containment and link check as a git copy), and its result says
how many files changed in the copy;
And a folder that doesn't fit the free-space rule fails with "Not enough disk space for a test copy: … GB free in …" (the existing sentence);
And a folder with a link pointing outside it fails with the existing link sentence; And the original folder is never written.

**US-5 (P2) — Routines that make changes.**
Given a routine with "Make changes" on a non-git folder /
When it runs /
Then it runs in that folder and its report lists the files changed in the folder while it ran;
And the error '"Make changes" needs a git folder' no longer exists.

**US-6 (P1) — Git projects are unchanged.**
Given a git project with at least one commit /
When Dev is handed a task, a trial runs, a "Make changes" routine runs, or a tracked task ends /
Then the task gets its own branch in its own checkout, code versions, "ended with uncommitted changes", branch-waiting facts, trial clones and
routine worktrees behave exactly as before, and a worktree that can't be made still refuses the launch (never a fall back into the user's checkout).

**US-7 (P2) — A git repository with no commits.**
Given a git repository with no commits yet /
When Dev is handed a task there /
Then the task starts (its own checkout where git can make one, else in the folder as in US-1) and tracking records facts as in US-2 where no
commit exists to compare with; And the launch is never recorded as "couldn't confirm it started" because `HEAD` doesn't exist.

**US-8 (P2) — Concurrent tasks in one non-git folder.**
Given a task is already changing files in non-git folder F /
When a second editing task starts in F /
Then the second task's opening prompt states that another task ("<title>") is changing files in that folder, and both run;
And nothing is refused or queued because of it (pending §11 Q2).

**US-9 (P3) — Wording.**
Given any agent's profile or the built-in agents' instructions /
When they describe how an editing agent works /
Then they say it edits files and works on its own branch *when the project is a git repository*, and directly in the folder otherwise; the
agent setting reads "Works: edits files" / "Works: read-only" instead of "own branch" / "read-only".

## 7. Requirements

- **FR-001** A folder that is not inside a git repository is identified as its own project, keyed by its real path, named after the folder.
- **FR-002** The home folder, the filesystem root and Manta's own folders stay the "Box" pseudo-project. Nothing else is Box.
- **FR-003** A folder that later becomes a git repository keeps its project (the existing path-match carry-over); a git repository that stops
  being one becomes the folder's own project, never Box.
- **FR-004** Project briefs, learned rules, shared-knowledge briefings and the "Actions in this project" page apply per FR-001 project. A task
  never receives another project's brief, rules or notes.
- **FR-005** An editing agent (isolation "worktree") in a non-git folder runs in that folder with the same permissions it gets in its own git
  checkout. It is never silently made read-only. Read-only agents are unchanged.
- **FR-006** In a git repository the existing rule stands: an editing agent gets its own checkout, and when that can't be made the launch is
  refused, never moved into the user's checkout. Only "the folder is not a git repository" leads to FR-005.
- **FR-007** The opening prompt of a task in a non-git folder states the facts: it works directly in `<folder>`; the folder is not a git
  repository; Manta records which files change in the folder while it runs. It contains no instruction to branch or commit.
- **FR-008** When another running task is changing files in the same non-git folder, the opening prompt names it. Nothing else is done
  about it (pending §11 Q2).
- **FR-009** Tracking never fails or misreports a launch because the folder isn't a git repository or has no commits.
- **FR-010** For work in a non-git folder (and in a repository with no commits), tracking records at the end one fact: the files added,
  changed and deleted in the folder between the start and the end of the work, labelled as changes in the folder while it ran. A report's
  "checkout still what it began as" fact is computed from the same comparison. No code version is recorded.
- **FR-011** The comparison reads file names, sizes, modification and change times only — never file contents — skips `.git` folders and
  Manta's own folders, follows no links, and is bounded (default: 200,000 entries or 30 seconds per reading; over it, the fact is "changes
  couldn't be listed: the folder has more than N entries" or "… took too long"). The list stored is capped at 500 paths with the total count.
- **FR-012** Fleet and the task's result show the changed-file count from FR-010 for such tasks; a task that changed files never shows "No
  files changed".
- **FR-013** A trial case of a non-git project copies the folder's files into the private case folder (no links followed, `.git` folders
  skipped), applying the existing free-space rule to the folder's size and the existing outside-link refusal; the case's changed-file count
  comes from the same comparison.
- **FR-014** A "Make changes" routine on a non-git folder runs in the folder; its run record and report list the changed files per FR-010.
- **FR-015** `agent_projects` lists non-git projects with their folder, and `agent_handoff` / `agent_start_task` accept them, with the same
  verification as git projects (registered path, real directory, outside Manta's folders, read-only lookup naming the project).
- **FR-016** The built-in agent texts (Manta, Dev, Architect, the authoring skill, the template for new agents) and the agent "Works" setting
  describe git branches as what happens in a git repository, not as the only way to work. The stored setting values (`worktree`, `none`)
  don't change.
- **FR-017** Every refusal or failure in these paths names the cause in plain words (e.g. "Couldn't list the files in /path: permission
  denied"); none surfaces raw git output for a folder that isn't a git repository.

## 8. Technical approach (high level)

1. **Identity.** `knowledge/identity.mjs`: the not-a-repository answer becomes `{ canonicalId: "path:<realpath>", kind: "folder",
   repoRoot: <realpath> }` except for the FR-002 folders, which stay `box`. The registry records the path as for a `path:` project, so
   `usableFolders`, seats, learned rules, the knowledge session map and project actions work unchanged.
2. **Isolation.** `agents.mjs` `effectiveIsolation`: "worktree" in a non-git folder → a new third value, `in-place` (stored on the job as
   `isolation: "in-place"`), giving the worktree grants with the job's folder as its execution directory; `delegate.mjs` `prepareWorktree`
   distinguishes "not a git repository" from any other worktree failure (only the first may continue in place for an agent).
   `buildJobPrompt` gets the FR-007 paragraph instead of the git one.
3. **Folder readings.** One new server module (pure compare + injected I/O): `readFolderState(dir, budget)` → `{ entries: Map<path,
   {size, mtimeNs, ctimeNs, type}> } | { unavailable: reason }` and `compareFolderStates(before, after)` → `{ added, changed, deleted,
   count, truncated }`. Readings are kept in memory and in the tracking journal only as hashes of that metadata (not file contents).
4. **Tracking.** `requests/delivery.mjs`: `jobPrepared` takes a folder reading when the execution folder isn't a git checkout with a commit
   (else `cleanTree` as today); `afterJobEnded` records the new evidence kind `folder-changes` (payload `{ added[], changed[], deleted[],
   count, truncated, unavailable? }`, summary "Files changed in the folder while the work ran: N"); `report` computes `checkoutUnchanged`
   from a fresh reading. `EVIDENCE_KINDS` gains `folder-changes`; `noWorkflowVocabulary.test.mjs` must still pass. Contract for the
   renderer (pinned): `RequestRow.work.latestFolderChanges = { count, truncated, at } | null`.
5. **Trials, routines, Fleet.** `agentTrials.mjs` copies non-git folders with Node's own recursive copy (no links dereferenced); `routines.mjs`
   runs in place for non-git "Make changes"; `delegate.mjs` sets `filesChanged` from the folder comparison for `in-place` jobs; Fleet reads it
   as today.
6. **Update path (existing boxes, automatic).** No migration step: identity is computed on lookup, so a non-git folder becomes its own project
   the first time it is looked up after the update. Jobs and runs already in flight keep their stored isolation. Box's existing notes and
   briefs stay with Box (accepted limit). The built-in agent texts reach existing boxes through the existing template rollout
   (`agentsTemplateRollout`), which already preserves user-edited agents.
7. **New routes / error bodies.** No new HTTP route. Refusal texts reach the model through `agent_handoff`, `agent_start_task` and
   `delegate` (class 2, AI-tool raw body); Fleet and the result card show the FR-012 facts from existing reads.

**Tests (behaviour, not text matching).** Real temporary folders and real git (no mocks of the filesystem): (1) identity of two non-git
folders, home → Box, `git init` carry-over; (2) an agent handoff into a non-git folder produces a job with `in-place` isolation, edit/bash
grants and the folder as execution directory, while a git folder still gets a worktree and a failing worktree still refuses; (3) a tracked
launch in a non-git folder reaches `started` and, after a scripted change/add/delete, records exactly one `folder-changes` fact with those
three paths and no `code-version`; (4) same in a repository with no commits; (5) seat brief of folder A never appears in folder B's task
prompt; (6) trial copy of a non-git folder: copy made, original untouched (byte compare), outside link refused, low space refused; (7) routine
"Make changes" in a non-git folder runs and lists changes; (8) the comparison detects a same-size edit with a preserved modification time
(via the change time), and stops at the entry budget with the "couldn't be listed" fact; (9) the full existing git-path suites stay green.
Builds, the full test suite and typechecks run on the Freestyle VMs (`fs-run.sh` / `ronda`-style job for this repo), not on the dev box.

## 9. Design (for @product-designer)

No new screens and no new controls. To draw (wording and one fact display, on existing components):
- The task result card and Fleet's Details for a task that worked in a folder: "Worked in <folder>" and "N files changed in the folder while
  it ran" (with up to the first 5 paths, plain text), replacing the branch line those surfaces show for git tasks.
- The agent profile "Works" setting labels (FR-016).
A "show all changed files" expander would be a new control; it is not in scope unless the founder approves it (§11 Q5). If approved, use the
native `<details>` element (modern-web-guidance guides `html`, `search-hidden-content`).

## 10. Libraries considered

| Need | Chosen | Considered (version + date, weekly downloads, stars, last push, licence) | Why rejected |
|---|---|---|---|
| Know which files changed in a plain folder | Own reading of names, sizes and times with Node's `fs` (a few dozen lines, pure compare) | OpenCode's own snapshots (already running): need a git repository — "Filesystem snapshots require a Git repository" (opencode.ai/docs/snapshots, fetched 2026-12-05); dir-compare 5.0.0 (2024-05-04, 10.2M/week, 203 stars, last push 2024-09-05, GitHub licence "Other", npm MIT); folder-hash 4.1.4 (2026-10-07, 414k/week, 116 stars, last push 2026-11-25, MIT) | OpenCode: can't serve non-git folders. dir-compare compares two live folders, not a folder against an earlier reading, and is unmaintained since 2024. folder-hash hashes contents (we must not read contents, FR-011) and gives one digest, not a file list. |
| Walk a large folder fast | Node's `fs.opendir` / recursive `readdir` | fdir 6.5.0 (2025-08-14, 304.9M/week, 1,743 stars, last push 2025-08-16, MIT) | A good fallback if the 30 s budget proves too tight in testing; not needed for a bounded walk. |
| Copy a folder for a trial | Node's built-in recursive copy (`fs.cp`) [stability for the box's Node 24 not re-fetched for this spec] | — | Built into the runtime; the existing link check runs after it. |
| Git operations for git projects (unchanged) | The existing `gitRun` / simple-git runner | simple-git 4.1.0 (14.0M/week, 3,860 stars, last push 2026-11-16, MIT); isomorphic-git 1.45.1 (3.3M/week, 8,407 stars, last push 2026-12-04) — research library entry, 0 days old | Already in use; nothing new needed. |

Numbers: npm last-week downloads 2026-11-27..12-03, GitHub API, deps.dev, all fetched 2026-12-05 (research library entry "Change detection
in a plain (non-git) folder", 0 days old).

## 11. Risks and open questions

**Risks**
1. Concurrent edits in one non-git folder (two tasks, or a task and the user). Mitigation: the fact in the prompt (FR-008); the honest record
   (FR-010). If it bites in practice, Q2's alternative is the next step.
2. Very large plain folders (media, data). Mitigation: FR-011 budget; the task still runs. Settle the 200,000 / 30 s defaults by timing a
   reading of a large real folder on a VM before the build closes.
3. Identity change splits what used to be "Box". A user who relied on one shared Box brief for several folders loses it there. Mitigation:
   none needed for correctness (that sharing was the leak); noted in the release notes.

**Open questions for the founder**
1. **Where an editing agent works in a non-git folder** — blocking. Recommendation: **in the folder itself** (§5 option A). Alternatives:
   a private copy with hand-back (B), a hidden git repository (C).
2. **Two editing tasks in the same non-git folder** — not blocking. Recommendation: **start both and tell each the fact** (FR-008); the lead's
   model decides. Alternative: the second waits until the first ends (Manta imposing order).
3. **Undo a task's changes in a non-git folder** — not blocking; not in this spec. It would need Manta to store file contents and add an
   "Undo" control. Recommendation: **not now**; revisit if users ask.
4. **What a non-git folder's project is** — blocking. Recommendation: **the folder itself** (§5 option A). Alternative: the nearest sidebar
   project folder (B).
5. **A "show all changed files" expander** on the result card / Details — not blocking, needs approval as a new control. Recommendation:
   **no**; show the count and the first 5 paths.
6. **"New project" keeps running `git init` with a branch named `main`** (A12) — not blocking. It is a setup decision taken for the user, and
   with this spec nothing needs it. Recommendation: **stop initialising git**; a new project is a plain folder, and the user or the model sets
   up git when they want it.
7. **Existing "Box" notes and briefs** — not blocking. Recommendation: **leave them with Box** (home-folder chats).

## 12. Hand-off

- **Goal:** a project that isn't a git repository works with every Manta feature that doesn't inherently need git, without Manta deciding
  anything about the user's setup; git projects are unchanged.
- **Must keep:** git projects' own-checkout isolation, refuse-on-worktree-failure, code versions and cleanup; no file contents read or stored
  by the folder comparison; no new controls; no git/branch/commit created in a user's folder; tracking records facts only (no workflow
  vocabulary).
- **Acceptance criteria:** US-1 … US-9 and FR-001 … FR-017 above.
- **Accepted limits:** §3.
- **Spec path:** `docs/superpowers/specs/2026-12-05-projects-without-git.md`.
- **How to check:** the behaviour tests in §8 on a Freestyle VM (full suite once at the end); by hand on the staging box: open a plain folder
  as a project, hand Dev a task that edits a file, confirm the file changed, the task shows "1 file changed in the folder while it ran", and a
  second plain folder shows as its own project with none of the first one's brief.
