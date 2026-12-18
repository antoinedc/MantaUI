# Work modes, round 4: refined, with the Manta identity

Date: 2026-12-18 · Status: **proposal, design only** · Follows round 3 (`2026-12-18-work-modes-round-3.md`)
Mockups: `docs/superpowers/specs/work-modes/r4/`, linked first from `work-modes/index.html`:
- `home.html`: card options A and B; states "decisions waiting" and "all clear";
- `project.html`;
- `chat.html`;
- `needs-you.html`: a card study with every state.

> "moving in the right direction. sidebar is nice. I really like the activity section, replay doesnt make as much sense with this view I think. […] it looks very bland it should be more unique […] we have a great manta logo, with a great loading indicator too. use that "theme" to make it more unique while keeping this calm feel."

## 1. What changed

- **Activity.**
  - Replay is removed.
  - Earlier / Now / Next sit in a left label column, with one rail running through all three. The rail is grey through Earlier, turns into the logo's blue gradient through Now, and becomes dashed through Next (not happened yet).
  - Running tasks use the Manta loader as their node and share one tinted band.
  - "Show more" became a **boundary row at the top of Earlier**: "7 earlier since 21:40, including 4 shipped · Show". The hidden events are older, so they belong above. Showing them inserts them in place and nothing below moves. A "Show more" at the bottom would have opened the past in the wrong spot.
  - The range filter (Since you last looked / Today / Last 7 days) stays in the section header.
- **Needs you.** Rebuilt on today's cards (§2).
- **Task panel.** Its buttons are redefined (§3).
- **Home.** One card per project, in two options (§5).
- **Conversation.**
  - The background is darker than message surfaces.
  - Manta's replies sit in white cards with the Manta avatar.
  - Your messages are solid brand-blue bubbles.
  - Status lines are white pills with the loader or a check.
- **Identity.** It comes from the logo and the loader (§6).

## 2. Needs you: how the buttons work

Grounded in what exists: the `QuestionCard` in `Cards.tsx` and the tracker card in `NeedsYou.tsx`.
- Options come from whoever asked, with the "(Recommended)" one preselected and pill-marked.
- There is an optional typed answer.
- The primary button reads `Go with "X"`.
- Dismiss is a ghost button.
- There is a "View item" link.
- After a press, a done row replaces the card.

Round 4 keeps that machinery and changes what you see:

| Part | Behaviour |
|---|---|
| Options | Full-width choice rows (a native radio group). Each says **what happens if you pick it** ("Dev builds it next, about a day…"). |
| Recommended | Preselected, with a green "Recommended" pill. |
| Something else | A row like the others. Selecting it opens a text box, and typing selects it. |
| Primary button | Names the choice: `Go with "Add a Report button"` for the recommendation, `Send "Hide them"` for another option, `Send answer` for a typed one. One press sends; there is no confirm step. |
| Dismiss | Ghost button with the tooltip "Stop asking this question". The line under the buttons says what dismissing leads to. |
| View task | Opens the task's side panel (today's "View item"). |
| After a press | The card locks and the button reads **Sending…** (or Dismissing…). The card is then replaced by one quiet row: "Answer sent · "Add a 'Report reel' button". Dev builds the button next…". The project's Activity gains a "You answered #13" row, and the status pill updates. |
| Send failed | The choice is kept, a red line says "Couldn't send: the box didn't answer", and the button reads **Send again**. |
| Answered elsewhere | "Already settled · answered on your phone at 10:02." |
| Later | **Not added.** Nothing expires, so leaving the card is "later"; a snooze would be one more control to explain. |

## 3. The task panel's buttons (the user's three questions)

- **"Run log" is removed.** It would only have shown the agent's own session, which the next button already opens.
- **"Open conversation" is split into two clear buttons:**
  - **Open dev's session** (the name follows the agent). This exists today: it is the same action as "Open session" on run cards and in Fleet. The app opens, or re-creates, the window of the job's own session and selects it. That session is the agent's full transcript for this run: its steps, tool calls and output, live while it runs. You can read it or message the agent directly.
  - **Show where it started** (**New**). It opens the project's Conversation, scrolled to and highlighted on the message the task came from ("can we also log those measurement in posthog", 09:41). The link exists in the data: the task's request record holds its source message. Scrolling to a message is new.
- **"Move to another task" is removed.** It was meant for re-filing a run that landed under the wrong task. It doesn't exist today, and its need is rare. If it happens, tell Manta in the instruct box; the tracker can already merge one task into another (`mergeInto`).

## 4. How the history is built

**One rule:** the timeline reads records the box already writes, never transcripts.

| Source (exists today) | What it gives the timeline |
|---|---|
| **Tracker item events** (`item_event` in the request store: `created`, `work-started`, `work-ended`, `handler-report`, `held`, `answered`, `state-set`, `code-version`, with time and actor; plus `dispatch` and `item_link` tying runs to tasks) | Almost the whole history of a task: asked, started, each step's start and end with who did it, the report line, questions and answers, done or dropped, shipped versions. It is durable (not pruned). |
| **Delegate jobs** (`delegate-jobs.json`: start, end, status, result, agent, current activity line, session id) | The **Now** rows: who is on it, what they are doing this minute, elapsed time, and the session that "Open dev's session" opens. Records are pruned after about 7 days or 50 finished, so they serve live state only, never the history. |
| **Routine runs** (`routines.json` runs: start, end, status, report) | Scheduled checks in Earlier, and their next run time in Next. |
| **Capability and plugin jobs** (e.g. the iOS build) | "iOS build didn't run / passed" lines. |
| **Request records** (the founder's asks, with their source message ids) | "You asked…", "Became task #210", and the target for "Show where it started". |
| **Manta's questions and your answers** (Needs-you records, item `held` / `answered`) | "You decided…" rows. |
| **The opencode store** (session transcripts) | Not read for the timeline (too large, too slow). Only opened on demand through "Open dev's session". |

**What is new.**
1. One bounded read per project that merges those sources in time order, behind a time budget, as the repo requires for history reads.
2. Once round 1's fix lands (every run names its task), `item_event` *is* the event log, and **no new event table is needed**. The only gap is work outside tasks: routine runs and capability jobs, which the merge reads from their own stores. If those stores turn out to prune too early, a small append-only table would be the fallback (open question 3).
3. **Since you last looked:** a per-project `last_seen_at` kept on the box, so desktop and phone agree. It advances when the project overview has been on screen for about 2 seconds. Earlier opens at that time; the boundary row counts what's older.

## 5. Home: cards per project, two options

Both options:
- are calm, with no red unless something failed;
- give Needs you its own section above, with the same cards;
- put on each project card a status sentence, facts (running, shipped, next) and a blue "2 need you" chip when relevant;
- have an "all clear" state.

- **A · Manta ring** (recommended).
  - A ring around the Manta mark fills with the share of today's tasks that are done, in the logo's gradient.
  - The loader's two arcs turn inside it **only while something runs**.
  - A quiet project shows a grey mark and an empty track.
  - Needs-you is a small blue count on the ring.
  - It reads at a glance and is unmistakably Manta.
- **B · 24-hour strip.**
  - 24 small bars of finished tasks per hour; the current hour is in the brand gradient.
  - A small loader with "5 running" when work runs.
  - It shows rhythm better (a busy night, a quiet project), but it is a chart to read, and the bars in the mockup are illustrative.

## 6. Identity choices (calm, but Manta)

The impeccable launcher can't run here (permission denied), so I followed its reference files (`mode-operate.md`, `craft-floor.md`) directly. Operate surfaces take type, palette, density and one signature move from the brand. The layout and controls stay standard.

- **Palette from the logo.**
  - Accent `#1764D8` (the logo's deep blue, AA on white), with a cyan-to-blue gradient `#3FD2FF → #1764D8`.
  - The gradient is used only on: the Now rail, the ring fill, the current-hour bar, and a hairline under the top bar.
  - The canvas is a faint cool blue-grey (`#F3F6FA`), with a very light cyan wash at the top of each page.
  - Status colours are unchanged: green done, amber waiting, red only for failures.
- **Signature move: the loader means "running", everywhere.** It uses `MantaLoader`'s own geometry:
  - outer arc 28% clockwise at 0.9 s;
  - inner arc 22% anticlockwise at 1.4 s;
  - the shipped mark inside.

  It appears as the sidebar glyph of a busy project, the Now node in Activity, the ring on Home, and the status pills in chat. A still, grey mark means quiet. There is no other spinner.
- **The mark as identity:**
  - brand row at the top of the sidebar;
  - the avatar for Manta's replies;
  - the glyph in the instruct box.
- **Type:** unchanged (Inter, tabular figures). Headings are slightly heavier and tighter for a more finished header.
- **Motion:** only the loader and the panel slide-in, both off under reduced motion.

## 7. Open questions

1. **Home cards:** A (Manta ring, recommended) or B (24-hour strip)?
2. **Show where it started** needs "scroll to a message" in the Conversation. Is that worth building, or is "Open dev's session" enough?
3. **History store:** rely on `item_event` plus the routine and job stores (recommended), or add a small append-only activity table now, in case those stores prune too early?

## Modern Web Guidance

Guides used, with telemetry off: `dialog`, `motion`, `tabs`, `dark-mode`, `forms`.
- **Task panel:** a native `<dialog>` with `showModal()` and `closedby="any"`, labelled by its title.
- **Decision options:** a native radio `fieldset` with a legend. The selected row is styled with `:has(input:checked)`, which the app's Chromium supports.
- **Details** is a native checkbox with `role="switch"`.
- **Tabs** use `aria-selected`.
- **Colours** use `light-dark()` tokens; every screen has a dark variant (the Dark button in the mock bar).
- **Motion:** the loader keeps the shipped geometry, and all animation is off under `prefers-reduced-motion`.
