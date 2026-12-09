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

**Runtime note (the code hasn't fully caught up to this yet):** once paired,
`src/renderer/main.tsx` swaps `window.api` to `httpApi` (`/rpc` + `/events`), so
EVERY renderer data call goes over HTTP. The Electron IPC path (`src/preload/` +
`src/main/index.ts` handlers) is now vestigial for data — it carries only the
pre-pairing `authClaim`/`authPair` channels plus the OS bridges. A large
dead-surface removal is tracked in **BET-124** (docs/preload cleanup). The
redundant `src/main/{schedule,secrets,webhook,sharedConfigSync}.ts` HTTPS
clients are already deleted and the `Api` type now lives in `src/shared/api.ts`.
Treat any `src/main/*` data client or IPC handler other than pairing + OS
bridges as dead.

See `README.md` for user-facing intro and `HANDOFF.md` for the most recent
session-state snapshot.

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

**Former violation, fixed (file explorer):** `peekRemoteFile` in `httpApi.ts`
used to fall through to an RPC no-op, so clicking an absolute path in the
terminal did nothing at all. It now dispatches the `PREVIEW_PATH_EVENT` window
event, which App turns into the artifact preview overlay for that path (its own
loading / error / Download states). Keep it a real action.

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

**Origin (2026-12-04):** the Fleet request pilot shipped a "Track requests"
conversation-menu action and an enrolment dialog that no approved spec had asked
for, so tracking silently did nothing in every conversation nobody had opted in.
The user's correction: no manual tracking, every project and conversation tracked
automatically. Request tracking is now automatic on the box
(`src/server/requests/scope.mjs`, `engine.mjs` `track`).

## REQUEST TRACKING RECORDS FACTS, NEVER A WORKFLOW

Spec `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md`; code `src/server/requests/` (README there). Only the Manta, Architect and
Dev agents are built in; the rest of a team and its process belong to the user, so tracking has **no review concept, verdicts, roles
(reviewer ≠ author), fixed phases, required follow-ups or per-agent / per-round launch slots**, and no code path may read an agent's name or a
fixed list of report words. It records requests, answers and files, work (which agent, started / ended), code versions (a commit the work
left that its checkout didn't start with; none for a plan-only task) and reports an agent writes with `request_report` (free text, an
optional label in its own words). Fleet and chat show those facts and a timeline. Completion notification is not tracking's (the model uses
the notification tool). `src/server/requests/noWorkflowVocabulary.test.mjs` fails if workflow vocabulary comes back.

**Where tracking shows (2026-12-05, spec `docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md`).** Not as requests: Fleet's Projects view draws the
decisions card first (Needs you read only), then each project once as a two-column block (summary | Working now, stacked in a narrow column), Quiet last. A
request reaches the page only as AT MOST ONE plain outcome sentence per project that already has a block, folded into its summary (`fleetOutcomes.ts`: recent,
timestamped, current-revision, plain-text, not a repeat of the summary; else a fact; else nothing; link = existing `ResultActions`). It reads only a complete, current request read (`currentFleetRequests`): while loading, and after a failed, unsupported or stale read (a refresh that failed after a good one keeps its old rows in the client) nothing is drawn and no banner is added; decisions never depend on it. The browser harness `tests/requests/` (`check.mjs`, `realServer.check.mjs`, `prove.mjs`) drives the real FleetPage and ChatPanel; recipe in `docs/reviews/2026-12-05-fleet-a3-and-request-harness.md`. Chat draws no request card,
quote or tracking banner and no longer hides a job's card because a request is linked to it. The box still tracks everything; the request Details timeline and
the Retry tracking button had no place in the approved layout and are gone from the renderer. Never add a block, list or card that grows with the number of requests.

**Code versions are pinned commits (`src/server/requests/snapshots.mjs`, README there).** A new snapshot is a ref `refs/manta/snapshots/<hash>` in the source repository, no copy of the files; `prepare` makes a temporary worktree under `<snapshots root>/checkouts/` only when work needs files, and `maintain` removes it when that work is over (an ended job's chat is moved off it first); retention drops a pin 90 days after its work ended, once its request has nothing going, and never from a repository it can't open. **Older snapshot directories (receipts that name a `directory`, made before refs) are left in place on disk: there is no boot migration, marker or cleanup for them, and nothing may be added that moves, pins, removes or edits one** (`snapshots.test.mjs` and `delivery.test.mjs` pin this). Their receipts keep validating and preparing from the directory as before. They are not reclaimed automatically; a person can delete one with `git worktree remove`.

## Work-item tracker (box side, `src/server/tracker/`)

Spec `docs/superpowers/specs/2026-12-07-work-item-tracker.md` (tech review: branch `tech-review-work-item-tracker-v1`). Items, labels, an append-only event log and a launch queue live in the request store's file (schema 4, `requests/schema4.mjs`, copy-first like schema 3; `operation` takes system launches). The product knows labels (rows: name, handlers, allowed next labels, one-at-a-time flag), duties and generic events; **no label name, step order or agent name is in product code** (`noWorkflowVocabulary.test.mjs` scans `src/server/tracker` and the plugin's `tracker.ts`). The labels a project offers are the ones the agents seated in it declare (`tracker_duties: handle <label>`); what a declaration can't say (labels that may follow, the one-at-a-time flag, default handlers, the code-version rule, a label only Manta handles) is the box's setup, `~/.manta/agents/.tracker.json` (`tracker/setup.mjs`, validated on read; no file = nothing offered, nothing breaks; an invalid file is reported and leaves projects as they are). Set up at a project's first item and re-followed every pass. Tests use neutral labels.

- **One function adds a label** (`addLabel` in `engine.mjs`): label row, event and launch (`dispatch`) row commit in ONE transaction with job, session and message ids minted then. The dispatcher (`dispatchDue`) is the only thing that starts a task: it claims a row, calls the injected `launch` (agents `trackerHost.launch` → `delegate.startJob` with `premint` ids and a `tracker` ref, under the project's hidden tracker conversation, `deliverResult:false`), and a launch that names an existing task answers `ALREADY_STARTED`. A refused launch (cap, budget) goes back to `waiting` with the same ids and is retried; a launch that threw stays `claimed` and `recover()` (boot + every sweep) settles it from the job store by id. A handler's end arrives through `afterJobEnded` → `jobEnded` (idempotent).
- **A refused launch says why, once (2026-12-08).** `release()` logs `[tracker] the task for "<label>" on #N (<project>) wasn't started (attempt n, tried again in Xs): <reason>` once per row and reason (a new reason, or the same one after the launch went through, speaks again; in memory). Before this every refusal was silent: no launch of any label had ever started because the child session OpenCode created under the hidden tracker conversation **inherited its `manta.internal` metadata** (OpenCode copies the parent's metadata onto a child created without its own; given metadata replaces it wholesale, probed on the pinned binary), so the knowledge pin treated the task as an internal session, answered null, and a launch that names its project (`knowledgeProject`) is undone when its pin isn't proven. `launchDelegate` now creates every job's child with its own `metadata` (`{ manta: {} }`); do not remove it.
- **Facts, not words:** a code version is `job.endHead !== job.baseSha`; a handler that finished without closing its label holds the item; a task cut off (stalled, time limit, lost) is launched once more; the same label added the third time on one item is held; only progress events restart an item's deadline; `low` priority wakes nothing; chased twice with no progress, the item is held `stuck`. Holds are the user's questions (`held` on the item); nothing here shows them yet (Fleet and Needs you come in the second PR).
- **Callers** are bound from facts (`agents.mjs` `trackerCaller`): a dispatcher task (rights for its one item), the user's words through a led chat (`isUserAuthored` of the turn it answers), else a filer. Rights table: `tracker/rights.mjs`. Routes: `POST /api/tracker/<op>` (class 2). Tools: `docs/opencode-plugins-v2/manta/tools/tracker.ts` (V2 only).
- **Sorter and chaser** are one tool-less, ajv-validated model call per project on the background budget (`askThroughRunner(knowledgeRunner)`, class `agent-learning`); a budget refusal leaves the items due.
- **Launch hardening (review round):** `claimRow` is the authoritative claim (one transaction re-checks the row, the item and the one-at-a-time rule; its `{id, jobId}` identity is what `started` / `release` / recovery must name). A model's or git's late answer is applied only if the item has had no event since it was read (`lastSeq`), and clears only the due marker it consumed. The launch (`trackerLaunch`) places a project with no open workspace in the agents' hidden workspace, anchors the trust-off approval card in the project's own open chat (`approvalSessionID`; the parent stays hidden; no open chat → the item waits on the user), and asks the background budget first for work no person is behind (`background`: filer not the user, no request linked; a handoff naming an item with `item` links it, never part of the launch); its real usage is booked at the end. A seat is a project's own seat file (`readSeatFile`). Code versions: worktree head off its base, or the first commit of a folder that had none (`startedBare`), by a one-at-a-time label's handler only; shipping uses Fleet's `branchState`.
- **Round 2:** the launch passes delegate's `admit` hook, so after an approval a dropped item or a closed label round admits no task (`stillWanted`); the approval chat is one of the project's own (its folder is verified). A handler's episode (label + round) is checked inside the transaction, and a code version for an episode whose handler already reported adds the rule's next label once. A label only Manta handles: auto/tell post a question under a minted message id into the project's led chat (the turn that answers it may close that label, as that item's handler); ask/never/no chat hold the item, and the user's answer closes the label. Shipping needs the RECORDED commit in the verified default branch (`origin/HEAD`, or the only local main/master): ancestor, or squash-equivalent (`squashLanded`, exported). The admission class (`background`) is kept on the launch row. A project's first item seats the setup's default handlers through the seat-add (never one under `seats/.removed`).
- **`tracker_duties`** (agent.md, ≤200 characters: `sort`, `chase`, `handle <label name>`) is what an agent can take; a project's `duty` rows decide who does it. An agent that declares nothing is read from its description: a label the box's setup names, written there as a phrase, counts as `handle <label>` (never `sort` / `chase`: prose says nothing about those).
- **PR2 (the screens and the chat pieces).** Fleet reads the tracker through `trackerEngine.fleetView()` (counts per project, the item a running task is for, every question it holds for the user): `fleetTasks` adds `FleetProject.items` / `FleetTask.item`, `needsYou` adds `itemWaits` (counted in `count`), `profile` adds `tracker` (`trackerEngine.agentLine`, project NAMES); a store that can't be read leaves all of it out (never a zero). `src/shared/fleetProjects.mjs` is the one builder: a project with an item in progress is a section, one with only items to do a Quiet line, an item waiting on the user a decision (card says "waiting for your OK"); `src/renderer/agents/trackerView.ts` holds every sentence (the words label / duty / workflow / category / config are never drawn). Needs you's one action is the existing Open conversation: `agents:open-project-chat` opens the most recently ACTIVE chat Manta leads (the session's own last update, across every workspace's windows; only chats of the project when it is known), else a new one (in the project's folder; for an unplaced item in the box's home folder). A question the screen words itself (no-handler, label-repeat, no-next-label, stuck, no-project, duty-conflict) is sent with an empty `text`.
- **The user changes who does what in chat: `tracker_duty`** (`engine.duty`, caller `you` only): sorting, chasing or one label's handler, for ONE project, to an agent seated there or back to Manta (sort / chase only); it never seats anyone and a pass that follows the team leaves a duty row alone (it drops one only when its agent leaves the project).
- **One-line notes for Manta** (`tracker_note`, created idempotently beside the other later request-store tables): the duty read-back at a project's first use, a conflict (two agents can both sort / chase and nobody chose), a leaver's duties going back to Manta, an item with no project. `GET /api/tracker/notes?sessionID=` hands each over once, to a chat Manta leads (`trackerHost.notesFor`); the plugin (`lib/lead.ts`) asks once per reply (a reply is told apart by the count of the user's messages with text; every model request of that reply carries what it got, the next reply asks again and hears nothing) and appends the block after the lead brief. A conflict or an unplaced item nobody was told about within a day becomes a Needs you entry (`duty-conflict`, `no-project`: the item is held; placing it clears just that hold). Items nobody can take are each held, but Needs you asks once per project and marker.
- **Edge fixes from the PR1 final check:** "landed" needs the remote's verified default branch (a repository WITH a remote and no verifiable `origin/HEAD` is "not landed yet", never the local `main`); an answer to a hold clears a Manta-only label only when the hold was about that label's round; a dropped item whose handler is finishing still settles its dispatch and books usage (the code version stays a fact, no next step is added to a closed item).
- **Routines:** a report ends with "Filed in the tracker: #12 title; …" for the items its run filed (`itemsOfRun`); the routine guidance keeps open-issue lists out of memory.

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

The preload bundle is built once at dev-server start; renderer HMR alone won't
pick up new `window.api` methods. If you add an IPC channel and don't see it
on `window.api`, you didn't restart.

**BET-559 retired the mobile/web client and its bundle/publish pipeline.**
The box no longer serves a web/PWA bundle, `src/server/index.mjs` no longer
has a `PUBLIC_DIR`, and `build:mobile` / `mobile-bundle-deploy.yml` /
self-update's bundle fetch are gone. The renderer (`src/renderer/`) is the
desktop Electron app only; the native iOS client is `mobile/native`. The text
below is the historical record of the retired bundle model.

- **On a feature branch: just edit the source** (`ChatPanel.tsx`, `mobile.css`,
  `src/renderer/**`, the service worker under `src/renderer/public/`). Do NOT
  run `build:mobile` and commit `mobile/www/` — it's ignored, and committing it
  is what used to make every two in-flight PRs conflict on the content-hashed
  filenames + `index.html`'s `<script src>` (BET-118). If you want to preview on
  a device before merge, `npm run build:mobile` locally and test — the output is
  ignored, so nothing to un-stage.
- **On merge to main: CI builds the bundle and publishes it as a release
  ARTIFACT — it is NOT committed to git.** `.github/workflows/mobile-bundle-deploy.yml`
  runs `build:mobile` on every push to `main` and uploads the result to the prod
  release host as `releases/mobile-<gitsha>.tar.gz` + a `releases/mobile-latest.txt`
  manifest (git sha + filename + sha256), scp'd over SSH with the same
  `PROD_SSH_KEY` repo secret as `website-deploy.yml` (GitHub-hosted
  `ubuntu-latest`). **No auto-PR, no commit to main, no
  loop-guard** — the old `build-mobile-bundle.yml` (which committed the bundle
  back through an auto-merged `chore(mobile): rebuild …` PR) was deleted because
  committing generated bytes on every merge meant PR churn + CI minutes + build
  artifacts in source history.
  - **Two consumers fetch the bundle instead of relying on a git commit:**
    - *Fresh install* (`scripts/install.sh`) already builds its own bundle via
      `scripts/release/pack.mjs` (`npm run build:mobile`) inside the release
      tarball — UNAFFECTED by this change.
    - *Ongoing self-update* (`scripts/self-update.sh`) downloads + sha256-verifies
      + extracts `mobile-latest.txt`'s tarball AFTER `git reset --hard origin/main`
      (which now leaves NO `mobile/www/` since it's gitignored). The fetch is
      NON-FATAL: if the release host is unreachable the box keeps its existing
      `mobile/www/` and the server still runs. `MANTA_RELEASE_HOST` overrides the
      host (default `https://mantaui.com`), same knob as install.sh.
  - **Deploy stays "pull + restart, no Vite build on the box"** — the box never
    runs `build:mobile`; it only downloads a prebuilt tarball. The workflow
    serializes via a concurrency group so two quick merges don't race, and
    verifies the published bundle is live + sha-matches before going green.

Symptom if the bundle is stale on a device: the desktop Electron app shows your
changes (it runs Vite live), but the phone PWA looks unchanged. On main this
means the `mobile-bundle-deploy` workflow hasn't finished (or failed), OR the
box's `self-update.sh` hasn't run since the publish — check the workflow run and
`curl https://mantaui.com/releases/mobile-latest.txt` (its `git_sha` should match
main's HEAD).
**No server restart is needed** — manta-server reads the static files per-request
and sends `no-store` on `index.html` (so the next PWA launch / hard-refresh
pulls the new content-hashed JS/CSS automatically). The service worker does NO
asset caching (`mobile/www/sw.js`), so it isn't the culprit. To see changes
on-device: force-quit + reopen the iOS PWA (or hard-refresh the browser).
Desktop is unaffected by this — only the mobile/web client serves from
`mobile/www/`.

**CI runs on fresh GitHub-hosted runners — free + unlimited, and in parallel.**
MantaUI is a **PUBLIC** repo, so GitHub-hosted standard runner minutes are free
and effectively unlimited, with **20 concurrent jobs**. On 2026-08-01 the repo
dropped its last self-hosted runner (`manta-dev-runner`, the old single dev-box
runner that serialized every job into one queue) and moved **every** workflow to
`ubuntu-latest` (or `macos-15` / `windows-latest` where needed). Before the
2026-07-27 pass a PR cost **13.2 minutes of exclusive runner time** across six
jobs in three workflow files, four of them repeating the same checkout and
`npm ci`; the one-runner queue that motivated that cost discipline is gone.

Two non-minute caveats that still matter on a free public repo: **artifact +
GitHub Packages storage is 500 MB (GitHub Free) and shared** — keep artifact
retention short (e.g. 7d, not 90d) and prune old releases, because the
`server-tarball`, `windows-desktop`, and `macos-install-smoke` jobs upload large
artifacts — and Actions **cache** is 10 GB/repo. Minutes themselves aren't a
budget.

Everything lives in `.github/workflows/ci.yml` as **two** jobs:

| Job | Required? | What |
|---|---|---|
| `typecheck-test` | **yes — the only one** | `npm run typecheck`, `npm test`, gitleaks secret scan, conditional dependency audit, advisory duplication sticky comment |
| `duplication-gate` | no | strict jscpd gate; de-required 2026-07-02 (flaky at token boundaries) but still goes red as a signal |

(The `E2E Smoke Test` job — Electron + Xvfb smoke under `xvfb-run -a` — was
removed from `ci.yml`: it was flakier than the deterministic gates. Its script
`scripts/check-e2e-smoke.sh` and `tests/e2e/**` stay in the repo, runnable
locally.)

The GATE-2 tamper-proof property still holds: `typecheck-test` runs on fresh,
ephemeral GitHub-hosted runners (arguably *more* isolated than the maintainer's
long-lived dev box), so the PM's `gh pr checks` check is still independent of
whatever an implementer agent claims locally. Job names are unchanged, so
`required-checks.json` and the `main` ruleset are untouched.

What changed (mirrors tenanture TEN-618): `security-gates.yml` and
`anti-spaghetti.yml` were deleted and their steps moved into `typecheck-test` —
same detectors, same blocking semantics, three fewer runner slots. `node_modules`
is cached on the lockfile hash and Playwright browsers on the same key, so
`npm ci` and the browser download run only when the lockfile actually moves;
that was the bulk of the waste. With jobs parallel, splitting a job out no longer
queues other PRs — only keep a step a step when the logic is co-located.

**`macos-install-smoke.yml`** (GitHub-hosted `macos-15`, Apple Silicon) installs
the box END-TO-END the way a user does (`curl mantaui.com/install.sh | bash`) and asserts the macOS-only path
actually works: LaunchAgents load and stay alive, manta-server + opencode answer
on loopback, the tail prints a 6-digit pairing code, no `systemctl` advice is
ever printed (BET-277), `manta pair` mints a fresh code, `/auth/claim` exchanges
it for a real box token, that token drives a tmux RPC (which catches the launchd
PATH trap — launchd agents do NOT inherit a login-shell PATH, so a Homebrew-only
`tmux` is invisible to the server), and a re-install preserves the box identity.
Triggers: manual, weekly cron, and PRs that touch `scripts/install*.{sh,mjs}` /
`scripts/launchd/**` (those run the BRANCH copy of the script, deployed from the
PR's own commit — install.sh resets `$MANTA_HOME` to `origin/main`, so without
that a PR's server/plist changes would never be the ones under test). Gateway
registration is stubbed to a dead loopback port for the INSTALLER, but the
server re-registers itself on boot, so each run still leaves one throwaway
`<box_id>.boxes.mantaui.com` A record on the prod zone.

**Two environment traps this workflow found, both of which made a macOS box
look installed-and-paired while being unusable.** Neither is reachable from a
unit test; if you touch service definitions or tmux invocation, keep them in
mind:

- **A service gets no PATH.** launchd hands an agent
  `/usr/bin:/bin:/usr/sbin:/sbin`; it does NOT inherit a login shell's PATH.
  macOS ships no tmux, so tmux is always a Homebrew binary and was invisible to
  manta-server — `tmux:new-session` 500'd with ENOENT while `listProjects`
  swallowed the error and reported an empty box. Both plists now carry a PATH
  rendered by `launchd_agent_path` in install.sh.
- **A service gets no LOCALE, and tmux mangles its own output without one.**
  Under a non-UTF-8 locale tmux sanitises "unprintable" bytes in `-F` output,
  so the TAB field separator `src/server/tmux.mjs` relies on came back as `_`:
  `list-sessions` reported the session name as `<name>_<attachedFlag>` and every
  window line then failed to match a session and was silently dropped. Fixed at
  the single tmux spawn point (`tmuxSpawnEnv`) rather than in a plist/unit, so
  it holds under launchd, systemd, the nohup fallback and any hand-rolled
  supervisor. **Linux was latently exposed too** — the systemd unit declares no
  locale either; it only escaped because the box runs tmux 3.4.
- **Windows SSH auth fails for non-Unix reasons.** The OpenSSH Agent service is
  disabled by default on Windows 10/11, and PuTTYgen writes `.ppk` keys OpenSSH
  cannot read. Both surface as a generic `Permission denied (publickey)` over SSH
  with no hint of the real cause — a Windows user with an unconfigured agent or a
  PuTTY-only key sees the preflight's auth-failed step and nothing more. The
  installer's preflight now runs two LOCAL probes (`windows-agent` via `ssh-add -l`,
  `key-format` via the `~/.ssh/id_*` file header) on `process.platform === 'win32'`
  and surfaces a structured failure with the Windows-specific fix, but only when
  auth already failed — a working Windows setup (unencrypted OpenSSH key, or a key
  the agent already holds) must not be blocked by a stray `.ppk` file sitting
  unused in `~/.ssh`. See `src/main/installer/preflight.ts` (BET-362).

**`main` is governed by ONE system: the ruleset** (Settings → Rules → Rulesets →
"main"). The legacy per-branch protection rule was deleted 2026-07-27 because
GitHub enforces the UNION of both, so having two overlapping configs meant an
edit in one screen silently did nothing — exactly what happened while shrinking
the required checks. The ruleset also carries the guarantees the classic rule
did not (no deletion, no force-push, PR required) and, unlike classic
protection, is readable through the API with an ordinary token, so the sync rule
below can actually be verified. Do not re-add a classic branch protection rule.

Two rules that are load-bearing, not stylistic:

- **The dependency audit runs on a PR only when that PR changes
  `package.json`/`package-lock.json`.** Its result depends on the dependency
  set, not on the PR's code, so auditing every PR re-measures `main` — and the
  day a new upstream advisory lands, every open PR goes red at once through no
  fault of its own. `dep-audit-nightly.yml` covers `main` daily instead, so an
  advisory surfaces as one red run and one fix issue. tenanture hit the mass-red
  failure five times (TEN-574/585/588/589/606) before splitting it this way.
- **`required-checks.json` must stay in sync with the `main` branch ruleset's
  required contexts.** They are two separate places (one in git, one in GitHub
  config). Requiring a context no job produces blocks every PR forever, so when
  changing job names update the ruleset FIRST, then merge the workflow change.

The ruleset itself is deliberately **not strict** (branches need not be up to
date with `main` before merging). Do not turn that on: with several agent PRs in
flight it forces every merge to invalidate every other PR, which is O(N²) rebase
+ re-review + re-run churn. tenanture enabled it (TEN-386) and had to undo it
(TEN-617).

Git-synced (since 2026-05-16). Single source of truth:
`git@github.com:antoinedc/MantaUI.git` (public). Both the remote dev box
(`dev@157.90.224.92:/home/dev/projects/better-ui`) and the Mac are clones
tracking `origin/main`. **No more rsync** — push from whichever side you
worked on, `git pull` on the other before starting. Commit as you go;
`git log` is the cross-session audit trail.

## Keybindings

Window-scoped, in `App.tsx`. xterm-internal handlers (⌘C/V/F/K) live in
`Terminal.tsx` and only fire when the terminal has focus.

| Shortcut    | Action                                       |
| ----------- | -------------------------------------------- |
| ⌘N          | New project (workspace)                      |
| ⌘T          | New session in active project                |
| ⌘1..9       | Jump to nth (project, window) in sidebar     |
| ⌥⌘↑ / ⌥⌘↓ | Step prev/next session, wraps both ends     |
| ⌘I          | Toggle the Artifacts panel (chat pane active only) |
| ⌘,          | Open Settings                                |
| ⇧⌘M         | Voice (chat composer): tap toggles recording on/off, hold is push-to-talk |
| ⌘B          | Hide / show the left sidebar (app-wide, persisted) |
| ⌘E          | Toggle the file Explorer (chat session); opening it always shows the tree |
| ⇧⌘E / ⌥⌘E   | Explorer open: expand ↔ restore / toggle its tree |
| ⌘P          | Focus inside the Explorer: quick open |

The Explorer's full keyboard table (viewer, tree, quick open, divider, Esc
precedence) is the "Keyboard" section of
`docs/superpowers/specs/2026-11-02-file-explorer.md`; ⌥⌘E on a pane too narrow
for the tree refuses with a toast (`TREE_TOO_NARROW_REASON`).

The voice row is a capture-phase handler in `src/renderer/hooks/useVoice.ts`,
not a window-scoped `App.tsx` one; while a take is active, `Enter` stops +
sends, `Space` pauses/resumes (only when the composer textarea isn't focused),
and `Esc` discards. The old no-shift binding was retired — it collided with the
terminal's carriage return and sat on Wispr Flow's conflict list.

Flat order for ⌘1..9 / ⌥⌘ navigation comes from `flatSessions(projects)` —
the sidebar's top-down (project, window) tuple list. Don't reorder it without
checking the keybind handler.

## File transfer

All file transfer is over HTTP to manta-server — no SSH, no scp, no ControlMaster.
The server IS the box, so every operation is a direct `POST`/`GET` to
`<serverUrl>/api/*` with `Authorization: Bearer <boxToken>`.

**Drag in (upload).** Drop a file on the active terminal → `POST
<serverUrl>/api/upload?session=<name>` streams the bytes straight to
`~/.manta-uploads/<session>/<batch>/<file>` on the box. `webUtils.getPathForFile(file)`
in the preload extracts the local path (Electron 31+ removed `File.path`, so the
renderer can't read it directly). A window-level dragover/drop swallow in
`App.tsx` keeps missed drops from navigating the renderer to `file://`. The
absolute remote path is written into the PTY for claude to read.

**Click out (peek).** xterm `LinkProvider` for absolute paths + an explicit
click handler on `WebLinksAddon`. A terminal path click → `peekRemoteFile` →
the `PREVIEW_PATH_EVENT` window event → App opens the artifact preview overlay,
which reads the file with `GET <serverUrl>/api/peek?path=<abs>` (Bearer header).
Chat transcripts open paths in the Explorer instead (see "File explorer").
URL click → `shell.openExternal`. **Don't rely on WebLinksAddon's default** — its
`window.open` path gets denied by `setWindowOpenHandler` in `main/index.ts`, so
URLs silently no-op.

**Hourly cleanup** of `~/.manta-uploads/`: `find -mindepth 2 -maxdepth 2 -type d
-mmin +N -exec rm -rf {} +` deletes per-batch `<ts>` directories, then prunes
empty session dirs. Threshold is `uploadCleanupHours` in config (default 1,
`0` disables). Sweep runs once at app load + every hour after; worst-case
staleness ≈ `uploadCleanupHours + 1h`.

**Agent → laptop push (outbox / download).** The reverse of drag-in: the remote
AI sends a file via the `send_file` tool, which manta-server copies into
`~/.manta-outbox/<sessionID>/` (the workspace-linked artifact mailbox; the AI
keeps its working copy). MantaUI detects it and can pull it to the Mac's
Downloads folder via `GET <serverUrl>/api/download?path=<relative>`.
Detection is a 3s **outbox poller** (`pollOutboxOnce` → `GET /api/outbox?session=<name>`
→ JSON listing) / the server-side `startOutboxPoller`, mirroring the screenshot
Desktop watcher's philosophy (cheap periodic check, push a toast). The outbox is
a **durable, TTL'd artifact store**, NOT a one-shot mailbox: files are
**not deleted on download** (both `/api/download` and the artifacts panel's
`/api/peek` leave the source in place), they're workspace-linked (the subdir is
the opencode session id, so each artifacts panel shows only its conversation's
files), and a server sweep (`expireArtifacts`, every 5 min) removes them once
their TTL elapses (default 7 days). The poller keeps a `seenOutboxPaths` set
(cleared on host change) reconciled against the live listing each tick so a
require-confirm toast the user hasn't answered isn't re-offered every 3s.

- **Only requested files are announced, and only once (2026-09-30).** A pushed
  file toasts ONLY when `send_file` was called with `notify: true`, which the
  tool reserves for files the user explicitly asked for; everything else lands
  silently in the Artifacts panel. The announcement is recorded as
  `announcedAt` in the file's `.manta.json` sidecar, so a server restart (which
  empties the scanner's in-memory seen-set) never re-toasts the mailbox. Before
  this, every restart re-announced every file from the last 7 days — during the
  Sep 28-29 watchdog-restart storm that meant the same week-old report popping
  up dozens of times. Files with no sidecar flag (older pushes, a bare `cp`
  into the outbox) are never announced.
- **Trust flag `allowAgentPush`** (AppConfig, default OFF, Settings UI). ON =
  download immediately + informational toast ("↓ name · saved to Downloads ·
  Reveal"). OFF = a confirm toast ("AI sent you a file · Save / ×"); the
  renderer's `saveAgentFile` calls `agentPullFile` on Save. Mirrors
  `chatAutoAllow`'s shape but is a SEPARATE flag — writing to Downloads is a
  different trust boundary than auto-allowing tool runs.
- **`downloadsDir`** (AppConfig) overrides the destination; empty →
  `app.getPath("downloads")`. Resolved in `resolveDownloadsDir()`.
- **Toast** is a single global instance like the screenshot toast:
  `agentFileToast` in the store, App.tsx owns the one `onAgentFileReady`
  listener, the active ChatPanel renders it. De-dupe on collision via
  `uniqueLocalPath` (`report.pdf` → `report (1).pdf`).
- **`/api/peek` and `/api/download` share ONE file-access policy
  (`src/server/filePath.mjs`, file explorer).** Both call `openPath`: expand
  `~`, `realpath` the path (so `..` and symlinks resolve to their real
  target), then `open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` and check
  that the opened file is a regular file with the same dev/ino that was vetted
  (a swap between check and open is `changed`). The bytes stream from that
  handle. Failures are `{ error, reason }` with a safe literal (class-1 500
  contract): `missing` 404, `not-file` 404, `permission` 403, `changed` / `unavailable` 503. An empty or relative path is 400 (these
  routes take absolute or `~` paths only; relative ones are resolved by
  `fs:resolve-paths` first). The `fs:*` channels use the same helper.
- **There is NO home boundary on file access (2026-11-03 explorer follow-up
  §7a; BET-1195 history).** The client is authenticated as the box user, so any
  absolute path that user can read is allowed on `/api/peek`, `/api/download`
  and the `fs:*` channels; the OS file permissions are the real limit (an
  unreadable path is `permission` / 403). Display and download must keep
  agreeing — an outbox-only or home-only guard on one of them is what made a
  file the transcript DISPLAYED fail to SAVE (the download 403'd, the desktop
  bridge returned `""`, and the renderer threw a bare "download failed").
  `media_show` (`media.mjs`) keeps its own home rule; it is a separate surface.
- **Every download REPORTS ITSELF (BET-1198) — `saveToDownloads` in
  `src/renderer/downloadFeedback.ts` is the one non-toast call site.** The
  inline-media hover/preview Download and the artifacts row were previously
  fire-and-forget: a success showed nothing and a failure showed only an
  "Uncaught (in promise)" in devtools, so the two were indistinguishable from a
  dead button — a WORKING save was reported as broken more than once. Rules:
  desktop success → a confirmation toast naming the **full destination folder**
  (`Saved dog.mp4 to /Users/x/Downloads`) + Reveal; mobile/web (`agentPullFile`
  returns `""`) → silent ON PURPOSE, the browser owns that chrome; failure → an
  error toast saying the file is still on the server. The agent-file toast keeps
  its own Save→Reveal lifecycle but shares the copy via `savedToastMessage`.
  Name the folder, never just "Downloads": `downloadsDir` makes that ambiguous.
- **The AI sends files via the `send_file` tool** (`docs/opencode-tools/send-file.ts`,
  a manta-native opencode tool like `serve_page`). It POSTs the file path + its
  `context.sessionID` to `POST /api/outbox/push`, which copies the file into
  `~/.manta-outbox/<sessionID>/` (workspace-linked) and hands it a TTL (default
  7 days, or `ttlHours:0` for never). The installed V2 plugin and the standalone
  V1 registrar share the implementation; see `docs/opencode-tools/INSTALL.md`
  for the standalone copy layout. The legacy `/send-file` markdown command
  (`docs/opencode-commands/send-file.md`) still works for a bare `cp` to the
  root, but that path is NOT workspace-linked.
- **Mobile** has no Mac Downloads folder (the server IS the box). A server-side
  outbox poller (`src/server/outbox.mjs`, `startOutboxPoller` wired in
  `index.mjs`) `readdir`s `~/.manta-outbox/` locally every 3s and publishes
  `{kind:"agentFile"}` bus events; the httpApi shim's `onAgentFileReady`
  subscribes to that kind. Every detection is a CONFIRM toast (`autoPulled:false`)
  — there's no silent disk write to a phone/browser. Tapping Save calls
  `agentPullFile`, which triggers a browser download via `GET /api/download`
  (`src/server/index.mjs`, path-traversal-guarded to `~/.manta-outbox/`). The
  download is **non-destructive** — the source stays until the TTL sweep
  reclaims it. The mobile `agentPullFile`
  returns `""` (no OS path to reveal) so the toast dismisses instead of showing
  a dead "Reveal" button; `revealInFolder` is a no-op. `MobileApp.tsx` wires the
  `onAgentFileReady` listener (mirror of `App.tsx`). Pure scan logic
  (`createOutboxScanner`, `listOutbox`) is tested in `src/server/outbox.test.mjs`.

## File explorer (clickable paths + in-app viewer)

Chat sessions turn file paths the box confirms into links; a click opens the
file in a per-session **Explorer** panel (read-only CodeMirror viewer, rendered
Markdown, images/video, optional tree, quick open, expand). Design sources:
`docs/superpowers/specs/2026-11-02-file-explorer.md` (behaviour),
`docs/screens/explorer/contract.md` (exact primitives/classes/constants),
`docs/screens/explorer/mockup.html` (wins on looks),
`docs/screens/explorer/conformance.md` (deliberate differences).

- **Server.** `src/server/filePath.mjs` is the one file-access policy (see
  `/api/peek`, above); `src/server/files.mjs` serves `fs:resolve-paths`,
  `fs:list` and `fs:git-status` (wire types in `src/shared/fsTypes.ts`). Quick
  open reuses `opencode:find-files`. Expected refusals are RETURNED as
  `{ok:false, reason}`, never thrown.
- **Links (renderer).** `pathLinks.ts` (pure detection), `usePathResolution.ts`
  (batched, cached, invalidated by file-changing tools and `resync`), `FileLink`
  in `Linkified.tsx` (the one anchor for a confirmed path; unconfirmed paths stay
  plain text), the remark plugin + `fileContext` in `MarkdownBody.tsx`, and the
  `argPath` slot on `ToolCard`. Ownership is captured at render time as
  `{sessionId, cwd}`; clicks fire `EXPLORER_OPEN_EVENT`.
- **Panel.** `src/renderer/explorer/`: `ExplorerPanel.tsx` (shell, top bar, rail),
  `ExplorerTree.tsx` (headless-tree), `ExplorerViewer.tsx` + `CodeViewer.tsx`
  (CodeMirror 6, colours from the transcript's prism themes via
  `prismHighlight.ts`), `ExplorerQuickOpen.tsx`, `MediaBody.tsx`, `filePeek.ts`
  (authenticated reads + size/binary guards), `layout.ts` (constants),
  `explorerStore.ts` (state).
- **Layout state.** Per session: `manta:explorer:<sessionId>` =
  `{open, ratio, treeOpen, treeWidth}` in localStorage (debounced); the open
  file, tree root, history and Expanded flag are in memory. The right slot holds
  EITHER the Explorer or Artifacts: `setRightPanel(sessionId, "explorer" |
  "artifacts" | "none")` is its only writer — every opener (toggles, ⌘E / ⌘I,
  path clicks, `manta-open-review`) goes through it. Split via
  `react-resizable-panels` v4; a content width under 680 px shows the Explorer
  Expanded.
- **Sidebar button + window corners.** ⌘B hides the sidebar
  (`manta:sidebarHidden`). There is no floating control: the button
  (`SidebarToggleButton`) sits in the sidebar's Workspace header left of search,
  and while the sidebar is hidden `<SidebarRevealButton/>` is the first control of
  the top-left pane header (session header, terminal titlebar, Routines; the
  Explorer top bar in Expanded). Exactly one element owns each window corner:
  App sets `--tl-inset-x` / `--banner-inset-x` / `--pane-inset-x` /
  `--pane-inset-top` (`cornerInsetVars` in `explorer/layout.ts`; the old
  `--sidebar-hidden-inset` is gone) — the top banner reads `--banner-inset-x`, pane
  headers read `--pane-inset-x`. On Windows exactly one header per column stack
  reserves `--titlebar-inset-right`. Full rules: `docs/screens/explorer/contract.md`
  (§Window-corner variables); `tests/visual/window-controls.visual.ts` guards that
  nothing sits under the OS controls.
- **Explorer slide.** The visible chat keeps a collapsible Explorer panel
  (collapsed = closed) that slides on a `flex-grow` transition while
  `data-animating` is on the split (programmatic open / close / Expanded only,
  never a drag); its content holds a fixed width during the slide and unmounts
  after a close. `Segmented`'s active highlight is one `layoutId` pill.
- **SlidePanel.** Fleet's Details slides on the same timing through `SlidePanel.tsx` (a width transition on `--motion-base` / `--ease-out`, `.manta-slide-panel` in `index.css` beside the Explorer's `data-animating` rule; no motion under reduced-motion; content held, `inert`, until the slide ends). Use it for any right-hand panel outside a resizable split; don't hand-roll another slide.
- **Demo seam.** The `explorer` demo state (`?demo&desktop&state=explorer`) serves
  a "manta" workspace (`api/demoExplorer.ts`) over a pretend filesystem
  (`api/demoExplorerFs.ts`, names/sizes equal to the mockup's); the viewer's file
  reads go through `setPeekFetch` in `explorer/filePeek.ts`, which demo mode
  points at the fixture. The `explorer-*` visual rows reach their states by
  clicking real path links. The mockup is drawn dark, so those rows set the
  mockup's theme from the capture's colour scheme; `VISUAL_COLOR_SCHEME=dark
  npm run visual:compare -- <id>` reviews the dark pairing (default light).

## Mobile / web client (`src/server/`) — BET-559: web client retired

Node HTTP+WS server that runs **on the Linux box** (no SSH hop). BET-559
retired the web/PWA client that used to be served from `mobile/www/` (the
React renderer built by `npm run build:mobile`) — the box no longer serves a
web client. The native iOS client lives in `mobile/native` (Swift). The
renderer (`src/renderer/`) is the DESKTOP Electron app only.

**Server modules:**
- `tmux.mjs` — tmux list/CRUD/config (pure, testable; `parseSessions` is
  exported for tests)
- `pty.mjs` — node-pty spawn registry keyed by projectName. `spawnRawPty`
  used by the `/pty` WS path; `spawn` used by the RPC `pty:spawn` channel
- `opencode.mjs` — opencode HTTP proxy to `127.0.0.1:4096` (no SSH layer).
  `subscribeEvents` reconnects silently with 1.5s backoff
- `events.mjs` — in-process `createBus()` + `GET /events` SSE endpoint
- `rpc.mjs` — `POST /rpc/<channel>` dispatch; `buildHandlers({tmux,oc,pty,bus,local})`
  maps all `window.api` channels
- `local.mjs` — git worktrees, fs listing, JSON-file-backed config
  (`~/.manta/config.json`). Desktop-only concepts (Mac clipboard, mosh,
  scp peek) are documented no-ops
- `status.mjs` — ports `src/main/status.ts` activity poller; same BUSY_RE /
  subagent regexes, runs locally, publishes `WindowStatus[]` batches on bus

**`window.api` shim** (`src/renderer/api/httpApi.ts`): implements the full
`Api` contract over `/rpc` + `/events`. Installed in `main.tsx` only when
`window.api` is absent (Electron preload not loaded). Server base read from
`localStorage["manta_server"]`.

**Trust mode (chatAutoAllow)**: the opencode pump in `index.mjs` reads
`configGet()` per `permission.asked` event and auto-replies "always" when
enabled — mirrors `src/main/index.ts` opencodeBusLoop. Config file is
`~/.manta/config.json`; atomic writes (temp-rename pattern).

**Auth (M1, live since 2026-07-02).** manta-server enforces
`Authorization: Bearer <box_token>` on EVERY data route (`/rpc`, `/events`,
`/pty`, `/api/*`, `/push/*`) — `src/server/auth.mjs`, gate wired in
`index.mjs`. Only `/auth/pair` (loopback-only mint), `/auth/claim`, and
`/hook/<token>` are exempt. Token store: `~/.manta/auth.json` (0600).
Devices pair via a 6-digit one-time code (`curl -s -X POST -H 'X-Manta-Pair: 1'
http://127.0.0.1:8787/auth/pair` ON the box, then enter the code in the
device's pairing screen); rollout runbook in `docs/auth-enforcement-rollout.md`.
Escape hatch: `MANTA_AUTH_DISABLED=1` (temporary only). **GOTCHA — the
MantaUI-native opencode tools (`docs/opencode-tools/*.ts`) must send this Bearer
header too**: each tool's `boxToken()` reads `~/.manta/auth.json` directly
(same box, same user) per call. When the gate first shipped the tools had no
auth plumbing and EVERY tool call failed "unauthorized" — if you add a new MantaUI
tool, copy the `boxToken()`/`authHeaders()` helpers, or it will 401.
Browsers can't set headers on WS/EventSource, so `/events` + `/pty` (ONLY)
also accept `?token=`. Default bind `127.0.0.1:8787`. Internet access is a
**named Cloudflare tunnel on QUIC**, run by **systemd --user** on the box
(`dev@157.90.224.92`), surviving reboots via `loginctl enable-linger dev`:

- `~/.config/systemd/user/manta-server.service` → `node src/server/index.mjs`
  (`MANTA_MOBILE_HOST=127.0.0.1`, port 8787).
- `~/.config/systemd/user/manta-tunnel.service` (`Requires=manta-server`) →
  `cloudflared tunnel --config ~/.cloudflared/config.yml run manta`.
- Permanent URL: **https://app.mantaui.com** (named tunnel
  `6cdca2ea-…`, zone `mantaui.com`). Stable across restarts — the iOS
  PWA install stays valid.
- Manage: `systemctl --user {status,restart} manta-tunnel manta-server`;
  logs `journalctl --user -u manta-tunnel`.

**QUIC, not http2.** The old `--protocol http2` quick-tunnel buffered SSE
(`/events` connected but streamed zero bytes → UI never updated). The
named tunnel uses `protocol: quic` in `~/.cloudflared/config.yml`, which
streams SSE correctly (verified 2026-05-17, cloudflared 2026.5.0). The
earlier "QUIC fails on this box" note was stale and is retired — do not
reintroduce `--protocol http2`.

**WS protocol** (`/pty?session=NAME&window=N&cols=&rows=`): unchanged.
Client→server: `{type:"data",data}` or `{type:"resize",cols,rows}`.
Server→client: raw PTY bytes.

**Upload endpoint** (`POST /api/upload?session=NAME`): unchanged layout
(`~/.manta-uploads/<session>/<batch>/<file>`).

**Capacitor wrapper** (`mobile/`): Android APK + iOS scaffold. `npm run apk`
in `mobile/` builds the debug APK. `mobile/sync-web.sh` runs `build:mobile`
to refresh `mobile/www/`.

**Mobile-native shell (RETIRED — BET-559):** the React drill-down shell
previously in `src/renderer/mobile/` (`SessionListScreen` →
`SessionScreen`, `MobileApp.tsx`) is gone. BET-559 retired the web/PWA
client it belonged to; neither `src/renderer/mobile/` nor the `.mobile`-
scoped `mobile/mobile.css` exists any more, and `main.tsx` renders `<App/>`
only. The native iOS client lives in `mobile/native` (Swift).

**Reshaping shared components for mobile (RETIRED — BET-559):** the
`.mobile`-scoped CSS approach and the `manta-*` hook classes below applied
to the web/PWA client that BET-559 retired and the `src/renderer/mobile/`
shell it rendered — `mobile/mobile.css` no longer exists. BET-578 stripped
the inert `manta-*` hooks this guidance used to recommend as precedent
(`manta-session-toolbar`, `manta-stale-full`/`-min`, `manta-ctx-track`,
`manta-session-branch`); do not reintroduce `manta-*` classes as mobile CSS
hooks (see the "Mobile CSS hook-class contract — RETIRED" section).

## Desktop transport (HTTP-only)

The desktop Electron app no longer uses SSH to reach the box. Everything goes
over direct HTTPS to manta-server, authenticated with a `boxToken` obtained during
the pairing flow. No tunnels, no ControlMaster, no mosh.

**Pairing → credentials:**
1. User installs MantaUI on Mac, opens the app → full-screen onboarding modal.
2. Enters the 6-digit pairing code (from `manta-pair` on the box or the
   self-install script output).
3. Desktop POSTs `<serverUrl>/auth/claim { code }` → server validates, returns
   `{ boxId, boxToken }`. Desktop persists `{ serverUrl, boxId, boxToken }` to
   `config.json` (`src/main/auth.ts`, `claimPairing`).
4. All subsequent HTTP calls include `Authorization: Bearer <boxToken>`.

**Transport layer:**
- `src/main/index.ts` owns all IPC handlers. Each channel (`schedule:*`,
  `secrets:*`, `webhook:*`, `sharedConfig:*`, `push:*`, `notify:*`, etc.)
  routes to a `src/main/<module>.ts` client that does a plain `fetch` to
  `<serverUrl>/api/<path>` with the Bearer token.
- `src/renderer/api/httpApi.ts` implements the full `Api` contract for the
  renderer: `/rpc/<channel>` for method calls, `EventSource` to `GET /events`
  for SSE streaming. Same Bearer token auth.
- `window.__mantaPreload` (from `src/preload/`) provides OS-integration bridges:
  `peekRemoteFile` (file peek), `getPathForFile` (drag-drop paths), clipboard
  access, screenshot detection, native file dialogs. These are Electron-only
  and have no mobile equivalent.

**What this replaces:** the old SSH `-L` tunnels (`-L 14096:127.0.0.1:4096` for
opencode, `-L 18787:127.0.0.1:8787` for presence/schedules/secrets). The
ControlMaster socket (`/tmp/bui-cm-*`), `forwardHeal.ts`, `runSshOnce`,
`ensurePresenceForward`, and all scp-based file transfer are gone. The server
IS the box — local execution, no hop.

**Config schema (post-pairing):**
```json
{
  "serverUrl": "https://app.mantaui.com",
  "boxId": "<32-hex-char>",
  "boxToken": "<32-hex-char>",
  "projects": [{ "tmuxSession": "...", "defaultCwd": "..." }]
}
```
Legacy SSH fields (`host`, `user`, `identityFile`, `transport`) are migrated
out on load (`src/main/config.ts`).

**Mode detection:** if `boxToken` is set → HTTP mode (normal). No fallback to
SSH — the old `host`-based mode is fully removed.

## Auto-rename (session titles) — BET-1018

When `autoRenameSessions` is on, a chat-mode window gets its **first name on
its first turn** from opencode's own session title **when opencode has one**
(the session list, read via `opencodeListSessions(cwd)` → `findSessionTitle`).
A manta-created chat session is created with an EMPTY title, so for a fresh
window that title is "". The first-name path therefore **falls through to
generation** (`opencodeGenerateTitle`) so the first turn still produces a
sensible rename instead of keeping the creation-time first-word placeholder.
If generation also fails/times out the effect retries on the next turn; never
blank a window name.

Subsequent **re-titles** (every `AUTO_RENAME_EVERY_N_TURNS` = 5 turns) and the
first-name fallback use V2's session-less one-shot `POST
/api/experimental/generate` (`generateText` in `src/server/opencode.mjs`): no
hidden session is created, prompted, polled or deleted. V1's `title` agent no
longer exists, so the model is picked explicitly: `summaryModel.resolveCheapWriter(sessionId)`
(the Summary model, else the conversation's own — the old `pickCheapModel` is gone; V2's own
default is the free tier, which refuses calls from outside opencode). It returns "" on any failure/timeout so the caller skips rather
than errors. `sanitizeGeneratedTitle` stays as a safety net on both paths.

**EXCEPTION — an ANTHROPIC or OPENAI one-shot (both are hooked by the plugin) runs on a hidden session, not `/api/experimental/generate`
(`generateTextStrict`, `SESSION_SIGNED_PROVIDERS`).** The session-less endpoint calls OpenCode's model client
directly, so the `manta-claude-max` plugin's `http.request` hook (seat routing + Claude Code identity) never
sees it and OpenCode signs with its OWN stored Anthropic credential, which on a seat box is a revoked one
(`503 … OAuth access token has been revoked` while chat turns on the same model worked; every title, handoff
label, learned-preference call and Fleet project summary failed silently). The session-scoped
`POST /api/session/{id}/generate` goes through the same hooks as a chat turn, so Anthropic one-shots create an
empty, tool-less, internal-marked session on the model, generate, and delete it. Do not move them back.
The Fleet summary writer calls the strict form, records the model's own refusal as the failure reason, and when
the Summary model is refused tries the newest running session's own model once (`resolveCheapWriter(sid,
{sessionOnly:true})`).

Do not change `AUTO_RENAME_EVERY_N_TURNS` (cadence is a separate concern); the
session title is first-name-only and never updates, which is why re-titles are
generated rather than read.

## Web Push notifications (`src/server/push.mjs`)

Mobile gets native push (APNs via the gateway) for events it can't otherwise
see when backgrounded: `permission.asked`, `question.asked`, `session.error`
(always), and `session.idle` → "done" (only if the session was busy AND not
being watched). The **server** decides whether to surface a notification, so
suppression logic lives in `classifyPushEvent` / `firePush`.

- **EVERY notification title is the session's `workspace / session-name`**
  (tmux session / window name), resolved by `firePush` via
  `buildSessionLabel(projects, sid)` over `tmux.listProjects()`. The lookup
  runs for the four notifying types only (`permission.asked`, `question.asked`,
  `session.error`, `session.idle`) — never for the streaming-event firehose.
  The kind-specific context moves to the BODY, and each kind falls back to its
  old descriptive title when the session isn't found in tmux.

- **One notification per event (BET-1044).** Each opencode event arrives on
  BOTH the global stream and the per-directory scoped one. `firePush` drops an
  event whose id it has already seen via the shared `createSeenIdFilter`
  (`src/server/seenIds.mjs`, the same filter `streamInterp.mjs` uses), so a
  `session.error` notifies once, not twice.

- **Cross-device routing = desktop presence + mobile focus (Discord rule).**
  The desktop Electron app POSTs `/push/desktop-presence` direct HTTPS to
  manta-server (`<serverUrl>/push/desktop-presence`, `Authorization: Bearer
  <boxToken>`) every 30s, forever, while it runs. It reports raw observations
  only — `{idleSeconds, lockedSeconds}` — with **all policy on the server**:
  - **`desktopPresence.ts` only measures.** `idleSeconds` is system-wide input
    idle (`powerMonitor.getSystemIdleTime()`); `lockedSeconds` is how long the
    screen has been locked (null when unlocked). Window **focus is NOT an
    input** — Manta's normal pattern is to start a turn then work in another
    app on the same Mac, and a focus-based rule would call that "away" and buzz
    the phone while the user sits in front of the machine. System-wide input
    idle correctly reports "present" there (Slack/Teams measure system input,
    not their own window's focus). Reporting forever also means "app open but
    user idle" is never mistaken for "app quit" — the server's TTL notices a
    real quit within ~90s.
  - **The server turns those into ONE away instant.** `computeAwayAt` merges
    the idle threshold (`IDLE_AWAY_MS` = 10 min) and the lock threshold
    (`LOCK_AWAY_MS` = 5 min) into a single epoch instant with `min()` — the two
    are one calculation, **not two timers**, so a machine that locks after 2
    minutes crosses at lock+5min and the idle+10min rule doesn't fire
    separately. `desktopState` then answers present / away / gone: *gone* = no
    heartbeat within `PRESENCE_TTL_MS` (90s), *away* = past `awayAt`, *present*
    = otherwise.
  - The informational-tier router: `present` → desktop now + **defer** the
    mobile push (parked until the user leaves the desk or the notification goes
    stale at 30 min — never delivered to a phone in the user's hand); `away` →
    desktop now + mobile now (the Mac is open, so the desktop notification is
    there on return); `gone` → mobile only. The old flat 90s escalation timer is
    replaced by one parked list + one 30s poller (`flushDeferredMobile` /
    `startDeferredMobilePoller`), re-evaluated against the live `awayAt` — no
    rescheduling as that instant moves. A lower incoming `idleSeconds` heartbeat
    means "the user came back" and cancels all parked mobile pushes; a session
    resuming / its ask being answered cancels by session. Invariant: the phone
    receives at most ONE delivery per notification.
  - **Blocking tier (permission/question/error/urgent notify) is unchanged:**
    both devices immediately, mobile suppressed only when the phone is
    foregrounded on that same session. Do not touch it.
  - **EXCEPTION — `MessageAbortedError` never pushes.** `classifyPushEvent`'s
    `session.error` branch returns `null` for `MessageAbortedError` (a user Stop or
    an internal interrupt). Do NOT regress: the name-check is the server's
    only signal. Regression test in `src/server/push.test.mjs`.
  - Observability: the server logs `[push] desktop-presence idle=…s locked=…`
    on each heartbeat and `[push] route kind=… sid=… → desktop=… mobileNow=…
    deferMobile=…` on every decision — the load-bearing way to diagnose routing
    in production. Keep them.

## Scheduled prompts — MantaUI-native AI tool (`src/server/schedule.mjs`)

The first **MantaUI-native opencode tool**: the remote AI can schedule a prompt to
run later (once or on a recurring cron) in the SAME chat session. Full design +
the reusable "MantaUI tools" pattern (for future tools like `ping`) is in
`docs/manta-tools-scheduler.md`. Key facts:

- **The AI's awareness comes from a GLOBAL opencode custom tool**, not MantaUI code.
  `docs/opencode-tools/schedule.ts` is **COPIED** (not symlinked) into
  `~/.config/opencode/tools/schedule.ts` on the box — **alongside the shared
  `manta-auth.ts` module** it imports
  (`docs/opencode-tools/manta-auth.ts` → `~/.config/opencode/tools/manta-auth.ts`);
  opencode auto-loads it for
  EVERY project/session/model. Multiple named exports → tools `schedule_create`,
  `schedule_list`, `schedule_cancel`. A guidance blurb appended to
  `~/.config/opencode/AGENTS.md` (from `docs/opencode-tools/GUIDANCE.md`) tells the
  model when to reach for it. **DO NOT symlink the tool** — opencode resolves a
  tool's imports relative to the file's REAL path, so a symlink back into the
  repo (no `node_modules`) fails with `Cannot find module '@opencode-ai/plugin'`
  and the tool silently never registers; a real copy resolves the import up the
  tree to `~/.config/opencode/node_modules/`. **Install/update requires
  `systemctl --user restart opencode-serve`** (opencode runs as that systemd
  service, NOT a `manta-opencode` tmux session — that reference is stale) so it
  re-scans `tools/`.
- **The tool is a thin registrar** — it `fetch`es manta-server
  (`127.0.0.1:8787/api/schedule`, same box, no SSH hop) and returns immediately.
  `execute` must NOT sleep; the durable store + firing loop live server-side.
- **Server-owned + durable.** Jobs in `~/.manta/schedule.json` (atomic
  writes). `startSchedulePoller` ticks every 30s (`createScheduler`, outbox-
  poller shape: inFlight guard + `timer.unref()`), fires due jobs via
  `oc.sendPrompt({sessionId, text})` — the scheduled turn streams into the
  user's open ChatPanel. Survives Mac-app-close / session-nav / reboot (systemd
  + linger). Strictly more durable than Claude Code's session-scoped `/loop`.
- **Cron is interpreted in box-LOCAL time.** `cronMatches`/`validateCron` are
  pure (5-field, `* / - ,`, DOW 0/7=Sun, vixie either-match for DOM+DOW). The
  model converts NL→cron itself. `lastFiredMinute` (minute-key) dedups within a
  minute and means **no catch-up** for minutes missed while the box was off
  (fire-once-when-due, like Claude Code). v1 has **no jitter / no 7-day
  expiry** (single-user, one box).
- **Management UI**: `ScheduledTasksCard` in `ChatPanel.tsx` (pinned card above
  the composer, modeled on `PermissionCard` — a card, NOT a footer item, so it
  renders on desktop AND mobile with no mobile-CSS edits). Opened by the
  `⏰ schedules` button in `SessionToolbar` (desktop) or the `Scheduled tasks`
  item in the mobile `⋯` sheet (`SessionScreen.tsx`), which dispatches a
  `manta-open-schedules` window CustomEvent (the sheet is outside ChatPanel —
  mirrors the `manta-scroll-to-question` bridge). **Freshness is refetch-driven**
  (open + 10s open-poll), NOT a bus event: desktop's renderer isn't wired to the
  server's in-process bus, so a `schedule.updated` event would only reach
  mobile. manta-server still publishes `schedule.updated` (cheap) for a future
  mobile optimization, but the UI does not depend on it. `describeCron` in
  `chatUtils.ts` (pure, tested) renders human-readable cadence.
- **Transport: `schedule:*` channels, NOT `opencode:*`** — schedules are a
  MantaUI-SERVER concept. Desktop reaches the server store over direct HTTPS
  (`<serverUrl>/api/schedule`, `src/main/schedule.ts`, mirrors
  `sharedConfigSync`); mobile is in-process (`src/server/rpc.mjs` →
  `schedule.mjs`). If the server is down, list/delete shows an error toast
  but jobs **still fire** (server-owned). `window.api.scheduleList`/
  `scheduleDelete` wired across all 6 sites (types, preload, httpApi, main
  handler, rpc dispatch, impls).
- Tests: `src/server/schedule.test.mjs` (cron + tick, 20) and `describeCron` in
  `chatUtils.test.ts` (10). Pure logic only.

## Serve page — MantaUI-native AI tool (`src/server/servePage.mjs`)

The second **MantaUI-native opencode tool**: the remote AI can publish a standalone
HTML page to a public URL so it's reachable from anywhere (esp. the machine
running the MantaUI UI). Built for design previews / demos / mockups that opencode
generates on the box. Follows the same "MantaUI tools" pattern as the scheduler
(`docs/manta-tools-scheduler.md`). Key facts:

- **OpenCode tool** — the V2 plugin installs automatically. For standalone V1,
  see `docs/opencode-tools/INSTALL.md` (copy, not symlink). Three tools:
  `serve_page`, `stop_page`, `list_pages`.
- **Thin registrar** — `fetch`es manta-server `127.0.0.1:8787/api/serve-page`
  (same box, no SSH hop), returns the public URL immediately. No long-running
  work in `execute`.
- **Server-owned + durable.** Registry in `~/.manta/serve-page.json`
  (atomic writes). Source file is **COPIED** at register time into
  `~/.manta/pages/<subdomain>/index.html` (stable snapshot — survives
  `/tmp` cleanup; updating = re-call `serve_page` with the same subdomain).
- **Served from manta-server itself, on a path, under the box's own
  published hostname.** Public URL shape is
  `https://<gateway_host>/pages/<subdomain>` (e.g.
  `https://0123abc.boxes.mantaui.com/pages/preview`). The hostname is the
  one Caddy already reverse-proxies to `127.0.0.1:8787` for the SPA, with an
  automatic LE cert — nothing new to provision. `gateway_host` is read fresh
  per call from `~/.manta/auth.json` via `publicBaseUrl()` in
   `gatewayRegister.mjs`. **Resolution order (BET-349):** a Tailscale-mode
   box's tailnet `serverUrl` in `~/.manta/ingress.json` wins, because a
   tailnet box still registers with the gateway (for the APNs token) so it
   HAS a `gateway_host` even though nothing listens on it — that hostname is
   not evidence of public reachability; otherwise `gateway_host` from
   `~/.manta/auth.json`; else `registerPage` fails loudly with a clear
   error — never hands back a URL that would silently 404 (BET-343).
- **Sandbox CSP is load-bearing.** Pages now share an origin with the SPA
  (which keeps the box_token in localStorage), so the response carries
  `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups
  allow-modals` — *without* `allow-same-origin`, so the page lives in an
  opaque origin and its scripts cannot read that storage or send
  credentialed same-origin requests. Response headers also include
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and
  `Cache-Control: no-store`. See `pageResponseHeaders()` in
  `src/server/servePage.mjs` (test pins the absence of `allow-same-origin`).
  `/pages/...` is auth-exempt in `isExemptPath` — the box hostname itself is
  a 128-bit unguessable label, and a visitor by definition holds no token.
- **`isValidSubdomain`** (1-63 lowercase alphanumeric + hyphen, no
  leading/trailing hyphen) is the path-traversal guard: the route handler
  validates the slug against it before touching the filesystem, so a crafted
  `/pages/../etc/passwd` can never escape `~/.manta/pages/`. Sub-paths
  (`/pages/a/b`) → 404 JSON. The validator is also used as the registry
  key, so every persisted subdomain is a safe single path segment.
- **TTL expiry** (default 24h, `ttlHours:0` = never). `startCleanupPoller`
  sweeps every 5 min (`createCleanupSweep`, injectable load/save/now, inFlight
  guard + `timer.unref()`), `rm`-ing expired page dirs. `stop_page` deletes
  immediately. `readPage()` (exported, I/O-injectable) also prunes a registry
  entry whose on-disk file is missing — page dir may have been deleted
  externally or swept — matching the file-server behaviour this replaced.
- **No UI card (v1).** Unlike the scheduler there's no ChatPanel management
  card yet — the AI lists/stops via the tools.
- **No extra port, no separate file server, no Host-header routing, no
  wildcard DNS record.** All of that was the old design (BET-343 replaced
  it). The 127.0.0.1:20080 listener is gone; the `*.pages.<domain>` Caddy
  block, OVH DNS-01 wildcard cert, and wildcard A-record on the prod zone
  are retired out-of-band (manual maintainer step, not part of any PR).
- Tests: `src/server/servePage.test.mjs` (`isValidSubdomain`, `pageUrl`,
  `registerPage` empty-`baseUrl` guard, `readPage` prune-on-missing,
  cleanup-sweep expiry, `pageResponseHeaders` CSP invariant). Pure logic
  only — no live HTTP.

## Peer awareness — MantaUI-native AI tool (`src/server/peers.mjs`)

The third **MantaUI-native opencode tool**: an opencode session can see what OTHER
sessions in the SAME workspace are doing AND send them messages. Use case: an
agent notices files / `git status` changing under it and wants to know which
other agent is working alongside it (so they don't collide), or wants to
coordinate / hand off work to a peer. Same "MantaUI tools" pattern as
schedule/serve-page (`docs/manta-tools-scheduler.md`). Key facts:

- **Workspace = tmux session (MantaUI project); peers = sibling windows.** The crux
  is the `@manta-session-id` tmux user-option, surfaced by `tmux.listProjects()`
  as `window.opencodeSessionId`. `resolveWorkspace(projects, sessionID,
  directory)` (pure) finds the caller's window — by sessionID first, falling
  back to a `paneCurrentPath === directory` match (covers subagent children
  whose window isn't stamped). `selectPeers` returns the sibling windows.
- **Global opencode tool**, `docs/opencode-tools/peers.ts`, **COPIED** (not
  symlinked — same `@opencode-ai/plugin` gotcha) to
  `~/.config/opencode/tools/peers.ts`, **plus the shared `manta-auth.ts` module
  it imports** (`→ ~/.config/opencode/tools/manta-auth.ts`). Three exports → `peers_list`,
  `peers_inspect`, `peers_message`. Guidance appended to
  `~/.config/opencode/AGENTS.md`.
  **Install/update = `systemctl --user restart opencode-serve`.**
- **Thin registrar** — `fetch`es manta-server (no SSH hop). `peers_list` /
  `peers_inspect` GET `/api/peers?sessionID=&directory=[&target=]` (`target`
  present → inspect one; absent → list all). `peers_message` POSTs
  `/api/peers {sessionID, directory, target, message}`. No durable state: peer
  data is computed live per call; messaging is fire-and-forget into the peer's
  session.
- **Per-peer data sources branch on window type:**
  - chat-mode peer (`opencodeSessionId` set): `oc.listMessages` transcript +
    `listPermissions`/`listQuestions`. Status via `classifyChatStatus`
    (blocked-question > blocked-permission > working [last assistant turn has
    no `time.completed`] > idle — best-effort, the server keeps no live
    running flag). Activity via `describeChatActivity` (in-progress todo →
    last assistant snippet → recent tool names).
  - claude-TUI peer (`opencodeSessionId` null): `tmux capture-pane -S -40` +
    `BUSY_RE` (copied from status.mjs — no coupling). `capture-pane` is BLANK
    for chat-mode holder panes (`sleep infinity`), which is exactly why the
    branch exists.
  - git state (both): `git -C <cwd> status --porcelain` (`parseGitStatus`,
    pure) + `oc.getVcsBranch(cwd)`. The uncommitted-file count is the headline
    "another agent is touching files" signal.
- **`peers_list`** → each peer's name, type, branch, gitChanges count, status,
  one-line activity. **`peers_inspect(target)`** (by window name / index /
  session id) → full git file list + branch, plus recent transcript turns +
  todos (chat) or terminal pane tail (TUI).
- **`peers_message(target, message)`** → injects `message` as a new user turn
  into the target peer's opencode session via `oc.sendPrompt`. Chat-mode peers
  ONLY — a claude-TUI peer (`opencodeSessionId` null) has no session to inject
  into and is rejected. `sendPeerMessage` resolves the target the same way as
  `inspectPeer` (name / index / session id), then wraps the body with
  `formatPeerMessage` (pure) so the RECEIVER sees a `[Message from peer agent
  session "<name>" in workspace "<ws>"]` prefix — the cross-session origin is
  explicit and the receiver is told to reply via `peers_message`. The receiving
  side needs no code: the wrapped text arrives as an ordinary user turn through
  the normal SSE path. Guidance in `docs/opencode-tools/GUIDANCE.md` tells every
  session it may receive such messages.
- **No UI card, no durable store, no bus event** — purely a live AI-facing
  read + message tool (v1). No `peers:*` window.api channels; the desktop
  renderer doesn't consume it.
- **Tool descriptions + the AGENTS.md blurb are deliberately cost-aware and
  anti-reflex** (rewritten after a session called `peers_list` at task start and
  needlessly woke an unrelated peer). Each `execute` is a read/wake with a token
  cost — `peers_inspect` reads a transcript, `peers_message` WAKES a peer and
  warms its (possibly stale) context. The guidance therefore forbids reflexive /
  "situational awareness" use and requires CONCRETE present evidence of a
  file-level collision (or an explicit user ask) before calling; questions
  answerable from `git`/`gh`/CI/fs ("is main green?", "what shipped today?") must
  NOT trigger a peer call. If you regenerate these descriptions, KEEP the cost
  warning + the anti-pattern list — the naive "run peers_list first" framing is
  what caused the waste.
- Tests: `src/server/peers.test.mjs` (resolveWorkspace, selectPeers,
  parseGitStatus, summarizeTranscript, classifyChatStatus, describeChatActivity,
  recentTurns, formatPeerMessage, sendPeerMessage — 20). Pure logic only.

## Notifications + the `notify` tool (`src/server/push.mjs`)

The fourth **MantaUI-native opencode tool** and the first with a **desktop OS
notification leg** alongside the existing mobile Web Push. Full design +
routing matrix + scenarios in `docs/manta-tools-notify.md`. Key facts:

- **manta-server is the SINGLE notification router.** Every notification —
  automatic opencode event (`firePush`) OR an AI `notify` call (`fireNotify`) —
  runs through the pure `routeNotification(payload, presence, now)` in
  `push.mjs`, which decides desktop / mobile / both / escalation knowing BOTH
  device presences. This is what guarantees **no duplicates**: one place sees
  everything. It SUBSUMES the old "suppress mobile done while active on desktop"
  rule (that's now just one row of the matrix).
- **Two transports, one router.** Mobile leg = Web Push (unchanged). Desktop leg
  = `setDesktopSink(fn)` (injected by `index.mjs`) publishes a `desktopNotify`
  bus envelope; the Electron app (`src/main/desktopNotify.ts`) consumes
  manta-server's `GET /events` SSE **over direct HTTPS to manta-server**,
  relays the payload via `IPC.desktopNotify` → the renderer (`App.tsx`
  `onDesktopNotify`) shows it with the `Notification` API. The desktop ignores
  every other bus `kind` (it already gets opencode events from its own :4096
  stream — re-consuming would double).
- **The "am I viewing this session?" suppression is client-side on desktop.**
  The server routes desktop-vs-mobile; the renderer does the final suppression
  (focused AND `activeChatSessionId === payload.sessionId`) because it knows its
  active session locally — no need to plumb it to the server. Mobile's
  equivalent stays server-side (`/push/focus`) because a push can't be unsent.
- **Tiers (Slack/Discord parity).** `notifTier`: **blocking**
  (permission/question/error, or `notify` with `urgent:true`) → every device
  now, no delay. **informational** ("done", normal `notify`) → desktop-first
  ladder.
- **Cross-device routing (desktop-first, then deferred mobile).** The desktop
  reports raw observations (idle + lock) every 30s; the server merges the idle
  (10 min) and lock (5 min) thresholds into ONE away instant via `computeAwayAt`
  (a single `min()`, not two timers) and classifies `desktopState` as
  present/away/gone (`PRESENCE_TTL_MS` = 90s). Informational tier: `present` →
  desktop now + **defer** mobile (parked in `_deferredMobile`, delivered on a
  30s `flushDeferredMobile` poll once away/gone, dropped stale after 30 min);
  `away` → desktop now + mobile now; `gone` → mobile only. **Cancel** the parked
  push when: a heartbeat reports lower `idleSeconds` (`setDesktopPresence` →
  `cancelAllDeferredMobile`), the session resumes / its ask is answered
  (`cancelDeferredMobileForSession` from the busy/reply branches in `firePush`),
  or a same-`tag` re-notify supersedes. The phone receives at most ONE delivery
  per notification.
- **Blocking tier is unchanged:** both devices immediately, mobile suppressed
  only when the phone is foregrounded on that same session.
- **The `notify` tool** (`docs/opencode-tools/notify.ts`, COPIED to
  `~/.config/opencode/tools/` plus the shared `manta-auth.ts` module it imports,
  restart `opencode-serve`) is a thin registrar →
  `POST /api/notify {message, title?, urgent?, sessionID}` → `fireNotify`.
  Session-tied: carries `context.sessionID` so it deep-links + dedupes
  (`tag:"notify-<sid>"`). The model does NOT pick the device — the router does.
- **No UI card (v1).** No `notify:*` window.api channels — it's AI-facing +
  server-routed. DND/quiet-hours deferred to v2.
- Tests: `src/server/push.test.mjs` — `routeNotification` matrix (present /
  away / gone × blocking / informational), `computeAwayAt`/`desktopState`, and
  deferred flush/cancel/supersede. Pure logic only.

## Secrets — MantaUI-native AI tool (`src/server/secrets.mjs`)

The fifth **MantaUI-native opencode tool**: a secure key→value store so the user can
hand a secret (a GitHub PAT, an API key…) to a working agent WITHOUT the value
ever entering the AI transcript. Same "MantaUI tools" pattern as schedule/serve-page/
peers/notify. Key facts:

- **THE INVARIANT: the store NEVER returns a value to the agent.** A secret
  leaks the instant its value lands in the agent's context (a tool result, a
  command the agent types, or command OUTPUT it reads). So `secret_list` returns
  NAMES + hints only, and `secret_provide` MATERIALIZES the value to a 0600 file
  on the box and returns ONLY the path. The agent uses it by reference —
  `git push https://x-access-token:$(cat <path>)@github.com/…` — so the value is
  substituted by the shell at run time and never printed. There is deliberately
  **no `secret_get` and no `secret_set` tool**: storing is a HUMAN action via the
  UI (else the value would route through the transcript).
- **Two namespaces.** `shared` (every session) + `session` (scoped to one
  opencode `sessionID`; a session-scoped key SHADOWS a shared key of the same
  name for that session). `visibleSecrets` / `resolveSecret` (pure, tested)
  implement the resolution; session wins over shared.
- **Global opencode tool**, `docs/opencode-tools/secrets.ts`, **COPIED** (not
  symlinked — same `@opencode-ai/plugin` gotcha) to
  `~/.config/opencode/tools/secrets.ts`, **plus the shared `manta-auth.ts` module
  it imports** (`→ ~/.config/opencode/tools/manta-auth.ts`). Two exports → `secret_list`,
  `secret_provide`. Guidance appended to `~/.config/opencode/AGENTS.md` from
  `docs/opencode-tools/GUIDANCE.md` (## MantaUI secrets). **Install/update =
  `systemctl --user restart opencode-serve`.**
- **Thin registrar** — `fetch`es manta-server (no SSH hop). `secret_list` GETs
  `/api/secrets?sessionID=`; `secret_provide` POSTs `/api/secrets/provide
  {key, sessionID}` → `{path, key, hint}`.
- **Server-owned + durable.** Store `~/.manta/secrets.json` (atomic write,
  chmod 0600). Materialized value files under `~/.manta-secrets/` (dir 0700, files
  0600): shared → `<key>`, session → `sessions/<sessionID>/<key>`. `deleteSecret`
  also removes the materialized file so a deleted secret can't be re-read off
  disk.
- **Specialists' background tasks may USE a handed secret, nothing else under `~/.manta-secrets`.**
  `jobRules` (`src/server/autonomy.mjs`, last match wins) opens, for bash and for OpenCode's per-folder
  `external_directory` check, the shared files and the task's OWN session folder
  (`sessions/<child session id>/`, so the child id is minted BEFORE its rules, also on resume). Still denied:
  other sessions' and the `projects/` folders, `..` / `//` / `./` detours, any write (edit/write tools and shell
  redirects / `rm` / `mv` / `cp` / `tee`…), and every file tool — a `read` would put the value in the transcript, so
  use `$(cat <path>)`. Those allows sit BEFORE the other protected / merge / kind denies, so a command that also
  touches `~/.manta/secrets.json`, `auth.json`, a merge or an Ask-level action still ends on a deny. Command-text
  matching is best effort (`cat <own> <other>` in ONE command is allowed). `matchKinds` evaluates the same rules, so
  a task that used its secret is not reported as touching "Manta settings or credentials". Probe:
  `scripts/opencode-v2/autonomy-rules.e2e.mjs`.
- **UI card**: `SecretsCard` in `ChatPanel.tsx` (pinned card above the composer,
  modeled on `ScheduledTasksCard` → renders desktop AND mobile, no mobile-CSS
  edits). Opened by the `🔑 secrets` button in `SessionToolbar` (desktop) or the
  `Secrets` item in the mobile `⋯` sheet (`SessionScreen.tsx` → `manta-open-secrets`
  window CustomEvent). The card has an add/edit form (key + value [type=password]
  + scope + hint) and a metadata-only list (the value is cleared from component
  state on save and never re-displayed). Refetch-driven (open + 10s poll).
- **Transport: `secrets:*` channels** (mirror schedule's). Desktop reaches the
  server store over direct HTTPS (`<serverUrl>/api/secrets`,
  `src/main/secrets.ts`); mobile is in-process (`src/server/rpc.mjs` →
  `secrets.mjs`). `window.api.secretsList/secretsSet/secretsDelete` wired across
  all 6 sites. **list returns metadata only**; the value travels renderer → box
  on set and never comes back.
- **Migration**: `scripts/migrate-secrets.mjs` consolidates secrets scattered in
  credential files (gh `hosts.yml`, `~/.aws/credentials`, `~/.netrc`,
  `~/.modal.toml`) into the store. LEAK-SAFE: it runs on the box, reads each
  source locally, and POSTs the value straight to manta-server — values NEVER pass
  through the AI transcript (the script prints only key names + sources). Dry-run
  by default; `--apply` to import. Canonical credential files are left untouched.
- Tests: `src/server/secrets.test.mjs` (isValidKey, visibleSecrets shadowing,
  resolveSecret precedence, materializedPath, CRUD round-trip, provideSecret
  writes 0600 + returns path-not-value — 21). Pure/IO-injected logic only.

## Background delegation — MantaUI-native AI tool (`src/server/delegate.mjs`)

The sixth **MantaUI-native opencode tool**: the remote AI can kick off a
long-running task in a BACKGROUND opencode session (its own git worktree +
chat-mode tmux window) so the main conversation is NOT blocked, and the
result is delivered back as a separate later message when the job finishes.
Same "MantaUI tools" pattern as schedule/serve-page/peers/notify/secrets
(`docs/manta-tools-scheduler.md`). Key facts:

**TERMINOLOGY — "subagent" means three different things, and conflating them
sends you to the wrong half of the codebase.** All three are colloquially "a
subagent"; only the third one is this section.

| Term | Started by | Surface | Owns |
|---|---|---|---|
| **inline subagent** | the `task` tool (foreground) | the TRANSCRIPT — collapsed card, expand for the child's turns (see "Subagent rendering") | nothing: no tmux window, no worktree, no branch, and **no sidebar row, ever** |
| **backgrounded subagent** | the `task` tool with `background: true` | a nested SIDEBAR ROW under the session that started it | its own opencode session + tmux window, but **no worktree** |
| **background job**, a.k.a. **delegated subagent** | the `delegate` tool | a nested SIDEBAR ROW under the session that started it | its own opencode session, tmux window, git worktree + branch |

All three coexist deliberately (the model picks per task) and nothing about
one implies the other. So "delegated subagents don't show in the rail" is a
bug report about THIS section, while "inline subagents don't show in the
rail" is very likely someone looking at `task` children run in the
foreground, which are working as designed — they never get a row. A
backgrounded subagent and a background job DO both get a rail row now; the
difference between those two is the worktree. When writing user-facing copy
prefer **"background job"** for the `delegate` kind — the rail row, branch
and worktree all belong to it.

- **OpenCode tool** — the installed V2 plugin and standalone V1 registrar
  share the implementation (`docs/opencode-tools/INSTALL.md`). Five tools:
  `delegate`, `delegate_list`, `delegate_send`, `delegate_stop`, `delegate_extend`.
  Guidance comes from `docs/opencode-tools/GUIDANCE.md`.
- **Thin registrar** — `fetch`es manta-server (no SSH hop). `delegate` POSTs
  `/api/delegate {prompt, model?, sessionID, directory}` → `{ok, id, job}`;
  `delegate_list` GETs `/api/delegate?sessionID=`; `delegate_stop` POSTs
  `/api/delegate/:id/stop`; `delegate_send` POSTs
  `/api/delegate/:id/send {prompt, sessionID}` and returns the server's error
  text (not a throw) on a refusal. `execute` returns promptly; the engine owns
  the lifecycle.
- **One run = one record; `delegate_send` starts another round.** A record is
  never brought back from a terminal state. `delegate_send` (only for the
  caller's own finished, Manta-owned job) appends a NEW record on the same
  child session, worktree and branch (`attempt` + 1, `continues` → the old id)
  and marks the old one `supersededBy`; superseded records are hidden from
  `delegate_list`, the background cards and the sidebar, so a late settle of an
  old run can never touch the new one. Per-session resource lock guards every
  window/worktree side effect for a session.
- **Active-session reconciler.** The 15s reconciler adopts only background
  `task` children, as window-less `origin:"subagent"` records. API-driven
  sessions are rows derived by `sessionStatus`, not new observed records.
  Existing observed records still settle (including lost runs and inherited
  worktrees); `completionOwner:"opencode"` means no Manta result, cap, timeout
  or Pause. Adoption reuses an existing stamped window but never creates one
  or changes its owner. Opening a virtual row materialises a `user` holder;
  automatic cleanup closes only `job` holders and re-bases retained user
  holders after worktree removal. Explicit job deletion keeps its semantics.
- **Three-way mode selection is the model's choice.** `delegate`'s
  description steers it: use the built-in `task` tool in the foreground when
  you need the answer before you can continue, or with `background: true`
  for long independent work that will not edit files; use `delegate` when
  the work WILL edit files, since it is the only one that gets its own git
  worktree and branch (see the TERMINOLOGY table above). Every job costs a
  full extra model session, so the description forbids speculative fan-out
  and nested jobs.
- **The "you do NOT have the result yet" return string is load-bearing.**
  `delegate` returns immediately with the job's name + id and an explicit
  reminder that the result is NOT available yet and will arrive as a later
  message — the model must not report or guess the job's findings before
  then (this is the exact bug Claude Code had to fix). Do not soften it.
- **Server-owned engine** (`src/server/delegate.mjs`, dependency-injected
  pure logic + injected I/O, mirrors `capabilities.mjs`). **Every job is
  `engine:"v2"`** (opencode-v2-next, Stages C1–C2); the old idle/busy-pairing completion path (`sawBusy`,
  the legacy `finishJob`, legacy pause/resume/stop branches) is gone. `startJob`
  creates a worktree (an `isolationRequired` failure refuses and never falls
  back to the repository), registers the record FIRST with a client-minted child
  session id and result id, then creates a real V2 child under the parent with
  the preflight ruleset, moves it into its worktree when it was created
  elsewhere (`POST /api/session/{id}/move`; the child's own reported directory
  decides; the launch waits for the move's own short execution to end, which
  must never read as the job finishing), gives it a window (in `targetProject`
  when the caller names one), and sends its opening prompt. It completes from the child's RAW execution outcome
  (`settleV2Job`, the same evaluator Stage B's background command runs use —
  never the lifecycle adapter, which reads an interrupt as success) and reports
  exactly ONE result to the parent, whatever route it takes to a terminal state
  (done / failed / stopped / timed out): a V2 `synthetic` (`delivery:"queue"`,
  persisted `completionMessageId`, retried until delivered) to the parent. A pause
  interrupts at the next tool boundary and the
  `interrupted` outcome parks the job (a pause, like a resume, emits nothing);
  resume makes a fresh child (`attempt++`, same job id, result id and worktree).
  An uncertain launch is never rolled back AT ONCE, but it is never left unconfirmed either (below, "Launch visibility"). `observeEvent` (the lifecycle
  stream) only adopts background `task` subagents and finds a pausing job's tool
  boundary. **Pre-C2 records** (no `engine`) can only be leftovers of an
  upgrade and are settled once by `reconcileJobsOnBoot` (also run first by every
  sweep, so the boot call and the sweeper's first tick can overlap): a `running`
  one becomes `failed: "interrupted by upgrade"`, its child interrupted, and it
  ends through the normal terminal transition — one result to its parent,
  worktree cleanup; a `paused` one is upgraded in place to a V2 paused record
  (minted result id, `executionDirectory`, `launch.model` from its recorded
  model) and can be resumed on the V2 path; finished ones are inert history.
- **Cap of five concurrent `running` jobs** box-wide (`MAX_RUNNING_JOBS`);
  a sixth is refused with a clear error (do not retry). No `queued` state —
  a job either starts immediately or is refused. There is no fixed 30-minute
  timeout any more (spec `docs/superpowers/specs/2026-11-14-background-job-liveness-and-progress.md`):
  a Manta-owned job runs while it works. The 60 s sweep ends it `failed` when it
  passes its per-segment `ceilingMs` (default 4 h, `delegate.maxDurationMinutes`
  10–720; `delegate_extend` adds 15–480 min, 12 h
  at most; `endReason:"time-limit"`) or has made no progress for 15 minutes
  (`endReason:"stalled"`). Progress is the stream interpreter's activity tap
  (`streamInterp.onActivity` → `jobLiveness.mjs`, in memory): any text / reasoning
  / tool record of the job's sessions or its subagents, with a running shell
  alive until its own timeout + 5 min (or 60 min of silence when it has none).
  After a restart a job is never judged until the sweep has rebuilt its live
  picture from opencode (fail open). The end re-checks the LIVE record under
  `jobsLock` (`finishV2Job`'s `onlyIf`), so an extension can't be overtaken.
  Terminal jobs retained 7 days or 50 records, whichever bites first; the
  window + worktree are NEVER removed by the sweeper — only by an explicit delete.
  **The store is kept SMALL, and read once per change (2026-12-03: a 10.6 MB pretty-printed file, 271 superseded copies, parsed on the main thread
  until the server answered in seconds).** Retention (`applyRetention`): a superseded record counts toward no cap, only ONE survives per session
  (the one a rollback hands back) and only while its successor is in the store — a leftover whose successor was pruned goes in the same pass. A
  finished record whose launch is confirmed is slimmed (`slimJobRecord`): the child's creation `permission` and `launch.text` (read only while a
  launch is unconfirmed) go at once; once its successor's launch is confirmed it also drops `basePermission` / `projectPatterns` /
  `autonomyPolicy` / `activity`. **Kept on purpose:** `prompt` and `result` (the round's own text), `launch.messageId` / `continuation` / `model`,
  and `basePermission` / `projectPatterns` / `autonomyPolicy` on a record nothing supersedes yet — a continuation inherits them and a paused
  continuation's resume recomputes its rules from them. The file is compact JSON. `compactJobsStore` (`engine.compactStore()`) applies the same
  rules and removes stale `delegate-jobs.json.tmp-*` files (`removeStaleTempFiles`, jsonStore.mjs) at every boot — idempotent, never throws, a
  store it can't read or write is left as it was; the 60 s sweep keeps it there. **The first rewrite is preceded by a one-time copy of the original**
  (`createStoreBackup`, jsonStore.mjs: `delegate-jobs.json.pre-compact-<date>` beside the store, never overwritten by a later start, not made when the
  disk has less than the file's size + 64 MiB free): no copy → nothing is rewritten, by the boot pass or by the sweep, until one can be made (logged once). Reads: anything that only LOOKS uses the shared frozen snapshot
  (`loadJobsShared`; `loadRecordsStrict` / `jobSessionState` via `loadJobsStrictShared`, which still throws for an unreadable store); a writer keeps
  its own fresh `loadJobs` / `admitLoader`. `observeEvent` decides from the event and the live index (`liveness.jobIdOf`) before any read: only
  a finished tool of a running job's own session can be a pause boundary.
- **Jobs can't wait on a person.** Every Manta-owned `delegate` child is
  created with a trailing `question` deny (`normalizeJobRuleset`), and the pump
  rejects any question / permission raised in such a session or below it
  (`ownsSession`, before trust mode; failures queue for the sweep). A job that
  needs a decision reports `progress_report` state `blocked` and ends its turn:
  the result says "needs a decision" (`endedBlocked`).
- **Progress on the record.** `job.jobProgress` (label, checklist from the
  job's `todo_write`, reported steps, plan revision + bar, milestones, files,
  usage) is persisted under `jobsLock`; `listJobs` / `delegate.updated` carry
  the computed wire `view` (`jobViews.mjs`, `jobProgressView.mjs`; `rev.n`
  bumps on semantic change, publishes coalesced to 5 s per job). The evidence
  log `~/.manta/delegate-liveness.jsonl` records every Manta-owned terminal
  segment for the follow-up routine.
- **Lost runs.** V2 records no outcome for a turn killed by an opencode restart/crash and never resumes it — the child just leaves the active set, so a job (opencode-owned ones have no timeout) would stay `running` forever. `settleV2Job` (driven by the 60 s sweep and the reconnect reconcile) judges a run lost only when the child was seen not-active with no fresh outcome on ≥ 2 checks spanning `LOST_RUN_GRACE_MS` (90 s), `time.updated` unchanged, no active descendant and no pending permission/question; it then ends through `finishV2Job` (stopRequested → stopped, Manta-owned pauseRequested → paused, else `failed` "the run was cut off — opencode stopped before it finished"). The absence record is in memory (a restart only restarts the grace); a failed read leaves it unchanged; unconfirmed launches and handoff-pending jobs are never judged. Tests: `delegateLostRuns.test.mjs`.
- **No `peers`-style status/inspect tool here** — background jobs are
  ordinary sibling sessions, so `peers_inspect` already covers "what is that
  job doing", and the tool description says so. `delegate_list` is for
  answering a user's "what's running?" question, not for waiting (do NOT
  poll).
- Jobs appear in the session graph's sidebar tree, with or without a window.
- Nesting is the session graph (`sessionStatus.mjs`) and nothing else: Manta-owned job records, opencode's own `parentID`, and explicit `session_link`s. Nothing is inferred — an API-driven session with none of them is a root, and `session_unlink` records a suppression that makes it a root even if a link existed. `parentSessionID` on a record keeps its job listing/result routing meaning only. Records written before stage (c) may still carry a `displayParentID`; it is ignored and stripped from every wire read.
- **A task has a plain-language TITLE; `name` is only a slug.** `job.name` names the branch and the tmux window (it is slugified, e.g.
  `you-are-implementing-pr`) and must never be shown. Every row/card that shows a task (Fleet rows + Ended today + Details, Needs you, the
  recap, the chat's task cards and result card, the task panel, the sidebar row of a window-less job) reads `displayTitle(job)`
  (`src/server/jobTitle.mjs`): `job.title` → a routine task's routine name (`Refresh @x`, `Team check-up`) → a task subagent's / command's
  own name → the first sentence of `request` → a non-slug `name` → the first sentence of the prompt (up to the project brief) → "Untitled
  task". `delegate:list` rows carry it as `title`. At start `startJobV2` stores `title` + `titleSource`: a caller's own (a handoff's title,
  a refresh / check-up) is `given`; else the first sentence of the request is stored at once (`fallback`) and one `generateText` call
  (the `generateTitle` dependency: Summary model, else the asking conversation's own — same writer as auto-rename) replaces it in the
  background (`generated`), never delaying the launch; a failure or a slug answer keeps the fallback. Do not show `name` anywhere new.
- **Fleet rows are working SESSIONS, not jobs** (spec `docs/superpowers/specs/2026-11-28-fleet-redesign.md` §5b). `agents:tasks` shapes
  (`shapeFleetTasks`, `agentsFleetTasks.mjs`) one row per busy top-level session of the sidebar's session tree (`syncState.snapshot().projects[].tree`
  + `sessionStatus.windowStatusMap()`); a plain subagent beneath a session is never a row, it is in that row's `subs` (title + status, shown in
  Details), but every running or paused AGENT task (specialist job: a handoff from Manta, an agent-chat task, a routine run) is its OWN `task` row, the
  agent's, with its own title and line (amended 2026-11-29: folding them into the starting chat made the page read "Manta" for work Dev and the Architect
  were doing); the starting chat is a row only while its own turn runs (`running`), a `busy` caused only by lifted agent tasks doesn't count. A row's title is the session's own title; its one-liner (`sessionLine.mjs`) is the job card's line for any session: the fresh `progress_report`
  label, else the in-progress to-do, else the last short assistant line. A job whose session isn't placed in a tree is its own `task` row; with no tree the
  rows are jobs (older boxes). Ended today groups ended jobs per top-level session. `fleetHints.mjs` turns session status frames and progress reports into
  the throttled `agentFleet` hint. Rows carry `key`/`kind`/`window` so Open session selects a chat's window; Stop and Resume belong to `task` rows only.
- Tests: `src/server/delegate.test.mjs` (model routing at spawn, nesting/cap
  refusal, finishV2Job result assembly, buildJobPrompt/buildCompletionText,
  sweep retention, stop/delete, approvals), `delegateV2Jobs.test.mjs` (the
  launch, undo, raw-outcome completion, pause/resume, exactly-one-result for
  the parent, boot reconcile of pre-C2 records),
  `delegateV2.test.mjs` (wrapped command runs, adoption), and the live-binary
  `scripts/opencode-v2/c1-smoke.mjs` — pure/IO-injected logic only, no live
  HTTP/tmux outside the smoke's sandbox.

## Routines — MantaUI-native AI tool (`src/server/routines.mjs`)

Scheduled work whose every run starts a FRESH, headless opencode session (no tmux
window, no sidebar row); results land on a Routines page as a structured report.
Spec: `docs/superpowers/specs/2026-10-30-routines-design.md` (behaviour/wire),
`docs/screens/routines/contract.md` (UI). Distinct from "follow-ups" (`schedule.mjs`,
a prompt injected into an existing chat), which keep working unchanged and convert
to/from routines. Key facts:

- **Server-owned, dependency-injected** (`createRoutinesEngine`, like schedule/
  delegate). Store `~/.manta/routines.json` (`{version, routines, runs}`), memory in
  `~/.manta/routines/<id>/memory.md` (≤16 KiB). ONE async lock around every
  read-modify-write; **no opencode/git/tmux I/O under it** (decide + persist → unlock →
  I/O → lock → record). A slot is RESERVED under the lock at dispatch (run flips to
  `running`, session id pre-minted + persisted) before any I/O.
- **Cron via `croner`** (5-part mode, box-local time; `legacyMode` DOM/DOW OR). The
  15-minute floor checks the next 20 occurrences. Catch-up: one run for any number of
  missed slots, `skipped` record outside `catchUpHours`.
- **Own FIFO queue + concurrency** (`routinesConcurrency` in config, 1..5, default 2),
  independent of delegate's cap. One `queued` run per routine. `needs_input` frees its slot;
  answering resumes it immediately even over the cap.
- **Rolling updates** (spec `docs/superpowers/specs/2026-11-08-routine-rolling-updates.md`):
  per-routine `rollUp` (default on). At reserve the run snapshots the routine's unread
  terminal runs (`unreadAtStart`, prompt text stored as server-only `unreadPrompt` so a
  crash-resend is identical); when it ends `done` with a model-FILED report, the fully
  included ones whose `reportRev` is unchanged are marked read and `foldedInto` it
  (`applyFold`, idempotent; failed/timed-out/synthesized runs never fold). A late report
  on a folded run un-folds it. `done`+`nothing` with folds is a *resolved update*: unread,
  pushed only under `always`. The terminal notification re-reads the run and is sent once
  (`terminalNotified`).
- **The store is trimmed and read once per change** (2026-12-03: 4.7 MB, parsed ~9×/min). `trimEndedRuns` (called by `prune`, the 60 s sweep, and at boot through
  `compactRoutinesStore`; written quietly, no `routines.updated` hint): an ended run drops `openingText` and `unreadPrompt` once its late-report window is over (they only exist so
  a crash-resend sends the IDENTICAL prompt, which only a run that has not started needs); a READ run older than 7 days and beyond its routine's newest 3 also drops
  `memoryAtStart` and keeps 3 lines of `memoryDiff` (an opened old run then reads "Started with no memory yet"). Never trimmed: reports, `unreadAtStart` / `folds` /
  `foldedInto` (the roll-up), unread runs, anything queued / running / waiting. The first rewrite is preceded by the same one-time copy
  (`routines.json.pre-compact-<date>`, `backupStore` dep; no copy → no trim). `readStore` (read-only callers) normalises the SHARED frozen parse
  (`loadShared` = `loadRoutinesStoreShared`); `txn` keeps its own fresh `load`. Stale `routines.json.tmp-*` files are removed at boot. The file is compact JSON.
- **Run sessions are created with the internal marker** (`withInternalMarker`, so the
  delegate reconciler never adopts them) + `metadata.manta.routineId/runId`, a permission
  ruleset that never asks (read: `edit` denied; bash still runs — "read" is not a sandbox),
  and a worktree via `local.gitAddWorktree` for `access:"edit"` (fail-closed; a worktree is
  NEVER force-removed — retention/delete keep a dirty one, checked against `baseSha`).
  Auto-handoff skips sessions carrying `manta.routineId`.
- **Completion** is event-driven (`observeRaw`: `form.*`, `permission.*`,
  `session.execution.*`; `observeLifecycle`: `session.error`, `session.deleted`) with
  `onReconnect()` (also first, at boot, before the first tick) and `sweep()` (60 s:
  30-min timeout with `abortReason`, 7-day needs_input, retention) as the backstop.
  `routine_report` (`POST /api/routines/report`) stores the report + memory; a run that
  ends without one is re-prompted once, then gets a synthesized report.
- **Wire**: `routines:*` rpc channels (`rpc.mjs`), `/api/routines*` for the AI tools
  (class-2 errors), bus `routines.updated` hints (renderer refetches). Server-only run
  fields (`abortReason`, `erroredWith`, `phaseSince`, `submittedAt`, …) are stripped on
  the wire (`runWire`). Notifications go through `push.fireNotify` with `routineRunId`,
  no `sessionID`, tag `routine-<id>`.
- **Moved into a chat** (`routines:move-to-chat`): the routine becomes a `schedule.mjs`
  job carrying optional `routineId` + a one-shot `preamble` (its memory); moving back
  deletes the job. An orphaned moved routine (follow-up gone/disabled) is disabled by
  `tick` and listed in `RoutinesSummary.orphaned`, never silently re-routed.
- **Plugin tools** `routine_create/list/update/run/delete/report` live in
  `docs/opencode-plugins-v2/manta/tools/routines.ts` (V2-only; no V1 twin — listed in
  `V2_ONLY` in `scripts/opencode-v2/plugin-pack.test.mjs`).
- Tests: `src/server/routines.test.mjs` (injected fakes; never live opencode/tmux).

## App control — MantaUI-native AI tool (`src/server/appControl.mjs`)

The seventh **MantaUI-native opencode tool**: an opencode session can drive
the app the user is looking at — switch the model for its chat session, rename
the session in the sidebar, compact it, or list the sessions in its workspace.
Same "MantaUI tools" pattern as the other six (`docs/manta-tools-scheduler.md`).
This ticket is the server half + tool registrar; the sibling ticket (BET-841)
consumes the bus envelopes in the renderer.

- **Global opencode tool**, `docs/opencode-tools/manta-app.ts`, **COPIED** (not
  symlinked — same `@opencode-ai/plugin` gotcha) to
  `~/.config/opencode/tools/manta-app.ts`, **plus the shared `manta-auth.ts` module
  it imports** (`→ ~/.config/opencode/tools/manta-auth.ts`). Four exports → `manta_compact_session`,
  `manta_switch_model`, `manta_rename_session`, `manta_list_sessions`. Guidance
  appended to `~/.config/opencode/AGENTS.md`. **Install/update =
  `systemctl --user restart opencode-serve`.**
- **Thin registrar** — each `execute` POSTs `/api/app-control {action,
  sessionID, directory, ...args}` (same box, no SSH hop) and returns promptly.
  The `boxToken()` / `authHeaders()` helpers are copied verbatim (every `/api/*`
  route is behind the bearer gate). Dispatch on `action`; unknown actions are
  rejected by name with a message the model can act on, never a bare 500.
- **Session resolution** — every action resolves the caller's window the way
  `peers.mjs` does, via the shared `resolveWorkspace` (sessionID first, then a
  `paneCurrentPath === directory` fallback). No second resolver. Pure logic,
  injected I/O, no durable store — a live claim, computed per call.
- **The four actions:**
  - `compactSession` — calls the existing `oc.compactSession`. `{ok:true}`;
    no bus event (opencode already emits `session.compacted` and the renderer
    reacts).
  - `switchModel({query})` — resolves the query against `oc.listModels()`
    with the shared fuzzy matcher `fuzzyMatchModel` (moved to
    `src/shared/modelGuide.mjs`; `suggestModels` powers the no-match error that
    names the closest candidates for a retry). On a hit publishes `{action:
    "switch-model", sessionId, providerID, modelID}`. **The model override is
    renderer state** (per-session `localStorage`), so the server can't apply it
    directly — the bus event is how it lands on the open ChatPanel.
  - `renameSession({name})` — validates (1–40 chars, no `:` or control chars),
    calls `tmux.renameWindow` (never shells out directly), publishes `{action:
    "rename-session", sessionId, name}` so sidebars refresh without a poll.
  - `listSessions` — read-only windows in the caller's workspace: name, index,
    chat-mode flag, branch (best-effort), and whether it's the caller. No event.
- **Bus** — ONE kind, `appControl`, with an `action` discriminator (not one
  kind per action). Published through the existing bus in `index.mjs` as
  `{kind:"appControl", payload}`; the renderer needs exactly one listener + one
  switch. Payload is client-agnostic so the native client can adopt it later.
- **Out of scope by design**: interrupt/abort of the current turn and
  permission/question approval are NOT available through these tools — the
  tool descriptions and guidance say so explicitly.
- Tests: `src/server/appControl.test.mjs` (session resolution by id and
  directory fallback, model fuzzy match + no-match candidate error, rename
  validation accept/reject, unknown-action rejection, bus payload shape for
  both publishing actions — pure/injected only, no live HTTP/tmux).

## Manta Optimizer (`src/server/optimizer/`) — phase 1 shipped, phase 2 in flight

The optimizer makes a paid plan last longer: it trims dead weight out of a
conversation's history, paces spending against the quota windows that actually
reset, compacts long-idle conversations before the user comes back to them, and
folds all of that into the model router's existing cost stage. **Phase 1
(BET-1332, merged) is OBSERVE-ONLY and always on**; phase 2 (BET-1346) is what
actuates, and it is gated behind ONE user-facing switch.

**Metrics are always on; actuation is not.** With the switch off the box still
measures everything — the ledger read model, the masking counterfactual, the
quota-window forecast, the measured cache TTL — so the dashboard has real
numbers to show BEFORE the user ever turns anything on. That asymmetry is
deliberate: an optimizer that can only prove its value after you trust it never
earns the trust.

**Phase 1 surface (shipped):**
- `optimizer:summary` (`src/server/optimizer/summary.mjs`) — a memoized (60s,
  in-flight-guarded) read model over the opencode message ledger. Degrades to
  `{supported:false}` on a box with no Node 24 / no `opencode.db`, exactly like
  `modelLedger`.
- `counterfactual.mjs` + `POST /api/optimizer/counterfactual` — the trim
  report store (v3, sticky trims — spec
  `docs/superpowers/specs/2026-10-20-optimizer-sticky-trims.md`). One report
  per request, additive, actual vs potential kept apart, each priced AT INGEST
  with the rates the plugin's gate used.
- **Trimming is sticky and priced per model** (2026-10-20). The old masker
  recomputed its mask on every request and kept a single process-wide policy
  slot, so histories flipped between masked/unmasked and every masked request
  re-cached the whole history (measured: 95% of cache writes). Now each
  trimmed tool output's exact replacement is stored per session
  (`~/.manta/optimizer-trims/<sessionID>.json`, written BEFORE the request is
  sent) and replayed byte-for-byte; the set only grows when the re-cache pays
  back for the model in use, using that model's list prices from
  `GET /api/optimizer/prices` (opencode config `cost` → models.dev cache
  `model-prices.json` → unpriced = never trim). Do not reintroduce per-request
  recomputation or a shared policy slot. `scripts/optimizer/backtest-trims.mjs`
  replays opencode's own history to check the economics before a change ships.
- `forecast.mjs` — quota-window observation history + forecast-at-reset, tapped
  at the usage poller's single publish point.
- `ttl.mjs` — the measured effective prompt-cache TTL, and the verifier that
  compares it against what opencode is CONFIGURED to send.
- `OptimizerCard` in Settings → Models; the visual spec is committed at
  `docs/optimizer/mockup.html` and is the artifact the UI is implemented
  against, not a screenshot taken afterwards.

**The switch (phase 2): "Manta optimized token usage", Settings → Models,
DEFAULT OFF.** It replaces the three-way routing-preset control, and it gates
ONLY the phase-2 behaviours. **It does NOT gate Auto routing.** Routing
activation is `modelRouting.preset`, which the server defaults to `"balanced"`
(`src/server/local.mjs`), so every box has routing active today; wiring the new
switch into `routingActive()` would silently turn Auto OFF for everyone the
moment the default-off switch shipped. The preset config key is retained and
pinned at `"balanced"` precisely so that cannot happen — what used to be the
`economy` preset is now reached dynamically through the eco level below.

**The one user override is the model pick.** The existing manual-pick-beats-Auto
contract is the whole override surface: no per-knob editing, no reset buttons,
no approval queue. Changes that could affect answer quality ship inside their
own guardrails (constraint-retention checks, re-fetch-churn limits) rather than
behind a human confirmation, and the activity log is the trust surface —
including the entries where the optimizer rolled its own change back.

**Nothing phones home.** There are no fleet priors and no shared telemetry of
any kind; every parameter the tuner learns is learned from this box's own
history and stays on it.

## OpenCode V2 cutover / upgrade (`src/server/upgradeV2*.mjs`)

The box runs the **pinned OpenCode V2** (`scripts/opencode-v2/version.mjs`; `GET
/api/version` reports `opencode: {major: 2, version}`). There is no backend
switch and no V1/V2 dual mode; V1 support was deleted as each area moved. Spec:
`docs/superpowers/specs/2026-10-16-opencode-v2-cutover.md` (contracts K1–K4).
The wire major (K4) is `1`: `DEFAULT_COMPATIBILITY_MATRIX.supportedMajor` — an
old desktop against a new box, or the reverse, is `incompatible`.

**What clients see is unchanged (K2).** Every `/rpc` channel name/response
shape and every `/events` frame is as before the cutover; manta-server
translates V2's wire (`src/shared/opencodeV2.mjs`, `streamInterp.mjs`).

**The upgrade flow (K3) — a durable, resumable state machine**, `upgradeV2.mjs`,
state in `~/.manta/v2-migration.json`, every step idempotent. It starts
automatically on the first boot of a release that finds an un-migrated V1
history DB (`upgradeV2.boot()` in `index.mjs`), and resumes after a manta-server
restart or crash. Steps (K3 ids, in order):

1. `preflight` — free space on the DB's filesystem vs the V1 DB size:
   **≥ 2.4× → copy mode**, **≥ 1.4× → in-place mode**, else fail `retryable`
   with `needBytes`/`haveBytes` (`COPY_MODE_FACTOR` / `IN_PLACE_FACTOR`,
   `decideMode`; the factors are measured growth — 2.34× copy, 1.34× in place —
   plus margin; don't lower them). Nothing is stopped yet.
2. `stop` — wait ≤ 60 s for running turns, stop opencode, pause the
   scheduler/webhooks/delegate pollers, retire the V1 tools/plugins (backed up).
3. `copy` (copy mode only) — sqlite-backup the V1 DB to `opencode-v2.db` next to
   it; progress = bytes. The V1 DB is never written.
4. `migrate` — start V2 on that DB (`OPENCODE_DB`); V2 migrates on startup; poll
   `GET /api/experimental/migration/v1` 1/s; progress = its numerator /
   denominator / label; the ETA is derived from the measured rate.
5. `verify` — plugins active (`GET /api/plugin`), V2 session count ≥ V1's, one
   tiny turn if a Claude login exists.
6. `cutover` — persist `OPENCODE_DB` into the service env, restart opencode
   normally, wait for the migration to report `completed`, run
   `migrateLegacyWhitelists()` once (idempotent; a failure is logged, **never**
   fails the step), leave upgrade mode, resume the background pollers.

API: `GET /api/upgrade` → `{state: idle|running|failed|completed|rolled_back,
steps[], overall, etaSeconds, error}` (every mode, auth required);
`POST /api/upgrade/retry` and `/rollback` → `{ok}`; progress is also published
as `{kind:"upgrade", payload}` on `/events`. **While `state === "running"` the
box is in upgrade mode:** every route except `/auth/*`, `/api/version`,
`/api/upgrade*`, `/events` and `/push/*` answers `503 {"error":"box
upgrading","upgrade":true}` (`isUpgradeExemptPath`; a WS twin guards `/pty`).
Clients show the blocking `UpgradeGate` (desktop) / read-only state (iOS).

**Large archives (measured on a 34 GB DB).** OpenCode 2.0.30's
`GET /api/experimental/migration/v1` blocks for the WHOLE migration, and
restarting opencode discards an in-flight migration. So `migrate` (a) does NOT
restart opencode when it is RESUMING an interrupted migrate step (progress already
published) with an unchanged service definition and opencode already running — a
crash/resume must not throw away hours of work; a fresh run or a retry after a
failure always restarts, since the service may be wedged — (b) holds the status
request for up to 30 min, and (c) runs a time-based ticker that publishes the V2
session count so the UI does not look hung. A status failure that took ≥ 2 s
means opencode is alive and busy and resets the start deadline; only instant
failures (connection refused) mean it never came up.

**Where the readers find the DB on a copy-mode box.** opencode-serve gets
`OPENCODE_DB=<targetDb>` in its own service env; manta-server does not.
`opencodeDb.mjs` `resolveDbPath()` therefore resolves `MANTA_OPENCODE_DB` →
`OPENCODE_DB` → the upgrade state file's `targetDb` (only when `state` is
`completed`, `mode` is `copy` and the file exists) → the XDG/default path. Without
that step every history reader (search, ledger, optimizer) hit the untouched V1
file, failed the V2-schema guard and answered `supported:false`. Every reader goes
through `resolveDbPath()` — never locate the DB independently.

**Per-event work must be proportional to what the event changed, not to the size of a store (2026-11-30 OOM).** A box that has
been used for months carries big stores (`handoffs.json` 13 MB, `delegate-jobs.json` 7 MB). The handoff engine used to deep-clone its
whole state and queue that clone behind a serial writer on EVERY `session.deleted` — hidden one-shot sessions included — so ~500
one-shots in 30 minutes outran the writer and the queue of clones grew to the 4 GB heap limit (twice: crash, restart, crash).
Rules now: a deletion persists only when it changed something, and saves that wait behind a running one share one lazily taken
snapshot (`persist()` in `handoff/engine.mjs`, test `handoff/engine.persist.test.mjs`). Any new per-event observer must early-return
for sessions it has no state for and must never queue a full-store write per event. The memory harness
`scripts/opencode-v2/session-churn.mjs` (real opencode + real manta-server in a sandbox, hidden-session churn, `--seed-handoffs 534`)
reports the PEAK heap during the run as well as the retained one — a queue that drains afterwards still kills the process.

**Memory on a live box, measured (2026-11-30 follow-up).** manta-server's RSS ramps to 1.5–2.5 GB within ~5 minutes of every start and then
sawtooths between ~2 and ~3 GB for hours (one 11 h process stayed at 1.8–2.0 GB; the 4.2 GB peaks were the eval storm): a working set
plus garbage the 4 GB heap limit lets pile up, not a leak. The main thread is ~65–75% busy from boot, and a large part of the garbage is
three big JSON stores parsed over and over (`delegate-jobs.json` ~25×/min at 7 MB, `routines.json` ~9×/min at 3.6 MB — counted by
`scripts/opencode-v2/session-churn.mjs --idle-seconds N` with `CHURN_TRACE_READS=<file>`, which also names the call sites). The
journal now carries one `[mem]` line a minute (`memoryGauge.mjs`: heap used / limit, native memory, contexts, event-loop delay) — read
that before guessing. Two things that DO retain per session were fixed: an ended tool no longer keeps its input in the stream
interpreter (`releaseEndedTool`), and the internal-session ids are bounded (below).

**What the box's main thread spent its time on, and what it does now (2026-12-03 profile: 100% busy, p90 of a trivial request 1.3–3.5 s).** Four things, all fixed:
the jobs store (`delegate-jobs.json`, 18% in parses + 9% in strict reads: kept small and shared, see "Background delegation"), a git probe per branch for Needs you / Fleet
(19%: background + cached, see "Fleet summaries"), the compaction poller reading the whole model-ledger session list every minute (9%: `latestBySession` reads the session
metadata inside the db worker for just the candidates, `optimizer/ledgerLatestCache.mjs` remembers each candidate's newest row for 5 minutes, and a switched-off optimizer
lists no candidates at all), and the routines store (3%: see "Routines"). Measure again with `scripts/opencode-v2/store-profile.mjs --stores <dir>` (real server, sandboxed
opencode, copies of the two stores, a polling client + chat turns, an in-process CPU profile of the main thread; summarise with `cpuprofile-summary.mjs`) before assuming it is back.

**The internal-session ids are tombstones with a retirement rule (`internalSessions.mjs`).** An id means "this session is Manta's own,
never reinterpret a late event as human activity". It is dropped only when opencode confirms the session is gone (`readSession` →
`missing`, never `unknown`) on two checks at least 6 h apart; a session found again resets the clock and an existing session is never
forgotten. A 30 s poller checks 100 ids a pass, deletions seen on the event stream are checked first, and registrations that overlap a
running write share one write (group commit) instead of rewriting the list each. Test: `internalSessions.prune.test.mjs`.

**Heavy history reads never run on the main thread (post-cutover perf pass).**
manta-server's event loop is shared by every client (desktop, iOS, push), and
`node:sqlite` is synchronous, so a slow query IS a frozen server (the
2026-10-19 wedge). The real V2 history is ~34 GB and its tables have no index for
text search, tool-call scans or per-message JSON walks, so those reads are written
to be bounded instead of fast:

- `dbTasks.mjs` holds the heavy readers as `(db, args)` functions; `dbOffload.mjs`
  runs them in a `worker_thread` with its own read-only handle (`dbWorker.mjs`).
  A hard timeout abandons a wedged worker and replaces it (a native sqlite call
  cannot be interrupted); at most 2 live + 3 abandoned workers, then jobs fail
  fast and the caller degrades. `runOnHandle` runs inline for any handle that is
  not the shared one (fixtures, tests).
- `scanWindows` walks the message table in ~50-400-message TIME WINDOWS on the
  `time_created` index and stops at a deadline. A reader that runs out of budget
  returns the NEWEST part of the answer plus how to continue (`truncated:true`,
  a resume cursor) — never nothing, never a hang. Callers: ⌘F search
  (`truncated`), `box_read`'s `search_messages`, the search-index sweep, endpoint stats.
- The model ledger cache holds a HORIZON, not the whole history: a read loads
  the recent 48 h first, publishes it, then steps down through 7 d / 14 d / 30 d
  / target (each tier published), reading only the gap. It leans on
  `session.time_updated >= newest message` (measured: lag ≤ 300 ms; skipped
  sessions get a 10-minute slack). Cold wide reads: all-history 120 s in the
  worker (was 5-7 min of main-thread page queries).
- `endpointSummary` is stale-while-revalidate: a fresh reading (≥ 60 s, longer
  after a slow scan) is returned as-is, a stale one (≤ 1 h) is returned while ONE
  background refresh runs, and with nothing cached a caller waits ≤ 8 s then gets
  `{supported:false}` while the scan fills the memo.
- When adding a reader: if its SQL cannot be answered from an index within ~100 ms
  on a 34 GB DB, it belongs in `dbTasks` behind a time budget — measure it against
  the real DB read-only first (`EXPLAIN QUERY PLAN`, and a throwaway process).

A tool call whose input is a plain (non-JSON) string used to abort ANY scan that
reached it ("malformed JSON" from `json(json_extract(...))` in the part view); the
view now uses `->`, which always yields valid JSON.

**Rollback** (only from `failed`): stop V2 → drop the V2 copy → restore the V1
tools/plugins/config from the backup → start the preserved V1 binary
(`~/.opencode/bin/opencode-v1`) on the untouched V1 DB → re-install the previous
Manta release with `scripts/self-update.sh --to <sha> [--version <v>]`, the sha
coming from `~/.manta/previous-release.json`. That file is captured into the
migration state when the upgrade STARTS, because a later self-update overwrites
it. If it is missing the box is still rolled back to V1 (service, assets, DB)
and the reason is surfaced — only the release re-install is skipped. In-place
mode keeps V1's tables (V2 only adds its own), so the same path works. A failure
before `stop` never touched V1: rollback only puts the previous release back.

**Rehearse it, never on the live box.** The state machine is unit-tested with
injected I/O (`upgradeV2.test.mjs`); real runs use the sandbox harness
(`scripts/opencode-v2/sandbox.mjs`) against a synthetic V1 DB with service
control stubbed. Never point a test at `:4096` / `~/.config/opencode` /
`~/.local/share/opencode`.

## Mouse mode — design decision, do not re-litigate

**Mouse is ON through the whole pipeline (tmux + claude).** This matches what
claude does in a native terminal: wheel scrolls claude's conversation,
drag-select goes to claude.

A previous design tried to turn mouse OFF in both tmux and claude so xterm.js
could own selection and drag-select wouldn't snap. That broke wheel-scroll
inside the claude TUI: xterm.js falls back to wheel→arrow keys in alt-screen,
and claude treats up/down as prompt-history navigation. Claude even surfaces
this with a "Scroll wheel is sending arrow keys · use PgUp/PgDn to scroll"
hint, which is its way of telling you mouse forwarding is broken.

Do NOT reintroduce:
- `tmux set -g mouse off` overrides at attach time.
- `CLAUDE_CODE_DISABLE_MOUSE=1` in the claude launch command.
- xterm.js parser handlers that swallow DECSET 1000/1002/1003/1006 enables.

If a user reports drag-select "snapping to bottom" while *in shell scrollback*
(not the claude TUI), the culprit is usually a tmux `copy-pipe-and-cancel`
binding on `MouseDragEnd1Pane`. `-and-cancel` exits copy mode, which snaps
the viewport. That's a tmux-side rebinding (e.g. `copy-pipe-no-clear` plus
`set-clipboard external`), not a MantaUI-side override. The claude TUI itself
does not enter tmux copy mode for drags — claude has its own mouse tracking
and tmux passes through.

## Tmux config approach — drop-in, no surprises

MantaUI does NOT modify `~/.tmux.conf` automatically. Settings shows config
status read-only; `tmuxSetupConfig` exists but is opt-in via UI only.
Backup at `~/.tmux.conf.pre-MantaUI` on the remote if it was ever modified.

## State

- **Source of truth**: tmux on the remote. `tmux list-sessions` + `list-windows -a`.
- **Local config** (`<userData>/config.json`): `{serverUrl, boxId, boxToken, projects[{tmuxSession, defaultCwd}], chatAutoAllow, defaultModel, skillRegistryUrls, cacheTtl}`.
- **No local sessions table.** Project = tmux session, app session = tmux window.

## Patterns worth knowing

- **New window / new chat-session cwd inheritance** — every code path that
  creates a tmux window or an opencode session resolves the cwd through ONE
  helper, `resolveProjectCwd(sessionName, inputCwd)` in `buildHandlers`
  (`src/server/rpc.mjs`). It is the SOLE resolver — HTTP-only means there is no
  longer a desktop-main copy (the old `src/main/index.ts` duplicate was deleted
  with the SSH path). Applied by all four consumers: `tmux:new-session`,
  `tmux:new-window`, `opencode:fork-session`, `opencode:clear-session`.
  Precedence (BET-120): **explicit non-tilde cwd → stored project `defaultCwd`
  in config → LIVE tmux session dir (`listProjects()` first-window pane path) →
  `"~"`** as last resort. The live-tmux fallback matters because the stored
  config (`~/.manta/config.json` `projects[]`) is only populated by the
  desktop project-create flow and is empty/stale for sessions created any other
  way — without it, every new window silently dropped into `$HOME`. **Renderer
  must pass `cwd ?? ""`** (or omit it), NOT `cwd || "~"` — the literal tilde
  would defeat the resolver. Tests: `src/server/rpc.test.mjs` covers empty /
  tilde / explicit / stored-meta-precedence / live-tmux-fallback.
  - **GOTCHA — opencode does NOT reject a tilde dir; it silently corrupts
    it.** `resolveProjectCwd` deliberately returns a possibly-tilde path
    (`~/projects/x`) — it picks *which* cwd, not an absolute one. opencode's
    `session.create` requires an absolute directory and resolves a
    tilde-relative one against its OWN server process cwd (the remote
    `$HOME`), persisting the corrupt `/home/<user>/~/projects/x` into session
    metadata forever. Expansion is therefore mandatory at the **single
    creation chokepoint**, NOT in `resolveProjectCwd`: `createSession`
    (`src/server/opencode.mjs`) expands a leading `~` itself via `expandTilde`
    (from `src/shared/paths.mjs`) against the server process's own `$HOME` —
    the renderer (desktop + mobile) reaches it the same way over `/rpc`.
    `forkSession` is unaffected — it inherits the parent's directory from
    opencode and passes no cwd. Regression tests:
    `createSession expands a leading ~ …` in `src/server/opencode.test.mjs`
    (red/green verified). Do NOT "simplify" by moving expansion back into a
    caller — the chokepoint is what makes the corruption unreachable.
  - **GOTCHA — tmux does NOT expand `~` either; it silently falls back to
    `$HOME`.** `tmux new-window -c '~/foo'` and `tmux new-session -c '~/foo'`
    BOTH accept the literal tilde but resolve it against the tmux server's
    own cwd (typically `$HOME`) and exit code 0 — silently landing every
    project created with the UI's default `~` cwd in the home directory.
    This is the BET-307 tmux-side chokepoint: `tmux.mjs`'s
    `resolveCwdOrThrow` is the single place a caller-supplied cwd becomes a
    real directory handed to tmux or opencode. It expands `~` via the
    shared `expandTilde` (now living in `src/shared/paths.mjs` — three
    copies used to live in `tmux.mjs`, `opencode.mjs` and `pluginManifest.mjs`,
    all deleted) and rejects a missing directory with a loud error before
    any tmux call (and before any orphan opencode session is created in
    chatMode). Applied at exactly three sites: `newSession`, `newWindow`,
    and the exported `newWindowGetIndex` (which `rpc.mjs:363` calls
    directly for fork-session). Regression test: `resolveCwdOrThrow` cases
    in `src/server/tmux.test.mjs` + the `node -e` e2e in BET-307. Do NOT
    "simplify" by passing the cwd through unchanged — the chokepoint is
    what makes the silent `$HOME` fallback unreachable.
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
- **Messages sent while the agent is working — native steer + the server
  inbox (no abort, no client queue).** When the user submits while `running`
  is true, the message is delivered INTO the running turn by opencode itself:
  `opencodePrompt(..., { delivery: "steer" })` / `opencodeRunCommand({ ...,
  delivery: "steer" })` (`POST /api/session/{id}/prompt|command` with
  `delivery`). V2 injects it at the turn's next step, so the agent reads it
  without waiting for the whole turn and **nothing is aborted**. This replaced
  the old drain (abort at the next tool boundary + a client `messageQueue` +
  a `[running, messageQueue]` drain effect + `isDrainAbortError` suppression);
  all of that is deleted — do NOT reintroduce an abort-to-send or a client-side
  queue. Server side: `src/server/opencode.mjs` forwards `delivery` and, when
  it is set, SKIPS `syncSessionControls` (a steered message never switches the
  session's model/agent mid-turn; the pickers apply from the next idle send).

  **Enter = Now, ⌥Enter = After this turn (v2-next, D-A1).** While the agent
  runs, Enter is the steer send above ("Now"); **⌥Enter** (Alt+Enter on
  Windows/Linux) is the SAME busy send with `delivery: "queue"` — the message
  waits for the turn to end. Same refusals, same question-rejection, same one
  in flight, same draft-clearing rule: `submit(…, { delivery })` just threads the
  choice into `sendWhileBusy`. Idle, ⌥Enter is an ordinary send (identical to
  Enter; `submit` ignores `delivery` outside the busy branch). `InputArea`
  consumes the chord with `preventDefault` so macOS Option+Enter inserts nothing.
  The chord, the running hint row (`⏎ send now · ⌥⏎ after this turn`, `Alt+⏎` off
  macOS), the **Send** label (not "Queue") and the running placeholder
  ("Message the agent…") all key off one optional prop, `onSubmitAfterTurn`,
  which only the session composer passes.

  **The busy send is its own path** (`sendWhileBusy` in `ChatPanel.tsx`, the
  pure decisions in `src/renderer/inboxState.ts`), not the idle `submit()`:
  it never touches `running`, adds no optimistic transcript row (the pending
  card shows the message until it is delivered), and applies no model/agent.
  Local slash commands (`/clear`, `/fork`, `/compact`, `/help`) are REFUSED
  with a visible message ("Stop the agent or wait for it to finish before
  /clear"); an opencode `/name args` goes as a steered command. One busy send
  is in flight per panel (a second Enter is ignored; the Send button is
  disabled). The composer is cleared only AFTER the box accepted the message,
  and only if it still holds exactly the submitted draft — otherwise just the
  submitted attachments are removed and the user's newer text stays; on failure
  nothing is cleared and the error is shown. A pending **question** is rejected
  first, awaited (`rejectPendingQuestions` in `useSseBus.ts`; a card is removed
  only once ITS rejection succeeded); if that fails NOTHING is sent and the
  error is shown. A pending permission is left alone.

  **The pending card is the box's `inbox` frame, not local state.**
  `PendingMessagesCard` (`src/renderer/PendingMessagesCard.tsx`, in the same
  ambient-stack slot and priority the old "⏳ queued" card had) lists
  `inboxItems` — the box interpreter's FULL list of pending user messages for
  the session (`{epoch, rev, items}`), so it survives a reload and shows on a
  second desktop. It is seeded by `opencode:inbox` on open and on every
  `resync` (the client-synthesised events-reconnect frame).
  **Acceptance rule (K3, `acceptInbox` / `createInboxTracker`):** per session
  keep the `{epoch, rev}` shown plus a client-wide set of retired epochs; the
  same epoch replaces only with a higher `rev`; a new non-retired epoch (a
  restarted server) replaces and retires the old one; a retired epoch's payload
  is always dropped; an RPC answer requested before the latest `resync` is
  dropped (a late reply from a dead server must not overwrite the new one); and
  an answer arriving after the panel moved to another session is dropped (the
  tracker is disposed with the effect). Clients never build the list from raw
  events.

  **The card's shape (approved mockup, no reordering — D-A2).** Header
  `Pending · N message(s)` + **↑ edit last**; one row per item, oldest first:
  the text on one line with an ellipsis, then per kind: a Now (`steer`) row has
  NO badge, a quiet `sent after this step` (`runs next` once the agent is not
  running) and a bordered **Wait** button; an After this turn (`queue`) row has
  the neutral **After this turn** badge and a primary **Send now** button;
  every row has a bordered **×** (same style as Wait). When the agent is NOT
  running and at least one After item remains, a footer reads "Agent stopped —
  these are waiting. Send now, or ×." (`showStoppedFooter`). The text/label
  rules are pure helpers in `inboxState.ts`.

  **A send into a running turn shows at once.** The busy send adds a local
  "sending…" row (spinner, controls disabled) and clears the composer before
  the request goes out; a prompt carries a client-minted `msg_` id
  (`opencodePrompt(..., { delivery, messageID })`), so the box's own row
  replaces it exactly; a failed send removes the row, puts the draft and its
  attachments back (if the composer is still empty) and shows the error.
  Busy sends are chained, not refused: a second Enter goes out after the first.
  **An idle send never flashes the card**: V2 lists it in the inbox for an
  instant, but it is already the optimistic transcript row, so inbox items that
  appear during an idle send (and 3 s after) are hidden for up to 5 s
  (`cardItems` in ChatPanel).

  **Send now / Wait are N1** (`opencode:inbox-set-delivery`,
  `window.api.opencodeInboxSetDelivery({ sessionId, id, delivery })`): Send now
  asks for `steer`, Wait for `queue`. The outcome comes from authoritative
  evidence on the server and `describeInboxSetDelivery` maps it: `changed` →
  nothing more to do (the next `inbox` frame flips the badge); `delivered` →
  toast "Already sent to the agent"; `unknown` → error banner "Couldn't confirm
  the change — check the pending list"; a thrown error → an error banner with
  its message. One action in flight per row: cancel and delivery changes share
  one busy set, and a busy row's controls are all disabled.

  **× and ↑ edit last keep the cleanup spec's semantics.** Both call
  `opencode:inbox-cancel` (the ↑ key on an empty composer and the header's
  "↑ edit last" button are the same `editLastInboxItem`: the newest item not
  already being acted on), whose outcome comes from authoritative evidence only
  — `cancelled` (the text goes back to the composer for edit-last; an
  attachments note says to re-attach), `delivered` ("Already sent to the
  agent"), `unknown` ("Couldn't confirm it was cancelled — it may still be
  sent", and NOTHING is restored, since restoring could make the user send it
  twice). `describeInboxCancel` owns that mapping. Every branch reports.

  **Stop is unchanged for the user.** Esc / the stop button →
  `opencodeAbort` → V2 `POST /api/session/{id}/interrupt?resume=true`: the turn
  stops (the box's `aborted` frame shows the "Aborted" notice, as always) and
  pending *steering* input then runs as the next turn; *queued* prompts stay
  parked. Internal callers of the abort path keep `resume=false`. Nothing in the
  renderer issues an abort any more except the user's Stop, so the `aborted`
  frame is always shown.
- **Slash-command highlight + "Run in background" (v2-next Stage B, desktop).**
  Pure logic is `backgroundRun.ts` (tested); the pieces are
  `SlashComposerParts.tsx` (overlay + box) and `BackgroundCards.tsx`.
  - **Valid = `/name` at index 0** and `name` is a Manta built-in, an opencode
    command or a skill (`parseSlashToken`; a leading space, a mid-text slash, an
    unknown or partial name is not). The command list is loaded WITH the
    session directory (`opencodeCommands({directory})`, so a project's own
    commands and the box's `background` marker apply) and eagerly whenever the
    text starts with `/` — not only while the popup is open.
  - **The highlight is an overlay, never a replacement input.** The textarea
    stays the input; `SlashHighlight` mirrors it (same font / size /
    line-height / wrapping, aria-hidden, pointer-events none, scroll synced) and
    colours only the token. The token must NOT change weight or get horizontal
    padding — that moves its width and breaks character-for-character
    alignment — and its box is opaque (card colour under the accent tint) so the
    textarea's own glyphs are covered rather than doubled. Only mounted while the
    text is valid, so ordinary typing pays nothing.
  - **The box exists only for an opencode command / skill**, never a Manta
    built-in, and only where the host passes `slash` to the composer. Its checked
    state lives in ChatPanel (submit reads it) and resets whenever the box
    disappears. A command the box proved always-background (`background: true`)
    shows it checked + disabled, titled "This command always runs in the
    background".
  - **A background send is its own path** (`sendBackgroundCommand`), idle or
    busy, Enter or ⌥Enter: `opencodeRunCommand({…, background: true})` with the
    composer's model / plan agent, and NEVER a `delivery` — it must not steer the
    turn it runs beside. No optimistic row, no `setRunning`. The draft clears
    only after the box accepted it (and only if unchanged); a refusal shows its
    message and keeps the draft. It resolves `{jobId}` (the card comes from the
    job store) or nothing (an always-background command).
  - **Cards.** Running / uncertain / failed cards come from the job store
    (`jobs` with `parentSessionID === session`), rendered first in the transcript
    tail (and under the Welcome line of an empty one). "Couldn't confirm this
    started" is a card, never a spinner. A finished run is the N4
    `background-result` PART rendered by `BackgroundResultCard`; it REPLACES the
    running card, paired by `jobId` (fallback `childSessionId`), so a job never
    shows twice. A result message is a turn boundary for `computeTurnInfo` /
    `computeLiveTurn`. **Open session** calls `delegate:open-session({jobId})`
    and, on `{ok:true}`, re-lists projects and selects the window; a refusal, a
    throw or an unexpected answer shows an inline error on the card.
  - Until the shared `Api` type carries the contract members, `backgroundApi()`
    is the one typed accessor for them (`delegateOpenSession` is a literal
    channel in `httpApi.ts`).
- **TodoWrite checklist auto-dismissal** — when every item in the pinned
  `ActiveTodos` is terminal (`completed` or `cancelled`) at the moment the
  user submits their next prompt, `todosDismissed` flips true and the card
  hides until opencode emits a fresh `todo.updated`. Without this, finished
  checklists stayed pinned forever and read as "still active work". The
  `allTodosTerminal()` predicate lives in `chatUtils.ts` (tested); the
  dismissal state is local to `ChatPanel`. Reset triggers: session change,
  any incoming `todo.updated`. Do NOT clear on idle/`session.idle` —
  the user keeps the visual confirmation right up to their next turn.
- **Model persistence across sessions** — model selection is per-session in
  `localStorage` (`manta:chat:<sessionId>:model`). On `/clear`, the handler
  captures the returned `newSessionId` and copies the current override into
  the new key before calling `refresh()`. `modelOverride` initial state falls
  back to `AppConfig.defaultModel` (from store) when no localStorage entry
  exists, so new sessions pick up the global default automatically.
- **One PTY per active project**, kept mounted across renders. Switching
  between sessions inside a project uses `tmux select-window` over the
  local tmux socket (no PTY reconnect).
- **OSC 52 → Mac clipboard** via custom parser handler in `Terminal.tsx`
  (xterm.js's built-in addon-clipboard doesn't work in Electron because
  `navigator.clipboard.writeText` is gated on user gesture).
- **ResizeObserver skips fit when container is hidden** (< 50px). Without
  this, switching projects re-flows scrollback at min width.
- **Active-effect resize dance** (`Terminal.tsx`) does wide-then-narrow on
  re-activation to un-wrap lines cramped while hidden. Don't simplify this;
  a naive shrink-then-restore doesn't actually coalesce wrapped lines.
- **Shift+Enter → newline** in `Terminal.tsx`. xterm.js routes input through
  a hidden textarea; the browser default for Shift+Enter there is to insert
  `\n`, which the inner claude TUI then receives as submit. We catch the
  event in `attachCustomKeyEventHandler`, call `preventDefault()` to kill
  the textarea side, and manually `ptyWrite("\x1b\r")` — the same sequence
  iTerm2's `/terminal-setup` sends. Don't drop the `preventDefault()`.
- **Chat transcript pin-to-bottom — one explicit "following" state, not
  derived from the live scroll position (BET-933).** BET-679 moved the
  transcript to react-virtuoso; the v1–v4 hand-rolled machinery
  (`pinnedToBottom`, `prevScrollHeight`, `wasAtBottomBeforeCommit`,
  `classifyScrollForPin`) is gone. This issue removed Virtuoso's
  `followOutput` / `atBottomStateChange` / `atBottomThreshold` because
  `followOutput` reacts only to item-COUNT changes and therefore missed
  every height change (tool cards as their output streams, streaming text,
  the Footer's working indicator), silently detaching the transcript
  mid-turn with no user input — and staying detached for the rest of the
  turn.

  The replacement is one explicit follow state owned by ChatPanel
  (`followingRef` + its render mirror), turned OFF only by a scroll gesture
  that moves UP (`classifyFollowOnScroll`, threshold in
  `FOLLOW_THRESHOLD_PX`), and one auto-follow trigger
  (`totalListHeightChanged` → `scrollElementToTail`). Content growth fires
  no scroll event, so it can never flip the state.

  **State the invariant plainly, because five generations of this code have
  now got it wrong: never derive "should we follow" from "is the scroller
  at the bottom". Content growing under the user changes the latter and
  must not change the former.**

  **A scroll event is not a user gesture either — that was generation six.**
  A `scroll` event with a lower `scrollTop` was read as "the user dragged
  up", but react-virtuoso writes to the scroller itself: its *upward
  scrolling compensation* fires whenever a row above the viewport is
  re-measured (plus the unshift/`deviation` corrections). A tool card
  landing mid-turn re-measures its row, Virtuoso compensates, and the
  transcript detached with no user input at all — the "every tool call
  bounces me out and I have to click jump-to-latest" report. So the two
  signals are now separate: WHERE the scroller is (the scroll event) and
  WHETHER the user put it there. `classifyFollowOnScroll` takes a
  `userIntent` argument and only returns `false` when both agree; intent is
  a short window (`USER_SCROLL_INTENT_WINDOW_MS`) refreshed by wheel /
  touch / keydown on the scroller, plus a held-pointer flag. Landing within
  `FOLLOW_THRESHOLD_PX` of the bottom still re-attaches unconditionally.

  **Generation seven: an upward gesture stops the follow at once, and "the
  bottom" means the bottom.** While text streams, the follow writes
  `scrollTop = scrollHeight` between a wheel event and the scroll it causes,
  so the gesture's own scroll arrived back at the tail and read as "at the
  bottom" — and the old 64px re-attach band meant a slow trackpad scroll's
  first few-px step re-attached anyway. Together: scrolling up while text
  streamed was impossible. Now a wheel-up / PageUp / ArrowUp / Home / upward
  touch drag on a scrollable transcript calls `setFollowing(false)` from the
  input event itself (`isUpwardScrollGesture`), and `FOLLOW_THRESHOLD_PX` is a
  2px rounding allowance: the transcript auto-follows ONLY when it is all the
  way down.

  **Pointer intent is "a button is held", NOT "the press landed on the
  scrollbar" — the geometric test is a no-op on the primary platform.** The
  obvious discriminator is `clientX > left + clientWidth` (the gutter the
  scrollbar reserves). That works with classic scrollbars and never fires
  under **overlay** scrollbars, the macOS default, where the bar is painted
  OVER the content and `clientWidth` is the full border-box width — so a
  Mac user could not detach by dragging the scrollbar at all, while Windows
  could. Measured in headed Chromium (the probe is worth re-running before
  changing this): classic reports `clientWidth` 385 / `offsetWidth` 400,
  overlay reports 400 / 400, and BOTH dispatch `pointerdown` to the scroller
  at the same `clientX`. In the same run every scroll of a thumb drag fired
  with the button held and a plain content click fired none — so the button
  state separates them in both modes. A press that never scrolled earns
  nothing on release (`releaseUserScrollIntent`), which is what stops a
  tool-card click from vouching for the compensation its own expansion
  causes; a press that DID scroll earns the normal window, covering a quick
  track click whose scrolls land after the release.

  Two consequences worth knowing before editing this:
  - **A programmatic scroll away from the tail must now detach EXPLICITLY.**
    `scrollToMessage` (the artifacts / ⌘F deep-link jump) calls
    `setFollowing(false)` itself; it used to rely on the resulting scroll-up
    being mistaken for a gesture, which is exactly the mistake being fixed.
  - **`stickToTail` writes twice, across a frame.** Virtuoso publishes
    `totalListHeightChanged` synchronously inside the ResizeObserver tick,
    while the list padding carrying part of that height is React state that
    lands on a later commit — so the first write can read a pre-growth
    `scrollHeight` and park short of the tail. The rAF write lands on the
    real one. Both are guarded on the follow state.

  Note the tail scroll is `scrollTop = scrollHeight`, not
  `scrollToIndex({ index: "LAST" })`, because the Footer renders below the
  last item.

## New-project dialog (`Sidebar.tsx`)

Two helpers run on the server via `local.listWorktrees(cwd)` and
`local.listPathCompletions(cwd)` (HTTP `POST /rpc/local` → `src/server/local.mjs`),
both executed locally on the Linux box. No SSH hop — the server IS the box.

- **`listWorktrees(cwd)`** — `git worktree list --porcelain` in the given cwd.
  If >1 worktree, the dialog pauses to show "Detected N git worktrees.
  Open a session for each?" with Yes / Just main. On Yes, the first
  worktree becomes the tmux session's initial window; the rest are added
  as new windows. Each window's `cwd` is the worktree's own path.
- **`listPathCompletions(cwd)`** — `ls -1Ap <parent> | grep '/$'`.
  Powers the shell-style ghost-text autocomplete in the cwd input.

Locked decisions for these flows:

- **Window names use the worktree directory basename**, not the branch.
  Antoine's worktree folders are already named meaningfully
  (`ethernal`, `ethernal-marketing`); branch names lose that context.
  See `worktreeName()` in `Sidebar.tsx`. Don't "fix" this back to branch.
- **Autocomplete is shell-LCP, not first-match.** Single match → suggest
  full path + `/` (so the next Tab descends). Multiple matches with a
  longer common prefix → suggest the LCP only (never commit to one
  ambiguous sibling). No suggestion when typed is already the LCP. The
  reducer is in `refreshCwdSuggestion()`.
- **Ghost-text rendering trick**: the wrapper `<div>` carries the
  background + border, the `<input>` is `bg-transparent`, and an
  absolute-positioned overlay sits between them with the typed prefix in
  `invisible` and the suggestion tail in `text-text-faint`. Both input
  and overlay use `font-mono` so the invisible prefix and the muted
  tail align character-for-character with the caret. If you change the
  font on one, change both — or alignment drifts a pixel per character.
- The fan-out flow only fires on project create. There's no live
  re-sync if worktrees come and go later (same scope as the "live
  refresh polling" roadmap item).

## Per-window activity poller (`src/server/status.mjs`)

Runs **on the server** (the Linux box), not on the desktop. Polls every 2s via
local `tmux list-windows -a` + `tmux capture-pane -p -S -40` for every window,
then parses the captured text. No SSH hop — the server IS the box. Publishes
`WindowStatus[]` batches on the in-process bus; the desktop consumes them over
`GET /events` SSE.

Detection rules — these are **heuristics over Claude's TUI rendering**, not
a contract. They will break the next time Claude rewords its status line:

- **Running** (`BUSY_RE`): a line matching
  `^[✻✳✶✽✢·*]\s+\S+…[^\n]*\([^)\n]+·[^)\n]*\)` — spinner glyph + verb with
  Unicode ellipsis + parens-with-`·`. The `^` anchor matters: assistant
  messages and code blocks are always indented, so a chat reply that quotes
  `✻ Ruminating… (10s · ...)` does not match.
- **Done** (no match): same line becomes `✻ Cogitated for 39s` — past
  tense, no ellipsis, no parens. Requiring `…` is what distinguishes live
  from done.
- **Subagents**: `^●\s+Task\(` lines whose next ⎿ child within 3 lines is
  `⎿  Running…`. Other tool calls (Bash, Read, etc.) also briefly render
  `⎿  Running…` but they don't get counted because their parent header is
  not `Task(`. Column-0 anchor again — same self-reference trap.

If the indicator goes dark across all windows after a Claude update, dump
`tmux capture-pane -p -S -40 -t <session>:<idx>` while a window is busy and
compare against the regexes. The bottom of an alt-screen has the spinner
~10 lines above the input box, so a naive tail-line check misses it; the
regex matches anywhere in the captured body.

**Chat-mode windows are NOT served by this poller — it skips them.** Their tmux
pane runs `sleep infinity` (the holder); `capture-pane` returns blank output, so
the poller lists windows with their `@manta-session-id` stamp and captures only
unstamped (terminal) ones (`terminalTargets`). Capturing every chat window used
to cost one process spawn per window every 2 s on the server's main thread —
measured 2026-11-02 at ~64% of manta-server's main-thread time with ~50 chat
windows, and a cause of the server going unresponsive under memory pressure.
Do not reintroduce per-chat-window captures. Sidebar status for chat-mode flows through a separate
path: an `onOpencodeEvent` subscription in `App.tsx` calls
`setChatRunning(sessionId, running)` on `session.status` / `session.idle`
and `setChatAttention(sessionId, kind)` on `question.asked` /
`permission.asked` / `*.replied` / `*.rejected`. `applyStatusBatch`
preserves chat windows' prior status across poller ticks (looking up
`w.opencodeSessionId`) so the poller never clobbers the live SSE state.
Attention kinds: `"idle"` (running→idle while user wasn't on the window,
amber dot), `"question"` (Question tool blocked the turn, pulsing red
dot + `?`), `"permission"` (permission.asked blocked a tool, pulsing red
dot + `!`). `chatAutoAllow` suppresses `permission.asked` at the bus
layer in both transports, so the sidebar naturally stays quiet in trust
mode.

## Status freshness + the `/events` filter (spec 2026-11-17-ios-stability-and-status-freshness)

- **`/events` filter (C1).** A WS connection may pass `?kinds=a,b` and send `{"type":"kinds",…}` /
  `{"type":"focus","sessions":[…]}` messages; the heavy stream subs (`flush`, `toolOutput`, `messageChanged`)
  then reach it only for focused sessions. Pure logic: `createEventFilter` in `events.mjs`. The desktop sends
  neither, so it still gets everything. iOS derives its kinds from its raw-frame registrations (see
  `mobile/native/AGENTS.md`), so a new kind an iOS store consumes must be registered there or it never arrives.
- **Status is reconciled, not only event-driven.** `statusReconcile.mjs` re-reads opencode's active sessions and
  pending asks on every (re)connect and every 45 s, publishing only differences through the normal path; the
  opencode event reader aborts and reconnects after a stall (no bytes for 90 s, armed only after a heartbeat).
  Row status carries `attentionBelow` (an ask somewhere beneath the row); clients show "waiting" from
  `attention ?? attentionBelow`. Every client treats a `runningSet` frame as the start of the replay and clears
  ask badges first.
- **`status` batches are published only when they change** (plus once per new subscriber).
- **`POST /api/diagnostics/ios`** stores the iPhone's MetricKit reports (OS kills, hangs, CPU/memory/disk
  exceptions, which Crashlytics never sees) under `~/.manta/ios-diagnostics/` (500 files / 50 MiB / 30 days).

## Chat-mode windows

A second window type alongside the claude-TUI window. A tmux window running
`sleep infinity` (holder pane) with MantaUI's own React `ChatPanel` overlaid on
top, talking to an opencode session over HTTP (via manta-server).

**Recognition**: presence of `@manta-session-id` tmux user-option on the window
is THE signal the renderer uses to show `ChatPanel` instead of `Terminal`.

**Conversation search (⌘F, BET-698) is ONE server-side SQLite query** over
opencode's own store (`src/server/messageSearch.mjs` → `opencode:search-messages`),
scoped to exactly the chat windows in the sidebar and covering each one's FULL
history. The renderer (`src/renderer/SearchPalette.tsx`) holds no search logic —
it sends `{ query, sessionIds }` (active session first, then every other chat
window in sidebar order) and renders the flat returned hits grouped by session.
This replaced the old client-side transcript-not download fan-out (which capped
at 5 sessions per keystroke) and fixed the current-conversation tail-only gap. It
requires the **Node 24 box runtime** (`node:sqlite`); on an older box the channel
degrades to `{ supported:false }` and the palette shows "update the box". The DB
handle is read-only, always.

**Architecture** (HTTP-only — opencode session mgmt + SSE live server-side):
- opencode (OpenCode V2, pinned — `scripts/opencode-v2/version.mjs`) runs as a
  `systemd --user` service (`opencode-serve`) on the Linux box, port 4096, bound
  to 127.0.0.1, behind **HTTP Basic auth** (`opencode:<password>`, the password
  in `~/.manta/opencode-password`, 0600). manta-server proxies it over HTTP
  (`src/server/opencode.mjs`) — no SSH tunnel, no `-L` forward. The ONE header
  builder is `opencodeAuthHeader()` in `opencode.mjs` (async; it re-reads the
  password file on every call and caches nothing, so a file created or rotated
  after boot is picked up; `MANTA_OPENCODE_PASSWORD` overrides it in tests).
  Every other module that talks to opencode (`opencodeAdmin.mjs`, …) uses it and
  `apiUrl()` — never a second reader.
- Renderer never talks to opencode directly — only via `window.api.*`, which is
  `httpApi` (`/rpc` + `/events`) on both desktop and mobile.
- **manta-server** owns the ONE opencode event stream (`src/server/opencode.mjs`
  `subscribeEvents` → `GET /api/event`), interprets it (`streamInterp.mjs`) and
  republishes **frames** on its in-process bus; the renderer consumes them via
  `GET /events`. ChatPanel filters by sessionID. (Historical: the desktop main
  process used to own this SSE bus over an SSH forward — deleted.)
- Anthropic auth via the **`manta-claude-max`** V2 plugin
  (`docs/opencode-plugins-v2/manta-claude-max`, installed to
  `~/.config/opencode/plugins/`; Claude Max sub, `~/.claude/.credentials.json`).
  The V1 `opencode-claude-auth` plugin is retired by the upgrade.

**Key files**:

| File | What |
|---|---|
| `src/server/opencode.mjs` | opencode V2 HTTP client (Basic auth), session mgmt, the single global event stream (server-side, the sole owner) |
| `src/server/tmux.mjs` | tmux CRUD, `restampSessionId` (`@manta-session-id`), chat-holder pane, `maybeCreateChatSession` |
| `src/server/rpc.mjs` | `/rpc` channel dispatch — the `window.api` contract, server side; `resolveProjectCwd` |
| `src/server/index.mjs` | manta-server entry: `/rpc`, `/events` SSE, REST `/api/*`, WS `/pty`, auth gate |
| `src/renderer/api/httpApi.ts` | the live `window.api` on desktop + mobile (`/rpc` + `/events`) |
| `src/renderer/ChatPanel.tsx` | entire chat UI (~2285 LoC), intentionally monolithic |
| `src/renderer/App.tsx` | mounts ChatPanels keyed by session id; owns the `onOpencodeEvent` fan-out |

**AppConfig additions**: `opencodePort` (default 14096), `chatAutoAllow`
(auto-reply "always" to all permission requests — like `--dangerously-skip-permissions`).
`chatAutoAllow` does NOT apply to Question tool requests — those always need
explicit user choice. `defaultModel: { providerID, modelID }` — global default
for all new and cleared sessions; settable in Settings; `null`/absent = opencode
picks its own default. `skillRegistryUrls: string[]` — extra opencode skill
registry URLs (Settings UI), persisted to `~/.manta/config.json` via the generic
`configUpdate` channel.

**opencode.jsonc writes go through exactly ONE writer.** `editConfig` in
`src/server/providers.mjs` edits `~/.config/opencode/opencode.jsonc` surgically
with jsonc-parser (comments preserved) and then asks the running opencode to
re-read it with `POST /api/location/reload` (`reloadOpencodeConfig` in
`src/server/opencodeAdmin.mjs`). Upserts AND removals take the same path, and
neither restarts opencode, so a config change never ends an in-flight turn
(proven on the pinned binary: a turn running during the reload completes).
`reloadOpencodeConfig` never throws: opencode not listening is `ok:true,
reloaded:false` (the edit is on disk and applies at its next start); any error
status is `ok:false`. `restartOpencode` remains only for explicit user action
(Settings restart button) and the upgrade flow. V1-format keys (`provider`,
`agent`, `options.cacheControl`) are still written — V2 accepts and renames
them. There is no `PATCH /global/config` writer, no `removeConfigKeys`, no
"restart to apply" after a config edit. The one-shot V1→V2 provider cutover
(`migrateLegacyWhitelists`: a V1 `whitelist` is inert in V2, so it becomes
`models` + native `disabled` markers) runs from the upgrade's `cutover` step.
The default skill registry
(`https://antoinedc.github.io/manta-skills`) ships in the opencode binary once
the upstream PR (anomalyco/opencode#28068) lands; these are user-added extras.
`cacheTtl: "5m" | "1h"` — Anthropic prompt cache TTL (default `"5m"`).
Drives the stale-cache threshold on the SessionHeader context
pill (a stale cache tints that pill warn and shows a Clear-session block in
its popover — there is no separate cache pill; see the "Stale prompt-cache"
section below). MantaUI does NOT set `cache_control.ttl` on any request.
**NOT display-only: it changes the real wire TTL** by writing
`options.cacheControl` into opencode's own config. The default is `"5m"`
because that is what opencode sends when the key is absent, measured. Both
directions are a config edit + live reload — nothing restarts and the Settings
control carries no confirm. See "Stale prompt-cache" for the wire evidence and
what the implementation depends on.

**OpenCode V2 endpoints** (all `/api/*`, Basic auth; see
`docs/opencode-v2/spikes/` and `https://opencode.ai/v2/openapi.json`):
- Questions are **forms**: `GET /api/session/{id}/form` lists them; reply is
  `POST /api/session/{id}/form/{formID}/reply` with `{answer:{<key>:value}}`,
  reject is `DELETE`. The box maps one form field → one question
  (`src/shared/opencodeV2.mjs`) so the renderer keeps its current question shape.
- Permissions: `POST /api/session/{id}/permission/{id}/reply {decision}`
  (`always` in trust mode).
- Prompt: `POST /api/session/{id}/prompt`; abort: `POST …/interrupt`.
- `GET /vcs?directory=<cwd>` — `{branch?, default_branch?}` for the session
  cwd. **MantaUI does NOT use this.** opencode caches the branch per-worker and
  its internal watcher misses terminal-side `git checkout`s, so `/vcs`
  returns stale data forever ("main" even when HEAD is on `feature/x`) and
  the `vcs.branch.updated` SSE below never fires for those switches. The
  `opencode:vcs-branch` IPC (`window.api.opencodeVcsBranch(directory)`)
  bypasses opencode entirely: the server spawns
  `git -C <cwd> branch --show-current` locally
  (~30ms); the mobile server uses the same local spawn.
  ChatPanel polls every 5s and on every submit, so terminal-side checkouts
  reflect within one tick. If you ever need branch info elsewhere, use the
  same IPC — never call `/vcs` directly.
- **The renderer consumes box-interpreted `stream` frames, not raw opencode
  events** (`useSseBus.ts` `case "<sub>"`; the box side is
  `src/server/streamInterp.mjs`, whose header has the full V2-event → frame
  table — frame vocabulary and payloads are unchanged by the V2 cutover, spec
  K2). The ones with non-obvious UI behaviour:
  - `stepEnded` — live token/cost snapshot. `stepTokens` state is preferred over
    the transcript-scraped `latestTokens` so the SessionHeader context pill
    updates between tool calls. Its `finish` is classified via
    `classifyFinish()` into `"output-cap" | "context-wall" | "tool-cutoff" |
    null`; non-null results arrive as `truncation` frames and land in
    `finishByMessageId`, rendered as an inline orange `⚠ truncated (…)` pill on
    the matching `MessageRow`. `tool-cutoff` (max_tokens mid tool block) means
    the tool JSON is incomplete and a retry is needed.
  - `compaction` {phase: started|delta|ended} — drives the inline
    `CompactionCard`; `ended` holds "Compacted" for 2.5s. `transcriptStale`
    (sent once the compaction's execution settles) triggers the refetch.
  - `todos` — `liveTodos` state, preferred over transcript-scraped
    `activeTodos`; also resets `todosDismissed` so a fresh TodoWrite resurfaces
    the card.
  - `retry` — drives the `RetryCard` (`attempt`, `message`, optional `action`);
    cleared on the next running/step frame.
  - `commandExecuted` — `{messageID, name, arguments}` for a slash command's USER
    message, emitted by the box once it has attributed that message (see
    "Command origin" below); populates `commandByMessageId` so `MessageRow`
    shows the collapsed `› ▸ /name args` `UserCommandBar` instead of the
    expanded template as the user's turn.
  - `inbox` — the full pending-message list (see "Messages sent while the agent
    is working"); applied under the epoch/rev acceptance rule.
  - `questions` / `permissions` / `attention` — the Question and Permission
    cards and the sidebar badge.
  - `childSession` / `subagent.child` — subagent wiring (see "Subagent rendering").
  - Branch: still the local `git branch --show-current` poll (see `/vcs` note);
    the `vcs.branch.updated` event is not consumed.

The `QuestionCard` component (bottom of `ChatPanel.tsx`) renders above
`PermissionCard`. Each card shows question header + body text, clickable option
buttons (toggleable multi-select when `multiple:true`), an **always-shown**
free-text input ("Or type your own answer…"), and Submit / Cancel. The
free-text box is no longer gated on opencode's `custom:true` flag — the user
can type a custom reply for ANY question (desktop + mobile, since mobile reuses
this component). On submit, typed text is appended AFTER any selected option
labels for that question (`buildQuestionAnswers` in `chatUtils.ts`, pure +
tested), so a picked option and a typed clarification both reach the model;
Enter in the input submits when the whole request is answerable. Submit is
disabled until every question has at least one selection or non-empty typed
text (`canSubmitQuestion`, also pure + tested).

**Pattern: live-event state preferred over transcript-derived `useMemo`.**
The transcript only refreshes on the 300ms debounced refetch — a long tool
roundtrip leaves footers and cards stale until the next part arrives.
Several `useMemo` selectors over `messages` now check a "live" state first
and fall back to the message scan:
- `latestTokens` prefers `stepTokens` (from the `stepEnded` frame)
- `activeTodos` prefers `liveTodos` (from the `todos` frame)
- `branch` is pure state (initial fetch + 5s poll + submit refetch +
  see `/vcs` note above)
- `finishByMessageId` is pure state (from `truncation` frames) — survives refetch because the canonical messages
  payload doesn't carry per-step finish metadata.
- `commandByMessageId` is pure state (from the `commandExecuted` frame) — it
  covers the moment between the frame and the next refetch; the durable source
  is `info.command` on the message itself (below).
When adding a new live-event consumer in ChatPanel, follow the same shape:
`useState` reset on session change, set in the frame handler, consumed via a
`liveX ?? transcript-derived` selector. Don't try to mutate messages
in-place — the canonical refetch will overwrite you.

**Command origin — recorded by the box, not guessed by the renderer.** V2
stores a slash command's message as a plain user message holding the expanded
template, with no marker (and `GET /api/command` returns no template). The box
therefore records, per command it runs, which user message came from which
`/name args` (`src/server/commandOrigins.mjs`, durable), and stamps
`info.command = { name, arguments }` onto that message in `opencode:messages` /
`opencode:message`; it also emits the `commandExecuted` frame. `userCommandInfo`
(ChatPanel, panel-scope memo) prefers `info.command`, then the live
`commandByMessageId` entry for the USER message id. There is NO text-matching
fallback any more (`detectCommandFromText` / template-prefix matching are
deleted: V2 has no templates). A command message the box could not attribute
unambiguously is deliberately left untagged and shows its full text — wrong
attribution is worse than none, so do not add a renderer-side heuristic.

**ContextBar — lives in the SessionHeader (`SessionHeader.tsx`, the row at
the top of the pane), not the composer footer.** What AGENTS.md calls the
"context bar" is the context pill at the right of the session header: a mini
segmented bar inside the pill plus a larger segmented bar + full breakdown in
its click-to-open popover. The stale-cache warning is part of that same pill
(see below), not a separate element.

**ContextBar denominator is the active model's real `limit.context`**, not
a hardcoded 200k. `resolveContextLimit(activeModel)` reads
`model.limit.context` (Opus 4.7 = 1M, Sonnet 4 = 200k) so the bar reflects
what the provider will actually accept; falls back to `ASSUMED_CONTEXT_TOKENS`
(200k) only when no model is selected yet. Tooltip at ≥90% surfaces
"consider /compact soon"; at 100% says "Compact recommended". If you add
a new place that shows ctx %, use the same helper — don't reintroduce the
200k hardcode.

**ContextBar numerator = input + cache.read + cache.write** (all three
Anthropic input buckets are disjoint and ALL consume the request's context
window). Earlier code used `input + cache.read` and under-counted on
cache-warming turns. Math + per-segment widths live in
`computeContextBreakdown()` in `chatUtils.ts` (tested). The bar is
SEGMENTED: fresh-input slice in the stage color, cache.write slice in
amber (`#f59e0b`), cache.read slice in teal (`#0ea5a4`). (The older mobile-CSS
hiding of the bar via a `span[class*="w-24"]` selector is gone — that
`mobile.css` and the class were retired with BET-559/578; nothing hides the
bar today.)

**Stale prompt-cache — a warn-toned context pill plus a block in its
popover.** There is no separate cache pill in the composer footer any more;
staleness is surfaced entirely by the SessionHeader context pill (BET-415
moved it into the header with the rest of session state). Anthropic's prompt
cache has a sliding TTL (5m default, 1h opt-in via `cache_control.ttl`).
When the session has been idle past the TTL, the next user message re-bills
the entire cached prefix as `cache_creation_input_tokens` (full rate + 25%
for 5m, 2× for 1h). The SessionHeader `ContextPill` (`SessionHeader.tsx`)
renders when stale by flipping its pill tone from neutral to `warn` and, in
the popover, showing a "cache went stale … clearing saves Nk tokens" block
with a **Clear session** button. The warn state matches when:
`!running && idleMs >= ttlMs && cachedTokens >= STALE_CACHE_MIN_TOKENS`
(5k). The TTL is **NOT set by MantaUI** — MantaUI only predicts staleness
from `AppConfig.cacheTtl` ("5m" | "1h", default **"5m"**, in Settings).

**cacheTtl is a REAL setting — it changes what Anthropic is asked for, not
just what the pill predicts (BET-1336).** opencode stamps its own cache
breakpoints `{type:"ephemeral"}` with **no `ttl` field**, so left alone
Anthropic applies its default 5-minute TTL — measured on the wire:
`usage.cache_creation.ephemeral_5m_input_tokens: 4421`,
`ephemeral_1h_input_tokens: 0`. That is why **"5m" is the default and is
expressed as the config key being ABSENT**.

**"1h" is applied by writing a per-model `cacheControl` into opencode's own
config** (`provider.<id>.models.<model>.options.cacheControl =
{type:"ephemeral", ttl:"1h"}`; V2 loads it as
`providers.<id>.models.<model>.settings.cacheControl`, either spelling is
read), which V2 turns into a **top-level** `cache_control` on the request. The
machinery is `selectCacheTtlTargets` / `planCacheTtlOps` / `syncCacheTtl` /
`readCacheTtl` in `src/server/providers.mjs`, driven from the `config:update`
and `config:get` channels in `rpc.mjs`.

What the implementation depends on (change any of them and this breaks):

1. **The top-level `cache_control` is ADDED to opencode's own breakpoints (V2),
   and Anthropic allows only 4 per request.** A tool-bearing request is already
   at 4, so a raw 1h makes it 5 and Anthropic answers HTTP 400 "A maximum of 4
   blocks with cache_control may be provided. Found 5." The **`manta-claude-max`
   plugin folds it in** (`normalizeCacheControl` in
   `docs/opencode-plugins-v2/manta-claude-max/lib/body.ts`, run after its other
   body rewrites): when both a top-level and block-level breakpoints exist it
   drops the top-level one and gives its ttl to every block-level one (same ttl
   everywhere, so Anthropic's "1h must not follow 5m" ordering holds); with no
   block-level breakpoints the top-level one is left alone; unparseable bodies
   pass through. **1h is only safe on tool turns while that plugin is loaded.**
   Harness proof: `scripts/opencode-v2/cache-breakpoints.e2e.mjs`.
2. **"5m" REMOVES the key**, never writes `ttl:"5m"` (absent keeps opencode's own
   default breakpoints).
3. **The option is per-MODEL** (provider-level settings are not passed through),
   so the setting fans out over the Anthropic-SDK models V2 lists
   (`ANTHROPIC_PACKAGE_RE` on `GET /api/model`'s `package`). The target set is
   exact; anything else would be a stray option.
4. **Writes AND removals hot-apply** — a config-file edit + `POST
   /api/location/reload`, never a restart — so 1h→5m no longer ends in-flight
   turns, `syncCacheTtl.restarted` is always false, and the Settings control has
   no confirm dialog (its help text no longer warns about a restart).
5. **Reconciliation has a DIRECTION rule.** manta's stored value is the user's
   INTENT, opencode's config is the mechanism. On read (`config:get`), stored
   "1h" with opencode unset is APPLIED; any other disagreement adopts opencode's
   value into the mirror, because a read must not silently rewrite opencode's
   config.

**History note:** BET-1334 deleted this setting and replaced it with a TTL
measured from the message ledger, on the reasoning that it asked users to
guess another program's internals. That reasoning applied to the OLD
display-only control and no longer holds — the control now SETS those
internals rather than guessing them. BET-1336 reverted that removal and wired
the control for real; do not re-remove it without a way for a user to actually
choose a 1-hour cache.

The predicate (`computeStaleCache`), TTL → ms (`selectCacheTtlMs`), and
"last assistant completion" selector (`selectLastAssistantCompletion`)
are pure + tested in `chatUtils.ts`. ChatPanel runs a 10s
`setInterval` (gated on `!running && lastCompleted != null &&
cachedTokens >= min`) to re-evaluate the predicate over time without
remounting; same pattern as the RunningIndicator's 1s elapsed-time tick
but coarser since staleness is a 5-min / 1-hr scale.

**Composer meta row — what it actually owns today.** The composer
(`InputArea.tsx`) below the session header owns COMPOSING only. Its meta
footer row holds: the model picker (model + effort + fast-toggle, inside
`ModelPicker`), the mic and attach buttons (input-mode affordances), and on
the right the usage dial (`UsageDial`) plus the ⏰ schedules / 🔑 secrets /
🪝 webhooks `SessionToolbar` buttons, with a transient voice/running status
string ("transcribing… · esc cancels" / "recording · ⏎ send · ⇧⌘M stop ·
space pause · esc cancel" / "esc · interrupt") appearing while voice or a turn is active.
A trust toggle ("Permissions on — click to bypass" / "Bypassing permissions")
sits on its own row beneath the footer. Status that describes the SESSION
(branch, context pill, stale-cache warning, fork/compact/clear/delete) lives
in the SessionHeader, not here — BET-415's organising split.

**Text-delta streaming (V2: phrase-level, no renderer buffer).** V2 emits text
deltas at phrase level, not character-by-character, so the old renderer-side
buffering (accumulate deltas, flush on paragraph / closed-fence boundaries with
a max-age fallback, force-flush before refetches) is gone — do not reintroduce
it. The box interpreter (`src/server/streamInterp.mjs`, "V2 deltas are
phrase-level: no buffering") forwards each delta as a `flush` frame
`{messageID, partID, field, text}`, and `useSseBus` applies it directly through
`applyStreamFlush` (`useTranscriptState.ts`), which splices the text into the
loaded part with the pure `mergeBufferedDeltas` (`src/shared/streamInterpretation.mjs`).

Race tolerance: if a `flush` arrives before the part's snapshot is loaded
(`mergeBufferedDeltas` reports the partID as unmatched), the handler calls
`scheduleRefetch()`; the refetch creates the part, and the next frame merges
cleanly. A panel that is not the active one records `refetchOwedWhileInactive`
instead of re-rendering a transcript nobody sees, and catches up on
re-activation. `messageChanged` frames (coalesced to ≤1 per message per 100 ms)
drive the targeted per-message refetch for everything that is not streamed text.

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

`@`-typeahead file lookup is debounced 80ms (`fileSearchTimer`) so a
fast typist doesn't pile up parallel HTTP `opencodeFindFiles`
requests; the seq guard remains so any stale response is discarded.

**Typed `session.error` names.** The `session.error` handler switches on
`err.name` to prepend a context-appropriate prefix before the raw message:
`ProviderAuthError` → "Auth error: …", `ContextOverflowError` → "Context
full — try /compact: …", `MessageOutputLengthError` → "Response truncated
(hit output limit)", `StructuredOutputError`, `ApiError`. Add new branches
when opencode introduces new error class names; unknown names fall through
to the raw message.

**Live tool output (shell tailing) — polled by the box from `/api/shell`.**
V2 pushes no per-chunk shell event. When a `session.tool.progress` event names
`metadata.shellID`, `streamInterp.mjs` polls `GET
/api/shell/{id}/output?cursor=<n>` (`readShellOutput` in `opencode.mjs`, with
`location[directory]=` from the event) every `SHELL_POLL_MS` = 250 ms until the
tool ends, and emits **`toolOutput`** frames carrying only the NEW chunk
(`{sessionId, idx, text}`; cursor-based, never the full output). Each tool is
capped at `MAX_TOOL_OUTPUT_CHARS` = 20 000 characters, after which one
`… [output truncated]` marker is sent and the rest is dropped (an endless
`yes` can't balloon the device stream). A 404 means the shell is already gone —
the final output still arrives with the tool result. The renderer appends
`toolOutput` chunks to the running tool's body (`resolveToolOutput` →
`BashBody` → `ConnectorOutput` pin-to-bottom) and prefers the completed
`state.output` once the tool part carries it. The old failure modes (message
id read from the wrong event path, a starved 300 ms refetch debounce) were
about raw V1 `message.part.updated` traffic; the per-message splice max-wait
(`SPLICE_MAX_WAIT_MS = 250` in `useTranscriptState.ts`) remains for the
transcript refetch path. To debug "bash shows nothing until the end": confirm
the box emits `toolOutput` frames for the turn (`/events`), and that the
`shellID` poll isn't 404ing.

**One global event stream, Basic auth (replaces the V1 per-directory scope).**
V2 session routes take the session id alone — no `?directory=` scope — and ONE
`GET /api/event` stream carries every session of every directory (events carry
`location` when a directory matters). `subscribeEvents` in
`src/server/opencode.mjs` owns it: Basic auth (`opencodeAuthHeader()`), SSE
framing, reconnect after 1.5 s on any drop. The V1 machinery — per-directory
streams, directory listeners, the readiness gate, stream refcounting — is
deleted; do not reintroduce it.

- **No replay.** Every (re)connect calls `onConnect({reconnect})`; on a
  reconnect the pump in `index.mjs` (`resyncAfterReconnect`) re-reads, for
  every session the interpreter knows, whether it is running and what asks are
  pending, and tells clients to refetch — a gap in the stream can't leave a
  stale transcript or a stuck running dot.
- `sessionDirectoryCache` in `opencode.mjs` survives only as a lookup table
  (session → directory, filled by `createSession`/`forkSession`/list calls) for
  callers that want a directory without a round trip
  (`knownSessionDirectories` for the seat-retry sweep, `cachedSessionDirectory`,
  `listSessionStatuses`). It has no listeners and drives no streams.
- Symptom if events stop: the user message shows optimistically, the assistant
  turn stays blank, no JS errors, while the transcript fetch shows the reply was
  persisted. Check manta-server's logs for the pump's reconnect lines and
  `curl -sN -u "opencode:$(cat ~/.manta/opencode-password)" http://127.0.0.1:4096/api/event`
  (heartbeat comments `: heartbeat`, then `data:` frames while a prompt runs).
- Sessions persist FileParts forever. A bad-mime FilePart (e.g. `application/json`)
  in history causes every subsequent Anthropic call to fail. Fix:
  `DELETE /session/{sid}/message/{mid}/part/{pid}` on each offender.
- `opencodeVcsBranch` returns `null` for non-git cwds, detached HEAD,
  empty cwd, or transport failure. The renderer renders nothing for `null`
  (the `⎇ <branch>` indicator is gated on truthy branch). Don't treat
  `null` as an error.

## Subagent rendering (read-only, Phase 1)

When the parent agent invokes the `task` tool, opencode spawns a CHILD
session and runs the subagent inside it. On OpenCode V2 the child's events
arrive on the **same single global `/api/event` stream** as the parent's, with
the child's `sessionID`; the box interprets them (`session.created{parentID}` →
a `childSession` frame published under the PARENT, `session.tool.progress` on a
task tool → `subagent`/`subagent.child` frames) and the renderer keeps routing
by the child-id allowlist below. The `{info, parts}` transcript shape in the
wire block below is what `opencode:messages` still returns — built server-side
from V2's timeline (`mapTimeline` in `src/shared/opencodeV2.mjs`, spec K2) —
so the transcript-derived child-id discovery below is unchanged. Phase 1 renders the subagent
inline (collapsed by default, expand for full child transcript) without
spawning a tmux window for it. Phase 2 ("Open as session") is the open
work bullet at the bottom — promotes the child into its own chat-mode
window.

**Wire shape — verified live + against OpenAPI** (`/doc` endpoint, opencode
v2):

```js
// Parent's task tool part:
{ type: "tool", tool: "task", callID: "toolu_…", state: {
    status: "pending" | "running" | "completed" | "error",
    title: "Find skill loading code",        // opencode-generated
    input: { description, prompt, subagent_type },
    output: "I now have…",                    // present when completed
    metadata: {
      parentSessionId: "ses_parent",          // ourselves
      sessionId:       "ses_child",           // ← child id, present from
                                              //   first metadata write
      model: { providerID, modelID },
      truncated: false,
    },
    time: { start, end },                     // end set on completion
} }
```

**Child id discovery — two converging sources:**
1. `collectChildSessionIds(messages)` walks the transcript for
   `state.metadata.sessionId` on every task part. Used to seed the
   `childSessionIds` allowlist on initial fetch AND every refetch.
2. The `childSession` frame (from V2 `session.created{parentID}`) is published
   by the box under the PARENT's session id, so it passes the filter below and
   adds the new child id to the allowlist (covers the brief window before the
   parent's task part is stamped). The old registration-before-filter trap
   (a raw `session.created` carrying the CHILD's id) is gone with raw-event
   consumption.

**The sessionID filter** (in the `useSseBus.ts` frame handler) is 3-state, not
2-state:
- `ev.sessionId === sessionId` → main session frame, normal handling.
- `ev.sessionId ∈ childSessionIds` → CHILD frame, routed to `handleChildFrame`
  (re-fetches the child's transcript when its card is expanded; updates
  `liveChildStatus`; triggers a parent refetch so the task part's
  `state.status` flips).
- otherwise → dropped.

**State pattern matches the "live-event preferred" rule** from the rest of
ChatPanel:
- `childSessionIds: Ref<Set<string>>` — allowlist consulted by the SSE
  handler; a ref so the closure reads current value without resubscribing.
- `childMessages: Map<childId, OpencodeMessage[]>` — lazily fetched on
  first expand; refetched (300ms debounce) on subsequent SSE traffic
  while expanded; ALSO refetched on re-expand when the child is still
  running (the cached snapshot would otherwise be stale until the next
  live event hits the now-expanded card).
- `liveChildStatus: Map<childId, "running"|"idle">` — overrides the
  parent's stale `state.status` snapshot for the header badge.
- `expandedTasks: Set<childId>` + `expandedTasksRef` mirror — the SSE
  handler gates per-child refetches on whether the card is expanded
  (closed cards don't burn fetch traffic).

**TaskContext** (provided by ChatPanel around the scroll container) is
how `TaskBody` reads this state without breaking the existing
MessageRow/AssistantPart/ToolCall/ToolBody memo chain. **Don't pass the
context value as a prop** — `taskContextValue` is memoized for keystroke
stability; provider value identity is what matters.

**Sidebar `·N` indicator for chat-mode subagents** flows through a new
`setChatSubagents(sessionId, count)` store action (mirrors
`setChatRunning` / `setChatAttention`). ChatPanel pushes
`countRunningSubagents(messages, liveChildStatus)` via a 1-effect
derivation. The store no-ops when the count is unchanged (perf:
ChatPanel re-derives on every message update, which is many per second
during streaming). The TUI poller's regex can't see chat-mode panes
(holder pane runs `sleep infinity`), so this is the **sole** update
path for the chat-window `·N` count.

**Helpers** (all pure + tested in `chatUtils.ts`):
- `extractSubagentInfo(part)` — returns `SubagentInfo | null`. Null when
  not a task part OR when `state.metadata.sessionId` isn't stamped yet
  (the pre-stamp window). Brittle on the wire format — if a test on this
  fails, opencode changed the task tool's metadata shape.
- `collectChildSessionIds(messages)` — for seeding the allowlist.
- `countRunningSubagents(messages, liveStatus)` — for the sidebar count.
  Live `idle` overrides transcript `running` (covers the stale-snapshot
  case); live `running` overrides transcript `completed` (covers the
  refetch-race case); missing live falls back to transcript.
- `summarizeChildSession(childMessages)` — `{toolCount, lastToolName,
  tokens}` for the collapsed header.

**What is NOT handled in Phase 1:**
- Nested subagents (sub-subagents) render recursively today because
  `TaskBody` re-enters the same `ToolBody` switch, but the second-level
  collapsed header is visually identical to the first — could become
  confusing on deep trees. No depth limit imposed.
- Permission/question requests originating in a child session are NOT
  surfaced in the parent's `PermissionCard` / `QuestionCard`. They reach
  the renderer (we no longer drop them via the filter), but the existing
  cards key on the parent's sessionId. Future: tag with "from subagent: X".
- "Open as session" — see the open-work bullet at the bottom.

## Voice / speech-to-text (Groq)

Push-to-talk mic button in the chat input. Hold = record, release = send to
transcription; tap toggles recording on/off. The transcript is inserted at
the caret as plain dictation. **There is no command/classifier mode.** The
former rules-first classifier, its Groq LLM fallback, `VoiceAction`
dispatch, and the `manta-voice-app-action` `CustomEvent` were removed from
the codebase — `src/shared/voiceClassifier.mjs` and the `voiceCommandModel`
setting no longer exist. Do not reintroduce them.

**Audio pipeline (identical on both transports):**
1. `useVoiceRecorder` (`src/renderer/voice.ts`) drives a `MediaRecorder`
   over `getUserMedia({audio:true})`. Mime selection prefers
   `audio/webm;codecs=opus` (Chromium), falls back to `audio/mp4` (iOS
   WKWebView — the only thing Apple ships).
2. On release, `window.api.voiceTranscribe({buffer, mime})` ships the
   `ArrayBuffer` to main/server. The mobile HTTP shim base64-encodes the
   buffer because the RPC body is JSON; `rpc.mjs` decodes back to a
   `Buffer`.
3. `src/shared/groq.mjs` (a transcription-only client — it exports exactly
   `filenameFor` and `transcribeAudio`, no chat/completions call) POSTs
   multipart to `https://api.groq.com/openai/v1/audio/transcriptions`
   with the configured key + model (default `whisper-large-v3-turbo`).

The Groq API key stays on main/server — the renderer only ever sends audio
bytes and receives the transcript back.

**Settings:** `groqApiKey` (gates the mic button — empty = hidden) and
`voiceTranscriptionModel`. Both live in AppConfig and the store; UI in
`Settings.tsx` and `MobileSettings.tsx`. Stored plaintext, same as other
MantaUI credentials.

**Mobile permissions:** `RECORD_AUDIO` + `MODIFY_AUDIO_SETTINGS` in
`mobile/android/.../AndroidManifest.xml`; `NSMicrophoneUsageDescription`
in `mobile/ios/.../Info.plist`. Without these the first
`getUserMedia({audio:true})` call insta-rejects with `NotAllowedError`
before the OS prompt fires.

**Pure helpers (tested):** recording + timing in `src/renderer/voice.ts`
(tested by `src/renderer/voice.test.ts`): `VoicePhase`, `VoiceArtifact`,
`elapsedReset/Current/Pause/Resume`, `nearLimitAt`, `isTooShort`,
`pickRecorderMime`, `useVoiceRecorder`. (`fuzzyMatchModel` lives in
`src/shared/modelGuide.mjs`, used by app control — it is not part of the
recorder and is not exported from `voice.ts`.)

**Locked decisions (recorder):**
- **`MediaRecorder.start(250)` timeslice** — without it, iOS WKWebView
  17.x sometimes delivers the final `dataavailable` AFTER `onstop`,
  leaving an empty chunks array. 250ms forces periodic emission. The
  chunks just concatenate in the Blob constructor.
- **Cancel checked AFTER `getUserMedia` resolves** — a fast press
  release (cancel before mic permission resolves) used to leave the
  recorder running until the 60s `maxDurationMs` cap. We check
  `cancelledRef.current` between the await and the recorder
  construction; if true, tear the stream tracks down and bail.
- **Phase guard uses a ref, not state** — `phaseRef.current` is
  updated synchronously by `setPhaseSync` so two `pointerdown` events
  inside the same React commit can't both pass the re-entrancy guard.
- Batch transcription (no streaming) — Groq's HTTP API has no native
  streaming STT endpoint and short clips return in ~200-500ms. Don't
  reintroduce a chunked-streaming spike; it under-delivered vs the
  added complexity in spike testing.

## File upload paths (chat-mode)

Three upload paths all land in `~/.manta-uploads/<session>/<ts>/` on the remote:

1. **Drag-drop** — `image/*`, PDF, audio, video → FilePart chip.
   Everything else → `@<abs-path>` text appended to textarea.
2. **Paste** (`⌘V` in chat input) — intercepts `image/*` clipboard items,
    calls `uploadBuffer` IPC (bytes → Mac tmpfile → HTTP `POST /api/upload`).
    Same chip as drag-drop.
3. **Screenshot detector** — two parallel paths in `main/index.ts`:
   - *Clipboard poller* (500ms): fingerprints clipboard via `availableFormats()`
     + image size. Fires on `⌘⇧Control+3/4`. Pushes `screenshotDetected` IPC.
   - *Desktop watcher* (`fs.watch ~/Desktop`): matches
     `Screenshot YYYY-MM-DD at HH.MM.SS.png`. Fires on `⌘⇧3/4`. 300ms settle
     delay before pushing.
   ChatPanel shows a toast: "Screenshot in clipboard" / "Screenshot: <name>"
   with "Add to chat" (uploads + chip) and "×" dismiss.
   **Do NOT add `document.hidden` check** — MantaUI loses focus during the screenshot
   gesture so the event would always be dropped.

`uploadBuffer` (`src/renderer/api/httpApi.ts`): POSTs the `ArrayBuffer` bytes
straight to manta-server `POST /api/upload?session=<name>` with the Bearer token;
the server writes `~/.manta-uploads/<session>/<batch>/<filename>` and returns the
absolute remote path. (Historical: the deleted desktop-SSH `pty.ts` version
staged a Mac tmpfile + scp + remote `mv`; HTTP-only sends bytes directly.)

## Subagent management — auto-register + activation toggle (BET-123)

Settings → AI tab → `SubagentsCard` (mounts after `ProvidersCard`; **desktop
only**, same as BET-121 — not in `MobileSettings.tsx`). opencode's `task` tool
has no `model` argument; the only way to run a subagent on a chosen model is a
NAMED agent in `opencode.jsonc`'s `agent` key, dispatched via
`task(subagent_type: "<name>")`. On V2 an `agent` write is a config-file edit
followed by `POST /api/location/reload`, so it applies live — no restart, no
running turn ends.

**Maximally permissive, not opt-in.** Every model in
`window.api.opencodeModels()` gets an `agent` block automatically; the user
DEACTIVATES the ones they don't want, rather than hand-picking which to add.
One row per model, sourced from the model list — NOT from the configured
agent blocks — so a not-yet-registered model still shows up.

- **Naming**: `deriveSubagentName(providerID, modelID, taken)` in
  `src/shared/subagentSync.mjs` (pure, tested). Prefers the `modelGuide.mjs`
  catalog family key (`haiku`, `sonnet`, `gpt-4o`, ...) via the exported
  `familyKey()`; falls back to a slugified modelID, then providerID, then
  `"model"`. Collisions get a numeric suffix (`-2`, `-3`, ...), case-
  insensitive against the taken set.
- **Deactivation = the agent block is ABSENT from opencode.jsonc**, not a
  flag inside it (an `agent` block can't safely carry arbitrary MantaUI metadata
  without risking opencode rejecting unknown keys). The set of deactivated
  models is MantaUI-side state: `AppConfig.deactivatedSubagents: string[]`
  (`"providerID/modelID"` strings), persisted through the EXISTING
  `configGet`/`configUpdate` channels — no dedicated IPC channel was added
  for this; it's exactly a plain config field, same as `skillRegistryUrls`.
  NOT in `sharedConfig.mjs`'s `SHARED_CONFIG_KEYS` (device-local for now,
  matching that module's device-local-by-default stance for anything not
  explicitly listed there).
- **Reconciliation**: `reconcileSubagents({models, existingAgents,
  deactivated})` in `src/shared/subagentSync.mjs` (pure, tested) diffs the
  model list against the configured blocks + the deactivated set →
  `{upsert, remove}`. A model already registered is left untouched (preserves
  a user-renamed name/description); a block whose `model` doesn't match any
  known model is NEVER touched (a user's hand-made agent survives). The I/O
  wrapper `syncSubagents({models, deactivated})` in `src/server/providers.mjs`
  reads `opencode.jsonc`, reconciles, and applies via the EXISTING
  `setSubagents` writer (the single config writer: file edit + reload, see
  the AppConfig section above). A deactivated model's block is removed from
  opencode.jsonc by the same writer — upserts and removes alike hot-apply. No-op diffs skip
  the write
  entirely, so it's safe to call on every card open AND every activation
  toggle (`opencode:sync-subagents` RPC channel — mirrors `get`/`set-subagents`
  1:1). Idempotent: running it twice against its own output is a no-op.
- **Restart**: `opencode:restart` (`src/server/opencodeAdmin.mjs`,
  `restartOpencode()`) runs `systemctl --user restart opencode-serve` via
  `execFile` with a fixed argv array (never a shell string — no injection
  surface; it takes no external input). This is opencode's OWN systemd service,
  **separate from manta-server**, and restarting it DOES drop every in-flight
  opencode turn across every chat-mode window. Since V2 it is reserved for
  explicit user action (the Settings restart affordance, the provider connect
  flow that must re-auth) and the upgrade flow — a subagent or any other
  config edit never triggers it.
- Desktop reaches all of this the same way as every other opencode/data
  channel post-pairing: `window.api` is swapped to `httpApi` in `main.tsx`
  (`/rpc` to manta-server), so there is no separate Electron `ipcMain.handle`
  wiring for subagent channels — the `preload/index.ts` methods exist only as
  the `Api` type source + a residual pre-HTTP-mode implementation.
- Context-size badge (`Nk`) is `formatModelContextSize()` in `chatUtils.ts`
  (tested) — the single source for the `Math.round(context/1000)k`
  expression; `ModelPicker.tsx` and `SubagentsCard.tsx` both import it rather
  than re-deriving.
- Tests: `src/shared/subagentSync.test.ts` (naming + reconcile, 18),
  `src/server/providers.test.mjs` `syncSubagents` describe block (7),
  `src/server/opencodeAdmin.test.mjs` (restart, 3), `formatModelContextSize`
   in `chatUtils.test.ts` (2). All pure/injected-I/O — no real opencode.jsonc
   or systemctl call in the suite.

## iOS crash reporting — Firebase Crashlytics (replaced PLCrashReporter)

Crash capture for the native app (`mobile/native`) is **Firebase Crashlytics**.
It replaced PLCrashReporter on 2026-08-13. Do not run both.

- **Why not both.** Both install Mach exception handlers and compete for the
  same task-level exception port. They chain unreliably and the loser silently
  drops the crash — you get a crash reporter that is quiet exactly when it
  matters. Firebase's own docs warn against a second reporter. If you want the
  old box-upload behaviour back, REMOVE Crashlytics first.
- **What was deleted**: `mobile/native/MantaUI/CrashReports.swift` (PLCrashReporter
  capture + `uploadPending` → `POST /api/upload` into `~/.manta-uploads/crash/`)
  and the `CrashReporter` SPM package. There is no longer a crash path to the
  box; reports go to the Firebase console and are readable by an agent through
  the Firebase MCP server's `crashlytics_*` tools.
- **Wiring is one call**: `FirebaseApp.configure()` in `MantaUIApp.init()`.
  Crashlytics installs its handlers as a side effect — there is no "start"
  call, and no upload call anywhere. A crash is written on-device in the dying
  process and sent by the SDK on the **next launch**.
- **Three project.yml settings are load-bearing, and each fails silently-ish:**
  - `OTHER_LDFLAGS: -ObjC` — without it the linker strips Firebase's Obj-C
    categories and you get a runtime selector-not-found crash, not a link error.
  - `DEBUG_INFORMATION_FORMAT: dwarf-with-dsym` on **base**, not just Release.
    Xcode's Debug default is plain `dwarf`, which produces NO dSYM — and the
    `ios-mantaui` plugin installs a **Debug** build, so the default would mean
    every crash off the phone came back as raw addresses.
  - The `Crashlytics dSYM upload` entry must stay in **`postBuildScripts`** so
    it is the LAST build phase; Crashlytics cannot process dSYMs otherwise. Its
    `inputFiles` list is not decoration — with User Script Sandboxing on, Xcode
    only lets the script read files declared there.
- **The phase calls `upload-symbols` DIRECTLY, not Firebase's documented
  `Crashlytics/run` wrapper. Do not "fix" it back.** `run` was used first and
  silently uploaded NOTHING: the phase executed, the build was green, and the
  console still said "2 unprocessed crashes — upload 1 dSYM file", with no
  upload line anywhere in a 7,441-line build log. `run` backgrounds its work, so
  a failure inside it neither prints nor fails the build. The same
  `upload-symbols` call run by hand against the same dSYM submitted both UUIDs
  instantly. Observable beats documented.
- **The two-UUID trap (`ENABLE_DEBUG_DYLIB`).** Xcode 16+ sets it YES for
  Debug, splitting the binary: real code goes to `<name>.debug.dylib`, the main
  executable becomes a stub, and the dSYM carries TWO arm64 slices with
  different UUIDs. A crash references the **debug.dylib's** UUID, so uploading
  only the `${PRODUCT_NAME}` slice leaves every Debug crash unsymbolicated —
  which is exactly the state this shipped in first. Passing the whole `.dSYM`
  BUNDLE makes `upload-symbols` walk both slices. Release is not split and
  yields one slice, so one command covers both and there is no per-config
  branch. **This never affected the Codemagic TestFlight path** (it archives
  Release); it only ever broke local Debug device installs.
- **On-demand upload**: the `ios-crashlytics-dsym` plugin (`action: upload`)
  uploads the last device build's dSYM from the Mac and prints the submitted
  UUIDs. Use it when a crash arrives unsymbolicated rather than rebuilding.
  Note its `action: diagnose` prints `ENABLE_DEBUG_DYLIB` /
  `ENABLE_USER_SCRIPT_SANDBOXING` / the SPM checkout contents — the three
  things that determine whether the in-build phase can work at all.

### Reading crashes from an agent session (Firebase MCP)

Crashes are no longer uploaded to the box, so `~/.manta-uploads/crash/` is
dead. Read them through the **`firebase` MCP server**, wired into the dev box's
`~/.config/opencode/opencode.jsonc` and scoped `--only crashlytics` (8 tools
instead of 25 — the rest are Firestore/Auth/deploy and cost context on every
request).

**Constants you need — none are discoverable from the tools:**

| | |
|---|---|
| `appId` (**required on every call**) | `1:789525210372:ios:423827eb6f93a9c8b45c51` |
| Firebase project | `manta-76416` (number `789525210372`) |
| Bundle id | `com.antoinedc.mantaui` |

Typical loop: `crashlytics_get_report` (`topIssues`) to find what is breaking →
`crashlytics_get_issue` for one issue → `crashlytics_batch_get_events` with the
issue's `sampleEvent` for the **symbolicated stack**, device, OS, memory, and
`customKeys.crash_info_entry_0` (which carries the literal Swift fatal-error
string with `file:line`). `crashlytics_update_issue` closes an issue.

Four traps, each of which looks like "the data is missing":

- **`topIssues` only returns OPEN issues.** A closed one comes back as "This
  report response contains no results" — indistinguishable from a broken query.
  `crashlytics_get_issue` returns it by id regardless of state. Check `state:`
  before concluding anything is wrong. This wasted real time on 2026-08-13.
- **Unprocessed crashes are invisible.** Until a matching dSYM is uploaded,
  Crashlytics holds events and returns nothing through the API — the console
  says "N unprocessed crashes, upload 1 dSYM file" but the API just looks
  empty. If the API is empty and the console shows that banner, the problem is
  symbols, not the query. Fix with the `ios-crashlytics-dsym` plugin.
- **Processing is not instant.** Expect minutes between a dSYM upload and the
  crash becoming queryable.
- **Debug-build frames are attributed to `MantaUI.debug.dylib`**, not
  `MantaUI` — that is the `ENABLE_DEBUG_DYLIB` split described above, not a
  mis-symbolication.

Auth is a read-scoped service-account key at
`~/.config/gcloud/manta/manta-76416-sa.json` (0600). Never print it, and never
copy it into `/tmp` (swept hourly). It requires the **Firebase Crashlytics API**
to be enabled on the project — it is, since 2026-08-13; a `SERVICE_DISABLED`
403 means someone turned it off.
- **`GoogleService-Info.plist` is committed on purpose** and is excluded from
  the `MantaUI` directory source entry, then re-added with an explicit
  `buildPhase: resources`. It must land in Copy Bundle Resources or
  `FirebaseApp.configure()` finds no options and traps at launch. It is
  committed because the `ios-mantaui` build clone is force-reset to origin and
  `git clean`s `mobile/native` — an untracked file would be wiped. The `AIza…`
  key in it is a client identifier, not a secret (extractable from any IPA;
  access is bounded by Firebase Security Rules / App Check).
- **Bundle id must match the Firebase app exactly.** The first plist issued for
  this was registered to `com.antoinedc.manta` while the app is
  `com.antoinedc.mantaui`; that mismatch fails at configure time. Firebase app
  id `1:789525210372:ios:423827eb6f93a9c8b45c51`, project `manta-76416`.
- **Analytics is deliberately NOT linked.** It is optional for Crashlytics and
  buys breadcrumb logs, at the cost of an analytics surface this app has no
  other use for (`IS_ANALYTICS_ENABLED` is false in the plist). Add it as a
  decision, not by reflex.
- **Verifying it**: there is no test-crash button in the app — a `#if DEBUG`
  one existed only to prove the integration (commit `ed8a682`) and was removed
  once it had (`SettingsScreen.crashTestFooter`; restore from git if needed).
  To re-verify, add a `fatalError(...)` behind a temporary control, or crash the
  app any other way. Two rules make or break the test: the report uploads on the
  **NEXT launch**, not the crashing one, and **only with the Xcode debugger
  detached** — the debugger intercepts the signal and Crashlytics never sees it.
  The plugin's `devicectl process launch` is detached, so a plugin install + tap
  + reopen is a valid test. Proven end-to-end 2026-08-13: the crash symbolicated
  to `SettingsScreen.swift:346` with the frame attributed to
  `MantaUI.debug.dylib` — which is itself the evidence for the split-binary note
  above.

## iOS release / TestFlight (Codemagic — the WORKING mechanism)

The iOS app (the Capacitor wrapper in `mobile/ios/`) ships to TestFlight via
**Codemagic CI**, configured by **`codemagic.yaml`** at the repo root. This
section is the hard-won record of what works and — just as important — the dead
ends, so nobody re-walks them.

**TL;DR of the pipeline:** push a git tag `ios-v*` → Codemagic clones the repo,
builds the web bundle, syncs Capacitor, pods, **creates its own distribution
cert + App Store profile via the App Store Connect API key**, archives the
`App` scheme, and uploads to TestFlight. No Mac in the loop. The box can drive
the whole thing (trigger + monitor) over the Codemagic + ASC REST APIs.

### Why Codemagic, NOT Xcode Cloud (do not retry Xcode Cloud)

Xcode Cloud was tried first and **abandoned after 10 failed build runs**. It
built + signed the archive fine every time but could **NEVER authenticate to
App Store Connect to UPLOAD** the binary. The build log (fetched from the
`app-store-export-archive-logs` in Xcode Cloud's LOG_BUNDLE artifact) always
ended with:

```
App Store Connect request for store configuration failed for account
Session Proxy Provider … Unable to authenticate with App Store Connect
(…DVTServicesSessionProviderCredentialITunesAuthenticationContextError Code=1)
```

This is a **known Xcode Cloud auth-session bug**. It survived: accepting the
Program License Agreement, registering a device UDID, creating a
distribution cert + profile by hand, re-saving the workflow, AND
disconnecting/reconnecting the GitHub source. The `action_required` /
"Preparing build for App Store Connect failed" status and the ITMS-90035
emails were all downstream of this one auth failure (the ITMS-90035 signature
errors specifically came from Xcode Cloud's throwaway **ad-hoc / development**
side-exports, which are red herrings — the app-store export signed correctly).
**Do not reintroduce an Xcode Cloud workflow.** The stale files it left
(`mobile/ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme` and
`mobile/ios/App/ci_scripts/ci_post_clone.sh`) are harmless leftovers; the
shared scheme is still needed by Codemagic, the `ci_scripts/` post-clone is
Xcode-Cloud-only and unused by Codemagic (safe to delete).

### App Store Connect facts (constants used everywhere)

- **App name**: MantaUI. **ASC app Apple ID**: `6792363427`.
- **Bundle id**: `com.antoinedc.mantaui` (was `com.antoinedc.MantaUI` originally —
  renamed before anything shipped; the id is permanent post-release). Set in
  `capacitor.config.json` `appId`, the iOS `PRODUCT_BUNDLE_IDENTIFIER` (both
  Debug+Release configs), and the Android `applicationId`/`namespace`/
  `MainActivity` package.
- **On-device display name**: MantaUI (`CFBundleDisplayName` in
  `mobile/ios/App/App/Info.plist` + `appName` in `capacitor.config.json`).
- **Xcode target/scheme**: `App` (Capacitor convention — internal only, NOT
  user-visible; do NOT rename it, that path throws "already taken by your team"
  and breaks the scheme/pods/ci_scripts wiring).
- **Team ID (seedId)**: `FSQ3HS4Z24`.

### Signing — the crux, and every trap in order

iOS code signing was THE blocker (every archive failure traced to it). The
final working model, in `codemagic.yaml`'s "Set up code signing" step:

1. `keychain initialize`
2. **Generate an RSA private key ON the build machine**
   (`ssh-keygen -t rsa -b 2048 -m PEM -f /tmp/dist_key -q -N ""`).
3. **Create a distribution cert FROM that key** via the ASC API key
   (`app-store-connect certificates create --type IOS_DISTRIBUTION
   --certificate-key=@file:/tmp/dist_key --save`), falling back to
   `certificates list … --save` if a cert already exists (max 2 distribution
   certs/account).
4. `app-store-connect fetch-signing-files "$BUNDLE_ID" --platform IOS
   --type IOS_APP_STORE --certificate-key=@file:/tmp/dist_key --create` —
   creates the App Store provisioning profile and assembles a usable p12.
5. `keychain add-certificates`
6. `xcode-project use-profiles --export-options-plist
   "$CM_BUILD_DIR/export_options.plist"` — writes the profile specifier into
   the Xcode project AND the export-options plist consumed by `build-ipa`.

**THE ROOT-CAUSE LESSON — private-key custody.** A distribution certificate is
only usable by whoever holds its **private key**. Every early failure
("`Cannot save Signing Certificates without certificate private key`" →
`use-profiles` finds `Provisioning Profiles: []` → xcodebuild `error: "App"
requires a provisioning profile`) came from a cert whose private key was NOT on
the Codemagic build machine. A cert created out-of-band (e.g. via the ASC API
from the box, with the key on the box) is **worthless to Codemagic**. The build
machine MUST generate the key and create the cert from it. This is step 2→3
above and is the single most important thing in this section.

**Dead ends that were tried and REMOVED (do not reintroduce):**
- A declarative `environment: ios_signing:` block → resolves signing at
  env-setup time (before scripts run) and fails "No matching profiles found"
  when the profile doesn't exist yet. Removed; the script step creates it.
- Hardcoding `PROVISIONING_PROFILE_SPECIFIER = "MantaUI App Store"` in the
  Xcode project → the profile Codemagic installs on the machine isn't named
  that, so xcodebuild errors "No profile … matching 'MantaUI App Store'".
  Let `use-profiles` set the specifier instead.
- `CODE_SIGN_STYLE = Automatic` in the project → conflicts with Codemagic's
  Manual signing. The project's target Release config is now
  `CODE_SIGN_STYLE = Manual` + `DEVELOPMENT_TEAM = FSQ3HS4Z24` +
  `CODE_SIGN_IDENTITY[sdk=iphoneos*] = "Apple Distribution"` (no hardcoded
  profile specifier — `use-profiles` fills it).
- `--export-options-plist /tmp/export_options.plist` → wrong path;
  `use-profiles` writes it to `$CM_BUILD_DIR/export_options.plist`. Both the
  `use-profiles` and `build-ipa` calls must use the SAME `$CM_BUILD_DIR` path.

### One-time human setup (already done, documented for re-setup)

In the Codemagic web UI (codemagic.io):
1. Connect the GitHub repo `antoinedc/MantaUI` as a Codemagic app.
2. Team → Integrations → Developer Portal → add an **App Store Connect API
   key** (Issuer ID + Key ID + the `.p8`). **GOTCHA: `codemagic.yaml` references
   the integration by NAME** (`integrations: app_store_connect: <name>`). The
   live integration is named **`APS Key`** — the YAML must match it exactly
   (spaces + case). If you rename it in the UI, update the YAML.

The ASC API key also lives in the MantaUI Secrets card (`ASC_API_KEY_P8`,
`ASC_KEY_ID`, `ASC_ISSUER_ID`, scope `project:manta`) so the box can drive the
ASC API directly. A `CODEMAGIC_API_KEY` secret (same scope) lets the box drive
Codemagic's API.

### Triggering a release (from the box, hands-off)

`codemagic.yaml`'s `triggering:` builds on git tag `ios-v*`. The box can:
- **Trigger by tag**: push `ios-v<version>` (the `ios-release-tag.yml` GitHub
  Actions workflow auto-creates `ios-v<MARKETING_VERSION>` on merge to main —
  reads `MARKETING_VERSION` from `project.pbxproj`; idempotent, only tags a new
  version; `workflow_dispatch` force-tags with a build suffix).
- **Trigger by Codemagic API** (what was used during bring-up — does NOT need a
  tag, good for iterating):
  ```
  CMK=$(secret_provide CODEMAGIC_API_KEY)         # path, use by reference
  curl -s -X POST -H "x-auth-token: $(cat $CMK)" -H "Content-Type: application/json" \
    -d '{"appId":"6a5bfe08d7050a29d2f33802","workflowId":"ios-testflight","branch":"<branch>"}' \
    https://api.codemagic.io/builds
  ```
  Codemagic app id: `6a5bfe08d7050a29d2f33802`. Workflow id: `ios-testflight`.

### Monitoring a build (from the box — Codemagic API)

The GitHub commit-status the way Xcode Cloud reported does NOT exist for
Codemagic; use its REST API. `x-auth-token: <CODEMAGIC_API_KEY>` on every call.

- Status + steps: `GET https://api.codemagic.io/builds/<buildId>` →
  `build.status` (`queued|preparing|building|publishing|finished|failed`) and
  `build.buildActions[]` (each `{name,status}`).
- **Failure diagnosis — the step summary log is TRUNCATED.** For the real
  xcodebuild error, download the build's artifact bundle
  (`build.artefacts[0].url`, note British spelling `artefacts`), unzip, and
  grep `App.log` (the full xcodebuild log) for
  `error:|The following build commands failed|No profile|private key`. The
  per-step `logUrl` (under `buildActions[].subactions[].logUrl`) is HTML and
  only holds the wrapper summary — good for the "Set up code signing" step's
  `use-profiles` output ("`Provisioning Profiles: []`" is the empty-profile
  tell), but the archive error only lives in the artifact `App.log`.
- **Authoritative success signal**: the ASC API, NOT Codemagic's status. Query
  `GET https://api.appstoreconnect.apple.com/v1/builds?filter[app]=6792363427
  &sort=-uploadedDate` (ES256 JWT signed with the ASC `.p8`; the box has a
  working signer at `/tmp/opencode/asc.mjs` — reconstructs the PEM because the
  Secrets card flattens the `.p8` newlines into spaces). `processingState:
  VALID` on a build = it's really in App Store Connect. During bring-up every
  Xcode-Cloud "Build N" number was a REJECTED upload, never an accepted build —
  so "did it actually land?" must be checked against ASC, not the CI status.

### Distributing to testers (App Store Connect, human step)

Internal testing (fast, no review, ≤100 testers): ASC → MantaUI → TestFlight →
add testers under Users and Access + assign to the Internal group. External
testing (≤10,000, email or public link) requires a one-time Beta App Review of
the first build.

**Export compliance is answered in the binary and must stay that way.**
`ITSAppUsesNonExemptEncryption=false` is set in
`mobile/native/MantaUI/Info.plist` (the app speaks only standard HTTPS/TLS,
which is exempt). Without that key the failure is misleading in a specific way
that cost a debugging session on 2026-08-14: **every build script goes green,
the `.ipa` uploads AND finishes processing, and only the post-build "App Store
Connect distribution" task fails** with `422 The build is missing export
compliance` — so the Codemagic run reads `status: finished` and its
`buildActions` are all `success`. The failure lives ONLY in
`build.appStoreConnectTasks[].status`, which is the field to check when a build
looks green but nothing reaches testers. Answering the question by hand in the
ASC UI is not a substitute: the automated TestFlight submission runs seconds
after processing, long before a human sees it.

### Versioning

`MARKETING_VERSION` (CFBundleShortVersionString) lives in
`mobile/native/project.yml` (the xcodegen source of truth; the pbxproj is
derived from it). Bump it to ship a new TestFlight build; the auto-tag workflow
keys off it. `CURRENT_PROJECT_VERSION` (build number) — Codemagic/ASC handle
uniqueness. First shipped version: `1.0.1`.

**The version line is CONTINUOUS across the Swift rewrite — do not reset it.**
The Capacitor app shipped up to `1.0.16`; the native rewrite started its own
`project.yml` at `0.1.0` and shipped `0.1.0`–`0.1.2`, which reads to a tester as
the app going BACKWARDS (TestFlight sorts them below every build they already
had, and the pre-release version list interleaves two unrelated trains). The
line was rejoined at **`1.0.17`** on 2026-08-14. Anything numbered `0.x` is
from that brief window — never bump into `0.x` again, and never "start fresh"
on a rewrite: the users' install history is the thing being versioned, not the
codebase's.

## Release & CD pipeline — TAG-DRIVEN, one manual step

**THE MODEL: agents merge to `main` → a human pushes ONE git tag → the matching
release fires automatically.** Pushing the tag is the ONLY manual step. Every
target verifies itself after deploying and fails RED if the result is stale /
down, so "merged but never deployed" (the bug that left BET-174's
`llms-install.md` 404 on prod for days) can't hide.

**CRITICAL DISTINCTION: "done" in Multica ≠ deployed.** `multica-close-on-merge.yml`
flips an issue to `done` the moment its PR merges to `main` — that says NOTHING
about whether it reached prod. Merging is necessary but NOT sufficient; the
deploy is the tag push. If someone reports "issue X is done but not live", the
fix is almost always "it was merged but no release tag was pushed" — check the
live URL / TestFlight against `main`, then push the right tag.

**Guidance sync (`sync_opencode_guidance`, install + self-update):** a box's `~/.config/opencode/AGENTS.md` section is replaced in place when it is an unedited version Manta shipped, kept (with a warning) when the user edited it, appended when missing; renamed sections follow `docs/opencode-tools/GUIDANCE.aliases`, and a section Manta withdrew is removed when the box copy is a pristine Manta version (`docs/opencode-tools/GUIDANCE.retired`, one `## ` heading per line). **Whenever `docs/opencode-tools/GUIDANCE.md` changes, run `node scripts/release/guidance-history.mjs` and commit `GUIDANCE.history`** (a test fails until you do). **The shipped source is deliberately NOT named `AGENTS.md`** (it was, until 2026-11-30): opencode loads any `AGENTS.md` beside a file the agent reads, so the old name made the same 45 KB load a second time as nested instructions. An already-installed box runs its own old `self-update.sh` for the update that brings the rename and that script still names the old path; `sync_opencode_guidance` follows a call naming a missing `.../AGENTS.md` to the `GUIDANCE.md` beside it (self-update re-sources the new lib after the payload swap), so the box converges in that one update. Do not name anything else under `docs/` `AGENTS.md` unless it is meant to be loaded.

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

### The six release targets (each its own tag prefix)

| Tag prefix | Target | Runner | What fires | Config |
|---|---|---|---|---|
| `ios-v*` | iOS app → TestFlight | Codemagic `mac_mini_m2` | build + sign + notarize `.ipa` → TestFlight | `codemagic.yaml` `ios-testflight` |
| `mac-v*` | macOS desktop → DMG | Codemagic `mac_mini_m2` | build + Developer ID sign → DMG → publish to `mantaui.com` | `codemagic.yaml` `mac-desktop` |
| `win-v*` | Windows desktop → NSIS installer on a **GitHub Release** (not mantaui.com) | GitHub-hosted (`windows-latest`) | build `.exe` + `latest.yml`, attach the `.exe` to a prerelease on the tag | `.github/workflows/windows-desktop-build.yml` |
| `web-v*` | marketing site + install assets | GitHub-hosted (`ubuntu-latest`) | scp `website/` + `install.sh` + `llms-install.md` → prod webroot (via `PROD_SSH_KEY` secret), verify | `.github/workflows/website-deploy.yml` |
| `server-v*` | Linux box server tarball(s) → `mantaui.com/releases` | GitHub-hosted (`ubuntu-latest` x64 + `ubuntu-24.04-arm` matrix + `ubuntu-latest` publish) | build x64 + arm64 tarballs natively, merge the two per-arch sidecars via `scripts/release/merge-manifest.mjs`, scp both tarballs + the combined manifest to prod (via `PROD_SSH_KEY` secret), verify both arches (200 + sha256 drift) | `.github/workflows/server-tarball-deploy.yml` |
| `relay-v*` | ~~relay service~~ (deprecated 2026-07; replaced by direct mode) | n/a | n/a | `.github/workflows/relay-deploy.yml` (deleted in BET-204) |
| `gateway-v*` | push gateway service (APNs + DNS automation) | GitHub-hosted (`ubuntu-latest`) | `git pull /opt/manta` + restart `manta-gateway` (via `PROD_SSH_KEY` secret), health-poll `/healthz` | `.github/workflows/gateway-deploy.yml` |

Tag-pattern filtering means only the matching workflow runs — an `ios-v*` tag
never triggers a mac/web/gateway deploy and vice-versa. All targets live in
the ONE monorepo; the tag prefix is what routes.

**How to cut a release (all targets):**
```
# iOS — bump MARKETING_VERSION in project.pbxproj first, merge, then:
git tag ios-v1.0.8 && git push origin ios-v1.0.8
# (the ios-release-tag.yml workflow also AUTO-tags ios-v<MARKETING_VERSION> on
#  merge to main, so iOS often needs no manual tag — just the version bump.)

# Desktop — bump package.json version if you want, then:
git tag mac-v0.0.2 && git push origin mac-v0.0.2

# Windows desktop — bump package.json version if you want, then tag. The tag
# publishes a PRERELEASE on GitHub with the .exe attached; nothing reaches
# mantaui.com. (workflow_dispatch also works, but produces only an artifact.)
git tag win-v0.0.13 && git push origin win-v0.0.13

# Website / install.sh / llms-install.md:
git tag web-v2 && git push origin web-v2

# Linux box server tarballs (x64 + arm64):
git tag server-v1 && git push origin server-v1

# Push gateway (only when the gateway service code changed — APNs, DNS, store):
git tag gateway-v2 && git push origin gateway-v2
```
`web-v1` / `relay-v1` are already used (bring-up tests for the now-deprecated
relay) — real releases bump the number. Codemagic builds can ALSO be triggered
by API without a tag (see the iOS section's "Triggering a release" for the
`curl` + `CODEMAGIC_API_KEY` recipe) — useful for re-running a build without a
version bump.

**PUSH RELEASE TAGS ONE AT A TIME — NEVER MORE THAN THREE IN ONE PUSH.**
GitHub silently drops the `push` event when a single push creates **more than
three tags**: the refs are created, `git push` prints `[new tag]` for each, and
**not one workflow runs**. Nothing anywhere reports an error — the only symptom
is that `gh run list --workflow <target>.yml` shows no run for the new tag. This
bit the 2026-07-28 release: `git push origin mac-v0.0.17 win-v0.0.15 server-v10
web-v16` created all four tags and triggered zero deploys (Codemagic's own tag
webhook was suppressed for the mac tag too, so it is not Actions-specific).

A re-push of an already-existing tag is a no-op and fires nothing, so recovery
is **delete the remote tag, then push it again alone**:

```
git push origin :refs/tags/<tag>   # delete remote
git push origin <tag>              # re-push alone → event fires
```

Push each release tag in its own `git push`, and confirm each one actually
started a run before pushing the next:
`gh run list --workflow <target>.yml --limit 1`.

### iOS (`ios-v*`) — Codemagic

Full detail in "## iOS release / TestFlight". Summary: build+sign+notarize on a
Codemagic M2 runner, upload to TestFlight via the ASC API key integration
(`APS Key`). Signing gotcha: the account caps at 2 distribution certs per type;
when maxed, the build's fresh-key `create` 409s and it can't find a usable cert
→ archive fails "requires a provisioning profile". Fix: revoke stale certs via
the ASC API (`/tmp/opencode/asc.mjs` on the box signs the JWT; a `DELETE
/v1/certificates/<id>` frees a slot).

Trigger chain: a version bump merged to `main` makes `ios-release-tag.yml`
create `ios-v<MARKETING_VERSION>` and then CALL `codemagic-ios-trigger.yml`
directly. The direct call is mandatory — GitHub creates no workflow run for a
ref pushed with `GITHUB_TOKEN`, so that workflow's own tag-push trigger only
ever covers a human `git push ios-v*`. Codemagic's own tag webhook is a third,
unreliable path (it caught 1.0.12/1.0.13 within ~90s but dropped 1.0.10
entirely) — treat it as a bonus, never the plan.

### Desktop (`mac-v*`) — Codemagic + self-hosted publish

`codemagic.yaml` `mac-desktop`. Runs `electron-vite build` → `electron-builder
--mac`. Key facts, each a hard-won fix (do not regress):

- **arm64 ONLY** (`electron-builder.yml` `mac.target.arch: [arm64]`) — halves
  build + (if on) notarization time. Re-add `x64` only if an Intel tester needs it.
- **BOTH a `dmg` AND a `zip` are built, and the ZIP is the one auto-update
  needs.** The DMG is the human download; electron-updater cannot install from
  it. Its macOS path hands the update to Squirrel.Mac, which only accepts a
  zipped `.app`: `MacUpdater` resolves the artifact with
  `findFile(files, "zip", ["pkg", "dmg"])` — **dmg is on the EXCLUDED list, not
  a fallback** — and throws `ERR_UPDATER_ZIP_FILE_NOT_FOUND` when the feed has
  none. `latest-mac.yml` shipped DMG-only from the start, so **every download
  attempt on every Mac threw instantly and desktop auto-update never worked at
  all**, from 0.0.x through 0.0.35. It was invisible because the message
  contains no `checksum`/`signature`/permission keyword, so
  `src/shared/updateError.mjs` classified it "transient" and swallowed it —
  the same silence as the 0.0.13/0.0.14 checksum bug, a different cause, and it
  hid *behind* that fix (a correct digest for an artifact the updater refuses to
  read still installs nothing). Consequences while it was broken: `update-
  downloaded` never fired, so the sidebar update dot and About's "Restart to
  update" strip were both unreachable on macOS. Three guards now exist —
  a `"feed"` class in the classifier (checked BEFORE integrity, because the real
  message embeds the file list JSON and therefore contains the substring
  `sha512`), a codemagic step that fails the build if the feed lists no `.zip`,
  and a warning in `publish.sh`. **Do not drop the `zip` target to save build
  time.** It is packed from the already-notarized `.app` and is not rewritten
  afterwards (unlike the DMG, which the staple step rewrites — hence
  `restamp-update-feed.mjs`), so its feed digest is correct as written and it
  needs no separate notarization pass. It is uploaded to the update feed dir
  only, never to `downloads/`.
- **node-gyp needs `distutils`** — the runner's Python 3.12 removed it from
  stdlib; the "Provide distutils" step `pip install "setuptools<81"` before
  `npm ci` (electron-builder rebuilds native `node-pty`, which the DESKTOP app
  doesn't even use — it's a `src/server/` dep — but the rebuild still runs).
- **Signing via Codemagic `keychain` CLI, NOT electron-builder's own import.**
  The "Import Developer ID cert into a Codemagic keychain" step does `keychain
  initialize` + `keychain add-certificates`. Letting electron-builder import the
  `.p12` into its own temp keychain made `codesign` HANG forever waiting on a
  GUI unlock that never comes on CI (build stalled right after "signing …
  Manta UI.app"). After the keychain step, CSC_LINK/CSC_KEY_PASSWORD are
  UNSET so electron-builder auto-discovers the "Developer ID Application"
  identity (`mac.identity`) from that keychain.
- **NOTARIZATION IS ON** (`mac.notarize: true`). It is notarized TWICE, and both
  passes are required: electron-builder notarizes + staples the **.app** inside
  the bundle, and a separate workflow step signs, notarizes and staples the
  **outer .dmg** — an un-notarized DMG fails Gatekeeper on download
  ("source=no usable signature") even when the app inside it is fine. A "Verify
  notarization" step gates the publish. electron-builder 25 reads the team id
  from the `APPLE_TEAM_ID` env var — do NOT use `notarize.teamId`, it warns +
  stalls; `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID` live in the
  Codemagic `mantaui` env group. A LOCAL `electron-builder --mac` with no
  credentials will fail the notarize step — override with
  `-c.mac.notarize=false` for a signed-only local build. (Historical: this was
  OFF during the beta because the notarization queue added 20-40 min of
  unpredictable latency and testers right-click → Open'd instead.)
- **Publish to prod** (`Publish to mantaui.com` step): scp's the DMG +
  `latest-mac.yml` to `/var/www/mantaui/{updates,downloads}` and refreshes
  `Manta-latest.dmg` (arm64 preferred). Gated on `PROD_SSH_KEY` (base64 SSH key
  in the Codemagic `mantaui` group) — no key → step no-ops and the DMG is only
  in Codemagic artifacts. Public download: **https://mantaui.com/downloads/Manta-latest.dmg**;
  electron-updater feed: `https://mantaui.com/updates/latest-mac.yml`.
- **Codemagic env group is named `mantaui`** (single group holds CSC_LINK,
  CSC_KEY_PASSWORD, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID,
  PROD_SSH_KEY). `codemagic.yaml` references it by that exact name — a mismatch
  fails instantly with "unknown variable group(s)".
- Desktop bundle id + icon: `appId: com.antoinedc.mantaui` (aligned with iOS,
  `electron-builder.yml` + `app.setAppUserModelId`). Icon is the navy-square
  manta mark (`assets/icon.icns` + `assets/icons/*.png`, regenerated from the
  iOS AppIcon).

### Checking for updates — two independent systems, one button

The desktop app and the box update themselves through **completely separate
mechanisms with separate manifests**, and conflating them is the main way to get
lost here:

| | Desktop app | Box server |
|---|---|---|
| Mechanism | electron-updater (Squirrel.Mac / NSIS) | `scripts/self-update.sh` |
| Manifest | `updates/latest-mac.yml` (per-platform) | `updates/server.json` (detect) + `releases/manta-latest.txt` (apply) |
| Compares | app version vs feed version | version (detect) / **git commit** (apply) |
| Triggered by | `autoUpdateCheck` → `autoUpdateDownload` → `autoUpdateInstall` | `serverUpdateCheck` → `serverUpdateApply` |

They can and routinely do disagree (as of 0.0.36 the box manifest was a version
ahead of the desktop feed) — that is expected, not a bug.

**Settings → About runs both in parallel behind one "Check for updates"
button**, with `Promise.allSettled` so one leg failing still reports the other,
and renders a tone-coded row per target. The tone is load-bearing: "up to date"
and "couldn't check" both render as a sentence with no button, so without the
colour they read identically — and a reassuring silence over a failed check is
precisely how a permanently broken macOS updater passed for a healthy one.
`describeDesktopUpdate` / `describeServerUpdate` (pure, in `chatUtils.ts`)
encode this — note `supported:false` (dev build, or mobile with no updater) maps
to **muted, never "ok"**: claiming a build is current is a statement about
something that was never checked.

Three rules that keep this honest:

- **The check must be AWAITABLE, not event-derived.** `checkForUpdates()`
  resolves with `{isUpdateAvailable, updateInfo}`. The `update-available` /
  `update-not-available` events cannot answer a specific button press (the
  not-available one was log-only), so an event-based button can only
  timeout-and-guess.
- **About never calls `serverUpdateApply()` itself.** Its "Update & restart"
  button raises `onRequestServerUpdate` and `App.tsx` runs its existing flow —
  the confirm dialog (which warns every running agent turn dies), the in-flight
  and progress state, the 120s safety cap, and `isTransientUpdateNetworkError`
  (without which a *successful* upgrade looks like a failure, since the box
  restarts mid-RPC). A second call site would be a second, subtly different copy
  of all of that.
- **The on-demand server check is the poller's OWN tick**
  (`startServerUpdatePoller` returns `{stop, check}`), not a second
  fetch+compare. So a manual check that finds an update also raises the normal
  banner and push (deduped per version), and the button and the banner can never
  report different things. The dedup gates the SIDE EFFECTS only — the verdict is
  always returned, so pressing twice answers twice.

**Poll cadence: 30 min with a conditional GET, not 6h with a full fetch.**
`defaultFetchManifest` sends `If-None-Match` and the website serves an ETag, so
a poll that finds nothing is a bodyless 304 — twelve of those an hour move less
data than one 200 every six hours did. The cadence is only the backstop for when
nobody is looking (it still fires the push). Latency at the moment that actually
matters comes from **checking on events, not on a clock**: the desktop runs a
check when its connection goes live and on every reconnect, so opening the app
surfaces a box release immediately. If you find yourself shortening the interval
to improve responsiveness, add an event-driven check instead.

Also note `createUpdateCheck`'s re-entrancy guard **joins** an in-flight tick
rather than returning `{available:false}` early. The early return was safe while
a 6h timer was the only caller and became a lie once a human could ask: a manual
check landing during a poll would report "up to date" with nothing compared.

### Windows desktop (`win-v*`) — GitHub-hosted, published as a GitHub Release

`.github/workflows/windows-desktop-build.yml`, on `windows-latest`. Builds the
NSIS installer that `electron-builder.yml`'s `win:` block has always described
but that nothing ever built (`scripts/release/desktop.sh` passes `--mac
--linux`, and the Codemagic desktop workflow runs on a Mac).

- **A tag push publishes a GitHub Release; a manual dispatch does not.** The
  tag job creates a **prerelease** on the tag and attaches the `.exe` (via `gh`,
  no third-party action, no extra secret) — that release URL is the link you
  hand a tester. Prerelease is deliberate: the installer is unsigned and must
  not present itself as the project's latest official release. A dispatch run
  has no tag, so it uploads a workflow artifact and stops. Re-running the same
  tag re-uploads with `--clobber` rather than failing.
- **The repo is private, so a release asset needs a GitHub account to
  download.** That is the point — it is the internal channel. Nothing reaches
  mantaui.com: no download-page link, and `latest.yml` is never uploaded to
  `https://mantaui.com/updates/`, so a Windows build's auto-update check 404s.
  `src/main/autoUpdate.ts` only `console.warn`s on error, so that is invisible
  to the user — they simply never get an update and you re-send a release link.
  Both gaps are blocked on code signing, not on effort: an unsigned installer
  trips SmartScreen for every visitor. When an OV/EV certificate exists, add a
  publish job modelled on `server-tarball-deploy.yml` (scp → verify 200 + sha)
  and only then link it from the website.
- **`latest.yml` is still built, and its absence fails the job**, so the
  electron-updater feed is complete the day that happens.
- The installer filename has **no space** (`Manta-UI-<version>-x64.exe`), unlike
  the mac/linux artifacts: GitHub rewrites spaces in release-asset names to
  dots, and `Manta.UI-…exe` is a confusing thing to download.
- **electron-builder compiles nothing, and this is load-bearing.**
  `electron-builder.yml` sets `npmRebuild: false` and excludes `node-pty` from
  `files`. The desktop app imports exactly three packages at runtime
  (`electron`, `electron-updater`, `yaml`) — all pure JS; `node-pty` is a BOX
  SERVER dependency (`src/server/pty.mjs`, run by plain node) that the desktop
  never loads, and rebuilding it against Electron's ABI was pure waste. If a
  native dependency is ever added to the DESKTOP, `npmRebuild` must go back to
  `true`. Note this does NOT make the repo toolchain-free: `npm ci` still
  installs node-pty, whose own install script downloads a prebuilt binding and
  falls back to `node-gyp rebuild` — which is why the Codemagic mac workflow's
  `setuptools<81` step must stay.
- **`postinstall` is `node scripts/postinstall.mjs`.** The old inline
  `electron-rebuild … || true; bash …` could not run under `cmd.exe`, so
  `npm ci` failed on Windows before anything was built. The rebuild half was
  deleted rather than ported (see the bullet above); the script's only remaining
  job is the macOS dev-bundle rename, and it can never fail an install.
- Icon: `assets/icon.ico`, a multi-resolution (16→256) ICO generated by
  `scripts/gen-icons.py` from the same rounded white tile as the macOS/iOS
  icons. Windows applies no mask of its own, so the rounding is baked into the
  bitmap. Regenerate icons with `python3 scripts/gen-icons.py` — it rewrites
  every platform's icons deterministically, so an unrelated asset should show
  no diff.
- x64 only. Windows-on-ARM emulates x64 and there is no arm64 tester.

### Website (`web-v*`) — GitHub-hosted, static file sync

`.github/workflows/website-deploy.yml`. **WHY IT EXISTS:** Caddy on the prod box
serves `/var/www/mantaui` (the WEBROOT), NOT the `/opt/manta` git clone — so a
`git pull` on the box does NOTHING for the site; files must be COPIED into the
webroot. Before this workflow that copy was a hand-run `scripts/release/publish.sh`
step, which is exactly why merged site/install changes silently never went live.
The workflow scp's `website/*.{html,png}` + `scripts/install.sh` +
`llms-install.md` into the webroot, then VERIFIES each URL is 200 AND
byte-matches the repo (`sha256`), failing red on any mismatch. Runs on
GitHub-hosted `ubuntu-latest` (this repo is PUBLIC — free) and SSHes to prod
with the `PROD_SSH_KEY` repo secret (private half of the deploy key; public
half is in the prod box's `authorized_keys`), written to `/tmp/prod_key` (0600)
per job. Verified assets: `/` (index), `privacy.html`, `terms.html`,
`install.sh`, `llms-install.md`.

### Push gateway (`gateway-v*`) — GitHub-hosted, pull + restart + health-check

`.github/workflows/gateway-deploy.yml`. The gateway runs
`node /opt/manta/src/gateway/index.mjs` as systemd `manta-gateway` on the prod
box (`/opt/manta` is a clone tracking `origin/main`). Deploy = `git -C
/opt/manta reset --hard origin/main` + `systemctl restart manta-gateway`, then
health-poll `GET gateway.mantaui.com/healthz`: any 200 means "up"; a connection
failure after ~30s of retries FAILS the workflow. **Kept SEPARATE from `web-v*`
on purpose:** restarting the gateway only interrupts in-flight APNs deliveries
(brief — APNs retries for the window), so a static website copy must never
bounce it — only tag `gateway-v*` when gateway code the service runs actually
changed. Same GitHub-hosted `ubuntu-latest` + `PROD_SSH_KEY` secret.

The gateway is the ONLY thing the operated backend still does post-BET-198
("drop the relay"): phones connect directly to `https://<box_id>.boxes.mantaui.com`
(Caddy on the box reverse-proxies 127.0.0.1:8787), and the box fans out
APNs via `POST gateway.mantaui.com/push` with a `gateway_token` it got back
from `POST /register` at install time. Web Push (VAPID, for the PWA) stays
box-local and unchanged — it doesn't touch the gateway.

### Staging channel — ON DEMAND ONLY, never auto-fires (BET-371)

A parallel `staging/` subtree on the SAME prod webroot (`/var/www/mantaui/staging/...`),
served as `https://mantaui.com/staging/...` from the existing Caddy vhost —
no new host, no DNS, no TLS cert. Staging is **manual-only**: it never fires on
a push, merge, or tag. Tag triggers (`web-v*`, `server-v*`, `mac-v*`) keep
meaning **prod**; staging is triggered by hand after the spec change lands.

**URL layout** (one prefix, three artifact dirs, mirroring prod):
| Artifact | prod destination | staging destination |
|---|---|---|
| `install.sh`, `llms-install.md` | `/var/www/mantaui/` | `/var/www/mantaui/staging/` |
| server tarballs + manifest | `/var/www/mantaui/releases/` | `/var/www/mantaui/staging/releases/` |
| desktop update feed + DMG | `/var/www/mantaui/updates/` | `/var/www/mantaui/staging/updates/` |
| desktop canonical download | `Manta-latest.dmg` (under `downloads/`) | `Manta-Staging-latest.dmg` (under `staging/downloads/`) |

**Triggers (three commands, no new workflow files):**
```
# Website — current main → /var/www/mantaui/staging
gh workflow run website-deploy.yml -f channel=staging
# Server tarballs — rebuilds all arches natively + publishes
gh workflow run server-tarball-deploy.yml -f channel=staging
# Desktop DMG — Codemagic REST API (no GitHub action); overrides MANTA_CHANNEL=staging
CMK=$(secret_provide CODEMAGIC_API_KEY)
curl -s -X POST -H "x-auth-token: $(cat $CMK)" -H "Content-Type: application/json" \
  -d '{"appId":"6a5bfe08d7050a29d2f33802","workflowId":"mac-desktop","branch":"main",\
       "environment":{"variables":{"MANTA_CHANNEL":"staging"}}}' \
  https://api.codemagic.io/builds
```
Each workflow carries a `/staging/` guard step that fails RED if `channel=staging`
and the resolved destination path lacks `/staging/` — a staging run that
silently writes to prod is the only dangerous failure mode, and the guard makes
it impossible rather than unlikely. The mac-desktop build's overlay
(`electron-builder.staging.yml`, created in BET-370) changes appId +
productName + URL scheme + update-feed URL + dmg filename so staging can
install side-by-side with prod on the same Mac.

### Staging TEST BOX — disposable, reset it freely

`dev@135.181.255.249` (Hetzner `ubuntu-2gb-hel1-1`) is a **throwaway staging
box** used to test the installer, pairing, and the mobile/desktop clients
end-to-end against a real box that is NOT anyone's working machine. **It carries
no work worth keeping: wipe it, re-install it, revoke its tokens, restart its
services, change its config — no coordination needed.** Do NOT do any of that to
the dev box (`dev@157.90.224.92`) or the prod box.

- Installed the normal user way (`curl mantaui.com/install.sh | bash`), so it
  is a plain box install at `~/manta` (runtime node at
  `~/manta/runtime/node/bin/node`), NOT a git clone of this repo. There is no
  `~/projects/better-ui` on it.
- Services are `systemd --user`: `manta-server` (127.0.0.1:8787) and
  `opencode-serve`. Restart with `systemctl --user restart manta-server`.
- Public ingress is the standard gateway path: `~/.manta/ingress.json` is
  `{"mode":"public"}` and `~/.manta/auth.json` carries `gateway_host`
  `<box_id>.boxes.mantaui.com` — i.e. the box is reachable from a phone /
  simulator over HTTPS with no tunnel. `GET /` returns **401** from outside;
  that is the auth gate working, not a broken box.
- Pair a client against it by minting a code ON the box —
  `ssh dev@135.181.255.249 'curl -s -X POST -H "X-Manta-Pair: 1" http://127.0.0.1:8787/auth/pair'` — then
  entering the code plus the `https://<box_id>.boxes.mantaui.com` server URL in
  the client. `/auth/pair` is loopback-only by design, so the SSH hop is
  mandatory.
- Its SSH host key changes whenever it is reimaged. A
  `REMOTE HOST IDENTIFICATION HAS CHANGED` warning for this IP is expected —
  `ssh-keygen -R 135.181.255.249` and reconnect.

### Prod box topology (why deploys are shaped this way)

- **Prod box** `root@91.107.196.2` (Hetzner "manta"), zone `mantaui.com`.
- **`/opt/manta`** = git clone tracking `origin/main`. The GATEWAY runs from
  here. A `git pull` here updates gateway code (needs a service restart to take
  effect) but does NOT update the served website.
- **`/var/www/mantaui`** = Caddy WEBROOT, served statically per-request. Only
  files explicitly copied here go live: `index.html`/`privacy.html`/`terms.html`
  (from `website/`), `install.sh` (from `scripts/`), `llms-install.md`,
  `Manta-latest.dmg` + `latest-mac.yml` (desktop), `releases/*` (tarballs).
- **Caddyfile is NOT in the repo** — it lives only on the box (`/etc/caddy/`),
  unversioned. `gateway.mantaui.com` (gateway) and one
  `<box_id>.boxes.mantaui.com` per registered box have their own Caddy
  blocks there. (The old dedicated serve-page vhost was retired in BET-343 —
  pages now share the box's own hostname on the `/pages/<sub>` path, so no
  wildcard DNS record, no OVH DNS-01 cert, no extra port.)
- **`scripts/release/publish.sh`** is the OLDER manual all-in-one deploy
  (tarball + desktop + server + install.sh, run from a laptop over
  `MANTA_PROD_HOST`). The tag-driven workflows above supersede it for
  site/gateway/desktop; the Linux box server tarball is now ALSO built by the
  `server-v*`-tagged `.github/workflows/server-tarball-deploy.yml` workflow
  (both x64 + arm64, built natively on a GitHub-hosted matrix + merged into a
  single two-arch manifest before publish). `publish.sh` remains the manual
  full-release path — the loop over `linux-x64`/`linux-arm64` covers the same
  arches, and preflight refuses to publish unless BOTH are present.

### A clean install runs the RELEASE's source, not `main`'s

**A box's dependencies come from the release tarball and nowhere else** — it
has no compiler and never runs an install step of its own. So the source tree
must be the one those dependencies were built for. `install.sh` extracts the
tarball, then re-materialises the full source from git at **the release's own
commit** (`git_sha` in `RELEASE.json`), falling back to `origin/main` only for
a tarball old enough to carry no stamp.

It used to reset to `origin/main` unconditionally, which paired TODAY's source
with the LAST RELEASE's dependencies. The consequence is worth stating plainly
because nothing about it is visible from the repo: **from the moment any PR
adds a dependency until the next release is published, EVERY clean install is
broken — on prod as well as staging** — while already-installed boxes are
perfectly fine, because their update path takes source and dependencies
together from one tarball. The box dies on an unresolved import before it can
bind, so the only symptom is the installer's "server did not become healthy"
timeout pointing at `systemctl status`. That is what happened on 2026-08-15
(the plan-page work added four packages).

Two consequences to keep in mind:

- **Merging does not ship server code to new boxes; publishing a release
  does.** That was already true of existing boxes and is now uniformly true.
- **A dependency added to `package.json` reaches a box only through a new
  tarball.** No box ever resolves one at runtime.

A preflight (`check_release_dependencies` in install.sh, `findMissingDependencies`
in install-lib.mjs) backstops the rest of the class — a fork via
`MANTA_REPO_URL`, a hand-run `git pull`, a half-extracted tarball — by naming
the missing packages at install time instead of leaving a health timeout.

### The public install path is all-or-nothing (BET-980)

**An install either completes its chosen ingress path fully, or it fails —
there is no degraded success.** A public-path box needs a Debian/Ubuntu-family
distro AND the ability to run commands as root (real root or `sudo -n true`).
Those two capability checks run in a **preflight (scripts/install.sh step 3.5)
BEFORE the first mutation**, so a box that would finish unreachable instead
refuses to start with nothing written and nothing to roll back. The tailscale
and macOS paths never need root or a specific distro and are unaffected. Mid-
path public failures (gateway registration, the DNS poll, the Caddy vhost
write/reload) are all fatal too — `die`, never warn-and-continue — so the
"Installed." banner and pairing block are only reachable on a genuinely
complete install. Do not reintroduce a degrade-and-continue flag (the old
degraded-success handling was deleted with this rule).

### The sudo strategy machine + `~/.manta-sudo-pass` contract (BET-979)

**How the installer runs commands as root.** All privileged calls in
`scripts/install.sh` go through `sudo_priv`, which dispatches on a single
`SUDO_STRATEGY` resolved ONCE in the 3.5 preflight (before the first
mutation) by `resolve_sudo_strategy`:

| Strategy | Condition |
|---|---|
| `root` | already `uid 0` — commands run bare |
| `askpass` | `~/.manta-sudo-pass` exists — `sudo -A` ($SUDO_ASKPASS echoes the staged password) |
| `nopasswd` | `sudo -n true` succeeds — `sudo -n` |
| `tty` | a human's interactive terminal (`curl … \| bash`) — `sudo` reads the password from `/dev/tty` |
| `none` | nothing usable — the public path refuses to start (BET-980's fatal) |

The desktop installs with `MANTA_NONINTERACTIVE=1`, so strategy 4 (tty) is
never taken from the app — it only ever uses root / askpass / nopasswd. The
desktop's TS side mirrors this as `PreflightProbes.sudoAccess` (`root` |
`nopasswd` | `password` | `none`); `password` means the desktop shows the
sudo modal.

**`~/.manta-sudo-pass` is a cross-process contract** between the desktop and
install.sh — never persist it on the desktop, never log it, never put it in a
`send()` payload. Flow: the desktop stages the password to the box over a
**separate, short ssh call** (`WRITE_SUDO_PASS_CMD`, delivered via stdin, not
argv so it is invisible to `ps`), then runs the install (`sudo_priv` →
`askpass` sidesteps the forced-pty so sudo doesn't hang on a tty prompt via
`-A`), then deletes it (`CLEAR_SUDO_PASS_CMD`, always — success, failure,
cancel, decline, renderer disconnect). install.sh owns the SUDO_ASKPASS
helper itself and also removes the file on an EXIT trap. The desktop never
recreates the privileged call sites; `sudo_priv` is the only place that
invokes sudo (plus the `sudo -n true` capability probe in the strategy
resolver).

### A release is identified by its COMMIT, not its version number

**You do not need to bump `package.json` to ship a server release.** A box
decides whether it is already running the published build by comparing the
commit that build was made from — `git_sha`, stamped into both `RELEASE.json`
(what the box is running) and `releases/manta-latest.txt` (what is published).
Same commit → skip, no download. Different commit → update, even when both
sides carry the same version string.

This replaced a version-only comparison, which had a silent and expensive
failure mode: a release cut without a version bump was indistinguishable from
the installed one, so `self-update.sh` reported `already at <version>` and
every box skipped a REAL update. Nothing errored, no workflow went red, and
the only symptom was that the fix never appeared in production — which on
2026-08-15 read as "the merged PR didn't work" and sent a debugging session
after application code that was already correct.

Consequences worth knowing:

- **`version` is now purely a human/compatibility concern.** It still drives
  the desktop↔box compatibility matrix (`src/shared/compatibility.mjs`), so
  bump it for a real release; just don't rely on it to move code onto boxes.
- **Two published releases may legitimately share a version.** Log lines
  therefore print the commit alongside it — `0.0.29 → 0.0.29` alone reads like
  a no-op.
- **The decision is `release_is_current` in `scripts/lib/release.sh`** (pure,
  unit-tested in `release.test.mjs`), not inline in `self-update.sh`. It falls
  back to comparing versions when EITHER side has no commit — a box installed
  before stamps existed, or a tarball packed outside a git checkout — so the
  behaviour is never worse than before.
- **Never publish a manifest whose `git_sha` covers only some arches.**
  `merge-manifest.mjs` drops the key entirely unless every sidecar agreed, and
  hard-fails if two arches report different commits. A partial stamp is worse
  than none: a box whose own arch shipped unstamped would never match the
  published sha and would reinstall the same tarball on every check, forever.
- Two arches built from different commits is now a hard publish error rather
  than something only a version mismatch could have caught.

### The opencode binary is PINNED and ships in the release (OpenCode V2 cutover)

`opencode upgrade` is gone from self-update (and installing opencode via
`opencode.ai/install` from install.sh): following upstream is exactly what a
cutover can't afford. The release tarball bundles the pinned V2 binary
(`vendor/opencode/opencode` + a `.sha256` sidecar; version in
`scripts/opencode-v2/version.mjs`, staged by `scripts/release/pack.mjs`), and
ONE idempotent routine — `src/server/upgradeV2Prepare.mjs` (`prepare`), run by
install.sh, self-update.sh and manta-server's boot hook — does the box side:

- `~/.manta/opencode-password` (32 hex, 0600) created if absent. All three
  supervisors (systemd unit, launchd plist, nohup fallback) hand the same value
  to opencode as `OPENCODE_PASSWORD`; the unit/plist is therefore owner-only.
- The pinned binary → `~/.opencode/bin/opencode`, integrity-checked against the
  sidecar (refuses to install on mismatch). The previous V1 binary is kept as
  `~/.opencode/bin/opencode-v1` — the rollback target.
- The V2 plugins (`manta`, `manta-claude-max`, `manta-optimizer` from
  `docs/opencode-plugins-v2/`) → `~/.config/opencode/plugins/`; the global
  config gets the `external_directory: ask` permission rule.
- Manta's V1 tools (`~/.config/opencode/tools/*.ts`), the V1 plugins
  (`manta-accounts.ts`, `manta-optimizer.ts`) and the `opencode-claude-auth*`
  `plugin` entries are retired (backed up for rollback) — unless a V1 history
  DB still has to be migrated, in which case that waits for the upgrade flow.
- It never restarts anything; `opencode_restart_plan` /
  `should_skip_self_update` in `scripts/lib/release.sh` decide that from
  "binary changed / plugins changed / migration pending". A box with V1 history
  to migrate must NOT have opencode restarted by the update: the service stays
  pinned to V1 and manta-server's upgrade flow restarts it in order.

Failure policy: non-fatal for a CLI-only update; **fatal after a payload swap**
(a box on a new release with half-installed V2 pieces is worse than a failed
update). A fresh install (no V1 DB) goes straight to V2 with no migration.

There is no `installation.update-available` event on V2; the opencode-update
forwarder in `serverUpdate.mjs` stays inert. The box update banner is driven by
manta releases only. The pre-cutover "two-hop" caveat applies once: an installed
box runs the self-update.sh it ALREADY had for the first update to this
release, so the new server code (upgradeV2Service) finishes the job.

### The box tells Anthropic which Claude Code version it is (BET-1503)

opencode reaches Anthropic through the Claude auth plugin — on V2 the
`manta-claude-max` plugin (it replaced `opencode-claude-auth`; the mechanism is
the same) — which authenticates **as Claude Code** and therefore sends a Claude
Code version in its user-agent and billing headers. The plugin's built-in
default lags badly (the V1 plugin's hardcoded claim was `2.1.185`, and even the
newest published release claimed `2.1.217`), hence the env override below.

**Anthropic gates new models on a minimum client version and refuses anything
below it.** So a stale claim makes a model the user is entitled to simply
unusable, with an error that misdirects: *"Claude Code 2.1.185 does not support
this model; version 2.1.251 or newer is required. Run 'claude update'"* — which
sends the user to update a CLI that is already current and has nothing to do
with it. That is the whole reason this exists; the box's real `claude` binary
was 2.1.257 at the time.

`manta-claude-max` honours `ANTHROPIC_CLI_VERSION` from its environment
(`lib/config.ts`), so the box sets it on the opencode service. Four things about how:

- **The value is DERIVED, never pinned.** `resolve_anthropic_cli_version` in
  `scripts/lib/release.sh` reads the box's own `claude --version` and uses it
  when it meets `manta_claude_cli_version_floor`, else the floor. Since
  self-update already keeps that CLI current (unpinned, upgraded every run),
  the claim tracks it on its own. **Do not replace this with a constant** —
  Anthropic raises the floor with every model launch, and a constant means a
  release each time plus a window where every box is broken again. The floor is
  only the fallback for a box with no CLI (install.sh no longer installs one —
  the app does, lazily, on first Claude sign-in) or one older than the gate.
- **Three supervisors must agree.** The systemd unit, the LaunchAgent plist and
  install.sh's `nohup` fallback all set it, exactly like
  `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` — otherwise behaviour would
  depend on which one happened to start opencode. A test pins the templates and
  install.sh's substitutions together, so a template that loses its placeholder
  goes red instead of rendering a literal `@@ANTHROPIC_CLI_VERSION@@`.
- **Existing boxes are patched IN PLACE, because self-update never re-renders
  units.** `ensure_opencode_cli_version` edits the installed unit (or plist)
  and reloads before the restart — same shape and same reasoning as
  `ensure_server_kill_policy`. It is monotonic: a stale claim is replaced, a
  higher one is never walked back. On macOS it uses PlistBuddy and must
  bootout+bootstrap, since `launchctl kickstart -k` restarts the job from
  launchd's STALE in-memory definition and would silently change nothing.
- **self-update re-sources the lib after a payload swap.** The script sources
  `release.sh` at the top — i.e. the copy from BEFORE the swap — so without the
  re-source a helper shipped by the very release being installed would not be
  defined, and the fix would land one update late. install.sh already had the
  same re-source for the same reason.
- **The resolver ships in install.sh's inline `curl | bash` fallback**, via
  `HELPER_NAMES` in `scripts/sync-release-fallback.mjs`. Piped mode has no
  local lib to source, so a resolver missing there would render an EMPTY value
  on the primary install path. The patcher functions are deliberately absent
  from that list: only self-update calls them, and it always sources the lib.

- **The claim is also LIVE — the service env only moves on an opencode restart,
  and a CLI-only update restarts nothing (issue #1684).** `claude update` via
  the About row, self-update's CLI step (restart plan `none`), a manual update
  or Claude's own auto-update all changed the CLI while the running opencode
  kept claiming the old number, so new models failed with "Claude Code 2.1.207
  does not support this model" next to a current About row. So manta-server
  keeps `~/.manta/claude-cli-version` (the real `claude --version`) current —
  `src/server/claudeCliVersion.mjs`: at boot, hourly, on every CLI-detector
  probe, after `upgradeCli("claude")`; atomic, only on change — self-update
  refreshes it right after its CLI step (`write_claude_cli_version_file`), and
  the plugin's `cliVersion()` claims the HIGHEST of env, that file and
  `CC_VERSION_FALLBACK`, re-read per request (mtime-cached, never throws). No
  opencode restart per CLI update — **do not "fix" a stale claim by restarting
  opencode, it kills every in-flight turn.** The plugin floor
  (`CC_VERSION_FALLBACK`) and `manta_claude_cli_version_floor` are kept equal
  (2.1.293, the Haiku 5.5 gate); raise both together. A stale env claim is now
  lifted to that floor rather than honoured.

If a model starts failing this way again, check what the box actually claims
(`systemctl --user show opencode-serve -p Environment`) before touching
anything else — and note the number in the error is the plugin's claim, never
the CLI's real version.

### Out-of-memory heap snapshot (2026-11-30) — automatic, every box, only when the disk has room

manta-server crashed twice on 2026-11-30 with "JavaScript heap out of memory" and left only a stack trace. V8 can write ONE heap
snapshot just before it dies of that. No setting, no manual step; `--max-old-space-size` is deliberately NOT touched.

- **The server arms it itself, per start** (`handleHeapSnapshotsAtBoot` in `src/server/heapSnapshots.mjs`, called from `index.mjs`): after the
  retention sweep it reads the free space of the snapshot directory's filesystem (`fs.statfs`, `bavail × bsize`) and calls
  `v8.setHeapSnapshotNearHeapLimit(1)` only if free ≥ heap limit × 1.5 + 1 GiB (a snapshot is about heap-sized, ~4.3 GB here, and a snapshot onto a
  nearly full disk makes a crash worse). Otherwise it stays off and ONE `[heap-snapshots] out-of-memory snapshot DISABLED: free X … needs Y` line
  says so. Decided once per start, not re-checked. A statfs failure counts as "no room". A static `--heapsnapshot-near-heap-limit` flag cannot
  make that decision, which is why it is NOT used. Proven on node 22 and the box runtime (24): the runtime call writes into `--diagnostic-dir`.
- **`--diagnostic-dir` is required** (argv or NODE_OPTIONS): without it V8 writes the snapshot into the working directory, so a process started
  without one never arms it (and says so in one line).
- **Three supervisors agree** (same rule as `ANTHROPIC_CLI_VERSION`): `scripts/systemd/manta-server.service` and
  `scripts/launchd/com.mantaui.server.plist` carry `--diagnostic-dir=@@HEAP_SNAPSHOT_DIR@@`, install.sh substitutes it in the systemd render AND in
  `install_launchd_agent` (`$(heap_snapshot_dir)`), and its nohup fallback passes the same flag. `heap_snapshot_dir` lives in
  `scripts/lib/release.sh` and ships in install.sh's piped fallback (`HELPER_NAMES`); a drift-guard test in `release.test.mjs` pins all of it
  (including that no static snapshot flag appears anywhere).
- **Existing boxes converge through the update**, no extra restart: `restart_server` in self-update.sh calls `ensure_server_heap_snapshots`
  (release.sh) right before the restart it already does. systemd: the `ExecStart` is patched in place (`--diagnostic-dir` inserted before the
  script path; an operator's own `--diagnostic-dir` left alone), then `daemon-reload`. macOS: PlistBuddy inserts the `ProgramArguments` entry, then
  bootout+bootstrap (never kickstart: it would restart the STALE definition); that reload already restarts the agent, so it sets
  `MANTA_SERVER_RESTARTED_BY_PATCH=1` and `restart_server` skips its kickstart. Idempotent, never fatal; self-update re-sources the lib after a
  payload swap, and the call is guarded on the function existing.
- **The snapshot is the process's memory — it may contain secrets, box tokens and conversation text.** Directory `~/.manta/heap-snapshots`
  (0700, tightened if looser), files are never read, uploaded or sent anywhere by Manta; it is for a person on the box. Do not add a
  diagnostics-upload path for it.
- **Retention** (runs at every start, before the room check): keeps the newest 1 snapshot, deletes any older than 14 days, touches only regular
  `*.heapsnapshot` files (never follows symlinks), and logs ONE `[heap-snapshots] a heap snapshot from a previous crash is on this box: <path>
  (<size>, written <time>)` line so it gets noticed.
- Tests: `src/server/heapSnapshots.test.mjs` (child node with a tiny `--max-old-space-size` runs the real boot and then out of memory: a
  `.heapsnapshot` appears in `--diagnostic-dir`; with no room, or without the boot call, none; the room rule with injected statfs and heap limit,
  sweep and boot cases), and the heap cases in `scripts/lib/release.test.mjs`.

### Verifying a deploy actually landed

Never trust "the workflow was green" alone for the FIRST run of a new pipeline —
check the live artifact:
```
curl -s -o /dev/null -w "%{http_code}\n" https://mantaui.com/llms-install.md   # web
curl -s -o /dev/null -w "%{http_code}\n" https://mantaui.com/downloads/Manta-latest.dmg  # desktop
# server — there is NO `manta-latest-<arch>.tar.gz`; those URLs 404. The only
# stable name is the manifest, which names the VERSIONED tarball per arch:
curl -s https://mantaui.com/releases/manta-latest.txt   # version= + file_/sha256_ per arch
curl -s -o /dev/null -w "%{http_code}\n" https://mantaui.com/releases/manta-<version>-linux-x64.tar.gz
curl -fsS https://gateway.mantaui.com/healthz    # gateway → {"ok":true}
node /tmp/opencode/asc.mjs   # (on the box) — ASC build state for iOS (VALID = really uploaded)
```
For byte-parity, `sha256sum` the live file vs the repo copy (the web workflow
already does this and fails red on drift).

## macOS box (BET-274) — design decisions, do not re-derive

The installer supports macOS (Apple Silicon only) as a box OS alongside Linux.
Don't re-litigate these — they're fixed by the BET-274 epic and a regression on
any of them breaks the macOS path.

- **Apple Silicon only.** `resolve_arch` in `scripts/install.sh` maps
  `(uname -s=Darwin, uname -m=arm64)` → `darwin_arm64`; an Intel Mac
  (`Darwin + x86_64`) dies immediately with a clear "Apple Silicon only"
  message pointing at the desktop app. There is no `darwin-x64` build
  target and there is no plan to add one.
- **Service manager = `launchd` LaunchAgents, NOT systemd.** The two
  services run as per-user LaunchAgents under
  `~/Library/LaunchAgents/com.mantaui.{server,opencode}.plist`
  (templates in `scripts/launchd/`). Loaded with `launchctl bootstrap
  gui/$(id -u) <plist>`, restarted with
  `launchctl kickstart -k gui/$(id -u)/<label>`. The Linux `systemd
  --user` path is gated on `command -v systemctl`; macOS never has it,
  so `install.sh` branches to `elif [ "$IS_MACOS" = "1" ]` for both
  service installs. `self-update.sh` mirrors the same three-way branch
  (`systemctl` → `launchctl` → manual warn). **LaunchAgents load at GUI
  login and survive reboot as long as the user is logged in** — a
  headless-never-logs-in Mac is unsupported (no `enable-linger` analog;
  LaunchDaemon requires root and is out of scope).
- **Loopback + Tailscale-only ingress.** The Caddy/apt/DNS/gateway-TLS
  privileged section (install.sh 7.5 A/D/E) is gated on a single
  `SKIP_PUBLIC_TLS` predicate, which merges the macOS case with the
  existing tailscale case: both skip the public TLS sub-steps. **The
  gateway-register sub-steps B/C STILL RUN on macOS** — they are
  user-space and the gateway_token is still needed for APNs push.
  `hostname -I` (BSD-incompatible), `ss -tlnH`, `loginctl
  enable-linger`, and the Caddyfile `sed -i` (which is GNU-only) are
  all inside OS-guarded blocks and macOS never reaches them. Confirmed
  by the audit in BET-278 item #4. **Do not bypass the
  `SKIP_PUBLIC_TLS` gate** — the macOS install dies on `:80`/`:443`
  binding without sudo, and there's no path to making public TLS work
  on macOS in v1.
- **`darwin-arm64` tarball built on `macos-15` GitHub runner.** The
  `server-tarball-deploy.yml` workflow matrix is
  `[x64, arm64, darwin-arm64]`, with `runs-on` switching to
  `macos-15` for the darwin leg. Cannot cross-compile: node-pty's
  native ABI is host-tied, so the macOS build MUST run on a Mac.
  Don't add a `darwin-x64` job — Apple Silicon Macs are the only ones
  we ship a box for.
- **Arch resolution single-source-of-truth.** Three files share the
  same arch map and MUST stay in sync:
  - `scripts/install.sh` `resolve_arch` → `linux_x64` | `linux_arm64` |
    `darwin_arm64` (the underscore form is the manifest key).
  - `scripts/release/pack.mjs` `resolveArch` → `{ key: "...", file: "..."
    }`, where `file` is the hyphen form used in tarball filenames
    AND nodejs.org's `node-v<v>-<file>.tar.gz` token
    (`darwin-arm64`).
  - The combined manifest (`file_darwin_arm64=` + `sha256_darwin_arm64=`
    keys) emitted by `scripts/release/merge-manifest.mjs` and the
    `server-v*` workflow.
  If you rename or re-shape any of these three, do it in all three in
  the same PR — `install.sh`'s `manifest_get "$manifest" "file_$ARCH_KEY"`
  assumes the underscored key exists in the manifest, and the workflow's
  matrix value is what the tarball filename uses.

## Plugins — YAML manifests (v2, BET-189)

User/AI-authored YAML manifests at `~/.manta/plugins/<name>.yaml` on the
**machine the user wants to drive** (today: only the connected Mac —
`host:"mac"` is the only accepted value). Replaces the v1 TypeScript handler
model (BET-183/184/185): `src/main/handlers/iosBuild.ts` and the `HANDLERS`
map are gone. A plugin is now one YAML file; the executor reads every
`*.yaml` in the folder on startup + on every `fs.watch` burst and dispatches
matching capabilities. The generic job spine (`src/server/capabilities.mjs`,
`/api/cap*`, SSE envelopes, sweep, completion-notify) is **byte-identical**
to v1 — v2 only changed what runs inside the executor.

**Read first**: `docs/mantaui-plugins.md` (spec v3 — constants + the
shared-manifest module + execution semantics) and
`docs/plugins-authoring.md` (author-facing schema reference). Constants live
in `mantaui-plugins.md` and there only.

### Manifest schema + grammar limits

- **One YAML file, validated by a shared module.**
  `src/shared/pluginManifest.mjs` is the single source of truth — imported
  by BOTH `src/main/capExecutor.ts` (the executor that reads manifests off
  disk and runs them) and `src/server/plugins.mjs` (the in-memory registry
  the renderer reads). Pure functions only, no `electron`/`node:fs` deps
  beyond YAML parsing + `resolveCwd`'s existence check. Every public
  function is unit-tested in `src/shared/pluginManifest.test.ts`.
- **Grammar limits are deliberate — extensions are refused on principle.**
  The `if:` expression has EXACTLY three forms (`inputs.<id>`,
  `inputs.<id> == <token>`, `inputs.<id> != <token>`). No `${{ }}`, no
  operators, no functions, no function-call forms. Unknown top-level or
  per-step keys fail validation with `unknown key "<key>"` — typo
  protection. If a use case seems to demand a new grammar form, that's a
  MantaUI change, not a plugin change.
- **`host` accepts ONLY `"mac"` in v2.** Anything else fails with
  `host: only "mac" is supported`. Other hosts are not implemented;
  adding them is a design decision.

### Shared-module rule

`src/shared/pluginManifest.mjs` is the only place that parses + validates
manifests and computes `buildEnv`/`resolveCwd`/`evalIf`. **Never copy
manifest logic into the executor or the server.** Adding a new validation
rule there is reflected in every consumer and every test. The single
exception is `host`-routing in the executor — `plugin.write` is a
built-in that runs the same validator, writes the YAML to
`~/.manta/plugins/<name>.yaml`, and rescans.

### Hot reload + registry publish

- The executor `fs.watch`es `~/.manta/plugins/` (500ms debounce) and
  rescans on change, at startup, and on every SSE (re)connect.
- After every scan, the executor PUTs `/api/plugins/registry` to
  manta-server (Bearer auth, same header helper) with the current rows
  — including INVALID manifests with their `error` so Settings and
  `plugin_list` can show parse failures. Server keeps it in-memory only
  (`src/server/plugins.mjs`); the executor republishes on every reconnect,
  covering server restarts.
- Adding/editing a YAML does NOT require restarting MantaUI or the
  executor.

### `plugin.write` built-in

The only hard-coded capability in v2 is `plugin.write`: a `capability:"plugin.write"`
job validates its YAML payload, writes `~/.manta/plugins/<name>.yaml`,
rescans, and returns `{name, valid: true}` — or the validator errors
verbatim. Everything else is a manifest lookup. The runner has NO
`HANDLERS` map and NO `CapHandler`/`CapCtx` indirection — only a
`plugin.write` branch and the manifest runner. Adding capability #N is
writing one YAML file, not editing TypeScript.

### Trust model (toggle only)

The "Run plugins on this machine" toggle in **Settings → Plugins** (desktop
only, `MobileSettings.tsx` untouched) is the ONLY gate. Default OFF. The
executor gates itself at startup on `pluginsEnabled`. With the toggle
OFF, the plugin system is dormant: no scan, no registry publish, no job
dispatch. There is no per-plugin confirmation — every plugin under
`~/.manta/plugins/` runs whatever commands it says. The folder is treated
like `~/.ssh/authorized_keys`: only the user (or the AI on their explicit
request) puts files there.

The config rename `capExecutorEnabled` → `pluginsEnabled` is a one-time
migration in `src/main/config.ts` (`src/shared/configMigration.mjs` is the
electron-free, unit-tested core). The v1 fields `iosBuildRepoPath` /
`iosSimulatorName` were DROPPED — there is no auto-generation of a
manifest from the legacy fields; the user re-authors once via the AI.

### Deletion of the TS handler layer (BET-189's hard rule)

The deletion list at the bottom of BET-189 is a deliverable, not a
suggestion. v1's `HANDLERS` map + `CapHandler` type consumers in
`capExecutor.ts`, the per-plugin TypeScript handlers, and the v1 AI tool
`ios_build` are gone. Re-adding ANY of them is the wrong fix — extend the
shared manifest module instead. Adding a new executor host is a v3
decision.

### Sweep-alignment timeout cap (30 min)

`parseTimeout` in `src/shared/pluginManifest.mjs` caps manifest timeouts
at 30 minutes. The reason: the server sweep
(`src/server/capabilities.mjs` `sweepCapJobs`) fails any `running` job at
30 min; a longer manifest timeout would be killed by the sweep anyway, so
raising the cap is impossible without raising the sweep (out of scope).
The executor's own per-job abort is 25 min — below the cap on purpose so
the Mac fails first and reports properly.

### macOS PATH gotcha (still true)

GUI-launched Electron apps do NOT inherit the user's shell PATH.
`Homebrew`/`nvm`-installed `npm`/`npx`/`pod` are invisible to a spawned
child and `exec` fails ENOENT even though the same command works in
Terminal. `capExecutor`'s `exec` builds its env as
`{...process.env, PATH: "/opt/homebrew/bin:/usr/local/bin:" + (process.env.PATH ?? "")}`
(Apple Silicon + Intel Homebrew). The ENOENT rejection message tells the
user to install via Homebrew — never silently swallow it.

### busConsumer (one SSE code path, still true)

`src/main/busConsumer.ts` is the ONLY SSE consumer in `src/main/`. Both
`desktopNotify` (filter `kind === "desktopNotify"`) and `capExecutor`
(filter `kind === "capJob"` + catch-up via `onConnect`) build on it. No
module-level singletons — each `createBusConsumer` call owns its own
state. `desktopNotify.ts` is ~40 lines; `capExecutor.ts` adds zero SSE
plumbing of its own.

## Mobile CSS hook-class contract (BET-415) — RETIRED (BET-559)

BET-559 deleted `mobile/mobile.css` and the web/PWA client that consumed it.

BET-578 stripped the hook classes that were genuinely dead (no mobile CSS, no
desktop CSS, and no other consumer): `manta-composer-meta/-trust/-textarea`
(InputArea), `manta-session-toolbar` (ComposerParts), `manta-ctx-track` and
`manta-stale-full/-min` (ContextBar), `manta-session-crumb/-branch` and the
bare `manta-session-menu` root + `manta-session-mode-toggle` hook (SessionHeader),
and the bare `manta-model-picker` root (ModelPicker).

The rest of the `manta-*` classes are **not** inert and were kept: the desktop
visual gate (`tests/visual/screens.mjs`) uses them as popup-trigger selectors
and surface-coverage markers (`assertSurfacesClosed` scans `[aria-haspopup]`
elements for the `manta-` prefix). Do not strip these without reconciling the
gate first:

- `manta-composer` (InputArea wrapper) — gate region
- `manta-model-picker-btn`, `manta-model-dropdown`, `manta-effort-picker-btn`,
  `manta-effort-dropdown` (ModelPicker) — gate actions/regions + coverage
- `manta-session-header`, `manta-ctx-pill`, `manta-ctx-popover`,
  `manta-session-menu-trigger`, `manta-session-menu-dropdown` (SessionHeader) —
  gate regions + coverage
- `manta-composer-input-row`, `manta-recording` —
  live desktop CSS in `src/renderer/index.css`
- `manta-folder-picker` (FolderPickerModal) — gate region/snapshot

Do not reintroduce `manta-*` classes as **mobile** CSS hooks: there is no
mobile client selecting on them anymore.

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

## Work tracking (Multica)

MantaUI has a Multica workspace for structured issue dispatch to AI agents.

- **Workspace**: https://multica.ai/better-ui (ID: `264c89bb-4659-4570-af7b-5f8daaf87985`)
- **Agents** (all OpenCode runtime):
  - `manta-dev` (ID: `ab49c3e2-0239-43cb-81cf-32d3ee9102f2`) — the single implementer, covers the full codebase
  - `manta-pm` (ID: `df781c72-9408-47e3-be9e-cfa317ed6bc9`) — delivery coordinator / decomposer / merger
  - `manta-reviewer` (ID: `f4605213-cc2e-4ab6-9e53-af6695174779`) — PR review gate
  - `manta-ops` (ID: `b3f61b23-bceb-4cba-8404-574cff90ee5b`) — board liveness (autopilot PAUSED since 2026-07-21)
- **Skill**: `verify-build-manta` (ID: `ef855df1-92f6-4cff-906f-80f8ab53b48e`) — runs `npm run typecheck && npm test`

**The implementer was renamed `better-ui-dev` → `manta-dev`** (the agent id changed
too — `87bf6d8f-…` is the retired one). Any doc, skill, or issue template still
saying `better-ui-dev` is stale; `multica issue assign … --to better-ui-dev` no
longer resolves.

**Source of truth**: `.multica/` directory in this repo. Edit files there, commit, then push to Cloud.

```bash
# Push updated agent instructions
multica agent update ab49c3e2-0239-43cb-81cf-32d3ee9102f2 \
  --instructions "$(cat .multica/agents/manta-dev.md)"

# Push updated skill
multica skill update ef855df1-92f6-4cff-906f-80f8ab53b48e \
  --content "$(sed '/^---$/,/^---$/d' .multica/skills/verify-build-manta/SKILL.md)"

# Push updated workspace context
multica workspace update 264c89bb-4659-4570-af7b-5f8daaf87985 \
  --context-stdin < .multica/workspace-context.md

# Create and assign an issue
multica issue create --title "..." --description "..." --project <project-id> --priority medium
multica issue assign <key> --to manta-dev

# Check status
multica daemon status
multica runtime list
```

Full CLI cheat sheet: `/home/dev/projects/shared/multica/setup.md`

### Board self-healing — two cron sweeps, one failure mode

**Multica agents are event-triggered: a run starts when an issue is ASSIGNED to
an agent. Nothing polls on their behalf.** Every "the board is stuck again"
report so far traces back to that one fact — some transition was supposed to
fire and didn't, and no amount of correct-looking status will make it fire
later. Two deterministic CI sweeps close the loop. Neither is an agent, so
neither can itself go quiet:

| Sweep | Cadence | Fixes |
|---|---|---|
| `scripts/multica-unblock.mjs` (in `multica-close-on-merge.yml`) | hourly + after every merge | a `blocked` issue whose named blockers are all `done` → `todo` |
| `scripts/multica-unstick.mjs` (`multica-unstick.yml`) | every 15 min (throttled — see below), plus on every PR opened / marked ready | an agent-assigned `todo`/`in_progress`/`in_review` issue with nothing in flight and a terminal (or missing) run → re-dispatched to whoever owes the next move |
| `scripts/agent-branch-pr.mjs` (`agent-branch-pr.yml`) | on every push to `agent/**` or `multica/**` | a pushed agent branch with no pull request → one is opened for it |

The two are complementary and never act on the same issue: unblock owns
`blocked` and changes STATUS (plus the one assignment `next_owner` declares —
see below); unstick owns the live statuses and changes ASSIGNMENT. Unstick's routing mirrors the pipeline — implementer → reviewer,
reviewer → PM, stalled PM → re-run — and it refuses to act on human-assigned
issues, on anything with a run in flight, or twice on one issue inside two
hours. All the judgement is the pure `decideUnstick` / `screenIssue` pair,
unit-tested in `scripts/multica-unstick.test.mjs`.

**Why `todo` is in unstick's scope — the two sweeps would otherwise drop the
work between them.** A STATUS change dispatches nothing (only an assignment or a
comment does), so when unblock flips a `blocked` issue to `todo` it fixes the
label and starts nobody. The `todo` rule re-fires that issue's existing
assignment ~30 minutes later, which is what actually restarts the epic.

**Sequencing a chain of children — `next_owner`, NOT a pre-assignment.**
Assigning an issue DISPATCHES A RUN immediately, whatever its status (verified
live 2026-08-02: assigning a `blocked` issue started an agent on it seconds
later). So "who owns this next" and "start now" used to be the same act, leaving
a PM sequencing an epic only two bad options — start an agent before its
prerequisite exists, or leave the issue owned by nobody. **An unassigned issue is
invisible to BOTH sweeps** (unblock only writes status; unstick skips anything
not agent-assigned), so option two is a permanent silent stall: it is exactly
how BET-556..559 sat untouched while the iOS epic stopped dead. Parking the
issue on a HUMAN is the same dead end — unstick deliberately never pages an
agent about work a person has taken.

The fix is to keep the two apart. A queued child carries:

```
status:      blocked
waiting_on:  "BET-555 (S3a) must be done — …"     ← its real blockers
next_owner:  "macos"                               ← who starts it, later
```

unblock assigns `next_owner` at the moment the blockers clear, which is the one
moment dispatch-on-assign is correct. No `next_owner` → status-only, exactly as
before. An unresolvable name does NOT release the issue: it stays `blocked`
(and so stays in scope for a corrected value) rather than becoming an unowned
`todo` no sweep will ever revisit. Logic is the pure `resolveNextOwner`,
unit-tested in `scripts/multica-unblock.test.mjs`.

**`waiting_on` is machine-read — cite ONLY real blockers in it.** Every issue
key in that field is a blocker. Naming the parent epic for context ("per BET-550
stage order") deadlocks the child permanently: the epic cannot go `done` until
its children do. Self-references are dropped; a parent's key is
indistinguishable from a blocker's and is not. Rationale and stage ordering go
in the DESCRIPTION. Always `node scripts/multica-unblock.mjs --dry-run
--verbose` after editing a note — it prints the resolved blocker list per issue,
which is how this trap was caught.

**A branch is not a hand-off — CI opens the PR.** The `macos` worker is
forbidden from opening pull requests (it runs on a daily-driver laptop holding
signing certificates), and `.multica/agents/macos.md` declares the git branch to
be "the hand-off medium" that the Linux agents consume. Nothing consumed it:
BET-555 built cleanly, pushed `agent/macos/bbb581a9`, set itself `in_review`,
and the iOS epic stalled behind a branch no one could review. `agent-branch-pr.yml`
now carries ANY pushed `agent/**` / `multica/**` branch into a PR — which also
covers a run that dies between its push and its hand-off (BET-569 died exactly
there, leaving a green PR stuck as a draft). Two constraints on it:

- **It must use `BUNDLE_PUSH_TOKEN`, not `GITHUB_TOKEN`.** GitHub suppresses
  `pull_request` workflows for a PR opened with the default token, and `ci.yml`
  runs only on `pull_request` + pushes to `main` — so such a PR would carry NO
  checks while `typecheck-test` is the one required context. Permanently
  unmergeable is a worse failure than the stranded branch it replaced.
- **Multica links a PR by the key in its TITLE**, so the branch should be
  `multica/<KEY>-<slug>`; the key is otherwise recovered from commit subjects,
  and failing that the PR is opened unlinked with a warning.
- **`on: push` reads the workflow file from the PUSHED BRANCH, not `main`** — so
  a branch cut from a `main` that predates the workflow never triggers it. This
  bit BET-556 minutes after the workflow landed. Self-resolving as branches move
  forward; for an older branch use
  `gh workflow run agent-branch-pr.yml -f branch=<branch>`, which runs `main`'s
  copy. Applies to any branch-triggered workflow added here.

**The 15-minute schedule is fiction — assume hours.** GitHub throttles cron
hard: ticks 58-202 minutes apart on 2026-08-01, and a 66-minute gap on
2026-08-02 while three finished issues sat idle. `multica-unstick.yml` therefore
also runs on `pull_request` `opened`/`ready_for_review` — an implementer
finishing merges nothing, so the merge-event trigger never fires for it and the
throttled cron was the only thing left. Paired with `MULTICA_UNSTICK_PR_GRACE_MIN`
(3 min when the issue has a live PR, vs the 30 the no-PR case still gets, since
a terminal run plus a published PR is unambiguous), a dropped hand-off now
routes in minutes. Fork PRs carry no secrets, so the job skips them.

**These are backstops, not the mechanism.** Agents are still required to hand
off explicitly (`.multica/skills/manta-pr-workflow/SKILL.md` step 10); the sweep
costs 15-30 min of wall clock. A rising rate of unsticks (grep the workflow runs,
or the `unstick_*` metadata on issues) means an agent is systematically dropping
hand-offs — fix the agent, don't lean on the sweep.

**GOTCHA — a comment on an agent-assigned issue DISPATCHES A RUN** (`kind:
"comment"` in the task-run's attribution; verified live 2026-07-27). That is why
unstick records its ledger in `unstick_last` / `unstick_action` /
`unstick_reason` METADATA rather than the audit comment it originally posted:
after a reassign the comment queued a second run of the agent it had just woken,
and before a reassign it would wake the stalled agent being routed away from.
Metadata writes are inert. Anything automated that touches an agent-assigned
issue must account for this — a "harmless status comment" is an agent run.

**A decomposition issue — one whose deliverable is other issues — has exactly
one owner.** BET-484 and BET-475 both decomposed concurrently on 2026-08-01
(two assignments, or an assignment plus a comment, fired two runs and produced
two trees a human had to diff and cancel). Such an issue has one assignee and
is never re-assigned or re-dispatched while a run is in flight; before
decomposing, check whether the children already exist and stop rather than
filing a second set. If two trees do exist, they are reconciled by a human, not
by an agent picking one — an agent must not cancel another agent's issues.

**`manta-ops` is NOT part of this.** It's an agent driven by a Multica autopilot
that has been paused since 2026-07-21, so every recovery path its instructions
describe (`manta-pm.md` cases D and E) currently routes to nobody. The CI
sweeps exist precisely so board liveness doesn't depend on an agent being
switched on.

**Useful Multica REST endpoints** (all `Bearer $MULTICA_TOKEN`; the OpenAPI
surface is undocumented, so these were mapped by proxying the CLI):

```
GET  /api/issues?workspace_id=&status=&limit=      → {issues:[…]}
GET  /api/issues/BET-N                             → issue (id, status, assignee_id, metadata)
GET  /api/issues/BET-N/task-runs?workspace_id=     → [run…]  (NOT /runs)
GET  /api/issues/BET-N/pull-requests?workspace_id= → {pull_requests:[…]}  (state: draft|open|merged|closed)
PUT  /api/issues/BET-N?workspace_id=               → {status} or {assignee_id, assignee_type}
POST /api/issues/<uuid>/rerun?workspace_id=        → re-fire the current assignment
PUT  /api/issues/<uuid>/metadata/<key>?workspace_id= → {value}
POST /api/issues/BET-N/comments?workspace_id=      → {workspace_id, content}
```

Two traps that cost real debugging time: the comments route needs `workspace_id`
on the QUERY STRING (a body-only workspace 400s) and its field is **`content`**,
not `body` — the close-on-merge workflow shipped with both wrong plus a missing
`MULTICA_TOKEN` env, so its "closed without merge" comment had never once
posted. And `metadata` is not writable through a `PUT /issues/<key>` (it returns
200 and silently discards it) — use the dedicated per-key route above.

## Agents: learned preferences and the weekly team check-up (Architect v2 PR D)

Spec `docs/superpowers/specs/2026-11-27-architect-v2.md` §5; deferred bits in `docs/agents/follow-ups.md` ("From Architect v2 PR D").

- **Learned preferences** (`src/server/agentLearning.mjs`, wired in `index.mjs`). `afterJobEnded` → `noteEnded(job)`; 30 minutes later (`runDue`, a 60 s
  poller) the task is read for five kinds of signal (the first text part of the user's own messages in the task, their next chat message after a result
  that was then continued / handed over again, TYPED answers to its questions [a picked label is context only], an undone change [context only], the
  MESSAGES of commits by someone else after `job.endHead` [no merges, nothing reachable from the default branch, never a diff]); pasted-looking
  messages are skipped and of the agent's result only the first line is given, as context. ONE `agent-learning` model call proposes 0–3 rules. The
  server checks facts: the quote is verbatim in a quotable signal, the rule is one plain short paragraph naming no domain, path, address, package or
  command its quote doesn't, not a duplicate, neither quote nor rule tombstoned, `replacesId` exists. Then an independent tool-less check on another
  model (`checkLearnedRule` in `agentScriptReview.mjs`) sees only quote + rule; anything but "clean" stores nothing. Nothing ever asks the user.
- **Storage and records.** Rules live in `~/.manta/agents/.learned/<slug>/<project>.md` and `_all.md` (`## lr_<hex>` blocks, JSON values) — beside the
  change store, NEVER in the agent's snapshotted folder (agent.md + skills), so learning never breaks an Undo, a pending proposal or a Restore of the
  agent. Every write is its own per-rule change record (`origin: {kind:"learned"}`, `before === after`, no bundles, `learnedOp` replanned at apply,
  Undo inverts exactly that rule), with its own 200-record cap. Released by the `learn_preference` autonomy kind: Auto / Tell me apply (Undo on the
  card), Ask leaves a pending card, Never learns nothing. Restore refuses a learned record. Tombstones (quote and normalised-rule hashes) live in
  `~/.manta/agents/.learned.json`.
- **`learn_preference` is a SERVER kind** (`SERVER_KINDS` in `autonomyShared.mjs`): Settings lists it, but `renderPolicy`, a task's limits, `policyKey` and the
  words of a task's report skip it — changing it must never read as "your settings changed" to a running task.
- **Injection.** `buildDispatchPrompt({ learned })` puts the project's rules and the `_all` ones in a data-marked block (≤ 30 rules per file, ≤ 3000 characters)
  after the seat brief of every dispatch, handoff and Architect round. The Architect's context lists a named agent's rules with their ids; a proposal folds one
  into the instructions with `replaces: "lr_<id>"` and the same change retires it.
- **Weekly check-up** (`fleet-checkup`, the second internal routine kind in `routines.mjs`; its routine reaches the agents engine through the `agents` hooks index.mjs gives the routines engine — `refresh`, `checkup`, `checkupHighlights` — and `src/server/checkupWiring.test.mjs` fails if one goes missing, which is what made every run fail with "isn't available on this box yet"; made by `reconcileRefresh` once the Architect exists, tombstoned in
  `.fleet.json` `checkup`). `agents.checkup()` builds the fact sheet (`factSheet()` + `agentCheckup.mjs`: server counts; it includes `team.conversations`, see "The check-up reads short summaries of the week's conversations", and `team.repeatedWork`, the kinds of work handed to Dev again and again, see "Repeated work is a check-up fact") and starts the Architect's round
  stamped `mode: "checkup"` (the monthly refresh's is `routine`); routine rounds release by the user's "Change an agent" level through `decideRelease` (the check-up's own never do: they always wait for a click) ONLY after an independent
  tool-less change review (`reviewRoutineChange`: the instruction diff and every changed skill text vs. the round's stated purpose; flagged →
  `change-flagged`, failed → `change-unchecked`, no verdict → held), with the same exceptions (lead, core, raised isolation, an unfinished round, a script
  review that flagged or couldn't run). A routine create waits for a click (`routine-create`); an `lr_` fold retires the rule only when that review
  confirms it (`contentReview.carried`). The fact sheet probes only paths under the agent's folder and the registered projects. Finished branches unmerged
  for over a day are in the sheet and the report for Manta, not review items for the user.

- **Nothing the Architect needs is gated by the background budget, and trials are not counted.** A trial case is never refused by the background level (even
  "off") or its dollar cap — it is part of the task the user asked for; `agentTrials.mjs` only books the spend. There is **no cap on the number of trials**
  (the 3-per-agent and 6-per-task caps were removed 2026-11-28; the bounds are 3 cases per trial, 2 cases running at once box-wide and the 15-minute case ceiling).
  An Architect draft may take a skill already installed on the box by reference (`installed: {skill, taken, take?}`,
  `readInstalledSkill` in `agents.mjs`, `adoptInstalled` in `agentSkills.mjs`): no fetched page, same path / link / size / licence protections and script
  review, per-skill 20-file / 256 KiB caps lifted. **A fitting skill is adopted whole, scripts included**: the independent script review decides (clean follows the user's
  setting, flagged waits for the click), the Architect's template no longer tells it to drop scripts, and `taken: "part"` is only for files irrelevant to the job. When the lead makes the change itself after an Architect proposal for the same agent in the same chat didn't
  land, its record carries that proposal's research (`researchFrom`). Spec §3.3 / §4.1 / §7.

- **Handoffs have no limits of the lead's own (2026-11-28).** No cap on handoffs per request, no "already changing code for this chat" refusal: every code task has its
  own worktree and branch, so several run at once, also several of one agent. The only bound is the delegate's box-wide running-jobs cap (`MAX_RUNNING_JOBS`, protects the
  box's memory). The lead's brief no longer says "give up after two failures": a handoff that failed for a since-fixed reason is sent again, and the lead stops and asks only when the
  same failure repeats with no fix in sight. `agents.handoff` passes no `admit` hook and no `turnKey` (jobs no longer record one); `admit` stays in delegate as a generic hook.

- **A handoff may name the model for one task (2026-11-28).** `agent_handoff` takes an optional `model` ("provider/model"); an agent's own pinned model (else Auto) stays the default. `agents.handoff` checks it against `listApprovedModels` (the list `agent_change` pins; exact key, else a refusal naming the closest approved ones, nothing starts) and passes it to `delegate.startJob` as `model`, which wins over the pinned one. `continueJob` takes `model` too (checked against the same Sub-ticked catalogue as a new job); with none, the round is sent on the model the task last ran on (`launch.model` is carried forward, Auto's pick included). `jobModelOf` (`jobModel.mjs`) reads it off a record: the wire record carries it as `modelUsed`, Fleet rows as `model`; Fleet's Details and the chat's task cards name it via `taskModelLabel` (the catalog's own name). The posted result carries it too (`metadata.manta.model` → the `background-result` part's `model`), so a finished card still names it after the job store has pruned the record; the store's `modelUsed` is only the fallback for older results. The lead's mechanics and the tool description say when to set it (user asks, independence, a usage limit).

- **Slow git never runs through tmux's helper.** `tmux.run` kills anything after 10 s (and used to say "tmux timed out" for any command); a trial case's
  `git clone --local --no-hardlinks` of a real project is slower than that and failed every case. `src/server/gitExec.mjs` (`gitRun`: execFile, no shell,
  60 s default, `{ timeoutMs }` per call, errors "git <sub> timed out after Ns" / "git exited N: …") is what `index.mjs` wires for the trials (clone: 5 min, never
  more than the case ceiling), delegate, routines, the worktree list and the learning module's commit reader. Full clone kept (not `--depth 1`: a local-path clone
  ignores it and `file://` would drop the history a trial agent may read). An installed skill taken by reference is NOT refused for a description over 300
  characters (the model wrote nothing; the file is copied untouched and the compiled index clips it) — the cap still holds for a SKILL.md the model sends.

## Projects that aren't git repositories (2026-12-05)

Spec `docs/superpowers/specs/2026-12-05-projects-without-git.md`. Nothing fails, is refused or goes read-only because a folder isn't a git repository, or is one with no commit yet; Manta never creates a repository, branch or commit itself, and no prompt says anything about git for such a folder.

- **One fact decides: `checkoutState` (`src/server/gitState.mjs`)** — `commit` / `no-commit` / `no-repository`, from `git rev-parse --verify --quiet HEAD^{commit}` (exit 1 = no commit, git's own "not a git repository" = none). Any other git failure (timeout, dubious ownership) is THROWN, never read as "no repository". `hasNothingToBranchFrom(state)` is true for the last two. Git 2.42+ would make an ORPHAN worktree in a repository with no commit, so the probe runs BEFORE a worktree is attempted, never after a failure.
- **Where it applies:** `delegate.prepareWorktree` (`startsInFolder`: the task runs in the folder itself, `worktree`/`branch`/`baseSha` null, `isolation` stays `"worktree"` with the same file-edit and shell grants; a probe that can't answer tries the worktree as before, and a worktree failure in a repository with a commit still refuses), `routines.startRun` ("Make changes" runs in the folder; an unreadable probe fails the run with its sentence), `agentTrials.copyCheckout` (a plain `fs.cp` copy with links kept as links, then the same outside-link check and free-space rule, sized with `du`), `requests/delivery.mjs` (`startOf`: the work began with no commit; at the end only a folder that has a commit records code versions, so a task that ran `git init` and committed leaves them).
- **An editing task is never started under Manta's own folders** — the check also covers a task with no worktree (`editsIn` in `startJobV2`).
- **Prompts:** `buildJobPrompt` tells only a job in its own worktree to commit; a job with no worktree is told nothing about git. A trial case's prompt claims no worktree or branch for a plain copy.
- **Fleet:** a task that worked in the folder itself (`workedInPlace`, `jobModel.mjs`) never reads "No files changed" (nothing measured it).
- **Projects (`knowledge/identity.mjs`):** a folder outside any repository is its own project `path:<realpath>` named after the folder, so briefs, learned rules, notes, Fleet sections, "Actions in this project" and `agent_projects` / `agent_handoff` follow with no other change; `git init` there later keeps the same id. The box user's home, `/` and Manta's own folders (`isBoxFolder`, wired in `index.mjs` from `isInsideMantaFolders`) stay `box`; notes already saved under `box` stay with it.
- **"New project"** (`local.createScratchProject`) runs a plain `git init`: no branch name, no first commit.
- **Wording:** the built-in agent texts, the lead brief, the new-agent template and the agent "Works" setting describe an own branch as what happens in a git repository (template rollout keeps user-edited agents as they are). Not changed: a trial with no project still uses an empty scratch repo with one empty commit (it is a private throw-away folder, not the user's), and `box_read`'s `git_status` / `git_log` still report git's own failure when the model asks them about a folder that isn't a repository.

## Launch visibility: unconfirmed launches settle, the same work isn't started twice, the lead sees what runs (2026-12-08)

Live evidence: a lost create left a job "running" for 38 h, an opening prompt that never landed left one "running" with an empty session (and "Couldn't confirm this started" on its card, request operation `unknown`), each held one of the box's running slots (the cap counts `running`, `uncertain` included, so handoffs were refused as "all slots busy"), Fleet showed them in progress, and the lead — told "unconfirmed" — started the same work again.

- **A launch that stays `uncertain` is settled by the 60 s sweep** (`settleNeverCreated` / `settleUnadmitted` in `delegate.mjs`, from `reconcileV2Jobs`; first launches only, never a continuation or a resume). After `UNCERTAIN_GRACE_MS` (3 min): the session was never created (a clean 404 on a record never submitted) → the launch is **released**; the opening prompt absent (clean reads in the order inbox → user messages → active set, then the session itself must read `found`; the inbox may hold only Manta's own move) → within `UNCERTAIN_RESEND_UNTIL_MS` (30 min) the SAME prompt is sent again under its own message id (opencode admits an id once, `docs/opencode-v2/spikes/round1-b.md`; a `409` is "it is already there", never a refusal), at most 4 times per process (a restart starts the count again); later than that, or after a refusal of the re-send, the launch is released. **An unreadable source proves nothing**: no read that failed ever causes a send or a release.
- **Releasing NEVER deletes anything** (review 2026-12-08): no snapshot of three services excludes a late admission or someone typing into the job's window, so the sweep never removes a session, window or worktree and never calls the rollback. `releaseLaunch` marks the record `failed` / `launchState:"never_started"` / `endReason:"never-started"` / `cleanedUp:false` (kept from retention, still pointing at the session and worktree), under the lock and only if the LIVE record is still the same uncertain first launch; that gives back the running slot and Fleet's "running" row, and `abandonRequestOf` makes the request operation `never_started` (retryable by its id). A launch a reconcile was finishing (a lost create that landed) and that is refused before anything is sent — its project notes couldn't be attached — is released the same way, not rolled back (the live call's own refusal still undoes what it made). A later end or delete of the released job leaves its operation alone (`afterJobEnded`). Known limit: a prompt admitted after the release is not fenced; it runs in a session the record still points at.
- **A bound launch whose record AND session are both gone ends as "ran, outcome not recorded"** (`delivery.reconcile` → `endUnrecorded`): bound (job receipt or session binding), no job in the strict read, the session a definite 404, no COMPLETE `terminal` entry → the operation goes started → terminal, a `launch-recovery` entry `{state:"ended-unrecorded"}` is written, and the stored `START_UNKNOWN` receipt becomes `ENDED_UNRECORDED` ("start it again as new work if it is still needed"). It is never `never_started` (it did start; that would make it retryable by id and re-run work that may have committed) and no evidence fact is recorded. An unreadable read or a session that still exists leaves it `unknown`. Tests: `launchFailures.test.mjs`.
- **Dedupe (`findDuplicateLaunch`, `delegate.mjs`):** a new launch is refused — `{ok:false, code:"ALREADY_RUNNING", jobId, error:"already running: …"}` — when a `running` task (an unconfirmed launch counts) of the SAME agent in the SAME project (project slug, else the same folder) has the same title (compared as plain lowercase words) or the same BRIEF (the lead's own text — `input.taskBrief` / `job.briefKey` — not the dispatch prompt, whose chat excerpt and notes change); the project is the RESOLVED one (`input.projectKey` / `job.projectKey`, else the record's project, else the folder). It is checked under the registration lock, before the box-wide cap (a duplicate on a full box is still "already running"), and, with an approval card in play, BEFORE the card. `agent_handoff` / `agent_start_task` return it as `{ok:false, code:"ALREADY_RUNNING", jobId, error}`. Not asked: `continueJob` / `delegate_send`, a launch carrying the tracker's pre-minted ids, finished tasks. "Same request" alone is deliberately not a criterion (several tasks of one request run in parallel). To start the same work again on purpose, change the title and brief.
- **The lead sees running work:** `GET /api/agents/running-work?sessionID=` (`runningWork` in `agents.mjs`, rendered by `runningWork.mjs`) answers, for a chat Manta leads, the delegate tasks running or unconfirmed in that chat's project (scoped by the project each task RUNS in — `projectKey`, else `project.slug`, else its folder's project — never by the chat that started it; a starting chat is named only when it is itself one of this project's chats; the Architect's rounds and opencode-owned subagents excluded) plus this chat's launches the box found never started in the last 24 h (`settledNeverStarted`, with the `resumeOperationId` to retry by), at most 10 lines. The plugin (`lib/lead.ts`, `work: true`) asks once per reply and every model request of the reply carries the same text. The block sits in the SYSTEM prompt, so a change re-reads the conversation uncached: it is empty when nothing runs, and "started …" moves only in coarse steps (15 min / 1 h / 3 h / 12 h).
- Tests: `delegateV2Jobs.test.mjs` (`settle:` / `dedupe:`), `agentsRunningWork.test.mjs`, `launchFailures.test.mjs` (`settledNeverStarted`), `scripts/opencode-v2/lead-plugin.test.mjs`.

## Agents are written for any project; project facts go in a brief (`draft.brief`)

An agent's instructions and skills are project-agnostic (Architect template + authoring skill). What holds only for the project the request came from is
`draft.brief` on an `agent_propose` / `agent_trial` draft (create or update; an update may carry only the brief). The SERVER picks the project
(`briefProjectOf`: the Architect job's `project`, else the registry project owning its `parentDirectory`; no project, e.g. the task runs in Manta's home, refuses the brief) and
never reads one from the model. The brief is stored as that agent's seat file (`seats/<project>.md`, `added_by: architect`, `SEAT_BRIEF_MAX`) and is part of the SAME change
record (`rec.brief`: text, project, and `previous` = the seat that was there, kept whole): written by `applyLocked` (create: inside `claimAndWriteLocked`; update: before the files move),
taken back by Undo and by an activation rollback, recovered at boot like the files. The seat is outside the snapshot folder set on purpose; Undo refuses (`conflict`) when the seat was edited after
the change. A brief that replaces an existing one is shown beside it on the card and follows the normal release levels. Trials: `trialPlan` returns `brief`; a case in that project is given it
through `dispatchPrompt` (= `buildDispatchPrompt`), and `checkTrial` refuses a trial that ran with a different brief.

## The Architect's harness: `agent_read`, two runs per case, research in trials, no model names (2026-11-30)

- **`agent_read({agent})`** (`agentRead` in `agents.mjs`, route `/api/agents/read`, plugin tool in `tools/agents.ts`): the Architect's read-only look at ONE team
  agent: `agent.md` (+ hash), every file under `skills/` (path + text) and its seat brief for the project the Architect's own task is in. Bound to the Architect's live
  call like every Architect tool (`bindArchitect`), reads through the same safe snapshot as a change record (`readSpace`: no links, 256 KiB per file, 4 MiB, 300 files)
  and takes a slug only (`SLUG_RE`), so nothing else under `~/.manta/agents` (workspace `home/`, other projects' briefs, learned rules, change store, trial results) is
  reachable. The named agents' files in the Architect's brief (`buildArchitectContext`) stay as they were. The brief also states the task's project (`This task's project:
  <name> (id <slug>)`, from `briefProjectOf`; none for a task in the user's home).
- **Trials.** Every case runs `RUNS_PER_CASE` = 2 times (`runsPerCase` dep): the entries of a trial are RUNS, named `<case> (run 1)` / `<case> (run 2)`, each with its own session,
  private copy and 15-minute ceiling; `case` / `run` are on the wire view. `agent_propose` already wants one passing verdict, with its own quote, per entry — so both runs.
  A case with no `project` runs in the project of the Architect's task (`job.project`, else the registry project owning its folder), then the agent's first seat, then an empty
  repo. A trial of an UNCHANGED update draft is allowed (`planChange(..., allowUnchanged)` from `trialPlan` only); a proposal of it still says "Nothing would change".
- **Research in a trial.** The permission rules always allowed the research tools; what refused them was `bindResearcher` (a trial session is not a task's session). A trial case's
  session now binds as that trial's own agent block (`trials.sessionInfo(sid)`), for the case's project, with the outside-query check and the per-turn caps of any task;
  `research_library_save` is refused by the binding and denied by the ruleset.
- **No model names.** `modelNamedIn` (`agentModelNames.mjs`), called by `planDraft` (so by `agent_trial` AND `agent_propose`, not by the lead's `agent_change`): the instructions, the
  project brief and any skill file the Architect WROTE are refused when they hold a provider-qualified model id, a versioned model id (`gpt-5`, `claude-opus-4-1`) or a model family
  named as the thing to use (`use Opus`, `run on Sonnet`). Not checked: evidence quotes, the agent's `model` setting, copied / installed skills (upstream's words).
- **Web search "Couldn't check this query for private material".** There is no model in that check. The plugin's guard (`webGuard.ts`) gave manta-server 5 s to answer; a busy
  server answered in 5–7 s (23 of 78 websearch calls failed on 2026-11-28/30, every one after 5.0–6.0 s), so a public query was refused. The budget is 20 s now (still fail
  closed after it) and the server logs `outside check slow: <tool> took N ms` (never the text). If it comes back, read that line first.
- **Trial concurrency stays 2 (`MAX_RUNNING_CASES`), measured** with `scripts/opencode-v2/trial-footprint.mjs` (sandboxed real opencode, scripted model, real copies of this repository,
  20 tool steps per case, box load ~15 on 8 cores): a running case adds ~70–110 MB to opencode and ~8–9 CPU-seconds over ~42 s (≈0.2 core); the cost is the PRIVATE COPY: `git clone
  --local --no-hardlinks` of a project with 889 MB of git data took 46–48 s and 926 MB of disk per run. The root disk had 4.0 GB free and a copy is refused below 3× the git data
  (2.7 GB), so a higher limit would turn queueing into "Not enough disk space" failures, or leave the root disk nearly full. Memory and CPU would allow ~4; disk allows 2.

## Fleet summaries: what the writer may claim, the Architect, speed (2026-12-01)

- **The summary writer gets NO previous text** (`projectSummaries.mjs`). Every claim must be backed by a line of the current data; "waiting on you" only for a
  listed decision / open question, never from an ended or stopped task (`recentEndedOf` words a task that stopped on a decision nobody waits on as "nothing is
  waiting on you for it now"). `WRITER_VERSION` is stored with each entry: an older entry is not shown and is rewritten at once on the next check (also for
  Quiet projects nobody rewrites: it simply stays hidden). Bump it whenever the prompt rules or inputs change meaning. A manual refresh always rewrites.
- **The Architect's tasks belong to no project** (`projectSlugOfJob` in `agents.mjs`, `isMaintenance` in `agentsFleetTasks.mjs`), whatever `project` they were
  started with (that only decides which project their trials copy): no running row, no project section, not in the writer's inputs; they show under "Not in a project".
- **"In the project" for a branch** (`defaultBranchState`): ancestor of HEAD / origin's default branch, else SQUASH-merged (`git cherry` of the branch's whole
  change, also of the pushed `origin/<branch>` when the local one adds nothing by patch). Merge-commit-only checks called every squash-merged PR "not in the project yet".
- **Fleet reads are slow by NUMBER of calls, not size**: the box's event loop lags by seconds under load, so every disk / git / opencode call waits its turn. Keep
  independent reads in one `Promise.all` (`needsYou`, `fleetTasks`, `fleet`, `scan` per folder, `identify` per folder, the writer's `recentEndedAll`) and never loop
  `await`s over folders or tasks. `createIdentityResolver` asks git's three questions together, shares one lookup per folder and (`staleMs`) renews an expired answer in
  the background instead of making the page wait.
- **A page never waits for git for a branch verdict** (`branchVerdict` in `agents.mjs`; each check is several processes, 19% of the main thread on 2026-12-03). It answers
  at once with what is known — `"unknown"` until the first check has finished — and queues a background check (at most 2 at a time, box-wide) when the answer is missing
  or old. `landed` is remembered for good (a branch never un-lands; in memory, so re-learned once after a restart), `unmerged` is asked again after 5 minutes,
  a failed check after 1 minute. A verdict that changes what a page shows raises the Fleet hint (`onFleetChanged`), so the page re-reads. `branchChecksIdle()` is the test seam.
  The weekly check-up's `factSheet` is the one caller that WAITS (`waitForBranchChecks`, up to `branchWaitMs` = 60 s, still two at a time): on a cold cache every verdict is
  "unknown", and a report that silently left out the unmerged branches would be wrong.

## Agent profile, Team section and the agent conversation (profile v5)

Spec `docs/superpowers/specs/2026-11-28-agent-profile-redesign.md`; mockup `docs/screens/agents/profile-v5.html`.

- **Settings save through the change flow.** `agents:settings-set {slug, field, value}` (`settingsSet` in `agents.mjs`) validates with `planChange`, writes an `update` record with `origin: {kind:"settings"}`, and applies it as the user's own click (so at Ask too); Undo is the ordinary `agents:change-undo`. The one exception is an isolation RAISE, which waits as a `pending` record (reason `isolation`) in Needs you like any raise. Manta and the Architect refuse every field but the Architect's model.
- **The agent conversation(s).** Superseded by "Agents have many conversations" below: `agents:open-chat` / `agents:clear-chat` take a session id now, and the window's folder (not `agents:chats`) says whose conversation it is. `ChatPanel` hides the branch chip, Explorer, fork, delete, plan chip, trust toggle and secrets for such a window (`useAgentConversation`, `SessionHeader`'s `agentConversation`, `InputArea`'s `agentChat`) and KEEPS the model picker, which starts on the agent's own model.
- Profile History lists applied changes only; pending ones are in Needs you.

## Agents have many conversations (sidebar rows, profile tab, Conversations page)

Design `docs/screens/agents/conversations-combined-v2.html` + `-decisions.md` (the looks win). Replaced the one-conversation-per-agent Team block.

- **A conversation is an OpenCode session in the agent's home folder** (`~/.manta/agents/<slug>/home`). `agents:conversations {lines?}` (`conversations()` in `agents.mjs`, pure grouping in `agentConversations.mjs`) lists them per agent: top-level, not internal, directory = the home (any spelling, `agentOfDirectory`); newest first. **Nothing is stored per conversation.** `lines:true` adds each one's last line through the Fleet `sessionLines` (only the pages that show it ask).
- **A handed-off conversation is ONE entry**: the engine's `replacedBy` chain (`successorOf` dep) folds earlier parts into the live end (`parts`, `earlierIds`). A commit also moves the agent's `.chat.json` to the successor (`wiring.mjs` `onConversationReplaced` → `agents.conversationReplaced`).
- **The project label is derived**: the distinct `job.project` of the task records whose `parentSessionID` is any session of the chain, newest task first (`projectsOfConversation`); `projects: null` when the task store can't be read (shown as nothing / "—", never "No project"). Renderer: `conversationProject` ("Ronda +1", tooltip names all). Records written by `agent_start_task` and `agent_handoff` (lead, always with a project from its own folder) carry parent + project; a plain `delegate` carries the parent but no project, so it adds no label. Task records are pruned after 7 days / 50 terminal records, so an old conversation's label disappears with them (accepted: nothing is stored per conversation).
- **The chat record only follows the RECORDED conversation.** A handoff moves it only when the predecessor IS the recorded conversation (`conversationReplaced`; an older conversation handing off after the user started another never overwrites it). Deleting the recorded conversation (the ordinary Delete session flow, seen as OpenCode's `session.deleted`) moves it to the newest conversation that remains, or removes it when none does, so the agent row then opens a new one (`conversationDeleted`; its cheap pre-check reads only the agents' chat records, because it runs for every deleted session). In an AGENT's conversation Delete session deletes the WHOLE conversation: `agents:delete-conversation {slug, sessionId}` (`deleteConversation`) deletes every part of the handoff chain (`chainOf`, nothing stored), oldest first and the live part last, closing each part's open window first; a part that can't be deleted (or whose window can't be closed) stays listed and is returned in `failed` and shown in a toast. The confirmation says "Delete this conversation and its N earlier parts" (N from the conversation list's `earlierIds`); no earlier parts → the ordinary wording. Ordinary sessions keep `sessions:close`.
- **Delete session** is in an agent conversation's ⋯ menu (the existing confirmation component). The lists re-read when the agents' windows change (`useAgentConversations`).
- **The "Earlier part" fold** (continued conversations): `earlierPartOf` (handoff.ts) over the existing "Previous sessions" chain and the committed handoff record's summary; `EarlierPartFold` (HandoffParts.tsx, a native `<details>`) is mounted in the transcript Header only for agent conversations; "Open earlier part" is the existing read-only previous-session view with its Back to current bar.
- **Ownership is by folder.** `ownChat` accepts the stored conversation, else any session running in a specialist's home (the calling message's agent key must still be the agent's); `.chat.json` is only "the conversation last created / opened / continued" (what `agents:chats` and Needs you's question scan read).
- **New conversation** = `agents:clear-chat {slug, fromSessionId?}`: a new session created with NO title (V2 names it after the first turn), pointer updated, the window carrying `fromSessionId` (else the recorded one) re-stamped, else a window is opened. No confirmation, no refusal; the old conversation stays listed. `agents:open-chat {slug, sessionId?}` opens a given conversation (an earlier part opens its live end; another agent's is refused).
- **Renderer.** `AgentsSection` (agent rows = disclosure: chevron lists the 3 newest, "All N conversations" expands the full list inline and becomes "Show less" (per agent, in memory), "New conversation"; closed → one roll-up dot; the row opens the newest; Conversations row under Fleet, no count), `agents/ConversationsPage.tsx` (Ongoing = working / asking / done-unopened, default; All), `agents/AgentConversationsTab.tsx`, shared `agents/ConversationTable.tsx`; data `useAgentConversations` (hints + 30 s poll), dots `useConversationStatus`; pure logic `agentConversations.ts`. Whose conversation a window is comes from its folder (`agentOfHome`), not a box read. An older box (no channel) keeps the old rows that open the profile.
- **Composer.** `composerResources` (chatUtils): in an agent conversation ⏰ and 🪝 show only while one exists (webhooks are background-polled there), 🔑 never. Header: a "New conversation" button; the ⋯ menu holds only Summarize.
- Demo: `?demo&state=agents&conversations` serves `demoConversations`; without it the channel reads as an older box so the committed agents-* baselines don't move.

## An agent starts tasks from its own conversation (agent chat tasks)

Spec `docs/superpowers/specs/2026-11-28-agent-chat-tasks.md`; design `docs/screens/agents/chat-tasks.html` + `chat-tasks-decisions.md`.

- **Two tools, one conversation.** `agent_projects` / `agent_start_task` (`docs/opencode-plugins-v2/manta/tools/agents.ts`) are thin registrars over `POST /api/agents/chat-projects` / `chat-start` (`chatProjects` / `chatStart` in `agents.mjs`). The binding order is fixed: the live running call (`verifyInvocation`, which also returns the calling message's model) → `ownChat` (a FRESH read of every non-Architect specialist's `.chat.json`; the session must exist, have no parent, not be internal) → the message's agent key is the agent's. Anything else is `OWN_CHAT_ONLY`.
- **The project folder is verified before any memory is read.** `usableFolder`: newest registered path first → `realpath` → an existing directory → outside Manta's folders → `registry.lookup(realpath)` (a READ-ONLY identify: never registers) names the requested project. Seat brief, learned rules (`seatForProject` / `learnedBlockForProject`) and the fleet count use the requested id, never a re-derived one. The prompt has no conversation excerpt, and the conversation's own knowledge pin is never touched.
- **The knowledge pin is awaited before the first prompt (all delegate jobs)** (`pinKnowledgeSession` in `delegate.mjs`). A job with `knowledgeProject` needs it proven (`{disabled:true}` ONLY when the layer is explicitly off — `knowledge.pinForTask` / `enablement()` tell "off" from "couldn't check"; unreadable settings or a layer that failed to start THROW, they are never read as off — else a mapping of that slug); any failure is a definite refusal (`pinRefused`) and the record is REMOVED with child, window and worktree — also from the boot reconcile. Other jobs keep "log and go on".
- **Ownership re-check.** The delegate's `admit` hook re-checks ownership (`ownChat`) inside its jobs lock after any approval wait. There is no Clear fence any more: "New conversation" refuses nothing (a task reports back to the conversation that started it, which stays).
- **Seats are written after a confirmed launch only** (no rollback exists): the record carries `seatOwed`; `settleSeatOf` (right after the start, and `reconcileSeats` on boot / every 60 s sweep) creates `seats/<id>.md` (`added_by: chat`) only if missing under `syncLock`, then `delegate.settleSeat` swaps `seatOwed` for `seatAdded`. A write failure keeps `seatOwed`.
- **Records and Fleet.** `project`, `startedFrom`, `knowledgeProject`, `seatOwed` on the job; the completion text starts `Project: <name>` and the result carries project/branch/isolation. Fleet shows such a task as its own `task` row in its project (Running and Ended today, in the tree or not: `shapeFleetTasks` keeps chat tasks out of every conversation row's subs), `askedBy` is `{by:"agent-chat"}` ("Dev, in your conversation"). Needs you has `chatQuestions` (open `question` forms of every Team conversation): a red "Waiting on you" item under "Team" whose Open conversation button selects the conversation.
- **Renderer.** `ChatTaskCards.tsx` (+ `chatTask.ts`) is one card family: the running and result cards (`RunCard` / `BackgroundResultCard` hand over a job with `startedFrom`), the "starting" card and the quiet "Not started" row from the `agent_start_task` tool part (`ToolCall`), with plain-language refusals (`friendlyRefusal`; the agent's own sentence is the tooltip). The words are Fleet's (`endedBadge` over the one `outcomeOfJob` in `src/shared/fleetOutcome.mjs`).

## Tool scoping per session, and the footprint report (docs/specs/token-optimisation.md steps 1–2)

Every Manta tool's definition rides every model request of a session, so a group only one kind of conversation can use is removed from the others' requests. **No agent's permission settings are involved**; it is enforced per request in the `manta` plugin.

- **Groups** (`docs/opencode-plugins-v2/manta/tools/scopes.ts`, names mirrored by `src/server/toolScopes.mjs`): `architect` (agent_propose, agent_trial, agent_trial_wait, agent_trial_read, agent_read, skills_installed), `lead` (agent_handoff, agent_change), `ownChat` (agent_start_task). Only add a tool a route refuses to every session outside the group. `scripts/opencode-v2/tool-scope.test.mjs` pins that every name is a registered tool, no tool is in two groups, and the groups agree with the box's.
- **The box decides** (`agents.toolSet`, `GET /api/agents/tool-set?sessionID=` → `{keep:[group…], cache?:false}`): a running Architect job's session keeps `architect`; an agent's own conversation `ownChat`; a chat the lead leads `lead`; everything else none. A live job's or routine run's session, an Architect round and a box with no lead are `cache:false` (the answer changes when the work ends). A fact that can't be read is a 503.
- **The plugin removes the rest** (`lib/toolScope.ts`, inside the one `context` hook) from `event.tools` — on OpenCode 2.0.30 an OBJECT keyed by tool name; deleting a key takes the tool out of the real provider request (`scripts/opencode-v2/tool-scope.e2e.mjs`, real binary, mock model). **It fails open to every tool**: a 503, a bad body, a timeout or an unexpected `event.tools` shape leaves the list as it is (a failure is not retried for 10 s). Cached per session like the lead brief; compaction / deletion forgets.
- **Measured, not assumed (2026-12-09):** OpenCode 2.0.30 already leaves a tool out of the request when the session's permission rules deny it, and every specialist task (Dev, Architect, reviewers…) is created with a deny-by-default ruleset. So scoping changes the requests of lead chats, plain chats and an agent's own conversation only; tasks were already scoped by their rulesets. `node scripts/audit/tokens/footprint.mjs --capture` (real binary, mock model) and `--ledger` (read-only, the live store) print the per-surface numbers; the committed report is `docs/audits/token-footprint-2026-12-09.md`.

## Task context report (`src/server/contextReport.mjs`)

Spec `docs/superpowers/specs/2026-11-30-project-context-architecture.md` §4 step 1. Every background task records which instruction sources it started with and how
big each was, so before/after for a set of tasks is a number, not a guess. **No model call; sizes only** (UTF-8 bytes; a "token" is bytes / 4, on purpose: a
tokenizer is a dependency for a number only used to compare).

- **Shape** `{ v:1, at, bytes, tokens, sources:[{ kind, bytes, name? }] }` (≤ 24 sources; the smallest fold into `other`). Kinds: `global-agents-md`, `agents-md`
  (name = the file; the ones opencode loads at start for the task's folder: its own and every parent up to home, plus the global one; nested files that load later
  when an agent reads another folder are not counted), `agent-instructions` (the agent's compiled prompt + skills index), `seat-brief`, `learned-preferences`,
  `request`, `chat-excerpt`, `architect-context`, `job-boilerplate`, `run-prompt`, `knowledge-briefing`.
- **Where.** A delegate job: `job.contextReport` (built in `startJobV2` by `taskContextReport`: the files of the task's execution folder, `input.contextParts` from the
  caller, the rest of the prompt as `request`, everything the launch wrapped around it as `job-boilerplate`); it rides the existing wire (`delegate:list`) and a
  follow-up round inherits it. A routine run: `run.contextReport`. A trial case: `cases[].contextReport` in the trial's `result.json` (kept out of the model-facing
  trial view). Callers name the parts of their prompt through `dispatchContextParts` in `agents.mjs`.
- **The knowledge briefing is added later**: the plugin fetches it after the launch, so `briefing.ack` calls `onApplied({sessionID, bytes})` and `index.mjs` hands
  it to `delegateEngine.noteContextPart` / `agentTrials.noteContextPart` (idempotent, same kind replaced).
- **Pull the numbers**: `node scripts/context-report.mjs [--state ~/.manta] [--kind task|routine|trial] [--agent dev] [--project manta] [--since <ms>] [--ids a,b] [--last N] [--json]`
  (read-only; per-source totals, mean, max; records from before the report existed are counted apart).
- **A trial case is given what a real task of that agent in that project is given**: `agents.trialDispatch` composes the same seat brief and learned rules,
  the trial wraps it as a task is wrapped (limits, progress, final report), and the case's session is pinned to the PROJECT's briefing through `briefing.assign` (a
  trial is an internal session, which gets none otherwise; the pin is memory-only and released with the case). Not repeated in a trial: the project's own "Actions in
  this project" prompt list. Routine runs still get no briefing (shared-knowledge spec §7.1 excludes them; lifting that is a policy change, not a fix).

## Where a handoff runs: `project` on `agent_handoff` (2026-11-30)

The lead's own conversation lives in `~/.manta/agents/manta/home`, where nothing may run, so a handoff from it used to end in "Can't run a task inside Manta's own folders" (and Manta fell back to the generic `delegate`). Where a task RUNS is now decoupled from where the asking chat lives.

- **`agent_handoff` takes an optional `project`** (an id from `agent_projects`), accepted from ANY chat the lead leads. Given → `chatProject` (the same verification as an agent's own start: `usableFolder` → registered path, realpath, existing directory, outside Manta's folders, read-only registry lookup naming that project) runs BEFORE any seat, learned rule or note of that project is read; the task runs in that folder with THAT project's seat (`ensureSeatInProject`), learned rules and knowledge pin (`knowledgeProject`, so the pin is awaited and a failure refuses the launch); the record carries `project` and `startedFrom: "lead-handoff"`; the result still returns to the asking chat (`parentSessionID`); worktree/branch are in the target's repo. Fleet (`hasOwnPlace`) shows it as its own row under the target project, "asked by Manta in <chat>" (`requestedBy: "manta"`).
- **Omitted** in a project chat → unchanged (the chat's own folder/project, no `project`/`startedFrom`). A `project` naming the chat's OWN project is the same as omitted (the chat's folder, possibly a worktree, stays). Omitted in a chat inside Manta's own folders → `HANDOFF_NEEDS_PROJECT` ("Name the project: call agent_projects and pass its id as project"), except for the Architect (read-only; it still starts in the home folder).
- **`continueJob`** keeps the stored task's project; no `project` needed, and one that disagrees is refused. Verified against the live call like every other argument (`project` is in `HANDOFF_VERIFY`).
- **`agent_projects` also answers for the lead** (any chat it leads, `bindChat(..., {allowLead})`): ids and folders, no seats (`seats:false` on the wire). `agent_start_task` stays a specialist's own-conversation tool; the lead uses `agent_handoff`.
- **Where the lead leads (2026-12-02): every chat except live work.** `classify` (`agents.mjs`, one rule behind `agent_handoff`, `agent_projects`, `agent_change`, the research binding and the lead brief) says "not led" ONLY for: (1) a routine run's chat while the run is not over (queued / running / needs_input; a session stamped `metadata.manta.routineId` + `runId`, asked through `routines.runFacts`); (2) a background job's session while the job lives (running or paused: `delegate.jobSessionState`); (3) a subagent's session (`parentID`, not a job's); (4) every other internal session (agent trials, forge descriptions, knowledge trials, opencode's housekeeping agents, a marker with no run); (5) an agent's own conversation, as before. Once a run or job has ENDED its session is an ordinary chat — nothing about who writes in it (the person, or a scheduled prompt landing there, which is intended) — and the usual later checks (agents folder) still apply. A job's child session carries its starter's `parentID`, so the job record is asked BEFORE the subagent rule; delegate's "a background job cannot start another background job" counts only RUNNING jobs (`countsTowardCap`), so a handoff from a finished job's session needs no delegate change (test through the real delegate in `agentsHandoffProject.test.mjs`); the handoff runs in that session's folder (the job's worktree) unless `project` names another. **Subagents stay refused, deliberately:** nothing the box has says reliably that one has finished (a foreground subagent has no record; "the parent's task is over" would need the parent's task tool or opencode's active set read per request; a background one is adopted by a 15 s reconciler), the plugin's hook only runs while the session itself is running so its own activity can't tell, and a wrong "finished" would be remembered as led. A run that is no longer in the routines store (old and read, or its routine deleted) is not led. A fact that can't be read (no routines engine or job reader, an unreadable routines or jobs store) is `unknown`, never a guess. A `not-led` refusal names the reason when the box knows it (`NOT_LED_WHY`: "…: this is a routine run's chat and the run is still going", "…: this is a background task's session and the task is still running", subagent, an agent's own conversation); real caller-binding failures keep the generic sentence. **Planned follow-up (not built): a routine that triggers work by itself while it runs; the "running routine" exclusion in `routineRunState` is where that would change.**
- **The lead brief follows the end of the work** (`manta` plugin `lib/lead.ts`): the plugin caches the lead-brief answer per chat, an empty one too, and a live run's or live job's session is asked on EVERY model request, so a cached "" would leave the chat without roster and handoff mechanics after the work ends. A not-led answer that changes when the work ends (`classify`'s `volatile`: a live run or live job) is therefore `GET /api/agents/lead-brief` → `{text:"", cache:false}`; the plugin appends nothing and caches nothing for it, so the first request after the run or job ends gets the brief. Every other answer (a plain `""` for a subagent or a trial; a brief) is cached as before, an older plugin ignores the field (and keeps the old limit until it updates with the box), and `unknown` is still the uncached 503. **Cost per request while the work lives is in-memory only:** `leadBrief` first asks `liveHold` — a live job's session (and anything below it) is answered from the delegate's live index (`jobSessionState(id, {memoryOnly:true})`, no I/O at all, not even the session read), a live routine run's chat costs one local session read plus `routines.runFacts`'s in-memory index (no store parse, no timeline) — and only then does the folder scans and the full classification (tests count the store, the routines and the file reads: `agentsLeadScope.test.mjs`). A paused job, or a live job the index doesn't know yet (just launched, after a restart before the sweep rebuilds it), falls back to one jobs-store read per ask; those sessions make few or no requests.
- Limits kept: the target must be a project the box knows with a folder on this box; no arbitrary paths; never inside Manta's own folders; caller binding, lead-only, autonomy rules, plan mode and the Clear fence are untouched. Tests: `src/server/agentsHandoffProject.test.mjs`, `src/server/agentsLeadScope.test.mjs`.

## Repeated work is a check-up fact, never an offer (`src/server/handoffClusters.mjs`)

Spec `docs/superpowers/specs/2026-11-28-research-layer.md` US4 / §6.5 (revised 2026-12-06). **Nothing is offered to the user about repeated work.** The
in-chat card ("You've asked for X 3 times — want a skill/agent?") was removed: it put a decision on the user that the Architect should make, and it fired on work
Dev already owns. Do not bring back an offer, a card, an `agents:suggestion*` channel, a bus kind or a setting for it.

- **Counting stays, in the background.** Only NEW tasks for the built-in Dev count: a lead's `agent_handoff` and a task Dev starts from its own conversation
  (`noteDevTask` in `agents.mjs`, fire-and-forget after the launch; other agents' tasks and `continueJob` rounds never count). ONE cheap model call per handoff
  (`briefLabel.mjs`: prompt v3, parser, `labelKey`/`sameKind`) names its kind of work, run in the background through `generateText` on
  `summaryModel.resolveCheapWriter(chat)`; a failed call just means that handoff isn't counted. Equal label keys = one cluster. **Do NOT go back to word overlap or
  embeddings: both were measured on the fixture and fail** (spec §6.5 "Measures tried").
- **AC-4.2 is a recorded-label replay.** `src/server/fixtures/briefSimilarity.json` (60 labelled pairs, never edit) is labelled by a live model into
  `src/server/fixtures/briefLabels.json`; `briefLabel.test.mjs` replays it with no network. ANY change to the prompt, parser or matching rule means bumping
  `LABEL_PROMPT_VERSION` and re-recording: `OPENCODE_PASSWORD=… node scripts/research/label-fixture.mjs --model <p>/<m> --passes 4 [--append --seed N]`.
- **The facts.** `createHandoffClusters(...).facts()` returns the kinds seen at least twice in the last 30 days (most frequent first, at most 8) as
  `{label, last7, last30, agents}`. **No text of any brief is stored, read back or shown** (an excerpt, even redacted, leaked a whitespace-padded passphrase; the user decided on 2026-12-06 to drop excerpts entirely): only the label, which has passed `validateLabel` and the outside-query check (`screen`) with the chat the task came from.
  `agents.factSheet()` puts them under `team.repeatedWork` (guarded like every source: a counter that can't be read leaves the fact out); `renderFactSheet`
  explains the field and shrinks it first. The Architect's weekly check-up decides from them (often "no change: Dev already owns it"). No model call, no UI.
- **State** in `~/.manta/agents/.suggestions.json` (items ≤ 500 / clusters 90 days; the file keeps its old name so the counts already in it stay; the old
  `offers` array is never read and the next write drops it) and the SEPARATE, never-pruned `.suggestion-suppressions.json` (kinds the user once answered "Don't ask
  again" to: only READ now; such a kind is neither counted nor listed). Both hold job ids and short labels, never brief text. The old `agentSuggestions`
  config key is ignored.
- **One rule for an unreadable file.** `createClusterStore` answers `null` for a file never written and THROWS for one that can't be read or parsed. Every entry
  point reads both stores through the one gate `loadBoth()`: if either throws, the counter does nothing and logs one line. Do not add a `.catch(() => null)` to a load.
- **A label can only carry generic words.** `validateLabel` (`briefLabel.mjs`, vocabulary `briefLabelWords.mjs`) runs on the server before a label is stored: plain
  lowercase words only, a known verb first, 2–4 words, a word that is also in the task's brief must be a COMMON word; then the research layer's outside-query check
  (`screen`) must pass. Rejected = not counted. A new generic word the list lacks is added to `briefLabelWords.mjs`.
- Tests: `briefLabel.test.mjs`, `handoffClusters.test.mjs`, `agentsHandoffClusters.test.mjs` (the handoff seam, AC-4.2b), `agentsCheckup.test.mjs` (the fact in the sheet).

## The check-up reads short summaries of the week's conversations (`src/server/checkupSummaries.mjs`)

Spec `docs/superpowers/specs/2026-12-06-checkup-conversation-summaries.md`. The weekly check-up's fact sheet carries `team.conversations`: one short summary per conversation of the last 7 days
(all projects), so the Architect can see recurring work nobody owns and corrections the user keeps making. It **suggests only**.

- **Shape (pinned, `v: 2`):** `{day, kind, by: "chat"|"agent"|"handoff"|"unknown", agents[], teammateOwned: true|false|null, corrections[0-3], turns}`. `by`, `agents`, `teammateOwned`, `day`, `turns` are server facts (the agent whose own folder it ran in,
  else the agents that took tasks from ANY part of its handoff chain (`chainOf`), the Architect excluded); the model supplies only a kind id and correction ids. "Manta itself" and "plain chat" are the same in the records, both `chat`.
  **`unknown` (teammateOwned `null`) is what a conversation is when the task records can't prove no task was handed over:** they are pruned a week / 50 finished tasks after the fact (`jobRetention.mjs`, `jobEvidenceStart`), so a conversation, or any part of its chain, that began before they are complete (or can't be looked up) says so instead of reading as unowned; the kind roll-up counts it in `unknownOwner`, never in `notOwned`.
- **Listing and choosing (2026-12-06).** The sessions come from `oc.listSessionsSince(since)`, not `oc.listSessions()` (the 500 newest of the whole box, children and helpers included: only ~2–3 days on a busy one, which cut even the weekly run short). opencode orders its session list by `time.updated` (the page cursor is anchored on the last session's id and update time), so the walk follows the cursor until the first session older than the window and stops; it throws rather than return a short list if the window isn't reached within `SESSIONS_SINCE_MAX_PAGES`. Do not change `listSessions`' own cap for this. When more conversations are waiting than calls are allowed, they are worked through one per day in turn (`spreadOverDays`: newest of each day first, newest day first), so the cap leaves a sample of the whole window rather than only its last days; the rest are `omitted.limit`. The fact sheet carries a `Coverage of conversations:` line (`conversationCoverage` in `agentCheckup.mjs`): in the window, summarised, and why each of the rest wasn't.
- **Whose conversations (2026-12-06): only ones the user typed in through Manta.** A candidate must have a prompt Manta recorded as `user` at the one prompt chokepoint (`promptOrigins.userSessions()`, the same record `isUserAuthored` reads per message; a handoff chain counts when ANY part has one) — the 35-day run listed 10,250 "conversations" of which ~10,000 were benchmark / pipeline sessions a script drives through opencode's own API (those never pass `opencode:prompt`, so they have no `user` row). A top-level session with no such record is not in `conversations`; it is counted in `automated` and named in the Coverage line. Sessions that are excluded anyway (children, internal, routine runs, job children) are in neither. The record is read once per section and **throws when it can't be read** (the section is then left out and says so; never "nobody typed"). It starts when Manta began recording (`typedRecordSince` in the section and a sentence in the Coverage line when that day falls inside the window): older conversations can't be told from automated ones and aren't candidates; the record is kept 90 days, past the 35-day lookback.
- **Read:** top-level sessions updated in the last 7 days, never the Architect's conversations, internal/trial/helper sessions, routine runs, curator sessions, subagent or job children, an earlier part of a handoff chain. Only messages the user
  typed (prompt-origin `user`) and not mostly pasted. **Cached per conversation state** (session id + its `time.updated`) in `~/.manta/agents/.checkup-summaries.json` (pinned shape + counts of dropped ones, no text; 21 days; an unreadable file
  refuses the whole section; an entry of an older summary version is never used or kept). At most 40 model calls and 5 minutes per started week, 3 conversations at a time, **counted where the call is made**: `askThroughRunner(knowledgeRunner)` hands the runner the step's dispatch gate (`deps.dispatchGate`:
  `take()` before every dispatch, a retry inside the runner included, and `remainingMs()` to bound the wait of a call in flight), and a conversation still reading or calling when the deadline passes is abandoned and counted as `limit`; the calls go through `knowledgeRunner` as the **`agent-learning`** class (no new work type or Settings row; the wiring test pins that). A budget or allowance refusal stops the step and
  is not remembered (`checkupSummaries.runner.test.mjs` drives the production runner with a retry and a slow read).
- **PRIVACY ORDER — do not reorder:** the secret scanner (secretlint + secrets-store values) and the whitespace-tolerant store-value check (`storeValueRanges`: the exact-substring check misses a padded or re-spaced passphrase) run on every message that would go to the model **exactly as typed** (no trim, no whitespace normalising, no clipping first); a hit, or a check that can't run (the scanner, or a secrets store that can't be read: the store is read STRICTLY, never as empty), **drops the whole conversation** (no redacting and sending). The text the model is given is scanned once more. Everything the model sends back is scanned as it came (the whole reply and every string of its parsed JSON, also fields that would be discarded); a hit drops the conversation. Then NO model text is kept: `kind` and each correction must be exactly an id of the closed lists in `checkupVocabulary.mjs` and the store holds the fixed wording of the id (anything else is discarded; add a kind or correction by adding an id there). The finished summary is scanned; the whole section is scanned again before the prompt (a hit withholds it:
  counts only). `omitted` in the section says how many were left out and why (`privacy`, `unusable`, `unreadable`, `budget`, `limit`).
- **Suggestions only:** the check-up round is stamped `architect.mode: "checkup"` (`architectModeOf` in delegate.mjs); `decideRelease` holds everything it proposes for a click at every level (reason `checkup`, on the existing card),
  after the same change review a refresh gets (`isRoutineMode` covers both). Retiring or adding an agent stays a recommendation in the report.
- **A first run over a longer lookback (one-off, manual only).** `node scripts/checkup-once.mjs --days <7–35>` on the box asks the running server for a check-up run now with `routines:run-now` `[id, { windowDays }]`. The run carries `windowDays`; `agents.checkup(ctx)` passes it to `checkupSummaries.section({windowDays})` (conversations read, `windowDays` in the section) and `handoffClusters.facts({windowDays})` (counted over `max(30, N)` days, each kind also says `lastWindow`), and the sheet carries `lookbackDays` plus one sentence saying the window isn't a week. **Call cap and time allowance scale per started week of the lookback** (`CALLS_MAX` 40 and `STEP_BUDGET_MS` 5 min × weeks: 35 days = 200 calls, 25 min; the budget refusal still stops the step), so a 5-week first run isn't cut at the weekly 40. Only `runNow` can set it: the schedule's runs never carry it (they read 7 days / 30 days as before); a value outside 7–35 (never clamped), a routine that isn't the check-up and a check-up already waiting (it would keep its own window) are refused with a sentence. Results stay suggestions (same `checkup` round). The summary cache is shared, so the Monday run after it reuses what the first run summarised.
- **The sheet says which project each piece of work belongs to (2026-12-06).** A check-up that saw only kinds and counts proposed a "Security Auditor" because most of Dev's tasks were audits — in a project that is building an audit platform, where running audits IS the product. So `section({ projectOf })` (the folder's project NAME, from `agents.mjs`' read-only `registry.lookup`: a check-up never registers a project; a folder with none, or a failed lookup, names none) puts `project` on each item and `projects` (≤ 3, most conversations first) on each kind; the repeated-work facts carry `projects` (ids → names, ≤ 3). `team.projects` describes each named project ONCE (≤ 8, most-discussed first, ≤ 300 characters): the knowledge layer's `## Briefing` (`projectOverview` dep: what the project is), else the Fleet summary's title + short text (ready ones only); no model call. A project name or description goes into the sheet only if `checkupSummaries.screen(text)` (the scanner + tolerant secrets-store check every summary passes) says clean; a description that fails is dropped and the project stays by name, and no `screen` (or a check that throws) means nothing of the box's own text reaches the sheet. `CHECKUP_TEXT` tells the Architect to decide, before calling recurring work a gap, whether it is the project's own product work (not a staffing gap when its builder does it) or operations nobody owns, and to say when it can't tell instead of proposing.
- Tests: `checkupSummaries.test.mjs`, `agentsCheckupConversations.test.mjs` (the fake token + padded passphrase, end to end; the audit-platform fixture and the description screening), `agentCheckup.test.mjs` (bound), `agentsArchitect.test.mjs` (the hold), `checkupWiring.test.mjs`.

## Research layer — sources in Settings, one outside-query check, the base block (slices 1–2)

Spec `docs/superpowers/specs/2026-11-28-research-layer.md` (source of truth: contracts §6, ACs §4). Slices 1–2 are the box side; the Settings
page + profile line (slice 3) are separate.

- **ONE box-wide, ordered list of sources** — `src/server/researchSources.mjs`, store `~/.manta/research-sources.json` (`{version, migration:
  {architect, at, notices}, sources[]}`; array order IS priority; atomic writes, one mutex; `rows()` / `list()` are lock-free reads so an agent
  recompile called from a mutation can read the store). Built-in rows carry only `{id, kind:"builtin", enabled}` (names / descriptions from
  `src/shared/researchSources.mjs`, default order `web, github, packages, stackoverflow, hn, reddit, arxiv, x, polymarket, youtube, bluesky`); a built-in missing from the file
  is added enabled at its default place on read (FR-011). User rows are `architectSources.mjs` sources + `{kind, enabled, addedBy, addedAt}`;
  validation, credential rules (`{secret:NAME}` only; scanner over every literal; unreadable store/scanner REFUSES) and execution are the
  existing ones. `SOURCES_MAX` is 20; `BASE_SOURCE_IDS` gained `packages` / `stackoverflow`; `LEGACY_BASE_SOURCE_IDS` is FROZEN at the old set.
  Channels `research:sources-list|save|test` (rpc.mjs; refusals are RETURNED `{ok:false, error, id?}`); hint `research.sources.updated`;
  every save recompiles the agents (`onChange` = `agents.sync()`, a config reload at most, never a restart) and clears the migration notices.
  **A damaged or unreadable file never reads as "the defaults"** (that would turn the web and every removed source back on): `rows()` / `enabledRows()` /
  `webEnabled()` throw a `SourcesError` (a ResearchError with a safe sentence: searches are refused with it, the outside check relays it, the compiled
  prompts say the sources couldn't be read), `list()` returns `{sources: [], notices: [], error}`; a missing file is the defaults. The user's own save over a
  CORRUPT file keeps it as `research-sources.json.corrupt-<ms>` (never over an earlier copy); a file that can't be read at all is never touched.
- **Migration of the Architect's `sources:`** runs at every boot after `agents.init()` (`researchSources.migrate()`, idempotent, never fatal):
  RAW value read from the agent.md (`agents.readArchitectSources`; the parser no longer reads the key) → parsed against the OLD id set → ids that
  collide with a new built-in renamed `-mine` (`-mine-2`, … deterministic) → every source forced private → validated against the NEW rules →
  written first, state `pending-strip` → the key stripped from the Architect's file as a recorded `migration` change (`agents.stripArchitectSources`,
  a version snapshot, Restore works, NOT gated by "Change an agent") → `done`. A failed strip is retried each boot; the import never repeats.
  `agent_change` / `agent_propose` with `draft.sources` are refused: "Research sources are set in Settings → Research sources".
- **The outside-query check** — `src/server/research/outsideQuery.mjs`, ONE function (`createOutsideCheck`), called in-process by
  `research_search` (every built-in, every user source not marked private, `skills`) and `research_fetch`, and over `POST
  /api/research/outside-check {sessionID, tool, input:{query}|{url}}` by the plugin hook. It checks the WHOLE query / the WHOLE URL (user-info,
  host, every decoded path segment, query names and values, fragment) for a secret (store values + the secret scanner), an absolute path or the
  session folder, an e-mail, a private address / internal host name (`*.local|internal|lan|corp|home.arpa`, RFC 1918 / link-local / loopback), and
  6+ words copied from a private answer of that session. Refusal sentence is fixed; recorded as `{kind, tool}` only; FAILS CLOSED
  ("Couldn't check this query for private material; try again"). Decisions: an IP-literal DESTINATION host is exempt from the private-address test
  (nothing is sent to a resolver), an internal host NAME as destination is not; a `home|Users|Volumes/<a>/<b>` run in a URL path counts as a home
  directory. The check lives in the ONE chokepoint every research request goes through, the engine's wrapped `hop` (an AsyncLocalStorage context set by each tool): fetch redirect hops, every built-in adapter, non-private user URL sources, Exa, Jina and GitHub are all checked per request, redirect hops included, and a request made outside any tool context is checked by default; only a source marked private (it may receive private material) and Settings → Test skip it. GitHub / Exa / Jina are single-hop (a 3xx is an error, never followed). Settings →
  Test on a user source or a built-in is a person's own query and skips the check; Test on the `web` row runs it (as `research_search`, so a
  switched-off row can still be tried) and then OpenCode's own `POST /api/websearch` (`oc.webSearch`; the default provider; proven in the e2e). Turning the `web` source off is answered by the same check for
  `websearch` ("The source "web" is turned off in Settings → Research sources") — one mechanism for every session kind (Manta's own chat is not an
  agent block, so permission rules would have missed it); this replaces the spec's "`websearch: deny` in agent blocks" sentence.
- **Built-in web tools are guarded by the plugin's blocking `execute.before` hook** (`docs/opencode-plugins-v2/manta/lib/webGuard.ts`, registered
  in `index.ts`, FIRST, outside the fail-open block: once registered it fails closed; if it can't be registered the tool transform REPLACES
  `websearch` / `webfetch` with tools that refuse every call (`refuseWebTool`), so an unguarded web tool is never left standing). PROVEN on the pinned 2.0.30 binary by
  `scripts/opencode-v2/web-guard.e2e.mjs` (a harness-only companion plugin gives `websearch` a provider that talks to a LOCAL recording server;
  a scripted model calls both tools with a secret in the query / only in the URL path, in a lead chat, an agent task, an agent conversation and a
  plain session; the recording server sees nothing; clean calls get through; web off and manta-server down refuse). **Re-run it on every
  OpenCode pin bump** — it is what makes the hook, and not the routed fallback of §6.3a, the shipped path. Not guarded: `curl` in a shell, MCP
  servers (said in the rule).
- **Who may research (`agents.bindResearcher`)**: (1) the child of that agent's RUNNING job (today), (2) Manta leading a chat (`classify` = `led`,
  any agent of that chat, project = the chat folder's), (3) an agent's OWN conversation (`ownChat`, only as that agent; the Architect has none).
  Anything else: "Only Manta and its agents can use this tool". User sources are open to all of them; `skills` stays the Architect's. Answers of a
  chat are stored per chat session id under the same `~/.manta/research` store and its 30-day / 200 MB sweep.
- **The base block** (`src/server/researchBlock.mjs`, marker `<!-- manta:base v1 -->`): the ENABLED sources in priority order, each labelled
  private ("use it, never quote it or name it") or outside, the search-first rule (placeholder wording; the Architect writes the final text), and
  `RESEARCH_GUIDANCE`. `compileAgentPrompt({body, skills, base})` appends it to every agent's `.compiled.md` (and a trial's compiled prompt);
  the lead's chats get it appended to the lead brief (`agents.leadBrief`); Manta's own `agent.md` is untouched. Task prompts no longer carry a
  second copy (`withResearchGuidance` is gone). A change to the sources recompiles all agents (the lead brief is cached per chat by the plugin:
  it follows on a new chat or after a compaction, like the roster).
- **Adapters and cost controls** (`research.mjs`): `packages` (`<system>:<name>` → deps.dev v3 default version + licence + advisories +
  deprecation + newest versions; a bare word → npm registry search), `stackoverflow` (Stack Exchange 2.3: stops for the day at `quota_remaining` 0,
  honours `backoff` and `throttle_violation`); arXiv 1 request / 3 s and GitHub 10 / min through **p-throttle** (box-wide; a queue longer than 3 is
  a refusal, not a wait); one 10-minute answer cache for identical built-in queries. **Per-turn caps** (§10): at most 30 `research_search` and 40
  `research_fetch` calls (counted apart) per task round / chat turn; the binding names the turn (`turnKey` = session + job + the user message the call
  answers for a task, session + user message for a chat; `scope` round|turn), counters live in memory, a binding without a turn isn't capped.
- **The research tools upgrade (2026-12-09; spec `docs/specs/research-upgrade.md`, branch `research-upgrade/*`).** One module per built-in search in
  `src/server/research/sources/<id>.mjs` (`createBuiltinSources(kit)`; `kit` = `hop`, `getResponse`, `getJson`, `throttled`, `resolveSecrets`, …: every adapter
  request still goes through the `hop` chokepoint, so the outside-query check can't be skipped). Rules worth keeping:
  - **Honest statuses** (`research/status.mjs`): a failed search / fetch answers `{ok:false, status, error}` with `blocked | rate-limited | not-configured |
    timeout | failed | refused` (HTTP mapped in ONE place: 401/403 blocked, 429 rate-limited, 408/504 timeout, else failed; the plugin prints
    `Not searched — <status>: …`); a success carries `ok | empty | partial`. `empty` = the source answered and nothing matched; `partial` = an answer with a
    known gap, said in `note` (Exa couldn't apply `site:`, a lookup failed, undated results dropped from a window). Never turn a failure into `empty`.
  - **`days` (1–365)** on `research_search` (it is a verified key of the binding, `ARCHITECT_TOOL_KEYS`, and part of the answer-cache key). Each adapter
    returns `applied` (`provider` / `filtered`); the engine answers `window:{days, applied}`, and `not-supported` for a source that can't (packages, user
    sources, Polymarket where `days` is the price-history span). Never silently ignore a window.
  - **Reddit is read only through Exa** (the official API closed, direct reads are blocked): the engagement line `Posted by u/x in r/y · N points · M comments`
    is parsed into `engagement` with `engagementAsOf:"crawl"`; each result's text (≤1,500 characters) is stored per call as a source of the CALLING session
    (`sourceText` → `sourceId`; the answer cache holds the text, never another session's ids). `research_fetch` of a Reddit address is `blocked` with no request.
  - **X is free routes only** (no paid X API; `X_BEARER_TOKEN` is deliberately not read): Exa finds posts, `research/fxtwitter.mjs` adds counts + date
    (≤8 lookups per search, 4 at a time; a failed lookup → `partial`) and reads a single post (Jina is the fallback). A window is applied after the lookups.
  - **YouTube** (`sources/youtube.mjs`): search and timestamped captions prefer TranscriptAPI (one credit per successful request), with the box's shared
    `TRANSCRIPT_API_KEY` from the existing server-side secrets store. Without it, or if the provider fails, the answer names the direct InnerTube fallback
    and why it was used. YouTube direct may block caption reads from the box. A confirmed no-captions answer is `empty`, not a fallback trigger.
    `research_fetch` optionally takes `question`, `startSeconds` and `endSeconds` for a public video; it defaults to a 60-second clip and never requests
    a longer one. The question and URL pass the outside-query check before Gemini is called using the shared `GOOGLE_AI_STUDIO_API_KEY`. Its stored answer
    is labelled as a model description, not a transcript. Polymarket (Gamma + CLOB) and Bluesky (`api.bsky.app`) are keyless. All three sources are on by
    default and in `BASE_SOURCE_IDS` (a user can't take the id).
  - **A user source whose id a built-in later takes is renamed `<id>-mine`** on read and persisted at boot (`researchSources.mjs` `renameClashes`), with a notice.
  - **Probe**: `node scripts/research/probe-sources.mjs [--json] [--only a,b]` (`research/probe.mjs`) runs one generic query per source through the real
    transport and prints a verdict per source (`ok`, `expected` = blocked by design, `degraded`, `empty`, `broken`); exit 1 when any needs attention. Run it
    before a release and weekly; a source that turned `blocked` / `failed` is the signal that an unofficial route moved.
    `node scripts/research/probe-sources.mjs --hosted-youtube --only youtube` explicitly opts into one hosted search, one transcript (at most two credits
    total), and a 30-second Gemini request (reports actual token counts when supplied). The default probe does not use either credential.
- **The page and the profile line (slice 3, renderer).** Settings → **Research sources** (section `research`, AGENT group, right after Knowledge, wide) is
  `src/renderer/settings/ResearchSourcesCard.tsx` + `ResearchSourceDialog.tsx` over the pure `researchSourcesView.ts`; design `docs/screens/research/`
  (sources.html, decisions.md). It reads `research:sources-list` and every change (switch, ↑/↓, Add, Edit, Remove) sends the WHOLE ordered list through
  `research:sources-save`; a refusal puts the list back and says why. Rules worth keeping:
  - **No drag handle.** Reordering is the ↑/↓ buttons only (a grip with no drag behind it would be a dead control); the position is a plain number.
    Rows are keyed so the existing nodes move; one `role="status"` line announces a move; focus stays on the pressed arrow (or the other one at an end).
  - **The list is applied locally after a save, not refetched** (the box clears the migration notices on every save, so local notices become `[]`);
    a source just saved gets its missing secrets from the shared secret NAMES (`secretsList`), never values.
  - **Migration notices are the box's own sentences**, shown verbatim as list items under a lead line built from the rows with `addedBy:"migration"`.
    Hiding the note is per device (`localStorage` `manta:researchNoticeHidden` holds the notes text, so changed notes show again).
  - **The form** (native `<dialog>`, `Segmented` for program/address, `Checkbox` for Private) checks at the field after interaction (`validateDraft`, mirrors
    `validateSource`); a credential-looking value is marked at the value only for credential-named headers/variables, the scanner's refusal shows in the footer.
    "Manage secrets" / "Add it in Secrets" leave for Settings → Secrets (`SecretsSettings` takes `addKey` to open its add form on that name); the half-typed
    form is kept in module memory and the dialog reopens on it when the page is back.
  - **`agents:profile` carries `researchLine`** (`{sources, library|null}`; NOT `research`, which is the library-entries array). `researchLibrary.stats(slug)`
    counts entries and what `checkedBy` that agent. `AgentResearch` draws it at the top of the Research tab (read-only, link = `manta-open-settings` with
    `{section:"research"}`); an older box (no field) draws nothing.
  - **Demo**: `?demo&desktop&state=research[&variant=migrated|renamed|fresh|loading|error|unsupported|missing|weboff|limit|savefail]` opens Settings on the page
    over `api/demoResearch.ts` (a small in-memory box; saves persist for the page session). The profile line shows in `?demo&desktop&state=agents&researchLine`
    (opt-in so the committed agents baselines don't move).
  - Tests: `ResearchSourcesCard.test.tsx` (every AC of the page), `researchSourcesView.test.ts`, the Research block in `Settings.test.tsx`,
    `AgentResearch.test.tsx` (the line), `demoResearch.test.ts`, server `researchLibrary.test.mjs` (stats) and `agentsScreens.test.mjs` (researchLine).
- **Tests**: `outsideQuery.test.mjs`, `researchSources.test.mjs`, `research.test.mjs`, `researchBlock.test.mjs`, `agentsResearch.test.mjs`
  (bindings, base block, migration halves, first-boot convergence), `scripts/opencode-v2/web-guard.test.mjs` (the hook, pure) and the
  `web-guard.e2e.mjs` probe (binary).

## Open work (as of 2026-05-18)

- **Open subagent as its own chat-mode window.** Phase 1 ships read-only
  inline subagent rendering (see "Subagent rendering" section above).
  Phase 2 is the "Open as session" affordance: a button on the TaskBody
  header that creates a fresh chat-mode tmux window stamped with the
  child's existing opencode sessionId — no new opencode session. The
  plumbing is server-side: `src/server/tmux.mjs` `newWindow` +
  `maybeCreateChatSession` (add an `existingSessionId` short-circuit so it
  stamps the child's id instead of creating a session); the
  `opencode:fork-session` handler in `src/server/rpc.mjs` is the template to
  copy minus the fork POST. Needs a new `opencode:adopt-session` `/rpc`
  channel + httpApi method, ensuring `rememberSessionDirectory`
  (`src/server/opencode.mjs`) runs so the per-directory SSE stream opens
  before the renderer mounts the panel.
- **Global model preference** — `AppConfig.defaultModel` (Settings UI, persisted to `config.json`). New sessions and `/clear` fall back to this when no per-session localStorage entry exists. `/clear` also carries the current per-session override forward to the new session id before refresh.
- **Live refresh polling** — sidebar updates only on MantaUI's own actions.
- **Command palette (⌘K)** — fuzzy switch + actions (~150 lines).
- **Reconnect-on-drop UI** — HTTPS has no reconnect banner today.
- **Mobile create flow** — `+` on the mobile session list currently only
  re-syncs; the new-session/new-project modal (desktop `Sidebar.tsx`) is not
  yet lifted into a mobile sheet.

<!-- manta:knowledge:start -->
## Project rules (managed by Manta)

- Reuse existing UI components such as the chat composer and remove what doesn't fit instead of building new ones, keep the model picker defaulting to the agent's model but overridable, and deliver a real clickable mockup when one is requested. — User corrected three UI delivery choices: component re…
- When summarizing fleet projects, pass each project's routines and scheduled tasks to the summarizer as context and produce one full relevant summary with no separate scheduled-work section, special status, or fixed wording. — The user repeatedly asked for one context-complete summary instead of a s…
<!-- manta:knowledge:end -->
