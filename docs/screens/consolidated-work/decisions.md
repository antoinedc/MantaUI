# Consolidated conversations and work tracking — options weighed

Status: proposals for the founder, 2026-12-10. Nothing here is approved scope. Mockup: `mockup.html` (tabs: problem, A, B, C,
recommendation). Problem statement: `problem.md`.

## Settled before the proposals (founder's answers)

- Finished work leaves the sidebar on its own and leaves an outcome card: asked, conclusion, how long, links, full chat one click away.
- Agent jobs nest under the request that started them, hidden by default (progress and model shown when opened).
- Direct chats with agents are dropped; agents appear as who is doing the work.
- Desktop only.
- Fleet keeps the title, first paragraph and "Working now"; the second paragraph, Work items counts and More details are questioned.

## What every proposal shares ("step 1")

| Change | Reuses | Removes |
|---|---|---|
| Jobs never get sidebar rows; "Agent work · N" under their request, hidden by default, with agent, task, time, model, Open | Job records, job titles (`displayTitle`), Open session | 26 job rows in Envie; slug names in the sidebar |
| Routine runs never open chats; result = a card in its project; a run that needs you = Needs you item | Routine reports, Needs you | "Routine · …" rows |
| No agent chat rows / Conversations page; profiles under one "Team" row | Agent profile pages | Agent rows with conversations, Conversations page |
| Fleet: title, first paragraph, Working now | `FleetProjects` summary + Working | Second (request-outcome) paragraph, Work items counts, More details |
| Outcome card (New 1) and "done on its own" rule (New 2) | Request facts: title, answer, work start/end, code versions, reports | Clearing chats by hand |

## The three entry models ("step 2")

**A — one thread per project.** The project row is a single ongoing Manta conversation, continued in a fresh session when long (handoff
and the "Earlier part" fold exist). Each ask becomes a card in a right-hand panel (request tracking already splits messages into requests).
"About this" points a message at one card (proposed, needs OK). Matches the Envie habit; nothing to start or clear. Risk: one long context;
splitting mistakes become visible.

**B — topics that close themselves.** One conversation per outcome; "New topic" in the project; a topic leaves the sidebar when done and
becomes an outcome card on the project page. Smallest change, cleanest contexts (Codex's guidance). Risk: the founder must keep topics
apart; no home for "general project info".

**C — one inbox to Manta.** A single composer on Home; Manta picks the project (with a visible "filed under … Change"); one list by state
across projects; projects are filters; each piece of work has its own thread. Best cross-project view. Risk: misfiling; no per-project
conversation; biggest change.

Rejected: grouping conversations under the agent doing the work (the founder floated it). A piece of work passes between agents (build →
review → fix), so grouping by agent would split one piece of work over several places; agents are shown on the card instead.

## Recommendation

Build step 1 first (low risk, Envie drops from 28 rows to 2). For step 2, pick **A**: it matches how the founder already works and removes
both pains. **B** is the fallback if a single long thread confuses Manta or costs too much; it reuses every card and rule of A.

## Open decisions (with recommendation)

1. A, B or C for step 2 — A.
2. "Done" rule — answered, no agent working, nothing waiting on the founder, 2 quiet hours; a new message reopens. A manual "Mark done" is
   not drawn (proposed, needs OK).
3. Outcome cards shown — last 7 days, then "Older" (kept, searchable).
4. Work items (tracker) — show only items waiting on the founder (Needs you) and the item an agent works on (on its card); drop the counts.
5. No-project chats — ~~one "Personal" thread (drawn in A)~~. Removed in round 4 at the founder's request; not designed for now.
6. One-time close of the finished job windows open today — needs OK; nothing is deleted.
7. PR / deploy links — not recorded today (commits and reports are). Report field or branch-to-PR lookup.

## Sources

- Codex projects and chats: https://learn.chatgpt.com/codex/projects ("Start a separate chat for each distinct outcome"; archive by hand).
- GitHub Copilot, managing agent sessions: https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents
  ("Archive stopped sessions to remove them from your sessions list").
- Linear, delete and archive issues: https://linear.app/docs/delete-archive-issues ("Archiving happens automatically with no option to
  manually archive items").
- Claude Code agent view (research library entry, checked 2026-11-27): grouped by state, needs-you first, Completed group.
- Saved to the research library: "Clearing finished agent work from a sidebar: archive, auto-archive and one-chat-per-outcome patterns".

---

# Round 2 — one chat per project, with topics (2026-12-10)

Mockup: `mockup-r2.html` (tabs: round 1 recap, variant 1, variant 2, recommendation). Round 1 stays in `mockup.html`.

## The founder's answer to round 1 (summary)

Direction A: one long chat per project, because coming back should not mean opening five sub-conversations. Take B's topic and its card
(status, which agent, the Agent work dropdown). Keep A's right-hand panel. Pin active cards. Done should clear itself, not sit there for 7
days. From C only the "Tell Manta what you need" start and the Waiting on you / In progress grouping; C's inbox makes real chat harder.

## Fixed for round 2

- One long chat per project with Manta; you never start or clear one.
- Each ask becomes a topic (the box's existing request). Its card sits in the chat where you asked, live.
- Right panel: Waiting on you / In progress / Done. Active cards are pinned there automatically (no manual pin drawn).
- Updates post into the chat only when a topic needs you, finishes or stops. Progress steps stay in Agent work.
- Done clears itself; Older list + ⌘F keep it reachable. Step 1 from round 1 unchanged.

## The open question: what does clicking a topic do?

| | 1 · Jump to it in the chat | 2 · Focus on one topic |
|---|---|---|
| Click a topic | Scrolls the chat to it (the ask's card, the question, or the outcome) and flashes it; "Back to latest" returns | Shows only that topic's messages in place; a bar says so, with "Back to full chat" (Esc) |
| Write about one topic | Write at the bottom; Manta says "Added to …"; "Not this one?" moves it | While focused, the reply goes to that topic, no guessing (replaces round 1's "About this"); in the full chat same as 1 |
| A message about two topics | Shown whole; Manta's reply has both cards with the words each came from | Focused: only the matching part, plus "The rest of this message is about …" |
| Cost | Smaller | Larger: messages must carry which topic (and which part) they belong to; the box records this per ask today |

Weighed and left out: **threads on the side** (each topic's back-and-forth opens in the panel, Slack-style). It brings back "open
several sub-conversations" and takes the panel away from the topic list.

## Recommendation

**Variant 2, with variant 1's jump inside it**: focusing gives B's topic view without separate chats and makes replies to a topic
certain; each message in focus has "In full chat", which jumps to that point in the whole conversation (variant 1's mechanism).

## States drawn (both variants)

| State | What you see |
|---|---|
| Coming back after being away | Chat opens at "Since you were here"; under it, a finished topic's outcome and a question waiting on you; the panel shows Waiting on you / In progress / Done |
| Starting a new ask | Type at the bottom; "Started a topic for this" with a card that goes Starting → In progress; it appears in the panel; "Add it to one" if it wasn't new |
| In progress + agent work | The topic card with who is working and the Agent work list (agent, step, time, model, Open) |
| Waiting on you | The existing question card in the chat, with its options and free text; answering puts the topic back in progress |
| A topic finishing | "A topic finished" line + outcome card at the bottom; the panel moves it to Done |
| Done clears itself | Mock clock Thursday / Saturday: finished topics leave Done 2 days after you first saw them; Older count grows |
| One message, two topics | Manta says it made two topics, each card quoting the words it came from; "Keep as one topic" merges (with Undo) |
| A quiet project (start) | "Tell Manta what you need in Capo", empty Waiting / In progress, last outcome in Done |
| Not drawn | Loading (panel and chat show the existing loading states), a topic that couldn't start (shown as "Stopped" with the reason, posted as an update), the box unreachable (existing banner; the composer keeps your text) |

## New concepts (round 2)

| # | Concept | Asked for / proposal | What it takes |
|---|---|---|---|
| 1 | Topic card in the chat where you asked | Asked (B in A) | Request records exist; drawing them live in the chat is new |
| 2 | Topic panel | Asked | Same records; shares the right side with Explorer / Artifacts |
| 3 | Updates posted into the chat | Follows from one chat | New message kind (needs you / finished / stopped) |
| 4 | "Since you were here" | Proposal, needs OK | New stored "last seen" per project |
| 5 | Done clears itself (2 days after first seen) | Asked; rule is a proposal | New stored "first seen" per topic; Older list; ⌘F exists |
| 6 | Split shown + "Keep as one topic" | Asked (how to correct); control needs OK | Box already splits messages (≤4 asks, exact words); merging is new |
| 7 | "Added to …" + "Not this one?" | Proposal, needs OK | Moving a message (part) to another ask is new |
| 8 | Focus on one topic | Variant 2 | Filter the chat by the ask each message part belongs to |

Reused: question card with options, Agent work list and outcome card (round 1), the chat's jump to latest, model picker, sidebar status dots.

## Open decisions (with recommendation)

1. Variant 1 or 2 — 2, with "In full chat".
2. Done rule — stays until 2 days after first seen (replaces round 1's fixed 7 days).
3. "Since you were here" — yes (needs OK).
4. Updates in the chat — only needs you / finished / stopped.
5. Correcting a split or a wrong guess — both buttons, plus saying it in words (needs OK).
6. Manual pin — not drawn; leave out unless missed (needs OK).
7. Panel vs Explorer on the right — topic panel is the default for a project chat; Explorer / Artifacts replace it as they replace each other.

## For the build (when approved)

- Native platform pieces: `<details>` for Agent work (guide `accordion`), `popover` for the "Not this one?" menu (guide `html`),
  awaited `scrollTo` before the highlight (guide `scroll-completion-effects`), `document.startViewTransition` for entering / leaving
  focus, off under reduced motion (guide `same-document-transitions`).
- Keep the existing `manta-*` hooks; the panel goes through the existing right-slot owner (`setRightPanel`).

---

# Round 3 — one calm design, topic chips, rules instead of guesses (2026-12-10)

Mockup: `mockup-r3.html` (opens on the design at “Back after a week”; switch between the three moments above the frame; second tab =
what changed, the rules, decisions). Round 2 stays in `mockup-r2.html`.

## The founder's answer to round 2 (summary)

Right direction, but busy. A message's topic should not depend entirely on the model. Idea: chips above the composer for the topics in
progress, with a spinning indicator; clicking one filters the chat to that topic. Keep “Since you were here”. Busy is fine if it builds up
as a project gets used.

## The design

Base: round 2's variant 2 (focus on one topic). One long chat per project, unchanged.

- **Topic chips above the composer.** One chip per active topic: waiting on you first (red, with the sidebar's “?”), then in progress
  (the sidebar's pulsing blue dot). Up to four, then “+N”. A chip leaves when its topic finishes.
- **Click a chip = focus.** The chat shows only that topic's messages; the chip turns solid and reads “Replying in …” with ×; one quiet line
  at the top of the chat says what is shown, with “Show the whole chat”. Click the chip again, ×, or Esc to go back. Chips keep their
  order when clicked.
- **The right panel is closed by default**, behind “All topics” in the header, and the button appears only when there is something the
  chips don't show: a finished topic, or more than four active ones. Reason: with the chips, the panel's Waiting / In progress lists repeat
  what's already on screen; what only the panel adds is Done and Older, which you need once in a while, not on every look.
- Kept: “Since you were here”, outcome cards, Agent work folded inside cards, the existing question card, Done clearing itself.

## Which topic a message belongs to (no guessing)

1. **A chip is selected → that topic.** Manta's reply goes there too. The selected chip, right above the box, shows the target.
2. **Answering a topic's question card → that topic.**
3. **No chip selected → plain chat with Manta.** It becomes a topic only when Manta actually starts work on it (hands it to an agent); that
   message and Manta's reply then belong to the new topic. A message that starts two pieces of work belongs to both, whole. Questions and
   quick answers never make a topic.
4. **Manta may suggest, never move.** “Looks related to … · Move it there / Keep here”, shown only when Manta finds a match.
5. **Moving is one explicit action:** ⋯ on your message → Move to topic… (with Undo).

Why plain chat rather than “every message is a new topic”: most messages are back-and-forth; making each a topic would fill the chips with
things nobody is working on. A handoff is an event the box records for certain, so “a topic exists when work exists” needs no
classification. Manta still decides whether to start work (as today); it no longer decides where your words go.

What changes underneath: today the box splits messages into requests with a model call (request tracking). Rules 1, 2 and 5 replace that
for those messages; rule 3 ties a new topic to the handoff and its asking message instead of to the model's split. Messages are no longer
cut into parts.

## Progressive: what appears when

| Moment | What you see |
|---|---|
| 1 · Brand-new project | “Tell Manta what you need in Envie” and the box. No chips, no panel, no button. |
| 2 · Two topics going | The chat, two topic cards where you asked, two chips. A plain question stayed chat. No “All topics” yet. |
| 3 · Back after a week | Opens at “Since you were here”: two outcomes and one question. Four chips + “+1”. “All topics” has appeared. |

## Removed or hidden compared with round 2

Always-open panel (now behind All topics); project summary in the panel (Fleet's job); the focus bar (the selected chip says it); status
words on every card (the dot says it); “Added to …” / “Not this one?” (rules decide); splitting a message into parts and “Keep as one topic”;
“In full chat” under every message (on pointing only); the card repeated in panel and chat; “Leaves Done on …” labels and agent avatars on
outcome cards; New badges inside the frame (behind “Design notes”).

## New concepts (round 3)

| # | Concept | Asked / proposal |
|---|---|---|
| 1 | Topic chips above the composer, click = focus | Asked |
| 2 | Selected chip = where your message goes (“Replying in …”) | Asked (rule refined) |
| 3 | A topic starts only when Manta hands work to an agent | Proposal (one of the two options given) |
| 4 | All topics: panel closed by default, button appears progressively | Proposal, needs OK |
| 5 | “Looks related to … · Move it there” | Asked (suggest, never move) |
| 6 | ⋯ → Move to topic…, with Undo | Asked |
| 7 | “Since you were here” | Liked in round 2 |
| 8 | Done clears 2 days after first seen; Older keeps it | Asked (rule is a proposal) |

## Decisions for the founder (recommendation)

1. No chip selected: plain chat that becomes a topic when Manta starts work, or always a new topic? **Plain chat.**
2. Right panel closed behind “All topics”, appearing only when there's something to list? **Yes** (needs OK).
3. Chip indicator: a real spinner, as you said, or the sidebar's pulsing blue dot? **The dot**, so “in progress” looks the same everywhere.
4. Chips shown before “+N”: **four**, waiting on you first.
5. Replying in a finished topic reopens it and brings its chip back. **Yes.**

## For the build (when approved)

`aria-pressed` toggle buttons for chips; `popover` for the Move menu (guide `menu`); `document.startViewTransition` for entering and leaving
focus, off under reduced motion (guide `scoped-component-transitions`); progressive disclosure per `content-first-noise-reduction`. The
mockup positions its menu from script; the build uses the command invoker + anchor positioning from the `menu` guide.

---

# Round 4 — when a topic starts, when it is done, background messages (2026-12-10)

Mockup: `mockup-r4.html` (opens on “Back after a week”; the “Mock:” buttons above the frame make things happen; second tab = the
rules and decisions). Build-ready statement of the rules: `rules.md`. Round 3 stays in `mockup-r3.html`.

## The founder's answer to round 3 (summary)

Round 3's recommendations accepted: plain chat when no chip is selected (now replaced by the start rule below), the panel closed
behind All topics, the pulsing dot, four chips then “+N” with waiting-on-you first, writing in a finished topic reopens it. New:
hovering a chip shows its whole title; Manta decides plain chat vs new topic, favouring a topic (informational stays chat; brainstorms
and delegated work are topics; so is a chat that runs a few rounds); work out who decides a topic is finished; drop the Personal tab;
keep scheduled check-ins, plugin replies, tracker items and similar out of the chat, with repeating progress updating one card.

## 1 · Chip hover

A chip widens to its full title on hover and on keyboard focus; the chips after it shrink to make room (“+N” stays visible). The full
title is always the chip's text, so it is also its accessible name. Guide `single-line-overflow`, method 2 (“expand the element”,
recommended for chips): `max-inline-size: max-content` on `:hover, :focus-visible`, `interpolate-size: allow-keywords` for the
transition, off under reduced motion. A tooltip was weighed and not used: it would repeat the label (guide `tooltip`: a hint that only
repeats the name adds nothing) and it hides what's under it.

## 2 · When a topic starts

Rule (full text in `rules.md` §3): with no chip selected, a topic when Manta hands work to an agent or sets up a check-in; when
something is to be made or changed, even by Manta itself; when it is a brainstorm, plan or choice; or when a plain-chat exchange reaches
its **third round** on one subject (promotion: the earlier messages move into the topic). Plain chat when one reply answers it and
nothing is left to follow. When unsure, a topic: a needless topic costs a chip that closes itself after three quiet days, while a
missing one loses track of work. A message about an existing topic doesn't make a new one (round 3's “Looks related to … · Move it
there”). Round 3's rules 1-2 (selected chip, answered question) and ⋯ → Move to topic… are unchanged.

Why not “a topic only when work is delegated” (round 3, and the founder's first thought): a brainstorm or a plan has no agent work,
yet it's exactly what the founder wants to find again. Why not “every message is a topic”: quick questions would fill the chips.

A new status follows: **Open** (grey dot): nothing running, nothing waiting on you, not finished. Chips sort waiting on you →
in progress → open.

## 3 · When a topic is done

Research (saved to the research library as “Deciding when a piece of work is done…”):
- Zendesk: the agent sets *Solved*; a reply from the requester reopens it; an automation closes it after 4 days (best practice 3-5,
  never by hand); closed tickets archive after 120 days and stay searchable.
- GitHub: merging a linked pull request closes the issue. Linear: an issue moves to Done when its linked pull request merges, and with
  several, only when the last one does; closed issues archive after a quiet period; stale issues auto-close and can be reopened.
- Apple's Live Activities guidance: end the live view as soon as the task ends.
- Pattern: the worker reports, a rule or a fact confirms, the requester reopens by replying, a timer clears it. Nobody waits for the
  requester to confirm.

Recommendation: **the agent reports finished → Manta checks nothing runs, is queued or waits on you, then marks it Done and posts the
outcome → the founder never confirms and can reopen by writing.** Brainstorms are Done when Manta sees a conclusion; a topic quiet for
3 days closes with “Where it stood”; a topic waiting on the founder never closes by itself; a failed agent makes it Waiting on you;
several pieces of work → Done after the last. Clearing is round 3's: chip leaves at once, Done for 2 days after first seen, then Older.
Considered and not recommended: the agent deciding alone (it sees only its task; a build is followed by review and fixes); the founder
confirming every topic (turns every finish into a Needs-you item, the opposite of calm).

## 4 · Background messages

Today scheduled follow-ups (`schedule.mjs`), plugin completions (`capNotifier.mjs`), webhook deliveries (`webhooks.mjs`), background
task results (`delegate.mjs`) and messages from other sessions (`peers.mjs`) are injected into the chat as turns, and Manta's reply
follows. Proposal: they are delivered to Manta but not drawn as chat messages. Manta's reply is shown only when it chooses to: update a
live card, tell the founder in one short message of its own, or ask a question (Needs you). The rest is **Handled quietly**: folded
inside the topic it belongs to, or at the bottom of All topics when it belongs to none; ⌘F finds them. Source-by-source table:
`rules.md` §6 and the mockup's second tab. Routine runs stay out of the project chat (step 1, unchanged).

**Live progress card** (asked): a repeating check-in owns one card on its topic. No news → only the time on the card changes. News → the
card moves to the end of the chat (one copy only). Pinned at the top of the topic's focus. The chip keeps its blue dot (red “?” if a check
needs the founder). When the watched thing ends, the card becomes the outcome card. Earlier check-ins fold into a history list, identical
results collapsed into one line. Basis: Apple's guidance for Live Activities (one glanceable view for a task with a beginning and an end;
update only when content changes; alert only for essential updates).

## 5 · Removed

The Personal thread (rounds 1-3).

## New concepts (round 4)

| # | Concept | Asked / proposal |
|---|---|---|
| 1 | Promotion after the third round, earlier messages move in | Asked |
| 2 | “Keep as chat” on a new topic; ⋯ → “Make this a topic” | Proposal, needs OK |
| 3 | Quiet close after 3 days with “Where it stood” | Proposal |
| 4 | Live progress card, updated in place | Asked |
| 5 | Handled quietly (in a topic and in All topics) | Proposal, needs OK |
| 6 | Chip widens to its full title on hover and focus | Asked |
| 7 | Open status (grey dot) | Follows from brainstorm topics |

## Decisions for the founder (recommendation)

1. Promotion after how many rounds of chat on one subject? **The third.**
2. “Keep as chat” and “Make this a topic”? **Yes, both** (needs OK).
3. Done: agent reports, Manta marks Done and posts the outcome, no confirmation, writing reopens? **Yes.**
4. A quiet topic closes after **3 days** with “Where it stood”; a topic waiting on you **never** closes by itself.
5. Handled quietly, inspectable in the topic and in All topics? **Yes** (needs OK); the alternative is ⌘F only.
6. Live card on news: move to the end of the chat, or stay where it was set up? **Move on news, stay when nothing changed.**
7. A “Mark done” button? **No**; say it in words.

## For the build (when approved)

- Chip: guide `single-line-overflow` (expand the element; `interpolate-size`). Keep `aria-pressed` toggles (round 3).
- History lists, Agent work and Handled quietly: `<details>` (guide `accordion`).
- Live card updates: one polite live-region announcement per change of status, none for “no change” (guide `accessibility`).
- Move menu: `popover` + anchor positioning (guide `menu`, round 3).

# Round 5 · chips — a scrolling row, a hover that doesn't move, eased widening (2026-12-11)

Spec `chips-r5.md`, prototype `chips-r5.html` (the prototype wins over `mockup-r4.html` for the chip row only). The founder approved the design and
all three recommendations:

1. **A widened chip stays wide until the pointer leaves the row** (so the chip you aim for never moves under the pointer).
2. **Up to two Waiting-on-you chips stay pinned at the start** (a red chip can't scroll out of sight).
3. **Reduced motion: the whole title shows in a small label above the chip; the chip does not widen.**

Also decided: no "+N" (every active topic has a chip, the row scrolls); the header's All topics button shows only for Done or Older topics;
arrows, Home and End move between chips (one tab stop).
