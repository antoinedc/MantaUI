# AGENTS.md — context for future sessions

MantaUI is an Electron desktop client for `claude`/opencode sessions running on a
remote Linux box, reached **over HTTPS** (no SSH). Pipeline:
**xterm.js (renderer)** ↔ **HTTP/WS** ↔ **manta-server (`src/server/`, on the box)**
↔ **tmux + opencode** ↔ **claude**.

**HTTP-only is the sole transport.** The desktop reaches the box via direct
HTTPS to manta-server, authenticated with a `boxToken` obtained during pairing.
No SSH, no mosh, no tunnels, no `-L` forwards, no ControlMaster — **the server
IS the box**. The old SSH/PTY main-process transport (`src/main/pty.ts`,
`src/main/opencode.ts`, the event tunnel, forward-heal) was deleted; only two
transport modes remain (`src/shared/transport.mjs`): `http` (paired) and
`onboarding` (pre-pairing). See "Desktop transport (HTTP-only)" below.

The SAME manta-server serves the mobile/web front-end. Desktop and mobile are both
thin clients over the identical `/rpc` + `/events` HTTP surface; the desktop adds
only OS-integration bridges (clipboard, screenshot, file peek, notifications) via
its Electron preload. See "Mobile / web client" below.

See `README.md` for user-facing intro and `HANDOFF.md` for the most recent
session-state snapshot.

Work is done when it is merged into main; a later release does not keep it open.

## Where things live — read the file before you change that area

This file is the short core. The rest of the old AGENTS.md was moved, unchanged, to the files below (`docs/repo-notes/README.md` maps every old section to its new file).
A reference to a section "above" or "below" in a moved text means that heading of the old file. A nested `AGENTS.md` loads only when the `read` tool opens a file there (not for `cat`, `grep`, `edit` or `write`): read a file of the area first.

**Hard rules that live in a moved file, one line each (the file has the reasons and the details):**

- A model one-shot (title, summary, label) on Anthropic or OpenAI runs on a hidden session, never on the session-less `/api/experimental/generate` → `docs/repo-notes/auto-rename-oneshots.md`.
- `opencode.jsonc` has exactly ONE writer (`editConfig`, `src/server/providers.mjs`); a config edit hot-reloads, it never restarts opencode → `docs/repo-notes/chat-mode-server.md`.
- A history read that cannot be answered from an index in ~100 ms belongs in `dbTasks.mjs` behind a time budget, never on the main thread → `docs/repo-notes/opencode-v2-upgrade.md`.
- A per-event observer returns early for sessions it has no state for and never queues a full-store write → `src/server/handoff/AGENTS.md`.
- The V1 tool and the V2 plugin tool share one implementation (`docs/opencode-tools/INSTALL.md`); a V2-only tool is listed in `V2_ONLY` in `scripts/opencode-v2/plugin-pack.test.mjs`.
- Editing `docs/opencode-tools/GUIDANCE.md` needs `node scripts/release/guidance-history.mjs` and the regenerated `GUIDANCE.history`; do not name any other file under `docs/` `AGENTS.md` unless it is meant to be loaded → `docs/repo-notes/guidance-sync.md`.
- A release is one human tag push per target, one tag per `git push` (never more than three at once); an agent never pushes a tag or deploys → `docs/repo-notes/release-pipeline.md`.
- A box limits how many background jobs run at once (its own setting, default 10; read only through `maxRunningJobs()`) → `docs/repo-notes/tool-delegate.md`.

**Nested `AGENTS.md` files** load by themselves the first time you read a file in their directory: `src/server/tracker/`, `src/server/requests/`, `src/server/optimizer/`, `src/server/handoff/`, `src/renderer/agents/`, `src/renderer/explorer/`, `scripts/release/`.

**Notes to read on demand** (`docs/repo-notes/<name>.md`):

- `ci-and-merge` — workflows, required checks, main ruleset, install smoke, git sync
- `keybindings` — a keyboard shortcut or the voice key
- `file-transfer` — upload, drag-drop, paste, screenshot, send_file, outbox, download
- `server-and-auth` — a new /api route or opencode tool (Bearer auth), pairing, tunnel
- `terminal` — Terminal.tsx, xterm, PTY, tmux config, mouse
- `windows-store` — windowsStore.mjs, the box's own window record beside tmux (trial), a tmux command that changes windows
- `auto-rename-oneshots` — a model one-shot (title, summary, label); hidden-session rule
- `web-push` — push, desktop presence, notification routing
- `temp-folder-gc` — tempFolderGc.mjs, the MANTA_TEMP_GC_DIRS scratch folders
- `worktree-gc` — worktreeGc.mjs, worktrees of finished jobs not cleaned up at their end, git worktree prune
- `tool-schedule` — schedule.mjs, schedule_* tools, cron
- `tool-serve-page` — servePage.mjs, serve_page, pages CSP
- `tool-peers` — peers.mjs, peers_* tools
- `tool-notify` — the notify tool, its routing matrix
- `tool-secrets` — secrets.mjs, secret_* tools, ~/.manta-secrets
- `tool-delegate` — delegate.mjs, background jobs, job cap, worktrees, Fleet task rows
- `tool-routines` — routines.mjs, routine_* tools
- `tool-app-control` — appControl.mjs, manta_* tools
- `tool-codemode` — Code Mode for the rare Manta tools, tools/codemode.ts, the session arm, codemode-arms.jsonl
- `opencode-v2-upgrade` — upgradeV2*.mjs, history DB readers, dbTasks, main-thread work
- `cwd-inheritance` — creating a tmux window or opencode session, ~ in a cwd
- `chat-inbox` — sending while the agent works, pending card, Stop
- `chat-composer` — slash-command highlight, Run in background, todo card, model choice
- `chat-scroll` — transcript scrolling, jump-to-latest, Virtuoso
- `new-project-dialog` — Sidebar new-project dialog, worktree fan-out
- `status-poller` — status.mjs, sidebar status dots, /events kinds
- `chat-mode-server` — opencode.mjs, opencode.jsonc writes, V2 endpoints, event stream
- `chat-transcript-ui` — stream frames, ContextBar, streaming text, tool output
- `chat-cache-ttl` — cacheTtl, 1h cache, stale-cache pill, cache_control
- `subagent-rendering` — task tool card, child sessions, subagent frames
- `voice` — mic button, voice.ts, Groq
- `voice-call` — voice mode on the box: src/server/voice, GET /voice, the chooser and its test
- `subagents-settings` — SubagentsCard, subagent agent blocks
- `ios-crashlytics` — Crashlytics, dSYM, reading iOS crashes
- `ios-testflight` — codemagic.yaml, TestFlight, iOS signing, MARKETING_VERSION
- `release-pipeline` — release tags, which workflow a tag fires, how to cut a release
- `release-targets` — mac/win/web/gateway deploys, desktop update feed, update checks
- `release-staging` — staging deploy, the staging test box
- `release-box-install` — install.sh, installer preflight, sudo strategy, prod box layout
- `release-box-runtime` — ANTHROPIC_CLI_VERSION, heap snapshots, freeze CPU profiles and `[latency]` lines (MANTA_PROFILE_DIR), verifying a deploy
- `guidance-sync` — editing docs/opencode-tools/GUIDANCE.md, GUIDANCE.history
- `macos-box` — macOS install, LaunchAgents, darwin-arm64
- `yaml-plugins` — plugin manifests, capExecutor, plugin.write
- `renderer-visual-gate` — removing a manta-* class, tests/visual selectors
- `multica-board` — multica scripts, issue sweeps, agent-branch-pr
- `agents-learning-checkup` — agentLearning, the check-up, handoffClusters, checkupSummaries
- `agents-handoff-and-tasks` — agent_handoff, launch settling, non-git folders, contextReport, tool scoping per session
- `agents-architect` — agent_propose, agent_trial, briefs, trial harness
- `agents-fleet-and-profile` — Fleet data, agent profile, agent conversations, agent_start_task
- `research-layer` — research_search/fetch, researchSources, outside-query check

## NEVER STUB A CONTROL TO DO NOTHING

**If the user can press it, it MUST do something. Every time. No exceptions
outside tests.** A control that silently does nothing is the single most
expensive defect this codebase produces, because it is indistinguishable from a
broken backend, a broken build, and a broken app — so it gets reported as
"X is broken", debugged everywhere except the button, and the real answer turns
out to be that someone shipped an empty function on purpose.

The three legal outcomes of a press are:

1. **It does the thing** — and SAYS SO. An action whose result isn't visible on
   screen has not communicated anything; a save that shows no confirmation is
   read as a save that didn't happen (that exact bug: a working download
   reported as broken, twice).
2. **It fails, and says why** — an error the user can act on. "Couldn't save —
   the file is still on the server, try again" is a real outcome. A swallowed
   `catch {}` is not.
3. **It isn't there.** If the current platform / mode / state genuinely cannot
   perform the action, DON'T RENDER THE CONTROL (or render it disabled with a
   reason in the title). A hidden button is honest; a dead one lies.

What is explicitly BANNED:

- `foo: async () => {}` in ANY client shim, adapter, or platform layer, for
  anything a control invokes. **This is not a mobile-vs-desktop question.** The
  desktop swaps `window.api` to `httpApi` once paired, so every "mobile-only"
  no-op there is what the DESKTOP calls too — that is precisely how the download
  path (BET-1156) and then `revealInFolder` (#1215) both shipped as dead
  buttons while the real OS bridge sat right there in the preload, fully
  implemented. If a capability exists on the current platform, DELEGATE to it;
  if it doesn't, see outcome 3.
- Fire-and-forget calls for a user action (`void doThing()`), which turn a
  failure into a devtools-only rejection and a success into nothing at all.
  Await the result and report BOTH branches — `saveToDownloads`
  (`src/renderer/downloadFeedback.ts`) is the reference shape.
- `catch {}` with a "non-fatal" comment on a user-initiated action. Non-fatal to
  the PROGRAM, maybe; to the user it is the whole point of the click.
- A TODO-shaped placeholder handler on a shipped control. Ship the control when
  it works, not before.

The ONE legitimate no-op is an EVENT SUBSCRIPTION for a signal a transport never
emits (e.g. `onScreenshotDetected` on a phone: nothing fires it, so nothing is
missing and no control is dead). That is a listener, not an action. Do not
generalise it into a licence to stub actions — that generalisation is the bug.

## NEVER ADD A CONTROL OR WORKFLOW STEP THE USER DIDN'T APPROVE

**Build only the user-facing controls and workflow steps the user requested or
approved.** A menu action, dialog, toggle, setting, confirmation, "enable this
first" step or any other extra interaction is part of the product only when the
user approved it. A team-authored spec, a review finding, a design mockup or a
pilot constraint is NOT user approval.

- If a feature seems to need an extra interaction, STOP: say why, propose it,
  and get the user's approval before it goes into a spec, a brief or the code.
  Never ship it first and ask later.
- Prefer the behaviour that needs no interaction. If the box can decide
  something authoritatively (which project a conversation belongs to, whether a
  message came from a person), it decides; it does not ask the user to opt in,
  pick, or confirm.
- A spec that lists an extra control or step the user did not approve is wrong:
  mark it as an unapproved proposal, not as scope.
- Carry this rule into every implementation brief and review. A reviewer treats
  an unapproved control or step as a blocking finding.

## FILE A TRACKER ITEM ONLY WHEN IT IS WORTH BUILDING

The user's rule (24 Dec 2026): weigh the added complexity before adding a task to the backlog.

- File an item only if the problem really happened, or could lose data, break security or privacy, or break something people use; AND the fix is worth the code it adds and its upkeep.
- Otherwise file nothing and give it one line in your report: rare, visible or recoverable problems, cosmetic details, tidying, extra tests for working code.
- Look for an existing item first. One item per cause, not per symptom.
- Always file what the user asked for.
- Reports still list every finding; only filing changes. This overrides any text telling you to file everything you find.

## REQUEST TRACKING RECORDS FACTS, NEVER A WORKFLOW

Spec `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md`; code `src/server/requests/` (README there). Only the Manta, Architect and
Dev agents are built in; the rest of a team and its process belong to the user, so tracking has **no review concept, verdicts, roles
(reviewer ≠ author), fixed phases, required follow-ups or per-agent / per-round launch slots**, and no code path may read an agent's name or a
fixed list of report words. It records requests, answers and files, work (which agent, started / ended), code versions (a commit the work
left that its checkout didn't start with; none for a plan-only task) and reports an agent writes with `request_report` (free text, an
optional label in its own words). Fleet and chat show those facts and a timeline. Completion notification is not tracking's (the model uses
the notification tool). `src/server/requests/noWorkflowVocabulary.test.mjs` fails if workflow vocabulary comes back.

## Layout

- `src/server/` — **the core.** Node HTTP+WS server that runs **on the Linux
  box** and owns everything: tmux, opencode, config, schedules, secrets,
  webhooks, push, peers, serve-page. It's what both the desktop and the
  mobile/web client talk to over HTTPS. Serves the React renderer built by
  `build:mobile`. Module tree: `index.mjs` (entry + `/rpc` + `/events` + REST
  `/api/*`), `rpc.mjs` (channel dispatch — the `window.api` contract server
  side), `tmux.mjs`, `opencode.mjs` (HTTP proxy to opencode on `127.0.0.1:4096`
  + SSE), `pty.mjs`, `events.mjs` (bus + SSE), `local.mjs` (config/git/fs),
  `status.mjs`, `push.mjs`, `schedule.mjs`, `secrets.mjs`, `webhooks.mjs`,
  `servePage.mjs`, `peers.mjs`, `outbox.mjs`, `auth.mjs`.
- `src/renderer/` — React + xterm.js UI (desktop `App.tsx` + mobile
  `MobileApp.tsx`). `Terminal.tsx` is the only place that owns an xterm
  instance. `ChatPanel.tsx` is the entire chat-mode UI (~2285 LoC).
  - `api/httpApi.ts` — implements the full `Api` contract over `/rpc` +
    `/events`. **This is the live data path on BOTH desktop and mobile.**
    `main.tsx` installs it as `window.api` when paired.
  - `preloadAccess.ts` — the narrow `MantaPreload` interface: the ~9 OS bridges
    the renderer reaches via `window.__mantaPreload` (clipboard, openExternal,
    reveal, screenshot, file peek, desktop-notify, getPathForFile).
  - `chatUtils.ts` — pure utility functions extracted for testability
    (`formatTokens`, `formatDuration`, `ctxStageColor`, `filterCommands`,
    `dedupeAgainstBuiltins`, `resolveContextLimit`, `classifyFinish`,
    `describeTruncation`, `isTerminalTodo`, `allTodosTerminal`).
    Import from here; don't redeclare them inline in ChatPanel.
- `src/preload/` — Electron `contextBridge`. Exposes OS-integration bridges as
  `window.__mantaPreload`. The `Api` type it used to own now lives in
  `src/shared/api.ts`, which typechecks `httpApi`. NOTE: it still *declares*
  ~30 methods but nearly all are dead in HTTP mode (their `ipcMain` handlers
  were removed) — the runtime only needs the OS bridges + `authClaim`/`authPair`.
  The preload's `peekRemoteFile` declaration is a dead leftover (the live one is
  `httpApi`'s — a terminal path click opens the preview overlay). See BET-124 /
  the preload-shrink epic.
- `src/main/` — Electron main process, now **OS-integration + pairing only**:
  screenshot detector, clipboard, drag-drop, `desktopPresence.ts`,
  `desktopNotify.ts`, `autoUpdate.ts`, `auth.ts` (pairing claim), `config.ts`
  (local `{serverUrl, boxId, boxToken, projects}` store). It does NOT own tmux,
  pty, or opencode anymore — those live in `src/server/`. `src/main/` holds
  only `auth.ts`, `autoUpdate.ts`, `busConsumer.ts`, `capExecutor.ts`,
  `config.ts`, `desktopNotify.ts`, `desktopPresence.ts`, `index.ts`,
  `serverUpdateForwarder.ts`, `unpair.ts`, `windowChrome.ts`, plus `installer/`
  and tests.
- `src/shared/` — transport mode resolution (`transport.mjs`), plus pure logic
  shared by renderer + server (`groq.mjs`, `subagentSync.mjs`,
  `modelGuide.mjs`).

## Native iOS app — see `mobile/native/AGENTS.md`

The Swift/iOS client has its own agent guide at **`mobile/native/AGENTS.md`**: architecture,
the xcodegen build model, how to verify Swift changes (there is no Swift toolchain on the Linux
box), the Swift 6 concurrency rules, and the transcript-list crash history. Read it before
touching anything under `mobile/native/`.

## Build / run

```
npm install
npm run typecheck
npm test              # vitest (renderer) + node:test (src/server/*.test.mjs)
npm run test:server   # node:test only (src/server/)
npm run test:watch    # vitest watch mode (renderer only)
npm run dev           # main-process AND preload changes need a full Ctrl+C + restart
npm run mobile        # server on $MANTA_MOBILE_HOST:$MANTA_MOBILE_PORT (default 0.0.0.0:8787)
```

`MANTA_WORKTREE_ROOT=/abs/dir` (server env, optional): every new worktree (session, job, routine) is created under that directory instead of beside its repo, so a box can keep them off a small system disk. Unset = beside the repo. A relative value is refused. It is the data volume: temporary request checkouts, checkouts of saved code versions and machine tasks' preparation files go there too (`src/server/dataVolume.mjs`). Set or not, no task starts while the system disk or the copy's disk has under 3 GB free (a chat's launch is queued).

The preload bundle is built once at dev-server start; renderer HMR alone won't
pick up new `window.api` methods. If you add an IPC channel and don't see it
on `window.api`, you didn't restart.

## State

- **Source of truth**: tmux on the remote. `tmux list-sessions` + `list-windows -a`.
- **Local config** (`<userData>/config.json`): `{serverUrl, boxId, boxToken, projects[{tmuxSession, defaultCwd}], chatAutoAllow, defaultModel, skillRegistryUrls, cacheTtl}`.
- **No local sessions table.** Project = tmux session, app session = tmux window.

<!-- from "## Patterns worth knowing" -->

- **HTTP 500-body contract (BET-1460) — classify every route by CONSUMER
  before writing its error catch.** The contract is set by who reads the
  body, decided once in BET-1460 and enforced by
  `src/server/errorBodyContract.test.mjs`:
  - **Class 1 — the 500 body can reach an END USER's screen** (chat panel
    attachment chips, the iOS
    composer). The body must be a SAFE HUMAN LITERAL and the underlying
    error goes to `console.warn` server-side: write the 500 ONLY through
    `respondSafe500(res, route, message, e)` from `src/server/safeApiError.mjs`
    (`/api/upload` is extracted
    into `src/server/uploadRoute.mjs` on the `projectsRoute.mjs` pattern).
    Never write `String(e?.message ?? e)` into a class-1 body — raw fs
    paths and errno output on a user's screen is the leak BET-1454 fixed.
  - **Class 2 — consumed only by an AI tool registrar / automation /
    operator surface** (manta-native opencode tools relay the message
    straight back to the model; the cap runner; Settings renders raw only
    behind a `<details>` disclosure). Keep the raw body and put a
    `// class-2 (BET-1460): …` marker comment on the catch — the gate test
    asserts every remaining raw 500 carries one. Meaningful 400-class
    bodies ("unknown action", "unauthorized") are untouched by this rule on
    BOTH classes.
  When adding a route, decide the class first; a class-1 conversion needs
  the safe literal + warn, a class-2 route needs the marker comment.

<!-- from "## Chat-mode windows" -->

**Transcript row memoization — REQUIRED for input perf.** The chat
input's `input` state lives in `ChatPanel`, so every keystroke
re-renders the whole component. Without `React.memo` on transcript
rows that cascade re-runs `react-markdown` + Prism for every assistant
message — visibly laggy past ~50 messages. Memoized leaf components:
`MessageRow`, `AssistantPart`, `MarkdownBody`, `CodeBlock`, `ToolCall`,
`ToolOutput`, `ActiveTodos`, `UserCommandBar`. All use the default
shallow comparator; props passed in `messages.map()` are either
primitives or Map lookups from panel-scope `useMemo`s
(`userCommandInfo`, `turnInfo`, `finishByMessageId`, `commandByMessageId`).
**Do not build fresh objects inline inside `messages.map`** — the
`{name, arguments}` cmdInfo literal used to do this and silently
defeated the memo on every keystroke. `userCommandInfo` precomputes
the Map once, the map callback just does an O(1) lookup. If you add
a new prop to MessageRow, either make it primitive or back it with
a memoized lookup; otherwise the keystroke lag returns.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

**UPGRADES ARE ALWAYS AUTOMATIC — an existing user never runs a manual step.**
Everything a release changes on a box (server code, the opencode binary, the
manta opencode plugins/tools, the guidance in `~/.config/opencode/AGENTS.md`,
service definitions, config migrations) must land through the update itself —
`scripts/self-update.sh` and/or manta-server's first start after the upgrade.
"Copy file X to ~/.config/…", "re-run Y", "restart Z by hand" are NOT
acceptable deploy notes for users; if a change needs one, the change is not
finished — add the step to the update path (idempotent, non-fatal where
possible, preserving user edits) and test it. Deploy notes may only list the
maintainer's release action (the tag push). A change that only works on a
fresh install is a bug: existing boxes must converge to the same state.

## Testing

Two separate test suites — both run via `npm test`:

**Renderer** (Vitest): `src/renderer/chatUtils.test.ts`. Pure utility
functions only — no DOM, no Electron mocking. When adding logic to
`ChatPanel.tsx` expressible as a pure function, extract to `chatUtils.ts`
and add a test there. `vitest.config.ts` excludes `src/server/**`.

**Server** (node:test): every `src/server/*.test.mjs`. Run standalone with
`npm run test:server`. Pure logic
only — no live tmux or opencode. Add tests for any new pure-parseable logic
in the server modules.

Run a single server test file with `npm run test:file -- <path>`, never a bare
`node --test` / `node x.test.mjs`: a test process without the sandbox now refuses
to resolve the state folder (`stateHome()` throws, `src/shared/paths.mjs`).

**THE SUITE RUNS ON A LIVE BOX — its state dirs are sandboxed, keep them that
way.** The tests execute as the same user, on the same machine, as a running
box, and this repo's CI runner IS the maintainer's dev box. Every server module
resolves its store from the state home (`~/.manta/auth.json`,
`secrets.json`, `schedule.json`, `webhooks.json`, `tmux-sessions.json`,
`cap-jobs.json`, plus `~/.manta-uploads` / `-outbox` / `-secrets`), so an
un-injected test writes PRODUCTION data. That is not hypothetical: an auth test
built an engine without injecting `saveAuth`/`deleteAuth` and called `revoke()`
with a matching token — the destructive path — so **every `npm test` deleted
`~/.manta/auth.json` and minted a fresh box identity**. The running server kept
the old token in memory, so the paired desktop/phone kept working while every
manta-native AI tool (they re-read `auth.json` per call) started returning
`unauthorized`, and the wiped `gateway_host`/`gateway_token` silently killed
APNs fanout. It recurred on every CI run for days before anyone connected the
two.

Two layers now stand between a test and the live box; do not remove either:

- **Injection discipline** (unchanged): a test that exercises persistence passes
  its own writers/paths. `auth.test.mjs`'s `engine()` helper is the pattern —
  every engine is built through it and stubs persistence by default.
- **The sandbox** (the layer under it): `stateHome()` in `src/shared/paths.mjs`
  honors `MANTA_STATE_HOME`, and both runners point it at a throwaway dir —
  `node --import ./scripts/testSandbox.mjs --test …` in the `test` /
  `test:server` scripts, and `test.env` in `vitest.config.ts`. Because module-
  level `statePath(...)` constants are computed at import, the env MUST be set
  before test modules load; that's the only reason the `--import` flag (not a
  `beforeEach`) is used. Production never sets the var, so it resolves to
  `$HOME` exactly as before — this is a test seam, not a configurable state dir.

**opencode's own DB is NOT covered by `MANTA_STATE_HOME`.** DB-reader tests
(`opencodeDb`, `messageSearch`, `modelLedger`, `boxReadContext`)
must build their database with `src/server/fixtures/opencodeV2DbFixture.mjs`
(`withFixtureDb()`): a synthetic OpenCode V2 store (`session_v2`,
`session_message` with JSON `data`, copied from a real 2.0.30 server) that arms
`MANTA_OPENCODE_DB`, resets the module-cached handle, and exports
`assertNoLiveDbFallback()` — the canary that fails red if a reader would resolve
the maintainer's real `~/.local/share/opencode/opencode.db` (or `OPENCODE_DB`).
It replaced the old V1 fixture (`opencodeDbFixture`); there are no V1-schema
readers left.

Canaries fail RED if the wiring is dropped: `stateSandbox.test.mjs` (asserts
`MANTA_STATE_HOME` is set and that `auth.mjs`'s store resolved inside it) and
the equivalent case in `src/shared/paths.test.ts` for vitest. **New state files
must go through `statePath()` / `uploadRoot()` / `outboxRoot()` /
`secretsRoot()`** — a fresh `join(homedir(), STATE_DIRNAME, …)` re-opens the
hole for that store and no canary will notice.

## Custom opencode commands

Global commands (`~/.claude/commands/*.md`) are symlinked into
`~/.config/opencode/commands/` so opencode's `/command` API picks them up.
When adding a new command file: `ln -sf ~/.claude/commands/<name>.md ~/.config/opencode/commands/`
then restart `opencode-serve` for opencode to reload.

<!-- manta:knowledge:start -->
## Project rules (managed by Manta)

- Reuse existing UI components such as the chat composer and remove what doesn't fit instead of building new ones, keep the model picker defaulting to the agent's model but overridable, and deliver a real clickable mockup when one is requested. — User corrected three UI delivery choices: component re…
- When summarizing fleet projects, pass each project's routines and scheduled tasks to the summarizer as context and produce one full relevant summary with no separate scheduled-work section, special status, or fixed wording. — The user repeatedly asked for one context-complete summary instead of a s…
- Don't ask the user technical questions: the lead decides and picks the right complexity: working first, fix as things come up. Ask only product ones: what people see or can do, money, public releases, lost data, security or privacy risk, or what only they can do. — User's order, 24 Dec 2026.
<!-- manta:knowledge:end -->
