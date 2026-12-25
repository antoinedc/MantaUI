# Changelog

User-facing changes per release. Each release names the components it ships:
**Server** (`server-v*`), **Desktop** (macOS `mac-v*` + Windows `win-v*`),
**iOS** (`ios-v*`, TestFlight), **Website** (`web-v*`), **Gateway**
(`gateway-v*`). A component not listed in a release did not change.

Desktop and Server share one version number (`package.json`); iOS has its own
(`MARKETING_VERSION` in `mobile/native/project.yml`).

## Unreleased

### Server + Desktop + iOS
- Terminals and AI CLI modes (Claude Code in a terminal, and the like) are gone from Manta. Terminals that were already running were left alone: connect to your server over SSH and run `tmux attach` to reach them. Closing a project now says when it includes such terminals.

### Server
- With `NoNewPrivileges=yes`, the opencode service blocks direct `sudo` by agents. Agents may still gain root through other services.

## 1.5.0 — Server + Desktop · iOS 1.4.0 — 2026-11-19

<!-- highlights
headline: What's new in Manta 1.5.0
items:
  - title: Shared knowledge
    icon: sparkles
    text: Sessions share wikis, past-session search and learned skills, curated for you in the background.
  - title: Live job progress
    icon: gauge
    text: Background jobs show live progress and keep running while they work, with no 30-minute cutoff.
  - title: Clear usage resets
    icon: refresh-cw
    text: The usage popover shows every account's 5-hour and weekly resets in one table.
-->

Ships: Server `server-v1.5.0`, Desktop `mac-v1.5.0` / `win-v1.5.0`, iOS
`ios-v1.4.0`, Website `web-v1.5.0` (publishes the server update manifest only).
Gateway unchanged.

### Shared knowledge
- **Sessions learn from each other.** A shared knowledge base of wikis (how-tos,
  decisions, gotchas, your preferences), search over past sessions, short
  briefings for new sessions, and skills learned from work that went well. A
  background curator reviews new notes, and every change can be undone from
  its own Settings section.

### Background work
- **Jobs run while they work.** Background jobs no longer stop after a fixed
  30 minutes. They stop after 4 hours, or after 15 minutes with no progress,
  and can be given more time.
- **Standard progress.** A job shows its current step, checklist and
  milestones as it goes, and says "needs a decision" when it is stuck on one.
- **One budget for background work.** Knowledge and the CTO share one budget
  that respects your plan's quota, set in its own Settings section, with plain
  messages when work is paused and a way to run it anyway.
- **Routines: one up-to-date report.** Unread reports from a routine are folded
  into the newest run's report instead of piling up.
- **Results after a handoff.** Results of background work started before a
  handoff now reach the new session; subagents no longer hand off, and viewer
  windows close once their session is finished.

### Usage
- **Clear resets for every account.** The usage popover is one compact table of
  every Claude account with its 5-hour and weekly resets (countdown, with the
  exact date on hover), plus model-specific weekly limits as their own column.

### Accounts and sign-in
- **Claude accounts switch faster and more safely.** Requests pick an account
  instantly, never fall back to the wrong login, and are resent once on another
  account when a login is refused.
- **Codex sign-in works again** on OpenCode 2.0.30: Manta uses the device-code
  sign-in and waits for it to complete.

### Upgrade
- **The OpenCode upgrade no longer gets stuck on a Claude account problem.** An
  expired sign-in or usage limit during the final check no longer stops the
  upgrade: it finishes and a notification explains the problem in plain words.
  Servers stuck on this screen finish by themselves after updating.

### iOS
- **Steadier and lighter on battery.** Fixes a crash on the upgrade notice,
  receives only the updates for the conversation on screen, and keeps session
  status in sync after reconnects.
- **Background job progress**, with a detail sheet.

### Server
- Session status is re-checked regularly, so a missed update can no longer leave
  a stuck "running" or "waiting" badge.

## 1.4.0 — Server + Desktop · iOS 1.3.0 — 2026-11-06

<!-- highlights
headline: Background work stays where it belongs
items:
  - title: Session tree
    icon: git-branch
    text: Subagents and background jobs stay nested under the conversation that started them, window or not.
-->

Ships: Server `server-v1.4.0`, Desktop `mac-v1.4.0` / `win-v1.4.0`, iOS
`ios-v1.3.0`, Website `web-v1.4.0` (publishes the server update manifest only).
Gateway unchanged.

### Sessions in the sidebar
- **Background work stays nested.** Subagents and background jobs now sit under
  the conversation that started them, at any depth, and no longer jump to the
  top level when a subagent finishes a turn. A finished one stays visible for a
  moment before it goes.
- **Rows without a window.** A running subagent or background job shows as a
  row even when it has no window; clicking it opens one.
- **Orchestrators can nest what they drive.** A conversation that drives other
  sessions through opencode's API can nest them under itself with the new
  `session_link` tool (and undo it with `session_unlink`). Sessions that aren't
  linked show at the top level.
- **Fewer stray windows.** Subagents no longer get temporary windows, and the
  server only closes windows it opened for a job — never one you opened.

### Desktop
- **What's new after an update.** A short window shows what changed in the
  release you just got.
- **Transcript file links** open the file directly, without opening the tree.

### iOS
- **Top-level rows without a window** show in the session list; tapping one
  opens it.

### Server
- Notifications from a session without a window are titled with the
  conversation it belongs to.

## 1.3.0 — Server + Desktop — 2026-11-03

Ships: Server `server-v1.3.0`, Desktop `mac-v1.3.0` / `win-v1.3.0`, Website
`web-v1.3.0` (publishes the server update manifest only). iOS and Gateway
unchanged.

### File explorer (Desktop)
- **Built-in file explorer.** Open a session's files beside the chat in a
  resizable split: a file tree, quick open, and a viewer with syntax
  highlighting, rendered Markdown, images/video/PDF, copy and download. It
  opens with the tree showing and slides in and out.
- **Clickable file paths.** Paths the agent mentions in the transcript, in tool
  cards and in the terminal open straight in the viewer.
- **Files anywhere on the server.** Preview, download and browse are no longer
  limited to the home folder.
- **⌘B toggles the sidebar**, with a button pinned in the session header.
  Window corners are tidied up, and Windows gets themed caption buttons.

### Multiple Claude accounts (Server)
- **Spend the quota that expires first.** New and rebalanced conversations go to
  the account whose weekly allowance resets soonest, so less paid quota lapses
  unused, while the 5-hour window is still packed where that costs nothing.
- **Model-aware limits.** A limit that only applies to some models no longer
  blocks routing to the others, both for account choice and for Auto model
  routing.

### Fixes
- **A sent message shows in one place.** It appears either in the transcript or
  in the pending card, never both, and keeps its attachments while sending.
- **Background jobs cut off by an opencode restart now end** with a result
  instead of looking busy forever.
- **Lighter server.** The status poller no longer spawns a process for every chat
  window every two seconds.

## 1.2.0 — Server + Desktop — 2026-11-01

Ships: Server `server-v1.2.0`, Desktop `mac-v1.2.0` / `win-v1.2.0`, Website
`web-v1.2.0` (publishes the server update manifest only). iOS and Gateway
unchanged.

### Routines
- **Scheduled work in its own fresh session.** A routine runs on a schedule
  (daily report, weekly triage…), each run in a new headless session that never
  clutters the sidebar, and files a short report on the new **Routines** page.
  Each routine keeps notes between runs, can be read-only or work on its own git
  branch, and notifies you per its policy. The AI can create and manage them
  (`routine_*` tools).
- **A routine's page is a run inbox**: runs on the left, the selected run's
  report on the right. Notifications open the run directly.
- **Follow up** on any run turns it into an ordinary sidebar session with its
  transcript intact.
- Follow-ups in a chat (the ⏰ card) and routines convert into each other; the ⏰
  card now also lists jobs that moved to a handed-off successor session.

### Long conversations
- **Cheaper handoffs when the cache has gone cold.** If a conversation's prompt
  cache has expired, the handoff summary is written from a condensed transcript
  by a cheap model instead of re-reading the whole history at full price. The
  handoff card names the writer and offers **Rewrite**.
- **Summary model setting.** Pick which model writes handoff summaries, session
  titles and other one-shot text; it is chosen from all connected models.

### Desktop
- **Catching up on return.** Coming back to a session that moved while hidden
  fetches it at once and shows a "Catching up…" pill; a message sent meanwhile
  (typed or by voice) is held and sent once the transcript is current. Failures
  show with Retry.
- Menus opened inside a dialog now sit above it; breadcrumb links are clickable
  on macOS.

## 1.1.0 — Server + Desktop · iOS 1.2.0 — 2026-10-29

Ships: Server `server-v1.1.0`, Desktop `mac-v1.1.0` / `win-v1.1.0`, iOS
`ios-v1.2.0`, Website `web-v1.1.0` (publishes the server update manifest only).
Gateway unchanged.

### Talking to a running agent
- **Send while the agent works.** A message sent mid-turn now reaches the
  running agent at its next step instead of interrupting it. **⌥Enter** sends
  "after this turn" instead. Desktop and iOS.
- **Pending messages card.** Messages waiting for the agent are listed above the
  composer with **Send now**, **Wait** and **×**; **↑** edits the last one. The
  list lives on the server, so it survives a reload and shows on every device.
- **Background slash commands.** An opencode command or skill can be run in the
  background from the composer; it gets its own card and result in the
  transcript.
- Skills run from the composer as `/<skill>`.

### Long conversations
- **Auto-handoff.** When a conversation grows long, it continues in a fresh
  session with a structured summary (per-session mode: auto / suggest / off).
  The handoff shows as a card in the transcript, an
  unanswered last reply is carried over and asked again first, and previous
  sessions are named.
- Tool-output pruning is on by default (one-time migration), keeping context
  smaller.

### Background jobs
- Jobs run on the OpenCode V2 engine, including the CTO's workers.
- **Another round on a finished job** (`delegate_send`) keeps its context,
  worktree and branch.
- Sessions started outside Manta (scripts, nested subagents) are tracked and
  nested under the session that actually runs them, with a small icon instead
  of a text label.
- Background jobs hand off on their own; Stop and Pause always stop.
- The approval card reports what Start / Not now did, and a pending permission
  prompt can never auto-approve a job.
- A finished job's window closes even when it had no worktree; job cards stay
  where they were added instead of jumping to the tail.

### Desktop
- Every URL in the transcript is clickable, tagged or not; inline code stays
  unstyled.
- Scrolling up while text streams works; auto-follow resumes only at the very
  bottom.
- Secrets card: search next to **+ Add secret**.
- Usage ring: combined seats in automatic mode, and a used-up longer limit makes
  the shorter one count as full.
- **@@** opens agent suggestions; **Reconnect** opens Accounts with a real
  sign-in path.
- Composer hints no longer re-wrap the controls row.

### iOS
- Send while the agent is running, with the pending-messages list.
- Broad parity with desktop (waves A–C): the same session, transcript and
  background-job behaviour, with shared logic moved onto the server.
- Handoff cards.

### Server
- Follows the desktop's timezone.
- Model catalogue is cached, so sessions stop resetting to "Server default"
  (and a catalogue read taken mid-restart is no longer cached as good).
- Updated Manta guidance in `~/.config/opencode/AGENTS.md` is refreshed on
  update while keeping your own edits.
- Stale "usage stopped" entries are cleared.
- Typed OpenCode V2 client throughout; the legacy V1 job path is removed.

## 1.0.0 — 2026-10-23

OpenCode V2 cutover: the server runs a pinned OpenCode V2 and migrates existing
history automatically on update. Earlier releases are recorded only in git tags.
