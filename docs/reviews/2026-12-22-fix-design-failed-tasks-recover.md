# Fix design: failed tasks recover by themselves (2026-12-22)

Tracker #350, #368. Reviewed: `c4bfe9813`, the job store, the request store and OpenCode's history (read-only), two probes on throwaway VMs
(`evidence/failed-tasks-2026-12-22/`). No production code changed. Builds on #2069 and #2072 (Resume, Run again, Drop).
Choice: **repair the four places where the box gives up or loses the thread, using the ids, continuation and queue that already exist.** No new control, setting or store.

## 1. Triage: the 27 failed runs of 22 Dec (727 runs, up to 16:30)

| Cause | Runs | What happens today | Fixed by |
|---|---|---|---|
| A. The create got no answer, no session exists | 14 | released after 3 min; tracker tasks are relaunched much later, chat tasks never | 1 |
| B. The box restarted mid-launch, project notes couldn't be attached | 3 | treated as a final refusal | 1 |
| C. Cut off by the 15:46 OpenCode restart, handed off by a chat | 5 | waits for the lead or a click | 3 |
| C'. The same, started by the tracker | 2 | relaunched by the tracker (15 min or more) | works |
| D. Continuation refused, branch gone (Leasebot #462) | 1 | dead end, the user's answer was lost | 2 |
| E. Other: Envie #377 (rerun after 2 min), Leasebot #230 (30 min limit) | 2 | shown as failed | leave |

Stale failures are a second effect, not extra runs: #362 and #363 (cause C), #310 and #315 (cause A) stood beside newer work filed on other items.

## 2. Root causes

**A. A lost create is never sent again.**
- `launchDelegate` marks any unanswered create `uncertain` and drops the error without logging it (`delegate.mjs`, the catch around `createChildSession`). `settleNeverCreated` then only waits and releases. Its sibling `settleUnadmitted` does re-send a lost opening prompt. CONFIRMED (code).
- Why the answer is lost: HYPOTHESIS, a kept-open connection that OpenCode had already closed. For: the create has no timeout, so slowness alone can't fail it. Reads hit this 3,549 times today and are retried, while creates are not (`isReusedSocketReset` is GET/HEAD only). A small test server reproduces it. Against: 270 creates through our code to a real OpenCode lost none. One of the 14 (15:46:18) fell in the restart itself.
- Is a retry safe? **Yes, CONFIRMED on 2.0.30.** The same id sent twice, three times at once, or after a prompt answers 200 with the same single session and its messages kept.
- Why the chat isn't told: `releaseLaunch` writes `completionDelivery: "not-needed"` and relies on a notice at the lead's next turn. That notice is lost when the launch came from the queue: `startQueuedJob` marks the request "started" even when the launch is unconfirmed, and `abandonReservation` then does nothing. The two #350 tasks show exactly this state.

**B. "Couldn't check yet" is read as "refused".** Both restarts at 10:58 and 15:18 hit launches in progress. `pinKnowledgeSession` turns any throw or timeout into a definite refusal, and the recovery pass releases the launch on it. CONFIRMED (code and times); the exact error is not logged.

**Stale failures. A continuation from a tracked chat isn't one.**
- `continueJob` has a branch for tracked calls that runs `startJob({...old, ...input})`: a new session, a new branch from main, no `continues`. The item binder's rule "a continuation stays on its item" (`runItem.mjs` R2) never sees the link. CONFIRMED.
- Since 19 Dec: **19 of 19** such continuations got a new session and branch, and **13 of 19** a new item. #366 and #367 did pass `continueJob`. The lead's instructions promise "same branch"; #367's agent had to fetch its earlier commits from the old branch.
- Resume already does it right (`continueJobRecord` with `reserveRound`, #2072).

**C. Nothing restarts a cut-off run.** OpenCode starts no turn after a restart (probe: 0 model calls in 25 s, for running and idle sessions).
- A session cut mid-command sees "interrupted" at its next turn.
- **An idle session waiting on a background command may be told nothing**, even when woken (probe). In production, #278's review got "Killed by SIGTERM" only at its next turn, 16:03, after ending as done at 15:47.

**D. A missing branch ends the task.** `restoreWorktree` needs the branch to exist, although the record keeps the commit it started from and the one it ended on.

## 3. Options

| Problem | Chosen | Rejected |
|---|---|---|
| Lost create | Send the same create again, at once and at each sweep, for up to 30 min | Longer wait (nothing arrives). New ids (could run twice). Switching off connection reuse (undoes the fix for socket exhaustion) |
| Stale failure | Real continuation, always linked to its item | Matching similar titles, or clearing a failure because the same chat started something: both can hide a real failure |
| Cut-off run | One automatic Resume per task, then a person | Unlimited retries. Moving tracker tasks to Resume: they already recover, only 2 today |
| Killed commands | Work them out from the session's own history | A new store of running commands. Re-running commands automatically: could send or deploy twice |
| Dead end | Recreate the branch at its recorded commit | A new action or status |

**A relaunch that names nothing:** safe only when the item is named or the title is identical (both work today). Otherwise the box must not guess. Fix 1 removes the reason for most of them, and failed results will name the item.

## 4. Briefs for @dev

Common to all: repo antoinedc/MantaUI, base `origin/main`, one PR each. Don't touch `handoff/engine.mjs`. Heavy runs on Freestyle only, targeted tests while iterating, one full check at the end. No new control, setting or screen. If one is needed, stop and ask. Return: branch, commit, what each test proves, what was not checked.
**On return: send the branch to @tech-lead for owner review.** Briefs 1 to 3 edit `delegate.mjs`: build them in order.

### Brief 1: a launch that got no answer is sent again (size M, first)
- **Build**
  1. When the create gets an unknown outcome, log the error code and send the same create once more, same input and id.
  2. `settleNeverCreated`: while the session is missing and the launch is under 30 min old (`UNCERTAIN_RESEND_UNTIL_MS`), send only the create again. The next pass finds the session and `resumeUnsentLaunch` finishes the launch as today. No 3 min wait before re-sending. Definite refusal, or 30 min passed: release.
  3. In a recovery pass or a re-send, notes that couldn't be checked (throw, timeout, layer not ready) leave the launch unconfirmed and are retried in the same window. A proven wrong project is still a refusal. The first live call behaves as today.
  4. `releaseLaunch` delivers its result to the chat like any failed task (`resultDeliveryFor`); tracker tasks stay silent. The chat hears it once, not again through the next-turn notice.
  5. `startQueuedJob` doesn't mark the request started when the launch is unconfirmed.
  6. Separate commit: the existing retry of a reset read uses a fresh connection, not the same pool (497 of 3,549 retries failed today).
- **Settled:** never mint new ids. Skip launches in progress in this process. If the task was stopped while the create was in flight, delete the session just made and start nothing.
- **Accept:** create lost once, then lost for 5 min: one session, one prompt, task runs. Response lost but session created: same. OpenCode down 5 min, then up: starts. 30 min of loss: failed, chat told once, request retryable by its operation id. Box restart mid-launch with notes not ready: starts. Stopped meanwhile: nothing runs. Queued launch, same cases.
- **Independent case:** a routine run with no worktree (#145 today).

### Brief 2: a continuation is the same task (size M)
- **Build**
  1. A tracked `agent_handoff` with `continueJob`, or `delegate_send`, takes the `continueJobRecord` path and gets its request tracking from `reserveRound`, as Resume does. Same session, branch and item. The operation reserved by the call must not be left open, and a replayed call must not start a second round.
  2. Exception: a call that names a code version (`inputEvidenceIds`) or a different request keeps today's fresh start, but carries the old task's item unless it names one.
  3. `restoreWorktree`: when the branch is gone, recreate it under its name at `endHead`, else `baseSha`, if that commit still exists. Otherwise refuse as today. Never move an existing branch.
  4. A failed result names its item and says to continue the job or name that item.
- **Settled:** a refused continuation stays a refusal with its reason, never a silent fresh start. `STANDING_FAILURE` is unchanged.
- **Accept:** a failed tracked task continued under another title: same item, session and branch, old failure gone, and a failure of the new round shows. Queued continuation: same. Second round of a round: same. Branch deleted with no commits, and with commits: both continue. Commit gone: refused. Unrelated new handoff from the same chat: the old failure still stands.
- **Independent case:** a reviewer's second round on a finished, not failed, task (22 Dec 12:55).

### Brief 3: a cut-off task resumes once by itself (size M, needs brief 2)
- **Build:** when `judgeLostRun` ends a handed-off task, keep its result `deferred` and call the existing Resume (`handedActions.resume`, injected). Accepted or queued: the old round's result is not posted. Refused: post it as today, so the lead and the buttons take over. The sweep finishes a half-done decision after a box restart (extend `settleDeferred` and its reconcile).
- **Bound:** once per task (root job), kept on the record across rounds. The task cap and queue apply. Not for tracker tasks, routine runs, the Architect, stopped or paused tasks, or any other kind of failure.
- **Resume text:** says OpenCode restarted, lists the commands that were killed, and says to check partial output, then whether anything sent, published or deployed took effect, before running it again. The list comes from one pure helper over the session's history: shell calls started before the restart with no normal completion, passed through the existing secret redaction.
- **Accept:** real OpenCode restart with a foreground and a background command: one resumed round, same session and branch, commands listed, failure cleared. Second cut: failed, lead told, Resume offered. Box restart between the end and the resume: exactly one round. Full box: queued. Worktree gone: today's behaviour. User Stop: never resumed.
- **Independent case:** OpenCode killed with SIGKILL, no clean stop.

### Brief 4: idle sessions hear that their command was killed (size M, after brief 3 and after @dev's handed-off chats branch is merged)
- **Build:** after OpenCode's process has really restarted, once per restart, look at (a) the supervisor's `candidates()` chats and (b) tasks ended in the last 24 h, not superseded, whose `commandsAtEnd` lists a running command or couldn't be read. If the session is idle and brief 3's helper finds a killed command it hasn't had a turn about, send one message with the same text.
- **Bound:** a message id made from session and restart, so it is sent once. Chats go through the supervisor's existing wake budget and Stop rules. A reconnect without a new process does nothing.
- **Accept:** idle chat and ended task each waiting on a background command: one message naming it, one turn. Command finished before the restart, session already working, replaced chat, user Stop: no message. Box restarted too: still one.
- **Independent case:** a chat with two killed commands gets one message naming both.

## 5. Corpus gate (owner review)
Replay the 27 runs above as fixtures. Must change: A, B, C, D and the four stale items. Must not change: C', #377, #230, and any real failure with nothing newer on its item. Report every before/after difference.

## 6. Live check
One week after briefs 1 and 2 are live, from the two stores: "session was never created" ends (baseline 14 of 134 launches on 22 Dec) should be near 0, and those left should have reached their chat. Tracked continuations on their own item: all (baseline 6 of 19). Read the newly logged error codes: they confirm or reject the connection hypothesis. After brief 3: at the next OpenCode restart, no handed-off task waits for a click unless its resume was refused. The lead creates the routine at release.

## 7. Left alone
- **Time limit on #230:** the routine finished its 10 emails about 2 min after its 30 min limit, and its report was refused. One case, a separate question.
- **Tracker retry delays:** fix 1 removes most of the need.

## Unverified
- Why each create was lost (section 2A), so "17 of 17" for brief 1 is the expected ceiling.
- What woke #278's review at 16:03.
