# Background-message routing (consolidated work, phase 4a)

Brief `docs/specs/consolidated-work/phase-4a-dev-brief.md`, contract `phase-3-4-contract.md` (same folder). A background prompt (a follow-up, a webhook,
a plugin job, a message from another session, a tracker post) aimed at a chat Manta leads, in a registered project's folder, is **read by a hidden
session first**; only what deserves it reaches the founder.

- **One decision, one place.** `promptDelivery.deliver` asks `route` once, before anything is queued. An object answer = taken over (the sender gets the
  same "accepted / queued" it gets today); `null`, a throw or `noRoute: true` = the old defer-while-busy delivery, byte for byte. Routed origins:
  schedule, webhook, plugin, peer, tracker. Never routed: routine, user, job, unknown, `background-ask`, anything aimed at an agent's conversation, a job, a
  subagent or a chat outside a project (`classifyTarget` in index.mjs).
- **Never lose a message.** `router.route` writes the durable queue row (`triage_queue`) BEFORE it answers. The runner (`triage.mjs`) gives each row one
  hidden session; every row ends in exactly ONE `background_item` (`store.recordItem`, `INSERT OR IGNORE` on `queue_id`): quiet, card, tell, ask or
  `fallback`. Any failure (target no longer routable, session can't start, model error, 10 min, a decision whose effect couldn't be carried out, a restart
  past 2 attempts, queue over 50 per project, a text over 256 KB) delivers the message the old way with `noRoute: true` and records the reason.
  Delivery happens BEFORE the record: a crash in between repeats a delivery, never loses one.
- **Quiet is invisible.** `background_item` is read only on the box (`store.readItemsForBox`). No rpc channel, hint, part or count returns it; the one
  channel is `background:live-cards`. `route.test.mjs` scans `rpc.mjs` for the store's readers. Do not add one.
- **Decisions are tool calls bound to ONE running triage session** (`decisions.mjs`, `route.mjs`): the box finds the queue row by the caller's session id.
  Five of them: `bg_quiet`, `bg_card`, `bg_tell`, `bg_ask`, and `bg_chat` (hand the ORIGINAL message back to its chat, exactly as a fallback delivers it,
  recorded as a `fallback` with reason `handed back: <why>`; used when the check needs something the hidden session can't do). First effect wins; every
  effect is posted under an id derived from (queue row, purpose), so a retry is admitted once. A failed effect records nothing and the run falls back.
- **What the hidden session may use (`triageRules.mjs`, owner review round 2).** It runs in a NEUTRAL folder (`statePath("background","run")`), so no project
  instruction file is loaded and paid for, with `deny *` then an allow list: the five `bg_*` tools, the read tools (`read`, `glob`, `grep`, `list`, `box_read`,
  `plugin_status`, `plugin_list`, `delegate_list`, `peers_list`, `peers_inspect`, `webfetch`, `websearch`), the project's folder as `external_directory`, and
  `shell` — except for a webhook message (its text is written by someone outside the box). Then every non-allow rule of the chat's own ruleset, and a deny for
  any allowed tool the chat itself wouldn't allow: never more rights than the chat. Nothing that starts work outliving the session (tasks, follow-ups,
  webhooks, plugin runs, peer messages, notifications). A table test in `plugin-pack.test.mjs` fails when a tool of the pack is neither on the list nor denied.
  A new Manta tool is therefore denied by default; add it to `READ_TOOLS` only if it is a pure read.
- **Telling is for failures, final results asked for, a person's new message, a reminder asked for** — and each check-in's prompt carries the last 3 recorded
  outcomes of the same source (7 days; origin + `source_ref`, origin + chat for a plugin completion), with "if this adds nothing, choose bg_quiet". No wording
  names a source. `box_read background_items` is the read-only way for Manta to answer "did anything come in about X?" (no rpc channel).
- **The store pauses, it does not die, on a transient failure** (a full disk, a busy file): `isDegraded()`, every delivery goes the old way, and the 60 s sweep
  calls `retry()` (a real write probe), after which `recover()` reads the queue again. A corrupt / newer-layout file is off for good. A decided row whose hidden
  session was never deleted gets its delete time from `recover()`.
- **Live card** (`liveCard.mjs`): one per schedule job; a no-news check changes the card in the store only (no message); news posts a new anchor and the old
  one stops being drawn; history folds identical neighbours (≤ 50). `engine.sweep` (60 s) ends a card whose job is gone / disabled or whose topic is done.
- **Topic pieces are optional deps** (`topicBrief`, `topicOfScheduleJob`, `addHold`, `clearHold`, `onLiveCardChange`, `topicDone`): absent until phase 3a is
  wired in `index.mjs`.
- **State** only through `statePath("background", "state.sqlite")`; a corrupt / newer file switches routing OFF, logged once, and every delivery goes the
  old way. Tests use `fakes.mjs` (temp store, manual clock, fake opencode, scripted model); live proof: `scripts/opencode-v2/background-triage.e2e.mjs`;
  corpus gate: `scripts/background/triage-replay.mjs`.
- A triage run is the check-in the founder already scheduled, so it is not refused by the background-work budget; its tokens are recorded on the item
  (`tokens_in` / `tokens_out`).
