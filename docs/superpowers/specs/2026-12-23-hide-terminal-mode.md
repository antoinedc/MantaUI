# Hide terminal mode — spec

Status: ready for @dev, checked by @reviewer. No design round needed: the change removes controls and adds two pieces of text.
Tracker: #353. Related: #260 (the glibc breakage), #2130 (its fix, on main), #251 (release checks).
User decisions it implements (2026-12-22): hide now, remove the code later as separate work; keep the glibc check; no release only for #260
(see Q1: that last one rested on a fact that turned out wrong).
Checked against main `49d1df9f`.

## 1. Problem

**Story.** A user on Ubuntu 24.04 switches a conversation to "Terminal" and gets an error: the published 1.5.0 server can't start a terminal
on x64 Ubuntu 22.04/24.04 or Debian 12/13 (measured in #260). The user has decided that terminals are not worth maintaining: Manta is a chat
client, and anyone who needs a shell has SSH.

**Who has it.** Anyone who opens a terminal or an AI CLI from the desktop app, the web client or the iPhone app.

**What the request didn't account for: signing in to Claude uses the same part.** First setup, adding or renewing a Claude account, and
installing the Claude CLI all start a hidden terminal on the server, on desktop and iOS. So:
- hiding terminals does **not** fix #260 for sign-in. By the code, 1.5.0 can't sign in to Claude on those systems either (not reproduced);
- the terminal part of the server can't simply be deleted later (§8).

**How we'll know it worked.** In the released desktop, web and iOS apps, no action leads to a terminal or an AI CLI.
**Must not get worse:** Claude sign-in works on desktop and iOS, and nothing running in a user's terminal is stopped by the update.

## 2. Appetite

Small: two PRs, one for desktop, web and server, one for iOS. It rules out:
- deleting terminal code, packages or server routes;
- a replacement (read-only terminal view, "open in my terminal app" button, SSH helper);
- a setting to bring terminals back;
- converting old terminal windows into conversations.

## 3. Scope

**In**
- Remove every way into a terminal or AI CLI (list in §5).
- Decide what happens to windows with no conversation: terminals opened from Manta, and tmux windows the user made outside it.
- Keep Claude sign-in and CLI installation exactly as they are.

**Out**
- Code removal: separate follow-up, #476 (§8).
- Website and README claims about terminals: #477, to go live with the release.
- The glibc check and the x64 build pin from #2130: they stay. They now protect sign-in.

**Accepted limits**

| Case | What happens | Why it's acceptable |
|---|---|---|
| App not updated yet | Terminals still show and work as today | The server keeps serving older apps; it ends with the app update |
| A terminal still running on the server | Not listed; reachable over SSH with tmux; ends when its project is closed | Stopping it could lose work |
| An AI CLI open inside a conversation when the app updates | No longer reachable from Manta; it ends at the next server restart | A server update already ends it today |
| "Show what's happening on the server" during sign-in still shows terminal output | Unchanged | It is part of sign-in, not terminal mode |

## 4. Windows with no conversation: the decision

Today such a window always opens as a terminal. There are three kinds: terminals opened from Manta, windows the user made in tmux, and
Manta's own placeholder window in its agents workspace. On the dev box, 4 of 41 windows have no conversation; one is the placeholder and one
has an `aws` command running.

| Option | Result |
|---|---|
| **A. Stop showing them, leave them running (chosen)** | Nothing is lost, and SSH still reaches them |
| B. Convert to a conversation | A chat would sit on top of a running program nobody can see; closing the chat would kill the program |
| C. Close them with a message | An app update would kill the user's running programs. It can't be undone |

If one is still reached by an unforeseen route, the app shows a message instead of a terminal (US-2).

## 5. User stories and acceptance criteria

"Window with no conversation" = a tmux window that carries no conversation id.

### US-1 (P1) — There is no way into a terminal
**Desktop and web.** Given the updated app, when the user looks in each place below, then the entry is gone, not disabled:
- AC-1.1 the terminal button in the title bar;
- AC-1.2 the whole "Mode" section of the session menu, including the AI CLI entries and its separator;
- AC-1.3 "New terminal" and the "Terminals" group in a project's Sessions tab;
- AC-1.4 the "Terminal" button in an agent's session view;
- AC-1.5 "CLI launch options" in Settings, which only affected AI CLIs opened this way. The saved values are kept.

**iOS.**
- AC-1.6 the Chat / Terminal / AI CLI rows are gone from the conversation's overflow menu. The older "Open terminal" row must **not** appear in
  their place: today's code shows it whenever the mode rows are absent;
- AC-1.7 "Open as" is gone from the new-session sheet, every new session is a conversation, and the first message is always available;
- AC-1.8 "CLI launch options" is gone from Settings.

**Both.**
- AC-1.9 Given a conversation last left in Terminal or an AI CLI, when it is opened, then its chat shows. There is no error, and no wait for the
  server to say which CLIs are installed.
- AC-1.10 No terminal is started on the server by any of the above.

### US-2 (P1) — Windows with no conversation are left alone and out of the way
- AC-2.1 Given a workspace with two chats and one such window, then ⌘K, ⌘1–9, ⌥⌘↑/↓, the Sessions tab and the iOS session list show or visit the
  two chats only. ⌘1–9 numbers skip the hidden window.
- AC-2.2 Given the last-used or tmux-active window has no conversation, when the app starts, or when the open chat is closed, then the app
  selects a chat in the same workspace. With none there, desktop shows Home and iOS shows its session list.
- AC-2.3 Given a project whose workspace holds only such windows, when the user opens its Conversation tab, then the server opens or creates the
  project's conversation (as today), and the existing windows are untouched.
- AC-2.4 On iOS, a workspace with only such windows is not listed.
- AC-2.5 Given such a window is reached anyway, then the main area (desktop) or screen (iOS) shows: **"Manta no longer opens terminals. This one is
  still running on your server. To use it, connect over SSH and run:"** followed by the attach command for that window, as selectable text. No
  terminal starts. On a narrow layout the menu button stays available.
- AC-2.6 Given a conversation that was just created and whose id has not arrived yet, then the normal loading state shows, never the message
  of AC-2.5.
- AC-2.7 When a server or app updates, then no such window is closed, renamed, converted or typed into.
- AC-2.8 Given a project with two such windows, when the user chooses Close project, then the existing confirmation adds: **"This includes 2 terminals
  that Manta no longer shows."** ("1 terminal" for one). The user can still cancel. Without this, closing could silently stop hidden programs.
  Manta's own placeholder window is not counted.

### US-3 (P1) — Claude sign-in still works
- AC-3.1 On desktop and iOS: first sign-in, adding an account and renewing one each show the link, accept the code and finish.
- AC-3.2 With no Claude CLI on the server, it installs and continues to sign-in, as today.
- AC-3.3 On desktop, "Show what's happening on the server" still shows live output.
- AC-3.4 A server package built from the branch starts the sign-in on x64 Ubuntu 24.04 and shows the link.
- AC-3.5 The iOS advice that says "open a terminal session and run "claude auth login"" now says "connect to the server over SSH and run
  "claude auth login"".

### US-4 (P2) — Older apps keep working
- AC-4.1 Given an app from before this change and an updated server, then opening a terminal, an AI CLI or a new terminal window works as before.

## 6. Requirements

- FR-001 Hiding is decided in the apps. One shared rule per app says whether a window can be opened, so lists, shortcuts and start-up can't disagree.
- FR-002 The server keeps these unchanged: the `/pty` socket, the `pty:*` and `launchers:*` calls, `tmux:new-window` with `chatMode: false`, and the
  window list, which still includes windows with no conversation. Older apps use them.
- FR-003 The only server change is the sentence of AC-2.8 in the close confirmation. No new route, no new error body.
- FR-004 Saved per-conversation modes are ignored, not erased. The later code removal cleans them up.
- FR-005 No new control, setting or confirmation step is added.
- FR-006 The change arrives with normal updates: the web client with the server, desktop and iOS with theirs. No manual step.
- FR-007 The changelog entry says terminals and AI CLI modes are gone, that running ones were left alone, and how to reach them over SSH.

**Existing parts touched.** Desktop: `App.tsx`, `SessionHeader.tsx`, `work/SessionsTab.tsx`, `work/AgentSessionView.tsx`, `Settings.tsx`, window
selection and the flat window list in `store.ts`, saved-mode reading in `chatShared.tsx`. Server: `sessionClose.mjs`. iOS: `ChatOverflowSheet`,
`SessionCreateSheet`, `SessionListView` and its store, `SessionModeLogic`, `SettingsCustomRows`, `AccountsSignInModels`. The sign-in components
(`ConnectProvider.tsx`, `Terminal.tsx`, `pty.mjs`, the two hidden launchers) must not change.

**Libraries considered.** None needed: this removes entry points and adds text. `node-pty` and `xterm.js` stay because sign-in uses them.
**Web platform guidance.** No guide applies: no new interactive element is added. The message uses the app's existing empty-state style.

## 7. Risks

1. **Sign-in gets broken by treating it as terminal mode.** US-3 is a release gate, checked on a real x64 Ubuntu 24.04 server.
2. **A missed route still opens a terminal.** Start-up, the fallback after closing a chat, and the iOS "Open terminal" row are the likely ones. AC-1.6, 2.2
   and 2.5 cover them.
3. **The release check that opens a terminal gets dropped because "terminals are retired".** #251 records a decision to skip it. It is the only automatic
   sign that Claude sign-in can start, so it should stay.

## 8. Later: removing the code (#476, needs its own check)

- **Can go in the apps:** the desktop terminal layer and its bar, session modes, the Claude Code launcher, the iOS terminal screen and its bundled xterm.js.
- **Can go on the server, last:** the `/pty` socket, attaching to a tmux window, plain shells, `launchers:*`. Only once apps from before this change are no
  longer supported.
- **Can't go until sign-in has another way to run:** the server's terminal module, `node-pty`, the two sign-in launchers and the glibc check. Whether
  `claude auth login` works without a terminal is unknown; the CLI isn't on the dev box, so it wasn't tested.
- **Stays:** tmux itself. Every conversation has a tmux window.

## 9. Open questions

- **Q1 (doesn't block the build; the user decides).** Hiding doesn't fix Claude sign-in on x64 Ubuntu 22.04/24.04 and Debian 12/13. Should the
  server release carrying #2130 go out soon? *Recommendation: yes, as soon as release blocker #335 is merged, without waiting for this work, and
  keep the terminal check in #251.*
- **Q2 (not blocking).** The user suggested converting or closing windows with no conversation. This spec leaves them running and hidden, because both
  alternatives can end a running program (§4). *Recommendation: keep A.*

**Assumptions.** "Terminal mode" includes the AI CLI modes (Claude Code in a terminal), since the user named "any Terminal launcher". iOS is included
because it has the same entries and the same breakage; the user's note only named the desktop file.

## 10. Hand-off

**Goal:** nobody can enter a terminal or AI CLI from Manta; Claude sign-in and running programs are unaffected.
**Must keep:** sign-in components and server terminal calls unchanged (FR-002, US-3); saved values and modes not erased; no new controls.
**Done when:** AC-1.1 to 4.1 pass. Accepted limits in §3 are settled, not findings.
**How to check:**
- Unit tests: window filtering, start-up selection and fallback, saved modes, close sentence (0, 1 and 2 terminals), iOS overflow and create sheet.
- Update the existing tests and the `wm-sessions` visual check, which expect a terminal group and view.
- On a remote VM, never on the dev box: typecheck, full test suite, and AC-3.4 with a server package on x64 Ubuntu 24.04.
- By hand: a full Claude sign-in on desktop and iOS; an older app against the new server (AC-4.1).
