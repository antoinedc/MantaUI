# Live feedback, one-time re-sort: build notes

Brief: `live-feedback-phase-2-dev-brief.md` (on branch `write-dev-briefs-for-live-feedba`). Gate outputs: `live-feedback-phase-2-gate-1..5.txt` here.

## The brief's decisions 1–6, as built

1. **"Touched" is decided per topic.** `resort.mjs` `touched()`. A touched topic is kept with its messages; the new plan's topics for the rest of that conversation are
   applied without those messages (a new topic's id is recomputed from its first remaining message; a new topic left empty is dropped).
2. **Touched = a deliberate act by the founder or Manta after the first apply:** a move into or out of it (`topic_move`); a message sent into it (any membership
   reason but `migration`: `chip`, `source`, `moved`, …); a title or title source that differs from the applied plan's; a `done_at` later than the first apply whose
   kind is not `quiet`; a `topic_promotion`, `topic_suggestion`, `topic_card` or `topic_post` row. **Not touched:** a quiet close by the box, a seen mark, a job /
   schedule / hold the box linked by its own rules (all carried over).
3. **Links the box made are re-pointed.** A job moves to the topic the new plan attaches it to (the planner's own `attachChild` rule: the request that names its
   message, else the message before it started), else to the topic holding the replaced topic's first message. A schedule or hold follows the replaced topic's first
   message.
4. **A replaced id redirects.** `topic_replaced (old_id PK, new_id, run_id, at)`; `liveStore.follow()` is used by `engine.move`, `validateSend` and `beforeSend`
   (one hop; an id that exists is never followed).
5. **The answer-cache key is `ANSWER_VERSION`, not `PLANNER_VERSION`.** `ANSWER_VERSION` is 2 (the prompt now names a target topic count per window, see below).
6. **Done topics from the re-sort follow the existing "Older" rule** (ended more than 2 days ago → arrive seen).

## What I decided myself (two-way doors)

- **Undo of the re-sort works from a journal**, not by re-applying the older run's stored plans: `topic_resort_journal` keeps the rows the re-sort deleted, the prior
  state of rows it changed and the units it marked `replaced`; `undoRun(v2)` puts them back exactly (and keeps anything the founder did since). Kept 30 days
  (`JOURNAL_KEEP_MS`), then the copy made before the re-sort is the last resort (a clear error says so). Re-applying plans would not restore `created_at`,
  hold text, a note, a link check, …
- **The copy** is `state.sqlite.pre-resort-v2-<date>` beside the store (`VACUUM INTO`, every table's row count compared, mode 0600, never overwritten, never pruned). It
  needs twice the store's size + 64 MiB free. No copy → no run is started, one warning, the next sweep tries again.
- **Only `waiting` units are retried** (one per tick, each at most every 30 minutes). A unit whose messages could not be read stays `failed` with its old rows;
  it is not retried (gap: such a conversation keeps its first-sorting topics).
- **A conversation that gives up after 7 days** becomes one closed "Earlier in …" topic (`doneKind: quiet`, no card). It is closed even when work of it is still
  running; its status shows that work until it ends.
- **A launch message the AI left as plain chat** joins the topic of the nearest earlier message of the person that the *AI* put in a topic; only with none does it
  become a `launch` topic (titled by the work, else the conversation, else its own first sentence). A `launch` topic made this way is never joined by a later one.
- **The prompt names a target topic count** ("about one per ten messages, at most one per six" of the window: `targetTopics`), because the first live gate showed
  mid-size conversations split into one topic per two or three messages. The answer is not refused for ignoring it. Measured on six mid-size Envie/ronda/mantaui/Leasebot
  conversations it moved 6 → 5, 6 → 4 topics and left the others alone: the model's topics there were distinct subjects.
- **Per-box cap:** the planner's per-run caps (80 calls, 500 k in, 100 k out) count across retries (each waiting stub keeps what it spent), plus the 100-calls-a-day
  ledger. The one-off goes over the plan-quota refusals only (`level-cap`, `window-busy`, `projected-high`); it still stops on `off`, `exhausted`, `usd-cap`,
  `unavailable` and on a pay-per-token key.
- **The gate tooling** reads copies and writes only into a scratch folder. Fidelity choices: a folder the path lookup answers with a workspace root (a container) takes the
  answer the box recorded in its first sorting (the live registry also knows a checkout by its git remote); the gate runs the box's floor sweep after the apply (it renames a
  hand-off topic that still has a placeholder title); its "before" numbers are the store as copied (the quiet-close sweep of the quick fix is not run, so a topic that
  closes on its own is counted as active before); there is no live running / asking set. Budget states are built from the budget copy's own windows (the plan readings are
  not on disk); `level-cap` is the state the box logged at 09:31 UTC on 11 Dec (weekly 5.97 % of a 5 % cap, the plan at 7 %).
- **Content hashes** (tests and gate) leave out the run bookkeeping tables and `thread_revision` (a cache counter that only goes up).
- **"No write outside the scratch folder"** is shown by the path guard (`assertScratchPath`) and by the store the run wrote being inside it; the live box itself keeps
  writing its own store while the gate runs, so a before/after diff of the live files would prove nothing.

## Rollback

The re-sort adds tables only (`topic_replaced`, `topic_resort`, `topic_resort_journal`) with `CREATE TABLE IF NOT EXISTS`; `user_version` stays 1 and no column of an
existing table changes (a test pins both). The release before this one opens the file and ignores them.

## After release (the lead runs it)

See the brief's "After merge" list. One addition: `topics:migration` now carries `plan.totals.waiting`, `plan.totals.perRequestTopics`, `plan.waiting[]` and
`run.overLimit` (the count of model calls that went ahead over a limit refusal). The sweep logs one line per run: `[topics] re-sort: N model call(s) went ahead over a
background-limit refusal (level-cap: N)`.
