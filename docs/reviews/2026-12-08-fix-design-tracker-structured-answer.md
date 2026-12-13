# Fix design: tracker sorter/chaser answer as a schema-checked tool call (2026-12-08)
Reviewed: `src/server/tracker/batch.mjs`, `src/server/tracker/engine.mjs` (sortBatch / chaseBatch), `src/server/checkupSummaries.mjs` (`askThroughRunner`),
`src/server/backgroundModelRunner.mjs`, `src/server/opencode.mjs` (`runSynchronousSession`), at `58e31e2a`; manta-server journal 2026-12-07..08.
Choice: **do not build the tool-call path now.** Keep the JSON-in-text answer and its tolerant parser, and plug the reply check into the runner's
existing "output failed validation → one retry on the next tier" seam, plus a log line for discarded entries. Reason: the format failures that
prompted this were one bug, already fixed, and OpenCode V2 offers no structured-output option to lean on.

## Problem and root cause
- Every "the reply was not JSON" discard in the journal (10:58, 11:20, 11:29 on 12-08) came from one cause: the one-shot session ran on OpenCode's
  `title` agent, so the "answer" was a thread title ("Tracker sorter tool-call schema triage" is this very item being titled). CONFIRMED, fixed by
  #1861 (`agent-learning` class now runs on `general` with tools denied, `backgroundModelRunner.mjs:49`).
- Since #1861 (11:51) to 16:05: **zero** format discards. Batch failures left are transport/prompt errors, a budget wait and one stale-item drop
  (MEASURED, journal; small sample, ~4 h, 3 projects). Sorting is visibly working (items get labels; their launches are what's failing now, see below).
- One real gap: entries that parse but fail the ajv schema (`parseBatchReply` → `bad`, `batch.mjs:84`) are dropped without a log line, so their
  rate is unmeasured. A whole reply that holds no list waits 30 min (`BATCH_RETRY_MS`, `engine.mjs:23`) before the next try.

## Can the runner do tool calls or structured output? (the item's precondition)
- **Structured output: no.** OpenCode V2's prompt body is `{id, text, files, agents, skills, metadata, delivery, resume}`, closed
  (`additionalProperties:false`); `generate/text` takes only `{prompt, model}` (docs openapi.json, read 2026-12-08). The V1 `format: json_schema`
  option survives in the pinned 2.0.30 binary only as a `SessionV1` schema. (Library entry "OpenCode V2 HTTP API: structured output", 0 days old.)
- **Tool calls: yes, but not forced.** The runner runs a real session (`runSynchronousSession`), so a plugin tool can be offered; there is no
  `tool_choice: required` in the V2 API, so the model may still answer in text. Today the session is created with "deny every tool"
  (`opencode.mjs` `DENY_ALL_TOOLS`), and the runner only returns the reply text, not tool inputs.

## Options
| Option | Right on failing + neighbouring cases | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Plugin tool `tracker_answer` (schema = the sort/chase entry), session rule "deny all, allow this one", runner returns the tool's input; text parser as fallback | Fixes nothing observed today (0 format failures since #1861). Adds self-correction: a bad argument returns an error to the model inside the same session | +1 model step per batch (tool call, then a closing turn): roughly 1.5–2× tokens of a nano call; not forced, so the fallback stays needed. Anthropic strict schemas reject `maxLength`/`maxItems` (library entry, 2 days old), so caps stay in ajv anyway | New V2-only plugin tool + a per-class allow-list in the runner + tool-part extraction in the one create→prompt→poll primitive; the check-up summaries and learning (same class) don't need it | M, plus a binary probe on every OpenCode pin bump | Reject for now |
| B. Extend the existing seam: pass a `validate` (= `parseBatchReply(kind, text).ok`) through `askThroughRunner` to the runner, which already retries once on the next tier when output fails validation (`backgroundModelRunner.mjs:91`, ~line 296); log the `bad` count per batch | Same answer format; an unparseable reply is retried at once on a stronger model instead of 30 min later; invalid entries become visible | One extra mid-tier call only when a reply fails, ≈0 today | Uses the seam built for exactly this; no plugin, no API dependency | S | **Choose** |
| C. Direct provider call with native JSON schema | Strongest format guarantee | Bypasses the seat routing / Claude-identity plugin hooks every one-shot relies on | Against the box's model path | — | Drop |
| D. `generate/decisions` (typed predicate/choice/score) | Can't carry free-text comments, ask texts, drop reasons | Experimental, unverified on 2.0.30 | Poor | — | Drop |

## Choice and why
B. The problem the item names (format adherence) has no live failures after #1861, and V2 has no structured-output switch, so A would add a
plugin tool, a runner special case and a per-call extra step to guard against a failure we can't currently see. B closes the two real gaps
(silent invalid entries, 30-minute wait after an unreadable reply) on an existing seam. A stays the next step if measurement says so.

## Build brief for @dev
- Build: `askThroughRunner(runner, { workType, validate })` forwards `validate` into the runner's `deps`. The tracker's `ask` in `index.mjs`
  takes the kind (`ask(prompt, { kind })` from `sortBatch` / `chaseBatch`) and passes `validate: (r) => parseBatchReply(kind, r.text).ok`.
  In both batch functions, when `parsed.bad.length > 0`, log one line `[tracker] the <kind> batch for <project>: N entries didn't match the
  format (items …)`.
- Out of bounds: no plugin tool, no change to `runSynchronousSession`, no change to the prompt wording or the parser, no change to the check-up
  summaries' or learning's calls (they pass no `validate`).
- Settled: the escalation stays the runner's own rule (nano → mid, once per call); a budget refusal on the retry is still "wait", not "discard".
  The 30-minute backoff stays for replies that fail after the retry.
- Acceptance: (1) a stub runner returning a title-like reply then a valid list → one batch applied, two runner dispatches, second on the mid tier;
  (2) a reply with one bad entry → the good ones applied, one log line naming the bad item; (3) budget refusal on the retry → items stay due;
  (4) existing `batch.test.mjs`, `engine.test.mjs`, `trackerAsk.runner.test.mjs` pass.
- Size: S (≈30 lines + tests).

## Decisions for the user (recommendation first)
- None needed for B. Revisit A only if, a week after B ships, replies that fail the format exceed ~5% of batches (follow-up filed in the tracker).

## Unverified
- Token overhead of A (1.5–2× per call) is an estimate from one extra model step; not measured.
- The post-#1861 sample is small (≈4 h, 3 projects); the dated follow-up re-measures it.
- Whether OpenCode 2.0.30 differs from the current docs' API: the prompt schema matched what Manta already sends; not probed live.
