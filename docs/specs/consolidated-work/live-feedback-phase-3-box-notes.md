# Live feedback, phase 3 — the box half of the one-row sidebar: what was built and what it does on today's data

Spec: `2026-12-12-fix-design-topics-and-workspace-rows.md`. Branch `box-half-of-the-one-row-sidebar`.

## What the box now sends

Every workspace entry of the project list (`tmux:list` / the sync snapshot, next to `tree`) carries
`conversation: { sessionId, windowIndex, kind, dot }` once the facts it is decided from are loaded. A fact that is not loaded yet leaves the field off for that
workspace (the desktop then draws it as it always did); nothing is guessed.

| Piece | Where |
|---|---|
| The decision (pure) | `src/server/workspaceConversation.mjs` |
| Emission, background facts, change signature | `src/server/sessionStatus.mjs` (`withConversations`, `loadFoldersFor`, role facts) |
| Each project's thread: live session, lineage, waiting / in progress | `topics/apply.mjs` `roleFacts().threads`, status cached by `checkLive` in `topics/engine.mjs` (`roleFactsNow()`) |
| Manta's one conversation | `agents.mjs` `leadConversation()` (the lead's `.chat.json`, else its newest conversation; live end of the handoff chain) |
| Wiring | `index.mjs` (`loadTopicRoles`, `loadMantaConversation`, `projectOfFolder` = the read-only registry lookup + the container rule) |

Rules (as specified):

- `manta-agents` → Manta's one conversation, `kind: "manta"`.
- A workspace whose own folder is a project that has a project chat → that chat, `kind: "project"`; else the project whose project-chat window sits in this workspace
  (the window is the stronger fact, so it holds when the folder lookup finds nothing). `windowIndex` = the lowest window of this workspace holding any session of the chat's
  lineage, else `null` (the press opens it with `sessions:materialize`).
- Any other workspace (no project, a container folder, or a project with no thread yet) → its newest non-empty chat, `kind: "workspace"`. "Newest" = a chat with live work first, then
  the session's own last update (read with the session, never an extra read), then the later window.
- `dot`: waiting if the row has an ask (own or below) or the thread has a waiting topic; running if the row is running / busy or the thread has a topic with work in progress; else idle.

Loads happen in the background and not per pass: the role facts keep their 60 s trust (the existing `touchRoleFacts`), a workspace folder's registry project is looked up at most
once a minute per folder (stale answer stands meanwhile; a failure backs off 30 s and keeps the old drawing). `conversation` is part of the list's change signature, so a change
(including the dot) republishes the list through the usual coalesced refresh; no new event kind.

## The decision on a COPY of today's state (12 Dec 2026, ~12:15 UTC)

Method (scratch folder only, nothing live was written): `tmux list-*` (read-only) for the workspaces and windows; copies of `topics/state.sqlite`, `handoffs.json`, `knowledge/projects.json`,
`delegate-jobs.json`, `routines.json` and the lead's `.chat.json`; session records read with `GET` from opencode (read-only); the real `createSessionStatus`, topics engine (`roleFactsNow`),
`createProjectRegistry.lookup` and `projectForFirstSend` over those copies. The copy has no live turn state, so a dot shows the topics' part plus work the task records say is running.

| Workspace | Folder's project | kind | window | conversation (live session) | dot |
|---|---|---|---|---|---|
| `manta` | mantaui | project | 1 | Manta-agents desktop chat visibility | idle |
| `envie` | envie | project | 2 | Reel moments v3 API deploy window | waiting (a waiting topic) |
| `Leasebot` | leasebot | project | 2 | Tenanture rent reconciliation | idle |
| `ronda` | ronda | project | 1 | Got it. Once the secret is | idle |
| `chevigne` | chevigne | project | 1 | Entity page auto-linking from mentions | idle |
| `projects_ethernal-main` | ethernal | project | 2 | Ethernal security vulnerabilities | idle |
| `manta-agents` | — | manta | 23 | MantaUI merge to main – token | running (its background tasks, this one included) |
| `Capo` | airtranscript | project | **5** | Model training data for police audio | idle |
| `cantina` | cantina | project | 8 | GPT stall diagnosis and next steps | idle |
| `crypto-otc` | parcel-otc | project | 1 | I'm Claude Code, ready to orchestrate | idle |
| `misc` | misc | project | 2 | Connecting to Shakers via llms.txt | idle |
| `plugin-builder` | plugin-builder | project | 4 | Landing page conversion review agent | idle |
| `bannerman-web-plugins` | bannerman-web | workspace (no thread yet) | 1 | Header favicon setup | idle |
| `azcat` | (`/home/dev/projects`: a container, no project) | workspace | 2 | I'm ready to generate thread titles. | idle |
| `vcto` | (same container) | workspace | 1 | Flue framework UX & codebase impact | idle |

All of the expected rows hold (`manta` 1, `envie` 2, `Leasebot` 2, `ronda` 1, `chevigne` 1, `projects_ethernal-main` 2, `manta-agents` kind manta). No two workspaces got the same conversation.

**`Capo`.** Its first window's folder (`…/relocated/airtranscript-sinora`) resolves to the airtranscript project, which has a project chat, and that chat is window 5 of `Capo`. So `Capo`
gets `kind: "project"`, session "Model training data for police audio", `windowIndex: 5` — by either rule (own folder project with a thread; and the project-chat window sits there).
Had the folder not resolved, the window rule alone would give the same row. Windows 1–4 and 6 of `Capo` are other chats, jobs or topic history of airtranscript; they are not rows now.

## Chats that would be reachable from neither Fleet nor a topic

"Chat" = a window-bearing chat-role root that is not the workspace's conversation, not empty. Reachable from a topic = it holds messages of a topic, is a topic's history, or is the project chat's lineage;
reachable from Fleet = it has running work or work finished in the last 24 h, or the session itself changed in the last 24 h (an approximation of Fleet's "Running" and "Ended today").
Chats that already are topic history (role `topicSource`) are not rows today either and are counted in no column.

| Workspace | other chat rows | via a topic | via Fleet only | neither |
|---|---|---|---|---|
| `manta-agents` | 14 | 1 | 0 | **13** |
| `manta` | 2 | 0 | 0 | **2** |
| `vcto` | 2 | 0 | 0 | **2** |
| `azcat` | 1 | 0 | 0 | **1** |
| `crypto-otc` | 1 | 0 | 0 | **1** |
| every other workspace | 0 | – | – | 0 |

19 chats in all. By name: `manta` — "Background jobs reconciliation issues", "Account addition verification stuck"; `vcto` — "Quick check-in", "session"; `azcat` — "Mainnet launch script preparation";
`crypto-otc` — "New session"; `manta-agents` — thirteen older conversations of Manta (Nov 27 – Dec 6), all in the lead's own home folder.

These stay in OpenCode and keep their windows; they just have no row. The thirteen of `manta-agents` are still listed on the Conversations page (it lists every session in an agent's home, the lead's included).
The six in project workspaces are reachable only by search (⌘F) and the window list of tmux, until they are used again (a chat used within 24 h shows in Fleet's Ended today).
This is the "other chats of a workspace have no row" design of the decisions page; no "other chats" list was added.

## Gaps and assumptions

- "Newest" chat of a workspace uses the session's own last update read with the session (refreshed when opencode says the session changed, at most every 10 s), not a new read.
- The thread's waiting / in-progress flags reach the sidebar with the role facts (up to a minute late); the row's own running / asking status is live. A thread whose topics could not be read yet adds nothing to the dot.
- The first conversation appears after the first role-fact read (the topics' live check runs once, the same pass as the 60 s sweep's), not at the first list.
