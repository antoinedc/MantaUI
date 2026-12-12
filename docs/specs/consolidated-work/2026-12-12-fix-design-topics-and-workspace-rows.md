# Fix design: "still multiple sessions per project" and "no more topics" (2026-12-12)

Reviewed: `origin/main` 33d9d9d7 (= the box's server tree), live `~/.manta/topics/state.sqlite` (read-only), tmux window list, `handoffs.json` (read-only),
`journalctl --user -u manta-server`. Choice: **build the box half of the one-row sidebar (contract C1)**; it fixes both reports. No topics code change needed now.

## 1. Multiple sessions per project — CONFIRMED

- #1896 shipped only the renderer half. It draws one row per workspace **only when the box puts `conversation` on the workspace entry**
  (`src/shared/types.ts:395-403`, `src/renderer/sessionTree.ts:169` `workspaceConversation`, `Sidebar.tsx:456-459`). Without it the sidebar is unchanged.
- No server code sets that field: `grep conversation` over `src/server/{sessionStatus,tmux,rpc,index}.mjs` finds nothing that writes it; no branch on origin carries
  a box half (`live-feedback-phase-3-sidebar-on` = the renderer commits of #1896 only); the phase-3 contract file is on no branch and no local checkout.
- So every workspace falls back to the old drawing. On top, #1898 (in today's restart) turns routine runs the person wrote in into ordinary chat rows: **more** rows.
- Only 9 sessions are hidden as topic history (`topic_source`: 9 rows). The chats whose messages were sorted into topics are not sources and stay rows (e.g. mantaui's
  28 open topics hold messages from 7 other sessions, none of them the project chat).

## 2. No more topics — box side CONFIRMED intact; cause = which chat is on screen (HYPOTHESIS, one check confirms)

Facts:
- Store unchanged by today's restart: 270 topics / 124 open in the live file and the pre-re-sort copy; `topic_source` 9 and `topic_role` 61 in both.
- The re-sort (#1897) **has not applied anything**: run `run_05817738…` (planner v2) is `mode=plan`, unfinished, 3 units `planned`, 0 applied; the old run's 1273 units are
  the ones in force. Nothing a person sees has been re-sorted yet.
- The read path did not change in the 80fbd7a0 → 33d9d9d7 deploy (`topics/engine.mjs` `thread`/`membership`, `core.mjs` `threadOfSession`: only a status input and
  `follow()` for replaced ids). No `[topics] thread failed` / `membership failed` in the journal since the restart.
- **Topics are drawn only in a project's one project chat** (`engine.mjs:161` `isProjectChat: role === "lineage"`; `useProjectTopics.tsx` `active` needs it). Any
  other chat — Manta's own chats in `manta-agents`, task sessions, the other chats of a workspace — answers `supported:false` and draws no chips, by design.
- The project chats today: mantaui → `manta` window 1 "Manta-agents desktop chat visibility" (no message since the 11 Dec apply); envie → `envie` window 2
  "Reel audio round 2 review pending" (live session moved there by a handoff, 12 Dec 10:42 UTC); Leasebot → window 2 "Tenanture rent reconciliation"; ronda → `ronda` window 1;
  airtranscript → window 5 of the `Capo` workspace. The founder's work happens in other rows (the many chats of §1, and Manta's own chats), so he lands in chats that by design have no topics.

Conclusion: no data loss and no box regression. The topics are where the design puts them — in one chat per project — and the sidebar no longer leads him there because
the one-row box half was never built. Fixing §1 fixes §2.

Not verified (my sandbox refused `~/.manta/devices.json`): **which desktop build he runs.** Released desktop is mac 1.5.0 (20 Nov, `mantaui.com/updates/latest-mac.yml`),
which predates agents, topics (#1889), chips r5 (#1895) and #1896 — he clearly runs a build from `main` (he uses agents and Fleet), but its date decides whether it has
#1889/#1896. One check for the lead: Settings → About commit, or open `manta` window 1 / `envie` window 2 — chips there = hypothesis confirmed; none = his build predates #1889.

## Options for the box half

| Option | Right on failing + neighbours | Cost | Fit | Verdict |
|---|---|---|---|---|
| A. Compute `conversation` inside `sessionStatus` from facts it already loads in the background (topic role facts, agents' lead conversation, row status) | One row for every project workspace, Manta's row, a workspace with no project | No new reads per pass; one extra field in role facts | Same seam as `loadTopicRoles`/`loadLedChats`; status already rolled up there | **Choose** |
| B. A new RPC the renderer calls per workspace | Same | N extra round trips per refresh; a second source of truth beside the tree | Renderer already reads the field off the project list (C1) | No — contract says the field rides the project list |
| C. Hide every non-project-chat row in the tree (no field) | Breaks Manta row, terminals rules, ⌘T | — | Contradicts #1896 | No |

## Build brief for @dev — box half of the one-row sidebar (live feedback, phase 3, C1)

**Goal.** Every workspace entry the box sends (`tmux:list` / sync snapshot projects, the same objects that carry `tree`) gets
`conversation: { sessionId, windowIndex, kind, dot }` exactly as typed in `src/shared/types.ts:395-403`, so the renderer half already on `main` (#1896) draws one
row per workspace. Read `src/renderer/sessionTree.ts` (`workspaceConversation`, `conversationWindowIndex`, `buildWorkspaceRows`) and `Sidebar.tsx:456-570` first: they are
the consumer and must not change.

Build (plug into `src/server/sessionStatus.mjs`, pure decision in a new `src/server/workspaceConversation.mjs`):
1. **Facts, loaded in the background like today's role facts** (`touchRoleFacts`, `ROLE_FACTS_TTL_MS`), never per pass:
   - extend `topics/apply.mjs` `roleFacts()` with `threads: [{ project, liveSessionId (effectiveLive), lineage: [...] , waiting: bool, inProgress: bool }]`.
     `waiting`/`inProgress` come from the summaries the live engine already computes in `checkLive` (engine.mjs:288) — cache the last result there; do not add a
     second summaries pass. Keep the existing `topicSources` / `projectChats` keys.
   - the lead's one conversation: a new optional dep `d.loadMantaConversation()` wired in `index.mjs` to the agents engine — the lead's recorded conversation
     (`.chat.json`), else the newest of `conversations()` for the lead slug. Live end of its handoff chain.
   - which registry project each workspace is for: reuse the read-only registry lookup the agents engine uses (`registry.lookup(realpath)`), on the workspace's
     first window folder / stored `defaultCwd`, cached per folder (one lookup per folder per minute, background).
2. **Decision (pure, `workspaceConversation.mjs`), per workspace:**
   - `kind:"project"`: the workspace maps to a project with a topics thread → `sessionId` = that thread's live session. `windowIndex` = the window in THIS workspace
     stamped with any session of the thread's lineage, else `null`.
     If a thread's project chat has a window in workspace W, W is that project's workspace even when its folder lookup fails (the window is the stronger fact).
   - `kind:"manta"`: only on the agents workspace entry (`AGENTS_TMUX_SESSION`, `manta-agents`) → the lead's one conversation; `windowIndex` its window there or null.
   - `kind:"workspace"`: a workspace with no project (or a project with no thread yet): the newest chat-role root of its tree (by last activity the tree already
     keeps). None → omit the field (an empty workspace is drawn as today).
   - `dot`: `waiting` if the conversation row has `attention`/`attentionBelow` or (project) its thread has a waiting topic; `running` if the row is running/busy or the
     thread has an in-progress topic; else `idle`. Use the row status `sessionStatus` already computes — no new status source.
   - Any fact not loaded yet → omit the field for that workspace (renderer falls back). Never guess a session.
3. Emit it in `computeAnnotated` next to `tree` (both the cold and hydrated branches), and include it in the change signature so a `conversation` change publishes the
   usual coalesced update (no new bus kind).

Out of bounds: renderer files (the half on `main` is the consumer; touch only if a test proves a mismatch, and then say so); topics planner/re-sort; any new control,
setting, confirmation or menu item (none was approved); stopping/merging the other chats (they stay sessions; only the row changes); `sessions:materialize` (exists).

Settled: the field rides the project list (no new RPC). The renderer hides every other chat of a workspace under its row — that is the user's decided design
(decisions page "one conversation row per workspace, a single Manta row"); do not add an "other chats" list. Chats not sorted into any topic remain reachable from
Fleet and from topic "Earlier, in …" folds; report in your notes how many current chat rows would be unreachable from both, per workspace, on a copy of the live state.

Tests (targeted while iterating; full `ronda-verify`-style check once on Freestyle via `fs-run.sh`, never heavy runs on this box):
- `src/server/workspaceConversation.test.mjs`: project with project-chat window in the workspace; project chat elsewhere → `windowIndex:null`; handoff (lineage member
  windowed, live end not); workspace with no project → newest chat; empty workspace → no field; facts not loaded → no field; Manta entry; each `dot` rule.
- `sessionStatus.test.mjs`: the field appears on the emitted project list in cold and hydrated passes and a change republishes; no extra fact read per pass (count
  the injected loaders).
- `topics/apply.test.mjs` / `engine.test.mjs`: `roleFacts().threads` shape; the waiting/in-progress cache follows `checkLive`.
- Independent case (not the trigger): a workspace for a project whose live session moved by a handoff to a session with no window anywhere → one row, press
  materializes the live end.
- Corpus check: run the decision over a copy of today's live state (tmux list + topics store copy + handoffs copy, scratch folder only) and commit the table
  "workspace → kind, sessionId, windowIndex, dot" in `docs/specs/consolidated-work/live-feedback-phase-3-box-notes.md`. Expected at least: `manta` → mantaui window 1,
  `envie` → window 2, `Leasebot` → window 2, `ronda` → window 1, `chevigne` → window 1, `projects_ethernal-main` → window 2, `manta-agents` → kind manta.
  Neighbour case the table must get right: airtranscript's project chat is window 5 of the **`Capo`** workspace (not named after the project). Rule: the workspace's
  own folder project wins when it has a thread; else the project whose project-chat window sits there. Never two conversation rows in one workspace; write down
  what `Capo` gets and why.

Done when: the tests pass; the corpus table matches the expectations above; `npm run typecheck` and the full check are green on Freestyle; draft PR on your branch,
never merge. On return, send the branch to @tech-lead for review.

Size: M.

## Release

- **Server:** needed. The box runs `main` from `/mnt/HC_Volume_105783934/relocated/bui-server` (pulled + restarted today); the box half reaches the user only after it
  merges and the box takes it (the lead's usual pull + restart of that tree, or a `server-v*` release for other boxes).
- **Desktop:** needed only if his build predates #1896 (sidebar) or #1889 (topics). Mac 1.5.0 has neither. If his build is from `main` after 11 Dec 13:11, no desktop
  release is needed.

## After merge — live check the lead runs

Read-only: the sync snapshot / `tmux:list` answer carries `conversation` on `manta`, `envie`, `Leasebot`, `ronda` and `manta-agents` (`kind:"manta"`), with the session
ids above. On the desktop: one row per workspace; pressing `manta` opens "Manta-agents desktop chat visibility" with the mantaui topic chips above the composer.

## Decisions for the user

- None needed to build. One to watch: once the re-sort (#1897) finishes, untouched topics are replaced (ids follow via `topic_replaced`); chips may reshuffle once.
