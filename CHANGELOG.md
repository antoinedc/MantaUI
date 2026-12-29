# Changelog

User-facing changes per release. Each release names the components it ships:
**Server** (`server-v*`), **Desktop** (macOS `mac-v*` + Windows `win-v*`),
**iOS** (`ios-v*`, TestFlight), **Website** (`web-v*`), **Gateway**
(`gateway-v*`). A component not listed in a release did not change.

Desktop and Server share one version number (`package.json`); iOS has its own
(`MARKETING_VERSION` in `mobile/native/project.yml`).

## Unreleased

## 1.7.0 — Server + Desktop · iOS 1.6.0 — 2026-12-29

<!-- highlights
headline: What's new in Manta 1.7.0
items:
  - title: Your own servers
    icon: zap
    text: Add servers you own and Manta runs suitable tasks there, with the same tools, skills and files.
    action: settings:servers
  - title: Keep writing during a handoff
    icon: message-square
    text: Messages you send while a chat moves to a fresh session wait, then run in order.
  - title: Mockups you can explore
    icon: sparkles
    text: Pan and zoom designs side by side, and notes you leave reopen the screen you wrote them on.
-->

Ships: Server `server-v1.7.0`, Desktop `mac-v1.7.0` / `win-v1.7.0`, iOS
`ios-v1.6.0`, Website `web-v1.7.0` (publishes the server update manifest and
website changes). Gateway unchanged.

### Before you update
- **Running work is interrupted.** The update restarts the server. Update when nothing important is running.
- **Some older secrets must be saved again.** A secret saved from Manta's own chat for one project may no longer reach that project. If a task says it can't use one, save it again in that project's chat.
- **Update the server along with the app.** The new Servers page and the handoff queue need both.

### Your own servers and Freestyle
- **Add your own servers.** Settings → Servers gives you a one-time command to run on a server; suitable tasks then run there. Removing a server warns you about running tasks and unsaved work.
- **See and limit usage.** The same page shows what Freestyle machines cost and where their time goes, and lets you set how many tasks run at once, dollars a day and machines at once.
- **Tasks work the same everywhere.** On another machine a task has the same instructions, skills, commands, attached files and secrets as on your server, limited to its own project's secrets and the shared ones.
- **Fewer lost tasks.** Machines get longer to start, a task short of memory goes on, and commits on a rewritten branch come back.

### Chats
- **Keep writing during a handoff** on desktop and iPhone. A full chat now hands off by itself before it is compacted, when automatic handoff is on.
- **A quieter progress line.** While the agent works you see one word and the token count; open it for the time, commands and failures.
- **The project opens on the chat you last wrote in.**
- **`@` only calls an agent at the start of a message.** Anywhere else it is plain text.
- **Your typed answer is sent alone** when a question allows one choice.
- **Fewer notifications.** Manta decides what is worth a push. Unanswered questions, reminders and problems that stop Manta still reach you.

### Pages and mockups
- Mockups with several designs open on a canvas you can pan, zoom and show full size.
- Notes on a page are kept on your server, and a note reopens the screen it was made on.
- A link that can't open says why.

### Agents and routines
- Choose an agent's model with the same picker as in chat, with a default effort and fast mode.
- Tasks can search and read your shared knowledge.
- Routines run even when their project has no open chat, and repeated failures show as one unread item.

### iOS
- **Pages open inside the app**, with their earlier versions.
- **Project pages** show what is waiting, next and earlier, and each task opens with its details and actions.
- **Browse a project's files**, preview them and share them.
- **Files, pages and routines** made in a chat show as cards under the reply.
- Images from outside addresses are no longer loaded in messages and files.

### Server
- Conversations idle for two weeks are stored compressed. Nothing is deleted; they open and search as before, sometimes a few seconds later.
- One command that runs out of memory no longer stops all other work.
- Several slow look-ups no longer freeze the server.

### Security
- Project secrets stay within their project, also in Manta's own chats.
- The check that stops agents from publishing CI configuration changes can no longer be bypassed with rewritten git history.

## 1.6.1 — Server — 2026-12-26

Ships: `server-v1.6.1`, `web-v1.6.1`. Desktop, iOS and gateway unchanged.

### Server
- **Security: names and folders are kept exactly as written.** A chat, project or folder name with certain `#` codes could make the server run a command. Update your server.

## 1.6.0 — Server + Desktop · iOS 1.5.0 — 2026-12-25

<!-- highlights
headline: What's new in Manta 1.6.0
items:
  - title: Agent team
    icon: sparkles
    text: Manta leads your chats and hands work to specialist agents such as Dev and the Architect.
  - title: New home
    icon: folder
    text: See what needs you, what is ready and what each project is doing, without opening chats.
  - title: Task recovery
    icon: refresh-cw
    text: A failed task is retried safely; if Manta can't fix it, it asks you one question.
-->

Ships: Server `server-v1.6.0`, Desktop `mac-v1.6.0` / `win-v1.6.0`, iOS
`ios-v1.5.0`, Website `web-v1.6.0` (publishes the server update manifest and
website changes). Gateway unchanged.

### Before you update
- **Running work is interrupted.** The update restarts the server and OpenCode. Update when nothing important is running.
- **Terminal mode is gone.** Terminals that are still running can only be reached over SSH.
- **The On-call CTO is removed, and its data is deleted** from your server, including files uploaded to its conversation.
- **Agents can't use `sudo` directly any more** on Linux servers.
- **Update the server along with the app.** The new desktop app needs an updated server.

### Server + Desktop + iOS
- Terminals and AI CLI modes (Claude Code in a terminal, and the like) are gone from Manta. Terminals that were already running were left alone: connect to your server over SSH and run `tmux attach` to reach them. Closing a project now says when it includes such terminals.

### Your agent team
- **Manta leads every chat.** It does small, safe changes itself and hands bigger work to specialists: Dev writes code, and the Architect designs new agents and suggests changes to your team, which you approve. Type `@` in the message box to hand a message to a specific agent.
- **You set how much they do on their own.** Settings → Sessions has Cautious, Balanced and Autonomous modes, plus Auto, Tell me, Ask or Never per kind of action. Ask and Never also hold in the chats Manta leads.
- **Choose per task.** A handed-off task keeps the agent's model unless you name another one or a reasoning effort.
- **More work at once.** Up to ten background tasks can run; when the server is full, new ones wait in line instead of being refused. A chat can list, steer and stop the tasks it started.
- **Projects stay separate.** A project's chat changes only its own project, and merges go through Manta and follow your merge setting.
- **The team learns.** Agents pick up preferences from your corrections, and a weekly check-up suggests improvements.
- **Research with sources.** Agents search before deciding, and share what they find in a research library. Choose their sources in Settings → Research sources.
- **Folders without git** work as projects too.

### A new home for your work
- **Home** shows what needs you, what is ready for you, and one card per project. The sidebar is now Home, Manta, your projects, Team, Routines and Settings.
- **Project pages** have Overview, Conversation, Artifacts, Sessions and File explorer. Overview shows the project's status, what needs you and recent activity, and takes new instructions.
- **Needs you** lets you answer or dismiss questions where you see them. Questions that no longer matter clear themselves.
- **Ready and Artifacts** collect the files, pages, reports and pull requests agents made for you.
- **Pages open inside Manta.** Pin notes on a page and send them back, look at earlier versions, or share a link. HTML in chats is sized to its content.
- **Routines** have their own report pages and settings. A check that has nothing to tell you stays quiet.
- **One conversation after a handoff.** On iPhone and desktop, a chat that was handed off now stays one conversation, earlier messages included.
- **Fewer, more useful notifications.** You are pinged for a decision, finished work or a failure, no longer for every finished session.

### Failed and interrupted work
- **Failed tasks recover or ask.** Manta tries to get a failed task or routine going again. It doesn't repeat something that may already have been sent, and when it can't fix the problem it asks you, with choices such as another connected account.
- **Restarts no longer quietly lose work.** Tasks and routines cut off by a restart carry on, pending questions are kept, and finished tasks' results are delivered.

### Desktop
- A new window design, with a side panel for any task that you can expand.
- Long messages you sent are folded, with Show more and Show less.
- Attach any file of any size. Large files are uploaded in pieces and stay on your server; they are deleted after 30 days unused, or with their chat.
- Before **Create PR** pushes your work, Manta checks it for secrets and warns you; you can push anyway.
- Projects reopen on the tab you left, and the new **+** screen starts work in an existing project or sets up a new one.

### iOS
- **A new home.** What needs you, what is ready and your projects, with question cards you answer directly.
- **Answer from the notification.** Reply to a question from its alert, see the number waiting on the app icon, and get time-sensitive alerts when work is stopped on you.
- **Better voice messages.** They send themselves, you can fix or stop what was heard, and a recording survives a phone call or a failed upload.
- **Retry is safe.** Retrying a message that had already arrived no longer sends it twice.
- Attach large files, see failed tasks being recovered, and get grouped background updates.
- Manta's own chat can't be deleted by mistake; Clear starts a fresh one.

### Server
- With `NoNewPrivileges=yes`, the opencode service blocks direct `sudo` by agents. Agents may still gain root through other services.

### Tasks on your own Freestyle account
- **Optional.** Save your Freestyle API key in Settings → Secrets as a shared secret named `MANTA_FREESTYLE_KEY`, and new agent tasks can run on machines in your account. The limits start at 5 machines and $5 a day. Some tasks still run on your server, and all of them do if machines can't reach it at a public address (for example a Tailscale-only server or a Mac). Use a Freestyle account made only for Manta: agents on your server can read the key.

### Speed and reliability
- Home, projects, chats and Settings open much faster, especially on a busy or long-used server, and a server that hangs restarts itself.
- The server cleans up after itself: finished tasks' worktrees, temporary files and unused project folders. A large history file is compacted at night when nothing is running.
- If an update fails, you see why and can press Retry.
- OpenCode is updated to 2.6.7, and Claude Code now updates itself in the background.

### Accounts and usage
- Connect an **OpenCode Go** subscription alongside Anthropic, OpenAI and Kimi.
- Claude sign-ins are renewed before they expire, an account that hit its limit is left alone until it resets, and Codex account switching also works for live connections.
- Claude conversations keep their prompt cache for an hour by default, so returning after a break costs less of your plan.

### Security
- When an agent publishes a branch through Manta, the push is refused if it contains a secret or changes CI configuration.
- Manta's GitHub sign-in is no longer stored as a shared secret that every agent can read.
- Creating a pairing code now requires your server's own token.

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
