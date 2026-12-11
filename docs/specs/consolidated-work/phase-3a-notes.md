# Phase 3a — what was built, what was decided, what to look at (Dev, 2026-12-11)

Branch `consolidated-work-3a-box-topic-e`, on phase 2 (`consolidated-work-phase-2-topic`, 9e392448). Brief: `phase-3a-dev-brief.md`; contract: `phase-3-4-contract.md` (§7a as pinned 2026-12-11).
Code: `src/server/topics/` (read its `AGENTS.md` first). Nothing here adds a control, a setting, a page, a toast or a confirmation; there is no "undo the sorting" control
(`undoRun` is still a box-side function).

## For 3c and 4a
`topicsEngine.live` (in `index.mjs`, the block marked `// topics (phase 3a)`) is the contract's engine: `lead.*`, `projectChatOf`, `topicOfMessage`, `topicOfJob`, `topicOfScheduleJob`, `topicBrief`,
`ensureTopicForWork`, `addHold`, `clearHold`, `onLiveCardChange`. 3c assigns it to `topicsLeadRef.current` in its own block; 3a does not mention `topicsLeadRef`.

## What is live now
- **Channels** `topics:thread | list | membership | move | undo-move | seen` with the contract's payloads (class-1 errors: one safe sentence, the cause in the box's log).
  An unplaced session answers `{ supported: false }`; with no engine wired every read answers that.
- **Send path.** `opencode:prompt {topicId}`: refused up front with "That topic isn't in this chat any more" (nothing posted); recorded as a `chip` row at the
  `postPrompt` chokepoint BEFORE the post (`setTopicSendHook`, `opencode.mjs`). With a topic id a failed record is the send's failure; without one it is bookkeeping.
  The first message a person sends in a chat of a registered project that has no project chat makes it the project chat (`first-send`, looked up at most once a minute per
  session). A message in a topic's old conversation joins that topic (`source` row).
- **The floor** (`floor.mjs`): delegate jobs (handoffs, agent tasks, plain background jobs) and recurring schedules made from a project chat get the topic of the message that
  turn answered (the request store's source message for the child session, else the newest non-background person's message before the launch); no topic on it → one is made
  (`created_by handoff`). Durable link rows (`topic_job`, `topic_schedule`) say what is placed; a sweep (60 s, and 1.5 s after a `delegate.updated` / `schedule.updated`) does the work, at most 10 per pass.
- **Done / outcome / quiet close** (`outcome.mjs`) — `engine.lead.done` refuses with one plain sentence while work runs ("Dev's task is still running"), a question or hold waits, or
  a live card runs. The card's message id is minted and stored first; the post carries it; retries back off 30 s → 8 min (12 tries, a 404 is final); a reopen + new Done begins a new
  post. Quiet close: 3 days, not waiting, not migrated; "Where it stood" from the Summary model (hidden session, inside the background budget), else the last answer's first paragraph; ≤ 10 per sweep, ≤ 50 per day.
- **Links** (`links.mjs`): one `GET …/pulls?state=all&head=<branch>` per finished branch (through the repo's forge adapter), cached, re-asked ≤ every 10 minutes until Done and once at Done; a rate limit keeps the cache; report URLs are kept apart (`source "report"`).
- **Migration applied on update, ONCE** (`apply.mjs`): the newest finished, non-undone plan run is written with `store.applyRun` (no model call); once a run has begun to be applied it is the only run ever applied (a crash resumes its unapplied units), and the planner starts no new run (no daily re-plan, no daily model spend), then the job links, notes and the "leaves the sidebar" facts are
  derived; the project chat's live session follows its handoff chain. Idempotent (a second pass changes nothing, not even a revision).
- **Tree facts**: role `topicSource` (never a root) and `projectChat: true` on the project chat's node (`sessionStatus.mjs`, `sessionRail.mjs`). **A project chat is always a row**: it is a candidate
  for a virtual row when it has no window, placed in the workspace that owns its folder.
- **Tooling**: `scripts/topic-migration-report.mjs --apply` and `scripts/sidebar-roles-report.mjs --topics <store>`.

## Decisions (two-way doors)
1. The apply makes no model call and is not gated by the background-work level (brief decision 1). The planner keeps its own budget rules until a run has been applied; after that **the migration is applied once** (owner review B2): `store.appliedRun()` is the only run applied again (to resume its `planned` units) and `wiring.mjs` no longer starts or sweeps the planner, so a later plan can never undo Manta's rename or Done, pull a plain message of the project chat into a topic, or add topics beside Manta's. Re-applying untouched units after a planner change is a follow-up (it needs a defined "touched").
2. Live tables are additive in the same file, no `user_version` bump (brief decision 2; test: a stage-2 store opens the file and keeps planning / undoing).
3. A project chat, once chosen, is never re-chosen: `project_thread` is insert-only; its live session only follows the handoff chain (brief decision 3; test with a later plan preferring another chat).
4. **Which chats leave the sidebar** is recorded at apply time (`topic_role`): the sessions of a *sorted* chat unit with topics, whose project has a project chat, that is not that chat's own lineage and whose work does not span several projects
   (Manta-home conversations that split across projects stay rows, §11 Q2). The role fact is read from that table minus the project chats' lineages (so a later change of project chat can't hide the chat itself).
5. **The project chat's own whole-conversation topic** (a chosen chat with ≤ 3 person messages is "wholly one topic" in the plan, held as a `topic_source` row) becomes explicit `migration` membership rows, read with a bounded history read, and its source row is dropped — otherwise every later plain message in the chat would read as part of that topic. A read that can't complete is retried by the sweep.
6. A running turn or an open question in the project chat belongs to the topic of the message the person sent last (box memory), else the topic of the newest member message.
7. Moves: only a person's message (checked with one message read); moving to plain chat writes an empty-topic row (it beats a source session's derived topic); the undo journal keeps the exact previous row and the target's seen mark; 24 h, once.
8. "Since you were here" is one cached (30 s), bounded, indexed read (`topicHistory firstAfter`) — the only history read on the thread path; null when the thread was never seen.
9. `liveCards` (phase 4a) is an optional dependency `{ running(topicId), ids(topicId) }`; `onLiveCardChange` touches the topic (a revision and a hint).

## Deviations from the contract's path list (all small)
- `src/server/dbTasks.mjs`: one new bounded task `topicHistory` (a heavy-read rule: anything that touches OpenCode history lives in `dbTasks`).
- `src/server/topics/{store,requestFacts,wiring,testKit}.mjs` (stage-2 files): an accessor on the store (`read` / `write`); `sourceMessageOfChild` in `requestFacts.mjs`; `wiring.mjs` builds the live engine; `testKit.mjs` exports `chainOfSuccessors`.
- `scripts/sidebar-roles-report.mjs` now reads session facts through `TASKS.topicSessionFacts` (the box's own reader) instead of its own copy (the duplication gate).
- `src/shared/types.ts` (`SessionRole`, tree node `projectChat`, the `topic-outcome` part) is left to 3b, who owns it.

## Open doubts
- ~~A re-apply of a later plan can reset a migrated topic's title / done mark~~ — closed by "applied once" (decision 1). Follow-up: re-apply only the units nobody touched after a planner-version change.
- **A workspace root is not a project** (owner review B3, `container.mjs`): a registered folder with another registered project strictly inside one of its paths (`/home/dev/projects`) is "outside any project": the planner places no chat, job or request in it and it never gets a project chat (first send included). The rule is read from the registry at most once a minute and shared by the planner (`containers` dep) and the first-send rule.
- `projectOfSession` (first send) uses the sync snapshot's tree: only a root node with role `chat` in a registered project's folder qualifies. Manta's own home conversations never do (so the "mantaui" project, whose work happens in worktrees, has no project chat until a chat in its own folder sends a first message).
- `apply` is one synchronous `store.applyRun` per run (1,235 small transactions on the corpus; plan from cache + apply took 21 s in all, the apply was not timed apart), once per plan run.
- Turn / ask attribution (decision 6) is box memory: after a restart it falls back to the newest member message's topic.
- The release rule stands: no `server-v*` / `mac-v*` tag between the 3a and 3b merges (3a alone collapses migrated conversations out of the sidebar).

## Corpus gate (this box, 2026-12-11 ~02:15 CET, on top of main with phase 2's round-2 planner; outputs `phase-3a-corpus-*.txt`)
Run 1 `--no-model --apply` (the deterministic plan): 1,235 units, 240 topics, 7 project chats, 0 failures; **the apply made 0 model calls** and attempted 0 posts. Run 2 with phase 2's kept answer cache
(`topic-cache-phase2`, 31 files) planned and applied with **0 calls** (48 calls sit behind the cached plans, one conversation that changed since the cache fell back to the deterministic plan): 1,235 units, 307 topics, 0 failures.
Both applied 1,242 units to the scratch store, 0 failed.

| Case | Expected | Found (run 2) |
|---|---|---|
| Envie | 1 root row (the chat with the most recent person's message) + the open one; every job attached; the live job's topic In progress | 1 row (`envie` 26 → 1; project chat "UI mockups for v1"). 72 topics: 35 done, 9 open, 8 waiting, 20 older. The plan's jobs are linked (59 job links box-wide). **Difference:** nothing is running in Envie right now; the five running jobs on the box belong to the "mantaui" project (below), so "the live job's topic In progress" is covered by the engine tests, not by this corpus. |
| Leasebot | 1 root row; apartments.com's scheduled prompts are background; routine runs stay on the Routines page | 1 row (13 → 1: 6 routine runs, 3 topic histories, 3 jobs leave). Project chat = the Stripe chat. 33 topics (2 open, 2 done, 29 older). 419 routine runs box-wide stay with their routines. |
| ronda | 1 root row; nothing worse | 1 row (3 → 1). 26 topics (7 open, 1 waiting, 3 done, 15 older). |
| Manta's own folder | work with one project leaves; the rest stay; specialists untouched | `manta-agents`: 43 windows → 4 become topic history (`topicSource`), 20 chats stay rows, 7 specialist conversations untouched. |
| Whole box | no phase-1 row of a chat outside a project disappears; rows ≤ 33 minus migrated | 89 windows → **15 rows** (stage 1: 33; 18 chats became topic history). Capo (4) and projects_ethernal-main (2) are unchanged. vcto and azcat go to 0 rows: every chat of theirs became history of another project's topics, whose project chats are rows in their own workspaces. |

Other differences from the plan report: its totals (252 done / 1 in progress / 43 open / 11 waiting) count the 42 topics of the "mantaui" project, which has no project chat (no conversation lives in its own folder), so they have no thread
and `topics:thread` doesn't serve them; for the other 265 topics the engine reads 189 older (done, outcome already seen), 44 done, 19 open, 13 waiting (the plan's snapshot had 11 waiting over all topics: the engine reads the live job records, where a stopped
or blocked job leaves its topic waiting, like the plan's own status function). A project chat with no window is still a row (a virtual one): all seven have a window today.

A note on tooling: two kept scratch folders of earlier report runs (`topic-migration-LQUWH2`, `topic-migration-N65DbA`) under `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/` were deleted by mistake while cleaning up this task's own scratch folders (they could not be told apart by name); they are regenerable output of `--keep` runs.
