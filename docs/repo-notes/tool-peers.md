# peers tool

Read this on demand: peers.mjs, peers_* tools. Moved out of the root AGENTS.md with the text unchanged.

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
  A directory match gives the peers code the **workspace only** (side chat,
  voice line, subagent): no window is "self", so every window is a peer, and a
  message is signed with the caller's conversation title and offers no reply
  target (`peers_message` reaches windows only).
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
  the normal SSE path. The `peers_*` tool descriptions (no longer a
  `GUIDANCE.md` section) tell every session it may receive such messages.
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

