# Work modes, round 9: what was left before a build plan

Date: 2026-12-18 · Status: **proposal, design only** · Follows round 8 (`2026-12-18-work-modes-round-8.md`)
Mockup: **`docs/superpowers/specs/work-modes/r9/app.html`**: round 7's file plus this round, one file with hash routing.

New routes:
- `#sessions` (detailed), `#session` (an agent session), `#term` (a terminal);
- `#routines` (Schedules, rebuilt) and `#schedule` (one schedule);
- `#notify` (notification study).

The mock bar's **State** select switches Home, the project page, Artifacts and the task panel between Live / Loading / Error / Empty. At widths under 760 px the app switches to the narrow layout.

## 1. Project Sessions tab

- **Contents:** the project's chats, agent sessions and terminals, which leave the sidebar. They are grouped into three cards:
  - **Conversations:** the project conversation, marked "Main", and chats you started;
  - **Agent sessions:** running ones first, with the breathing logo, task title, "dev with Sonnet 5.5 · running for 28 min" and a step tag (Build, Review). Finished ones fold under "23 finished since 21:40".
  - **Terminals:** shell and folder.

  **New chat** and **New terminal** sit in the header.
- **An agent session opens as a read-only view.**
  - Header: state, agent, model, elapsed time, branch.
  - Body: Manta's brief, then the steps as the same readable list used in conversations, with the live step breathing.
  - Top bar: **Task #210** (opens the task panel), **Terminal**, **Stop**.
  - At the bottom, a single input, "Tell Manta about #210…", sends to the project conversation. There is no direct chat with the agent (round 7). Manta passes the message to the agent at its next step.
- **A terminal** opens from New terminal, a terminal row, or Terminal in a session. It's today's xterm, full height, with **Chat** (back to the conversation) and **Close**.
- **Chats you started** open like the Conversation tab.

## 2. Schedules

- **Delivery:**
  - a run's **report** becomes a **Report artifact** of its project: Ready for you, the Artifacts tab, one ping;
  - a run's **question** goes to **Needs you** like any decision;
  - **nothing to report** stays on the Schedules page only: no ping, no badge;
  - a **failure** is red on its row and in the sidebar count, with a ping only if nothing picks it up within 10 minutes (§3).
- **Badges:** Schedules keeps one count, **failed runs nobody has picked up** (red; 3 today). Today's "needs you" and "unread" badges on Routines move to Needs you and Ready for you.
- **List:** grouped by project in one card per project, with filters for Project and Last run (Report ready / Failed / Nothing to report). Each row shows:
  - the last-run state as the status logo;
  - the name and cadence in words ("Every Monday at 9:00 · next Mon 21 Dec 9:00");
  - the last outcome in one phrase.
- **A schedule's page:**
  - Active switch, **Change it…** (opens Manta prefilled "Change the schedule … to ") and **Run now**;
  - the runs, newest first, each with its outcome and summary;
  - a reminder of what a run can produce.

  Creating and changing a schedule goes through Manta, as today.
- **Data:** real routines from the box on 18 Dec.

## 3. Notification rules and wording

**Only three things ping. Nothing else does.** The existing router picks the device (desktop when you're active there, phone when away, escalation as today). It never pings while you're looking at that project.

| Event | When | Wording (title · body) |
|---|---|---|
| A decision needs you | One per question. Several in one project within 2 min → one ping. | **Envie needs you** · the question text<br>Several: **Envie · 2 decisions need you** |
| An artifact you asked for is ready | At most one per request. Several from one request within 5 min → one ping. Only artifacts tied to a request you made (round 7). | **Ready: TestFlight notes** · Envie · text to paste<br>Several: **Ready: 6 files for Instagram templates** |
| A failure nobody is handling | Only if, 10 min after it, nothing retried it, asked about it, or picked it up (the "Failed" rule of round 6). | **Ronda: a check failed** · Follow-up PR fix live check didn't finish. Nobody has picked it up. |
| Everything else | No ping | Turns finishing, tasks starting or ending, "nothing to report", Manta's replies |

- **In-app toast:** when the app is open on another screen, a toast replaces the OS banner.
  - Top right, at most 3 stacked, each with one action (Answer / Copy / Open) and ×.
  - Artifact and failure toasts close after 8 s. Decision toasts stay until closed.
- **Removed:** today's "session done" pings (**Changed**; open question 2).

## 4. Empty, loading and error states

| Surface | Empty | Loading | Error |
|---|---|---|---|
| Home | Needs you and Ready sections are absent; project cards remain. No projects at all: today's "Start something new" screen | The circling Manta loader under the title, only after 300 ms, never longer than the read | One line: "Couldn't load your projects. **Retry**" |
| Project page | Pill **Quiet**, "Nothing is running or waiting.", no Needs you, Ready or Activity sections; the instruct box stays | Loader under the title | "Couldn't load Envie. **Retry**", with the title kept |
| Artifacts (tab and global) | The filters and list are absent; only the heading and its one-line description | Loader | "Couldn't load artifacts. **Retry**" |
| Task panel | — (a task always has itself) | Loader inside the panel | "Couldn't load this task's history. **Retry**" |

- No "nothing here" lines anywhere.
- Retry shows the loader, then the content.

## 5. Narrow and mobile-web layouts (≤ 760 px)

- **Navigation:** the sidebar becomes a drawer behind a ≡ button in the top bar. Breadcrumbs collapse to the project name, and project tabs scroll sideways.
- **Home:** one column. Decision cards keep full-width options, and project cards stack.
- **Project page:**
  - Activity drops the Earlier / Now / Next label column; the rail and logos stay, and the section headers carry the meaning.
  - Rows keep time and model on the right in small text.
  - Artifact actions move under the title.
  - The instruct box is pinned to the bottom.

## 6. iOS app: direction (proposal, no mockups)

Today (`mobile/native/`, about 21k lines of SwiftUI):
- the root is **one session list grouped by project** (`SessionListView`) with a "needs you" state per session;
- a chat screen with the composer;
- an Activity sheet for tool runs, a Review screen, a background-jobs sheet, Search, a terminal and Settings;
- one navigation stack, with no tabs.

Proposed:

1. **Root becomes Home.** Needs you, Ready for you, and one row per project (status logo, sentence, counts). The session list leaves the root and becomes the project's **Sessions** screen.
2. **A project is a pushed screen with a segmented control:** Overview (status, Needs you, Ready, Activity with the rail) · Conversation (today's `ChatScreen`, bare) · Artifacts · Sessions. The file explorer is not on the phone.
3. **Needs you:** the same decision card, native. Options are a list with a checkmark, "Something else" opens a text field, the primary button sits at the bottom, and Context is a sheet. The push notification opens the card directly.
4. **Artifacts:**
   - one action per row (Copy uses the system pasteboard; Open goes to Safari; Download goes to the share sheet / Files);
   - Context is a sheet;
   - a global Artifacts screen under a "More" menu, with the Manta chat, Team, Schedules and Settings.
5. **Reuse:**
   - the Activity sheet becomes the "N steps" disclosure;
   - `RunningIndicator` becomes the breathing logo;
   - `MantaLoader` stays for screen loads;
   - the background-jobs sheet is replaced by the project's Activity.
6. **Order of work:** Home and project Overview first (the read path), then decision cards with push, then Artifacts, then Sessions.

## 7. Left after this round

The build plan:
- phases from round 1 updated for rounds 2–9;
- the backend reads named in rounds 4–9: activity merge, artifact record and reads, status rule, notification rules;
- which of today's screens are deleted, and in what order.

## Open questions

1. **Agent sessions:** keep **Stop** on the session view (exists today as stopping a background job), or route stopping through Manta as well?
2. **"Session done" pings:** remove them entirely (recommended, per the rule), or keep them for the founder's own chats when away?
3. **iOS:** push Home and project Overview as the first iOS release, while the desktop work is being built?

## Modern Web Guidance

Guides retrieved with telemetry off: `persistent-toast-notifications`, `navigation-drawer`.
- **Toasts (build):** each toast is `popover="manual"` in a container with `role="region" aria-label="Notifications"`. Its Close button can be focused but doesn't steal focus. When a toast closes, focus moves to the next toast. Toasts are held while a modal dialog is open. The mockup draws the region and the Close buttons only.
- **Drawer (build):** use a `<dialog>` opened with `showModal()` when the sidebar is only ever a drawer. Under 760 px it is only ever a drawer, so use the dialog there. Escape, tapping outside and the close button dismiss it. The mockup uses a fixed panel, with Escape and a link tap to close it.
- **Popover** is Baseline Newly available (since 2025-01). The Electron Chromium supports it, so it needs no fallback.
- **Reduced motion:** the breathing logo, the toast entry and the terminal cursor stop under `prefers-reduced-motion`.
- Screens checked in headless Chrome, light and dark, at 1300 px and 390 px.
