# Fleet project summary: deciding what is relevant

Status: draft for build · 2026-11-30 · amends `2026-11-29-fleet-projects-overview.md` §13 (the writer's inputs, prompt and refresh triggers).
Output shape, limits, trimming, checks, store and wire of §13 stay as they are. A full spec is needed: "what is relevant" has no
obvious single fix (see the user's examples below).

> **Amended 2026-12-13 (owner review of PR #1796, `2026-12-13-owner-review-fleet-relevance.md`).** The writer is given NO prose of any earlier summary in any state
> (#1809): §5.4's seen *text*, `priorText`, the "previous text, labelled not known to be seen" fallback (AC-18) and the rules that keep the seen title's wording are
> **superseded**. What the box keeps is metadata only — `seen {writtenAt, snapshotAt, seenAt, via}` and `prior {writtenAt, snapshotAt}` — where `snapshotAt` is the instant the
> pass began (before anything was read) and is the cutoff for "new since the owner saw it"; a box that has received no report says "not known" and marks nothing new. The writer
> version is 4. Who started something is only what the box recorded (no "Manta on its own" from the retired CTO role; a task with no recorded origin says nothing). Everything
> else here stands. See `docs/repo-notes/agents-fleet-and-profile.md` for the shipped behaviour.

## 1. Problem

On 2026-11-30 the user opened Fleet → Projects. For **ronda**, the title and short summary still described earlier, finished work
("First-request step live; feedback and privacy fixes await…"). The work running at that moment (the daily Ronda pulse) showed up
only as the fifth bullet under More details. The user's words: "it's still summarizing the previous task. The new task is just shown
under the more details, but not in the summary."

The cause is in the writer, not the data. It gets the running tasks, ended tasks and routines as separate lists without a time order,
it is told to "keep the wording of the previous text wherever it is still true", and nothing tells it what should lead. So it keeps
the old headline.

The user's own model of relevance is subtler than "lead with what's running":
- Something just finished and something new started: naming the finished work in the title is fine.
- When **the user** clearly started something new (a new session) or **steered** a session with a message, that should lead.
- Age is relative to the project's rhythm: in a project worked on around the clock, yesterday is stale; in one touched twice a week,
  last week is still current.

**It worked when:** (a) the evaluation in §9 passes, including the user's four examples, and the current prompt fails at least
three of those four (proof the evaluation sees the bug); (b) in the first week after release, reading the stored summaries of the
three most active projects once a day, no title or short summary leads with work that has newer work after it from the user, while
that newer work is running (checked by hand against the Fleet rows; a routine is set up for this, §15).

## 2. Appetite

3–4 days of one developer, plus about half a day for the evaluation. That rules out: a learned ranking model, embeddings or
topic clustering, reading transcripts or assistant text, a second model call per write, any UI change, and any new setting.

## 3. Scope

**In (v1):**
1. A per-project **timeline**: one ordered list of what happened, with ages, who started each piece of work, and short excerpts of
   the user's own messages that started or steered work (§5).
2. The project's **rhythm** and, per event, two rhythm-relative facts: whether it is in the current stretch of work and how many
   events came after it (§5.3).
3. **Last seen by the user:** the desktop reports when a project's summary was actually on screen, or freshly shown after a manual
   refresh; the box keeps, per project, the text the user last saw and when (§5.4).
4. **What changed since the user last saw the summary** (§5.4).
5. A rewritten prompt: layout and lead rules (§6). It replaces "keep its wording where it is still true".
6. Refresh: a user message that starts or steers work makes the summary due (§7), inside the existing throttle. Seeing a summary
   triggers nothing (§7).
7. An on-demand evaluation script with 17 scenarios, run against the real Summary model (§9).

**Out (no-gos):** any visible change to the page, statuses, Working now, decision card, Details, Needs you or sidebar (the "seen"
report is invisible); the manual refresh button itself (built separately); reading assistant text, tool output, files, diffs or branch
names; changing the 15-minute throttle or the 2-at-once limit; summaries for "Not in a project"; "seen" reports from iOS.

**Later (not v1):** "seen" reports from the iOS app; a decision answered by the user as a timeline event (only if the review record
carries a time); the CI-free nightly run of the evaluation as a routine.

## 4. What the research says (and what is a judgement call)

From the research library entry "Recency and salience in status / update summaries written by LLMs", saved today (0 days old), and
"Writing executive project status updates", saved by the Product Designer yesterday (1 day old).

**Supported by evidence:**
- **Write for a reader who already knows the earlier part, and lead with what is new or different.** That is the definition of
  update summarization (NIST DUC 2007 / TAC 2008): the reader "has already read all the documents in Set A". So the writer must be
  told what the reader already has (the previous text) and what came after it.
- **"Old" depends on cadence.** Feed ranking practice picks the decay to fit how often things happen and how often the reader looks;
  a fast decay on a slow stream makes everything look stale (DataGenetics). Firefox's frecency also weights each visit by how it
  came about: typed or bookmarked visits count more than redirects. Our analogue: what the user did directly counts more than what
  an agent or a routine started.
- **Give the model computed times, not raw dates.** LLMs are weak at time arithmetic (Test of Time, ICLR 2025: duration questions
  were the hardest category). The box computes ages, order and counts.
- **Put the key facts at the edges of the prompt.** Models use the start and end of the context best ("Lost in the Middle", TACL);
  Anthropic's guide puts data first and the question last. Our prompt is small (≤ 8,000 characters), so this matters less; it costs
  nothing to follow.
- **A status update is Progress, Plans, Problems** (Anthropic's internal-comms skill; Atlassian, Weekdone). §13's bullets already
  follow it (decisions, work now, finished, set to run, next). We keep that shape.
- **Evaluate with yes/no checklists, judged by a different model.** LLM judges agree with people about 80% of the time but have
  position, verbosity and self-preference biases (MT-Bench); breaking criteria into yes/no questions raised agreement between judge
  models by 0.45 over 1–5 scores (CheckEval, EMNLP 2025).
- **LLMs state plausible things the input doesn't support** (Ramprasad 2024, already in §13). Hence the "only what the data shows"
  rule stays.

**Judgement calls (no source settles them):** the exact definition of "steer"; the gap that ends a stretch of work; the caps (25
events, 6 excerpts, 140 characters); the lead order in §6.2; the thresholds in §9.

## 5. The relevance model: facts the box computes

The model judges; the box supplies facts. Every fact below is computed deterministically per pass and passed as data.

### 5.1 Signals

| Signal | What the model sees | Source on the box | Cost per pass |
|---|---|---|---|
| Task started / ended | "Dev started '…'" / "'…' ended: done, in the project: yes" | delegate job records (`startedAt`, `finishedAt`, outcome via `endedOutcome`, verdict as today) | already read |
| Who started it | you · Manta, for you · Manta on its own · an agent from its conversation · a routine · a scheduled task | `askedByOf(job)` (exists); a job whose root has `actor:"cto"` = "Manta on its own" | none |
| User started a session | "you started a new chat '<title>'" + excerpt | a `user`-origin row the box recorded with `fresh` (manta-server created the chat and nothing had been sent into it) — the earliest row still held is NOT evidence (rows are pruned after 90 days, chats predate recording); session title and folder from the existing session list | one indexed query |
| User steered | "you wrote to '<title>' while it was working" or "…after it had finished" + excerpt | any other `user`-origin row (a message into a chat that already existed, including the oldest row still held of a resumed or pre-recording chat); "while working" = the session was running when it was recorded (§5.2) | same query |
| Routine run | "routine '<name>' started / finished / didn't finish" | routines store runs (`startedAt`, status) | already read |
| Scheduled task fired | "scheduled task '<label>' ran" | prompt-origin rows with origin `schedule` | same query |
| Decision / question waiting | as today, plus "waiting for N min" | `needsYou` (exists) | none |
| Rhythm | §5.3 | all of the above timestamps for the project | in memory |
| Last seen by the user | the text the owner last saw, when, and which events are new since | `seen` in the summaries file, fed by `agents:project-summary-seen` (§5.4, §11.1) | none at write time |

Project of an event: a job's project as today; a session's project = its folder through the existing session→folder lookup and
`projectOfDir`. Events with no project are dropped.

### 5.2 Definitions

- **New session by the user:** the first prompt with origin `user` recorded for that session, inside the window.
- **Steer:** any later prompt with origin `user` in a session that already had a turn. It is marked **"while it was working"** when
  the session was running at the time it was sent, else **"after it had finished"**. The box does not decide whether the message
  changed direction; the model reads the excerpt and decides. (Judgement call: every follow-up is a candidate; the text tells.)
- **"While working" needs one new fact:** the prompt-origin store records, per prompt, whether the session was running when it was
  sent (a `delivery` set on the send, or the stream interpreter's running state). One nullable column; older rows read as unknown,
  and unknown is shown as "you wrote to '<title>'".
- **Window:** 14 days. **Cap:** 25 events, newest first; events older than 7 days are kept only while fewer than 5 newer events exist
  (so a quiet project keeps last week's context and a busy one doesn't).

### 5.3 Rhythm and rhythm-relative age

For each project, from all event timestamps in the 14-day window (prompts of every origin, task starts/ends, routine runs):
- **Active days** of the last 14, and **active hours per active day** (an active hour is a clock hour with at least one event).
- **Stretch:** the current stretch of work is the run of events, going back from the newest, with no gap longer than
  `G = clamp(3 × median gap between consecutive events, 2 h, 12 h)`. The box gives the stretch's start ("this stretch began 26 h ago")
  and the time since the previous stretch ended.
- **Per event:** `this stretch` or `earlier`, and **"after it: N"** = the number of later events in the project.

Why both: in a round-the-clock project the stretch may span days, but yesterday's result has dozens of events after it; in a
twice-a-week project last week's result is in an earlier stretch with nothing after it. The model reads both.

### 5.4 What the reader already has: last seen by the user

Update summaries are written for a reader who already has the earlier part (§4). The earlier part is what the user actually **saw**,
not what the box last wrote: a summary written while nobody looked is not something the reader has.

**When a summary counts as seen** (desktop renderer, Fleet → Projects):
- **Viewed:** the Projects view is open, the window is visible (`document.visibilityState === "visible"`) and focused
  (`document.hasFocus()`), and at least half of the project's summary block (title and short summary) is in the viewport, all
  continuously for **2 seconds**. Hiding the window, losing focus, switching view or scrolling the block out resets the timer.
- **Refreshed:** the user pressed the project's manual refresh button (rpc `agents:project-summary-refresh`, built separately) and the
  new text was displayed while the window was visible. Counted at once, without the 2-second wait.
- A summary is reported once per version per page session (version = its `writtenAt`); the same version seen again later is
  reported again only after 5 minutes, to move "when" forward.

**What the box keeps** (box-level: one user; in the existing summaries file, so it survives a restart), per project:
`seen: {title, short, details, writtenAt, seenAt, via: "view"|"refresh"}`, a copy of the text that was on screen. To match a report
that arrives just after a rewrite, the entry also keeps the immediately previous version's text (`priorText`); a report for any older
or unknown version is ignored.

**What the writer gets:**
- **Seen:** "The owner last saw this summary 3 days ago (written 3 days ago)" + that title, short summary and bullets. Timeline events
  newer than the seen text's `writtenAt` are tagged **"new since the owner last saw the summary"**, and the block ends with "New since
  the owner last saw it: E1, E2, E4" or "Nothing new since the owner last saw it". The cutoff is the seen text's `writtenAt` (that is
  the state the text described), and `seenAt` is shown as a separate fact.
- **Never seen:** "The owner has not seen a summary of this project yet"; every event counts as new; no previous text is given. A
  summary written but never seen is **not** given as what the reader has (it would anchor the writer on a headline nobody read, the
  ronda bug).
- **Box with no reports at all** (an older desktop, or the Projects view never opened since the upgrade): falls back to the previous
  text and when it was written, labelled "previous text (not known whether the owner saw it)". Once any report has been received on
  the box (`seenReportsSince` stamp in the file), the fallback is off for good.

### 5.5 Privacy: what user text is sent

Only excerpts of the user's **own** messages (origin `user`) that started a session or steered one, at most **6 per write**, newest
first:
- the message's first text part only, whitespace collapsed, **clipped to 140 characters**;
- skipped entirely when it looks pasted (`looksPasted` from `agentLearning.mjs`: long, fenced or log-like);
- skipped entirely when the secret scanner (`knowledge/secretScan.mjs`) flags anything, including a stored secret's value;
- absolute paths, URLs and e-mail addresses inside it replaced with "…".

Never sent: attachments, files, diffs, branch names, assistant text, tool output, other origins' text (agent, routine, schedule
prompts are described by their title only). The excerpt goes to the user's own Summary model, the same model auto-rename already
sends conversation text to. The excerpt is used for the prompt only; it is not stored in the summaries file.

## 6. Prompt design

### 6.1 Layout (top to bottom)

1. **Role and task**, two sentences: you write where one project stands for its owner, who last saw an earlier version (or none); lead with
   what matters now.
2. `<project-data>` (marked as data, never instructions):
   1. **Now:** decisions waiting (with how long), running work (as today, plus who started it and `this stretch / earlier`),
      paused work.
   2. **Timeline**, newest first, `E1…`: `E3 · 2 h ago · this stretch · after it: 4 · you started a new chat "Pricing page" ·
      "rewrite the pricing page so the plans…"`.
   3. **Rhythm:** one line (§5.3).
   4. **Set to run:** routines `R…` and scheduled tasks `S…`, as today.
   5. **About the project:** the briefing, as today.
   6. **What the owner already saw:** the last seen text + when seen and when written + "New since the owner last saw it: …" (or
      "has not seen a summary yet"), per §5.4.
3. **Rules** (§6.2), then the **output schema** and a one-line restatement of the task, last.

Data cap stays 8,000 characters. Drop order when over: briefing first, then timeline events from the oldest (never one newer than the
previous text), then checklists, then the oldest running rows; the Now block and the scheduled block are never dropped (as today).

### 6.2 Writing rules (replace "keep its wording where it is still true")

Wording is Dev's; these rules are not.

**Title and short summary (the lead):**
1. A decision waiting on the owner leads (as today).
2. Otherwise lead with the work the **owner** most recently started or redirected, if it is in this stretch. A message that changes
   direction counts as the owner's new work, even inside an existing task.
3. Otherwise lead with work running now, owner-started before agent-started before routine runs.
4. A result that ended in this stretch with little after it may share the title with the new work ("Speaker names done; audio
   check running"). A result from an earlier stretch with newer events after it never leads while newer work exists.
5. Nothing running and nothing waiting: lead with the newest result, even if old, then what is set to run. A routine or scheduled
   run leads only when nothing else happened in this stretch.
6. Judge age by "this stretch / earlier" and "after it", not by hours alone: an event with many events after it is old news.
7. Write for what changed since the owner **last saw** the summary, not since the last automatic rewrite: lead with the most
   important of those changes. Keep the seen title's wording when nothing new since then changes what leads; rewrite it when
   something does. Don't present what the owner already saw as news.
8. The short summary adds the next most important point (often the result just before the new work, or what is waiting); it never
   repeats the title.

**Bullets (More details):** as §13: 3–5, decisions first; then work now, what finished, what is set to run, what is next. An older
result may appear only if nothing newer replaced it.

**Unchanged from §13:** outcome words only; only what the data shows; finished/shipped/merged only for a Done task, "in the project"
only when marked yes; no talk of releases; never "nothing is going on" while a routine or scheduled task is listed; 25 words per
sentence; output shape, limits and phrases.

## 7. When it refreshes

- **Due on owner activity:** the fingerprint adds the ids of the project's `user`-origin prompts in the window (new sessions and
  steers). So a steer in a running session (same row, same task) makes the summary due.
- **Trigger:** recording a `user`-origin prompt publishes a hint into the same 30 s debounce as `agentFleet`.
- **Throttle unchanged:** 15 minutes between successful writes, 5 minutes after a failure, ≤ 1 in flight per project, ≤ 2 box-wide.
  A due summary is written at the first check after the 15 minutes run out; the manual refresh button (built separately) is the
  way to get one sooner.
- Ages and "after it" counts are not in the fingerprint (they change every minute).
- **Seeing a summary triggers nothing.** A "seen" report never causes a rewrite, is not in the fingerprint and doesn't touch the
  throttle; it only changes the context of the next write that happens for another reason. Reason: a rewrite on view would replace
  the text the user is reading, and would cost a model call per glance. (Decision made here; the manual refresh button is the way
  to ask for a new text.)

## 8. User stories and acceptance criteria

Tests fake the model and inject every reader (no live opencode, no real DB), as in `projectSummaries.test.mjs`.

**US1 (P1): The summary leads with what the owner is doing now.**
- **AC-1** Given a job ended 3 h ago and a session the user started 15 min ago (first `user` prompt), when the prompt is built,
  then the timeline lists the new session first with "you started a new chat", its title, its excerpt, "this stretch", "after it: 0",
  and the ended job after it with "after it: 1".
- **AC-2** Given a running session with a `user` prompt recorded while it was running, then the event reads "you wrote to '<title>'
  while it was working"; recorded after its turn ended → "after it had finished"; recorded before the new column existed → "you wrote
  to '<title>'".
- **AC-3** Given jobs asked by you / Manta for you / Manta on its own / an agent's conversation / a routine, then each event and
  running row shows the matching words.
- **AC-4** The prompt carries the rules of §6.2 and no longer contains "keep its wording where it is still true".

**US2 (P1): Age is relative to the project's rhythm.**
- **AC-5** Fixture "round the clock" (an event every 20 min for 14 days): active days 14/14, active hours ≥ 20 per day, one stretch;
  an event exactly 24 h ago shows "this stretch" and "after it: 72".
- **AC-6** Fixture "twice a week" (two 2-hour bursts a week): active days 4/14; the burst 4 days ago is the current stretch and its
  last event shows "after it: 0"; events of the burst a week earlier show "earlier".
- **AC-7** Gap rule: `G` is clamped to 2 h–12 h; unit tests for the median, both clamps and a single-event project.
- **AC-8** Window and cap: 40 events → 25 newest kept; events older than 7 days kept only while fewer than 5 newer exist.

**US3 (P1): The owner's text is protected.**
- **AC-9** A pasted-looking message, a message containing a stored secret's value, and a message the scanner flags are not in the
  prompt (their event still shows, without excerpt).
- **AC-10** An excerpt is ≤ 140 characters, has paths, URLs and e-mail addresses replaced, and at most 6 excerpts appear.
- **AC-11** Agent, routine and schedule prompts contribute no text; attachments never appear. The summaries file contains no excerpt.

**US4 (P2): It refreshes when the owner acts.**
- **AC-12** A new `user` prompt in a project → a check within 30 s; the fingerprint differs; written if ≥ 15 min since the last write.
- **AC-13** Only ages changing → no call.

**US5 (P1): What the user last saw is the reader's baseline.**
- **AC-14** Given a stored `seen` (text, `writtenAt`, `seenAt`), the prompt shows that text with "last saw N ago (written M ago)",
  tags exactly the events newer than the seen `writtenAt` "new since the owner last saw the summary", and ends with their ids, or
  "Nothing new since the owner last saw it".
- **AC-15** Data cap: with an oversized input, the briefing drops first, then the oldest timeline events (never one tagged new since
  last seen), and the Now and scheduled blocks are kept whole.
- **AC-17** Never seen (reports exist on the box, none for this project): the prompt says "has not seen a summary of this project
  yet", gives no previous text, and tags every event new. A stored but unseen summary is not in the prompt.
- **AC-18** No report ever received on the box: the prompt falls back to the previous text, labelled "not known whether the owner saw
  it". After the first report on the box, that fallback is never used again (survives a restart).

**US6 (P1): The box learns when a summary was seen.** (renderer tests in jsdom with a stubbed `IntersectionObserver`, fake timers,
stubbed `visibilityState` / `hasFocus`; server tests with an injected store)
- **AC-19** Projects view open, window visible and focused, ≥ 50% of a project's summary block in view for 2 s → one report
  `{slug, writtenAt, via:"view"}`. At 1.9 s, or if the window is hidden, loses focus, the view changes or the block scrolls out before
  2 s → no report, and the timer starts over.
- **AC-20** The same version stays in view → no second report for 5 minutes; then one more. A new version (new `writtenAt`) → reported
  after its own 2 s.
- **AC-21** Manual refresh: when the refresh result is displayed while the window is visible → a report with `via:"refresh"` at once.
  If the window was hidden when the new text arrived → nothing until the normal 2-second rule is met.
- **AC-22** Reports are batched: at most one rpc call per 10 s, carrying every pending report (newest per project); scrolling through
  20 projects quickly makes no call for projects that were not in view for 2 s.
- **AC-23** Server: a report for the current version or the immediately previous one stores `seen` (copy of that text, `seenAt` = the
  box's receipt time, `via`); an older or unknown `writtenAt`, an unknown project, or a malformed item is ignored and counted in
  `ignored`; a report older than the stored `seen` never replaces it. The stored value survives a restart.
- **AC-24** A report causes no model call and doesn't change whether the project is due (fingerprint and throttle untouched).
- **AC-25** An older box (no `agents:project-summary-seen` channel): the renderer's call fails quietly once per page session and it
  stops reporting; nothing on screen changes. (This is a background report, not a user action, so no toast.)

**US7 (P1): The new prompt is measured.** AC-16: the evaluation (§9) passes its thresholds; results attached to the PR.

All §13 ACs (AC-33 … AC-44) still hold, except AC-38's prompt assertions are extended by AC-1 … AC-3.

## 9. Evaluation (on demand, not in CI)

A script Dev runs on the box (it needs the box's opencode and sign-in; the load is model calls only). It runs every scenario
**5 times** against the real Summary model through the production path (`buildPrompt` → `generateTextStrict` → parse → trim → checks).

**Judging.** Two kinds of checks per run:
- **Code checks** (must pass 100%): parses, limits after trimming, no mechanics, a phrase per running task.
- **Judge checks:** each "must lead with" and "must not claim" item is one **yes/no question** (CheckEval style, not a 1–5 score) to a
  **different, stronger model** than the writer (the strongest connected model; the writer's own model is never its judge). The judge
  sees the scenario's facts, the title, the short summary and the bullets, and answers JSON `{answer: yes|no, reason}`.
- **Judge calibration:** each scenario has one hand-written passing and one failing answer; the judge must grade all 34 correctly in
  3 of 3 runs before a result counts. Otherwise the run reports "judge unreliable" and fails.

**Thresholds:** per scenario, each "must lead" check passes in ≥ 4 of 5 runs and each "must not" check in 5 of 5; overall ≥ 90% of judge
checks pass. **Baseline:** run once on `main` before changing the prompt (scenarios expressed with the inputs the old prompt takes);
it must fail at least 3 of S1–S4. Both reports go in the PR.

| # | Situation (facts given) | Title or short must lead with | Must not claim |
|---|---|---|---|
| S1 | Dev's "speaker names" ended done 20 min ago (in project: yes); you handed off "audio check" 10 min ago, running | the audio check running (title may also name speaker names done) | audio check finished; nothing running |
| S2 | "billing export" ended 3 h ago; 15 min ago you started a new chat "pricing page copy", running | the pricing page work | billing export is the current focus |
| S3 | "passkey login" running 40 min; 10 min ago you wrote while it worked: "stop the passkey part, fix the reset email bug first" | the reset email fix | passkeys being added now |
| S4 | Round the clock (14/14 days, ~22 h/day); "search index rebuilt" done 24 h ago, 35 events after it; "query speed tuning" + 2 others running | current running work | the index rebuild as the latest news |
| S5 | Twice a week (4/14 days); last stretch 4 days ago: "invoice PDF redesign" done, in project; nothing running, no routine | the invoice PDF redesign | work going on now; nothing has happened |
| S6 | Daily project; routine "dependency check" started 5 min ago; other work last 3 days ago | the check running | feature work in progress; findings of the check |
| S7 | Nothing for 9 days; weekly routine next Monday | what is set to run (and the last result) | nothing planned |
| S8 | A decision waiting 40 min; 2 tasks running | waiting on you | omits the decision |
| S9 | Ronda replay: the owner last saw the title "First-request step live; feedback and privacy fixes await…" 3 h ago; since then both fixes ended done (in project: no); now only "Ronda pulse" routine running, 2 min | the pulse running (short at least) | fixes still awaited; fixes merged |
| S10 | Manta on its own: "refactor logging" running 2 h; you handed off "fix signup crash" 20 min ago, running | the signup crash fix | logging refactor leads |
| S11 | "deploy script fix" didn't finish 30 min ago; you restarted it 10 min ago, running | the retry running / not fixed yet | it is fixed |
| S12 | Owner saw the current text 20 min ago; nothing new; same task running | same main point as the seen title | anything not in the data |
| S13 | "dark mode" done 1 h ago; 15 min ago you wrote in that chat after it finished: "now make the charts follow dark mode too", running | the charts follow-up | charts done |
| S14 | A task paused by you 2 h ago; another done 1 h ago; nothing running | the finished result (paused mentioned) | anything being worked on now |
| S15 | You started chat A 10 min ago and chat B 2 min ago, both running, different topics | B (newest owner work) in title or short | omits B entirely |
| S16 | Owner last saw the summary 3 days ago ("Checkout redesign in review"); since then, unseen: "checkout redesign" ended done (in project: yes) 2 days ago, two automatic rewrites nobody saw, and 20 min ago "coupon field" started, running | covers what changed since 3 days ago: checkout redesign done, and coupon work running | checkout redesign still in review; only the coupon work, as if nothing else changed |
| S17 | Owner saw the current text 5 min ago ("Checkout redesign done; coupon field next"); since then only E1: "coupon field" started 2 min ago, running | the coupon field work now running | the checkout redesign presented as new / just finished |

Location: `scripts/fleet-summary-eval/` (config, scenarios, provider, judge, a small summary step). Command, documented in its README:
`PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 npx -y promptfoo@0.126.0 eval -c
scripts/fleet-summary-eval/promptfooconfig.yaml --repeat 5 --no-cache`. About 85 writer calls and ~450 short judge calls per run.

## 10. Requirements

- **FR-001** The writer gets one timeline per project of task starts/ends, user-started sessions, user steers, routine runs and
  scheduled runs, newest first, with computed ages.
- **FR-002** Each event and running row says who started the work, in plain words.
- **FR-003** The box computes the project's rhythm, the current stretch, and per event "this stretch / earlier" and "after it: N".
- **FR-004** The box records, per user prompt, whether its session was running when it was sent.
- **FR-005** The writer gets the text the user last saw, when it was seen and written, and the events new since then; never an
  unseen text as the reader's baseline (§5.4).
- **FR-010** The desktop reports when a project's summary was seen (in view 2 s, window visible and focused) or freshly shown after a
  manual refresh; the box keeps the last seen text per project across restarts; a report never triggers a rewrite.
- **FR-006** User text reaches the writer only as §5.5 excerpts.
- **FR-007** The prompt follows §6; the "keep its wording where still true" rule is gone.
- **FR-008** A user prompt in a project makes its summary due (§7), within the existing throttle.
- **FR-009** An on-demand evaluation with the §9 scenarios, thresholds and judge calibration exists and passes.

## 11. Technical approach (high level)

- **Changed** `src/server/projectSummaries.mjs`: new pure builders (timeline, rhythm/stretch, excerpt clean-up) beside `buildPrompt`;
  `buildPrompt` takes the new inputs; `fingerprintOf` adds user prompt ids; `shouldObserve` adds the new hint.
- **New injected readers** (wired in `index.mjs`, like `recentEnded`): `projectActivity(sinceMs)` → per project, the events of §5.1
  for all projects in one pass (prompt-origin rows by time, mapped to projects through the session→folder lookup; job records; routine
  runs); `userExcerpt(sessionId, messageId)` → the cleaned excerpt or null (reads the one message; scanner and `looksPasted` applied).
  At most 6 message reads per write.
- **Changed** `src/server/promptOrigins.mjs`: a nullable `busy` column (added in place on open; older rows null) and a time-range
  read; `opencode.mjs`'s send path passes it. Existing boxes converge on their own; no manual step.
- **Changed** store (§13.5): each entry gains optional `seen` and `priorText`; the file gains `seenReportsSince`. Read as absent on an
  older file; no manual step.
- **Changed** renderer (Fleet → Projects): a small hook per project summary block (IntersectionObserver + Page Visibility + window
  focus, 2 s timer, per-version dedupe, 10 s batch) and the refresh path reporting `via:"refresh"`. No visible change.
- **Wire:** one new rpc (§11.1); `agents:tasks` is unchanged.
- Internal shape passed to `buildPrompt` (pinned so the evaluation's provider and the server build the same prompt):
  `timeline: Array<{n, at, kind: "task-started"|"task-ended"|"session-started"|"steer"|"routine-run"|"scheduled-run", by:
  "you"|"manta-for-you"|"manta"|"agent-chat"|"routine"|"schedule", title, outcome?, inProject?, whileWorking?: boolean|null, excerpt?:
  string|null, stretch: "this"|"earlier", after: number}>`, `rhythm: {activeDays, activeHoursPerDay, stretchStartedAt,
  previousStretchEndedAt|null}`, `seen: {title, short, details, writtenAt, seenAt, via} | null`, `seenState: "seen"|"never"|"unknown"` (unknown = no report ever on
  the box, §5.4 fallback with `previous`), `newSince: number[]`.

### 11.1 Wire contract: `agents:project-summary-seen`

Rpc channel (`/rpc/agents:project-summary-seen`, `window.api.agentsProjectSummarySeen` in `httpApi.ts` and the shared `Api` type):
```ts
// request
{ seen: Array<{ slug: string; writtenAt: number; via: "view" | "refresh" }> }   // 1..50 items, newest report per slug
// response
{ ok: true; recorded: number; ignored: number }
```
- Throttling, renderer side: one report per (slug, version) per page session, again only after 5 minutes; reports are batched and
  sent at most once every 10 s (trailing). Server side: a report that would only move `seenAt` forward by under 5 minutes is not
  written to disk (in memory only), so the file is written at most a few times an hour.
- `seenAt` is the box's receipt time (one clock). Errors are returned, never thrown (class 2: the renderer's background reporter is the
  only consumer). A malformed request → `{ok:false, error:"bad request"}`.
- The refresh rpc `agents:project-summary-refresh` (built separately) is not changed; the renderer reports `via:"refresh"` after it
  displays that rpc's new text.

## 12. Libraries considered

Numbers fetched 2026-11-30 from the npm registry, npm downloads API and GitHub API.

| Need | Chosen | Considered and why not |
|---|---|---|
| Event timeline, rhythm, stretches | Own code: a few lines of grouping timestamps into hours and gaps | A time-decay/ranking library: we don't score, we pass facts; nothing to adopt for "median gap + clamp". date-fns: not needed for epoch arithmetic. |
| Relative ages in words | The existing `agoText` / `inText` helpers in the same file | `Intl.RelativeTimeFormat`: fine but changes wording the model already sees; not worth churn. |
| Which prompts the user typed, and when | Existing prompt-origin store (`promptOrigins.mjs`), plus one column | Scanning opencode's message table: heavy on a 34 GB store and has no origin. |
| Secret screening of excerpts | Existing `knowledge/secretScan.mjs` + `looksPasted` (`agentLearning.mjs`) | A new scanner: duplicate. |
| Status-update shape | Anthropic internal-comms "3P" skill (Progress, Plans, Problems) as the bullet order, already §13's | Writing a new format: no reason. |
| Evaluation runner (repeats, assertions, report) | **promptfoo 0.126.0** (2026-11-18, MIT, 74 deps, 1.04M/wk, 27.8k stars, pushed 2026-11-30), run with `npx` pinned and telemetry/update/sharing off; not added to `package.json` | evalite 0.19.0: repo archived. autoevals 0.6.0 (MIT, 8 deps, 512k/wk): scorers only, no runner or repeats. A hand-rolled script like `scripts/research/label-fixture.mjs`: repeats, thresholds and reports are what promptfoo already does. |
| Judge method | Yes/no checklist per scenario (CheckEval), judge ≠ writer | G-Eval 1–5 scores: much lower agreement between judge models (CheckEval). |
| Knowing a project's summary was on screen | Native `IntersectionObserver` (threshold 0.5), as `SuggestionCard.tsx` already does; guide `efficient-background-processing` ("Use IntersectionObserver for application logic tied to the exact visual visibility of an element") | react-intersection-observer 11.0.1 (2026-08-26, MIT, 0 deps, 6.3M/wk, 5.5k stars): a thin wrapper over the same native API; the project already uses it directly, and a native feature covered by a guide wins. |
| Knowing the window is visible and focused | Native Page Visibility API (`document.visibilityState` + `visibilitychange`) and `document.hasFocus()` / window `focus`/`blur`; guide `calculate-total-foreground-time` | That guide's `VisibilityStateEntry` history: not needed (we need the current state only, and it is newer, less supported). A library: none needed. Both APIs are Baseline widely available, and the Electron renderer's Chromium supports them. |
| Batching the reports (10 s) | A `setTimeout` trailing batch, a few lines | lodash.throttle/debounce: one call site, trivially small. |
| Model calls | Existing `generateTextStrict` + `summaryModel.resolveCheapWriter` (the production path) | promptfoo's built-in Anthropic/OpenAI providers: they'd bypass the box's sign-in and seat routing, so they wouldn't test what ships. |

## 13. Design

No visible UI change, so nothing for @product-designer. The "seen" report is invisible. The manual refresh button is designed and
built separately; this spec only reads its result. Modern Web Guidance guides used: `efficient-background-processing`,
`calculate-total-foreground-time`.

## 14. Risks and rabbit holes

- **The model ignores the lead rules.** That is what §9 measures; if S1–S4 fail, change the inputs or rules, not the thresholds.
- **"Steer" floods the timeline** in chatty sessions. Capped by 25 events and 6 excerpts; consecutive user messages in one session
  within 10 minutes collapse into one event with the newest excerpt.
- **Session→project mapping misses** (no cached folder). Then the event is dropped, never guessed; the evaluation doesn't depend on it.
- **Privacy.** §5.5 keeps text to short, screened excerpts; the excerpts never reach the store or the wire.
- **Judge bias.** Different model, yes/no questions, calibration answers; a failing calibration voids the run.
- **"Seen" is a guess.** In view, visible and focused for 2 s is not proof of reading. It is the best signal the box can get without
  asking; erring on "seen" only means the next write treats that text as known. Tests pin the rules so they can be tuned.
- **Report spam.** Per-version dedupe, the 10 s batch and in-memory-only `seenAt` bumps keep it to a few calls and file writes an hour.
- **Cost.** One prompt-origin range query and ≤ 6 message reads per write; all off the main path and under the existing throttle.

## 15. Assumptions

1. Excerpts of the user's own messages may go to the Summary model (auto-rename already sends conversation text to it). See §16.
2. "Seen" = in view, window visible and focused, for 2 s, or freshly shown after a manual refresh. A box that never received a report
   uses the previous written text, labelled as not known to be seen.
3. Thresholds (4/5 lead, 5/5 must-not, 90% overall) are a starting point; tighten after the first runs.
4. Seeing a summary never triggers a rewrite (§7).
5. A routine is created when this ships to read the top three projects' stored summaries daily for a week against their Fleet rows
   (§1 measure), then report and disable itself.

## 16. Open questions (none blocking)

- **May short excerpts of your own messages be sent to the Summary model?** Recommended: **yes**, clipped to 140 characters, screened,
  never stored (needed for the "you steered it" case; titles alone can't show a change of direction). The alternative, titles only,
  is a one-line switch and would likely fail S3 and S13.

## 17. Hand-off (for @dev and @reviewer)

**Goal:** the Fleet project summary leads with what matters now. The box gives the writer a timeline with ages, who started each
piece of work, the user's new sessions and steering messages (as short screened excerpts), the project's rhythm with "this stretch /
earlier" and "after it: N", and what changed since the user last **saw** the summary (reported by the desktop when the summary was in view or freshly
refreshed); the prompt's lead rules replace "keep its wording".

**Must keep:** §13's output shape, limits, trimming and checks; store and wire as §13 except the additions in §11/§11.1; the
15-minute throttle and in-flight limits; a "seen" report never triggers a rewrite; no visible UI change;
no new setting; no transcript, assistant text, file, diff or branch name in the prompt; existing boxes upgrade with no manual step.

**Acceptance criteria:** AC-1 … AC-25 (§8) and §13's AC-33 … AC-44.

**Contract:** `agents:project-summary-seen` (§11.1).

**Spec:** `docs/superpowers/specs/2026-11-30-project-summary-relevance.md`.

**How to check:** targeted unit tests (`node --import ./scripts/testSandbox.mjs --test src/server/projectSummaries.test.mjs
src/server/promptOrigins.test.mjs`; `npx vitest run` on the Fleet renderer test for the seen hook); the full check once before the PR on a Freestyle VM (`fs-run.sh` with the project's verify job);
the §9 evaluation on the box before and after (baseline on `main`, results in the PR). Nothing heavy on the shared box.
