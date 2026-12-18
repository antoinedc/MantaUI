# Work modes, round 2: three ways to see your agents' work

Date: 2026-12-18 · Status: **proposal, design only** · Builds on round 1 (`2026-12-18-work-modes-proposal.md`)
Mockups: `docs/superpowers/specs/work-modes/r2/` (linked from `work-modes/index.html`)

> "I'm not amazed by this. can you also experiment with going outside our usual UI elements, be more creative, if a better UX demands a redesign of the app/look & feel that's fine"

**What still holds from round 1:** the research findings, and the classification fix. One unit of work is the **item**. Every run belongs to an item. Questions and status asks create nothing. Only the display changes here. Each concept below is a different idea of what managing many agents across several projects *is*: three ideas, not three layouts of the same lists.

Every control the app doesn't have today carries a magenta **New** marker. Data is Envie's and the portfolio's real state at 10:15 on 18 Dec. Manta's sentences are illustrative.

**Fonts:** the mockups use faces that ship with macOS (Futura, Charter, Avenir Next, Avenir Next Condensed) by name, with no network and no font files. Other systems fall back. A real build would bundle licensed faces.

---

## Concept 1 · The Edition (briefing) — `r2/edition.html`

**Thesis.** Manta is your editor, not your feed. For each project, and for the whole box, it writes a short edition of what changed since you last read, in plain sentences with item numbers. Your 2–3 calls are set as large slabs you answer with one key. Everything else becomes a footnote. You read for two minutes, answer, and the page says *"That's everything that needs you"*. Reading is the default act. Talking is a reply in the margin of a paragraph.

- **Great at:**
  - the overnight question ("what happened?" is the first screen);
  - attention economy: a fixed word budget, so 3 or 30 runs read the same length;
  - a clear done state;
  - phone and audio ("Read it to me" reads the edition aloud, sentence by sentence, with the calls last, answerable with 1 and 2).
- **Bad at:**
  - watching a run live;
  - precise timing;
  - long backlogs;
  - it depends on a model writing good prose, and costs a call per edition.
- **Chat and steering:**
  - Hover any paragraph to get a **reply-in-margin**. The reply is anchored to the paragraph's items and goes to that project's chat. Manta answers in one line under it.
  - One "Ask anything" box routes to the right project.
  - The full chat (round 1's bare chat) is still one click away.
- **Needs you:** "Your calls" heads the edition. Each call is a saffron slab with the question, the trade-off in one sentence, and 2–3 answers. When the last one is answered, the slab stack collapses into the "that's everything" stamp.
- **3 → 30 runs:**
  - Running work collapses into sentences ("@dev is on #210 and #202; three reviews are in flight").
  - The side rail "Running now" caps at 8 lines, then "+22".
  - The edition grows only in footnotes.

## Concept 2 · The Floor (spatial) — `r2/floor.html`

**Thesis.** Work is physical flow. Your box is a site plan of projects. Zoom into one and it becomes a floor of stations items cross: asked, shaping, building, checking, landing, shipped. Items are tokens. A ringed token is being carried by an agent. A pile-up is visible as a heap, and the Codex limit is a closed amber gate with 16 tokens waiting behind it. Zoom again and a token unfolds into its card and path. Questions for you arrive on **Your desk**, an amber tray at the front of the screen.

- **Great at:**
  - seeing flow and blockage at a glance;
  - a second-screen ambient view;
  - the portfolio feel ("Envie is busy, Cantina is quiet") from shape alone;
  - zoom keeps context (view transitions between levels).
- **Bad at:**
  - reading what actually happened;
  - small screens.
  - Stations hard-code a workflow, which this repo's 5 Dec decision forbids (no built-in steps or roles). They would have to be derived per project from its labels, and then they stop being stable places.
  - Dense projects become dot heaps.
- **Chat and steering:**
  - Drag a token to another station or onto an agent (mocked as a click).
  - Type at the top ("hold Landing until Monday"). The instruction is bound to the zoom level you're on.
- **Needs you:** a token that needs you physically leaves its station and lands on Your desk as a slip with the answers. When answered, it walks back.
- **3 → 30 runs:**
  - Tokens shrink to dots and stations show counts.
  - At 30 the floor reads as weather, not as items, which is the point of an ambient view and the reason it can't be the only view.

## Concept 3 · The Rundown (timeline / control room) — `r2/rundown.html`

**Thesis.** Time is the axis you share with the agents. One board per box: a lane per project, opened into a lane per running item. The night is behind the now-line (solid bars: shipped, checked, failed). Runs grow into it. The future ahead is ghosted: scheduled checks, and the 16 items queued behind the plan limit as a hatched block ending Mon 23:02.

A question for you is a pink beacon at the moment it was asked, with a line drawn to *now* that shows how long it has waited. You steer by writing an instruction chip and dropping it on a lane ("next on Envie") or on a running bar's end ("when #202 lands → live check on Thai Samut"). A replay scrubber steps through the night event by event.

- **Great at:**
  - "where is each thing, what's next, what's scheduled" on one axis;
  - waiting time made visible;
  - conditional steering ("when X, do Y") that today needs a sentence and trust;
  - replaying the night.
- **Bad at:**
  - explaining *why* (bars aren't sentences);
  - very long horizons;
  - it needs a wide screen (on a phone it collapses into the project lanes only).
- **Chat and steering:**
  - Instruction chips: write, then drag, or place with the keyboard menu.
  - Placing one makes Manta acknowledge it in the headline and pin it to the board.
  - Clicking a beacon opens the call in place.
- **Needs you:**
  - pulsing beacons on the project lane;
  - the headline counts them ("2 calls wait for you on Envie");
  - answering removes the beacon and its waiting line.
- **3 → 30 runs:**
  - Running items open as sub-lanes up to ~6 per project. Beyond that, the rest stack into one "+n running" density lane.
  - Quiet projects collapse to a thin lane with ticks.
  - The time window switches between 6 h, night + 3 days, and 2 weeks.

## The fourth starting point (conversational-first, one feed)

I didn't draw it on its own. It is round 1's bare chat taken to the box level, and on its own it repeats today's problem: an endless feed you have to scroll to learn the state. Its good idea, one input for everything that routes itself, is kept inside the Edition ("Ask anything" routes to a project) and the Rundown (instruction chips).

---

## Recommendation: Edition + Rundown, one world

**Arrive with the Edition, work with the Rundown, talk from either.**

1. **The Edition is Home and every project's front page.** It answers what you said you can't see today: what is going on in each project. It replaces Needs you, Fleet and the topic list in one surface with a done state. It also covers the phone and the notification ("Your morning edition: 2 calls").
2. **The Rundown is the live view of one project (or the box)** when you are at your desk steering. It is the only concept that shows *where each piece is and what comes next* honestly, and its beacon-with-waiting-line makes neglect visible without a red counter.
3. **Steering is one gesture in both:**
   - a reply in the margin or an instruction chip;
   - both land in the project chat as an item-scoped message;
   - the bare chat from round 1 stays as the record.
4. **The Floor is not recommended as a view.** Its stations would hard-code a workflow (against the 5 Dec decision), and it hides the *why*. Keep two of its ideas:
   - **Your desk** as a physical place for calls (realised in the Edition as "Your calls");
   - **zoom with view transitions** between box → project → item.
5. **Look and feel:** adopt the Edition's world for the whole app:
   - paper-and-ink sage ground, one saffron for calls, project colours as bands, a geometric display face over a reading serif;
   - the Rundown uses the same tokens in its own light, cool variant.

   This replaces today's dark navy admin look. That is a decision for you (open question 3).

## What the backend must provide

| Need | Exists? | Notes |
|---|---|---|
| Every run linked to an item, with start, end, agent, outcome, current activity line | After round 1 phase 1 | Job records already carry activity, start, end and outcome; the item link is the fix |
| Calls: real questions only, with asked-at time, options, recommended answer | After the 17 Dec Needs-you fix | The Rundown needs the asked-at time for the waiting line |
| Scheduled work with next run time; plan-limit reset time and the items waiting on it | Exists (routines store; usage-stop record; the "items wait for it" notice) | Needs one read joining them per project |
| "Since you last read" mark per project | Exists for topics (seen marks) | Move to the project level |
| **The edition text** (per project and box; on open and at 07:00 / 18:00) | **New**, but Fleet's project summary exists (`fleetSummary`) | A model one-shot on a hidden session, from facts since the last read; item numbers mandatory; footnotes from bookkeeping events; cost per edition to budget |
| Event log per project in time order (for replay and past bars) | Facts exist (item events, job start/end, routine runs, capability jobs) | **New** read that merges them, bounded by time |
| **Triggered instructions** ("when #202 lands, …", "Mon 09:00, …") | Time: exists (schedules, tracker `notBefore`). Event: **New** | Store text + trigger (item reaches done / a time); on trigger, post it to the project chat as the lead's next instruction |
| Paragraph and chip replies scoped to items | Exists (project chat; message mentions item numbers) | No new store |
| Read aloud | Browser speech only | No backend |

## Open questions

1. **Approve the hybrid?** Edition as Home and project front page, Rundown as the live view, Floor dropped as a view. (Recommended.)
2. **When is an edition written?** On open, plus 07:00 and 18:00 (recommended); or only on demand to save model calls.
3. **New look for the whole app?** Adopt the Edition's world app-wide (recommended), or only on these surfaces. A licensed display face would need to be bundled.
4. **Triggered instructions** ("when X lands, do Y") are a new backend concept. Build them in the first cut, or start with time-only instructions that already exist?

## Modern Web Guidance

Guides used, with telemetry off: `same-document-transitions`, `drag`, `motion` (round 1: `tabs`, `dark-mode`, `content-first-noise-reduction`).
- **View transitions:**
  - zoom levels (Floor) and edition switch (Edition) run through `document.startViewTransition`, with shared `view-transition-name`s;
  - focus moves to the new heading after `finished`;
  - there is a no-API fallback;
  - motion is skipped under reduced motion.
- **Instruction chips (Rundown):**
  - pointer events, primary button only, a floating clone while dragging;
  - a keyboard path through a labelled "Place" menu, because a drag must never be the only way.
- **Motion:**
  - transform/opacity animations, one authored moment per screen (calls collapsing into the stamp; tokens moving between stations; beacons pinging);
  - all disabled under `prefers-reduced-motion`.
