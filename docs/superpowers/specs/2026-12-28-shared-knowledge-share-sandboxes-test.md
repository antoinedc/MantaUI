# Shared knowledge: its own share, sandbox tasks, then a test

Approved by the user on 28 Dec 2026, in this order. Read at `8dc5cae2`; box figures read 28 Dec, read-only. Steps 1 and 2 are separate
pull requests and can be built in parallel (no shared file). Step 3 is built after both are merged.

Not approved, so not in scope: a new setting, control, screen or workflow step; raising the 5% / 10% limits.

## Step 1. Own share

**Root cause, CONFIRMED** (`src/server/backgroundBudget.mjs`). Tracker work is ESSENTIAL: `planDecision` never refuses it for the share.
But `record()` adds its tokens to the one counter per plan window (`bgTokensSinceTick`, then `bgPct`) that every other work type is
checked against. The tracker fills the share, passes, and everything else is refused with `level-cap`.

- Last 14 days: tracker 7.85 billion tokens, knowledge 37 million. About 26,000 `level-cap` refusals of knowledge work.
- Rivals ruled out: the evidence log gives the reason on each refusal, and knowledge's own use was far below the cap (35.6 M tokens in
  14 days on Claude, at 22 M tokens per 1% of the week: under 1% a week).

| Option | Verdict |
|---|---|
| Stop counting tracker work for everyone | One counter fewer, but it also frees agent trials, topic sorting and context texts. Wider than approved. |
| **A second counter per window for knowledge only, same level limits** | **Chosen.** Only knowledge's check changes. |
| A smaller knowledge share (2% / 5%) | Lower total, but on the small plan that runs capture 2% of a week is about 2 M tokens, and capture alone used 2 to 8 M a week in normal weeks. It would starve again. |

**The exact limits** (existing levels, now for knowledge alone; larger jobs keep their 60% ceiling):

| Level | Weekly window | Any other window |
|---|---|---|
| Off | 0 | 0 |
| Light | 2% | 5% |
| Normal (default) | 5% | 10% |

**Worst-case total, in plain words.** On Normal, shared knowledge may use up to 5% of a week and 10% of a shorter window, whatever the
tracker used. Other background work still stops when all background work together reaches 5% / 10%. So everything except the tracker can
reach **10% of a week and 20% of a shorter window**, where it was 5% and 10% (Light: 4% and 10%). The tracker comes on top and has no
share limit, today or after. Calls already running can overshoot slightly, as today. Expected real use is far lower: about 1% of a Claude week.

- **Other work the tracker blocks**: agent trials, learning from corrections, topic sorting, context texts. Unchanged: still blocked.
- **Still stops knowledge**: Off, plan used up, plan busy (over 70%), on pace to run out. On this box the small plan's monthly window is at
  92%; if "keep running when busy" is off, capture on that plan stays paused until about 10 Jan for that reason. The live check reads which.
- **API keys**: the daily dollar cap stays shared, so the tracker can still use it up. Separating it would raise real spend: not proposed.
- **On update**: no migration and no manual step. The new counter is missing in stored windows and reads as 0, so knowledge starts with a
  full share in windows already open. An older version ignores the field.
- **Text**: the background-work card may say background work used its share while knowledge continues. True for the rest; left as is.

## Step 2. Sandbox tasks

**What they get today** (1,432 sandbox conversations since 24 Dec):

| Part | Today | Evidence |
|---|---|---|
| Starting notes | **Yes, mostly** | Fetch and receipt seen in the coordinator's live call log. Of 1,136 tasks that got going, 1,015 (89%) confirmed them, 120 were sent them too late, 1 had none. |
| Search, read | **No** | The path to the box exists and is allowed (`src/coordinator/workers/tools.mjs`), but the tasks' rules deny every tool not listed and the two are not listed (`SPECIALIST_TASK_TOOLS`, `src/shared/researchTools.mjs`). |
| Write a note | **No** | Neither in the rules nor in the allowed path. Not asked for, stays so. |

Agent tasks on the box itself have the same gap: they share those rules. The 9% who searched were chats.

**A privacy gap to close in the same change.** Notes are scanned for secrets when written, but text from the project's own old
conversations is returned unscanned (`search.mjs`, `shown`), as is the briefing. "All projects" searches would also send other projects' pages.
Harmless on the box, not when the answer leaves it.

**Approach**

1. Add the two tools to the shared task rules. One line, same rules on the box and in a sandbox, because a task can move between them.
2. The path stays: sandbox → its authenticated link → coordinator, which checks the machine still holds that running task and writes in the
   session itself → the server's route, by a token only the coordinator has. A sandbox cannot name another task or project.
3. The server already knows such a call (`workers.authorizes(req)`). For those calls only, it applies the off-box rules:
   - Search covers the task's own project, whatever scope was asked. Other projects' pages and conversations are refused.
   - Common and user pages need the project's sharing setting to allow them **and** every contributing project to be set up for
     sandboxes. Unknown contributor: refused.
   - The starting notes carry no common pages; a task finds them by search, where the live rule applies.
   - **The secret scan runs on the box, on every text field, just before the answer leaves.** Scanner unavailable: nothing is sent.
4. A project not set up for sandboxes sends nothing: it has no tasks there, and rule 3 keeps its contributions out of others'.
5. Box unreachable: the notes are skipped, or the tool answers "carry on without it". The task goes on.

**Late notes and failed searches.** "Pending" means the server prepared notes and never got a receipt. In a sample of 250, 80% belonged to
tasks that ran, so they are mostly tasks **without** notes, not a bookkeeping gap. The likely cause is the plugin giving up after 1 second
(HYPOTHESIS: slow answers around task start; receipts take 3.4 s at the median from first fetch). It has improved: 60 to 90% pending
before 21 Dec, 4 to 15% since the 23rd. All 12 failed searches (of 79) and 2 failed reads had one cause: the server did not answer.
Smallest fixes, in brief 2: wait up to 3 seconds instead of 1 at the first request, and try a search or read once more when nothing answered.

## Step 3. The test

**What it can prove.** Whether a task's starting notes plus search and read make tasks cheaper or less corrected. Not the value of notes in
chats, nor of rules and preferences already written into instruction files: both groups keep those. The chat that writes the brief also has
notes, so part of the benefit reaches both groups and the measured effect is a low estimate.

| Question | Decision |
|---|---|
| Unit | The piece of work: the tracker item when there is one, else the task's first round. Fix rounds, retries and resumes inherit it. |
| Assignment | SHA-256 of the test's id + the unit's id; even first byte = notes, odd = without. Nothing about the work picks the group, and a restart gives the same answer. |
| Share without | **Half.** It gives the clearest answer in the time. A quarter would need a third more work for the same precision. |
| Withheld | Reference notes, search and read. Leaving search on would measure only the starting block. **The user's standing rules are always sent.** |
| Applies to | Agent and background tasks started during the test, on the box or a sandbox. Never chats or routines. |
| Compared | By assigned group, even if notes arrived late. Late notes (about 10%) shrink the effect by about that much. |
| Ending | Start and end dates are in the test's file. After the end the file is ignored and everyone gets notes, running tasks' searches included. |
| Other boxes | No file, no test. Only a maintainer's script on a box writes it: nothing in Settings, no box named in code. |
| Recorded in | Table `notes_trial` in `~/.manta/knowledge/state.sqlite`, one row per round, written before the task can ask for notes. |

**The two deciding numbers, fixed now**

1. **Cost per piece of work**: list-price dollars over all its rounds, compared as a ratio of geometric means. It covers tokens at their real weight.
   A unit with a round that used tokens but was recorded at $0 (`unpriced`: OpenAI work) is left out of this number, and the report gives how many per group.
2. **Corrected work**: share of units with at least one user message labelled `correction`, in the task itself or as the user's first message in
   the asking chat within 24 hours of its result. The existing weekly classifier labels them without knowing the group. Both groups are judged in
   the same weeks by the same model, so a model change can't favour one; the report splits by classifier to show it.

Supporting only: tokens, minutes, rounds per unit, share that received notes, share that searched, per project and agent.

**Verdict rule** (95% intervals)

| Result | Verdict |
|---|---|
| Cost at least 10% lower with notes, interval below zero, corrected work not clearly worse | Helps: keep it, look at the share |
| Corrected work lower, interval below zero, cost not more than 10% higher | Helps |
| Neither, and the cost interval excludes a 15% saving | No useful difference: shrink |
| Neither, and a 15% saving is still possible, or under 1,000 units, or under 80% of the notes group received notes | Not proven: say so, don't shrink on this alone |

**What two weeks can detect.** Spread of cost per round: 0.99 on the log scale (1,132 sandbox rounds, median $1.41). Volume: 1,132 rounds in
about 5 days, so about 3,100 in two weeks. How many units that makes is unknown (finished records are pruned), so a range. 80% power, 5% error:

| Units | Smallest cost difference | Smallest change in corrected work, if 10% is normal |
|---|---|---|
| 1,000 | 19% | 5.3 points |
| 2,000 | 13% | 3.8 points |
| 3,000 | 11% | 3.1 points |

**Two weeks is enough to find a large effect on cost, and too short for a small one or for a modest change in corrections.** At 134 corrections in
the last full week, only halving them or so would show. A 5% saving would need about 12,000 units, roughly two months or more. Assignment lasts
14 days; the report comes 3 to 10 days later, once the corrections pass has covered the test.

**Final queries** (read-only; the interval is computed from `n`, mean and variance of the logs: difference ± 1.96 × √(v₁/n₁ + v₂/n₂), then exp):

```sql
-- ~/.manta/knowledge/state.sqlite, opened with mode=ro. :trial, :start, :end from the routine.
-- 1. cost, tokens, time, rounds, one row per unit (take logs of usd > 0 per arm in the script, units with unpriced=1 left out)
SELECT unit, arm, SUM(usd) usd, SUM(tokens) tokens, SUM(ended_at-started_at)/60000.0 minutes, COUNT(*) rounds,
       MIN(ended_at IS NOT NULL) finished, MAX(COALESCE(tokens,0)>0 AND COALESCE(usd,0)=0) unpriced
FROM notes_trial WHERE trial=:trial AND started_at BETWEEN :start AND :end GROUP BY unit, arm;
-- 2. corrected units
WITH hit AS (
  SELECT t.unit, m.classifier FROM notes_trial t JOIN corr_msg m ON m.session_id=t.session_id AND m.label='correction' WHERE t.trial=:trial
  UNION
  SELECT t.unit, m.classifier FROM notes_trial t JOIN corr_msg m ON m.message_id=(
    SELECT x.message_id FROM corr_msg x WHERE x.session_id=t.parent_session_id AND x.at>t.ended_at AND x.at<=t.ended_at+86400000
    ORDER BY x.at LIMIT 1) AND m.label='correction' WHERE t.trial=:trial)
SELECT t.arm, COUNT(DISTINCT t.unit) units, COUNT(DISTINCT h.unit) corrected, GROUP_CONCAT(DISTINCT h.classifier) classifiers
FROM notes_trial t LEFT JOIN hit h ON h.unit=t.unit WHERE t.trial=:trial GROUP BY t.arm;
-- 3. did the notes arrive
SELECT t.arm, b.state, COUNT(*) FROM notes_trial t LEFT JOIN briefing_session b ON b.session_id=t.session_id
WHERE t.trial=:trial GROUP BY 1,2;
-- 4. must be empty: a unit in both groups
SELECT unit FROM notes_trial WHERE trial=:trial GROUP BY unit HAVING COUNT(DISTINCT arm)>1;
```

**End-of-test routine** (daily from 17 days after the start, until it has reported; the lead creates it when the test starts):

> Report the shared-knowledge test `<TRIAL ID>` on this box. It ran from `<START>` to `<END>` (epoch ms `<START MS>`, `<END MS>`), shipped in
> `<PR>`, commit `<SHA>`. Half of the pieces of work got no reference notes, search or read. Read-only: open `~/.manta/knowledge/state.sqlite`
> with mode=ro, never write, never scan opencode-v2.db. Run the four queries under "Final queries" in
> `docs/superpowers/specs/2026-12-28-shared-knowledge-share-sandboxes-test.md` and apply its verdict rule exactly; don't change thresholds after seeing
> data. First check: query 4 is empty; both groups are within 5 points of half; at least 1,000 finished units; at least 80% of the notes group
> received notes; the weekly corrections pass has covered the test (newest `corr_run.ran_at` more than 24 hours after `<END MS>`). If it hasn't and today is
> before `<START + 24 DAYS>`, report nothing and leave this routine on for tomorrow; from that date on, give the cost result and say corrections
> aren't ready. Leave units with `unpriced=1` out of the cost number and say how many there were per group. Baseline before the test: median cost per round `<$>`, log spread `<sd>`, rounds a day `<n>`, corrections a week
> `<n>`, notes received `<%>`, knowledge cost a day `<$>`. Report to the user in plain words: does it help, by how much with the range, what couldn't be told,
> and whether to keep, shrink or extend its share. Confirm that new tasks now get notes. Then disable this routine.

## Libraries considered

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Share counter | The existing budget module | A rate-limit library | The limit is a share of a provider's reported window; no general library reads that |
| Secret scan | `@secretlint/core` 14, already used here, plus the exact-value check | A second scanner | Two scanners give two verdicts; the existing one fails closed |
| Random groups | Node's SHA-256, as `shellCapTrial.mjs` does | A feature-flag or experiment service | A new vendor and data leaving the box, for one hash |
| Statistics | About 10 lines in the report | A statistics package | One interval formula |

No new dependency, so there are no candidate figures to compare.

## Brief 1 for @dev: own share for shared knowledge

**Goal.** Work the tracker does must no longer block shared knowledge. Knowledge gets its own counter per plan window, with the level's existing limits.

**Read first.** `AGENTS.md`; `src/server/backgroundBudget.mjs` and its test; step 1 above; sections 5, 6 and 17 of `docs/superpowers/specs/2026-11-17-background-work-budget.md`.

**Contracts**
- Knowledge work types, as one exported frozen list: `knowledge-capture`, `knowledge-corrections`, `knowledge-actions`, `knowledge-tidy`, `knowledge-trial`, `curator-notes`, `curator-rules`, `curator-skills`.
- Each window state gains `knowledgePct` and `knowledgeTokensSinceTick`; missing reads as 0. They are recorded, attributed in `tick`, zeroed and reset exactly where the `bg` pair is, including `fallbackTokens`.
- For those types, `planDecision` compares the knowledge figure with `levelCap`, also in the near-reset rule and in the `window` it reports. Every other type is decided as today, on the total, which still includes knowledge.
- The 60% ceiling for larger jobs, the plan-busy rules, `LEVEL_CAPS`, the dollar cap and `status()`'s shape don't change.

**Own**: `src/server/backgroundBudget.mjs`, `src/server/backgroundBudget.test.mjs`. **Don't touch**: `src/server/knowledge/`, the renderer, settings, anything in brief 2.

**Accept when tests show**
1. Tracker use far above the cap: knowledge allowed; `topic-sorting`, `context-text` and `agent-trial` still `level-cap`.
2. Knowledge at its own 5% weekly or 10% short: refused, with its own figure. Same for Light and Off.
3. Knowledge use still counts toward the others' total.
4. A stored state without the new fields loads and starts at 0; a window reset zeroes both; usage recorded while a plan can't be read is attributed later.
5. Plan used up, busy or on pace to run out still refuses knowledge.

**Verify.** While iterating: `npm run test:file -- src/server/backgroundBudget.test.mjs src/server/rpc.backgroundBudget.test.mjs src/server/knowledge/budget.test.mjs`.
Once at the end, on a Freestyle VM, never on this box: `~/.local/bin/fs-run.sh better-ui <worktree> 'npm ci && npm run typecheck && npm test'` in the background; the script deletes its VM, check that it did.

**Report**: commit, what changed in plain words, each acceptance point with its test, commands and results, anything not checked. Don't add features, files, docs or refactors that weren't asked for. No merge, no release.

**Live check after merge**: within a day, `background-budget.jsonl` shows knowledge `spend` rows and no knowledge `level-cap` row whose `bgPct` is the tracker's. If knowledge is still refused, report the reason (`window-busy` is a different rule).

## Brief 2 for @dev: shared knowledge in sandbox tasks

**Goal.** Agent tasks can search and read shared knowledge, also on sandbox machines of any provider, and what leaves the box obeys the off-box rules.

**Read first.** `AGENTS.md`; step 2 above; `src/coordinator/workers/tools.mjs`; `src/server/workers.mjs` (`fromMachine`, `authorizes`); `src/server/knowledge/{routes,search,briefing,sharing,secretScan,engine}.mjs`;
`src/shared/researchTools.mjs`; `docs/opencode-plugins-v2/manta/lib/briefing.ts` and `tools/knowledge.ts`; `src/coordinator/runs/settings.mjs` (`recipeOf`); `docs/repo-notes/tool-delegate.md`, `tool-codemode.md`.

**Contracts**
- `knowledge_search` and `knowledge_read` join `SPECIALIST_TASK_TOOLS`. Not `knowledge_note`.
- `index.mjs` passes `offBox: workers.authorizes(req)` to the knowledge route. It is never read from the request's arguments.
- With `offBox`, search uses only the caller's project. A page is allowed if it is the caller's own, or it is a common or user page the sharing mode allows and all its contributors (`curator_contrib.slug`) are set up for sandboxes. No contributor, or an unknown one: refused. Conversations: the caller's project only. Search and read use one shared check.
- "Set up for sandboxes" is an injected function over the box's own sandbox settings, built on `recipeOf`. No provider, path or project named in code.
- With `offBox`, every text in the answer (titles, snippets, bodies, messages, sources) goes through the scanner's `redact`, on the whole text before it is cut. Unavailable: search and read answer an ordinary "not available now, carry on" error, the briefing answers empty.
- The off-box briefing is precomputed beside the normal one, without common pages. The first request must not read the whole store.
- The first-request wait goes from 1 to 3 seconds; the retry after a failed fetch stays at 500 ms. A search or read that got **no answer** (not an HTTP error, not the 20 s timeout) is tried once more after 1 second.
- Calls from the box itself answer exactly as today.

**Own**: the files above except `src/coordinator/`, plus their tests and `index.mjs` where the route is called and the engine is built. `src/coordinator/` should need no change; if it does, say why. **Don't touch**: `backgroundBudget.mjs`, settings, the renderer, `GUIDANCE.md`.

**Accept when tests show**
1. An agent task's rules allow the two tools and still deny `knowledge_note`, read-only and worktree tasks alike.
2. A coordinator call finds and reads a page of its own project; `scope: "all"` returns no other project; a direct reference to another project's page or conversation is refused.
3. A secret planted in the project's own old conversation, in a page and in the briefing arrives redacted off the box; with the scanner unavailable nothing is sent.
4. A common page with a contributor not set up for sandboxes is refused; with all set up and sharing on, allowed; with sharing `private`, refused.
5. An `offBox` argument sent by a machine changes nothing.
6. A server that doesn't answer: the task's request still goes out, within the new wait.
7. The box's own answers are unchanged (existing tests untouched).

**Verify.** While iterating: `npm run test:file -- src/server/knowledge/search.test.mjs src/server/knowledge/briefing.test.mjs src/server/knowledge/contract.test.mjs src/server/knowledge/engine.test.mjs src/server/delegateV2Jobs.test.mjs src/coordinator/workers/tools.test.mjs scripts/opencode-v2/knowledge-plugin.test.mjs scripts/opencode-v2/codemode.test.mjs`.
Once at the end, on a Freestyle VM as in brief 1.

**Report**: as brief 1, plus one real answer before and after redaction, with a made-up secret. Don't add features, files, docs or refactors that weren't asked for. No merge, no release.

**Live check after merge and update**: one real sandbox task searches and reads a page; its calls show in the coordinator's log (kept about 10 minutes); over the next day at least 95% of sandbox tasks that got going confirm their notes.

## Brief 3 for @dev: the test (only after 1 and 2 are merged)

**Goal.** For a fixed time, half of the pieces of work run without reference notes, search and read, recorded so the queries above answer the question.

**Read first.** `AGENTS.md`; step 3 above; `src/server/shellCapTrial.mjs` and its uses in `delegate.mjs`; `src/server/knowledge/{briefing,engine,state}.mjs`; `afterJobEnded` in `index.mjs`.

**Contracts**
- `src/server/knowledge/notesTrial.mjs`: pure `armOf(trialId, unit)` → `notes` | `none`; `activeTrial(now)` reads `statePath("knowledge", "notes-trial.json")` `{id, startsAt, endsAt}`. Missing, invalid, longer than 31 days or outside its dates: no test.
- `scripts/knowledge-trial.mjs start --id <id> --days 14 | status | stop` writes that file. Never run by an install, update or the server.
- Unit: the tracker item's id, else the task's `rootJobId`. A unit whose first round began before the test stays out of it.
- Table `notes_trial(job_id PRIMARY KEY, trial, unit, arm, session_id, parent_session_id, slug, agent, place, started_at, ended_at, status, usd, tokens)`. The row exists before the session can ask for its notes: the plugin fetches as soon as a session is created, which is before the task is moved and pinned. The end fields are filled when the round ends, box and sandbox alike.
- Arm `none` while the test is active: the briefing holds only the user's standing rules, on and off the box; search and read answer "Shared knowledge isn't available for this task. Carry on without it."
- Any error in this code gives notes as usual and never blocks or delays a launch.

**Own**: the new module, script and their tests; the smallest hooks in `delegate.mjs`, `index.mjs`, `knowledge/briefing.mjs`, `engine.mjs`, `state.mjs`. **Don't touch**: the budget, settings, the renderer, the classifier.

**Accept when tests show**: same unit, same arm across a restart, a retry, a resume and a fix round by another agent; 10,000 ids split 50% ± 2; no file means byte-for-byte today's behaviour; standing rules reach both groups; a fetch that races the launch never gives notes to `none`; past `endsAt` everyone gets notes and search with no action; chats and routines are never assigned; the four queries run on a made-up store.

**Verify.** `npm run test:file -- <the new tests> src/server/knowledge/briefing.test.mjs src/server/delegateV2Jobs.test.mjs`, then the full check once on a Freestyle VM as in brief 1.

**Report**: as brief 1. Don't add features, files, docs or refactors that weren't asked for. No merge, no release; don't start the test.

**Before starting it**: steps 1 and 2 live for 3 days, notes received at 90% or more, knowledge calls running daily. Fill the routine's baseline from those days.

## On return

When @dev returns a branch, send it to @tech-lead for owner review with its commit.

## Not checked

- Whether "keep running when my plan is busy" is on for this box.
- The 1-second wait as the cause of late notes: the live check after step 2 settles it.
- Units per two weeks; hence the range.
