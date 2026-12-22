# Technical review: background work keeps a 1-hour cache after its first pause (2026-12-20)

Reviewed: `docs/superpowers/specs/2026-12-20-job-cache-1h-after-first-pause.md` (+ `.measure.py`), commit 7971cdf88, against `origin/main`
796e0a099 (plugin `docs/opencode-plugins-v2/manta-claude-max/`, `src/shared/cacheTtlPolicy.mjs`, `src/server/streamInterp.mjs`,
`src/server/rpc.mjs` `opencode:cache`). Live data: `~/.manta/request-fingerprints.jsonl` read-only (17,489 successful Anthropic requests,
19 Dec 10:53 → 20 Dec 08:16 UTC). Provider rules: Anthropic prompt-caching docs, fetched 2026-12-20.

**Verdict: Sound with changes.** Option B (switch a background session to the 1-hour cache from its first pause > 5 min) is the right
build. The two open technical questions have answers (below); none of the findings changes the design. The four changes go into the
build brief, not a new spec round.

## Answers to the two questions in the item

**1. Does going back to 5 minutes after a restart rewrite the prefix? No.** A cache entry is found by the hash of the prefix at a
breakpoint. The lifetime a request sets only applies to what that request writes. Anthropic's billing rules for mixed lifetimes treat
"last cache hit" the same whatever lifetime the entry was written with, and only allow 1-hour breakpoints *before* 5-minute ones, never
the other way round. So a 5-minute request after a run of 1-hour requests reads the 1-hour prefix and writes only the new tail at the
5-minute rate. What a restart costs: until the session's next pause the new tail is written at 5 minutes. At that next pause the rule
fires again (it measures time since the previous request in *this* process). That pause rewrites only what lies beyond the reach of the
cache's 20-block look-back (about the last 10 requests). So it costs at most one extra rewrite per switched session that is alive
during a restart, as the spec says. Evidence: READ (docs, quoted in the research library entry "Anthropic prompt cache: switching or
mixing 5-minute and 1-hour TTLs", saved today). Not run on the wire: the e2e harness spends seat quota, so it stays in the build's
acceptance (finding 4).

How often it happens on this box, MEASURED from the log's process and setup-counter fields: one OpenCode restart and one plugin reload in
about 37 h. A reload does **not** have to lose the state (finding 1).

**2. Can the box's pill follow the switch cheaply? Yes. Do it in this PR (FR-006).** Both places that predict a session's cache life
already hold the input the rule needs, with no new read:
- Live: the stream interpreter already receives every "step started" event with its time (one step = one model request).
- On open: `opencode:cache` already loads the transcript. In OpenCode V2 each step is its own assistant message, and slim loading keeps
  each message's creation time.
Rule on the box: never chosen + not a conversation + any gap > 5 min between two consecutive request starts → 1 hour. The optimizer needs
nothing: it skips its lifetime check while nothing is chosen (`docs/repo-notes/chat-cache-ttl.md`).

## Cost and scale sheet

Unit: one background-session request. Weighted cost = cache-write tokens × 1.25 (5 min) or × 2 (1 h) + cache-read tokens × read
multiplier, in input-token equivalents. Inputs: the fingerprint log (above); multipliers and prices from Anthropic's caching page
(fetched 2026-12-20). My re-simulation (`.measure.py` logic, extended):

| Resource | Per unit | Today (21.4 h window) | 10x | 100x | Limit / price | First to bite? |
|---|---|---|---|---|---|---|
| Background requests | — | 16,090 | 160k | 1.6M | seat rate limits (cache reads are not counted against them, per the docs) | seat quota, not money |
| Weighted cache cost, today | 23.2k eq. | 374M eq. | linear | linear | Opus 5.5 $4 base / $5 5m write / $8 1h write / $0.20 read per MTok | — |
| Same, option B | −7.6 % … −9.5 % | saves 28–36M eq. | linear | linear | 0.1× reads | — |
| Same, option B at real 5.5 read price (0.05×) | −11.4 % … −14.1 % | | | | | |
| Option A (1 h for all background work) | −4.0 % … −6.3 % | | | | | |
| API-list equivalent, priced per model | $690 → $633 per window | ≈ $64/day saved | | | Haiku 5.5 priced at its ≤ 100k rate; 509 requests on unpriced models left out | on seats this is quota, not cash |
| Plugin memory | one time per session | ≤ ~1,300 sessions/day | ~2k bounded | bounded | LRU cap | no |

The range comes from finding 2: the low end assumes the worst case for the billing trap, the high end the trigger as specified. The
ranking does not change: B beats A in every case, and status quo in every case.

## Findings

1. **[Important] Keep the per-session switch state where a plugin reload does not erase it, bounded as least-recently-used.**
   Where: spec FR-002 ("for the life of the process"), §3 accepted limits ("restarts are rare (hot-reload on config edits, no restart)").
   What goes wrong: a config edit hot-reloads OpenCode, and a reload runs the plugin's setup again
   (`manta-claude-max/index.ts`: "A reload that re-registers this plugin's hooks…"). If the build keeps the "last request time / switched"
   map inside setup, as the session-kind cache is today (`lib/cachePolicy.ts` `createSessionFactsLookup`), every config save drops every job
   back to 5 minutes. The FIFO cap of 500 used there would also evict a long job's state after ~500 newer sessions (≈ 8 h at ~60 sessions/h).
   Evidence: TRACED + MEASURED. `lib/fingerprint.ts:205-228` keeps a module-level setup counter that reached 2 within one OpenCode
   process in the live log, so module-level state survives a reload.
   Smallest fix: module-level map, keyed by session and request kind (like the fingerprinter), refreshed on use (LRU), cap ~2,000. Only a
   real process restart then loses it (the accepted limit). Cost now: zero; later: a silent drop in savings that nobody would see.

2. **[Note] The billing trap at the switch request, and the trigger as written, move the expected saving to a range.**
   Where: §1 guardrail ("expected ≈ 21.1k, −8.5 %"), §4 table.
   What goes wrong: Anthropic does not count a hit on a 5-minute entry when a 1-hour breakpoint after it misses. At the switch request
   the session's own history is cold, so a warm shared prefix (tools, and system blocks other 5-minute jobs keep warm) is billed as a 1-hour
   write instead of a read. Separately, `.measure.py` only switches when the request also wrote more than it read. FR-002 switches on the
   gap alone, which switches a few more sessions earlier. MEASURED (re-simulation): B = −8.5 % as simulated, −9.5 % with the gap-only
   trigger, −7.6 % to −7.9 % if the shared prefix is always re-billed (worst case). A falls to −4.0 %.
   Smallest fix: keep the design and FR-002's gap-only trigger. In the success check, use "≤ today's cost per request" as the guardrail
   (already written) and read −7.6 … −9.5 % as the expected band, not −8.5 %.

3. **[Note] Measure the gap between request starts, record it for every request of the session, and decide before the request leaves.**
   Where: FR-002, FR-004.
   What goes wrong if built otherwise: Anthropic counts the cache's life from the *start* of the request that last used it, including
   the time the answer took to stream. Measuring from the end of the previous answer would miss pauses. Recording the time only when the
   policy answered (not when the session record or setting could not be read) would leave gaps unmeasured. Failed requests (16 non-200 in
   the window, each retried within a minute) need no special case.
   Smallest fix: the exchange stamps "now" for (session, kind) on every Anthropic request, before the lifetime decision and whatever it
   returns. The decision reads the previous stamp.

4. **[Note] One wire check at acceptance instead of before the build.**
   Where: §10 risk 1 ("check with the harness before building").
   The docs answer the reverse-switch question (above), so no pre-build check is needed. Keep the spec's single
   `scripts/opencode-v2/cache-breakpoints.e2e.mjs` run in acceptance and extend it by one step: a switched session, then a 5-minute request
   (restart simulated by a fresh policy). It must show cache read > 0 and a write only for the tail, with no HTTP 400. This uses a few
   requests of seat quota. Running it is the lead's call.

Also checked, nothing to report:
- No new control, setting or step. The user's explicit "5m"/"1h" still wins (`createCacheTtlPolicy` returns the choice before anything else).
- ≤ 4 breakpoints and one lifetime per request already hold (the body rewrite gives every breakpoint the same ttl).
- Fail-open holds: an unknown answer returns null.
- Subagent waits: a parent waiting on a subagent pauses too, and switching it is right: its cache is cold.
- Request kinds sharing a session: 6 of 1,275 sessions. Covered by keying on kind (finding 1).
- The success report can weight writes exactly: the log records the lifetime sent per request (FR-005), and there is one lifetime per request.
- Two-way door: reverting is one plugin release. No stored data, no contract.

## Options (unchanged)
B over A over status quo. C (OpenCode's keep-alive warming) stays out: it does not warm subagents, stops after 30 min, and spends quota on
every ping.

## Decisions for the user
1. **Build although the P7 gate (> 1 rewrite per job) is not met (0.82).** Recommendation: yes. The gate stood in for cost. Cost falls
   in every simulated case (−7.6 % to −14.1 %, about $64/day at API list prices, seat quota in practice). The 7-day check and a one-release
   revert bound the risk.
2. **Running the wire check in acceptance** (finding 4) spends a handful of seat requests. Recommendation: yes.

## Unverified
- How Claude Max seat quota weighs 1-hour against 5-minute writes (the spec flags it too). Conversations already use 1 hour, so this adds
  no new kind of exposure.
- Whether every config hot-reload re-runs plugin setup. The log shows one reload in 37 h; finding 1 makes the answer irrelevant.
- The billing trap's real size depends on which shared prefixes are warm, and at which lifetime, at the moment of each switch. Bounded
  above (finding 2's worst case).

```text
VERDICT: Approve with the changes in findings 1-3 carried into the build brief
UNVERIFIED: seat-quota weighting of 1h writes; wire behaviour of 1h→5m (docs only)
REVIEWED_AT: 7971cdf88 (spec), 796e0a099 (code)
```

## Brief for @dev (ready to launch)

Build `docs/superpowers/specs/2026-12-20-job-cache-1h-after-first-pause.md` (option B, FR-001…FR-007) with these changes from the tech
review `docs/superpowers/specs/2026-12-20-tech-review-job-cache-1h-after-first-pause.md`:
- Plugin (`manta-claude-max/lib/cachePolicy.ts` + `lib/exchange.ts`): when nothing is chosen and the session is not a conversation, return
  "1h" once the session has had a gap of more than 5 minutes between two request starts, else "5m". Stamp the request start for
  (session, kind) on every Anthropic request, before the decision and whatever it returns. Keep the map at module level (it must survive
  a plugin reload, the way the fingerprinter's setup counter does), refreshed on use, capped at ~2,000. Unknown → as today (null). Times
  injected for tests.
- Box (`src/shared/cacheTtlPolicy.mjs`): a pure "has this session paused for more than 5 minutes" helper, used by the live stream
  interpreter (step-start times it already receives) and by `opencode:cache` (assistant message creation times it already loads). No new
  reads. The pill re-emits when the lifetime changes, as it does today when the session kind arrives.
- Report: a section in `scripts/audit/tokens/runtime-report.mjs` printing, for background sessions, pause rewrites per 1,000 requests,
  weighted cache cost per request (writes weighted by the request's recorded lifetime), and sessions switched. Fixture-log test.
- Tests: US-1…US-4 on the rule with injected times, including "a reload keeps the switch" and "a restart (fresh module) does not, and the
  next pause switches again". Run only the related tests locally (`scripts/opencode-v2/claude-max.cachePolicy.test.mjs`,
  `src/shared/cacheTtlPolicy.test.mjs`, `src/server/streamInterp.test.mjs`, the report test). Run the full check once on a Freestyle VM
  before handing back, not on this box.
- Acceptance wire check (lead's go-ahead, spends seat quota): the e2e run in finding 4.
- No new control, setting, confirmation or step. Don't touch conversations or an explicit choice.

When @dev returns the branch, send it to @reviewer for code review. The lead then creates a one-off routine 7 days after the release
reaches this box: run the report on the fingerprint log; baseline 21.3 pause rewrites per 1,000 background requests and 23.2k
weighted cost per request; target ≤ 10 per 1,000 and cost not above baseline; if cost rises, revert.
