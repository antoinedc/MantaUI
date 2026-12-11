# Topics (consolidated work) — what to know before changing `src/server/topics/`

Spec and contract: `docs/specs/consolidated-work/` (`spec.md`, `phase-3-4-contract.md` is binding for the wire shapes, `phase-3a-notes.md` records what 3a decided).

- **One file, two layers.** `store.mjs` is the sorting plan's store (`topics/state.sqlite`, `user_version` 1); `liveStore.mjs` adds the live tables to the SAME file
  with `CREATE TABLE IF NOT EXISTS` and **never bumps `user_version`** (a box rolled back opens the file and ignores them). A new table goes in `liveStore.mjs`; only a
  change of meaning may bump the version. Every write goes through `store.write` (one connection, one transaction), bumps its thread's revision and schedules ONE
  coalesced `topics.updated` hint.
- **Status is never stored.** `core.mjs` computes it on read from facts (`status.mjs`): running set and pending asks, the jobs snapshot, holds, `done_at`, the newest member
  message or linked job. "Reopened" is a fact too (something newer than `done_at`). No history read on a `topics:thread` call except the one cached bounded
  "since you were here" read.
- **No workflow vocabulary, no agent names** in this folder (`requests/noWorkflowVocabulary.test.mjs` scans it, including the word "phase").
- **Heavy reads go through `dbTasks.topicHistory`** (bounded, in the db worker). The migration's apply makes no model call and writes nothing outside this store.
- **Exactly-once posts.** An outcome card's message id is minted and stored (`topic_post`) before anything is sent; the send carries it; the sweep retries with
  back-off. A guard written as `x = (async () => { … finally { x = null } })()` must start with `await null`, or a body that finishes synchronously leaves a stale promise.
- **A card starts no model turn** (`CARD_POST_OPTIONS` in `outcome.mjs`: `resume: false` + `delivery: "steer"`; `queue` gives the card a reply of its own).
  **Manta's own Done** (`lead.done` → `finish({ callerSessionId })`, a tool call inside the chat's running turn) awaits the post before it returns, so the card lands in the
  current turn: in the transcript before the turn ends and before Manta's closing text. It delivers only THIS topic's card and waits at most `IN_TURN_POST_LIMIT_MS` (8 s): on timeout Done still returns ok (the topic is already closed), the `inTurn` mark stays until the post really finishes (the sweep skips a card in flight), and a failed late post is retried by the sweep under the hold. Every other post (the quiet close, a retry after a failed in-turn post) is held while a turn
  runs (a card admitted into a running turn with no next step is answered when it ends) and OpenCode V2 shows it when the session next runs, just before the person's next message.
  Proof on the real binary: `scripts/opencode-v2/topic-outcome-card.e2e.mjs`.
- **Membership is recorded BEFORE the post** (`beforeSend`, called from `opencode.mjs` `postPrompt`): with a `topicId` its failure is the send's failure.
- Tests build a world with `liveKit.mjs` (scratch store, fixed clock, recorded side effects); the plan side uses `testKit.mjs`.
- **Quiet close covers sorted (`created_by migration`) topics too, with no card and no model call** (`closeSorted` in `outcome.mjs`). The sorting stamped every topic's `updated_at` with the moment it was applied, so "last activity" is never `updated_at`. **One rule for sorted and live topics (`lastPersonActivity`): a topic closes 3 days after the person's own last message in it (its start is the floor); running work and anything waiting on the person already keep it open through the `open` status gate. Finished agent work (a linked job's time, a work end) does NOT keep it open** (approved rule 5). It is closed as of the moment it went quiet; one quiet for over two days is already seen (Older), as the sorting does.
- **A failed or stopped task stops counting as "waiting on you"** once the chat has shown something newer than its end (`thread.lastSeenAt`, `seenAt` in `topicStatus`) or two days after it ended (`FAILED_WAITING_MS`). A blocked one (it asked for a decision) never expires. `markSeen` bumps the thread revision when the mark moves, because a cached read would otherwise keep the old status.
- **A handoff's work joins an existing topic before a new one is made** (`floor.mjs` `topicOfEarlierWork`): the job it continues, else a job on the same branch (same thread), else the topic of the message the request names. Handoff topics are titled by the request record's title, else the job's real title, else the person's launching message, else "New topic"; `renamePlaceholders` replaces a placeholder title (never one a person set: `title_source` must still be `handoff`).

