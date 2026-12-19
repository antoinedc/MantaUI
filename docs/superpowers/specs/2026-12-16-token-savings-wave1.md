# Token savings, wave 1: initiatives 4–7 (spec)

Date: 2026-12-16. Author: @product-manager. Status: spec, no code.
Evidence: `2026-12-16-token-spend-report.md` (this folder; 7 days, 9–16 Dec) and checks made for this spec on 16 Dec (marked **[checked 16 Dec]**).
Builds on: `docs/specs/token-optimisation.md` (P1 tool scoping, built in #1876; P3 Code Mode spike, not built), #1879 (stable notes + request
fingerprint log), #1880 (1-hour cache for conversations), #1881/#1900 (GPT-6.2 developer message).
Approved by the user: "yes" to specifying initiatives 4–7 (items 1–3 are handled separately by the lead). No user-facing control is added by
anything here.

All dollar figures are list-price equivalents; the real limit is seat quota (report §0). One saving per initiative, measured the same way
before and after (see "How every saving is measured").

---

## Headline finding (changes the order of work)

**The 1-hour cache never reaches the conversations it was built for.** [checked 16 Dec]
- The request fingerprint log (`~/.manta/request-fingerprints.jsonl`, 15 Dec 12:02 → 16 Dec 12:28, 9,098 Anthropic requests) shows **0 of
  8,587 conversation-model requests asked for a 1-hour cache.** Every Opus 5.5, Sonnet 5.5 and Fable 5.x request went out on the
  5-minute default. Only Haiku 4.5 side calls (title, generate) carried 1 hour.
- Why: this box has an explicit Settings choice, `cacheTtl: "1h"`. An explicit choice makes the plugin stand aside and leaves the lifetime to
  OpenCode's per-model config, which Manta writes once per model. That model list on this box stops at Opus 5 / Sonnet 5 / Haiku 4.5; it has no
  entry for `claude-opus-5-5`, `claude-sonnet-5-5` or `claude-fable-5-x`, the models that carry 71% of spend. So the choice silently does
  nothing for them, and the per-session default from #1880 (1 hour for conversations) never runs because a choice exists.
- That explains the report's "750 of 775 pauses over 5 minutes ended in a full re-write". In the three biggest conversations of the week,
  221 pauses were over 5 minutes; **212 of them were 5–60 minutes** and 208 of those re-wrote. A working 1-hour cache would have kept ~94%.
- The box's own estimator (`scripts/audit/tokens/runtime-report.mjs` §3, last 24 h) puts conversations at **$463/day today vs $345/day with
  1 hour** (−$118/day, ≈ −$0.8k/week), after paying the higher 1-hour write price.

So initiative 4 starts with a bug fix, not a new mechanism.

---

## Initiative 4 — Keep long lead chats short

### Problem
- Lead chats and the user's own Manta chat: $2.79k of $9.75k a week. $1.45k of that (52%) is full re-writes after a pause.
- They start at 104–122k tokens and grow to 430–660k (p90 597k). One compacted all week. Auto-handoff is on (`handoffMode: auto`) with a
  budget of 60% of the model window, so on a 1M window it fires only around 600k [NEEDS CLARIFICATION: the Opus 5.5 window OpenCode reports;
  the peaks at 597–660k fit a 1M window].
- Root cause of most re-writes: the bug above (5-minute cache on every conversation request).

### Options weighed

| | Option | What it saves | Cost / risk | Decision |
|---|---|---|---|---|
| A | **Make the 1-hour cache actually reach conversations** | ≈$0.8–1.1k/week (estimator: $118/day; report: 94% of $1.45k idle re-writes, minus the 2x write price) | S. Low risk; already the intended behaviour | **Build first (4a)** |
| B | **Lower the auto-handoff point for conversations** to a fixed token cap | Cache reads scale with context; so does a >1 h re-write. Estimated ≈$0.15–0.25k/week | S (one budget rule per session kind). Risk: more handoffs, a summary loses nuance | **Build second (4b), after A is measured** |
| C | OpenCode warming (keep-alive before the cache expires) | Only pauses longer than the cache: after A, pauses >1 h cost ≈$30/day (estimator §2, "> 1h" rows) | Each keep-alive re-reads the whole context (~$0.09 at 500k on Opus 5.5) and spends seat quota; wasted on chats that never resume; fails after a seat move. OpenCode itself skips a 1 h cache with the default 30-minute window | **Not now.** Revisit with a week of post-A data |
| D | Background compaction of idle conversations (optimizer, exists) | Same pool as B | Gated on the optimizer switch (off), and it skips every session whose handoff mode is on, i.e. all of them here | Not chosen: B reuses the mechanism that is already on |

### Behaviour
**4a. The lifetime the user chose, or the default, reaches every Anthropic model.**
- Whatever decides the lifetime (Settings choice or the per-session default) applies to every Anthropic model the box uses today and to any
  model added later, without a new Settings save. A stale per-model list can no longer drop a model.
- Which lifetime: see open question Q1 (recommended: conversations 1 h, background work 5 min, which is the #1880 default; the estimator
  shows 1 h on background jobs costs +$102/day).

**4b. Conversations hand off at a fixed size, not at 60% of a 1M window.**
- A conversation (no parent session, not internal: the same test #1880 uses) hands off automatically at the end of a turn once its context
  passes **300k tokens** (or 60% of the window, whichever is lower). Background jobs keep today's rule.
- It uses the existing automatic handoff: same mode setting, same 30-minute cooldown, same writer choice (a cold cache → the condensed writer).
- The user's view: exactly what an automatic handoff shows today. The chat continues in the successor, the earlier conversation stays
  readable, an unanswered last reply is carried over. No new control, no new card.

### Acceptance criteria
- **AC4.1** Given the box config holds `cacheTtl: "1h"` and OpenCode's model list includes `claude-opus-5-5`, When a lead chat sends a request on
  Opus 5.5, Then the fingerprint log line for it reads `ttl: ["1h"]`; And no request carries more than 4 cache breakpoints (no HTTP 400).
- **AC4.2** Given the same, When a model is added to OpenCode's list after the choice was saved, Then its first conversation request carries
  the chosen lifetime without anyone saving Settings again.
- **AC4.3** Given nothing is chosen (per Q1), When a background job sends a request, Then it carries the 5-minute default; And a conversation's
  request carries 1 h.
- **AC4.4** Given a lead chat at 310k tokens and handoff mode `auto`, When a turn ends successfully, Then an automatic handoff starts; And at
  290k it does not; And a dev job at 310k does not hand off (its rule is unchanged).
- **AC4.5** Given handoff mode `off` or `suggest`, When a conversation passes 300k, Then the behaviour is today's for that mode (nothing / a card).
- **AC4.6** Over the 7 days after 4a ships: in conversations, the share of pauses of 5–60 minutes that end in a full re-write falls from ~96%
  to under 15%.

### Measured by
- 4a: re-write $ after idle >5 min in lead + own chats, report §4a (baseline $1,446/week), and runtime-report §2/§3 "chat" rows
  (baseline $463/day input side). Target: ≤ $500/week idle re-writes.
- 4b: lead-chat cache-read $ and >1 h re-write $ per week; end-context p90 (baseline 597k; target ≤ 320k). Guardrail: lead-chat output
  tokens per user message and the number of handoffs the user follows with "you lost X" (counted by hand from a 20-chat sample) do not rise.

### Risks
- 1 h writes cost 2x; in a chat that pauses rarely they cost more than 5 min. The estimator already nets this out for conversations.
- 4b: a handoff summary drops something the user relied on. Mitigation: 300k still leaves most conversations untouched (median end
  context 232k); the cap is one constant.
- Writing OpenCode's config is the current mechanism; a fix that keeps it must re-sync on every model-list change, a fix in the plugin must
  keep the ≤ 4 breakpoint fold (existing e2e harness `scripts/opencode-v2/cache-breakpoints.e2e.mjs`).

### Out of scope
Warming (C); background compaction (D); routine runs (re-writes $197/week, mostly runs that sleep between steps; a routine-prompt change,
not a harness change); a new Settings control.

---

## Initiative 5 — Manta's own tools behind Code Mode, per role

### Problem (corrected numbers)
- The "50–60k extra per call in lead chats" is inferred (report §3). **Measured**: Manta's tool definitions are **21.7k tokens in a lead chat**
  after #1876's scoping, **3.1k in a dev task** and 10.2k in an Architect task (`docs/audits/token-footprint-2026-12-09.md`). Background tasks
  are already scoped per role by their deny-by-default permission rules. The other ~15k of a background prefix is the sub-agent list and
  skills (items 1–3, handled by the lead).
- So the pool is lead chats + the user's own chat (~10.3k calls/week) + routine runs (3k calls/week) at ≤ ~18k tokens each.
- Expected saving: ~$20/week of cache reads plus ~$70/week of smaller re-writes today (≈ $30/week once 4a lands). **≈ $50–100/week.**

### What the lead actually calls [checked 16 Dec; 9 biggest lead / own chats, 3,845 model calls]
`shell` 1,892 · `agent_handoff` 556 · `tracker_read` 102 · `subagent` 92 · `schedule_create` 78 · `box_read` 78 · `tracker_label` 77 ·
`schedule_cancel` 63 · `question` 46 · `tracker_set` 45 · `schedule_list` 40 · `serve_page` 34 · `tracker_comment` 32 · `delegate_list` 27 ·
`delegate_stop` 15 · `media_show` 14 · then ≤ 10 each for ~35 others; ~25 Manta tools were never called.

### Behaviour
- **Stay direct** (full definition in every request) when any of:
  1. used in ≥ 1% of a role's model calls over the last 7 days (lead chat today: `agent_handoff`, `tracker_read`, `tracker_label`,
     `tracker_set`, `tracker_comment`, `schedule_create`, `schedule_cancel`, `schedule_list`, `box_read`, `serve_page`, `delegate_list`);
  2. the app or server recognises the call by its tool name (today: `todo_write`, `send_file`, `serve_page`, `media_*`, `delegate*`,
     `handoff`, `notify`, `routine_create`, `agent_start_task`, `research_library_save`, `request_context`, every `agent_*` and `request_*`);
  3. the box verifies the live call by tool name.
- **Everything else** moves behind Code Mode (`execute`), reachable by name through its catalog and search.
- **Per role** (one table next to the tool list, tested against both rules above):

| Session kind | Direct Manta tools | Behind Code Mode | Not offered |
|---|---|---|---|
| Lead chat (project) | rules 1–3 above | the long tail (plugin_*, forge_rules_*, webhook_*, peers_*, manta_* app, secrets_*, session_link/unlink, knowledge_*, routine_update/run/delete/list, stop_page/list_pages, resource_snapshot, …) | Architect-only tools (already, #1876) |
| User's own Manta chat | same as lead chat + `agent_change` | same | Architect-only tools |
| Agent's own conversation | its role's set + `agent_start_task` | its role's long tail | lead-only tools |
| Background task (any role) | unchanged: its deny-by-default rules already give it ~3k | — | unchanged |
| Routine run | the routine agent's set + `routine_report` | long tail | lead-only, Architect-only |

- Fail-open, as #1876: if the box can't answer which tools a session gets, it keeps every tool direct.

### Acceptance criteria
- **AC5.1** Given a lead chat, When its first request is captured (`codemode.e2e.mjs`), Then Manta tool definitions are at least 5k tokens
  smaller (bytes / 4: 24.4k → 18.8k) and the first request about 6.6k provider tokens smaller (39.7k → 33.1k); And every tool in rules 2–3 is still
  listed directly. *Amended 17 Dec (PR #1941 review): the original "≤ 8k (from 21.7k)" cannot be reached. Rules 2 and 3 alone keep about 18.8k of
  definitions direct (rule 3 includes every tool whose box route verifies the call by tool name and call id: all tracker_*, research_*, agent_*, topic_*, …).*
- **AC5.2** "Tool reach" eval: 8 prompts that need a moved tool (list webhooks, save a plugin, read a knowledge page, list routines, check
  resources, message a peer, list pages, provide a secret), 3 repeats each, both arms. Pass = the right tool runs with valid arguments; moved
  arm ≥ 23/24 and not below the direct arm.
- **AC5.3** Routing eval (existing R1–R4) not lower than the direct arm.
- **AC5.4** Given the tool-set answer fails, When a lead chat starts, Then every tool is direct (today's list).
- **AC5.5** A test fails when a tool named in rule 2 or 3 is placed behind Code Mode.

### A/B check (the quality risk is tool-selection accuracy)
1. Offline: AC5.2 + AC5.3 on a Freestyle VM, both arms, same prompts, same model.
2. Live for 7 days, split by session-id parity (even = Code Mode, odd = today). Compare per arm: tool calls that error or name a tool that
   doesn't exist; `execute` calls that only search; model calls per user message; prefix tokens per call. Keep Code Mode if errors per 100
   calls do not rise by more than 1 and calls per user message do not rise by more than 5%.

### Measured by
First-request prefix of lead chats (footprint script, baseline 115k real / 21.7k Manta tools) and lead-chat cache-read + re-write $ per week.

### Risks
- One extra step to reach a rare tool; a wrong guess at the name. Mitigated by rule 1 and the eval.
- Nested calls under `execute` show as one `execute` part in the transcript; anything that keys on the tool name breaks (rule 2 guards it).
- OpenCode 2.0.30 behaviour for plugin tools in Code Mode is unverified (P3's spike in `token-optimisation.md` is still open; do it first).

### Out of scope
Anthropic's `defer_loading` tool search (provider-specific, response blocks OpenCode may not round-trip; set aside in the earlier spec);
rewording tool descriptions; background tasks (already scoped).

---

## Initiative 6 — Cap tool output kept in context

### Problem
- Report §4b (24 h): tool outputs 88M characters; carry cost ≈ $419/day, shell outputs over 5k chars $283/day.
- **The box's own estimator disagrees:** `runtime-report.mjs` §6 puts the carry of all shell output at **$52/day** for the same day
  [checked 16 Dec]. The two methods differ ~5x; the before/after must use one of them (see "How measured"), and the saving below is a range.

### What the shadow trimmer measured [checked 16 Dec]
- It is the optimizer's sticky trimmer (`docs/opencode-plugins-v2/manta-optimizer/`), gated by the "Manta optimized token usage" switch,
  **off on this box**. Its counterfactual store (`~/.manta/optimizer-counterfactual.json`) priced every request it would have trimmed:
  - since 9 Dec: net **+$58/week**, almost all on GPT-6-sol (+$52.6); Opus 5.5 +$6.1, Sonnet 5.5 +$1.1, GPT-6.2-sol −$1.9;
  - since 22 Oct: $608 over 8 weeks (≈ $75/week).
- Reason it is small: it trims old outputs already in the history, which re-writes the cache. On Opus/Sonnet 5.5 a cache read costs 5% of
  input, so a re-write rarely pays back. Independent evidence agrees: masking old outputs "more than doubled" cost at a 10%-price cache
  (Context Has a Price, arXiv 2611.22238, §5).

### What the research says about capping at entry
- Cutting long outputs once, as they enter the context, keeps the cache intact but in one preregistered test "cost 4% more at c = 0.1 while
  runs grew from 52 to 60 commands", and resolution fell from 0.632 to 0.612 (same paper, Appendix G; cut at 2,000 chars). [fetched 16 Dec]
- Typical outputs are small; savings come only from the tail, and "a deletion policy should therefore indicate that content was removed and
  provide a way to retrieve it": with recovery guidance 76.9% of next actions narrowed the query vs 44.0% without (TurnCost, DOI
  10.1145/3843779.3844635; search-engine extract, full text not read).
- The user's note "3.7% in one study" is not re-found; the closest fetched figure is the +3.6% / +4% above.

### Behaviour (chosen: cap only the tail, at entry, never trim history)
- A shell result longer than **20,000 characters** enters the context as: the first 4,000 characters, the last 12,000, and one line saying
  how much was cut and the path of the full output. Reads are unchanged (they already page at 50 KiB with offset/limit).
- Failures stay visible: any line in the cut middle that reports a failure (failed test, error, panic, traceback start) is kept, up to
  3,000 characters, in order. [Default; adjust after the A/B.]
- The full output is kept in OpenCode's managed file (OpenCode's own pattern for large output) for the session's life.
- The sticky trimmer stays as it is (off; shadow-measuring). See Q4.
- Rollout as an A/B: on for background jobs with an even session id, off for odd, for 7 days. Lead chats only after it holds.

### Acceptance criteria
- **AC6.1** Given a shell command printing 60,000 characters with one failing test in the middle, When the result enters the context, Then the
  model sees ≤ 20,000 characters including the failing test's lines and the path to the full output; And reading that path returns all
  60,000 characters.
- **AC6.2** Given a 19,000-character output, Then it is passed unchanged.
- **AC6.3** Given an output that is already in the history, Then it is never changed afterwards (the cache prefix stays byte-identical; the
  fingerprint log shows no `messages` diff caused by it).
- **AC6.4** After 7 days of A/B: keep it on only if, for the "on" arm, cost per job is ≥ 5% lower **and** model calls per job rise < 5% **and**
  fix rounds per tracker item do not rise. Otherwise switch it off and record why.

### Measured by
Per arm over the A/B week: $ per job, calls per job, shell carry $ (runtime-report §6), rounds per item (report §4e). Report the spend-report
carry figure alongside so the 5x gap is visible.

### Risks
- The sign may be negative (the paper's result). The A/B and AC6.4 exist for that.
- An agent re-runs a long command instead of reading the saved file. The note must name the path.
- Freestyle runner output (`fs-run.sh`) is often the long tail; it already writes logs to files, so the cut costs little there.

### Out of scope
Trimming history (sticky trimmer on), learned compressors (Squeez, CoACT), changing the read tool's paging, a Settings control.

---

## Initiative 7 — Attribute the cache misses that have no idle gap

### Problem
- Report §4a: $1.80k/week of re-writes with no pause (< 1 min), cause not recorded. Anthropic $971 (290 full misses, 793 partial), OpenAI $824.
- The fingerprint log from #1879 already exists and runtime-report §7 joins it to the store. Last 24 h [checked 16 Dec], losses under 1 minute
  by first differing section: **none (prefix looked identical) $101/day**, messages $27/day (jobs), seat $23/day, tools $18/day, system[5]
  $3/day, start $3/day.
- The gaps that keep the cause unknown:
  1. **"none" is the largest bucket.** The log hashes tools and system blocks but records only the message *count*, so an old message edited in
     place (OpenCode pruning a tool output, a revert) reads as "identical".
  2. **OpenAI is not logged**: 4 OpenAI lines in 24 h against ~8,000 OpenAI requests; $824/week of misses have no fingerprint at all.
  3. The cache outcome is joined by session + time, not recorded on the line.
  4. Not recorded: effort/variant, agent, OpenCode process start (restart), a location reload, a compaction or prune event, whether another
     request of the same session was in flight, the seat move's reason.

### Behaviour (observation only; no fix in this initiative)
For every model request (Anthropic and OpenAI), the existing content-free log line also carries:
- **prefix fingerprint**: a hash per message (as sent), so `diff` can name the first differing message index and whether that message is a
  tool output, and the count of messages before it;
- **outcome**: cache read, cache write and uncached input tokens from the response, on the same line;
- **context**: model variant/effort, agent, an OpenCode process id that changes on restart, a location-reload counter, compaction/prune
  events since the previous request, requests of the same session in flight, seat and the reason of the last seat move (exhausted / load /
  manual) when it changed;
- a per-loss **cause** label computed by the report: seat move, restart, tools changed, system block, history edited (tool output pruned /
  other), model or effort change, parallel request, none-explained.
- Still no text, no secret; same rotation (~20 MB, one old file).

### Acceptance criteria
- **AC7.1** Given a session whose third-oldest tool output is replaced by OpenCode's pruning, When the next request is sent, Then its line reads
  `diff: messages` with the index of that message and `tool: true`.
- **AC7.2** Given an OpenAI (Codex seat) request, Then a line is written with the same fields; And the response's cached and uncached tokens are on it.
- **AC7.3** Given a seat move between two requests, Then the second line names the seat and the move's reason.
- **AC7.4** Given the log, When `runtime-report.mjs` runs, Then section 7 lists no-gap losses by cause label, and "none-explained" is under 25% of
  their $ (from ~60% today). If it is not, the report lists the 20 largest unexplained losses with their lines for a manual look.
- **AC7.5** The logging adds < 2 ms to a request's hook time at p99 (hashing runs after the hook returns, as today).

### Routine (create when 7 ships; user rule)
`routine_create` on the merge day, one-off, cron 7 days later, `access: read`, notify on findings:
- prompt: run `runtime-scan.mjs --days 7` then `runtime-report.mjs`; report no-gap loss $ by cause label and by provider, the top 3 causes
  with their weekly $, and for each a one-line fix candidate (seat stickiness, pruning off for long sessions, tool list frozen per session,
  effort fixed per session). Then disable itself.
- memory: baseline $1.80k/week no-gap (report §4a); 24 h baseline by section above; the PR/commit of 7.

### Measured by
Share of no-gap re-write $ with a named cause (baseline: 0% recorded in the store; ~40% via the fingerprint join for Anthropic only).
Savings come from the fixes that follow, each specced on its own.

### Risks
- The log grows faster with OpenAI added (~2x lines); rotation stays at 20 MB, so the window shrinks to ~1 week. Acceptable: the report runs weekly.
- Per-message hashing on 600-message histories: bounded by doing it after the hook, in order, as today.

### Out of scope
Fixing any cause (seat stickiness, pruning settings) — next wave, from the routine's report.

---

## How every saving is measured
- One instrument for before and after: `scripts/audit/tokens/runtime-scan.mjs --days 7` + `runtime-report.mjs` (committed, read-only,
  joins the fingerprint log). Baseline run: the week of 9–16 Dec.
- The spend report's own scripts are not in the repo (its "scripts in this folder" are missing from the worktree); see Q5.
- Each initiative compares the 7 days before its merge with the 7 days after, same session kinds, reported in $ and in tokens (because seat
  quota, not $, is the limit).

## Edge cases weighed (likelihood / damage / cost)
| Case | Placement |
|---|---|
| A new Anthropic model appears after a TTL choice (happened: 5.5 models) | **Requirement** AC4.2: likely, silent, costly |
| 1 h on a breakpoint layout that hits 5 breakpoints → HTTP 400 | **Requirement** AC4.1: rare, but breaks the turn |
| Handoff fires in the middle of the user's multi-turn task at 300k | Default: turn-end only + 30-min cooldown (existing) |
| A cut shell output hides the only failing line | **Requirement** AC6.1: likely in test runs, damages work |
| An agent re-runs a 20-minute command instead of reading the file | Accepted limit: the note names the path; A/B shows calls per job |
| Fingerprint file write fails (disk full) | Default: the request goes out; the line is dropped (as today) |
| Code Mode catalog can't find a moved tool | Default: fail-open to all tools direct when the tool-set answer fails; eval AC5.2 |

## Libraries considered
| Need | Chosen | Considered (numbers fetched 16 Dec) | Why rejected |
|---|---|---|---|
| Cache lifetime per request | Manta's existing plugin rule (#1880) applied to every Anthropic model | OpenCode `providers.anthropic.settings.cache.ttl` (documented at opencode.ai/docs/warming and /docs/config; opencode MIT, 233k stars, pushed 16 Dec) | Provider-wide: can't give conversations 1 h and jobs 5 min; unverified on the pinned 2.0.30. Use it only if Q1 picks "1 h everywhere" |
| Keep-alive during pauses | none (deferred) | OpenCode `warming` (built in, off by default; skips a 1 h cache with its 30-min default window; the 2.0.30 binary contains the setting, behaviour unverified) | Costs a full-context read per keep-alive and seat quota; after 4a the pool is ~$30/day |
| Shorter long conversations | Manta's existing automatic handoff, per-kind budget | OpenCode `compaction` (`buffer`, `keep.tokens`, auto); optimizer background compaction | OpenCode's compaction starts at window − 15% (~850k on 1M); the optimizer's is off and skips handoff-mode sessions |
| Defer tool definitions | OpenCode Code Mode (`execute`, built in) | Anthropic tool search / `defer_loading` | Anthropic-only; response blocks OpenCode may not round-trip (earlier spec, "Set aside") |
| Cap tool output | OpenCode's managed large-output file + a Manta head/tail/failure-lines cut | OpenCode `tool_output.max_bytes/max_lines` alone; Squeez (learned pruner, arXiv 2604.04979: 0.86 recall at 92% compression; no repo or licence found by GitHub search); CoACT (arXiv 2607.02911, −33% tokens, needs a trained compressor) | `tool_output` alone may keep only the head (unverified), hiding end-of-run failures; learned compressors add a model call and a service for a pool whose sign is uncertain |
| Per-request cache attribution | Extend the existing fingerprint JSONL (#1879) | OpenTelemetry JS (Apache-2.0, 3,558 stars, pushed 16 Dec); Langfuse (38,694 stars, licence "NOASSERTION" on GitHub, pushed 16 Dec) | A collector/service for one weekly report; the JSONL + report already exist and are content-free by design. npm download counts not fetched |

## Order to build (saving ÷ effort)
| # | Item | Expected saving / week | Effort | Note |
|---|---|---|---|---|
| 1 | **4a** 1 h cache reaches conversations | ≈ $0.8–1.1k | S | Bug fix; first |
| 2 | **7** attribution logging + routine | $0 now; unlocks up to $1.8k | S | Extends an existing log |
| 3 | **4b** 300k handoff cap for conversations | ≈ $0.15–0.25k | S | Ship after 4a has a week of data |
| 4 | **6** tail cap at entry, A/B | −$0.05k to +$0.45k (uncertain sign) | S–M | Keep only if AC6.4 holds |
| 5 | **5** Code Mode for Manta's long tail | ≈ $0.05–0.1k | M | Spike first; lowest ratio |

## Open questions
1. **Which cache lifetime should this box run?** (blocking for 4a) The stored "1h" means "every session 1 h" but has been doing nothing for
   5.5 models. Recommended: clear the stored choice once so the #1880 default applies (conversations 1 h, background 5 min; estimator:
   $693/day vs $808/day for 1 h everywhere), and fix the stale model list regardless so an explicit choice really applies.
2. **300k for the conversation handoff cap?** (not blocking) Recommended: 300k; revisit after 4a's week. Lower (200k) doubles the handoffs for
   a small extra saving.
3. **Live A/B for Code Mode in the user's own lead chats?** (not blocking) Recommended: yes, by session-id parity, after the offline eval passes.
4. **Turn the sticky trimmer on for GPT-6-sol only?** (not blocking) Its shadow saving is ~$52/week, but it is only reachable through the
   optimizer switch, which also turns on pacing and eco routing. Recommended: no, until it can be enabled on its own without a new control.
5. **Commit the spend report's scripts?** (not blocking) Recommended: yes, next to `runtime-report.mjs`, so the report's numbers can be
   re-run for the after-measurement.

## Assumptions
- The Opus 5.5 window is 1M in OpenCode's list [NEEDS CLARIFICATION].
- Shares from the three biggest conversations (212 of 221 long pauses under 60 minutes) hold for lead chats in general.
- OpenCode 2.0.30 supports what the docs describe for Code Mode, warming and managed output files; each is a spike before its build.

## Hand-off (for @dev / @tech-lead and @reviewer)
- Goal: 4a, 7, 4b, 6, 5 in that order, each its own PR, each measured with runtime-report before/after.
- Must keep: ≤ 4 cache breakpoints; fail-open on every lookup; no message text or secret in the log; no new user-facing control; history
  never edited after it was sent (6).
- Acceptance: AC4.1–4.6, AC5.1–5.5, AC6.1–6.4, AC7.1–7.5.
- Accepted limits: warming and background compaction not used; routines' sleep re-writes untouched; the spend report's 5x carry gap
  stays until Q5.
- Check: targeted tests locally; the full check once per PR on a Freestyle VM; `cache-breakpoints.e2e.mjs` and `tool-scope.e2e.mjs`
  on the pinned binary.
- When 7 merges, create the one-off routine above; when 4a and 6 merge, create a one-off 7-day check routine with their baselines.
