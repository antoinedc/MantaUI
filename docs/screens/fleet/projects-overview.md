# Fleet · Projects overview (design note)

Mockup: `docs/screens/fleet/projects-overview.html`. It is self-contained and nothing in it talks to a box. Its switches are
**First version / Later direction**, state, 900 / 1280, and light / dark. It builds on `mockup-v10.html`, reusing the same tokens,
needs card, task rows, Ended rows and Details panel. **The Agents view does not change.**

## Changed in round 2 (2026-11-29), for the spec

1. **"Working now" is the only place a running task appears.** The collapsed "Show tasks · N in progress · N ended today"
   section listed the same running tasks again as rows, so it is gone. Each task line in Working now is the way into that task:
   its phrase opens Details and an **Open session** link sits next to it, along with how long it has been running. The collapsed
   section is now **"Ended today · N"** and holds only ended rows, plus any task paused by you in that project (labelled
   "Ended today · 2 · Paused by you · 1"; Resume works there, as today).
2. **Several tasks by the same agent are shown as one agent with one line per task.** For example: "Dev",
   then two phrase lines, each with its own time and Open session. The agent's name is not repeated. *Why:* a director reads
   Working now as "who's on it". Two rows both called "Dev" read like two people, or like a duplicate. One name with two jobs
   says what's actually happening, and each job can still be opened on its own.
3. **First version and later direction now share one Working now list.** The v1 pills are gone, because a pill can't hold two
   jobs or an Open session link. At wide widths in v1, the time and Open session sit at the end of each phrase line.
4. **Header count** now reads "3 agents on 5 tasks", counting agents and tasks separately. The sidebar's Fleet number stays the
   number of running tasks, as today.

**Removed in this round:** the running-task rows in the collapsed section, which duplicated Working now; their "In progress"
status column (each project's status already says it); and the v1 pill design.

## Final changes (round 3, 2026-11-29, user)

These override everything below and the earlier rounds.

1. **No "Ended today" section** anywhere on the page, not per project and not page-wide. The page is only about what's current.
   Paused tasks of an active project are no longer listed here (the Agents view keeps them). A project whose only task is paused still
   shows its one line under Quiet.
2. **Quiet stays, but its heading is just "Quiet"**: the "N projects with nothing running" text is gone.
3. **Working now shows the agent's name only**: the "· N tasks at once" text is gone. Several tasks by one agent are still one name with
   one line per task under it.
4. **Clearer waiting-on-you wording** when nobody is running: "Nobody is working on <Project> right now — it's waiting on your
   decision." (with the project's name). Without a decision: "Nobody is working on <Project> right now."

## Round 5 (2026-11-29): one fuller summary with Read more, for the spec — superseded by round 7 (title / short summary / More details)

User: *"We can also have a read more/less mechanism"* and *"I'd rather have one summary that covers all context rather than splitting
it."* This round changes the summary only; **nothing is removed**. Mockup:
- **Ideal:** Capo is collapsed with "Read more"; MantaUI starts expanded with "Read less"; Ethernal's summary is short enough to fit,
  so it has no link.
- **A routine is running:** Leasebot's summary is collapsed.

**One summary per project, covering the whole picture.** It is not a short-and-long pair. The model writes one full, relevant
summary from the whole context (see "Writing it" and round 6). It decides what's worth saying; there is no required order or
wording.

**Length:** at most 5 sentences and 600 characters. That replaces the old cap of 2 sentences and 240 characters. The mockup examples
run 370 to 525 characters.

**On the page:**
- The summary is clamped to 3 lines.
- When the text overflows, a **Read more** link sits at the start of the "Summary by Manta · updated N min ago" line. It expands the
  summary in place, and the link becomes **Read less**, which collapses it again.
- When the text fits in 3 lines at the current width, there is no link. This is measured after layout and again whenever the width
  changes.
- The page starts collapsed. Expanded or collapsed is per project, kept while the page stays open, and not saved.

**Keyboard and screen reader:**
- The toggle is a native `<button>` with `aria-expanded` (true or false) and `aria-controls` pointing to the summary paragraph.
- Enter and Space toggle it. Focus stays on the button, and its label changes from "Read more" to "Read less".
- Nothing moves focus and nothing is announced beyond the state change.
- The collapsed text is clamped visually only, so a screen reader reads the full summary either way.
- The button is a normal tab stop after the summary and before the decision card. Its target is at least 24 px tall.

**Writing it:** inputs as before, plus:
- merged-but-unreleased work, from the project's merged and not yet released items;
- a short "what's next" hint, from queued tasks and the plan source once one exists (with neither, it says nothing about next);
- the project's routines and scheduled tasks (round 6).

The rule is still outcome words only. The writing rules, the refresh rules and the factual fallback
line are unchanged.

**For the spec: trim, don't reject.** When the model's answer runs over 5 sentences or 600 characters, the box keeps it and cuts it
at the last sentence end that fits. If there is no sentence end in the first 600 characters, it cuts at the last word boundary and
adds "…". An over-long answer is never discarded for its length, and never triggers a retry.

## Round 6 (2026-11-29): routines and scheduled tasks are summary context only, for the spec

User: the model that writes each project's one summary gets the whole context, including the project's routines and its scheduled
tasks, and writes one full, relevant summary from it. There is no separate scheduled-work UI, no prescribed wording, and no rule that
the summary must list them or keep them apart.

**What the summary writer gets, in addition to its other inputs:**
- **The project's routines** (recurring work that starts its own session, whose folder is this project): name, how often it runs,
  next run, the last report's title, and whether that last run finished.
- **The project's scheduled tasks** (follow-ups: a prompt that runs later in one of the project's chats, once or repeating): label,
  which chat, next run.

Only enabled items are given to the writer. Manta's own housekeeping routines (agent refreshes, the weekly team check-up) belong to no
project and are not given.

**The model decides what's worth mentioning.** The scheduled items are in the context every time the summary is written. So a summary
written between runs still knows what is set to run and when, and doesn't claim nothing is going on. A routine run ending counts as a
change for the existing refresh rule. Nothing else about the refresh changes.

**Statuses are unchanged from what's built:** Waiting on you / In progress / Quiet. A routine run in progress is an ordinary task row,
so its project is In progress while it runs (mockup state **A routine is running**). Projects with nothing running stay under Quiet,
as built.

**Removed in this round** (they were only ever in round 4 of this mockup and note; nothing that's built is affected):
- the "Scheduled" list in project sections, with its "and N more";
- the "On a schedule" status and its section, and the "Only scheduled work" state;
- the "scheduled ·" marker on a routine run's line in Working now, and "From: Routine" in Details;
- the round 4 section of this note.

## Round 7 (2026-11-29): title, short summary and "More details", three options, for the spec

User: *"Can we have a title, short summary with limited chars that's 1-2 lines / sentences. And "more details" that's a readable
longer still not technical summary. Like with bullet points. You can do research on how to write those properly and give me a few
options."*

This round **replaces round 5's single clamped summary and its Read more / Read less**. Everything else stays as built:
- the statuses (Waiting on you / In progress / Quiet);
- Working now, the decision card and the Quiet list;
- scheduled work as context only (round 6).

**Per project, the model writes three things** from the whole context (running work, finished work, merged but not released,
routines and scheduled tasks, decisions waiting, what's next):
1. **A title:** a headline of where the project stands, never the project's name (that is already the section heading).
2. **A short summary** of 1–2 sentences, with a character limit.
3. **"More details":** a longer, still non-technical summary in bullet points, behind a native `<details>` disclosure. It is
   collapsed by default, and open or closed is per project and kept while the page is open.

In the mockup, the **Summary option** switch shows A / B / C on the same three projects:
- MantaUI: busy;
- Capo: waiting on you;
- Leasebot: mostly scheduled work, a routine running.

### What the research says
(Library entry "Writing executive project status updates…", saved today.)
- **Bottom line first (BLUF, inverted pyramid).** Lead with the conclusion, so a reader who stops after one line still has the point.
  It also means text can be cut from the end without losing what matters.
- **Atlassian's own project updates use this exact layering.** The main update has a 280-character limit, "to encourage you to edit
  and prioritize". One optional detailed note shows collapsed. Their playbook asks for "a tight headline and 1-3 sentences", then
  labelled detail. Its basics are wins, needs input, and focus (what's next).
- **PPP (Progress, Plans, Problems)** is the classic recurring report: 3–7 items, and Problems are the stuck items that need help.
- **Plain-language limits (GOV.UK):** titles under 65 characters, specific and front-loaded. Summaries under 140 characters, in full
  sentences, expanding on the title without repeating it. Sentences of at most 25 words.
- **Headlines (NN/g):** they must make sense out of context, be specific, and front-load the key words. No cute wording.
- **LLM-written summaries:**
  - Judged on par with freelance writers' summaries (Zhang et al. 2023).
  - They make plausible but unsupported "circumstantial inferences" (Ramprasad et al. 2024). The rule is therefore "only what the
    inputs show".
  - They drift long and follow length limits imperfectly (Yuan et al. 2024). The box therefore enforces the limits by trimming.

### The three options

**A · State headline + one sentence + outcome bullets**
- **Title:** starts with a one- or two-word state, then the main fact. For example: "Moving well: two features ready to release",
  "On hold: the audio check needs your decision". At most 60 characters.
- **Short summary:** 1 sentence, at most 140 characters.
- **More details:** 3–5 bullets with no headings, most important first. Each is one sentence of at most 120 characters.
- **Writing rules:** pick the state word from what's true (moving well / nearly there / on hold / steady). Put decisions first in
  the bullets. Merge related work into one outcome.
- **For:** the purest BLUF / inverted pyramid. Shortest to read, and it trims cleanly from the end.
- **Against:** state words repeat across projects and echo the status label next to them (NN/g: don't start every title with the
  same word). With no headings, the reader has to work out what's done and what's next.

**B · Outcome headline + 1–2 sentences + Done / Now / Next (recommended)**
- **Title:** the single most important outcome or change, in plain words. For example: "Two agent features ready to ship; next one
  nearly done", "Speaker names done; audio check waits on you". At most 60 characters.
- **Short summary:** 1–2 sentences, at most 200 characters. It adds the next most important point and doesn't repeat the title.
- **More details:** up to three groups, in this order:
  - **Done:** finished recently, with "not released yet" when that's true.
  - **Now:** what's moving, each with a stage word: just started / about halfway / nearly done / stopped.
  - **Next:** your decision first, then planned work, then upcoming scheduled runs.

  At most 3 bullets per group, each at most 120 characters. A group with nothing true in it is left out; it is never filled.
- **Writing rules:** decisions waiting for you go first in Next and are named in the summary. Routines and scheduled tasks appear
  only where they say something (the last result, or what runs next).
- **For:** it answers your original question directly (what's finished, what's being done, what's left). It mirrors Atlassian's
  wins / focus, and the headings make the list scannable.
- **Against:** headings invite filler when there's little to say (the length-drift finding). The "leave empty groups out" rule
  handles that. Slightly longer than A.

**C · Ask-or-risk headline + Atlassian-length summary + Progress / Plans / Problems**
- **Title:** leads with what needs you or what could go wrong, or "Nothing needs you" when that's true. For example: "Needs you:
  more time for the audio check, or drop it?". At most 60 characters.
- **Short summary:** up to 2 sentences, at most 280 characters (Atlassian's limit).
- **More details:** three PPP groups. Problems is always shown and says "None." when empty. At most 3 bullets per group, each at
  most 120 characters.
- **Writing rules:** a problem must be a fact from the inputs: a failed or stopped run, or a waiting decision. Never a guess about
  risk.
- **For:** the classic reporting-up format. A risk-first title makes blockers impossible to miss.
- **Against:**
  - A problems-first habit invites the model to invent risks (circumstantial inference).
  - "Nothing needs you" titles repeat across projects.
  - 280 characters is about 3 lines at 900 px, which isn't really "1–2 lines".

### Recommendation: B
It is the closest match to what you first asked for, a director's view of what's finished, what's being done and what's left. The
outcome headline gives each project a distinct, specific line, where A's state words repeat. Its limits (60 / 200 characters, 3
bullets per group) keep the short part to about 2 lines at 900 px. A real-user check is the only way to settle A against B: whether
readers miss the Done / Now / Next headings when they're gone.

### For the spec (option B; the other options differ only in the limits above)
- **Output shape** (one model call per refresh, JSON):

  `{"title": string, "summary": string, "details": [{"group": "Done"|"Now"|"Next", "items": [string]}]}`

  Groups appear in that order, and an empty group is omitted.
- **Limits:**
  - title: 60 characters;
  - summary: 2 sentences and 200 characters;
  - details: 3 groups, 3 items per group, 120 characters per item;
  - every sentence at most 25 words.
- **Trimming rule (the box):** never reject an answer for its length, and never retry because of length.
  - An over-long **summary** is cut at the last sentence end that fits. With no sentence end, it is cut at a word boundary with "…".
  - An over-long **title** is cut at a word boundary with "…".
  - Extra **bullets** are dropped from the end of their group, and an over-long bullet is cut at a word boundary with "…".
  - An empty or unparseable answer keeps the previous summary. With none, the factual line (unchanged rule) shows.
- **Writing rules given to the model:**
  - outcome words only: no file names, endpoints, branches, code or tool names;
  - only what the inputs show;
  - "not released yet" when work is merged but not released;
  - name routines and scheduled tasks plainly ("the daily release check", "a scheduled task in the Release prep chat");
  - never say nothing is going on while a routine or scheduled task is set to run.
- **Inputs:** unchanged from rounds 5–6.
- **Refresh:** unchanged. Title, summary and details are written together and share one "updated N min ago".
- **States:**
  - Writing for the first time, or failed: the factual line, as today; no title and no More details.
  - Loading and box unreachable: as built.
- **Page order per project:**
  1. heading + status;
  2. title;
  3. short summary;
  4. "Summary by Manta · updated N min ago";
  5. More details;
  6. decision card / question line;
  7. Working now.
- **Accessibility:**
  - "More details" is the `<summary>` of a native `<details>`: one tab stop, Enter or Space toggles it, and its open state is
    announced. The chevron is decorative.
  - The title is a styled paragraph, not a heading: the project name stays the section's heading.
  - Targets are at least 28 px; contrast uses the existing tokens.

**Removed in this round:**
- round 5's 3-line clamp and the Read more / Read less button (with its overflow measuring);
- the mockup's "A routine is running" state: Leasebot now shows that case in Ideal;
- Ethernal as a mockup example: the three requested projects replace it, and the open-question line is unchanged;
- Leasebot's Quiet line in the mockup, since Leasebot is now an active example.

Nothing built is affected.

## Problem

Today the Projects and Agents views list the same task rows, just grouped differently. When the user (acting as a director)
opens Projects, they want the answer a PM would give: what this project is doing now, whether it's on track or stuck on me,
who's on it, and later what's finished, what's in progress, what's left and roughly how long it will take. Answers should be
about outcomes ("the file browser upgrade is about a third done"), never about mechanisms (endpoints, branches, files).

**How we'd know it worked:** the user reads one project in under 10 seconds and doesn't need to open a task to know where it
stands. They open Agents or a task only when they want the detail.

## The page, top to bottom

| Element | What it means | Where its words come from |
|---|---|---|
| Header right: "3 active projects · 3 agents on 5 tasks" | Counts only. | The box, counted from running tasks. |
| Calm line "Nothing needs you right now." | Shown only when no decision is waiting. | Same as today. |
| **Project heading + one status** | **Waiting on you** (red label): a decision for this project is in Needs you. **In progress** (green dot): at least one task is running. Projects with nothing running move to Quiet. | **Worked out by the box from facts, not written by a model** (see "Status" below). |
| **Title + short summary + More details** (round 7; supersedes round 5's clamped summary) + "Summary by Manta · updated 12 min ago" | The whole picture in outcome words: work now, finished, merged but not released, scheduled work, decisions waiting, what's next. | Written by a model (see "The summary"). |
| Decision card (Waiting on you only) | The existing needs card, limited to this project. Review → opens Needs you. | The Needs you read (one card per decision; the first card names the question). |
| Open-question line (blue dot) | "Open question, work carries on: … Answer →". Questions never change the status, the same rule as v10. | The Needs you read. |
| **Working now** | The only place a running task appears. One entry per agent: avatar and name only, then **one line per running task**: a short outcome phrase ("Upgrading the file browser"), how long it has been running, and **Open session**. The phrase opens that task's Details. | Name, time: the box. Phrase: written by the same model call, ≤ 6 words, one per task. Until a phrase exists, the task's own title is shown. |
| **Quiet** (one line per project) | Projects with nothing running: what happened last, or "Paused by you: …", plus how long ago. | Line: the last summary, or the last ended task's outcome sentence. Time: the box. |
| *Later:* **Finished this week / In progress / Left to do** | Three short lists of outcomes. Each in-progress item has a stage word: *just started, about a third, about halfway, nearly done, waiting on you*. | Model-written (see below). |
| *Later:* **Time left for what's planned** | A range plus a confidence label and a one-line reason ("Based on how long 14 similar tasks took…"). | Model-written from history, with rules (see "Honest limits"). |

**Order:** projects waiting on you come first, then projects in progress (most agents working first), then Quiet.
**Which projects appear:** only those with a running or paused task, a waiting decision, or activity in the last 7 days.

**Mock behaviour in the HTML:** the Review / Answer links only announce what they would do. "Updated N min ago", the phrases,
stages and estimates are examples of what a model would write.

### Status (deterministic, on purpose)
The box sets the status from facts it records, the same rule as v10 ("only statuses the box records"):
- **Waiting on you:** this project has a decision (not a question) in Needs you.
- **In progress:** at least one task is running.
- **Quiet:** neither. Shown as a line in Quiet, not as a full section.

A model-judged health ("On track / Slipping") is deliberately **not** proposed for v1. To be honest it needs a written plan
and history to compare against, so it belongs with time estimates, and only if the user still wants it then.

### The summary (model-written), for the spec
- **Inputs, per project, all of which the box already has:** the project's name and its knowledge brief; for each running task,
  its title, latest progress label, checklist and how long it has run; tasks that ended in the last 7 days, with their titles and
  outcome sentences; the project's open decisions and questions; its enabled routines (name, cadence, next run, last report title, finished or not) and scheduled tasks (label, chat, next run) — round 6; and the previous summary, so the wording stays stable rather
  than rewritten from scratch every time. Later direction adds the plan source (below) and how long past tasks took.
- **Never as input:** diffs, file contents or full transcripts. That keeps the cost down and the words at outcome level.
- **Output:** one summary (≤ 5 sentences, ≤ 600 characters; the box trims an over-long answer at a sentence end, round 5) and one phrase per running task (≤ 6 words).
- **Writing rules for the model:** outcomes, not mechanics: no file names, endpoints, branches, code names or tool names. Say
  "waiting on you" when that's the truth. Never claim something is finished unless a task ended Done. If unsure, say less.
- **When it refreshes:** when a task in the project starts, ends, or posts a progress update, or a decision appears or is
  answered. At most once every 15 minutes per project, and never while nothing has changed. A quiet project isn't refreshed.
- **Model:** the cheap summary model already used for session titles. That works out to about one small call per busy project
  every 15 minutes or so.
- **Display while a new summary is being written:** the previous summary stays. With no summary yet, a factual line from the box
  is shown ("3 agents are working on this project. 2 tasks finished today.") with "Writing a fresh summary…". If writing fails,
  the same factual line shows with "Couldn't write a summary just now. Manta tries again in a few minutes." The status and
  Working now never wait for the model.

### Finished / in progress / left (later direction)
- **Finished:** tasks that ended Done this week, grouped into outcomes by the model (several tasks can become one line).
- **In progress:** grouped from running tasks. The stage word comes from the checklist (steps done out of the total) plus the
  model's reading. It is a word, not a percentage.
- **Left to do: the hard part.** The box only knows running tasks, not the plan. It needs a source of "what's planned": tracked
  work items, open specs in the repo, or a plan Manta writes when asked. With no source, the page says so: *"No plan is written
  down for what's left, so there's no time estimate. Ask Manta to write one in a chat."* It never invents one.

## Honest limits
- **Time estimates are ranges with a confidence label** (Low / Medium), never a date or a single number. They count work time,
  not time spent waiting on the user, and the reason line says so. Ranges come from how long similar past tasks took on this
  box. Below about 5 comparable tasks, or with no plan, the page shows no estimate.
- **Estimates will be wrong at first.** Agent task times vary a lot, and a plan written today changes tomorrow. Only real use
  will show whether they help or mislead. I'd ship them last and keep "Low confidence" until they prove reliable.
- **Summaries can lag** by up to about 15 minutes, which is why "updated N min ago" is always shown. The status, the decision card
  and Working now are live.
- **Grouping tasks into outcomes is the model's judgement.** Two tasks may be merged or named differently from how the user
  thinks of them. Each running task's Details (one click from its line in Working now) keeps the facts close.

## Proposed cut
1. **v1:** a status per project, the summary, Working now (agent, then one line per task with phrase, time and Open session),
   the project's decision card and question line, and Quiet. No plan, no estimate. This is the "First version" in the mockup.
2. **v2:** Finished this week / In progress (with stage words). Left to do only where a plan source exists.
3. **v3:** time estimates (range + confidence), after v2 has run long enough to check stage words against reality.

## Removed from today's Projects view (confirmed by the user, 2026-11-29)
1. **Running-task rows.** Working now replaces them in Projects, with the same Details and Open session. The Agents view still shows every row. *(Round 3: ended and paused rows are not on this page at all.)*
2. **Each project's count line** ("3 in progress · 1 paused"). The status and Working now replace it.
3. **The page-wide "Ended today" section at the bottom**, and (round 3) any per-project one. The summary mentions what landed. It stays as it is in the Agents view.
4. **The page-top "N decisions are waiting for you" card.** In Projects it's replaced by the decision card inside the waiting
   project, which is always listed first. The sidebar's red count is unchanged. 
5. **Full sections for projects with nothing running.** A project whose only task is paused by you becomes one line in Quiet.
   Its Resume button stays in the Agents view. 

## Decided (user, 2026-11-29)
1. **Page-top decisions card:** dropped in Projects. The waiting project is listed first with its own card.
2. **Ended today:** removed from Projects entirely (round 3). The Agents view keeps its own section.
3. **A project that only has a paused task:** one line in Quiet. Resume stays in the Agents view.

## Must keep
- Agents view, Details panel, Needs you page and the sidebar counts: unchanged.
- Every control does something. Review / Answer open Needs you. In Working now, a task's phrase opens its Details and its Open session link opens the session.
- No technical words in the summary, phrases, lists or estimates.
- A summary that is being written or failed never hides the status, the decision card or Working now.

## Accessibility and widths
- Keyboard order per project: heading → decision card → Answer link → for each task in Working now, its phrase then its Open session.
  Focus rings come from the existing tokens, and every target is at least 24 px.
- Status is never colour alone: it is always shown as words ("Waiting on you", "In progress").
- Keyboard: "More details" is one native disclosure right after the summary (round 7).
- Container queries on the list width, as in v10. From 760 px the later direction puts Working now in a 280 px right column;
  below that everything stacks. Checked at 900 and 1280, light and dark: no sideways scroll, no script errors.
