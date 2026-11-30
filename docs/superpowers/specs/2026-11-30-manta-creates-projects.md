# Manta creates a new project from a chat

Status: draft, 2026-11-30. Depends on the `project` parameter of `agent_handoff` (branch `let-manta-hand-work-to-teammates`); build this after that merges.

## 1. Problem

The user asks Manta, in any chat, "start a new project for the Cantina brand site and have the designer do mockups". Today Manta can't: a
handoff can only target a project the box already knows, and a folder only becomes a project when the user opens it by hand (New session →
Start from scratch, or the GitHub clone flow). So the user has to leave the chat, create the project in the desktop app, come back, and
ask again.

**Done when:** from one chat message, Manta creates the project, it shows in the sidebar and in `agent_projects`, and Manta hands work to a
teammate in it, with no step by the user except (at the "Ask" level) one confirmation.

## 2. What "a project" is on the box today (read from the code)

A project is three things, and the desktop's New session screen produces all three:

| Piece | Where | Made by |
|---|---|---|
| A folder, usually a git repository | anywhere under the user's home, default `~/projects/<name>` | `local.createScratchProject` (mkdir + `git init -b main`) or the forge clone store (`forge:clone-start`, private GitHub repos through the box's GitHub sign-in) |
| A sidebar workspace = a tmux session + its stored `defaultCwd` | tmux; `~/.manta/config.json` `projects[]` | the `tmux:new-session` handler (`createSessionUnderAllocator` → `tmux.newSession`, then `local.projectMetaUpsert`) |
| A project id the agents and knowledge use (`<name>-<hash>`) | the knowledge registry `projects.json` (`knowledge/identity.mjs`) | `registry.identify(folder)` on first sight. A folder that is not a git repository is the pseudo-project `box`, not a project. `agent_projects` / handoffs read `registry.list` / `lookup` + `usableFolder` |

Everything else is created lazily and needs nothing here: an agent's seat in the project (`seats/<id>.md`, written after its first confirmed
task, `settleSeatOf`), learned rules (per project, on corrections), the knowledge overview (the knowledge layer's normal flow),
"Actions in this project" (scanned from the files). Fleet lists the project the way it lists any other.

The CTO gateway's `projects_create` makes only the sidebar workspace (terminal window, no folder setup, no registry id). It stays as is.

## 3. Appetite

Small: one lead tool, one server function that chains the existing pieces, one card. Rules out: templates, starter files, registering an
existing folder, non-GitHub private repos, a new settings page.

## 4. Scope

**In (v1)**
- Tool `project_create` for Manta only (a chat it leads, or its own conversation).
- Empty project (folder + `git init` + one empty first commit) or a clone of a git URL.
- Registers all three pieces above; opens one empty chat window in the new workspace so it looks like a hand-made project.
- A card in the chat with Open and Undo.
- A new action kind in the user's settings: "Create a project".

**Out (later)**
- Starter `AGENTS.md` / project brief, templates (Next.js app, etc.). v1 writes no files.
- Making an existing folder a project ("register this folder").
- Private repos on hosts other than GitHub (a credential from Secrets by name).
- Choosing a parent folder outside the user's home.
- Seats created up front: seats stay "on first task", as today.
- Specialists creating projects; the CTO's `projects_create` using the same path.

## 5. User stories

### US1 (P1) Manta creates an empty project
- **AC-1.1** Given the "Create a project" level is Auto or Tell me, When Manta calls `project_create {name: "Cantina Site"}` from a chat it
  leads, Then `~/projects/cantina-site` exists, is a git repository on `main` with exactly one empty commit, the sidebar has a workspace
  for it with one empty chat window, `config.projects[]` has its `defaultCwd`, and `registry.list()` has a project whose `paths` contain the
  folder's real path.
- **AC-1.2** The tool returns `{ok:true, project:{id, name, folder}, workspace}`; `id` is the registry id, and `agent_projects` for any
  agent lists it.
- **AC-1.3** The chat shows a card: "Created project Cantina Site at ~/projects/cantina-site" with **Open** (selects the new workspace) and
  **Undo**. At Tell me / Auto the card is the same (Tell me is the card; Auto shows it too, quieter).
- **AC-1.4** Given a `parent` that does not exist yet and is a valid location, When created, Then the parent is created (like scratch mode).

### US2 (P1) Manta hands work into the new project at once
- **AC-2.1** Given US1 succeeded, When Manta then calls `agent_handoff {agent: "product-designer", project: <id>, …}` in the same turn,
  Then the task starts in the new folder (on its own branch: the first commit makes worktrees possible), the agent gets a seat in that
  project after the launch as today, and the result comes back to the asking chat.

### US3 (P1) Clone instead of empty
- **AC-3.1** Given `gitUrl: "https://github.com/acme/site.git"`, When created, Then the repo is cloned into `~/projects/<name>` (name
  defaults to the repo name) through the existing clone store, then registered as in AC-1.1 (no extra commit). The registry id is the one
  `identify` gives a clone (host/owner/repo).
- **AC-3.2** Given a private GitHub repo and the box is signed in to GitHub, Then the clone uses that sign-in (box-side, the token never
  appears in the tool's input, output, logs or the card).
- **AC-3.3** Given a URL that carries credentials (`https://user:token@…`), Then it is refused before anything is done: "Put credentials in
  your GitHub sign-in, not in the address". The URL is not echoed back.
- **AC-3.4** Given the clone fails (not found, no access, network), Then the tool returns the clone store's plain reason and nothing is left:
  no folder, no workspace, no registry entry.

### US4 (P1) Undo
- **AC-4.1** Given an empty project still untouched (HEAD is Manta's first commit, clean tree, only `main`, no message in its chat window,
  no task ever ran in it, no seat), When the user presses Undo, Then the workspace, the `config.projects[]` entry, the registry entry and the
  folder are removed, and the card says "Removed Cantina Site".
- **AC-4.2** Given a cloned project still untouched (same HEAD as cloned, clean tree, no chat message, no task), When Undo, Then the workspace,
  config entry and registry entry are removed and the folder is **kept**; the card says "Removed Cantina Site from Manta; the folder stays
  at <path>".
- **AC-4.3** Given the project is no longer untouched (any file change, commit, branch, chat message, task or seat), Then Undo is refused
  with "Cantina Site is in use now, so it wasn't removed", nothing is deleted, and the card's Undo button goes away.
- **AC-4.4** Undo never deletes a folder Manta did not create in this call, and never uses a forced delete on a git repository with changes.

### US5 (P1) Refusals (returned as sentences, nothing done)
- **AC-5.1** Level "Never": "Creating projects is turned off in Settings → Agents".
- **AC-5.2** Called from a specialist's task or conversation, or any session that is not a chat Manta leads / Manta's own: refused
  ("Only Manta can create projects").
- **AC-5.3** The target folder already exists (empty or not): "~/projects/cantina-site already exists; pick another name". Never reused,
  never overwritten.
- **AC-5.4** Location not allowed: the real path of the target is outside the user's home, inside Manta's own folders
  (`isInsideMantaFolders`), or inside an existing git working tree or a registered project's folder.
- **AC-5.5** A name that slugifies to nothing ("needs a letter or number"); names longer than 60 characters are refused.
- **AC-5.6** Two `project_create` calls for the same folder at once: exactly one succeeds, the other gets AC-5.3.

### US6 (P2) Partial failure leaves nothing behind
- **AC-6.1** For each step failing in turn (mkdir, git init, first commit, clone, identify, workspace creation, config write), the steps already
  done are undone in reverse and the tool returns a plain reason. Test with injected fakes that fail at each step.
- **AC-6.2** Given the server stops mid-creation (record still "creating"), When it boots, Then it undoes that creation the same way (only
  what that record says it made) and marks the record failed.

## 6. Requirements

- **FR-001** Only Manta may call `project_create`, bound the way `agent_handoff` binds (the live call, then `classify` = led chat, or Manta's
  own conversation).
- **FR-002** Inputs: `name` (required, display name), `parent` (optional, default `~/projects`), `gitUrl` (optional). Folder name =
  `slugifyProjectName(name)`, or the repo name for a clone with no name.
- **FR-003** Order: check level and location → write a "creating" record → mkdir (exclusive, fails if it exists) or clone → `git init -b main`
  + one empty commit (box's git identity; if none is set, `Manta <manta@localhost>` for this commit only) → `registry.identify` → workspace
  (one empty chat window) + `projectMetaUpsert` → record "done" → card.
- **FR-004** No step writes anything into the folder beyond `git init`, the empty commit or the clone.
- **FR-005** The "creating" record lists what was made, so rollback and boot recovery undo exactly that.
- **FR-006** A new action kind `create_project` ("Create a project"), defaults: Cautious = Ask, Balanced = Tell me, Autonomous = Tell me.
  The server enforces Never; at Ask, Manta asks the user in the chat before calling (as it does for merge and deploy today). It is listed in
  the lead brief and Settings, not in a specialist task's limits (specialists can't call it).
- **FR-007** Undo is offered while the project is untouched (AC-4.1/4.2), checked again at the moment of the click.

## 7. Technical approach

- **One server function** `createProject` (new module `src/server/projectCreate.mjs`, dependency-injected like `agents.mjs`) that chains the
  existing pieces; no new way to make any of them:
  - folder + init: `local.createScratchProject` gains an `exclusive: true` mode (no `-2` suffix, git init failure is fatal) and the empty
    commit; git via `gitRun` (`gitExec.mjs`).
  - clone: the forge clone store (`forgeCloneStart` / status), awaited by the server with a 10-minute ceiling.
  - workspace: the body of the `tmux:new-session` handler moves into one shared function that both the RPC handler and `createProject` call
    (allocator + `tmux.newSession({chatMode:true, windowName:"default"})` + `projectMetaUpsert`).
  - id: `registry.identify(realFolder)`; Undo needs a new `registry.forget(slug)` (refuses a slug with any path other than this folder).
- **Store**: `statePath("created-projects.json")`: `{id, name, folder, kind: "empty"|"clone", head, workspace, steps[], state:
  creating|done|failed|undone, chatSessionId, at}`; atomic writes, one `async-mutex` lock, kept 30 days.
- **Contract** (pinned; the plugin tool and the renderer build against it):
  - Tool `project_create` in `docs/opencode-plugins-v2/manta/tools/agents.ts` → `POST /api/agents/project-create
    {sessionID, messageID, callID, name, parent?, gitUrl?}` → `{ok:true, project:{id, name, folder}, workspace, recordId}` or
    `{ok:false, error:<sentence>}` (class-2 body).
  - RPC `agents:project-undo {recordId}` → `{ok:true, removed:"all"|"kept-folder"}` or `{ok:false, error}`.
  - RPC `agents:project-created {recordId}` → the record's wire view (state, whether Undo is still offered).
- **Card**: the `project_create` tool part renders as a card in `ToolCall` (same family as `ChatTaskCards`), reading the record on mount and on
  resync; Undo awaits the RPC and shows both outcomes (no silent button).

## 8. Libraries considered

| Need | Chosen | Considered, and why not |
|---|---|---|
| Run git (init, commit, status, rev-parse) | existing `gitRun` (`gitExec.mjs`, git CLI via execFile, timeouts) | simple-git 4.1.0 (2026-11-16, MIT, 13.0M dl/wk, 3.9k stars, last push 2026-11-16, 5 deps): a wrapper over the same git CLI; the box already wraps it with the timeouts it needs, and adding a second wrapper for four commands buys nothing. isomorphic-git 1.44.19 (2026-11-23, MIT, 3.1M dl/wk, 8.4k stars, last push 2026-11-25, 10 deps): pure-JS git, would bypass the box's git config and credential setup that the clone flow relies on. |
| Clone with progress + private GitHub auth | existing forge clone store (`forge/clone.mjs`) | a second clone path: rejected, the desktop already uses this one. |
| Folder name rules | existing `slugifyProjectName` | — |
| Project id | existing knowledge registry `identify` | — |
| Sidebar workspace | existing `tmux:new-session` body, shared | CTO `projects_create`: makes only the workspace, terminal window, its own operation records. |
| Locking | `async-mutex` 0.5.0 (already a dependency) | — |
| Card UI | existing chat card components; native `<button>`s, result announced in a `role="status"` line | Modern Web Guidance `accessibility` and `persistent-toast-notifications` guides searched; no new native feature or library needed for a two-button card. |

Written by us: the step chain and its rollback (`projectCreate.mjs`). Reason: it is glue between box parts that only exist here; nothing
external does "create a Manta project".

## 9. Risks and rabbit holes

- **Empty repo breaks worktrees.** A repo with no commit can't host a task branch; hence the one empty first commit (FR-003).
- **Non-git folder is not a project.** `identify` calls it `box`; hence git init is required, not best-effort as in scratch mode.
- **Deleting the wrong folder.** Undo deletes only a folder this record created, only in the empty case, only if untouched at click time.
- **Long clones.** Bounded at 10 minutes; past that, rolled back with a plain reason.
- **The registry is committed (`projects.json`).** `forget` is a normal commit in that store, like a registration.

## 10. Open questions

1. Default level for Balanced (the default mode): **Tell me** (recommended: creating an empty folder is cheap and Undo covers it) or Ask.

Assumptions made: default parent `~/projects` (what the New session screen proposes); one empty chat window opened in the new workspace;
seats on first task as today; no starter files; GitHub is the only private host in v1.

## 11. Hand-off (for @dev and @reviewer)

- **Goal:** Manta's `project_create` makes a project exactly like a hand-made one (folder + git, sidebar workspace, registry id), shows a card
  with Undo, and Manta can hand work into it right away.
- **Must keep:** one creation path per piece (scratch/clone/new-session/identify are reused, not copied); nothing half-registered; Undo never
  deletes a folder with content or a clone; tokens never leave the box side; refusals are returned sentences.
- **Acceptance criteria:** AC-1.1–1.4, AC-2.1, AC-3.1–3.4, AC-4.1–4.4, AC-5.1–5.6, AC-6.1–6.2 above.
- **Spec:** `docs/superpowers/specs/2026-11-30-manta-creates-projects.md`. Build after `let-manta-hand-work-to-teammates` merges (AC-2.1).
- **Check:** unit tests with injected fakes (`projectCreate.test.mjs`, an `agents` handoff seam test for AC-2.1, renderer card test);
  `npx vitest related <changed files>` and `node --import ./scripts/testSandbox.mjs --test src/server/projectCreate.test.mjs` locally; the
  full check (`npm run typecheck && npm test`) on a Freestyle VM, never on this box.
