# Routine runs as background jobs of the project chat

Status: spec, for review · 2026-12-14 · branch `spec-routines-report-to-project-chat`
Builds on: routines (`2026-10-30-routines-design.md`, `2026-11-08-routine-rolling-updates.md`), background jobs (`docs/repo-notes/tool-delegate.md`),
the queue (#1924), background messages (#1913/#1914/#1917), the clean sidebar and topics (`docs/repo-notes/tool-delegate.md` "Roles and the clean sidebar").

## 1. Problem

The user's words (14 Dec):

> "Right now when a routine runs, it runs its own separate session, which is completely separated from the main one, so it's impossible to see its work. Is there a way where we can reconcile it? Basically having the routine report to its project main session."

> "For the routine, it's fine if it appears as like a background job or a task inside the project chat. What I don't want is another sidebar entry. Sidebar entry should be for project and there should be only one per project. […] the routine just being run exactly as the background jobs are right now, and it reports to the main chat. And then if the chat decides to dispatch some of the stuff […] to other agents, maybe it can do it."

**Today.** Every run starts a headless session of its own (role `routineRun`). While it runs it is one more item in the loose "Agent work" line; when it ends it
disappears from the sidebar. Its report lands only on the Routines page and in a push. The project's chat, where the user and Manta work, never hears of it,
so nobody acts on a finding unless the user opens the Routines page and copies it over.

**On this box (read 14 Dec):** 129 routines (63 enabled), 454 runs on record; 123 `read`, 6 `edit`; 7 run as an agent; 11 are internal kinds (10 agent refresh,
1 team check-up); 17 live in an agent's home folder (no project). Run outcomes: 204 `findings`, 240 `nothing`. The busiest project (ronda) has ~7 daily routines,
most at 09:00–10:30.

**Done when:** a routine's run shows up in its project's chat exactly as a background job does (running card, then result card, openable transcript), with no
sidebar row of its own, and a run with findings gets acted on by the lead in that chat.
Guardrails: no extra sidebar rows; chat handoffs are not starved of slots by the 09:00 burst; an all-clear run does not start a lead turn (recommended, §8 Q1).

## 2. Appetite

Two PRs on the box (engine + wiring), ~4–5 days, zero client code if §6.4 holds. Rules out: new screens or settings, a new "routine card" design, topics
integration, moving internal-kind routines, rewriting run history.

## 3. Options

| | Option | Verdict |
|---|---|---|
| A | **A run is a real background job** whose parent is the project chat. The routines engine keeps *when* and *what* (cron, catch-up, memory, report, roll-up, notify); the job engine owns *how* (slot, queue, worktree, session, liveness, result delivery). | **Chosen.** It is literally "run exactly as the background jobs are". Every surface that shows jobs (chat cards, task panel, Fleet, Agent work, iOS jobs sheet) already works off the job record + `background-result` part, so clients need nothing. Agent refresh / check-up runs already start a job this way. |
| B | Keep the routine engine's own session, but create it as a child of the project chat and post a result message itself. | Rejected: the running card, Stop, Fleet row and task panel are all driven by the job store; B needs a second, look-alike path in two clients. |
| C | Convert every routine to the existing "Move into a chat" follow-up (a prompt injected into the chat). | Rejected: runs inside the lead's own turn and context (blocks the chat, no branch, no isolation), which is not a background job. Stays available as today. |

## 4. Scope

**In:** routines of kind `prompt` whose folder belongs to a project (§5.1). Launch, slot, worktree, liveness and result delivery move to the job engine.
**Out (no-gos):**
- New UI anywhere (user rule). Nothing on the Routines page changes except what follows from the data (a run links to its job).
- Internal kinds (agent refresh, team check-up): they live in agent homes, have no project, and already run as a job. Unchanged.
- Routines with no project (§5.1): unchanged behaviour (headless run, Routines page + push). Listed in Q3.
- Routines moved into a chat (`destination.type:"session"`, a follow-up): unchanged. None exist on this box today.
- Topics: a routine result does not create or join a topic (Q5).
- Re-parenting past runs (§7).

**Accepted limits:**
- The project chat is picked when the run *starts*. If it is deleted before the run ends, the result is abandoned exactly as any job's is (delegate's 404 rule) and stays on the Routines page. Rare, visible there, recoverable.
- A run no longer waits for a person's answer: like any job, a question ends it "needs a decision" (the lead sees that result and can ask the user). No run has been `needs_input` on this box; the Routines page's "needs you" state simply stops occurring.
- A run's timeout follows job rules: the stall rule (15 min without progress) plus a 30-minute ceiling (today's routine limit, passed as the job's `maxDurationMinutes`). A run doing real work for 20 min with silence is rare and ends `failed` with the job's sentence.
- The lead chat's transcript gains one result card per run (~7/day in the busiest project). The grouped background block (#1913) does not fold task results; acceptable for v1, Q4.

## 5. Behaviour

### 5.1 Which chat is "the project's chat"
Decided at launch, in this order:
1. The project of the routine's folder: the same project lookup the tracker uses for a folder. No project → the run goes the old way (Out, Q3).
2. The project's chat: the topics project chat's live session (end of its handoff chain) when the project has one; else the most recently active chat Manta leads whose own folder belongs to the project (the rule the user approved for Needs-you answers on 14 Dec, `trackerLedChat`).
3. None open → a new Manta chat in the project's folder, created the way Needs-you's "Open conversation" creates one. That chat *is* the project's one sidebar entry.

### 5.2 What changes and what stays

| Thing | Today | After |
|---|---|---|
| Session | Headless, own, no parent; role `routineRun` | The job's child session under the project chat; role `job` (sidebar: never a root, live → inside "Agent work" under that chat, as any job) |
| Visible in chat | No | Running card while it runs, result card when it ends; "Open session" / task panel open its transcript |
| Routines page | List, history, run detail, report, memory diff | Unchanged. A run's detail keeps its report and memory; its transcript link opens the job's session |
| Memory | Read at reserve, written by `routine_report` | Unchanged (same tool, same 16 KiB file) |
| `routine_report` | Stores report + memory; no report → re-prompt once, then synthesized | Stores report + memory. No report when the job ends → synthesized from the job's final answer (outcome `findings`, as today). **The re-prompt is dropped**: a job is one round |
| Result text in chat | — | The run's report: `title`, `summary`, `body`, tracker items it filed (§6.2) |
| Lead turn | — | Starts only for `findings`, a synthesized report, or "needs a decision" (recommended, Q1). `nothing` / resolved updates / failures are posted without a turn |
| `rollUp` | Unread runs fold into the next report | Fold logic unchanged. **A run whose result was delivered into the chat counts as read** (recommended, Q2), so roll-up only folds runs whose result could not be delivered |
| Notify policy | Push per `findings` / `always` / `failures` / `never` | Unchanged, same push, still opens the run on the Routines page |
| `read` access | Session with `edit` denied, in the folder | Job with no worktree, in the folder, same ruleset |
| `edit` access | Routine engine makes `routine-<name>-<stamp>` worktree | Job engine makes the worktree and branch as for any job (never force-removed, same cleanup) |
| `agent` option | Session created with the agent; opening text = agent's project brief + run prompt | Job runs as that agent with the same opening text; the card reads that agent's name like a handoff. An unavailable / refused agent: same sentences as today |
| `model` | Session model | Passed as the job's named model (Auto off), as today |
| Concurrency | Own queue, `routinesConcurrency` (1..5, default 2), separate from the job cap | Every run takes a job slot (box cap 10). At most `routinesConcurrency` routine runs at once (a routine lane, like the tracker's). Lane full → the run waits in the routines engine's own queue as today. Lane free but box full → the run enters the job queue like a chat launch (`queueIfFull`, #1924) and starts when a slot frees |
| Cron, catch-up, one queued run per routine, 15-min floor | — | Unchanged |

### 5.3 Edge cases (likelihood / damage / cost → placement)

| Case | Placement |
|---|---|
| Chat busy in its own turn when the result arrives | Default: `delivery:"queue"` as for every job: never steers a running turn |
| 09:00 burst (~12 routines across projects) | Requirement (realistic, daily): lane cap keeps ≤ `routinesConcurrency` slots for routines; chat launches queue ahead of nothing they didn't already |
| Run waits > 24 h in the job queue | Default: job queue's own rule ends it "never started"; the run is `failed` with that sentence |
| Project chat handed off to a new session mid-run | Default: delegate's existing handoff-chain delivery rule |
| Box restarts with a run in flight | Default: job engine's lost-run / boot reconcile; the run settles from the job |
| Run deleted / routine deleted while its job runs | Default: the job is stopped (as Stop), nothing is posted |
| User stops the job from the chat card or Fleet | Default: run ends `cancelled`, result "stopped" posted as for any job |
| Folder now belongs to a different project than at the last run | Default: re-resolved every launch |

## 6. Technical approach (high level) and contracts

### 6.1 Launch (routines engine → job engine)
`startRun` for an eligible routine calls the job engine's ordinary launch with:

```js
{
  prompt: openingText,                 // built and persisted before launch, exactly as today
  parentSessionID: projectChatId,      // §5.1
  parentDirectory: routine.directory,
  title: routine.name,                 // displayTitle already falls back to a routine's name
  isolation: routine.access === "edit" ? "worktree" : "none",
  permission: buildRoutineRuleset(routine.access),
  model: routine.model ?? undefined,   // named model, Auto off
  agentKey: agentKey ?? undefined,     // as today's routineAgent()
  maxDurationMinutes: 30,
  queueIfFull: true,
  routine: { routineId, runId },       // NEW on the job record, persisted, sent on the wire
}
```
The run record stores `jobId` (the field already exists for refresh runs) and `via: "job"`. The run's `sessionID` is the job's child session id.
Run-session metadata keeps `manta.routineId/runId` (Routines page and `routine_report` keep resolving the run from the session).

### 6.2 End (job engine → routines engine)
- The job engine calls an injected hook before it builds the result: `routineResult(job) → { text, wake } | null` (null for every non-routine job; the job's normal result is used).
  - `text`: the run's report rendered as markdown: `**<title>**`, summary, body, linked tracker items; for a synthesized report, the job's final answer.
  - `wake`: `true` for outcome `findings`, a synthesized report, or "needs a decision"; `false` otherwise (Q1 decides; one line to change).
- The result synthetic is the existing one (`buildResultSynthetic`) with `text` replaced and `resume: wake`. `resume:false` posts without a model turn (OpenCode V2's "no reply", already used by topic cards). `metadata.manta` gains `routineId`, `runId`.
- On settle, the routines engine finishes the run from the job (`settleFromJob`, already exists for refresh runs): done/failed/stopped → `done`/`failed`/`cancelled`; time limit → `timed_out`. Memory, roll-up fold, notify: unchanged code paths.
- Delivered (`completionDelivery:"delivered"`) → the run is marked read (Q2). `abandoned` → stays unread.

### 6.3 Wire (what clients see), pinned
- Job rows (`delegate:list`, `delegate.updated`, `agents:tasks`) gain optional `routine: { routineId: string, runId: string }`. Clients may ignore it.
- `background-result` part / `metadata.manta` gain optional `routineId`, `runId`. Clients may ignore them.
- Session role of a new run session: `job` (from the job record). Old run sessions keep `routineRun`.
- `routines:*` channels and `routines.updated`: unchanged shapes; a run gains optional `jobId` (already present on refresh runs).
No other field changes. No new rpc channel, event or route.

### 6.4 Clients
Checked in code: the desktop draws running cards from the job store by `parentSessionID` and result cards from the `background-result` part
(`backgroundRun.ts`, `BackgroundCards.tsx`, `ChatTaskCards.tsx`); iOS does the same (`BackgroundJobsSheet.swift`, `TranscriptTurns.swift`,
`BackgroundMessages.swift`); the sidebar never draws a `job` root (`sessionRail.mjs`). **Desktop and iOS need no change.** The reviewer confirms with the
desktop demo state for a job result and one iOS run (AC-9).

## 7. Migration
- **Routines (129):** no data change. Eligibility (kind `prompt`, project found) is decided at each launch, so a routine moves to the new path at its next run.
- **Runs in flight at upgrade:** finish on the old path (no `via:"job"`); both paths coexist until no old live run remains.
- **Past run sessions (454 runs):** left as they are (role `routineRun`, never a sidebar root, openable from the Routines page). Not re-parented: a past result posted into a chat now would be stale noise.
- `routinesConcurrency`: kept, now the routine lane's size.

## 8. Open questions (none blocking the build; each has a default the build uses)
1. **Which runs start a lead turn?** Recommend: only `findings`, synthesized reports and "needs a decision"; `nothing`, resolved updates and failures are posted silently. (The user's ask was "reports to the main chat"; this keeps ~half the runs from costing a lead turn.) A failure the lead should retry is an argument for waking on failures too.
2. **Does "delivered into the chat" mark a run read?** Recommend: yes. Otherwise unread runs keep piling up on the Routines page and every next run's prompt grows with their roll-up.
3. **Routines with no project (17 in agent homes, a few in unregistered folders):** recommend leave them as today in v1. Alternative: post into Manta's own conversation; it is not a project chat, so it would break "one entry per project".
4. **Fold routine results into the grouped background block?** Recommend: no in v1; revisit after a week of real volume (a routine is created for that check per the box rule if accepted).
5. **Topics:** recommend no topic per routine in v1; the lead can attach a finding to a topic when it acts.
6. **Push tap target:** recommend unchanged (opens the run on the Routines page); opening the chat instead is a later, separate choice.

## 9. Acceptance criteria
- **AC-1** Given a `read` routine in a project with a led chat, When it runs, Then a job with `routine:{routineId,runId}` and `parentSessionID` = that chat exists, its running card shows in that chat, And no new sidebar root appears (the run session's role is `job`).
- **AC-2** Given that run calls `routine_report` with `findings`, When it ends, Then exactly one result message lands in the chat with the report's title and summary, And a lead turn starts.
- **AC-3** Given outcome `nothing`, When it ends, Then exactly one result message lands, And no lead turn starts (no assistant message follows it).
- **AC-4** Given a run that ends without `routine_report`, Then the run's report is synthesized from the job's final answer, outcome `findings`, And no re-prompt is sent.
- **AC-5** Given an `edit` routine, Then the job has its own worktree and branch, And the user's checkout is untouched, And the worktree is never force-removed.
- **AC-6** Given a routine with `agent:"x"`, Then the job runs as agent x with x's project brief at the top of the opening text.
- **AC-7** Given `routinesConcurrency` = 2 and 5 routines due at once, Then at most 2 routine jobs run, And with the box at 10 running jobs a due run is `queued` in the job queue (holds no slot) and starts when one frees.
- **AC-8** Given no chat in the project, Then a new Manta chat is created in the project's folder and the job's parent is it; Given a second run later, Then it reuses that chat (no second chat).
- **AC-9** The desktop and iOS show the running card, result card, Open session and task panel for a routine job with no client change (existing job tests + one demo state).
- **AC-10** Given a routine in a folder with no project, Then it runs exactly as today (headless session, no job, no chat message).
- **AC-11** Given a result delivered into the chat, Then the run is read on the Routines page (if Q2 = yes), And the next run's prompt does not include it as unread.
- **AC-12** The Routines page, the memory file and push notifications behave as before for every run (existing `routines.test.mjs` pass unchanged except the re-prompt and `needs_input` tests, which are replaced).
- **AC-13** Given a run in flight on the old path at upgrade, Then it finishes and reports on the old path.

## 10. Libraries considered

| Need | Chosen | Considered | Why |
|---|---|---|---|
| Cron and catch-up | `croner` (already a dependency, `^10.0.1`) | croner 11.1.0 (2026-12-05), 17.6 M dl/wk, 2.6 k stars, pushed 2026-12-13, MIT, 0 deps | Unchanged; nothing here touches scheduling |
| Slot cap, queue, lanes | The box's job engine (cap 10, queue #1924, tracker lane) | p-queue 10.0.0 (2026-10-12), 64.7 M dl/wk, 4.3 k stars, MIT, 0 deps; bullmq 6.7.14 (2026-12-12), 15.3 M dl/wk, 9.7 k stars, MIT, 5 deps, needs Redis | The point is to share the job engine's one cap and queue; an in-process queue would be a second cap, BullMQ adds Redis to a single-box app |
| Result delivery, cards | Existing job result synthetic + clients' job cards | — | Reuse is the requirement |

Numbers fetched 2026-12-14 from registry.npmjs.org, api.npmjs.org and api.github.com.

## 11. Risks
1. **Lead noise / cost.** ~50 % of runs are findings; a busy project gets several lead turns a morning. Mitigated by Q1; measure after a week (Q4).
2. **Behaviour drift for routine authors.** No re-prompt and no waiting on a person. Mitigated: no run has needed either recently (0 `needs_input`; synthesized reports still produced).
3. **The 30-minute ceiling vs the stall rule.** A slow but valid run could be cut at 15 min of silence; the job engine's activity tap counts tool calls, so only a truly silent run is hit.

## 12. Hand-off
- **Goal:** a routine run of a project is a background job of that project's chat and reports into it; no sidebar row of its own.
- **Must keep:** Routines page, memory, notify policy, cron/catch-up, the agent option, edit-run isolation; one sidebar entry per project; no new UI.
- **Acceptance:** AC-1…AC-13. **Accepted limits:** §4. **Contracts:** §6.1–6.3.
- **Check:** `routines.test.mjs`, `delegate*.test.mjs` (new cases for the `routine` field, `routineResult` hook and `resume:false`), the routine lane in `delegateQueue.test.mjs`; one live run on a dev box into a test project chat. Heavy checks run on Freestyle VMs (box rule).
- **Next:** @tech-lead / @dev build the box side; @reviewer checks against §9. No @product-designer step (no new UI).
