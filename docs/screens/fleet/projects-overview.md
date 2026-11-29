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

## Round 4 (2026-11-29): scheduled work, for the spec

User: *"Can scheduled tasks be included too? Sometimes the project can look inactive if it's just running scheduled tasks at a
regular interval. They can give a good idea of what is ongoing."* This round **adds**; it removes nothing. Mockup states:
**Ideal** (Capo, MantaUI and Leasebot show schedules), **A scheduled check is running**, **Only scheduled work**.

"Scheduled work" means the two things the box already schedules for a project:
- **Routines**: a name, a schedule, the next run and the last run's report title. A routine counts for a project when its folder is
  that project.
- **Follow-ups**: a prompt that runs later, once or repeating, in one of the project's chats. It has a label and a next run, but no
  report of its own.

Only **enabled** ones count. Disabled or paused items, and a routine that was moved into a chat whose follow-up has gone, don't show.

### 1. Decision: a fourth status, "On a schedule", with its own small section
A project whose only activity is scheduled work no longer drops into Quiet. It gets its own small section:
- the heading, then the status **On a schedule** (clock icon + words);
- then its Scheduled list (see 2);
- no summary and no Working now, since nobody is working on it.

*Why:* "Quiet" is the very word the user said makes these projects look dead. A status word says the project is being looked
after automatically, and the list shows what's checked and what the last check found, without promoting it into the busy group.

The status stays deterministic: it comes from box facts, never from a model. In order of precedence:
1. **Waiting on you:** a decision is waiting.
2. **In progress:** a task is running. A routine run in progress counts, because it is a task row.
3. **On a schedule:** at least one enabled routine or follow-up belongs to the project.
4. **Quiet:** none of the above.

Other rules:
- **Order:** On a schedule sections come after the In progress ones and before Quiet. Among themselves, the one with the soonest
  next run comes first.
- **Which projects appear:** add "has an enabled routine or follow-up" to the existing rule.
- **Header count:** unchanged. "N active projects · A agents on T tasks" counts only Waiting on you and In progress.
- **Empty state:** "No project is active…" shows only when there is no section of any kind. With only scheduled projects, their
  sections show with an empty header and no calm line (state **Only scheduled work**).

### 2. "Scheduled" inside an active project
In a Waiting on you or In progress project, a **Scheduled** list sits under Working now. In the later direction it is in the right
column under Working now.

Each line has three parts:
- **Name.** It is a button: it opens the routine on the Routines page, or opens the chat a follow-up runs in.
- **"<how often> · next <when>"**, for example "daily until 5 Dec · next tomorrow 9:00", or "running now" while a run is going on.
- **"Last: <result>"**, for example "Last: no new errors".

Where those words come from (all box facts):
- **How often:** the existing cron-to-words helper. A follow-up that runs once reads "once".
- **Next run:** the box's own schedule.
- **Last result:** the routine's last report title, trimmed to about 60 characters. When the last run failed or ended with no
  report, it reads "didn't finish" in red. A routine that hasn't run yet reads "not run yet". A follow-up shows no Last line.

At most 3 lines show, soonest next run first; the rest go behind **"and N more"**, a native `<details>`. A project with nothing
scheduled shows no Scheduled heading at all.

A routine run that is happening now also appears in Working now, as the agent's task line marked "scheduled". It opens Details like
any other task, and Details shows "From: Routine: <name>".

### 3. The summary may mention scheduled work
New inputs per enabled routine or follow-up of the project: its name, how often it runs, the next run, and for routines the last
report title, when it ran and whether it finished.

The rule: mention scheduled work only when it tells the director something, for example "The daily release health check has found
no new errors", or a check that keeps failing. Don't list schedules: the Scheduled list already does.

A scheduled run ending counts as a change for the 15-minute refresh. An On a schedule project gets no summary, same as Quiet, since
its lines are enough.

### 4. Manta housekeeping is not shown
Agent refresh routines ("Refresh @x") and the weekly team check-up are Manta's own internal routine kinds. They are about the team,
not a project, so they never appear in a project section, never count towards "On a schedule", and never feed a project summary.
The Routines page still lists them. Routines tied only to an agent and to no project folder aren't shown on this page either.

### Honest limits
- The last result is whatever title the routine's own run wrote. Its wording comes from the user's routine prompt, so it can be more
  technical than the summary's. We show it trimmed, as it is, rather than rewriting it.
- Follow-ups have no result to show, so they only say when they run.

## Round 5 (2026-11-29): one fuller summary with Read more, for the spec

User: *"We can also have a read more/less mechanism"* and *"I'd rather have one summary that covers all context rather than splitting
it."* This round changes the summary only; **nothing is removed**. Mockup:
- **Ideal:** Capo is collapsed with "Read more"; MantaUI starts expanded with "Read less"; Ethernal's summary is short enough to fit,
  so it has no link.
- **A scheduled check is running:** Leasebot's summary is collapsed.

**One summary per project, covering the whole picture.** It is not a short-and-long pair. In this order, and only the parts that
apply:
1. What's being worked on now, and by whom.
2. What finished recently.
3. What's merged but not released yet.
4. Scheduled work: routines, and follow-ups in the project's chats.
5. Decisions waiting for you.
6. What's next.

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
- the scheduled work from round 4.

The rule is still outcome words only, now in the fixed order above. The writing rules, the refresh rules and the factual fallback
line are unchanged.

**For the spec: trim, don't reject.** When the model's answer runs over 5 sentences or 600 characters, the box keeps it and cuts it
at the last sentence end that fits. If there is no sentence end in the first 600 characters, it cuts at the last word boundary and
adds "…". An over-long answer is never discarded for its length, and never triggers a retry.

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
| **Project heading + one status** | **Waiting on you** (red label): a decision for this project is in Needs you. **In progress** (green dot): at least one task is running. **On a schedule** (clock, round 4): only scheduled work. Otherwise the project moves to Quiet. | **Worked out by the box from facts, not written by a model** (see "Status" below). |
| **Summary** (one, ≤ 5 sentences / 600 characters, clamped to 3 lines with Read more / Read less, round 5) + "Summary by Manta · updated 12 min ago" | The whole picture in outcome words: work now, finished, merged but not released, scheduled work, decisions waiting, what's next. | Written by a model (see "The summary"). |
| Decision card (Waiting on you only) | The existing needs card, limited to this project. Review → opens Needs you. | The Needs you read (one card per decision; the first card names the question). |
| Open-question line (blue dot) | "Open question, work carries on: … Answer →". Questions never change the status, the same rule as v10. | The Needs you read. |
| **Working now** | The only place a running task appears. One entry per agent: avatar and name only, then **one line per running task**: a short outcome phrase ("Upgrading the file browser"), how long it has been running, and **Open session**. The phrase opens that task's Details. | Name, time: the box. Phrase: written by the same model call, ≤ 6 words, one per task. Until a phrase exists, the task's own title is shown. |
| **Scheduled** (round 4) | Up to 3 routines / follow-ups of the project, then "and N more": name · how often · next run · last result. An **On a schedule** project shows only this list. | Box facts (cron words, next run, the routine's last report title). |
| **Quiet** (one line per project) | Projects with nothing running: what happened last, or "Paused by you: …", plus how long ago. | Line: the last summary, or the last ended task's outcome sentence. Time: the box. |
| *Later:* **Finished this week / In progress / Left to do** | Three short lists of outcomes. Each in-progress item has a stage word: *just started, about a third, about halfway, nearly done, waiting on you*. | Model-written (see below). |
| *Later:* **Time left for what's planned** | A range plus a confidence label and a one-line reason ("Based on how long 14 similar tasks took…"). | Model-written from history, with rules (see "Honest limits"). |

**Order:** projects waiting on you come first, then projects in progress (most agents working first), then On a schedule, then Quiet.
**Which projects appear:** only those with a running or paused task, a waiting decision, or activity in the last 7 days.

**Mock behaviour in the HTML:** the Review / Answer links only announce what they would do. "Updated N min ago", the phrases,
stages and estimates are examples of what a model would write.

### Status (deterministic, on purpose)
The box sets the status from facts it records, the same rule as v10 ("only statuses the box records"):
- **Waiting on you:** this project has a decision (not a question) in Needs you.
- **In progress:** at least one task is running.
- **On a schedule:** neither, but an enabled routine or follow-up belongs to the project (round 4).
- **Quiet:** none of these. Shown as a line in Quiet, not as a full section.

A model-judged health ("On track / Slipping") is deliberately **not** proposed for v1. To be honest it needs a written plan
and history to compare against, so it belongs with time estimates, and only if the user still wants it then.

### The summary (model-written), for the spec
- **Inputs, per project, all of which the box already has:** the project's name and its knowledge brief; for each running task,
  its title, latest progress label, checklist and how long it has run; tasks that ended in the last 7 days, with their titles and
  outcome sentences; the project's open decisions and questions; and the previous summary, so the wording stays stable rather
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
- Status is never colour alone: it is always shown as words ("Waiting on you", "In progress", "On a schedule").
- Keyboard: Read more / Read less is one button right after the summary (round 5). After Working now, each Scheduled name is one button, then "and N more".
- Container queries on the list width, as in v10. From 760 px the later direction puts Working now in a 280 px right column;
  below that everything stacks. Checked at 900 and 1280, light and dark: no sideways scroll, no script errors.
