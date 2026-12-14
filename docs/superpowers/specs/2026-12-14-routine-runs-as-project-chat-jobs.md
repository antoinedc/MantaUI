# Routine runs as background jobs of the project chat, findings into the chat

Status: spec, revised after the user's approval · 2026-12-14 · branch `spec-routines-report-to-project-chat`
Builds on: routines (`2026-10-30-routines-design.md`, `2026-11-08-routine-rolling-updates.md`), background jobs (`docs/repo-notes/tool-delegate.md`),
the queue (#1924), background messages (#1913/#1914/#1917), the clean sidebar and topics.

## 1. Problem

> "Right now when a routine runs, it runs its own separate session, which is completely separated from the main one, so it's impossible to see its work. […] Basically having the routine report to its project main session."

> "I like the fact that it's in the routines tab because I can go through those reports every day. I like the fact that if I miss one, it's just that I'm not binding up, I'm just updating the last one. but when I want to act on one, I would like things to go to the main chat and if the routine finds something to act on, I would like Manta in the project chat to be able to dispatch accordingly."

> "We can remove the follow-up button and replace it with the same composer that is on the main [Manta] chat, like the lightened one without the secret, schedulers and webhook. And it should be also fixed at the bottom … in a transcript where if I scroll up, I still see it so that I can type or talk while scrolling on the routine result."

**Today.**
- A run is a headless session of its own (role `routineRun`). While it runs it sits in the loose "Agent work" line; when it ends it leaves the sidebar.
- Its report is shown on the Routines tab, where the user reads it daily, and as a push.
- The project chat never hears of a finding.
- The report's **Follow up** button (and the run bar's **Keep in sidebar**) turns the run's own session into an ordinary sidebar session, opens it and closes the Routines pane (`keepRunInSidebar` → `routines:keep-in-sidebar`). That adds a sidebar entry, and the work continues in the run's session, not the project chat.
- The run view's existing composer also writes into the run's own session ("Replies stay with this run").

**On this box (14 Dec):** 129 routines (63 enabled), 454 runs; 204 ended `findings`, 240 `nothing`. 6 `edit`, 7 with an agent, 11 internal kinds, 17 in agent home folders (no project).

**Done when:**
- Every finding reaches the project chat once, as one card per run.
- Manta there acts on it or dispatches it.
- The report on the Routines tab says what happened next.
- The user can send any report to the chat from a composer pinned under it.
- Nothing adds a sidebar entry.

## 2. Appetite

About 1–1.5 weeks:
- box: run-as-job, findings card, dedupe, sent status;
- desktop: composer and status line, swapping out the Follow up button.

Rules out:
- new screens or settings;
- a per-routine switch;
- topics integration;
- moving internal-kind routines;
- rewriting run history;
- iOS work (iOS has no Routines tab).

## 3. What the user gets

1. **Routines tab unchanged.** It holds every report, and roll-up keeps one up-to-date report, not a stack. A card sent to the chat does **not** mark a report read.
2. **Findings go to the project chat automatically**, for every routine, with no switch.
   - A run whose outcome is `findings` posts **one card** ("Routine X found: …") to the project chat and starts a lead turn.
   - The lead acts or dispatches it like any job result.
   - An all-clear run (`nothing`, resolved update) posts **nothing** to the chat.
   - A finding already sent and still open is **not sent again**; the rolled-up report marks it "still open" (§6.4).
3. **The Follow up button is replaced by a composer** pinned at the bottom of the report view.
   - It is the main chat composer, lightened.
   - Sending posts the report plus the user's text into the project chat, and Manta acts there (§6.2).
4. **The report shows what happened next**, for both paths, e.g. "Sent to the Envie chat · Manta handed it to @dev" (§6.3).
5. **The run's own work is a background task of the project chat**: running card, openable transcript, no sidebar entry (§5).

## 4. Scope

**In:** routines of kind `prompt`.
- The automatic card, the run-as-job and the dedupe apply when the routine's folder belongs to a project.
- The composer works for every report (§6.2 picks the chat).

**Out:**
- New UI beyond the composer and one status line, both approved.
- Internal kinds (agent refresh, check-up): they already run as a job and have no project.
- Routines moved into a chat (follow-ups; none exist here).
- Topics.
- Re-parenting past runs.

**Accepted limits:**
- **The chat is picked when the run starts.** If that chat is deleted before the run ends, the card is abandoned exactly as any job result is (delegate's 404 rule); the report stays on the tab, and the composer can still send it.
- **A run can't wait for a person.** Like any job, a question ends it "needs a decision", which counts as needs-action and is carried by the card. No run has waited on this box.
- **Time limit.** Job rules apply: stalled after 15 minutes without progress, plus a 30-minute ceiling (today's routine limit).
- **No re-prompt.** A run that ends without `routine_report` is not asked again, because a job is one round. Its report is synthesized from its final answer with outcome `findings`, as today.
- **Old-style reports.** A run whose report has no `items` (§6.4) can't be deduped: each such `findings` run posts a card. The run prompt asks for `items`, so this should be rare.

## 5. The run as a background job

**Which chat is "the project chat"**, decided at launch:
1. The topics project chat's live session.
2. Else the most recently active chat Manta leads in the project (the Needs-you rule, `trackerLedChat`).
3. Else a new Manta chat in the project folder, created the way Needs-you's "Open conversation" does.

If the folder belongs to no project, the run goes the old way (headless, Routines tab only, Q3).

**Launch.** `startRun` calls the job engine's ordinary launch with:

```js
{
  prompt: openingText,                       // built + persisted before launch, as today
  parentSessionID: projectChatId,
  parentDirectory: routine.directory,
  title: routine.name,
  isolation: routine.access === "edit" ? "worktree" : "none",
  permission: buildRoutineRuleset(routine.access),
  model: routine.model ?? undefined,
  agentKey,                                  // as today's routineAgent(); brief on top of the opening text
  maxDurationMinutes: 30,
  queueIfFull: true,
  routine: { routineId, runId },             // NEW, persisted on the job record and sent on the wire
}
```

The run stores `jobId` and `via: "job"`. Run-session metadata keeps `manta.routineId/runId`.

| Thing | After |
|---|---|
| Session | The job's child session under the project chat; role `job`; never a sidebar root |
| Slots | Every run takes a job slot (box cap 10). At most `routinesConcurrency` (default 2) routine runs at once, as a routine lane like the tracker's. When the box is full, the run waits in the job queue (#1924) |
| Cron, catch-up, one queued run per routine, memory, `routine_report`, roll-up, notify policy, `edit` worktree/branch, `agent`, `model` | Unchanged in meaning. Edit runs get the job's worktree and branch |
| End | The routines engine settles the run from the job (`settleFromJob`, which already exists for refresh runs). Job done/failed/stopped/time limit → run `done`/`failed`/`cancelled`/`timed_out` |

**Clients.**
- The desktop draws running cards from the job store and result cards from the `background-result` part; iOS does the same.
- The sidebar never draws a `job` root.
- Desktop and iOS need **no change** for the run's own card.
- A run that posts nothing (§6.1) ends with `completionDelivery: "withheld"`. Clients keep a running card only while that value is `pending`, so the card simply goes away.

## 6. Contracts

### 6.1 The findings card (box → project chat)

When the job ends, the job engine calls an injected `routineResult(job)`, which returns `{ post: boolean, text, description }`, or `null` for any non-routine job.

**When it posts:**
- `post` is true when the run is needs-action (outcome `findings`, a synthesized report, or "needs a decision") **and** at least one item is new after dedupe (§6.4).
- Otherwise `post` is false. The job is marked `completionDelivery: "withheld"`, and nothing is written into the chat.

**What it posts:** the existing result synthetic (`buildResultSynthetic`), with:
- `description` (card title): `Routine <name> found: <first new item's title>`, plus ` (+N more)` when there are more;
- `text`, markdown:
  - one bullet per **new** item (`title` — `detail`);
  - then, if any, `Still open from earlier: N`;
  - then the report's `summary`;
  - then `Report: <routine name> · run #<seq>`;
- `delivery: "queue"`, `resume: true` (a lead turn starts);
- `metadata.manta.routine`: `{ routineId, runId, itemKeys: string[] }` (the new keys only).

One card per run, never one per item. On the wire, job rows gain an optional `routine: { routineId, runId }`. Clients may ignore it.

### 6.2 The composer send (report view → project chat)

**Desktop UI.**
- In the run view (`RoutineRunView`) and on the routine page's report (`RoutineDetail`), the **Follow up** button is removed.
- The view's composer is pinned at the bottom and stays visible while the report and transcript scroll.
- It now targets the project chat, not the run's session. The existing composer is reused with these off:
  - removed by the user: the ⏰ schedules, 🔑 secrets and 🪝 webhooks toolbar;
  - removed because they act on the current session, which this composer no longer targets: the model picker, slash commands, Run in background and handoff mode.
- Kept: text, voice/dictation, attachments.
- The hint line reads `Sends this report to the <project> chat`.

**Call.** `routines:send-to-chat`, input:

```ts
{ runId: string, text: string, files?: FilePart[] /* same shape the chat composer sends */ }
```

It returns `{ ok: true, sessionId, messageId, chatName }`, or an error sentence with an rpc status:
- 404 "That run no longer exists.";
- 409 "This run has no report yet.";
- 502 "Couldn't reach the chat: …".

**Which chat:**
- The run's project chat, by the §5 rule (made if none).
- For a routine with no project: the most recently active chat Manta leads in the routine's folder, else a new Manta chat there (Q3).

**What it posts:** a message in the chat with `delivery: "queue"` and origin `user`, because a person sent it: it is drawn as the person's own message and starts a lead turn. Its text:

```
<user's text>

---
Routine report · <routine name> · run #<seq> · <date>
**<report title>**
<summary>
<body>
```

The run's `sent[]` gains an entry (§6.3) with `via: "composer"`.

**Empty text** sends the report alone. An empty report can't be sent: the send control is off on a run with no report.

### 6.3 "What happened next" on the report

Run wire field (optional, newest last):

```ts
sent?: Array<{
  via: "auto" | "composer",
  at: number,
  sessionId: string,
  chatName: string,             // the chat's title, or the project name
  messageId: string,            // the card's / the sent message's id
  delivery: "pending" | "delivered" | "abandoned",
  next: Array<{ jobId: string, agent: string | null, title: string, status: string }>,
  replied: boolean,             // an assistant message followed it before the next person message
}>
```

**How `next` is derived:** jobs whose `parentSessionID` is that chat and that started after the message and before the next person message in the chat. This is the same "answer span" the background-messages contract uses. The box recomputes it when such a job starts or ends and publishes `routines.updated`.

**One status line**, under the report, replacing where Follow up sat. It shows the newest entry, with `· N earlier` when there are more:

| State | Line |
|---|---|
| no handoff | `Sent to the <chat> chat · Manta handed it to @dev` (several: `to @dev and @reviewer`) |
| replied only | `Sent to the <chat> chat · Manta replied` |
| delivered, no reply yet | `Sent to the <chat> chat · waiting for Manta` |
| abandoned | `Couldn't reach the <chat> chat` |

Clicking the line opens that chat at the message.

When nothing was sent:
- an all-clear run shows no line;
- a findings run whose items were all already open shows `Already sent · still open`.

### 6.4 Dedupe of findings across runs

`routine_report` gains an optional `items`:

```ts
items?: Array<{ key: string /* ≤ 80 chars, stable, chosen by the run */, title: string /* ≤ 160 */, detail?: string /* ≤ 400 */, status: "new" | "still-open" | "resolved" }>  // ≤ 20
```

**Per-routine ledger.** The box keeps a server-side `openItems: Array<{ key, title, sentAt, runId }>` for each routine.

**The run prompt.** It lists the open items with their keys and asks the run to reuse a key for the same problem and to mark problems that are gone `resolved`.

**At the end of a run with `items`:**
- An item is **new** when its key is not in `openItems`, whatever status the model gave it. Only new items are put on the card and added to `openItems`.
- An item whose key is open is **still open**: it is not sent again, and the report shows it with a `still open` tag.
- A key that is open but `resolved` or **not listed** by this run is removed from `openItems`. If it comes back later it is new again and posts a card.

**Unaffected:**
- Roll-up and read state are unchanged: the ledger only decides what the chat gets.
- Deleting a routine deletes its ledger.

**A run without `items`:** each needs-action run posts a card (§4, accepted limit).

## 7. Migration

- **Routines:** no data change. A routine switches to the new path at its next run; `openItems` starts empty, so the first finding after the upgrade posts once.
- **Runs in flight:** finish on the old path.
- **Past run sessions:** stay as they are, openable from the tab.
- **Past reports:** get no `sent` entry. The composer can send any of them.
- **Keep in sidebar:** unchanged unless Q7 says otherwise.

## 8. Acceptance criteria

- **AC-1** Given a routine in a project, When it runs, Then it is a job with `routine:{routineId,runId}` whose parent is the project chat, And its running card is in that chat, And no sidebar root is added.
- **AC-2** Given a run reporting `findings` with 3 new items, Then exactly one card titled `Routine <name> found: <first> (+2 more)` is posted, And a lead turn starts.
- **AC-3** Given a run reporting `nothing`, Then nothing is written to the chat, And the job ends `withheld`, And its running card disappears.
- **AC-4** Given item `k` was sent by run 1 and run 2 lists `k` again (any status but `resolved`) with no other item, Then no card is posted, And run 2's report shows `k` as `still open`, And its status line reads `Already sent · still open`.
- **AC-5** Given `k` is resolved (or not listed) by run 3 and listed again by run 4, Then run 4 posts a card with `k`.
- **AC-6** Given a card was posted, Then the report on the Routines tab is still unread, And the next run's roll-up treats it exactly as before.
- **AC-7** Given the report view, Then there is no Follow up button, And a composer without the ⏰/🔑/🪝 toolbar, model picker or slash commands is pinned at the bottom and stays visible while the report scrolls, And voice dictation works in it.
- **AC-8** Given the user types "fix this" in it and sends, Then the project chat gets one message from the person containing "fix this" and the report block (§6.2), And a lead turn starts, And the run's `sent` gains a `composer` entry.
- **AC-9** Given Manta in that chat started a task for @dev in its answer, Then the report's status line reads `Sent to the <chat> chat · Manta handed it to @dev`. Given it only replied: `· Manta replied`.
- **AC-10** Given an `edit` routine, Then the job has its own worktree and branch, And the user's checkout is untouched.
- **AC-11** Given `routinesConcurrency` = 2 and 5 runs due, Then at most 2 run, And with the box full a due run waits in the job queue holding no slot.
- **AC-12** Given a project with no chat, Then one new Manta chat is created and reused by later runs and sends.
- **AC-13** Given a routine with no project, Then the run behaves as today, And the composer still sends to a Manta chat in its folder.
- **AC-14** Push notifications, memory, cron and catch-up behave as before (existing `routines.test.mjs`, except the re-prompt and `needs_input` cases, which are replaced).

## 9. Libraries considered

| Need | Chosen | Considered | Why |
|---|---|---|---|
| Cron | `croner` (already used, `^10.0.1`) | croner 11.1.0 (2026-12-05), 17.6 M dl/wk, 2.6 k stars, MIT, 0 deps | Untouched |
| Slots, queue, lanes | The box's job engine | p-queue 10.0.0 (2026-10-12), 64.7 M dl/wk, 4.3 k stars, MIT; bullmq 6.7.14 (2026-12-12), 15.3 M dl/wk, 9.7 k stars, MIT, needs Redis | One shared cap is the point; a second queue would be a second cap, and BullMQ adds Redis |
| Composer, voice | The existing chat `Composer` / `InputArea` | — | The user asked for the same composer |
| Dedupe | A small per-routine key ledger on the box | — | ~20 keys per routine; no library fits a model-chosen key |

Numbers fetched 2026-12-14 from registry.npmjs.org, api.npmjs.org and api.github.com.

## 10. Risks

1. **Unstable keys from the model.** If a run renames a key, a known problem is posted again. Mitigation: open keys are listed in the prompt; a repeat is noise, not loss.
2. **Lead cost.** Roughly half of runs are findings, but dedupe cuts the repeats. Re-check volume after a week (a routine for that check, per the box rule).
3. **Wrong `next` attribution.** If the person types in the chat right after a card, a later handoff is not credited to the card. That is visible and harmless.

## 11. Open questions

Settled:
- Q1: findings / needs-action → card + lead turn; all-clear → nothing.
- Q2: not marked read.
- Q4 and Q6: dropped (no grouping change; push unchanged).

1. **Q3 — routines with no project** (17, mostly Manta's home folder). Recommend: no automatic card; the composer sends to a Manta chat in that folder. *Not blocking.*
2. **Q5 — topics.** Recommend: none in v1; the lead can attach a finding to a topic. *Not blocking.*
3. **Q7 — "Keep in sidebar" in the run bar** still turns a run into its own sidebar entry, which goes against "one sidebar entry per project". Recommend: remove it with Follow up, since the transcript stays openable from the tab and from the chat's task card. **Needs the user** (it removes a control they didn't name).

## 12. Hand-off

- **Goal:** findings reach the project chat once per problem, Manta acts on them, the report shows what happened next, any report can be sent from a pinned composer, and runs are background tasks of the project chat. The Routines tab is unchanged.
- **Must keep:**
  - one sidebar entry per project;
  - Routines tab, roll-up and read state;
  - notify, memory and cron;
  - no new screens or settings.
- **Contracts:** §5 launch, §6.1 card, §6.2 send, §6.3 status, §6.4 dedupe. **Acceptance criteria:** AC-1…AC-14. **Accepted limits:** §4.
- **Next:**
  - @tech-lead / @dev build the box side and the desktop composer and status line (front-end work follows the modern-web-guidance rule; heavy checks run on Freestyle VMs).
  - @product-designer, only if the user wants a mockup of the pinned composer and status line.
  - @reviewer checks against §8.

## Decisions (user, 15 Dec 2026)

- "Keep in sidebar" in the run view is removed along with Follow up. One sidebar entry per project, no exceptions.
- The composer drops the model picker, slash commands, "run in background" and handoff mode as well as secrets, schedules and webhooks. Voice and attachments stay.
- Spec approved for build.
