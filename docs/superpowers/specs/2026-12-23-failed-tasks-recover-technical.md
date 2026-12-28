# Failed tasks: recover, then ask (technical spec)

Design (approved 23 Dec 2026): `2026-12-23-failed-tasks-recover-then-ask.md`, mockup `docs/screens/failed-tasks/mockup.html`.
Earlier note: `docs/reviews/2026-12-22-fix-design-failed-tasks-recover.md`. Its briefs 1 to 3 are live; brief 4 is replaced (§12).
Read against `29504cd24f` and `origin/main` `e91bcc67c7`, plus this box's stores (read-only, 23 Dec, about 21:00).

**Choice: one small recovery ledger on the box owns every failure from its end to its outcome. The retries, Resume, question card and notifications that exist stay the ones that act.**

## 1. What the real records show

Failures that count today (9):

| Failure | Count | What really happened | With this spec |
|---|---|---|---|
| Routines, "Session folder … better-ui-debug-landing no longer exists" | 7 | The routines' own folder exists. The parent chat's folder is gone, and a new session starts in its parent's folder | Chat moved to the main folder, runs start |
| Buildium outreach, 30 min limit | 1 | All 7 emails had gone out. The run was cut off 1 min before it filed its report, and the report was then refused | Check settles it, no question |
| Ethernal #83, content refused | 1 | See below | One more try, then a question |

- **Not failures any more:** three tracker tasks cut off by a restart (#305, #333, Leasebot #384) had already left a commit, and their next step is waiting to start. The ledger must leave such work alone.
- **Refusals:** all 7 logged since 1 Dec were signed by one Claude organisation (Bannerman). The three repeats on that organisation were refused again. The owner's approval is on the other one (Ronda).
- **The refusal is typed.** OpenCode records `provider.content-filter`; our task record keeps only the sentence.
- **Sending can't be recognised from the command.** The outreach ran `python3 campaign.py run`, detached from its shell. No command pattern finds that, and the process can outlive the task.
- **A second actor woke the cut-off run.** 59 s after the time limit, the chat supervisor told the outreach session to "Keep going". It did no harm, but it could have sent twice.
- **Neighbours of the folder case:** 9 routine failures on 15 to 17 Dec ("Box has no folder"), 1 on 21 Dec ("could not resolve the tmux session").

Root causes: **CONFIRMED** for the folder, the refusals and the outreach (history, account log, code).

## 2. Decisions on the eight points

1. **Cause and group:** a closed list of causes, taken from typed facts and confirmed by a check (§4).
2. **Already sent:** a read-only check of the run's own record and files. Not known means "may have" (§5).
3. **Routine runs** resume like handed-off tasks, in the same session, once per run (brief 4).
4. **Missing folder:** the parent chat is moved when it is about to be used (§6). The other 318 sessions are not touched.
5. **Groups:** one question row with members; the answer is applied to each member once (§7).
6. **Already failed at the update:** the ordinary sweep adopts them, without notifications (§9).
7. **iPhone:** additive fields only, plus one small change in the current app (§8).
8. **Sandbox machines:** seam only (§10).

## 3. States and transitions

One ledger row per failing piece of work (its item, else its root task), not per run. A retry that fails updates the same row and doesn't restart the clock.

| From | Event | To |
|---|---|---|
| none | A run ends failed, or never started | `recovering`, or `asking` when only the user can decide |
| `recovering` | A new run of the work is live | `retrying` (drawn as a normal running row) |
| `retrying` | That run succeeds / fails | `settled: fixed` / back to `recovering`, or `asking` if the clock has run out |
| `recovering` | The check proves everything went out | `settled: already-done` |
| `recovering` | The person or lead closes or restarts the item, or its next step is waiting or running | `settled: superseded` |
| `recovering` | Clock out, or nothing left to try | `asking` |
| `asking` | Answer sent | `acting` ("Manta is acting on your answer") |
| `asking` | Dismissed | `settled: dismissed` |
| `asking` | The cause goes away (signed in again, folder back) | `recovering` |
| `acting` | The action started / was refused | `retrying` or `settled: answered` / `asking` again, without that option |

**Clock.** It starts at the first failure: 4 h, or 10 min once a step may have gone out. It is read only while no run is live, so a working retry is never cut.
- A wait for a plan limit stops the clock. It is shown as Waiting, as today.
- **Waiting for a free slot:** after 4 h the row stops saying Recovering and becomes an ordinary queued task. There is nothing to ask: the task will start.
- After the box was off, each row gets one recovery pass before it may ask.

**One actor per failure.** Whoever acts first claims the row (`claimed_by`, compare-and-set). The tracker keeps its 15/45/120 min retries and `delegate` its Resume; both ask the ledger before starting. The ledger's own executor covers only what neither does: routines and handed-off tasks that never started, stalled or ran out of time, on the same delays. The chat supervisor never wakes a session that belongs to a task or a routine run.

**"Manta is looking into it"** starts when the tries are used up or the cause is unknown. The project's lead gets today's lead post and has until 60 min later or the 4 h limit, whichever comes first. A new run or a closed item settles the row; otherwise it asks.

**Not failures:** a task the user stopped, a `lost` run, a run superseded by a newer one, and the box's internal sessions.

## 4. Causes and grouping

`src/shared/failureCause.mjs`, pure: `causeOf(facts) → { code, subject, words }`. Error text may suggest a cause; a fact must confirm it. Unconfirmed is `unknown`.

| Code | Suggested by | Confirmed by | Group key after project and remedy |
|---|---|---|---|
| `folder-missing` | Launch error | The folder isn't on disk and its volume is mounted | The missing folder |
| `signed-out` | 401, revoked | No usable account left for that provider | Provider; **no project in the key** |
| `sign-in-expired` | `provider.auth`, 401 | The typed error, and an account for that provider is usable | Provider |
| `refused` | `provider.content-filter` | The type itself | The item (never grouped) |
| `may-have-sent` | §5 | The check | The item (never grouped) |
| `restart` | Lost-run end | Process start time | The restart |
| `stalled`, `time-limit`, `never-started` | End reason | End reason | The code |
| `plan-limit` | Existing quota reader | Stored reset time | Never asks |
| `unknown` | Everything else | | The item (never grouped) |

The task record gains `failure: { type, status, provider, model, seatId }` when it ends. No raw provider text reaches a screen.

## 5. Has it already gone out?

**What matters depends on how the work goes on:**
- **Same session (Resume):** the session knows what finished. Only calls with no recorded result are in doubt.
- **Fresh session (retry, Run again):** it knows nothing, so every earlier call matters.

**Gate**, `mayRepeat({ jobId, how }) → "yes" | "checking" | "ask" | "done"`, asked before **every** automatic repeat, whoever makes it:
1. No call in doubt, or only tools that can't act outside (read, search, edit files, todo, read a web page): `yes`, with no model call.
2. Anything else, any shell command included: run the check.

**The check** is one hidden session with no tool and no file access, so it can't send, and no log or other file reaches its model. It gets the calls in doubt with their output (secrets removed) and the action kinds from the user's settings: deploy, publish, send, delete, spend.
- It answers `{ effect: none | all | some | unknown, kind, done, total, evidence[] }`. The box finds each quote in those calls; an answer whose quotes aren't there, or that names a file, is `unknown`.
- A count is shown only when a verified quote supports it. Otherwise the design's "counts aren't known" text is used.
- It is asked once: nothing new can be read, so there is no second ask. A check that could not run is tried again, within the 10 min limit.
- So a send known only from a log file becomes a question, not an answer.

| Effect | Then |
|---|---|
| `none` | Repeat |
| `all` | Same session unfinished: resume with that fact. Otherwise settle as already done |
| `some`, `unknown`, check failed, or 10 min passed | Ask. Never repeat |

"Send the 4" resumes the same session, with the verified list of what went out. If that session is gone, the option is left out.

**Cost.** Inputs: about 250 failed runs in 14 days, about 80 of them never started, so at most 12 checks a day; about 40,000 tokens each (assumed). That is about 0.5 M input tokens a day on a mid-tier model, 5 M at 10x. It uses the budget class that is never held back by the background share.

## 6. Folder repair, when used

`ensureParentFolder({ sessionId, project, wanted })` runs in the one place that creates a child session, before the create. OpenCode's own error names the fix (`session.move`), and `oc.moveSession` already calls it.

1. Parent's folder exists: do nothing. Volume not mounted or disk unreadable: do nothing, ordinary retry.
2. Folder gone: pick `wanted` (the routine's or task's own folder) if it exists and belongs to the project, else the project's registered main folder. Never another task's worktree.
3. Move the chat, only while it is idle, then create the child. Two launches at once: one move, both start.
4. No main folder either: `folder-missing`, and the question.

A task whose **own** worktree is gone keeps today's repair from its branch.

## 7. Questions

**Wire: reuse `itemWaits`.** It already carries questions about no single item (`duty-conflict`) and has answer and dismiss calls. An older desktop therefore shows a working card.

```ts
// NeedsYouItemWait with reason: "failure", waitId: "fq_<id>", itemId/number: null when it covers several tasks. New, optional:
failure?: {
  cause: string;                      // a §4 code; unknown codes are drawn as "unknown"
  tasks: { itemId: string|null; number: number|null; title: string; project: string }[]; // first 3
  taskCount: number;
  projects: string[];                 // more than one: a box-wide question
  effects: string[];                  // one per option: what choosing it does
};
```

- **`holdSeq`** changes only when the question or its options change. A task that joins changes the count, not the token, so a choice already made stays valid.
- **Answering** is one transaction: it freezes the members, stores the answer and one operation id per member. Actions run after it. A crash continues with the same ids, so nothing starts twice. A second device gets "Already settled".
- **Joining after the answer:** a new failure recovers by itself and asks only if the fix didn't hold.
- **Partial success:** members whose action was refused, or that fail again with the same cause within 10 min, go into a new question without the tried option.
- **"Something else"** goes to the project's lead, or to Manta's own conversation when no lead can run.
- **Notifications:** one per question through today's decision notification. Joining sends none. "Checks failed" is removed.
- **Several projects:** the card is on Home once and the box total counts it once. Each affected project's page shows the same card and counts 1; answering anywhere clears it everywhere.

**Refused by the provider.** Approval belongs to an organisation: on Team plans it covers every user, and Anthropic says it can withdraw access after activity that breaks its policies ([help page](https://support.claude.com/en/articles/14604842-cyber-verification-program), read 23 Dec 2026). That page describes no way for software to read the approval, so **the box can't look it up**. It learns:

- It keeps, per organisation and refusal kind, the last refusal and the last time a task refused elsewhere **succeeded** there.
- **One more try:** on an organisation with such a success and no later refusal; else on the same account, as approved.
- **It never moves refused content by itself to an account not known to be approved.** That could look like getting round the safeguard and put the account at risk.
- **Question options, in order, only those that can run now:** another connected account of the same provider; a model of another provider that hasn't refused this task; drop it. The first one is recommended.
- When the user picks an account and the task succeeds, the box remembers it. So it asks once, not every time.

The task gets its own account for that run. Today a task inherits its chat's account, and the chat's must not change.

## 8. Contract for the desktop and the iPhone

Additive only. `status` stays `failed` on the raw record, so older apps keep working.

```ts
type Recovery = {
  state: "recovering" | "asking" | "acting";
  step: "resume" | "retry" | "retry-at" | "slot" | "check" | "look" | "answer"; // unknown → "look"
  at?: number;        // retry-at only
  text: string;       // the design's exact words after "Recovering · ", written by the box
  waitId?: string;    // asking: the question it is in
};
```

- **Carried by:** `delegate:list` rows, `NowRow`, `WorkItem`, routine rows and runs (`recovery?: Recovery`); `SentenceFacts.recovering: number`; capability `failure-recovery-1`.
- **Counts:** recovering and acting tasks count as running. `failedOpen` is always 0. The project state `failed` stays in the type and is never sent.
- **Times** are sent as `at`; the client words `retry-at` in the user's time zone.
- **Current iPhone app:** it reads no project states, only the task list, where it prints the box's `statusLabel`. The box sends "recovering" there, so the word appears without an app update. The dot stays red until brief 8.
- **The new iPhone app** builds on `Recovery` and `failure` above. The current app has no Needs you page, so failure questions are answered on the desktop until then.

## 9. Storage and migration

Three tables in the request store's file, created beside `item_run` with `CREATE TABLE IF NOT EXISTS`. No existing table is rewritten.
- `recovery`: id, project, item, root job, latest job, routine, run, cause, subject, group key, state, step, `step_at`, `first_failed_at`, `deadline_at`, `claimed_by`, outside effect, question id, `settled_as`, `quiet`. Unique active row per item or root job.
- `recovery_question`: id, group key, seq, options, tried options, state, answer. Unique open row per group key.
- `account_refusal`: provider, organisation, kind, `refused_at`, `passed_at`.

**At the update:** the sweep that catches missed ends also adopts failures of the last 24 h that today's rule still counts, once, marked `quiet`. Quiet rows recover and may ask, but send no notification. Older ones stay history. Expected here: 7 folder rows start (two at a time, today's routine limit), the outreach settles, #83 gets one more try.
A routine whose next scheduled run is less than 15 min away is not also started again.

**Rollback:** an older server ignores the tables and shows today's red rows.

## 10. Sandbox machines (branch `sandbox-workers-m1`, not merged)

Seam only: the ledger asks a run's place for `{ exists, folderExists, readFiles }`. Today there is one place, this box. That branch adds `job.place`; a machine that is gone means its files are `unknown`, so work that may have sent asks. Nothing is built for it here.

## 11. Libraries considered

npm data, 23 Dec 2026:

| Option | Weekly downloads, version, licence, size | Verdict |
|---|---|---|
| XState | 8.9 M, 5.33.5, MIT, 2.3 MB | No: five states in one table. Saving, claiming and grouping would still be ours |
| BullMQ | 14.8 M, 6.9.1, MIT, 3.6 MB | No: needs Redis on every user's box |
| Temporal worker | 6.8 M, 1.28.0, MIT, 1.3 MB | No: needs a Temporal server |
| p-retry | 83.6 M, 9.0.0, MIT, 39 KB | No: retries live in memory and are lost at a restart, the case we must survive |
| **Already here:** SQLite store, sweeps, tracker delays, `ajv`, `session.move`, account placement | No new dependency | **Chosen** |

## 12. What happens to the old brief 4

- **Tasks waiting on a killed command:** covered since by #2171 and #2195.
- **Idle chats waiting on one:** not a failed task, so outside this design. Filed separately.

## 13. Acceptance

**The four real cases**, as fixtures from the real records with secrets removed:

| Case | Must show |
|---|---|
| 7 routines, parent folder gone, main folder there | One move, 7 runs start, no question, no failed row |
| The same, main folder gone too | One question for 7; an eighth joins without a notification; Pause turns off all 8 |
| Security audit refused | One more try. Then a question whose first option is the other account. After a success there, the next refusal goes to that account without asking |
| Outreach cut off, all sent | Check settles it, nothing repeated, late report accepted |
| Outreach cut off, 6 of 10 sent | One question with the verified counts. "Don't send them" starts nothing |
| Task cut off by a restart | Same session continues once. A second cut-off that can't be continued asks |

**Across the feature**
- Replay the 9 failures above, the 3 tracker tasks that had moved on, the 27 of 22 Dec and the 25 routine failures of 12 to 23 Dec. Each ends recovering, asking, settled or waiting. Every difference from today is explained in a committed report.
- No automatic repeat happens without a `yes` from the gate: a test lists every caller that can start a repeat.
- Box killed at each transition: no second run, no second question, no lost row.
- Two devices answering at once: one wins, the other sees "Already settled".
- An older desktop with a new box, and a new desktop with an older box, both work.
- Adoption of the 9 failures sends 0 notifications.

## 14. Risks

| Risk | Handling |
|---|---|
| The check says "none" when something went out | Quotes must be found; when in doubt it asks. The largest remaining risk: brief 3 reports every verdict on the replay set |
| Many questions after a restart when the check can't run | It tries other providers first. Rare, accepted |
| Two actors restart one task | One claim per row |
| Wrong folder chosen | Only the project's own main folder, never another worktree |
| The box asks about an account that isn't approved either | It is refused once more and recorded. It is never offered again for that task; for other tasks it loses its automatic use but can still be picked, listed last before Drop. A success there restores it |

## 15. Briefs for @dev

Common to all: repo antoinedc/MantaUI, base `origin/main`, one pull request each. Read `AGENTS.md`, the design and this spec first. No control, setting, alert or text beyond them; if one seems needed, stop and ask. Heavy runs on Freestyle only, VMs deleted. Related tests while iterating, one full check at the end. No `git stash`. Never touch `src/server/handoff/engine.mjs`. Return: branch, commit, what each test proves, what was not checked.
**On return, send the branch to @tech-lead for owner review.**

| Order | Brief | Size | Needs | Visible alone |
|---|---|---|---|---|
| 1a | 2. Folder repair | S | nothing | Routines stop failing |
| 1b | 1. Causes and ledger | M | nothing | Nothing |
| 2a | 3. "Already sent" check and gate | L | 1 | No unsafe repeat |
| 2b | 5. Accounts and refusals | M | 1 | Nothing |
| 3 | 4. Routine runs resume | M | 3 | Fewer failed routines |
| 4 | 6. Recovery engine and questions | L | 1 to 5 | Nothing: switched off in code |
| 5a | 7. Desktop, switches it on | L | 6 | The feature |
| 5b | 8. iPhone dot | S | contract §8 | The feature |

1a and 1b run in parallel, as do 2a and 2b, and 5a and 5b.

### Brief 1: every failure has a readable cause
- **Build:** `src/shared/failureCause.mjs` (§4); the three tables (§9); `failure` on the task record; `src/server/work/recovery/ledger.mjs`, which records a row at each failed end and by a sweep. It only records: no action, no screen change.
- **Owned:** those files, `src/server/work/schema.mjs`, the end path in `src/server/delegate.mjs`, wiring in `src/server/index.mjs`.
- **Forbidden:** renderer, `mobile/`, `failureRule.mjs`, the launch path in `delegate.mjs`.
- **Checks:** the replay set gets the expected cause per row, `unknown` ones listed; a text match without its confirming fact is `unknown`; a sweep run twice adds nothing; #305, #333 and #384 get no active row; `npm run test:file -- <each new test>`; server typecheck.

### Brief 2: a chat whose folder was deleted moves to the main folder (launch first)
- **Build:** §6, in a new `src/server/parentFolder.mjs`, called where a child session is created and before a routine opens its chat.
- **Owned:** that file, the launch path in `delegate.mjs`, `startJobRun` in `routines.mjs`.
- **Forbidden:** bulk changes to sessions, OpenCode's database, the end path in `delegate.mjs`, renderer.
- **Checks:** the real case; two launches at once make one move; volume not mounted: no move; busy chat: no move, normal retry; main folder gone: today's failure, clear reason; a folder of another project is never chosen. On a throwaway VM with the pinned OpenCode: delete a chat's folder, start a child, see it run and the chat's history intact.
- **Independent case:** a handed-off task, not a routine, under such a chat.

### Brief 3: nothing that may have been sent is repeated
- **Build:** §5 in `src/server/work/recovery/outsideCheck.mjs` and `repeatGate.mjs`. Put the gate in front of the restart Resume, the tracker's retry (its first delay, 15 min, is longer than the check) and the supervisor. The supervisor skips sessions of tasks and routine runs. Until brief 6, "ask" means: don't repeat, tell the lead as today.
- **Owned:** those files, `settleCutRound` in `delegate.mjs`, the retry branch and dispatcher claim in `tracker/engine.mjs`, `chatSupervisorReaders.mjs`, a task class in `backgroundModelRunner.mjs`.
- **Forbidden:** renderer; any list of command names as proof that something is safe; giving the check a shell, web or MCP tool.
- **Checks:** all sent, 6 of 10, none, unreadable log, detached process still sending, invented quote, check timing out; never-started and read-only runs make 0 model calls; the check's session is refused a shell command on the real OpenCode; the caller-list test (§13). Commit every verdict on the replay set.
- **Independent case:** a deploy or a published package cut off midway.

### Brief 4: routine runs carry on after a restart
- **Build:** the restart Resume accepts routine runs, project and headless ones, once per run. The run stays open and follows its continued task, with a new 30 min limit. A report filed late by a run still in the ledger is accepted and closes it.
- **Owned:** `resumesItself` in `delegate.mjs`; run settling, reconcile and report in `routines.mjs`.
- **Forbidden:** renderer, the schedule itself, routines' concurrency.
- **Checks:** real OpenCode restart mid-run: one run, one report, same session; box restart between end and resume; second cut-off: not resumed; next scheduled run due meanwhile: not doubled; user cancelled: never resumed.
- **Independent case:** a headless routine in no project.
- **Also required (owner review of brief 3, 24 Dec):**
  - **Session never created:** such a run may always be repeated, without a check. Decide it from a recorded fact, never from a missing answer. Fixtures: the 8 runs of 23 Dec.
  - **Whose record counts:** a project run is judged on its background task's record, a headless run on its own.
  - **Resume message:** it says a process the task started may still be running, and to read its log before sending, publishing or deploying. Test: a detached sender still running at the resume.

### Brief 5: a task can run on another connected account
- **Build:** the `account_refusal` record (§7), filled from typed refusals and later successes; a per-task account choice in `seatAssignment.mjs` that leaves the parent chat's account alone and is inherited by the task's own helpers; `remediesFor(task)`, the options that can run now.
- **Owned:** `seatAssignment.mjs`, `accountsRoute.mjs`, new `src/server/work/recovery/refusals.mjs`.
- **Forbidden:** reading or logging credentials, moving refused content by itself to an account with no recorded success, renderer.
- **Checks:** the 7 real refusals replayed; one organisation only: no account option; other account signed out or full: not offered; manual account mode respected; the chat stays on its account; organisation refused after a success: no longer preferred.
- **Independent case:** two personal accounts with no organisation.
- **First commit (owner review of brief 1):** a follow-up round must not inherit the previous round's `failure`: drop it in `continueJobRecord` with the other per-round fields. Test: a refused task whose queued follow-up never starts reads `never-started`, not `refused`. Add the four missing ledger tests: errors from an earlier attempt are ignored; a stopped task settles its row; the adoption marker is held back when a row fails; failures of one restart share a group.

### Brief 6: recovering, asking and answering (switched off)
- **Build:** the state machine and executors (§3), grouping, questions and answers (§7), contract (§8), adoption (§9), all behind one code constant that is **off**. When on, it replaces `STANDING_FAILURE` for counts and the "checks failed" notification.
- **Owned:** `src/server/work/recovery/`, `statusReads.mjs`, `statusRule.mjs`, `feed.mjs`, `needsCounts.mjs`, `pings.mjs`, `pingReads.mjs`, `delegateView.mjs`, the item-wait calls in `agents.mjs`, `src/shared/types.ts`, `workTypes.ts`.
- **Forbidden:** `src/renderer/` except type fallout, `mobile/`, a new RPC for answering, a user setting for the constant.
- **Checks:** every row of §3's table; every "across the feature" line of §13 on the server side; off: byte-identical answers to today.
- **Also required (owner review of brief 1):**
  - **Switch-on:** the adoption marker is already used up by brief 1. When the constant turns on, rows older than 24 h are settled as history and the rest marked quiet. Test: 0 notifications.
  - **Plan limit:** the recorded `provider.quota` type also suggests it, even when the error text is generic; a stored reset time must still confirm it. A success on another account of the same provider doesn't hide the limit.
  - **Parallel runs:** only a run created after the failure ended replaces it. Test: A fails while a younger B on the same item runs and succeeds; A still gets its row.
  - **Lost runs:** define and test what a `lost` newest run does to an open row; it must not stay `recovering` for ever.

**Also required (owner review of brief 5, 24 Dec):**
- **Always pin the account.** Every retry of a refused task, on the same account too, first calls the per-task choice. Without it, normal seat balancing can move the task to another organisation. If the choice is refused, don't start: work out the options again, or ask.
- **Wait out the plugin's cache.** When the task continues in the same session, start it at least 30 s after the choice was saved. A new session needs no wait. Test: refusal, choice, restart of the box, first request on the chosen account.
- **Chosen account stops working.** The task ends with a sign-in error and is never sent elsewhere. Ask again with the options that can run now.
- **User's pick or box's pick.** Mark the choice as the user's only when it comes from an answer. In manual mode the box never picks another account.
- **Automatic move** only for the same kind of refusal, to an organisation with a later success of that kind. Unknown kind: ask.
- **OpenAI:** no account option until the plugin can block an OpenAI request.
- **"Use {model}":** take the models the user approved for subagents. Remove every provider that refused this task, and every model made by the company whose model refused it, also when sold through another provider. Keep those that are signed in, not at a limit and healthy, and that meet the agent's minimum quality. The existing model router picks the best at the task's level, also when automatic routing is off. If none is left, leave the option out. Never start it without the user's answer.

**Also required (second owner review of brief 5, 24 Dec):**
- **The new Claude plugin is a precondition.** Don't offer or make an account choice while the running plugin is the old one: it mixes the task's and the chat's accounts.
- **A later refusal of unknown kind cancels that organisation's approval** for automatic moves.
- **When an answer says the conversation moved,** the plugin drops that conversation's other cached entries.

**Also required (owner review of brief 3, 24 Dec):**
- **The user's answer or click never goes through the automatic gate.** The gate is only for repeats the box starts by itself.
- **Store the verdict and its evidence** on the ledger row.
- **"Already done"** needs the task's brief and verified counts that match it. Otherwise the verdict is "some".
- **A log outside the run's folder** means "the counts aren't known". Don't widen the check's access.
- **Keep two cases apart:** "the check couldn't run" and "something may have gone out".

### Brief 7: the desktop, and switching it on
- **Build:** the approved mockup: Recovering rows and logo, the grouped card, routines, the confirmation line. Remove the Failed state, filter, red rows, and Resume, Run again and Drop. The last commit turns the constant on.
- **Owned:** `src/renderer/work/`, routine views, `workWords.mjs`, demo data, the constant.
- **Forbidden:** new card components (extend `DecisionCard`), server logic, `mobile/`.
- **Checks:** load `modern-web-guidance` first; the mockup's four cases in light and dark, wide and phone width; text wraps and is never cut; a choice survives a joining task; an older box shows today's screens; visual tests updated.

### Brief 8: Recovering on the current iPhone app
- **Build:** decode `recovery` in the task list; a recovering or acting task has the accent dot and shows `text`. Nothing else.
- **Owned:** `mobile/native/MantaUI/BackgroundJobsSheet.swift`, the task model, their tests. Read `mobile/native/AGENTS.md` first.
- **Forbidden:** any new screen or control.
- **Checks:** decoding with, without and with unknown values; an ended task offers no Stop. The build can go out before the box: without the field it looks like today.

## 16. Release and live check

1. Briefs 1 to 6 may go out as they pass review.
2. Briefs 7 and 8 go out together: iPhone build available, then the box, then the desktop apps.
3. **Brief 2:** the next morning's routines start (7 failed on 23 Dec), and the parent chat's folder is the main one.
4. **One week after brief 7:** no failure is unowned for more than 10 min, no repeat lacks a gate verdict, and every question had options that ran. The lead creates this check as a routine at release.

## 17. For the user

**Four texts the design doesn't have.** They follow its approved shape. The drawn folder question can no longer appear, because its recommended answer is now automatic.

| When | Question | Options (first is recommended) |
|---|---|---|
| Main folder gone too | "7 routines can't start: the project's folder was deleted. Pause them?" | "Pause the 7 routines" |
| Refused, another account connected | "Claude's safeguards blocked this security audit twice. Run it on the {account} account?" | "Use the {account} account", "Use {model}", "Drop the audit" |
| Tries used up | "{Task} didn't finish after {n} tries: {cause}. Try again?" | "Try again", "Drop it" |
| Signed out | "{Provider} is signed out, so {n} tasks can't run. Sign in again?" | "Sign in again" (opens today's sign-in; the tasks then start by themselves) |

**Approved by the user on 23 Dec 2026: all four.** Briefs 6 and 7 use these texts as written.

## 18. Assumptions and what was not checked

- 40,000 tokens per check is an assumption; brief 3 measures it.
- The successful audit on the Ronda account comes from the lead's message in the Ethernal chat. The run itself was not opened, and its result wasn't in that message.
- Whether the current iPhone app gets a notification for these questions was not checked.
- Library popularity is npm's weekly count; no library was tried out.
