# Background work keeps its prompt cache for an hour once it has paused — spec

Date: 2026-12-20 · Status: draft for tech check (round 1), tracker item #144 · For: @tech-lead (check), @dev (build), @reviewer.
Builds on: `docs/specs/token-optimisation.md` option **P7** ("1-hour cache TTL for background jobs … measure first") and Brief R1
(per-session default: 1 hour for conversations, 5 minutes for background work, `docs/repo-notes/chat-cache-ttl.md`). Measurement source:
the request fingerprint log (Brief R3). No UI. Not a follow-up from `docs/agents/follow-ups.md`.

## 1. Problem

**Story.** A Dev job starts a full check on a remote VM and waits 10 minutes for it. The model is not called while the command runs, so
Anthropic's 5-minute prompt cache for that job expires. When the result comes back, the next request re-sends the whole conversation
(≈ 180k tokens on average) as a fresh cache write at 1.25× the input price. The same job does this again after its next long command, and
the next. Conversations already avoid this: since Brief R1 they get the 1-hour cache. Background work (jobs, subagents, routine runs, trials)
was left on 5 minutes on purpose, with P7 saying "measure first". This is that measurement.

**What the log shows** (request fingerprint log on this box, 19 Dec 10:53 → 20 Dec 08:11 UTC, 21.3 h, 17,361 successful Anthropic
requests; reproduces the item's numbers on the part of 18–20 Dec the log still holds; script committed next to this spec):

| | Value |
|---|---|
| Cache-write tokens, all sessions | 137.5M |
| — of which background sessions (5-minute cache) | 126.2M (1,247 sessions, 16,090 requests) |
| Requests that came after a 5–60 min pause and rewrote the prefix | **343**, in 142 sessions |
| Tokens those rewrites wrote | **62.6M = 45.5 % of all cache writes** |
| Rewrites per affected session | 2.4 (89 sessions had 1; 53 had 2 to 19) |
| Rewrites per background session with more than one request | **0.82** (416 sessions) |
| Pause length, median (p25–p75) | 10 min (8–17 min) |
| What the job was waiting for before the pause | a shell command in 297 of 343 cases (54.4M); a background shell finishing in ~110 of them |
| Which agents | Dev 205, Reviewer 113, Tech lead 25 |
| Conversations on the 1-hour cache, pauses of 5–60 min | 165 cache hits, 2 misses (the 1-hour cache works on this box, seats included) |

**The P7 gate is not met as written.** P7 said "build only if > 1 rewrite per job on average". Per background session it is 0.82, and the
item's 2.45 counts only sessions that had a rewrite. The money is concentrated: a third of the multi-request sessions pay almost half of all
cache writes. So the decision should rest on cost, not on the per-job average (§4).

**Who has it.** Every box whose user never chose a cache lifetime in Settings (the Brief R1 default), running long background work: Dev
and Reviewer jobs that run builds or tests remotely, and any job that waits on a long command. A user who chose "5m" or "1h" in Settings
keeps exactly what they chose.

**How we'll know it worked** (measured on the same log, same script, 7 days after the release reaches this box):
- **Outcome:** rewrites after a 5–60 min pause in background sessions: baseline **21.3 per 1,000 background requests** (343 / 16,090) →
  target **≤ 10 per 1,000** (the simulation of the chosen option leaves 141 of 343, ≈ 8.8).
- **Guardrail 1 (cost):** cache cost of background work per request, weighted at Anthropic's multipliers (5-min write 1.25×, 1-hour
  write 2×, read 0.1×): baseline 23.1k input-token-equivalents per request → must not be higher; expected ≈ 21.1k (−8.5 %).
- **Guardrail 2 (errors):** no Anthropic request in the log with an HTTP 400 that it didn't have before (the 4-breakpoint limit and
  the "1h must not follow 5m" ordering).
- **Failure signal:** a background session that switched to the 1-hour cache and still rewrote after a pause of < 60 min.

## 2. Appetite

Small: one PR, about one day, in the existing cache-lifetime rule of the Anthropic plugin and its copy on the box. Rules out:
- a new Settings option or any control (the existing "5m" / "1h" choice stays the only one; nothing to approve under the UX rule);
- predicting which commands will run long, or per-agent rules (no code may key on an agent's name);
- keep-alive requests (§4, option C);
- any change for OpenAI or other providers.

## 3. Scope

**In**
- When the user never chose a cache lifetime: a background session (anything that is not a conversation under Brief R1) whose
  request comes **more than 5 minutes after its previous request** sends that request, and every later request of the session, with the
  1-hour lifetime. That request rewrites the prefix anyway (the 5-minute cache is gone), so writing it for an hour costs only the
  difference between 2× and 1.25× on it.
- The box's own prediction of a session's lifetime (the stale-cache pill, the optimizer's lifetime) follows the same rule where it can
  see the session's request times; otherwise see accepted limits.
- A section in the existing token runtime report that prints the three numbers of §1 "How we'll know".
- The update path: the plugin and the box ship with the normal update; nothing is written to OpenCode's config; no restart.

**Out (no-gos)**
- Conversations: already on 1 hour (Brief R1). Unchanged.
- A user's explicit "5m" or "1h": applies everywhere, as today. Respecting a deliberate choice beats saving cache.
- One-shots (titles, summaries, labels): a single request, never pauses.
- Changing the lifetime of the tools and system blocks only (1 hour on them, 5 minutes on messages): not measurable from the log
  (it holds hashes, not sizes); a rough estimate showed no gain. Re-open only with sizes.

**Accepted limits**
- *First pause still costs a full rewrite* (142 rewrites in the window) → the rule only acts once a session has shown it pauses. Acceptable:
  switching from the start (option A) saves less overall (§4).
- *Reviewer-type sessions that pause once and then finish* pay a little more (simulated +4 % on Reviewer sessions) → the fleet total
  still drops; the rule cannot key on agent names.
- *After an OpenCode or plugin restart* a switched session may be sent with 5 minutes again until its next pause → at most one extra
  rewrite per restarted session. Restarts are rare (hot-reload on config edits, no restart).
- *Pauses over 60 minutes* still rewrite (0.8M tokens in the window) → the 1-hour cache cannot cover them.
- *Where the box cannot see a job's request times*, its pill keeps predicting 5 minutes → it may call a warm job stale; nothing is cleared
  without the user pressing Clear, and the cost is the same as today.

## 4. Options

Simulated on the 21.3 h window, cache cost of background work at Anthropic's multipliers (5-min write 1.25×, 1-hour write 2×, read
0.1×; with Opus/Sonnet 5.5's 0.05× reads in brackets). Reuses the research library entry "Agent runtime token savings: prompt-cache TTL
and keepalive" (9 days old, fresh): the 1-hour tier pays only when pause rewrites are a large share of writes, because every write in the
session then costs 2× instead of 1.25×.

| Option | Cache cost vs today | Notes |
|---|---:|---|
| **B. 1 hour from a session's first pause on (chosen)** | **−8.5 % (−12.7 %)** | Only sessions that have paused pay 2×; avoids 202 of 343 rewrites. Decided before each request from the time since the session's previous request: no guessing. |
| A. 1 hour for all background sessions (P7 as written) | −6.5 % (−10.2 %) | Short subagents and one-pass jobs pay 2× on every write for nothing (`general`/`build` subagents +50–60 %). |
| C. OpenCode's own warming (keep-alive requests before expiry) | not simulated | Fetched docs: off by default; "Subagent sessions are not warmed"; stops 30 min after the last real request; each ping is a real request that "can consume tokens, incur costs, count against rate limits". On seats that is quota and rate limit. Whether 2.0.30 has it, and whether it warms during a running tool, is unverified. |
| Status quo | 0 | 45.5 % of cache writes stay pause rewrites. |

Source for C: opencode.ai/docs/warming (fetched 2026-12-20).

## 5. User stories

**US-1 (P1) — a job that pauses keeps its cache afterwards.**
Given a box where the user never chose a cache lifetime, and a background job whose previous request was sent 10 minutes ago,
When the job sends its next request,
Then that request and every later one of that job carry the 1-hour lifetime on all their cache breakpoints,
And a later pause of 5–60 minutes in that job reads the prefix from the cache instead of rewriting it;
And the job's requests before the pause are unchanged (OpenCode's own 5 minutes).

**US-2 (P1) — work that never pauses is untouched.**
Given the same box and a background job whose requests are never more than 5 minutes apart,
When it runs to the end,
Then every request is sent exactly as OpenCode built it (no 1-hour lifetime).

**US-3 (P1) — a deliberate choice wins.**
Given the user chose "5m" (or "1h") in Settings,
When any background job pauses for 10 minutes,
Then its requests are sent as they are today for that choice; the new rule does nothing.

**US-4 (P1) — nothing breaks when facts are missing.**
Given the session's kind or its previous request time cannot be read (failed session read, first request after a restart, no session id),
When the request is sent,
Then it is sent as OpenCode built it, and the request does not fail.

**US-5 (P2) — the effect can be checked.**
Given the fingerprint log of the last 7 days,
When the maintainer runs the token runtime report,
Then it prints, for background sessions: rewrites after a 5–60 min pause per 1,000 requests, weighted cache cost per request, and how
many sessions switched to 1 hour.

## 6. Requirements

- FR-001 The rule applies only when the stored cache lifetime is "never chosen" and the session is not a conversation (Brief R1's test).
- FR-002 The switch is decided before the request is sent: more than 5 minutes since the session's previous Anthropic request sent by
  this process. Once switched, the session stays on 1 hour for the life of the process.
- FR-003 A switched request uses the same lifetime on every breakpoint and the same breakpoint count as today (≤ 4); no 1-hour
  breakpoint ever follows a 5-minute one in the same request.
- FR-004 Any unknown keeps the request as OpenCode built it (fail open, never a failed request).
- FR-005 The fingerprint log keeps recording the lifetime actually sent per request (it already has a field for it), so §1's check can
  tell switched requests apart.
- FR-006 The box's lifetime prediction for a background session reads 1 hour once that session has switched, where it can see the
  session's request times.
- FR-007 Existing boxes get the change through the normal update; no config written, no restart, no manual step.

No new route, so no error-body decision is needed.

## 7. Technical approach (high level)

- The Anthropic plugin already asks a per-session lifetime rule before every request and applies "1h" to all breakpoints (Brief R1). The
  rule gains one input: when this session's previous request was sent. It keeps a per-session "switched" flag in memory.
- The box's copy of the rule (used by the pill and the optimizer) applies the same switch from the request history it already reads, or
  stays at 5 minutes (accepted limit).
- The report reads the fingerprint log as `scripts/audit/tokens/runtime-report.mjs` does today; the committed
  `2026-12-20-job-cache-1h-after-first-pause.measure.py` is the reference for what to count (a pause rewrite = more than 5 and at most 60
  minutes since the session's previous request, and more cache-write than cache-read tokens).

## 8. Libraries considered

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Keep a job's cache warm across long commands | The existing 1-hour cache tier, already applied by the plugin for conversations | OpenCode's built-in warming (docs fetched 2026-12-20; not a package, no version numbers apply) | Subagents not warmed, stops after 30 min, spends requests and seat quota, presence in the pinned 2.0.30 unverified |

No new dependency.

## 9. Design

None: no screen, no control.

## 10. Risks

1. **Switching lifetime mid-session behaves differently than assumed.** The switch happens on a request that rewrites anyway, so the risk
   is small; the one case to check is the reverse after a restart (1 hour → 5 minutes): does it rewrite the prefix? Check with the existing
   harness `scripts/opencode-v2/cache-breakpoints.e2e.mjs` before building.
2. **Seat quota may not weigh 1-hour writes at 2×.** The simulation uses API prices; how Claude Max quota counts cache writes is
   unverified (already listed as unverified in the token plan). Conversations already run on 1 hour, so this adds no new exposure.
3. **One window of 21 h.** Workload varies by day; the 7-day check in §1 is the real test, with option A or a revert as the fallback.

## 11. Open questions

1. **Build although the P7 gate (> 1 rewrite per job) is not met (0.82)?** Not blocking for the tech check, blocking for the build.
   Recommendation: yes. The gate was a proxy for cost, and the cost simulation shows a net saving (−8.5 %, −12.7 % at 5.5-model read
   prices). Decision for the user or the lead.
2. **Should the box's pill follow the switch (FR-006) in this PR or later?** Not blocking. Recommendation: in this PR only if the box
   already sees the request times cheaply; otherwise ship it as the accepted limit.

## 12. Hand-off

- **Goal:** cut pause rewrites in background work without touching conversations or a user's explicit choice.
- **Must keep:** Brief R1's rule for conversations and explicit choices; ≤ 4 breakpoints and one lifetime per request; fail-open; no
  control, no config write, no restart.
- **Acceptance:** US-1…US-4 as unit tests on the rule (times injected), plus one run of `cache-breakpoints.e2e.mjs` with a switched
  session; US-5 as a report section with a fixture log.
- **Accepted limits:** §3.
- **After release:** the lead creates a one-off routine 7 days after the release reaches this box: run the report on the fingerprint log;
  thresholds and baseline in §1; if the cost guardrail fails, revert to today's rule.
- **Checks:** targeted tests locally; the full suite and typecheck run on the remote VMs, not on this box.
