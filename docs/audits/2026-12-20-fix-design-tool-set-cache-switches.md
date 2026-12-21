# Fix design: tool list switching mid-conversation when the box can't answer the tool-set question (2026-12-20)

Tracker #151 (child of #150). Reviewed on main 796e0a099: `docs/opencode-plugins-v2/manta/lib/toolScope.ts`, `lib/codemode.ts`, `lib/lead.ts`, `index.ts`
(the `context` hook), `src/server/agents.mjs` (`toolSet`, `classify`, `ownChat`, `liveJobHold`, `liveRunHold`), `src/server/index.mjs` (the `/api/agents/tool-set`
route), `src/server/opencode.mjs` (`readSession`, the two connection pools), spec `docs/superpowers/specs/2026-12-19-box-saturation.md`.
Data, all read-only on the live box, 2026-12-20 ~10:00 UTC: `~/.manta/codemode-arms.jsonl` (2,565 records), the OpenCode V2 store (`session_v2`,
`session_message`), and manta-server's per-minute latency lines (`journalctl --user -u manta-server`, 1,471 minutes with a tool-set request since 2026-12-17 13:00).

**Choice: make the plugin's tool-set decision sticky — a session that has had an answer never falls back to a different tool list on a failed ask — and ask
once per reply instead of once per request for the answers the box marks "ask again". Plugin-only change, no new server contract. Add a one-line failure
reason log so the remaining failures can be told apart.**

## Problem and root cause

What #151 says, corrected by the data: the switches are real and costly, but they are not mostly in "lead chats", and slowness, not "unknown" answers, explains most of them.

Who switched (codemode-arm sessions that carried `execute`, 82):

| Sessions | Count | Had a switch | Switches | Warm full rewrites at a switch (prior call < 5 min, cache read < 50% of the previous prompt) | Tokens written by those rewrites |
|---|---:|---:|---:|---:|---:|
| Top-level chats (Manta lead chats in projects) | 12 | 8 | 17 | 6 | 0.80M |
| Child sessions (routine runs, jobs, subagents under a chat) | 70 | 27 | 45 | 28 | 5.45M |
| **Total** | 82 | 35 | 62 | 34 | **6.25M** |

Not every switch rewrites: when a session flips back to a list it sent minutes earlier, the provider still holds that variant's entry and reads it (seen 18 times).
The 26 child sessions that "never" got Code Mode are not failures (see "Neighbouring finding").

**Cause 1 (CONFIRMED, 87% of the cost): answers marked "ask again" are re-asked on every model request, and any failed ask flips the tool list for that request.**
- The box answers `cache: false` for a live background job's session, a live routine run's chat, and an Architect round (`agents.mjs` `toolSet`, the `liveJobHold` /
  `liveRunHold` / architect branches), because the answer changes once the work ends. The plugin then caches nothing and asks again on the next request
  (`toolScope.ts` `onContext`, `answer.cache && …`). A routine run or a job is typically ONE reply of 100–500 model requests, so it asks 100–500 times.
- Any one of those asks that fails (1.5 s timeout, 503, transport error) gives that request every tool (`toolScope.ts`: `if (!answer) … return false`), and the
  Code Mode trial, keyed on the same signal, puts the 34 rare tools back (`codemode.ts` `answered`). Ten seconds later the next ask succeeds and the list
  shrinks again. Each change of the tool list changes the first block of the cached prompt (tools → system → messages), so the whole conversation is written again.
- Evidence: the three child sessions checked by title are routine runs (`routine-…`); their switches back to "direct" come 8–60 s after the previous change (a
  per-request pattern; a cached answer would never be re-asked). The tool-set route serves 100–340 requests an hour on busy hours: that is per-request asking,
  not one ask per session.

**Cause 2 (CONFIRMED for the slowness, HYPOTHESIS for the memory loss): a top-level chat loses its answer from plugin memory after hours of idle, re-asks, and the ask fails.**
- Five of the six top-level switches to "direct" come 3.5 to 11.4 hours after the session's previous record, i.e. the plugin no longer had the answer
  (the sixth, 11 s after a switch, is a retry inside the same failure). Compaction
  (`session.compacted` → `forget`) is one cause; for the others the plugin's in-memory map was empty (plugin instance re-created, or the 500-entry cap): not
  logged, so a HYPOTHESIS. The first request after hours of idle rewrites the cache anyway (the provider entry is long expired); the cost is the second switch back.

**Why the asks failed (CONFIRMED: mostly slowness).** The tool-set answer reads the session from OpenCode's own HTTP API (`readSession`, once or twice per ask,
`agents.mjs` `toolSet` + `ownChat`) on the main connection pool, the one the box-saturation incident filled. Matching each failure record to that minute's
server latency line:

| Window | Failure records (codemode arm) | In a minute where a tool-set answer took ≥ 1.5 s | Other (fast answer that minute: a 503 or a transport error) |
|---|---:|---:|---:|
| 2026-12-17 13:35 → 12-19 19:25 UTC (before the saturation fixes went live) | 75 | 56 | 19 (incl. minutes with no line) |
| 2026-12-19 19:25 → 12-20 10:00 UTC (after) | 8 | 5 | 3 |

On 12-18/19 the tool-set answer's median latency was ≥ 1.5 s in a majority of minutes (e.g. 12-18 20:00 local: p50 3.2 s, while `GET /` answered in 1 ms: the
server was free, OpenCode's API was not; `opencode:list-sessions` took 80 s that minute). The saturation fixes (#1988, #1989, #1992) cut the failure rate a lot,
but answers still take 1.8–11 s at times today, and three fast failures in 15 hours have no logged reason. A slower or busier day brings the switches back:
**the box being slow must not change the prompt.** The plugin already follows that rule for the lead brief (`lead.ts`: "a failed ask → the session's LAST
brief, byte-identical"; "decided once per reply"); the tool scoping, written later, does not.

**General cause, one sentence:** the tool scoping treats "no answer right now" as "send a different tool list", so every failed ask, and every request that asks,
is a chance to change the first block of the cached prompt.

## Cost (inputs shown)

- Tokens: 34 warm rewrites, 6.25M tokens written, in the codemode arm only, over 2.85 days (records 2026-12-17 13:35 → 12-20 10:00).
- Price: a write instead of a read costs 1.25x − 0.05x = 1.2x (5-minute cache) or 2x − 0.05x = 1.95x (1-hour cache) of base input on Opus/Sonnet 5.5 (research
  library, Anthropic prompt-caching page, entries 0 and 11 days old). → 7.5M–12.2M input-token equivalents, **2.6M–4.3M a day, codemode arm alone**.
  At Opus 5.5's $4/MTok base input that is ~$10–17 a day (seat plans spend quota instead; the model mix per session is not checked: unverified).
- For scale: Code Mode saves ~330 input-equivalents per call (#150's note) × ~8,500 calls = ~2.8M over the same 2.85 days. The switches cost 3–4x what the
  trial saves.
- The direct arm has the same mechanism on the 7 scoped tools; its records can't show it (they always say "direct"). Upper bound: the direct arm had 73 warm
  rewrites (13.6M tokens) from all causes.
- 10x: per-request asking scales with model calls (today up to 340 asks an hour → 3,400), each an OpenCode round trip, and the failure rate rises with box load,
  so the cost grows faster than usage. Once per reply, asks scale with replies (~12x fewer for a chat, 100–500x fewer for a job or routine run).

## What exists

- `toolScope.ts`: per-session cache of the answer, 10 s failure memory, in-flight de-duplication, `forget` on compaction/deletion. No "last answer" fallback; no reply notion.
- `lead.ts`: the same kind of per-session decision for the system prompt, already sticky (last brief on failure) and decided once per reply (`userTexts` key:
  user-turn number + fingerprint of the newest user message). This is the pattern to follow.
- `codemode.ts`: applies the arm only when `answered` (the scoping applied an answer). It inherits whatever the scoping decides.
- Similar cases: two (lead brief, tool scope). Factorisation rule: keep two implementations; share only the pure reply-key function.

## Options

| Option | Right on the failing cases and neighbours | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Plugin: sticky decision + ask once per reply (+ reason log) | Yes for cause 1 (a run never flips mid-reply) and for any later failure in a session that has had an answer; cause 2 still costs one rewrite when a session with no answer in memory fails its first ask | Asks drop ~12x (chats) to 100–500x (runs, jobs); no new I/O | Same module, same contract, the rule `lead.ts` already follows | S–M, plugin + tests | **Choose** |
| B. Server: answer faster (memo per session, read the session from the SQLite store instead of OpenCode's API, or the interactive lane) | Cuts failures, never makes them impossible: a failed ask still flips the list | Memo staleness rules to design; the interactive lane is sized for a person's clicks (8 sockets) and would be filled by per-request hook traffic | New invalidation logic on the server | M | Reject now; revisit only if the live check shows residual first-ask failures |
| C. Longer timeout (1.5 s → 5 s) | No: answers took up to 85 s; and every ask that waits delays a model request | Adds seconds to requests on a slow box | Trivial | XS | Reject (a threshold tuned to this week's latencies) |
| D. Stop scoping (always every tool) | Removes switches; loses the scoping saving and the Code Mode trial | ~7 tools' schemas on every request again | Undoes spec step 1 | XS | Reject |

## Choice and why

A. The box's latency is not something the prompt should depend on; making the decision sticky removes the class (any failure, any reason, any group of tools,
both trial arms) rather than this week's slowness. Asking once per reply removes 99% of the asks for runs and jobs, which is where 87% of the cost sits. What
A leaves: a session with no answer in memory whose first ask fails still sends every tool until an answer arrives, then switches once (early, while the
prompt is small); the reason log and the live check say whether B is ever needed.

## Build brief for @dev

- **Build, in `docs/opencode-plugins-v2/manta/lib/toolScope.ts` (and its tests):**
  1. **Last-sent list, sticky.** Remember per session the drop-list the plugin last applied from an answer (fresh or cached). On a failed ask (any reason),
     a session that has a last-sent list gets that list, and the hook reports "answered" (the request carries the box's decision, unchanged). Only a session
     with no answer ever in this plugin process falls back to every tool, as today. `forget` on compaction keeps the last-sent list (the next request asks
     again; if that ask fails, the last list is reused: the post-compaction prompt is new anyway, but this keeps one rule); `session.deleted` drops it.
  2. **Once per reply for "ask again" answers.** A `cache: false` answer holds for the rest of the reply; the next reply asks again. The reply key is the
     one `lead.ts` uses (user-turn count + fingerprint of the newest user message with text). Extract that pure function into a small shared module and use
     it from both; no flags, no other shared logic. When the event has no messages to count, keep today's per-request behaviour.
  3. **Until the first answer:** keep today's behaviour (ask, 10 s failure memory, fail open to every tool, apply the first answer when it comes).
  4. **Reason log:** one content-free line per failed ask, at most once per session per reply: `[manta] tool-set ask failed: <timeout|status N|transport|bad body> (kept: last|all)`.
     No session text, no tool input.
- `codemode.ts` / `index.ts`: no logic change. The hook's "answered" now means "this request carries the box's decision (fresh, cached or last-sent)".
  Coordinate with #150's build item 5 (the `scoped` field in the arm record): record the source as `fresh|cached|last|none` rather than a boolean, so the
  next report can count sticky reuses. Whichever lands second adapts.
- **Out of bounds:** any server change (no memo, no lane change, no new route field); a timeout change; treating "no scoped tool in the request" as answered
  (separate item, it changes the trial's exposure); any user-facing control; any change to which tools are in which group.
- **Settled:**
  - A sticky stale list is safe: every scoped tool is refused by the box outside its kind of conversation, so an extra tool is a refusal, never a wrong action.
    A missing tool (a finished job's chat that becomes led while the box can't answer) lasts one reply; the next reply asks again.
  - Two implementations of the per-session decision stay separate (lead brief, tool scope); only the reply key is shared.
  - No persistence across plugin restarts in this change.
- **Acceptance:**
  - Unit (`scripts/opencode-v2/tool-scope.test.mjs`): (a) the trigger: a session with a cached-then-forgotten or `cache: false` answer, ask fails on request
    N → request N carries exactly the tool list of request N−1, and "answered" is true; (b) a routine-run session (`cache: false`) with 200 requests in one
    reply asks once; a second user message asks again; (c) a brand-new session whose first ask fails gets every tool, then the first answer (unchanged
    behaviour); (d) compaction then a failed ask → last list; deletion then a failed ask → every tool.
  - Independent case, same principle, other tool group: an Architect round (`keep: [architect]`, `cache: false`) whose ask times out mid-reply keeps the
    Architect tools and drops the lead/ownChat groups exactly as before the failure.
  - Code Mode: `scripts/opencode-v2/codemode.test.mjs` — with the scoping returning "answered" from a last-sent list, a codemode-arm request keeps the rare
    tools out (no flip).
  - E2E on the pinned binary (`scripts/opencode-v2/tool-scope.e2e.mjs`): a stubbed box that answers the first request and fails the next two → the three
    provider requests carry identical tool lists.
  - Related tests only while iterating; heavy runs on Freestyle per the box rule.
- **Size:** S–M, one PR.

On return: when @dev returns the branch, send it to @tech-lead for review.

## Live check after deploy (the lead runs it, 3 days of records)

Read-only, same method as this note: in `codemode-arms.jsonl`, for codemode-arm sessions that carry `execute`, count changes of `applied` after a session's
first `codemode` record. Must show: no `codemode → direct` change that is not at a compaction (before: 19 in 2.85 days); and in the store, warm full rewrites
at an arm change ≈ 0 (before: 34, 6.25M tokens). The reason log lines say whether first-ask failures remain (if so, option B for the first ask only).

## Neighbouring finding (filed separately)

26 child sessions in the codemode arm (17 `agent-reviewer`, 7 `agent-dev` subagents…) never got Code Mode, with no failure: their requests carry none of the
scoped tools, so the scoping returns "not answered" without asking (`toolScope.ts`, "none of the scoped tools is in this request") and Code Mode reads that as
"the box didn't answer". No cache cost (the list never changes), but it removes a third of the codemode arm's sessions from exposure in #150's trial.

## Decisions for the user (recommendation first)

1. **Build option A now** (recommended), before the trial's re-run: it removes a cost that is 3–4x the trial's saving and that biases nothing (both arms have it).
   Building it mid-trial changes exposure in both arms equally; #150's report should mark the deploy date.
2. Option B (server-side speed-up of the first ask) only if the live check shows first-ask failures still causing switches.

## Unverified

- Why a top-level chat's answer was gone from plugin memory after hours of idle (instance re-created, cap, compaction): not logged.
- The 3 fast failures since the saturation fixes (503 "unknown" vs transport): not logged; the reason line answers it.
- Model mix of the rewrites (Opus vs Sonnet) and the cache TTL in use: dollar range assumes Opus 5.5 and 5-minute to 1-hour writes.
- Child-session kinds beyond the three checked by title (routine runs): the d7… subagents under the lead's home are jobs or subagents; the mechanism
  (`cache: false` → per-request asks) is confirmed in code for live jobs and routine runs only.
