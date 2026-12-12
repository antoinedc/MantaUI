# Fix design: GPT-6.2+ rewrite — automatic fallback when OpenAI rejects it (2026-12-12)

Tracker #35. Reviewed: `docs/opencode-plugins-v2/manta-claude-max/lib/exchange.ts`, `lib/codex.ts`, `index.ts` at `origin/main` 32380cb7 (PR #1900 merged as 33d9d9d7); owner reviews `2026-12-12-owner-review-pr-1900-r2-default-on.md` (N2, N4) and `…-round-2.md`.
**Choice: resend the original body once on a 400/422 from a rewritten request, and when the original then succeeds, stop rewriting in that opencode process for one hour.** Automatic, no setting, no restart; the env switch stays as the manual override.

## Problem and root cause
- Behaviour today: on every GPT-6.2+ Codex request the plugin replaces the system prompt in `instructions` with a stub and moves it into a leading developer message (`exchange.ts:432-441`). The Codex endpoint is undocumented; it accepted the stub in one probe on one account and one model id (owner review N1/N4). If it starts refusing it (historically this endpoint answered 400 "Instructions are not valid" when `instructions` did not match what it expected — from memory, unverified), every GPT-6.2+ turn fails until someone sets `MANTA_OPENAI_SYSTEM_AS_DEVELOPER=off` in the opencode service and restarts opencode, which ends every running turn. CONFIRMED by reading the code: nothing reacts to a rejection.
- Where it starts: the response hook only handles requests registered in `sent`, and the recovery ladder (`recover`, `exchange.ts:634-727`) knows 401 / 429 / 529 / Claude long-context 400 only. A **live-login** Codex request (the box's own ChatGPT login, the default case) is never registered at all: `onRequest` returns at `exchange.ts:482-489` before `sent.set`. The rewritten bytes are the only bytes kept (`Base.body`); the original is dropped. The explicit-env API-key path (`systemAsDeveloperForApiKey`, `exchange.ts:518-546`) is in the same position.

## Options
| Option | Right on failing + neighbouring cases | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Automatic fallback: on 400/422 from a rewritten request, resend the original bytes once; if that one succeeds, latch the rewrite off in memory for 1 h | Turns keep working the first time the endpoint refuses, for all three rewrite sites (seat, live login, API key). A 400 unrelated to the rewrite costs one extra request and returns the original's own error. | One extra request per rejected turn until the latch trips, then zero; after the hour, one doubled request per hour while the endpoint still refuses. | Same hook, same `deps.send` the ladder already uses for replays. | Small. Nothing to configure. | **Chosen** |
| B. File-based switch read per request (like `~/.manta/claude-cli-version`) | Avoids the restart, but a person still has to notice failing turns and write the file; turns fail until then. | None at runtime. | A file with no writer is an operator action; a writer in Settings would be a new control (needs user approval). | Small, but adds an undocumented knob. | Dropped: does not remove the outage, only shortens the fix. |
| C. Filter on the error text (resend only when the 400 mentions `instructions`/`developer`) | Fewer wasted resends on unrelated 400s, but bets on wording OpenAI has never documented for this endpoint; a reworded error defeats it. | Saves one request on rare unrelated 400s. | — | Small. | Dropped: the cost it saves is tiny; the miss it risks is the whole outage. |
| D. Do nothing; the env switch stays the only way out | — | Outage until a human acts; the fix kills running turns. | — | None. | Dropped: the reason this item exists. |

Unrelated 400s on Codex today (context overflow, bad tool schema) are rare and already end the turn; with A they cost one more request and show the same error, because the original body is what OpenCode built and its answer is the truth.

## Choice and why
A fixes the class (any rejection of the rewritten shape, on any path, any future model id the forward match catches — N4), needs no person and no new control, and plugs into the replay machinery that already exists. The latch keeps a permanent refusal from doubling every request. B and the env remain useful only as a manual override, and the env already exists.

## Build brief for @dev
**Goal:** a GPT-6.2+ request the plugin rewrote never fails a turn because of the rewrite: on a 400 or 422 it is resent once with the exact bytes OpenCode built, and once that proves the rewrite was the cause, the plugin stops rewriting for one hour in that process.

**Read first:** `docs/opencode-plugins-v2/manta-claude-max/lib/exchange.ts` (`Base` ~113, `onRequest` 362-515, `systemAsDeveloperForApiKey` 518-546, `recover` 634-727, `onResponse` 767-781), `index.ts` (`log` ~45-51), `scripts/opencode-v2/gpt62-developer-system.test.mjs`, `scripts/opencode-v2/gpt62-body.e2e.mjs`, this note.

**Build:**
1. Keep the original. In `onRequest`, when the Codex rewrite applies (`developerSystem` true), keep `wire` (the bytes OpenCode built, still compressed) as `Base.original`. In `systemAsDeveloperForApiKey`, keep the original bytes and headers too.
2. Seat path (registered in `sent`): add the FIRST step of `recover`: `(status 400 || 422) && s.original && !used.original && !s.signal.aborted` → `used.original++`, replay `build({ ...s, body: s.original }, s.identity)` with the original `content-length` handling (drop it, as today), `adopt` it, and from then on `s.body = s.original` and `s.original = null` so any later replay in the ladder (a 429 retry, a seat switch) sends the original. The rest of the ladder is unchanged.
3. Live-login path and API-key path: do NOT put them in `sent` (that would give the live login the 429 retry / seat-limit reporting it does not have today). Use a separate `WeakMap<Request, () => Request>` (`fallbacks`, like `sent` and `unsigned` at `exchange.ts:219-220`), set only when the request was rewritten, holding how to rebuild the original (same URL, method, headers OpenCode built with content-length removed, original bytes, same signal). In `onResponse`, after the `unsigned` and `sent` lookups, look it up, delete it, and on 400/422 (signal not aborted) send the original once through `deps.send`, cancel the first body, and hand on the new response whatever its status. Any other status: hand on the response untouched and just delete the entry.
4. The latch: one variable in `createExchange`, `developerOffUntil` (ms). When a fallback's original answers 2xx, set it to `now() + 60 min` and log once. While `now() < developerOffUntil`, both rewrite sites behave as if the allow-list were empty (no rewrite; the Codex body may still be decoded for the fingerprint as today; the API-key path is not read). After the hour the rewrite is tried again; a second rejection trips it again. In memory only: a restart starts with the rewrite on.
5. Logs: `system_as_developer_fallback` `{provider, via: "seat"|"live"|"api", sessionID, model, status, fallbackStatus}` for every resend, and `system_as_developer_paused` `{until}` when the latch trips. Both must print WITHOUT `MANTA_CLAUDE_MAX_DEBUG` (today only `_error` tags do, `index.ts` ~50): add these two tags to an explicit always-print list there; do not rename them to `_error`. Never log a body.
6. Docs: one paragraph in `docs/repo-notes/release-box-runtime.md` (the R2 section): the fallback, the 1-hour pause, where to see it (opencode's journal: `journalctl --user -u opencode-serve | grep system_as_developer_`), and that the env switch is still the permanent off.

**Out of bounds:** no change to the rewrite itself, the stub, the matcher, the defaults, seat selection or the existing ladder steps; no new env var, file, setting or control; no resend for requests the plugin did not rewrite; no retry on any status other than 400 and 422; no parsing or matching of the error text; no live request to OpenAI.

**Settled (do not reopen):**
- Trigger is the status alone (400, 422), not the message. Wasted cost on an unrelated 400 = one request.
- One resend per request, ever. If the original also fails, its response is what OpenCode gets and nothing is latched.
- The latch needs one proof (rewritten 4xx, original 2xx). A false trip (a coincidental flake) costs one hour of uncached system prompt, nothing else.
- Latch length 1 hour (judgement call: long enough that a permanent refusal costs at most one extra request an hour, short enough that a false trip heals by itself).
- Streaming: a Codex rejection of the request shape arrives as an HTTP status before any stream; an in-stream `response.failed` is not handled (see Unverified).
- The original body is resent byte for byte as OpenCode built it (compressed); never re-encode it.

**Acceptance (corpus gate):**
- *Trigger case* (unit, `gpt62-developer-system.test.mjs`, fake `send`): live login, GPT-6.2, zstd body; first response 400 `{"detail":"Instructions are not valid"}` → `onResponse` sends exactly one more request whose bytes equal the original wire bytes, the caller gets the 200, one `system_as_developer_fallback` line; the next GPT-6.2 request in the same exchange is NOT rewritten (latched); with the clock moved past 60 min it is rewritten again.
- *Independent case, same principle:* a Codex SEAT request (rewritten, in `sent`): 422 → original resent on the same seat identity, 200 handed on; then a 429 on the resent request goes through the existing ladder with the original bytes. And the API-key path with an explicit env: 400 → original (with `instructions`) resent.
- *Neighbours that must not change:* GPT-6.1 Codex 400 → no resend; Anthropic 400 → existing long-context step only; rewritten request 401/429/529 → existing ladder, no fallback; rewritten 400 whose original also 400s → exactly two requests, the caller gets the second 400, no latch; aborted signal → no resend; a 200 → nothing extra, map entry gone (no leak: assert the map is empty after the response).
- *Sandbox e2e* (`gpt62-body.e2e.mjs --plugin`, add a `--reject-developer` flag to the recorder: answer 400 to any body whose first input item is a developer message): the Codex turn completes, the recorder saw rewritten → original on the first request and only original on the next, and the pause log line was printed without debug. The run without the flag keeps its current 7/7.
- Tests on Freestyle, targeted only: `gpt62-developer-system.test.mjs claude-max.test.mjs replay-codex-seats.test.mjs plugin-lib.test.mjs plugin-pack.test.mjs` (`~/.local/bin/fs-run.sh manta <worktree> '<cmd>' dev-manta-base`, `npm i --no-save typescript` first), plus the e2e with and without the new flag.

**Size:** S–M (one file of plugin code, one log list, tests, one doc paragraph). One PR.

**On return:** send the branch to @tech-lead for owner review.

## Decisions for the user (recommendation first)
- None blocking. Judgement call recorded: the 1-hour pause length. Override if you prefer "until opencode restarts" (simpler, but a single flake would keep the saving off for days).

## After merge (lead)
No live check can safely force a rejection from OpenAI. Check instead that a real GPT-6.2 turn on the box's ChatGPT login still answers and the outgoing body still starts with a developer message (the round-1 live check), and that no `system_as_developer_fallback` line appears in the opencode journal over the next day. A line there means the endpoint is refusing: read its `status`, and decide whether to set the env switch off permanently.

## Unverified
- How the Codex endpoint would refuse (status and wording): assumed an HTTP 400/422 before streaming, from memory of its past "Instructions are not valid" 400; not reproducible without a live rejection.
- An in-stream failure (`response.failed` inside a 200) caused by the rewrite would not be caught. No evidence it happens; if a fallback-free failure is ever seen in the journal, extend then.
