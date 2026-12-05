# Projects that aren't git repositories — spec

Status: draft 2 (2026-12-05), revised after the founder's review of draft 1. Next: @dev (build), checked by @reviewer. No UI to design beyond
wording. Written from main at `5eabb922`.

Builds on `2026-12-05-no-team-specific-defaults.md` and `2026-12-05-request-tracking-without-workflow.md`, and the `AGENTS.md` rules "NEVER ADD A
CONTROL OR WORKFLOW STEP THE USER DIDN'T APPROVE" and "REQUEST TRACKING RECORDS FACTS, NEVER A WORKFLOW".

The founder's words: "no assumptions at all about any kind of user setup." Then, on draft 1: "let's have the model init a project with git so it
can use its file tracking. No need to specify a lot, just to use git and let the model figure things out from what it needs".

## 1. Problem

A user keeps their handbook in a plain folder on the box, not in git, and asks Manta to "have Dev rewrite the onboarding page". Today Dev is
quietly started read-only, or the tracked launch fails and shows "couldn't confirm it started"; a "Make changes" routine there is refused ('"Make
changes" needs a git folder'); a trial of an agent there fails to copy the project; and every plain folder on the box is the same "Box" project,
so a brief or note written for one folder is handed to tasks in another. None of it says why.

**Done when:** no task, trial or routine run fails, is refused or is made read-only because its folder isn't a git repository (checked by the
tests in §5, and on the staging box by hand); git projects behave exactly as today.

## 2. The approach

Manta doesn't work around a missing repository; it states the fact and lets the model act on it.

- When work is about to happen in a folder that isn't a git repository (or is one with no commits yet), the model doing it is told so in plain
  words, together with what git gives it in Manta: its own branch and checkout per task, tracked code versions. Whether and when to set git up
  there — `git init`, branch name, first commit, `.gitignore` — is the model's decision. Manta never creates a repository, branch or commit itself.
- Until the folder has a commit there is nothing to make a separate checkout from, so the work starts in the folder itself. Once it has one, the
  existing git machinery applies unchanged: own worktree and branch, tracking, code versions, trial clones, routine worktrees.
- Nothing is refused, failed or downgraded to read-only for that reason.

**Appetite:** small, about two days, one PR. **Rules out:** any change-tracking of plain folders (file listings, snapshots, size limits),
handling of two tasks editing the same plain folder, a changed-files display, undo in plain folders, other version-control systems, and any new
control.

## 3. Requirements

**Starting work**
- **R1** An editing agent (isolation "worktree") handed a task in a folder with no git repository, or a repository with no commits, starts in
  that folder with the file-edit and shell permissions it would get in its own checkout. It is never made read-only for this. Read-only agents
  are unchanged.
- **R2** In a git repository with at least one commit, nothing changes: the task gets its own worktree, and a worktree that can't be made still
  refuses the launch (never a fall-back into the user's checkout). Only "not a git repository" / "no commits yet" leads to R1.
- **R3** The task's opening prompt states the fact (the folder isn't a git repository / has no commits; the task works directly in it) and what
  git would give it, and says setting git up is its call. It gives no fixed command, branch name, commit rule or `.gitignore` content.
- **R4** The lead (Manta) gets the same fact for a chat whose folder isn't a git repository, so it can set git up itself before handing work off
  if it judges that useful. The fact is information, not a step it must take.
- **R5** A "Make changes" routine on such a folder runs in the folder with the R3 fact; the '"Make changes" needs a git folder' refusal is gone.
- **R6** A trial case in such a project runs in a private plain copy of the folder's files (same private location, free-space rule and
  outside-link refusal as a git copy; the original is never written), with the R3 fact for its copy.

**Tracking and facts**
- **R7** Request tracking never fails or misreports a launch because the folder isn't a git repository or has no commits: the launch is
  recorded as started.
- **R8** At the end, commits present in the folder that weren't there at the start are code versions, as for any task (a task that started with
  no repository and committed after `git init` leaves code versions). No commit, no code version, and no other change record.
- **R9** Where the start of the work had no commit, Fleet doesn't claim "No files changed"; it shows nothing about files.

**Projects**
- **R10** A folder outside any git repository is its own project, keyed by its real path and named after the folder (`path:<realpath>`, as an
  unpushed git checkout is today). The home folder, the filesystem root and Manta's own folders stay "Box".
- **R11** When the model later runs `git init` in that folder, it stays the same project (the existing path carry-over in project identity;
  covered by a test).
- **R12** Briefs, learned rules, shared-knowledge briefings, Fleet sections and the "Actions in this project" page follow R10. A task never
  receives another folder's brief, rules or notes.
- **R13** `agent_projects` lists these projects with their folder, and `agent_handoff` / `agent_start_task` accept them with the existing
  verification (registered path, real directory, outside Manta's folders, read-only lookup).

**Wording**
- **R14** The built-in texts (Manta, Dev, Architect, the authoring skill, the template for new agents) and the agent "Works" setting describe
  own branch and commits as what happens in a git repository, not as the only way to work, and say a folder not in git is the agent's to set up
  if it needs git. Stored setting values (`worktree`, `none`) don't change. Existing boxes get the texts through the existing template rollout,
  which keeps user-edited agents as they are.
- **R15** No raw git error output reaches the model or the user for a folder that simply isn't a repository.

**Accepted limits**
- Before the folder has a commit, a task edits the user's folder directly, and two such tasks (or a task and the user) can overwrite each
  other → acceptable: it's the state the user chose, the model is told, and setting up git is one command away for it.
- Notes, briefs and learned rules already saved under "Box" stay with "Box" (home-folder chats) → which folder each came from isn't recorded.
- A plain folder too large for the trial free-space rule can't be tried → the existing "Not enough disk space" sentence says so.

## 4. Decisions (2026-12-05, founder)

- Manta doesn't track changes in plain folders, edit them through a special mode, or decide anything about their setup; the model is told the
  folder isn't in git and sets git up when it needs it. Draft 1's in-place mode, changed-files fact, folder snapshots and their limits,
  concurrent-edit handling, changed-files display and undo question are dropped.
- Each non-git folder is its own project; the home folder and Manta's own folders stay "Box"; existing "Box" notes stay with "Box".

## 5. Technical notes (high level)

- `agents.mjs` `effectiveIsolation`: stop falling back to read-only; `delegate.mjs` tells "not a git repository / no commits" apart from any other
  worktree failure, and only the first starts in the folder (as plain `delegate` jobs already do).
- `requests/delivery.mjs` (`jobPrepared`, `afterJobEnded`, `report`): a missing repository or `HEAD` is "no start commit", not an error.
- `knowledge/identity.mjs`: the not-a-repository answer becomes `path:<realpath>` except for the Box folders.
- `agentTrials.mjs` `copyCheckout`: plain copy (Node's `fs.cp`, links not followed) when the folder isn't a repository. `routines.mjs`: run in
  place for that case.
- No new route, payload or control. No migration: identity is computed on lookup.
- Tests (real temporary folders and real git, on a Freestyle VM, full suite once at the end): handoff into a plain folder → editing job in the
  folder with edit grants, not read-only, prompt carries the fact; same with a repo with no commits; a tracked launch there reaches "started"
  and, after the task runs `git init` and commits, records those commits as code versions; a git folder still gets a worktree and a failing
  worktree still refuses; two plain folders are two projects and a brief for one never reaches the other; `git init` in a plain folder keeps
  its project; "Make changes" routine and a trial case in a plain folder run, and the trial's original folder is byte-identical afterwards.

**Libraries considered:** none needed. Node's own `fs.cp` for the trial copy and the existing git runner for everything else. (Draft 1's
change-detection libraries are no longer relevant.)

## 6. Open questions

1. **"New project" and git** — not blocking. Today "New project" runs `git init` with a branch named `main`, leaving a repository with no
   commits. Options: (a) **stop initialising git; a new project is a plain folder and the model sets git up when it needs it (recommended)** —
   the same rule as every other folder, and one fewer setup decision taken for the user; (b) keep `git init` without naming a branch (git's own
   default applies). Either way no hard-coded `main`.

## 7. Hand-off

- **Goal:** plain folders work with every Manta feature; the model is told they aren't in git and sets git up when it needs it; git projects
  are unchanged.
- **Must keep:** git projects' worktree isolation and refuse-on-worktree-failure; Manta never creates a repository, branch or commit; no new
  controls; tracking records facts only.
- **Acceptance:** R1–R15; the tests in §5.
- **By hand on the staging box:** open a plain folder, ask for an edit through Dev; it isn't read-only, the edit lands, a second plain folder
  is its own project without the first one's brief.
