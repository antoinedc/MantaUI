# Work modes: UI build plan (desktop and web renderer)

Date: 2026-12-19 · Status: **build spec, no code** · Author: @tech-lead · Branch `spec-wm-ui-build`

**Design it builds:**
- the round 9 mockup `docs/superpowers/specs/work-modes/r9/app.html`, with round 7's artifact refinements (7b–7f);
- the screen inventory of round 8 §1;
- the states, Sessions tab, Schedules, notifications and narrow layout of round 9.

**Server it reads:** the backend spec `2026-12-18-work-modes-backend.md`.
- Merged on main: W1–W4, W5a, W6.
- In progress: W5b (context wiring, which gives `needs:context` and `contextKey`) and W7 (load gate).

**Scope:** `src/renderer/` only (desktop Electron renderer and the web client it also serves). The iOS app is out of scope; §9 lists what it shares.

**Read for this plan (main, `cb25c457d`):**
- `App.tsx`, `Sidebar.tsx` and the sidebar rows, `agents/*` (Fleet, Needs you, profile), `TaskSidePanel.tsx`, `ArtifactsPanel.tsx`, `ChatPanel.tsx`, `Transcript.tsx`, the composer files, `Routines*`, `Settings.tsx`, `GlobalToasts.tsx`/`Toast.tsx`, `MantaLoader.tsx`, `SlidePanel.tsx`, `Modal.tsx`, `topics/*`;
- `tokens.css`, `theme.ts`, `tailwind.config.js`, `scripts/gen-swift-tokens.mjs`;
- `api/httpApi.ts`, `api/demoApi.ts`, `agents/useAgentsRead.ts`, `hooks/useBoxCapabilities.ts`, `src/server/boxCapabilities.mjs`;
- `src/server/work/*` (the RPC channels as registered), `src/shared/workWords.mjs`;
- `scripts/visual/*`, `docs/visual-verification.md`, `docs/repo-notes/renderer-visual-gate.md`;
- `package-lock.json`: **Electron 31.7.7, so Chromium 126**. This decides which native features need a fallback (§4).

---

## 0. Ground rules for every phase

1. **No new user-facing control or workflow step** beyond the approved mockup (root `AGENTS.md`). Where this plan needs one, it is listed under §8 decisions, not built.
2. **No dead control.** A control whose read or write isn't there yet (older box, phase not shipped) is **not rendered**. It never links to nothing.
3. **Every new read is one existing RPC.** The UI adds no polling. It refetches on the box's hints (`work.changed`, `artifacts.changed`, `needs.context`), the way `useAgentsRead` already does for `agentFleet`.
4. **Heavy work runs on Freestyle** (`~/.local/bin/fs-run.sh`): builds, typecheck, the full vitest run and visual captures. While iterating, run only related tests (`vitest related <files>`). Run the full check once before the PR. Every @dev brief carries this.
5. **Front-end rule:** load `modern-web-guidance` (telemetry off) before writing UI code. Use the guides in §4. End each PR description with the skill's disclosure section.
6. **Transcript memo rule** (root `AGENTS.md`): any prop added to `MessageRow` is primitive or a memoized lookup.

---

## 1. Screen map

**Kinds of change:**
- **New:** no screen exists today.
- **Rebuilt:** the same job is done by a new component on new reads, and the old component is deleted at cut-over.
- **Restyled:** same component, same behaviour, new look.
- **Adapted:** same component, moved or trimmed.

**Reads:** names as registered in `rpc.mjs` today, plus "store" for client state that already exists. ⚠ marks a read that isn't on main yet (§1.1).

| # | Screen / component (mockup route) | Kind | Today's files it touches | Server reads and writes |
|---|---|---|---|---|
| 1 | **Shell + sidebar** (all routes): Home, Manta, Projects (+) with a status logo, a blue Needs count and a green Ready count, then Workspace: Team, Artifacts, Schedules (red failed count), Settings | Rebuilt | `App.tsx` (view state, panel slots), new `shell/Sidebar.tsx`; old `Sidebar.tsx`, `AgentsSection.tsx`, `WorkspaceRow.tsx`, `SessionRow.tsx` stay for the old shell | `work:counts` (status, needs, ready, running per project); `agents:list` for the Manta row; store `projects` |
| 2 | **Home** (`#home`): lede sentence, Needs you cards, Ready for you, project cards with the 24-hour strip and a "2 ready" chip | New | new `work/Home.tsx`; Needs-you answer logic lifted from `agents/NeedsYou.tsx` | `work:home`, `agents:needs-you`, `artifacts:ready`; writes: `agents:question-answer` / `-dismiss`, `agents:item-wait-answer` / `-dismiss` (exist), `artifacts:seen` / `dismiss` |
| 3 | **Project page frame** (`#project`): breadcrumb, tabs Overview · Conversation · Artifacts · Sessions · File explorer | New | new `work/ProjectPage.tsx`; the Conversation tab mounts today's `ChatPanel` panel layer (kept mounted, as now); the File explorer tab mounts `explorer/ExplorerPanel` | store (`projects`, project conversation session id) |
| 4 | **Overview**: status pill and rule popover, status sentence, Needs you, Ready for you, Activity (Earlier one-row summary with Show all / Hide; Now with the gradient rail and breathing logos; Next), the backlog line, the instruct box | New | new `work/Overview.tsx`, `work/Activity.tsx`; the instruct box is today's composer in its lite variant (`Composer.tsx`), sending to the project conversation | `work:project`, `work:activity` (Show all, range), `work:looked` (write, after about 2 s on screen); `agents:needs-you` filtered by project; `artifacts:ready {project}`; `workWords.statusSentence` / `earlierLines` / `modelLabel` |
| 5 | **Task side panel** (opens from every Activity row, every `#n`, every History entry) | Rebuilt | replaces `TaskSidePanel.tsx` (job-based) and `agents/ViewItemDialog.tsx`; Stop keeps `agents/StopTaskDialog.tsx` | `work:item`; actions: Open <agent>'s session (existing `agents:open-chat`), Show where it started (`startedFrom` → Conversation tab scroll), Open <project> overview |
| 6 | **Decision card** (Home, Overview; study `#needs`) | Restyled + adapted | extract `DecisionCard` from `agents/NeedsYou.tsx` (answer, dismiss, Sending…, Send again, Already settled) and match the chat `Cards.QuestionCard` look | same writes as row 2; the question opens the Context panel |
| 7 | **Context panel**: a decision's context or an artifact's context (title = link) | New | new `work/ContextPanel.tsx` (native `<dialog>` sheet) | `needs:context {key}` ⚠ (W5b); `artifacts:get {id}` (`context`, `body`, `availability`) |
| 8 | **Artifact row** (Ready, tab, global, chat card): kind tile, title as Context button, agent·model·time line, fixed 116 px primary action, 32 px Dismiss slot, bold title + "New" until opened | New | new `work/ArtifactRow.tsx`; Copy follows `CopyButton.tsx`; Download reuses `downloadFeedback.saveToDownloads`; Open uses the preload `openExternal` | `artifacts:seen` after the action **succeeds**; `artifacts:dismiss`; Read → `artifacts:get {markSeen:true}` |
| 9 | **Project Artifacts tab** (`#artifacts`): type filter row with live counts | New | new `work/ArtifactsList.tsx` (shared with row 10) | `artifacts:all {projects:[slug], kinds}` (cursor paging, `counts.byKind`) |
| 10 | **Global Artifacts** (`#artifacts-all`): Project and Type filter rows, Clear filters, day cards (Today, Yesterday, then `Intl.DateTimeFormat` `dateStyle:"medium"`), project pill | New | same component as row 9 | `artifacts:all {projects?, kinds?, before?}`, `counts.byProject` / `byKind` |
| 11 | **Conversation's own Artifacts panel** (pasted links, images, plans) | Adapted | `ArtifactsPanel.tsx`: the sent-files and hosted-pages tabs leave it once row 9 ships; pasted links, images and plans stay | `artifacts:list` (exists, per session) |
| 12 | **Project Sessions tab** (`#sessions`): Conversations (Main first), Agent sessions (running first, breathing; "N finished since …" folded), Terminals; New chat and New terminal in the header | New | new `work/SessionsTab.tsx`; reuses the store's window actions (create chat or terminal, the same paths as today's sidebar "+") | store `projects[].windows`; `work:project.now` (running agent rows, with `sessionId`); `agents:tasks` filtered by `project` (ended today, with the session) |
| 13 | **Agent session view** (`#session`): read-only header (state, agent, model, elapsed, branch), the brief, steps as the conversation's step list, top bar Task #n · Terminal · Stop, and the single input "Tell Manta about #n…" | New | new `work/AgentSessionView.tsx` over today's transcript components in read-only mode (`Transcript.tsx`, no composer); the input is the lite composer sending to the **project** conversation | opencode session read (exists, as "Open session" does today); `work:item` for the header; Stop = `delegate:stop` via `StopTaskDialog` (exists) |
| 14 | **Terminal** (`#term`): full-height xterm with Chat and Close | Restyled | `Terminal.tsx` unchanged; new top bar only | store / PTY (exists) |
| 15 | **Conversation** (`#chat`): bare replies, one "23 steps · read 4 sources · 3 tasks started" line under each reply that opens a readable step list in place, status lines instead of run/job cards, `#n` → task panel, scroll-and-highlight for "Show where it started", a compact artifact card under the delivering reply | Adapted | `Transcript.tsx`, `MessageRow.tsx`, `ToolGroup.tsx`/`ToolCard.tsx`/`toolActivity.ts` (the grouped steps already exist; this is their new summary line and readable list), `BackgroundCards.tsx`, `ChatTaskCards.tsx`, `TaskCard.tsx`, `BackgroundStatusLine.tsx` (replaced by status lines), `linkify.ts` (`#n` only when it is a task of this project), `MantaLoader` → breathing logo for a running turn | opencode stream (exists); `work:item` on `#n`; `artifacts:all {projects:[slug]}` matched to the reply by `createdAt` window and session (no new read; see §1.1 S4) |
| 16 | **Composer** (`#composer` states) | Restyled | `InputArea.tsx`, `ComposerParts.tsx`, `ModelPicker.tsx`, `EffortMenu.tsx`, `VoiceNote.tsx`, `SlashComposerParts.tsx`, `UsageDial.tsx` (drawn as a small bar); topic chips removed | none new |
| 17 | **Session header** (branch chip, context bar, fork / compact / clear / delete, Chat ↔ Terminal) | Restyled | `SessionHeader.tsx`, keeping the `manta-*` gate classes (`renderer-visual-gate`) | none new |
| 18 | **Manta conversation** (`#manta`): sidebar row, "Conversations ▾" (the three newest), New conversation | Adapted | lift the lead row's logic out of `AgentsSection.tsx` into the header of the Manta conversation | `agents:list`, store |
| 19 | **Team** (`#team`): agent rows with an **Update** link, "Waiting for your click" while a proposal waits, New agent | Rebuilt | replaces the sidebar Agents list (`AgentsSection.tsx`); proposals from `ArchitectChanges.tsx` / `AgentChangeCard.tsx` | `agents:list`, the existing architect-change read used by `ArchitectChanges` |
| 20 | **Agent page** (`#agent`): today's tabs, with Conversations renamed **Past conversations** (read-only, no new conversation), **Update dev…** (opens your Manta conversation with "Update dev to " typed), no "Chat with …" | Adapted | `agents/AgentProfile.tsx`, `AgentConversationsTab.tsx`, `ConversationTable.tsx`, `conversationActions.ts` (drop start/continue); the prefill uses the existing `seedPrompt` store path | reads unchanged |
| 21 | **Schedules** (`#routines`, `#schedule`): grouped by project, Project and Last-run filters, rows with status logo, cadence in words and outcome; detail with Active, **Change it…** (opens Manta with "Change the schedule … to " typed), Run now, runs newest first | Adapted | `RoutinesRoot.tsx`, `RoutinesPane.tsx`, `RoutineDetail.tsx`, `RoutinesFilters.tsx`, `RoutinesParts.tsx`, `routinesView.ts`; the needs-you and unread badges move away | `routines:*` (exist); the failed-and-unpicked count ⚠ (S2) |
| 22 | **Settings** (`#settings`): same sections and settings; one row pattern (label, muted line, control on the right) in hairline cards; Accounts, Models and Background work as drawn | Restyled | `Settings.tsx`, `SettingsRow.tsx`, `settings/*`, `AccountsCard.tsx`, `SeatsPanel.tsx`, `ModelsCard.tsx`, `ModelLedgerCard.tsx`, `OptimizerCard.tsx`, `BackgroundWorkCard`, `AutonomyCard`, `KnowledgeCard`, `ResearchSourcesCard`, `SecretsSettings.tsx` | none new |
| 23 | **New project** (`#new`) | Restyled | `NewSessionScreen.tsx`, `FolderPickerModal.tsx`, `CloneFromGitHub.tsx`; the entry moves to "+" next to Projects (⌘N unchanged) | none new |
| 24 | **Toasts** (`#notify`): top right, at most 3, one action each and ×; artifact and failure toasts close after 8 s, decision toasts stay | Rebuilt | `GlobalToasts.tsx`, `Toast.tsx` (each toast a `popover="manual"` in a `role="region"`) | bus hints; push directives (exist) |
| 25 | **Notifications** (OS): only a decision, an artifact you asked for, or a failure nobody picked up after 10 min; never while you're looking at that project | Adapted | `App.tsx` desktop-notify handler (suppression by **project** on screen, not only session); click deep-links to the Home card, the artifact or the task panel | push router ⚠ (S3) |
| 26 | **States**: empty, loading, error (round 9 §4) | New | new `work/ReadState.tsx`: the loader after 300 ms, never longer than the read; "Couldn't load …. **Retry**" | each screen's read |
| 27 | **Narrow layout** (≤ 760 px): drawer behind ≡, breadcrumbs collapse to the project, tabs scroll sideways, one-column Home, Activity without the label column, the instruct box pinned to the bottom | New | shell CSS; the drawer is a `<dialog>` under 760 px | none |
| 28 | Search palette (⌘K, no sidebar row), `InboxPalette`, plan card and page, handoff cards, `PendingMessagesCard`, modals, onboarding and pairing, upgrade and update, usage modal | Restyled | the files named in round 8 rows 10, 11, 20, 30, 31, 33 | none |
| 29 | Boot / connect `MantaLoader`, `ReconnectingBanner`, `CatchUpPill`, inline media and widgets | None | tokens only | — |

### 1.1 Server pieces the UI needs that W1–W7 don't contain

Each is small. Each lands before the phase that needs it, so no control waits on a missing read.

| Id | What | Why | Size | Needed by |
|---|---|---|---|---|
| **S1** | Capability ids `work-reads-1` (`work:*`, `artifacts:ready/all/get/seen/dismiss`) and `needs-context-1` (W5b) in `boxCapabilities.mjs` | A newer desktop on an older box must fall back, not show broken screens (`useBoxCapability`) | XS | P0 |
| **S2** | Schedules delivery (round 9 §2): a run's report becomes a `report` artifact of its project (`for_user`); a run's question reaches `agents:needs-you`; a `failedUnpicked` count per routine and in total on the routines summary | The Schedules badge and the Report artifacts have no source today | S–M | P8 |
| **S3** | Notification rules (round 9 §3) in the push router: the three ping kinds, grouping windows (2 min for decisions, 5 min per request for artifacts), the 10-min "nobody picked it up" check, suppression while the founder's active surface shows that project (the presence beacon carries the project), and "session done" pings removed (open question 1) | The backend spec left notifications out of scope (its rule 0.6) | M | P9 |
| **S4** | Optional: `artifacts:all` accepts `sessionId` / `messageId`, so the chat card is matched exactly instead of by time window | The window match is good enough to ship; this removes the guess | XS | P6 (optional) |

The Sessions tab (row 12) needs **no new read**: `agents:tasks` rows already carry `project` and the session (`FleetRowSession`), and the running rows come from `work:project`.

---

## 2. Design system: how it lands

### 2.1 What exists today

- **`tokens.css`** is the single token source. `:root` holds the metrics; `[data-theme="dark"]` and `[data-theme="light"]` hold the colours.
- It has three consumers that constrain the plan:
  1. **Tailwind** reads colours as channel triplets, `rgb(var(--canvas-rgb) / <alpha-value>)`, so every colour also exists as an `-rgb` token.
  2. **`scripts/gen-swift-tokens.mjs`** parses the two `[data-theme="…"]` blocks with a regex to generate the iOS theme. It cannot read `light-dark()`, and its regex is not anchored, so a second block such as `[data-ui="wm"][data-theme="dark"]` in the same file would be picked up.
  3. **The visual harness and mockups** `<link>` the file.
- **`theme.ts`** resolves the preference (system / light / dark, a Settings control that stays) to `data-theme` on `<html>` and follows the OS live in system mode.
- **No `color-scheme` is set anywhere** (`index.html`, `index.css`, `tokens.css`). Scrollbars, form controls and the canvas default stay light in dark mode. This is a defect today, and it is fixed in P0.
- **Today's palette is not the approved one:**

  | Token | Today (light / dark) | Approved (light / dark) |
  |---|---|---|
  | Canvas | warm `#FAF9F7` / `#0B1020` | cool `#F3F6FA` / `#0D1118` |
  | Accent | `#2E6BFF` / `#5A88FF` | Manta blue `#1764D8` / `#5AA2FF` |
  | New | — | cyan `#3FD2FF`, the gradient `#3FD2FF → #1D6FE6 → #125DCE`, amber "wait", sunk and hover surfaces |
- **`MantaLoader`** is used today for a turn in flight as well as for loads. The design restricts it to short loads.

### 2.2 Decision: tokens first, behind the same switch as the screens

1. **A new file `tokens-wm.css`**, imported after `tokens.css`, holds `:root[data-ui="wm"][data-theme="light"]` and `…[data-theme="dark"]` blocks.
   - They give the approved values to the **existing semantic names**: `--canvas`, `--panel`, `--card`, `--border*`, `--tx1..4`, `--accent*`, `--ok`, `--warn`, `--danger` and their `-rgb` twins.
   - They add the new names: `--brand-2`, `--brand-grad`, `--sunk`, `--hover`, `--line2`, `--wait` (= `--warn`), `--wait-bg`, the eight project hues.
   - Because the old screens use the same semantic names, **every screen re-skins at once when the switch is on**, old ones included, so the shell never mixes two palettes.
   - The Swift generator never reads this file, so the iOS theme doesn't move until the cut-over decision (§8, decision 3).
2. **The theme is authored as two blocks, not `light-dark()`**, because Tailwind's channel triplets and the Swift generator can't read `light-dark()`.
   - `color-scheme` is set on `:root` per resolved theme (`[data-theme=dark]{color-scheme:dark}`, light likewise, `light dark` before the first resolve) plus `<meta name="color-scheme" content="light dark">`. Guide `dark-mode`: "MANDATORY: Apply the `color-scheme` property to the `html` element or the `:root`".
   - **`light-dark()` is used inside component CSS** for one-off pairs that aren't worth a token, such as the conversation's background. It resolves through `color-scheme`, so it also follows the Settings preference, not only the OS. Chromium 126 supports it.
3. **Light/dark follows the system** by default ("system" is today's default preference). Nothing changes in Settings.
4. **Type:** Inter Variable and tabular figures, as today.
   - Add `--font-size-h1` (28 px, 23 px narrow), `--font-size-h2` and the heavier, tighter heading weight from the mockup as `:root` tokens.
   - `--font-mono` stays JetBrains Mono. The mockup's SF Mono is a mockup shortcut, not a decision.
5. **Project colour:** a pure `projectHue(slug)` in `src/shared/` picks one of the eight token hues by a stable hash. No setting is added. Each hue is AA-checked against `--card` in both themes with `src/shared/contrast.mjs` in a unit test.
6. **Status logo** (`StatusLogo.tsx`, new): the shipped mark as a CSS mask (`manta-mark-128.png`, never a redrawn path), coloured by state:

   | State | Colour | Motion |
   |---|---|---|
   | run | blue | breathing: opacity 1 → .45, scale 1 → .92, 2.6 s ease-in-out |
   | ok | green | still |
   | you | blue | still |
   | wait | amber | still |
   | bad | red | still |
   | queued | pale grey | still |
   | idle | grey at .45 | still |

   - Under `prefers-reduced-motion: reduce` the breathing stops at full opacity.
   - Its accessible name is the state word, so no information lives only in the colour or the motion.
7. **Circling loader:** today's `MantaLoader`, unchanged, wrapped by `DelayedLoader`. It shows only after 300 ms and only while a read is pending. A running turn, a running task and a busy project use `StatusLogo` `run` instead. The boot screen keeps `MantaLoader`.
8. **Components after tokens:**
   - restyled primitives: `Pill`, `Chip` (filter chips as toggle buttons with `aria-pressed`; selected = Manta blue), `Button`, `IconButton`, `Card`, `ListRow`, `Segmented`;
   - new: `StatusLogo`, `DelayedLoader`, `Sheet` (side panel), `ArtifactRow`, `DecisionCard`, `ActivityRail`, `ReadState`.

   Each primitive gets a region row in the visual registry.

---

## 3. Rollout: usable at every step

**Recommendation: one switch, a parallel shell, then a cut-over.**

- **The switch:** `ui.workModes` in the desktop's local config (`config.json`) and `?ui=wm` in the web client's address. There is no Settings control (rule 0.1).
  - It is on only when the box also advertises `work-reads-1` (S1). On an older box the old shell renders, as an unknown capability does today.
  - It sets `data-ui="wm"` on `<html>` (palette, §2.2) and picks the shell.
- **Parallel shell, shared panels.**
  - `App.tsx` gains one view state for the new shell (`wmView`: home | project{slug, tab} | artifacts | team | agent | schedules | settings), next to today's `routinesView` / `agentsView`.
  - Both shells keep **the same always-mounted chat and terminal panels** (`PanelShell` layers), so a conversation keeps its state when you move between Home and its Conversation tab, and nothing about chat is duplicated.
- **Unbuilt destinations fall through to today's screens.**
  - While Team, Schedules or Settings aren't rebuilt, their sidebar row opens today's agent pages, Routines pane or Settings modal, in the new palette.
  - The new shell is therefore complete from P1 on: no row leads nowhere, and no screen is lost.
- **Cut-over (P11):** the default flips to on in one release.
  - The config key keeps working as a hidden way back for one release.
  - The next release deletes the old shell and the key.
- **Why not a feature flag per screen:** screens share the sidebar and the palette. Per-screen flags would mix two navigations and two palettes in one window, and multiply the visual baselines.

**What gets removed, and when:**

| Removed | Replaced by | Can go |
|---|---|---|
| Topic chips above the composer, the topic status bar, topic rows and cards (`topics/TopicStatusBar`, `TopicCard`, `TopicRowExtras`, `MoveMenu`, `FirstUse`, `SinceDivider`, `MoveToChatModal.tsx`) | nothing: phase 0 stopped creating topics, so these show frozen data | **Now (P1)**, in both shells: no replacement is needed |
| All topics panel and outcome card (`AllTopicsPanel`, `OutcomeCard`) and the topics store and client (`topicsStore`, `useProjectTopics`, `demoTopics`) | Overview Activity (Earlier, Show all) | after **P2** ships and the switch flips (P11) |
| Fleet (`agents/FleetPage`, `FleetProjects`, `FleetRows`, `FleetDetails`, `FleetTracker`, `fleetView`, `fleetSummary`, `summarySeen`) | Home cards + Overview | **P11**. The `agents:tasks` read stays: the Sessions tab uses it |
| Needs-you page (`agents/NeedsYou.tsx` page shell, `ViewItemDialog`) | Home and Overview Needs you, the task panel | **P11** (`DecisionCard` is extracted from it in P1) |
| Sidebar Agents section, session tree in the sidebar (`AgentsSection`, `WorkspaceRow`, `SessionRow`, `sessionTree`) | Team, the Manta row, the Sessions tab | **P11**, after P5 and P7 |
| Job-based task panel (`TaskSidePanel.tsx`) and run/job cards in chat (`BackgroundCards`, `ChatTaskCards`, `TaskCard`, `BackgroundStatusLine`) | the item-based panel (P2) and status lines (P6) | **P11**, after P6 |
| Sent-files and hosted-pages tabs of the conversation Artifacts panel | the project Artifacts tab | **P11**, after P3 |
| "Chat with …" and new agent conversations | Update dev… + Past conversations | with **P7**, in the new shell only; the old shell keeps them until P11 |
| Routines needs-you and unread badges | Needs you, Ready for you, the failed count | with **P8**, in the new shell only |
| "Session done" pings | none (round 9 §3) | with **P9** (S3), box-wide: the server decides, not the shell (open question 1) |

---

## 4. Native platform features (modern-web-guidance, telemetry off)

**Targets:**
- **Desktop:** Electron 31.7.7, which bundles Chromium 126. Anything Chromium 126 supports needs no fallback (user rule). Version support is from release notes I know, not checked in this pass (marked "verify").
- **Web client:** the default rule: Baseline Widely available needs no fallback; Newly available only with the guide's small fallback.

| Use | Guide id | Status for this app |
|---|---|---|
| Task, Context and Read panels as side sheets: `<dialog>` + `showModal()`, `aria-labelledby`, focus to the heading, Esc | `dialog`, `html` | Widely available |
| Light-dismiss of a sheet (click outside) | `light-dismiss-a-dialog` | `closedby="any"` is **Limited**, and Chromium 126 predates it (verify). Ship the guide's feature-detected outside-click fallback (≈ 10 lines), as the mockup's `closedby` attribute alone does nothing there |
| Sheet slide-in and toast entry | `animate-to-from-top-layer`, `motion` | `@starting-style` and `transition-behavior` are in Chromium 126; off under reduced motion |
| Toasts: `popover="manual"` in `role="region" aria-label="Notifications"`, Close focusable but not stealing focus, held while a modal is open | `persistent-toast-notifications` | Popover is Newly available (2025-01) and in Chromium 126. On the web, feature-detect `popover` and fall back to a fixed-position region (no polyfill dependency) |
| Narrow sidebar drawer: `<dialog>` with `showModal()` under 760 px, Esc / outside / close | `navigation-drawer` | as above; the swipe gesture is not built (not approved, not needed) |
| Project tabs with `aria-selected`, initial state rendered, the selected tab not shown by colour alone, horizontal scroll when narrow | `tabs` | Widely available |
| Rule popover on the status pill, menus | `declarative-dialog-popover-control`, `menu` | Popover only. Invoker commands (`commandfor`) are newer than Chromium 126 (verify), so use `popovertarget` |
| Tab and screen changes, Earlier expanding | `same-document-transitions` | `document.startViewTransition` is in Chromium 126. Progressive enhancement: move focus to the new heading after `finished` (guide: "MANDATORY Accessibility Routing"). Skip under reduced motion. Reuse `topics/viewTransition.ts`'s guard by moving it to `work/` before topics are deleted |
| Breathing logo, loader, cursor: stop under reduced motion | `motion`, `spinner` | `@media (prefers-reduced-motion: reduce)` |
| Palette | `dark-mode`, `color` | `color-scheme` on `:root`; `light-dark()` in component CSS (Chromium 123+) |
| Copy with a visible "Copied" | `copy-button` | Async Clipboard, Widely available; await it and report both outcomes |
| Cards that reflow in the Home grid and the panel | `size-aware-styling` | Container queries, Widely available |
| Times and dates | `Intl.DateTimeFormat` (system locale, round 7b) | `Intl.DurationFormat` is newer than Chromium 126 (verify), so "running for 28 min" stays in `workWords` |

---

## 5. Build phases

**Sizes:** XS < ½ day, S ≈ 1 day, M ≈ 2–3 days, L ≈ 4–5 days, for one builder.

**Lanes** keep the hot files apart:
- **A, shell:** `App.tsx`, new `shell/`, `work/` screens;
- **B, chat:** `ChatPanel`, `Transcript`, the composer;
- **C, standalone screens:** Team, Schedules, Settings;
- **Server:** S1–S4.

| # | Phase | Size | Lane | Depends on | Parallel with |
|---|---|---|---|---|---|
| **P0** | Foundations: S1; `tokens-wm.css` + `color-scheme` fix; the switch; `StatusLogo`, `DelayedLoader`, `Sheet`, `ReadState`; Api, `httpApi` and `demoApi` methods for every row-§1 read, with demo fixtures from the r9 Envie data; hint kinds `work.changed` / `artifacts.changed` / `needs.context` in `httpApi`; a `useWorkRead` hook (the `useAgentsRead` pattern, hint-driven); visual registry rows for the r9 routes | M | A | — | — |
| **P1** | New shell and **Home**: sidebar (counts, status logos, Manta row, + New project), `wmView`, fall-through rows, Home (lede, Needs you with `DecisionCard`, Ready for you, project cards with strip and chip), a project card opening the project Conversation until P2; topic chips and status bar removed in both shells | M | A | P0 | P6, P7, P10 |
| **P2** | **Project page + Overview + task panel**: tabs (Conversation = today's chat panel, File explorer = today's Explorer), status pill and rule popover, sentence, Needs you, Ready, Activity Earlier/Now/Next with Show all and range, instruct box, `work:looked`, item-based task panel from every row and every `#n` in the new screens | L | A | P1 | P3 (components), P6–P8 |
| **P3** | **Artifacts**: `ArtifactRow` and its actions with seen and dismiss, the project tab, the global screen with filters and day cards, the artifact Context panel and Read panel | M | A (screens) | P2's `Sheet` usage; components can start after P0 | P4, P6–P8 |
| **P4** | **Decision Context panel** (`needs:context`, gated by `needs-context-1`) | S | A | W5b merged, P2 | P5 |
| **P5** | **Sessions tab + agent session view + terminal view** | M | A | P2 | P6–P8 |
| **P6** | **Conversation**: "N steps" line and readable list, status lines replacing run and job cards, `#n` → task panel, scroll-and-highlight for "Show where it started", compact artifact card, breathing logo for a running turn, composer and session header restyle | L | B | P0 (P2's panel for `#n`; until then `#n` stays plain text) | P1–P5, P7, P8 |
| **P7** | **Team + agent pages**: Team list with Update, Waiting for your click, Update dev… prefill, Past conversations read-only, Chat with removed (new shell) | M | C | P1 | P2–P6 |
| **P8** | **Schedules**: S2 server piece, then the list grouped by project, filters, detail restyle, Change it… / Run now, the failed badge, old badges removed in the new shell | M (+ S2 S–M) | C + server | P1, S2 | P2–P7 |
| **P9** | **Notifications and toasts**: S3 server rules, then the toast region rebuilt (popover), project-level suppression, deep links from a ping | M (+ S3 M) | A + server | P3 (artifact links), S3 | P10 |
| **P10** | **Settings restyle and the rest** (row 28): the row pattern across all sections, Accounts / Models / Background work as drawn, onboarding, upgrade and modals restyled | M | C | P0 | P1–P9 |
| **P11** | **Cut-over and removal**: the default flips; the old shell, Fleet, the Needs-you page, topics UI and store, the job-based panel and cards, and the moved Artifacts tabs are deleted; `tokens-wm.css` folds into `tokens.css`; visual baselines re-recorded; Swift tokens per §8 decision 3 | M | A | P1–P9 (P10 not required) | — |

**Order of value:**
- P0 → P1 → P2 is the first shippable slice (Home, Overview, task panel), about 10 builder-days on lane A, usable behind the switch.
- P3 adds what's new to the founder (Ready, Artifacts).

**Total:**
- about 38–46 builder-days, plus S2/S3 ≈ 4–5 server days;
- with three builders on lanes A, B and C, about 3½–4 weeks elapsed;
- each phase is one PR, reviewed against this spec.

---

## 6. Acceptance criteria

**Kinds of check:**
- **T:** a test (vitest + jsdom in `src/renderer`, or node:test for server pieces), run on Freestyle.
- **V:** a visual check. `npm run visual:compare <id>` writes app | mockup composites from headless Chromium on a Freestyle VM, at 1300 × 900 and 390 × 844, light and dark. The mockup side is driven to the same state by `mockupActions` (hash route, the State select, `colorScheme`). Every composite is attached to the PR and judged by the reviewer against the r9 mockup (layer 3, judgement). The same rows record a structure snapshot (layer 1).
- **G:** a gate checked by hand on a real box at the end of the phase.

**Every phase**
- E1 (T) No control renders without a working action. A test renders each new screen against a demo Api that lacks each of its methods in turn and asserts the dependent control is **absent**, not inert.
- E2 (T) No polling. With fake timers, a screen left open 10 min issues no read unless a hint arrives. Ten hints within 1 s cause at most 2 reads.
- E3 (T) Every new read has a demo implementation (`demoCoverage.test.ts` extended).
- E4 (V) Each new screen, light and dark, wide and narrow, matches the mockup's layout, hierarchy and spacing. Differences are listed in the PR with a reason.

**P0**
- A0.1 (T) With the switch off, `<html>` has no `data-ui` attribute and the visual baselines of the existing screens are byte-identical.
- A0.2 (T) With the switch on, `data-ui="wm"` is set; `getComputedStyle(:root).colorScheme` follows the resolved theme in all three preferences; and `--canvas` resolves to `#F3F6FA` / `#0D1118`.
- A0.3 (T) `gen-swift-tokens` output is unchanged (its test passes with `tokens-wm.css` present).
- A0.4 (T) `projectHue` is stable for a slug. Every hue reaches ≥ 3:1 against `--card` in both themes (`contrast.mjs`). Text on brand reaches ≥ 4.5:1.
- A0.5 (T) `StatusLogo` exposes its state as its accessible name. Under reduced motion it has no running animation.
- A0.6 (T) `DelayedLoader` renders nothing for a read that settles in < 300 ms, and the loader for one that takes longer. It disappears the frame the read settles.
- A0.7 (T) An older box (no `work-reads-1`) with the switch on renders the old shell.

**P1: shell and Home**
- A1.1 (T) Sidebar badges equal `work:counts` (needs blue, ready green, absent at 0). The project logo state equals `status`.
- A1.2 (T) Home sections follow round 5 §2: Needs you and Ready are absent when empty, with no "nothing" line. No projects shows today's New project screen.
- A1.3 (T) A decision card: preselected recommendation, Something else selected by typing, the primary label naming the choice, Sending… then the done row, Send again with the choice kept on failure, Already settled when answered elsewhere. Each case runs against the demo Api with the write rejecting or resolving.
- A1.4 (T) Ready: Copy, Open, Download or Read calls `artifacts:seen` only after the action succeeds. A failed Download shows the error and leaves the row bold. Dismiss calls `artifacts:dismiss`. The row leaves after 3 s (instantly under reduced motion).
- A1.5 (T) Each fall-through sidebar row opens today's screen. No sidebar row is inert.
- A1.6 (T) Topic chips and the topic status bar are absent in both shells. No topic read is made in the new shell.
- A1.7 (V) `home` and `home-narrow` (drawer open and closed) composites; State = Loading / Error / Empty composites.

**P2: project, Overview, task panel**
- A2.1 (T) The sentence and Earlier lines are exactly `workWords` output for the fixture facts (the shared fixture file).
- A2.2 (T) Now groups by item (`runs: 2` shows one row). Next order is queued, waits, open, scheduled. Earlier is absent when `earlier` is null. Show all pages through `work:activity` with no duplicate across a cursor boundary.
- A2.3 (T) `work:looked` is sent once after ≥ 2 s on screen, never on a visit shorter than 2 s. Earlier keeps its boundary for the rest of the visit.
- A2.4 (T) The pill's popover shows the `rule` table with the matched row marked.
- A2.5 (T) The task panel opens from Earlier, Now, Next and History rows and from a `#n` in Overview. Esc and an outside click close it (with the `closedby` fallback active in jsdom). Focus returns to the row. Open <agent>'s session appears only when `runs` has a session. Show where it started appears only with `startedFrom`.
- A2.6 (T) Switching tabs keeps the conversation's draft text and scroll position (panels stay mounted).
- A2.7 (V) `project-overview` composites, with Live / Loading / Error / Empty states and the narrow layout; `task-panel` composites for a running, a done and a next item.
- A2.8 (G) On the dev box with real data, Overview of the busiest project paints in ≤ 1 s from click, and the server's `[latency]` lines show `work:project` ≤ 10 ms.

**P3: Artifacts**
- A3.1 (T) Filters combine as any-of within a group and and-across groups. Chip counts equal `counts`. Clear filters appears only with a filter on.
- A3.2 (T) Day headers: Today, Yesterday, then `Intl.DateTimeFormat(undefined,{dateStyle:"medium"})`. Paging by cursor appends with no duplicate.
- A3.3 (T) The title opens Context (`artifacts:get`). An expired link or file shows its availability, and its action is absent if it cannot work.
- A3.4 (T) Rows mixing projects show the project pill. Rows inside a project don't.
- A3.5 (V) `artifacts-tab`, `artifacts-all` and the Context panel composites, with the primaries aligned at 116 px.

**P4:** A4.1 (T) The decision question opens its Context. A `fallback` or `stale` context shows its label as returned. Opening it calls only `needs:context` (no model call is possible from the client).

**P5: Sessions**
- A5.1 (T) Grouping, Main first, running before finished, "N finished since …" folded.
- A5.2 (T) The agent session view has no composer bound to the agent session. Its input sends to the project conversation with the task number in the text.
- A5.3 (T) Stop opens today's stop dialog.
- A5.4 (T) New chat and New terminal create windows through the existing store actions.
- A5.5 (V) `sessions`, `session` and `term` composites.

**P6: Conversation**
- A6.1 (T) A reply with tool groups renders one summary line, and its list opens in place. Keystroke re-renders don't re-render transcript rows (the memo test pattern from `MessageRow`).
- A6.2 (T) `#n` becomes a button only when `n` is a task of this project.
- A6.3 (T) Show where it started scrolls to the message and highlights it for 2.4 s.
- A6.4 (T) A running turn shows `StatusLogo run`, not `MantaLoader`.
- A6.5 (T) **Composer parity:** every feature in round 6 §5's table has a test or an existing one still passes: steer and queue, Stop, the @ and / typeaheads, model and effort, plan, attachments, screenshot strip, voice, usage bar, optimizer pill, toolbar, handoff mode.
- A6.6 (V) `chat` composites, plus each `#composer` state.

**P7:**
- A7.1 (T) Update and Update dev… open the Manta conversation with exactly "Update <slug> to " typed and the cursor at the end, and send nothing.
- A7.2 (T) Past conversations has no start or continue action.
- A7.3 (V) `team` and `agent` composites.

**P8:**
- A8.1 (T, server) A run report creates one `report` artifact with `for_user`. A run question appears in `agents:needs-you`. "Nothing to report" creates neither.
- A8.2 (T) The Schedules badge equals `failedUnpicked`. The old needs-you and unread badges are absent in the new shell.
- A8.3 (T) Change it… prefills "Change the schedule <name> to ".
- A8.4 (V) `routines` and `schedule` composites.

**P9:**
- A9.1 (T, server) Only the three kinds ping. Two decisions in one project within 2 min give one ping. Artifacts from one request within 5 min give one. A failure pings only if, after 10 min, no retry, hold or pickup exists. No ping goes out while the presence beacon shows that project. "Session done" is not sent (pending open question 1).
- A9.2 (T) An in-app toast replaces the OS notification when the app is focused on another screen. At most 3 toasts are shown. Decision toasts persist, and others close after 8 s. Toasts are held while a modal is open.
- A9.3 (V) `notify` composite.

**P10:** A10.1 (T) Every setting reachable today is reachable in the same section, and existing Settings tests pass unchanged. A10.2 (V) `settings-*` composites.

**P11:**
- A11.1 (T) With the default on and no key set, the new shell renders. With `ui.workModes=false`, the old one renders (one release only).
- A11.2 (T) After removal, a test fails if any deleted module is imported. No `topics:` RPC is called by the renderer.
- A11.3 (T) The visual gate's `manta-*` classes are reconciled (`renderer-visual-gate`).
- A11.4 (G) A week of daily use on the dev box with no screen falling back to an old component.

---

## 7. Test plan

- **Unit (vitest, jsdom):**
  - pure logic in `.ts` modules next to the screen (`activityView.ts`, `artifactsView.ts`, `sessionsView.ts`, `projectHue`), following the `chatUtils` rule;
  - component tests per screen against `demoApi`, with each write resolving and rejecting (rule 0.2).
- **Shared fixture:** `workWords.fixture.json` already pins the sentences. The UI tests read the same file, so desktop, web and iOS agree.
- **Demo data:** `demoApi` gains a `work` fixture taken from the r9 mockup's Envie state, so the app in `?demo` mode and the mockup show the same content. That is what makes the composites comparable.
- **Visual:**
  - one registry row per mockup route and state in `scripts/visual/screens.mjs`, with `mockup: "docs/superpowers/specs/work-modes/r9/app.html"`, `mockupReady` on the hash route's `main.screen:not([hidden])`, and `mockupActions` setting the State select and `colorScheme`;
  - captured on Freestyle (`fs-run.sh better-ui <worktree> 'npm ci && npm run visual:compare'`, `FSRUN_OUT` for the PNGs);
  - baselines (layer 2) re-recorded only at P11.
- **Accessibility:** each screen row includes the structure snapshot. A test per sheet checks focus moves in on open and back on close, and that the tab list has `aria-selected`.
- **Real-data check:** at the end of P2, P3 and P5, open the screens against the dev box (switch on) and compare with a read-only query of the same numbers (`work:home` versus the replay scripts in `scripts/work-modes/`).
- **Full check** (typecheck, full vitest, server tests) once per phase PR, on Freestyle.

---

## 8. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| `App.tsx` (2.5k lines) and `ChatPanel.tsx` (4k) are hot files for three lanes | Merge conflicts, regressions in chat | Lane A owns `App.tsx` and adds only the `wmView` slot; the shell lives in new files. Lane B is the only one touching `ChatPanel`/`Transcript`. P6 lands in two PRs (steps line, then cards → status lines) |
| The palette switch changes every old screen when on | Old screens look off in the new palette | Intended (one palette per window). Old screens are captured on the new palette in P0 and the worst offenders fixed in P10 |
| A desktop newer than its box | New screens on a box without the reads | S1 capability gate (A0.7) |
| Chromium 126 lacks `closedby` and invoker commands | Panels don't light-dismiss | Feature-detected fallback (§4). Electron 31 is out of upstream support. An Electron upgrade is separate work, not in this plan |
| Composer restyle drops a feature | A quiet loss of something people use daily | A6.5 parity list as tests; restyle only, no restructure |
| Transcript re-render cost from the new per-reply line | Typing lag past ~50 messages | Precomputed step summaries in a panel-scope `useMemo` Map (memo rule), A6.1 |
| Visual composites judged loosely | Shipping "roughly right" again | The reviewer attaches every composite and lists the differences. A screen with no composite is not signed off |
| Two shells for a while | Double maintenance | Only the shell and the screens are parallel; chat, terminal, settings and the data hooks are shared. The old shell is frozen (fixes only) from P1 to P11 |

---

## 9. Shared with iOS (no iOS work here)

- `src/shared/workWords.mjs` and `workWords.fixture.json`: sentences, Earlier lines, model labels (already built for porting).
- `projectHue(slug)` and the eight hues: put them in `src/shared/` with a fixture, so the iOS project colours match.
- The token values: after P11 they live in `tokens.css` and reach iOS through `gen-swift-tokens` (decision 3).
- The RPC contracts in §1 are the same for iOS. No UI-only read was added.
- The notification rules (S3) are server-side, so the phone gets them unchanged.

---

## 10. Decisions for you, and open questions

**Decisions taken in this plan (say if you disagree):**
1. **No visible switch.** The new shell is turned on by a config key on the desktop and `?ui=wm` on the web while it is built. A visible "Try the new layout" row in Settings would be a new control, so it is **not** in scope unless you approve it.
2. **Palette with the shell.** The approved palette applies only with the new shell (`data-ui="wm"`) until cut-over, then everywhere.
3. **iOS tokens:** at P11 the folded tokens regenerate the Swift theme, so the iOS app would take the new palette in its next build. Recommendation: regenerate then, since iOS is moving to the same design anyway. The alternative is holding the iOS theme until its own redesign.
4. **Kept from today with no design change:** the Settings theme preference (system / light / dark), Stop on the agent session view (it is drawn and exists today), ⌘K search.

**Open questions:**
1. **"Session done" pings:** remove them entirely (round 9's recommendation; needed for S3 / P9), or keep them for your own chats when you're away? Round 9 left this open.
2. **"All tasks"** in the backlog line is drawn inert in the mockup, and round 6 left the task list open. This plan **does not render it** (rule 0.2). Confirm, or ask for the list as its own design round.

---

### Modern Web Guidance

Guides searched and retrieved with telemetry off on 2026-12-19:
- `dialog`, `light-dismiss-a-dialog`, `navigation-drawer`, `persistent-toast-notifications`;
- `tabs`, `same-document-transitions`, `motion`, `spinner`;
- `dark-mode`, `copy-button`, `size-aware-styling`;
- the ids in §4 that were found in search: `animate-to-from-top-layer`, `declarative-dialog-popover-control`, `menu`, `color`, `html`.

How each is used is in §4.
