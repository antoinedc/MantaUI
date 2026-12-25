# Handoff engine: per-event work (src/server/handoff/)

Notes for `src/server/handoff/`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under `src/server/handoff/`.

**A sender's message is never stored during a switch (fence + commit).** `admitPrompt` / `admitSynthetic` wait for the switch,
or throw the retryable "try again in a moment" (`handoffSwitching`). Answering "accepted" and keeping it lost the text when the
drain was refused. The journal (`state.held`) is only for the background-result relay (the commit itself relays, so it cannot
wait), results held while the text is written, and entries an earlier version left (tests: `engine.switch.test.mjs`).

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

