# Fix design: GPT-6.2 system prompt rewrite after OpenCode 2.6.7 (#64, #35, #63) (2026-12-23)

By @tech-lead. Reviewed: `origin/main` 6eae1f772e; #64 `1ff5c86e05`; #35 `69304815e0`; #63 `9fe9d8246c` + `fda6e38631`; OpenCode tag v2.6.7
source (e78283a). **Choice: ship neither #64 nor #35; ship #63 alone; remove the old rewrite in a small cleanup.**

## Finding

- **CONFIRMED (source).** OpenCode 2.6.7 puts the system prompt in a leading `developer` message itself and sends no `instructions`, for every
  model on every Responses route (`packages/ai/src/protocols/open-responses.ts`, `lowerConversation`). Its changelog lists the GPT-6.2 fix
  under v2.3.2 (2026-11-18). Main pins 2.6.7 since #2169 (this morning); #64 and #35 were designed and reviewed on 2.0.30.
- **CONFIRMED (pinned binary).** Main + #35 + #63 + #64 on 2.6.7: no frame and no HTTP request is ever rewritten. The rewrite needs a non-empty
  `instructions`, and there is none. So #35's fallback never arms and its pause can never start.
- **CONFIRMED (live box, on 2.6.7 since today).** Uncached input per GPT-6.3-astra primary request, from `~/.manta/request-fingerprints.jsonl`:
  median 19.9-24.2 k in the four previous OpenCode processes (1 151 requests), 551 in the current one (18 requests, one conversation; first
  request 34 k, then 50-3 000). GPT-6.2 has no live request on 2.6.7 yet; same code path.
- **Rollback is safe.** An older Manta release brings back its own plugin and its own 2.0.30 pin, so the new plugin need not serve 2.0.30.

## The conflict and the pause

- **The conflict was an artefact.** #64 is built on #63's **code** (`9fe9d8246c`, handshake signing), which is not on main; only #63's docs note
  was in the brief. The full stack merges onto main, and with #35, without a conflict.
- **The gap in the pause was real, and worse than the review said.** In the merged tree the WebSocket site (exchange.ts:1052) never checks the
  pause (:464 and :638 do). OpenCode has no HTTP fallback for a refused full WebSocket frame, so a refused rewrite would have failed the turn, not
  just cost more. Step 6 of the 2026-12-16 note (any 400 trips the pause) was also wrong: an ordinary `previous_response_not_found` is a 400.
  All moot while OpenCode builds the message itself.

## Options

| Option | Right? | Cost | Verdict |
|---|---|---|---|
| A. Reconcile #64 + WebSocket pause, as briefed | No effect on 2.6.7 | ~300 lines in the request path that never run; a pause only synthetic input can test | Rejected |
| B. Drop #64 and #35, keep today's HTTP rewrite | Correct; dead code stays | A trap for the next reader; `gpt62-body.e2e.mjs` stays red | Interim state |
| C. B + remove the rewrite | Correct, one owner of the message shape (OpenCode) | Small | **Chosen** |

Reopen #64 only if the OpenCode pin goes back below 2.3.2.

## Evidence (Freestyle VM, throwaway merges, nothing committed)

| Tree (all on 2.6.7) | WebSocket e2e | `gpt62-body.e2e.mjs --plugin` | Plugin unit tests | Typecheck | Full suite |
|---|---|---|---|---|---|
| main 6eae1f772e | 8/8 | **3 of 7 fail** | 362/362 | pass | pass |
| main + #63 | 21/21 | same 3 fail | 373/373 | pass | pass |
| main + #35 + #63 + #64 | **8 of 34 fail** (nothing rewritten) | same 3 fail; `--reject-developer`: **4 of 5 fail** | pass | pass | not run |

- The unit tests stay green because they feed hand-made 2.0.30 bodies. Only the runs on the real binary show the change. Those e2e files are not in
  `npm test`, which is why #2169 merged with `gpt62-body.e2e.mjs` red.
- The "count 2" rows in the #64 table are an artefact of its counter: it expects `content` as a list, and 2.6.7 sends a string. The frames show
  one developer message on the full frame and none on continuations.

## Brief 1 for @dev: ship #63 alone

- **Goal:** Codex seats apply to WebSocket turns.
- **Build:** branch from current `origin/main`; cherry-pick `9fe9d8246c` and `fda6e38631`, nothing from #64. Update "2.0.30" in the comments and
  note it touches where the statement was re-checked on 2.6.7.
- **Out of bounds:** seat selection, frame contents, the rewrite.
- **Done when:** `openai-ws-fingerprint.e2e.mjs`, `claude-max.test.mjs`, `replay-codex-seats.test.mjs`, typecheck and one full suite pass on a VM.
- **On return:** send the branch to @tech-lead for owner review (no review of #63 itself is recorded).
- No visible effect until a second ChatGPT seat exists. Size: S.

## Brief 2 for @dev: remove the GPT-6.2 rewrite (re-checked on main c0a514f772, after #63 merged)

**Goal:** the plugin no longer rewrites OpenAI bodies (OpenCode owns that), and the cache log sees the system prompt again.

**Corrections to the first version of this brief**

- Removing the rewrite does not turn `gpt62-body.e2e.mjs` green. Its failing checks assert the 2.0.30 shape (text in `instructions`, or
  `content` as a list). The checks must be rewritten to the 2.6.7 shape; red-before is the old checks, not proof about the plugin.
- Reading the developer message on every request is not enough for the cache log. A WebSocket continuation carries no system prompt, and
  `firstDifference` compares `system` before it looks at `incremental`. The simple fix would log a false `system[0]` on each change between a full
  frame and a continuation. On 2.0.30 `instructions` was on every frame, so this never showed.
- Body **encoding** must stay as well as decoding: #63's compaction recovery (`dropRefusedReasoning`) uses both, and `isOpenAIResponses`.

**Build**

1. `lib/codex.ts`: remove everything from the "R2" header to `rewriteResponsesBody` inclusive (environment variable, both default lists, stub,
   `gptVersion`, the two rule functions). Keep `decodeBody` and `encodeBody`. Correct the file header.
2. `lib/exchange.ts`: remove the Codex rewrite block, the live-login rebuild it needed, `systemAsDeveloperForApiKey`, the `systemAsDeveloper` log
   field and the imports. An unmatched provider simply returns, after `dropRefusedReasoning`. Decode Codex text only when `deps.fingerprint` exists.
3. `lib/fingerprint.ts`, `analyse` and the snapshot:
   - Without `instructions`, on a request that is **not** a continuation, a first `input` item with role `developer` is `system[0]`. Accept `content`
     as a string or as a list of text parts. Leave that item out of `msgs` / `toolOut`, so counts and `at` mean what they did before.
   - A developer message in a continuation is a message, never the system prompt.
   - A continuation without a system prompt means "not sent", not "empty": no `system` difference on it, and the session's last known system is
     carried forward, so the next full frame is compared with the last full frame. Nothing known yet: no difference.
   - `sys` on a continuation line stays `[]` (the line says what was sent).
4. Tests: delete `gpt62-developer-system.test.mjs`, but first move its two cases that are not about the rewrite to `claude-max.test.mjs`: a seat
   request's compressed body reaches the wire byte for byte, and an unreadable encoding is left alone. No other unit test covers them by that name.
   Delete `live-codex-instructions.probe.mjs` (it only tested the stub) and the 2.0.30 fixture, unless re-recorded for the cache-log tests.
5. `gpt62-body.e2e.mjs`: a guard on the pinned binary, for the Codex, API-key and custom-host legs: exactly one leading developer message holding the system
   prompt, no `instructions`, same bytes across the session's requests, and the body after the plugin byte-identical to the body before it.
   Drop `--enable`. Same shape check on WebSocket frames in `openai-ws-fingerprint.e2e.mjs`, plus: the full frame's line has one `sys`
   hash, a continuation's line has `diff: "none"`.
6. Docs: replace the "GPT-6.2+ system prompt as a developer message" section of `release-box-runtime.md` with three lines (OpenCode owns it since 2.3.2,
   which guard to run at each version bump); update the `sys` description in `chat-cache-ttl.md`.

**Must not move:** seat signing, `onWsHandshake`, `lib/codexReasoning.ts`, `dropRefusedReasoning`, the Anthropic path. No new setting.

**Cases the cache-log tests must cover:** full → continuation → full with the same prompt = `none`, `none`; the same with a changed prompt on the
last full frame = `system[0]`; first line after a restart is a continuation, then a full frame = no `system` difference; a developer message
inside a continuation = counted as a message; a prompt as a list of parts; the old `instructions` shape still read.

**Independent case (not GPT-6.2):** the same guard with `--codex-model gpt-5.6-sol`: OpenCode builds this shape for every model.

**Done when:** both e2e files pass on the pinned binary (`gpt62-body` with and without `--plugin`), `claude-max`, `replay-codex-seats` and
`request-fingerprint` tests pass, typecheck and lint pass, then one full `npm test`, all on a VM (`fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base`).

**Report:** branch, commit, before/after of the e2e, full-suite result, deviations. **On return:** send the branch to @tech-lead for owner review.
Size: S.

**Baseline on main c0a514f772, OpenCode 2.6.7 (Freestyle VM, nothing changed)**

| Run | Result |
|---|---|
| `gpt62-body.e2e.mjs --plugin` | 3 of 7 fail: one per leg, all three the shape check |
| `gpt62-body.e2e.mjs` | 3 of 3 pass, but it checks no shape at all |
| `openai-ws-fingerprint.e2e.mjs` | 39 of 39 pass |
| `claude-max`, `replay-codex-seats`, `gpt62-developer-system`, `request-fingerprint` tests | 220 of 220 pass |

- In all three legs the body is already right with the rewrite still installed: no `instructions`, one leading developer message (18.7 k characters,
  a plain string), then the user. The shapes are the same with and without the plugin. So the three failures are stale checks.
- The e2e captures **one** main request per leg, not two: it stops after two responses, and the title request is one of them. The "same bytes across
  the session" check has therefore never run here (7 checks, not 8). Step 5 must wait for two requests with tools and fail if there are fewer.
- OpenCode 2.6.7 sent the Codex HTTP body uncompressed in this run (2.0.30 used zstd). Keep the zstd support: #63's recovery and its test use it.

## Live check (lead, after a day of GPT-6.2 use on 2.6.7)

In the request log, GPT-6.2 primary continuation lines (`inc`) must have a median uncached count under ~3 k (was ~26 k). If not, reopen #64.

## Unverified

- GPT-6.2 itself on live traffic with 2.6.7 (only GPT-6.3-astra so far).
- An operator who set `MANTA_OPENAI_SYSTEM_AS_DEVELOPER` by hand: it already does nothing on 2.6.7.
