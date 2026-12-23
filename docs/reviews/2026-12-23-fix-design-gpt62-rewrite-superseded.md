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

## Brief 2 for @dev: remove the GPT-6.2 rewrite

- **Goal:** the plugin no longer rewrites OpenAI bodies; OpenCode owns that.
- **Build:** remove the rewrite, its rules, its stub, its environment variable, both HTTP call sites and its unit tests; keep body decoding for the
  cache log. Turn `gpt62-body.e2e.mjs` into a guard on the pinned binary: exactly one leading developer message, no `instructions`, plugin changes
  nothing; add the same check on WebSocket frames. This guard is what catches an upstream change at the next version bump.
- **Also:** the cache log takes the system prompt from `instructions` (`lib/fingerprint.ts:148`), so `sys` is now empty on OpenAI lines. Read a
  leading developer message there, whose `content` is a plain string.
- **Out of bounds:** Anthropic path, seat signing and recovery, any new setting.
- **Done when:** both e2e files and the plugin tests pass on 2.6.7; one full suite at the end; Codex and API-key bodies byte-identical to
  what OpenCode built.
- **On return:** send the branch to @tech-lead for owner review. After Brief 1 (same file). Size: S.

## Live check (lead, after a day of GPT-6.2 use on 2.6.7)

In the request log, GPT-6.2 primary continuation lines (`inc`) must have a median uncached count under ~3 k (was ~26 k). If not, reopen #64.

## Unverified

- GPT-6.2 itself on live traffic with 2.6.7 (only GPT-6.3-astra so far).
- An operator who set `MANTA_OPENAI_SYSTEM_AS_DEVELOPER` by hand: it already does nothing on 2.6.7.
