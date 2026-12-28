# Handoff engine: per-event work (src/server/handoff/)

Notes for `src/server/handoff/`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under `src/server/handoff/`.

**During a switch (`isSwitching`), who keeps the message decides.** A sender that still has it (`admitPrompt` / `admitSynthetic`,
and `deliver` with `mayRefuse`) is refused before anything is posted or stored: answering "accepted" lost text. Work whose
producer can't try again, or already accepted into the delivery queue, goes through `admitOwned*` into the journal
(`state.held`). Known gap: a journal entry OpenCode definitely refuses is still only reported and dropped, unless an app
sent it (tests: `engine.switch.test.mjs`).

**Messages sent during a handoff wait on the box** (`handoff-queue-1`, spec 2026-12-28). `handingOff` (the text is being
written, or a `clear` start is under way) makes `admit` journal every prompt and result; nothing cancels or restarts the
handoff for one. The apps' own prompt comes through `admitUserPrompt` (never refused as busy, same `messageID` = one message);
its refused messages move to `state.returned` and wait for the person (`cancelHeld` / `setHeldDelivery`). Every change to the
waiting prompts calls `onHeldChanged`, which re-lists the chat's `inbox` frame (tests: `engine.queue.test.mjs`).

<!-- from "## OpenCode V2 cutover / upgrade (`src/server/upgradeV2*.mjs`)" -->

**Per-event work must be proportional to what the event changed, not to the size of a store (2026-11-30 OOM).** A box that has
been used for months carries big stores (`handoffs.json` 13 MB, `delegate-jobs.json` 7 MB). The handoff engine used to deep-clone its
whole state and queue that clone behind a serial writer on EVERY `session.deleted` — hidden one-shot sessions included — so ~500
one-shots in 30 minutes outran the writer and the queue of clones grew to the 4 GB heap limit (twice: crash, restart, crash).
Rules now: a deletion persists only when it changed something, and saves that wait behind a running one share one lazily taken
snapshot (`persist()` in `handoff/engine.mjs`, test `handoff/engine.persist.test.mjs`). Any new per-event observer must early-return
for sessions it has no state for and must never queue a full-store write per event. The memory harness
`scripts/opencode-v2/session-churn.mjs` (real opencode + real manta-server in a sandbox, hidden-session churn, `--seed-handoffs 534`)
reports the PEAK heap during the run as well as the retained one — a queue that drains afterwards still kills the process.

**Where the state lives (`store.mjs`).** `handoffs.json` holds what is still moving, plus the links; a finished record sits in its
own file in `handoff-records/`. THE ONE RULE: a record leaves `handoffs.json` only once its own file is flushed to disk and identical
to it. Record files only ever get bytes that already landed in a save, and on start the main file wins. `handoffs.json` stays the
only place where a step becomes durable. "Identical" is compared at every save, never flagged. A written text whose start is still
to come (`internal.writing`) counts as moving. Spec: `docs/superpowers/specs/2026-12-26-handoff-cheap-saves.md`.
