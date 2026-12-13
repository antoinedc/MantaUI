# @dev brief — Consolidated work, phase 4a: background messages go to Manta, not into the chat (box)

Spec §6 (phase 4 routing, decided §11 Q5), `rules.md` §6–§7 **with the founder's override: a message Manta keeps quiet is
shown nowhere** (no Handled quietly list, fold or count), plan phase 4. Contract: **`phase-3-4-contract.md` (binding)** — §1
paths, §5 parts / channel / origin stamp, §7 optional engine deps. Phase 1 already records every background prompt's origin and
`source_ref` at the prompt chokepoint (`promptOrigins.mjs`); all background senders go through the defer-while-busy delivery
engine (`promptDelivery.mjs`).

**Base:** `write-phase-2-dev-brief-topic` (= main with phase 1). **Start now** — 4a needs nothing from phases 2–3: the project is
resolved from the target chat's folder, and the topic pieces come through optional deps (contract §7) that are absent until 3a
merges. Rebase onto `main` after 3a merges and wire the deps then. On return, send the branch to @tech-lead for owner review.
**Ships in the same release as 4b** (contract §1).

**What 4a is:** a background prompt aimed at a chat in a project (a scheduled follow-up, a webhook delivery, a plugin completion,
a message from another session, a tracker post) is no longer posted into that chat. A fresh hidden Manta session for that project
reads it and decides one of four things: keep it quiet (logged on the box only), update a live progress card, tell the founder in
one short note, or hand a decision to the project chat so Manta asks the founder there.

## Rules for this task
- **No controls.** No button, setting, toggle, list or count; quiet items are never returned by any renderer channel. The routing is
  the decided default (§11 Q5), not opt-in.
- **Never lose a message.** Every routed delivery ends in exactly one recorded outcome. Any failure of the routed path (no project,
  triage can't start, model error, queue full, the box restarting mid-run past the retry) falls back to **today's delivery into the
  chat** (defer-while-busy) and records `action: "fallback"` with the reason.
- **Never interrupt the founder:** the triage session is separate; anything it posts into a chat goes with `delivery: "queue"`.
- **Model calls** are ordinary chat turns of a hidden session (`withInternalMarker`), on Manta's agent and model; the session is
  deleted after its outcome (kept 24 h when it ended in `fallback`, for debugging).
- Background-work level: a triage run **is** the check-in the founder already scheduled (today it is a turn in the chat), so it is
  not refused by the background budget; book its usage like the chat turn it replaces. Record that in your report.
- State only through `statePath()`, own file `statePath("background","state.sqlite")` (WAL, 0600 in 0700, lazy open, one writer;
  a corrupt / newer file → routing switches itself off, logs once, and every delivery goes the old way). Tests never touch
  `~/.manta` or the live OpenCode DB.
- No workflow vocabulary, no agent names in code paths. The tool file is V2-only (`V2_ONLY` in `plugin-pack.test.mjs`).
- Heavy work on Freestyle only (`~/.local/bin/fs-run.sh manta <worktree> '<cmd>'`); targeted tests while iterating; the full check
  once at the end; `scripts/check-duplication-gate.sh` must pass. Draft PR at most; **never merge**. Existing boxes converge on
  update (store created on first use, tools installed by the normal plugin install).

## Decisions made in this brief (owner's call, two-way doors; recorded in spec §13)
1. **"A small separate Manta session per project" is built as a fresh hidden session per delivery, serialized per project.**
   A long-lived triage session would grow by one turn per check-in (27 recurring follow-ups, up to 48 a day each) and reproduce the
   context growth phase 4 exists to stop; a fresh session starts from the same cached system prefix, stays at one turn, and is easy
   to clean up. At most one triage run per project at a time, 2 box-wide; others wait in a durable queue (≤ 50 per project; beyond →
   fallback).
2. **Own store file** (`background/state.sqlite`) instead of the topics file: 4a is built in parallel with phases 2–3 and must not
   edit their store. Tables: `background_item`, `live_card`, `triage_queue`. Topic ids are plain strings (no join).
3. **Which deliveries are routed:** origin `schedule` (prompt kind), `webhook`, `plugin`, `peer`, `tracker`, aimed at a session
   that is a chat (phase-1 `sessionRole` = `chat`), led by Manta, in a registered project's folder (read-only registry lookup).
   **Not routed:** origin `routine` (a routine the founder moved into a chat runs there on purpose), `user`, anything aimed at an
   agent's conversation, a job, a subagent or a chat outside any project (they keep today's path), and schedule `notify` jobs.
4. **A decision for the founder goes through the project chat**, not the hidden session: `bg_ask` delivers one queued prompt into
   the project chat (origin `background-ask`, with the topic) telling Manta what needs a decision; Manta asks there with the existing
   question tool, so the question card, the red "?" and Needs you work as today. Costs a project-chat turn only for real decisions.

## What to build

### A. Store (`src/server/background/store.mjs`)
`triage_queue (id PK, project_slug, target_session_id, origin, source_ref, text, topic_id, enqueued_at, state
(queued|running|done|fallback), attempts, triage_session_id, error)`; `background_item` (spec §2 columns + `triage_session_id`,
`tokens_in`, `tokens_out`); `live_card` (spec §2 columns: `id, topic_id, schedule_job_id UNIQUE, target_session_id, watched,
status_line, needs_you, checked_at, next_at, message_id, history (json, ≤ 50, collapsed), ended_at`). Retention: background items 30
days or 5,000 rows; ended live cards 30 days; done queue rows 7 days. A revision per target session for the hint.

### B. The router (`src/server/background/router.mjs`, hooked into `promptDelivery.mjs`)
One decision at the delivery engine's entry (the single place every background sender passes): routed (decision 3) → enqueue durably
and return the same "accepted" answer senders get today; else the old path untouched. The topic of a delivery: schedule →
`topicOfScheduleJob(source_ref)`, else none (deps optional). The **target for posts** = `projectChatOf(target).liveSessionId` when
3a is present, else the target session.

### C. The triage run (`src/server/background/triage.mjs`)
Per queued item: create a hidden session (internal marker, `metadata.manta.triage = {queueId, project, origin, sourceRef}`, Manta's
agent and model, the project folder, the **same permission ruleset the target chat has** with `question` denied — a check-in may
need the same tools it uses today), send one prompt: a short triage instruction (below) + the source in plain words ("Scheduled
check-in every 30 minutes", "Webhook *name*") + the message text + the topic brief when there is one (`topicBrief`, ≤ 2 KB: this is
spec §6's "topic brief appended at fire time") + for a live card the card's current status. Completion from the session's raw
execution outcome (as delegate's V2 jobs do). Exactly one `bg_*` call decides; none → one re-prompt ("Decide with one of the four
tools"), still none → `quiet` with summary "no decision recorded". Model error / timeout (10 min) / restart past 2 attempts →
fallback.

Triage instruction (put the final wording in the plugin tool descriptions and this prompt; plain words): you are reading a
background message for the founder's project; do the check it asks for if it asks for one; then choose exactly one: nothing worth
the founder's attention → `bg_quiet`; progress on a repeating check-in → `bg_card` (news only when the status changed); something
the founder would want to know (a finished outcome, a failure that changes their plans, **a reminder they asked for**) →
`bg_tell`; a decision only they can make → `bg_ask`. Never paste the raw payload; one or two sentences.

### D. Tools (`docs/opencode-plugins-v2/manta/tools/background.ts` → `POST /api/background/<op>`)
Bound to a **triage session** only (the box checks the caller's session carries the triage metadata and is running that queue
item); first call wins, later ones refused "Already decided for this message".

| Tool | Args | Effect |
|---|---|---|
| `bg_quiet` | `summary` (≤ 200) | `background_item` action quiet. Nothing visible. |
| `bg_card` | `watched` (≤ 80), `status` (≤ 160), `news` (bool), `needsYou?` | only for a recurring schedule source (else refused "Live cards are for repeating check-ins"). First time → card + post a `live-card` anchor part (contract §5). No news → update status / `checked_at` / `next_at` (from the cron) + history (identical consecutive statuses collapse into one range) + hint; nothing posted. News → post a new anchor, set `message_id` to it (only it is drawn). `needsYou` → also as `bg_ask`. While a card runs, `onLiveCardChange(topicId)`. |
| `bg_tell` | `text` (≤ 400) | post a `topic-note` part (contract §5) into the target chat, with the topic. |
| `bg_ask` | `text` (≤ 400) | decision 4: `addHold({topicId, kind:"ask", text, sourceRef})`, deliver one queued prompt into the project chat (origin `background-ask`, `topicId` when known: through the same send path as a chip send), cleared (`clearHold`) when that turn ends. |

### E. Live card lifecycle
A sweep (the existing 60 s one) ends a card when its schedule job is gone or disabled, or its topic is Done (deps): `ended_at`, final
status kept; no post. Rules §7: one copy, moves only on news, history folded.

### F. Channel, hint, origin stamp
`background:live-cards {sessionId}` (contract §5; cards whose anchor or target is in that session's lineage); hint
`background.updated`; `info.origin` stamp on routed-origin user messages (contract §5) beside the `info.command` stamp. **No channel
returns `background_item` rows.** Manta can still answer "did anything come in about X?" with its existing box-read tool on the
store (document the table in the box-read tool's notes; do not add a renderer path).

## Acceptance criteria
1. A routed delivery never appears in the chat as a message; every one ends in exactly one of quiet / card / tell / ask / fallback,
   recorded once — across a restart at each step (enqueued, session created, prompt sent, tool called, posted).
2. Not-routed origins and targets (decision 3) behave exactly as before (same delivery, same defer-while-busy).
3. Any failure falls back to today's delivery with the reason; a corrupt store switches routing off (all deliveries the old way).
4. Live card: first check posts one anchor; 10 no-news checks post nothing and update the time; one news check posts one new anchor
   and the old one is no longer current; history collapses identical runs; the card ends when its schedule goes.
5. `bg_ask` produces one queued prompt in the project chat with the topic and a hold that clears when that turn ends; the founder's
   turn is never interrupted.
6. One triage run per project at a time, 2 box-wide, queue bound 50 → fallback beyond.
7. With 3a absent: routing works, no topic brief, notes carry `topicId: null`. With 3a present: brief appended, topic attached.
8. Triage replay below passes; typecheck, `npm test`, plugin-pack tests and the duplication gate pass on Freestyle.

## Tests to write
- `background/store.test.mjs`: lazy open, modes, retention, corrupt / newer file → off.
- `background/router.test.mjs`: every origin × target role / folder of decision 3; durability of the queue; same sender answer.
- `background/triage.test.mjs` (fake opencode): one decision; none → re-prompt → quiet; double call refused; error / timeout /
  restart → fallback once; concurrency per project and box-wide; queue overflow; session deleted after (kept on fallback).
- `background/liveCard.test.mjs`: create, no-news update, news repost, collapse, needsYou, end by schedule / topic, `next_at` from cron.
- `background/ask.test.mjs`: queued prompt with topic, hold add / clear, never `steer`.
- Tool binding tests (`/api/background/*`): only the running triage session of that item; forged ids refused.
- Origin stamp test in the messages read path; `rpc` test for `background:live-cards`; no channel returns background items (a test
  that scans the rpc table for the store's read functions).
- `scripts/opencode-v2/background-triage.e2e.mjs` (scripted model, sandboxed opencode + real manta-server): a schedule fire → a
  triage session → `bg_card` → anchor part in the chat; a webhook → `bg_quiet` → nothing in the chat.

## Triage replay (corpus gate; commit to `docs/specs/consolidated-work/phase-4a-replay.txt`)
`scripts/background/triage-replay.mjs`, read-only on this box's data: picks up to 30 recent background prompts from copies of the
prompt-origin store and the OpenCode DB (read-only) — at least 10 scheduled (including Leasebot's Apartments.com follow-ups), and
every webhook / peer / plugin / tracker one available — and runs each through the **real** triage code in a sandboxed opencode
(never the live box), ≤ 40 model turns. It prints per message: source, Manta's decision, the note / card text, tokens in / out; and
for 5 of them the tokens of the same message as a turn on a copy of its chat (`contextReport` sizes are enough; no need to run it).

Gate: every message has exactly one decision; no `tell` / `ask` repeats a raw payload; repeated identical scheduled check-ins with no
change end `quiet` or `card` without news; triage tokens per message are at most one fifth of the chat-turn estimate for the same
message (spec §9: ~15× expected). The owner reads every `tell` and `ask`. Independent case: the webhook / peer messages (not the
scheduled ones the design was drawn from).

## Report back
Branch and commit; the replay output and your reading of it; how you booked usage (decision in rules); Freestyle, plugin-pack and
duplication-gate results; anything unclear in the contract; any control you thought was needed and didn't build.

## What the owner (@tech-lead) checks in review
1. Never-lose: read the router, queue and triage state machine; re-run the restart tests; inject a failure at each step in the e2e.
2. Not-routed paths untouched (diff of `promptDelivery.mjs` is the single entry decision).
3. Quiet means invisible: no channel, hint or part exposes `background_item`; no count anywhere.
4. Tool binding: only the running triage session; first call wins.
5. Cost: re-run the replay's token columns on 5 messages; the 1/5 gate holds from the numbers, not the estimate.
6. Live card: one current anchor, no-news posts nothing, ends cleanly.
7. No unapproved control, no workflow vocabulary, duplication gate green.
After merge (lead runs it on this box, with 4b): the next firing of a recurring Leasebot follow-up adds no message to its chat; a live
card appears or nothing does; `background/state.sqlite` holds one item per firing; the founder's Needs you shows only real decisions.
