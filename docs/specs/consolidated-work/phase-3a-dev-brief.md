# @dev brief — Consolidated work, phase 3a: the topics engine on the box (live topics, outcomes, migration applied)

Spec: `spec.md` (§2 data model, §3 server, §4 lead, §7 migration, §11 decisions, §12–§13 amendments). Contract with the other
tasks: **`phase-3-4-contract.md` — read it first; it is binding** (RPC payloads, parts, tree fields, the engine interface).
Phase 2 (`phase-2-dev-brief.md`) gives you the topic store (`src/server/topics/store.mjs`: tables, `applyRun`, `undoRun`,
`latestRun`), the pure status (`status.mjs`), the planner (`migration.mjs`) and `topics:migration`.

**Base:** phase 2's branch. Start as soon as phase 2's store and status modules are committed with green tests (sections A–B of
its brief); rebase as phase 2 lands and onto `main` once it merges. Do not edit phase-2 code beyond the additions named here; if
you need more, say so in your report. On return, send the branch to @tech-lead for owner review.

**What 3a is:** topics become live. The box records which topic each message belongs to, answers the `topics:*` channels, makes a
topic when work starts with none (the floor), posts outcome cards, finds PR links, closes quiet topics, and **applies the
migration automatically on update**. Manta's tools (3c) and the screens (3b) are built in parallel against the contract; with 3a
alone merged the founder sees the sidebar collapse to one project chat per migrated project (contract §6) and nothing else.

## Rules for this task
- **No controls.** 3a adds no button, menu, setting, page, toast or confirmation and no renderer code. There is no "Undo the
  sorting" control (§11 Q1): `undoRun` stays a box-side function. Anything that seems to need a control → stop and report.
- **Facts, not workflow.** Topic status is computed from facts on read (spec §2), never stored as a word. No review / verdict /
  phase / role vocabulary, no agent names in code paths (`noWorkflowVocabulary.test.mjs` scans `src/server/topics/`).
- **The migration never** deletes, renames, moves or edits an OpenCode session or message, posts into a chat, closes a tmux window,
  or writes a request / job / routine / schedule / handoff record (spec §7.5). Migrated topics never post an outcome card.
- **OpenCode history reads** only through `dbOffload` / `dbTasks` with a time budget, never on the main thread. Per-event work is
  proportional to what changed: an observer returns early for sessions it has no topic state for, and never queues a full-store
  write per event.
- **Model one-shots** (quiet close's "Where it stood") only through `generateTextStrict` on `summaryModel.resolveCheapWriter`
  (hidden session, deleted after; `docs/repo-notes/auto-rename-oneshots.md`).
- New state only through `statePath()`; tests never touch `~/.manta` or the live OpenCode DB (`opencodeV2DbFixture.mjs`,
  `MANTA_STATE_HOME`).
- **Heavy work on Freestyle only:** `~/.local/bin/fs-run.sh manta <worktree> '<cmd>'` (with `FSRUN_OUT=<dir>` for logs). Fix loops
  run targeted tests only (the single `node --test` file, `vitest related`); the full check (`npm ci && npm run typecheck && npm
  test`) runs **once at the end**, and again only if code changed after it. Single test files and the corpus-gate scripts may run
  locally (read-only, on copies).
- `scripts/check-duplication-gate.sh` must pass (CI runs it); run it before you hand back.
- Draft PR at most; **never merge**. Existing boxes converge on update with no manual step.

## Decisions made in this brief (owner's call, two-way doors; recorded in spec §13)
1. **The apply run makes no model call and does not bypass the founder's background-work level.** It applies the latest finished
   plan; the planner keeps phase 2's rules (budget-respecting, capped, deterministic fallback). A unit that fell back is applied as
   planned and improves at a later re-plan, re-applied only if the founder hasn't touched it (§7.4). The update therefore never
   waits on a model and never spends outside the founder's setting.
2. **New tables are additive in the same topics file, without bumping `user_version`** (`CREATE TABLE IF NOT EXISTS` on open).
   A box rolled back to the phase-2 release opens the file normally and ignores them. Bump the version only for a change of
   meaning, never for a new table.
3. **A project's chat, once chosen, is never re-chosen by a re-plan.** `project_thread` is set by the first apply (or the first
   human send in a project that has none) and afterwards follows only the handoff chain of that chat. This replaces §7.4's "never
   switched while the window is open" (the box doesn't reliably know what is open) with a simpler rule that can't move the
   founder's chat under them.
4. **Channels take a session id** (contract §2), not a project slug.

## What to build

### A. Store additions (`src/server/topics/liveStore.mjs`, on phase 2's handle)
If phase 2's store gives no way to run SQL on its connection, add one small accessor (`read(fn)` / `write(fn)` inside its single
writer) — the only edit to `store.mjs`. Additive tables: `topic_suggestion (assistant_message_id PK, session_id, user_message_id,
topic_id, at)`, `topic_promotion (assistant_message_id PK, session_id, topic_id, moved_count, at)`, `topic_card (assistant_message_id
PK, session_id, topic_id)`, `topic_hold (topic_id, source_ref, kind, text, at, PK(topic_id, source_ref))`, `topic_post (topic_id,
kind, message_id, state (pending|posted|failed), attempts, next_at, PK(topic_id, kind))`, `topic_undo (token PK, seq, at, used_at)`.
Columns `project_thread.last_seen_at` exists (spec §2); add `revision` per thread in a `thread_revision (key PK, n)` table.
Functions: membership upsert (`reason` chip | answer | manta | promotion | moved | handoff | source | migration), move + journal
+ undo token, topic create / title / done / reopen-by-fact, holds, seen, posts. One writer, short transactions; each write bumps the
thread revision and schedules one coalesced `topics.updated` hint (contract §4).

### B. Membership on send (`opencode.mjs` + the engine)
`opencode:prompt {…, topicId}` (contract §3): validate the topic belongs to the target session's project chat lineage or a source
session of that project, then record `topic_message {reason:"chip"}` at the `beforePrompt` chokepoint **before** posting (the same
place request tracking records). Refusal sentence as in the contract; nothing posted. A first human send (origin `user`) in a led
chat of a registered project that has no `project_thread` makes that chat the project chat (`created_by: first-send`). A message
in a `topic_source` session joins that topic (derived, no row needed).

### C. Engine and RPC (`src/server/topics/engine.mjs`, `rpc.mjs`)
`createTopicsEngine(deps)` with the interface of contract §7, and the channels `topics:thread`, `topics:list`,
`topics:membership`, `topics:move`, `topics:undo-move`, `topics:seen` with exactly the contract's payloads.
- **Status** with phase 2's pure `topicStatus`. Facts from what the box already holds in memory or in shared snapshots: the
  session status reconciler's running set and pending asks (questions / permissions) per session, the delegate job snapshot
  (`loadJobsShared`; running / paused / queued / last outcome per job), holds, `done_at`, newest member message time (membership
  rows carry `at`). No OpenCode history read on a `topics:thread` call. Cache the assembled thread per revision.
- **Work of a topic** (`TopicWork[]`): jobs whose operation's request's source message is in the topic, else jobs whose launch
  message (parent session + time → preceding human message) is in it, plus jobs the floor attached (D). Titles via
  `displayTitle`, never `job.name`.
- **Anchor** (`anchorMessageId`): the topic's first member user message in the live chat lineage; `cards` in membership map
  Manta's first reply to it → topic.
- **Move / undo** per contract §2 (user messages only; reopen by fact; one-shot token, 24 h).
- **Since you were here** per contract §2.
- **Lineage:** follow the handoff engine's chain (`onConversationReplaced` in `index.mjs` → update `project_thread.live_session_id`).

### D. The floor (spec §4, deterministic)
Wire `engine.ensureTopicForWork` to: a delegate job started from a session of a project chat lineage (find the existing job-start
hook request tracking uses for operations; call the floor beside it, after the launch is confirmed), `agent_handoff` and
`agent_start_task` launches (they are delegate jobs: one hook covers them), and a **recurring** `schedule_create` in such a session.
Message = the human message the turn answers (the caller's verified turn, else the newest human message before the launch). No topic
on it → create one (`created_by: "handoff"`, title = the job's title / the schedule's first sentence, ≤ 80 chars) and attach it;
already in a topic → just link the work. Record the schedule job id on the topic (`scheduleJobIds` in a small `topic_schedule
(topic_id, schedule_job_id PK)` table) so phase 4 can find it.

### E. Done, outcome card, quiet close
- `engine.lead.done({topicId, conclusion, kind})` (3c calls it): refuse with one plain sentence while work runs or is queued
  ("Dev's task is still running"), a question or hold waits ("A question is waiting on you in this topic"), or a live card runs.
  Else set `done_at`, `done_kind`, write `topic_outcome` (asked = the first human quote ≤ 240 chars, conclusion ≤ 600, start = topic
  created, end = now, links from F), and post the outcome part (contract §5) through `topic_post` (id minted and stored first,
  `delivery: "queue"`, retried with back-off until delivered, at most once per Done — a reopen + new Done posts a new card).
- **Quiet close** in the existing 60 s sweep: topics not done, not waiting, no member message and no work for 3 days → one
  cheap-writer one-shot ("Where it stood": what was settled, what was left open; ≤ 600 chars; input ≤ 6 KB: title, asked, last 3
  exchanges' first lines) → `done_kind: "quiet"` + outcome card. No writer, or the call fails → the last assistant answer's first
  paragraph. At most 10 quiet closes per sweep, 50 a day. Never for a topic waiting on the founder; never for a migrated topic (they
  were closed by the migration's rule and post nothing).
- **Writing reopens:** status is derived (member message newer than `done_at` → not done); clear `outcome_seen_at` and remove it
  from Older at the same moment.

### F. PR links (spec §3, decided)
For each finished job of a topic with a `branch` and a repository the forge adapter knows: one `GET …/pulls?head=<owner>:<branch>&
state=all` through `src/server/forge/github.mjs` (add a `head` filter to its list call if missing), cached in `topic_link`
(`source: "forge"`), re-asked at most every 10 minutes while the topic is not Done, then once more at Done. URLs in the topic's
agents' `request_report` texts → `source: "report"`, labelled as such, never read as "deployed". No forge / no push → no link,
nothing faked. A rate-limit answer → keep what is cached, retry at the next window.

### G. Migration applied on update
After a plan run finishes (boot, daily re-plan, planner version change), call `applyRun(runId)` on it in the background; resume
`planned` units on the sweep (bounded per tick). Respect §7.4 (the founder's rows win; a newer plan re-applies only untouched
units) and decision 3. Then the **role facts**: `sessionRole` gains `topicSource` (contract §6) from the store — a chat root whose
session is a `topic_source` row or has `migration` membership rows, of a project that has a `project_thread`, and is not in that
thread's lineage; and the live project chat node gets `projectChat: true`. Read these facts with the other role facts (the same
minute cache), never per tree pass.

### H. Corpus-gate tooling
`scripts/topic-migration-report.mjs` gains `--apply` (plan → apply on the scratch store, no undo) and prints per project the
project chat and topic counts by status. `scripts/sidebar-roles-report.mjs` gains `--topics <scratch store>` and prints rows per
workspace with the phase-3 roles.

## Acceptance criteria
1. On first start of a release with 3a, the latest finished plan is applied with **zero** model calls; the request store is not
   written; no session, message, window or record outside `topics/state.sqlite` changes.
2. Each migrated project shows **one** root row in the session tree (its project chat) plus open / running ones (phase-1 rule);
   chats outside any project and projects with no project chat are unchanged.
3. A send with `topicId` records membership before posting; a crash between record and post leaves at most a row whose message
   never appears (harmless) — never a posted message without its row. A bad `topicId` refuses with the contract sentence.
4. Status on every channel follows the spec §2 order from live facts; a job starting / ending / a question appearing changes the
   chip status within one `topics.updated` hint (≤ 2 s), with no OpenCode history read.
5. The floor: a delegate / handoff / agent task / recurring schedule started from a project-chat turn whose message has no topic
   creates exactly one topic; a second launch from the same message reuses it.
6. `lead.done` refuses in each of the three cases with its sentence; otherwise one outcome card is delivered exactly once, also
   across a restart between "minted" and "posted".
7. Quiet close: a 3-day-quiet open topic closes with "Where it stood"; a waiting one never does; caps hold.
8. Move + undo: exact restore, one-shot token, reopen of a Done target, assistants follow by derivation.
9. Rolling back to the phase-2 release with a phase-3 topics file: the box starts, plans, and tracks requests normally.
10. Corpus gate below passes; typecheck, `npm test` and `scripts/check-duplication-gate.sh` pass on Freestyle.

## Tests to write
- `topics/liveStore.test.mjs`: additive tables on an existing phase-2 file without a version bump; revision bumps; coalesced hint.
- `topics/engine.test.mjs` (injected facts, fixed clock): thread payload exactly per contract (snapshot of the JSON shape);
  status from each fact; work attribution by operation, by launch time, by floor; anchor + cards; since-you-were-here (none seen,
  seen, only founder messages after); move/undo (exact restore, second undo refused, 24 h expiry, Done target reopens); seen is
  monotonic; unsupported session → `{supported:false}`.
- `topics/send.test.mjs`: `topicId` recorded before post (a throwing post leaves the row, a throwing record posts nothing);
  bad / other-project topic refused; first-send makes the project chat; source-session messages derive.
- `topics/floor.test.mjs`: each launch kind; no duplicate topic; title never a slug; schedule link recorded.
- `topics/done.test.mjs`: the three refusals; exactly-once outcome across a crash after minting; reopen then Done posts a second
  card; migrated topics never post.
- `topics/quiet.test.mjs`: 3-day rule, waiting never closes, writer failure → first paragraph, caps.
- `topics/links.test.mjs`: head filter call, cache, 10-minute window, rate-limit keeps cache, report URLs labelled, no forge → none.
- `topics/apply.test.mjs`: boot applies the latest plan with zero writer calls; founder-moved rows survive a re-apply; project
  chat never re-chosen by a later plan; follows a handoff; role facts (`topicSource`, `projectChat`) on the tree.
- `sessionStatus.test.mjs` / `sessionRail` test: the new role is not a root role; old clients unaffected.
- `rpc` tests for all six channels incl. the safe-sentence error path; `noWorkflowVocabulary` still green.
- Rollback: open a 3a topics file with the phase-2 store code path (the test opens it the way phase 2 does) → no refusal.

## Corpus gate on this box (owner re-runs it; commit the outputs to `docs/specs/consolidated-work/phase-3a-corpus-*.txt`)
1. `node scripts/topic-migration-report.mjs --cache <dir> --apply` on copies (phase 2's scratch rules): 0 model calls with the
   phase-2 cache; per project the chosen chat and topics by status.
2. `node scripts/sidebar-roles-report.mjs --topics <scratch store>`: rows per workspace before (phase 1) and after.

| Case | Expected (explain every difference from the facts; never tune a rule to one project) |
|---|---|
| **Envie** | 1 root row (the project chat = the chat with the most recent human message) + the open one if any; every job attached to a topic; the live job's topic In progress. |
| **Leasebot** (independent case) | 1 root row; the Apartments.com chat's scheduled prompts are background, not topics; routine runs stay on the Routines page. |
| **ronda** (second independent case) | 1 root row (phase-1 report: 1 already; nothing may get worse). |
| **Manta's own folder** | conversations whose work has one project leave it (they become sources of that project's topics); the rest stay as rows (§11 Q2); specialist conversations untouched (§11 Q3). |
| **Whole box** | no root row that phase 1 drew for a chat outside any project disappears; total rows ≤ phase 1's 33 minus the migrated chats. |

Real check (owner, on a scratch copy of the topics store + a sandboxed opencode from `scripts/opencode-v2/sandbox.mjs`, never the
live box): send a prompt with a `topicId`, start a delegate job from it, end it, call `lead.done`: the outcome part appears once
in the sandbox session and `topics:thread` reads Done.

## Report back
Branch and commit; the corpus outputs with every difference explained; the Freestyle full-check result; the duplication gate
result; anything left out or unclear (especially any change you needed in phase-2 code); any control you thought was needed and
didn't build.

## What the owner (@tech-lead) checks in review
1. Pin the commit; re-run both corpus commands on this box and compare with the committed outputs.
2. Contract conformance: every channel's JSON against `phase-3-4-contract.md` §2 (field by field), the part shapes (§5), tree
   fields (§6), the engine interface (§7) — 3b and 3c code against these.
3. Read every changed line: no OpenCode history on the main thread, no writes outside `topics/state.sqlite`, no posting for
   migrated topics, hidden-session one-shot only, `statePath` only, per-event early returns.
4. Exactly-once: outcome post and membership-before-post survive injected crashes at each step (read the tests, then re-run them).
5. Refute decisions 1 and 3 on the data: re-plan + re-apply after a simulated founder move; a later plan preferring another chat
   does not move the project chat.
6. Rollback: phase-2 code opens the 3a file; request store `user_version` untouched.
7. No unapproved control, no unused channel, no workflow vocabulary; duplication gate green.
After merge (lead runs it on this box): within ~15 minutes of the new release starting, the sidebar shows one row for Envie,
Leasebot and ronda; `topics:thread` on Envie's project chat returns topics with sensible statuses; nothing was posted into any chat.
