# Where Manta's tokens and money go — 9–16 Dec 2026 (7 days) and last 24 h

Read-only analysis. Sources: the opencode store (`opencode-v2.db`, table `session_message`, 125,901 assistant calls in 7 days, 2,580 sessions), `session_v2` metadata, the request store (`dispatch` = tracker label handlers, `attempt` = lead hand-offs), `routines.json`, `background-budget.jsonl` (work run outside the opencode store), `seat-assignments.json`, `optimizer-log.json`, the agent and opencode config. Scripts and intermediate data are in this folder.

## 0. What "cost" means here

- **Everything runs on subscription seats.** The Anthropic seats are Claude Team/Max seats and OpenAI goes through Codex seats. The budget ledger tags 99.9% of spend `mode: plan`; pay-per-token (`payg`) was $4.27 in 7 days.
- **The dollar figures are list-price equivalents.** opencode's recorded cost for Anthropic is $7,163. OpenAI calls are recorded at $0; I priced them from `model-prices.json` at $2,586. `voskaai/default` has no price and is excluded (5,018 calls, 560M cache-read tokens).
- **The real limit is seat quota, not money.** In the last ~2 days the optimizer moved conversations between seats 200 times: 114 because a seat was exhausted, 56 because of load. In the last 7 days the budget refused background work 573 times; the Codex session window was at 100%.

## 1. Totals

### Inside the opencode store (7 days)

| | 7 days | 24 h |
|---|---|---|
| Assistant calls | 125,901 | 19,265 |
| Fresh (uncached) input tokens | 485 M | 215 M |
| Cache-write tokens | 944 M | 141 M |
| Cache-read tokens | 21,385 M | 2,561 M |
| Output tokens | 69.7 M | 7.8 M |
| Reasoning tokens | 4.5 M | 1.9 M |
| Cost (Anthropic recorded + OpenAI priced) | **$9,749** | **$1,590** |

### Cost by model (7 days)

| model | calls | $ | share | fresh in | cache write | cache read | out |
|---|---|---|---|---|---|---|---|
| anthropic/claude-opus-5-5 | 32,095 | 4,567 | 47% | 0.2 M | 574 M | 6,297 M | 21.8 M |
| anthropic/claude-sonnet-5-5 | 48,299 | 2,295 | 24% | 0.1 M | 353 M | 10,131 M | 39.9 M |
| openai/gpt-6.2-sol (priced) | 6,832 | ~599 | 6% | 271 M | — | 437 M | 1.3 M |
| openai/gpt-6.2/6.3-astra (priced) | 2,770 | ~1,143 | 12% | 134 M | — | 120 M | 0.5 M |
| openai/gpt-6-sol (priced) | 28,734 | ~840 | 9% | 56 M | — | 3,514 M | 3.0 M |
| anthropic opus-4-8 + fable-5-x | 2,150 | 302 | 3% | | | | |

The OpenAI rows are approximate splits of the $2,586 total.

### Cost by component (all priced calls, 7 days)

| component | $ | share |
|---|---|---|
| Cache **writes** (Anthropic) | 3,754 | **40%** |
| Cache **reads** | 3,067 | 32% |
| Fresh input (almost all OpenAI cache misses) | 1,729 | 18% |
| Output | 898 | 10% |

Output is only 10% of the cost. The other 90% is the model re-reading or re-writing its context.

### Outside the opencode store (from `background-budget.jsonl`, 7 days, list-price $)

These runs leave no transcript in the opencode store. The ledger has one line per run, with no session id.

| work type | runs | tokens | $ |
|---|---|---|---|
| agent-trial (Architect trials), Claude | 382 | 1,596 M | **494** |
| agent-trial, Codex | 127 | 549 M | (unpriced) |
| tracker-triage (sorter/chaser) | 690 | 16.1 M | 222 |
| knowledge-capture | 276 | 7.8 M | 110 |
| curator-notes + curator-rules | 326 | 11.0 M | 43 |
| knowledge-actions | 39 | 1.2 M | 10 |
| agent-learning | 15 | 0.3 M | 3 |
| topic-sorting | 50 | 0.2 M | 0.3 |

The ledger's `tracker-task` lines ($505 Claude, 1.83B Codex tokens) overlap the opencode-store handler sessions. They are a budget-recorded subset, so they are not added again.

**Grand total, 7 days ≈ $10.6k list-price equivalent:** $9.75k in the store plus ~$0.88k outside it. Codex trial tokens are not priced.

## 2. Split by session kind

Classification:
- routine run: session metadata `routineId`;
- tracker label handler: request store `dispatch`;
- hand-off job: request store `attempt`;
- task-tool subagent: `parent_id` set;
- user's own Manta chat: directory `~/.manta/agents/manta`;
- project lead chat: everything else.

| kind (7 days) | sessions | calls | $ | share | of which Anthropic / OpenAI | 24 h $ | 24 h share |
|---|---|---|---|---|---|---|---|
| Hand-off jobs (lead → agent) | 1,102 | 60,252 | 4,138 | **42.4%** | 2,547 / 1,591 | 698 | 43.9% |
| Project lead chats | 68 | 8,067 | 2,139 | **21.9%** | 2,074 / 65 | 455 | 28.6% |
| Tracker label handlers | 1,115 | 48,854 | 1,915 | **19.6%** | 1,106 / 809 | 312 | 19.6% |
| User's own Manta chat | 8 | 2,223 | 651 | 6.7% | 651 / 0 | 55 | 3.4% |
| Routine runs | 186 | 3,007 | 575 | 5.9% | 575 / 0 | 26 | 1.6% |
| Task-tool subagents | 93 | 3,484 | 323 | 3.3% | 201 / 122 | 43 | 2.7% |
| Internal side calls (title, knowledge) | 6 | 7 | 9 | 0.1% | | 0 | |
| *Outside the store: trials, triage, knowledge, curator* | — | ~1,800 runs | ~884 | (+9% on top) | | | |

### By role (hand-offs and label handlers together, 7 days)

| role | hand-off $ | label-handler $ | total $ | share of $9,749 |
|---|---|---|---|---|
| dev | 1,934 (533 sessions) | 792 (484) | 2,726 | 28.0% |
| tech-lead | 1,109 (363) | 421 (193) | 1,530 | 15.7% |
| reviewer | 762 (114) | 603 (381) | 1,365 | 14.0% |
| product-designer | 178 | 10 | 188 | 1.9% |
| product-manager | 35 | 66 | 101 | 1.0% |
| gtm / outbound / seo / data / architect / general | 139 | 23 | 162 | 1.7% |

Of the 3.1% that task-tool subagents cost, 3.1 points are subagents started from the user's own Manta chat ($301).

### Routines (7 days)

| routine | runs | calls | $ |
|---|---|---|---|
| Daily ronda pulse | 8 | 827 | **273** |
| Ethernal signup funnel by channel | 1 | 475 | 98 |
| Apts email harvest — daily sweep | 13 | 111 | 20 |
| Tenanture daily prod quality review | 8 | 106 | 13 |
| Tenanture: watch for Avena bank connection | 12 | 59 | 12 |
| (25 others) | | | ~160 |

### By project (7 days; 24 h in brackets)

| project | sessions | $ | share |
|---|---|---|---|
| envie | 881 | 2,867 | 29.4% (24 h: 32.6%) |
| better-ui (MantaUI) | 322 | 1,612 | 16.5% (4.5%) |
| cantina | 275 | 1,355 | 13.9% (13.5%) |
| leasebot (Tenanture) | 408 | 1,176 | 12.1% (28.2%) |
| ronda | 322 | 1,099 | 11.3% (14.7%) |
| Manta's own chat and its subagents/routines | 84 | 967 | 9.9% (6.0%) |
| ethernal | 223 | 615 | 6.3% (0.2%) |
| other | ~65 | ~60 | 0.6% |

## 3. Per-turn anatomy

"Call" means one model request; a turn with N tool steps is N calls. "First-call prompt" is the size of the first request in a session: system prompt, tools, instructions and the brief. "End context" is the size of the last request.

| kind | sessions | calls/session median (p90) | first-call prompt, median | end context median (p90) | uncached share of prompt tokens | idle gaps >5 min | of which full re-write | re-write $ |
|---|---|---|---|---|---|---|---|---|
| hand-off dev | 522 | 55 (144) | 60.4k | 179k (405k) | 4.6% | 30 | 19 | 10 |
| label handler dev | 479 | 26 (88) | 57.9k | 125k (272k) | 6.3% | 17 | 14 | 6 |
| label handler reviewer (mostly OpenAI) | 367 | 48 (108) | 37.0k | 122k (191k) | 1.9% | 65 | 3 | 1 |
| hand-off tech-lead | 355 | 36 (65) | 61.4k | 165k (326k) | 5.5% | 5 | 5 | 5 |
| label handler tech-lead | 193 | 31 (64) | 59.1k | 141k (231k) | 4.0% | 4 | 4 | 2 |
| routine run | 186 | 8 (25) | 116.8k | 124k (156k) | 10.6% | 116 | 113 | **202** |
| hand-off reviewer | 103 | 30 (59) | 42.1k | 125k (233k) | 23.5% | 3 | 0 | 0 |
| **project lead chat** | 68 | 10 (401) | 121.8k | 232k (**597k**) | 12.3% | **775** | **750** | **1,078** |
| task-tool subagent | 68 | 34 (116) | 108.1k | 173k (456k) | 4.4% | 14 | 8 | 8 |
| **user's own Manta chat** | 8 | 299 (564) | 107.7k | 459k (**660k**) | 14.0% | 232 | 229 | **372** |
| internal side calls | 6 | 1 | 36.5k | — | 95% | 0 | 0 | 0 |

### Fixed prefix: the claim of "45–50k per turn" is too low for most sessions

Measured as the smallest first-call prompt seen for a kind, i.e. before any conversation:

| session kind | measured fixed prefix |
|---|---|
| Background agent on Anthropic, project with a small AGENTS.md (envie, cantina) | **54.3k** (floor), 55–60k median |
| Same roles on OpenAI (different tokenizer) | 34.5k floor, 36–42k median |
| Background agent in **leasebot** (33 KB AGENTS.md) / **ronda** (24 KB) | 68k / 65–67k |
| Background agent in **better-ui** (**347 KB AGENTS.md**) | **192–195k** on every single call |
| Project lead chat / user's own Manta chat | **104–122k** |
| Routine runs | 94–117k (Daily ronda pulse starts at 281k) |
| Task-tool subagents of the Manta chat | 108k (they inherit the lead prefix) |
| Title / knowledge side calls | 26–37k for a one-shot classification |

Composition of the ~54k background-agent prefix. This is estimated from file sizes at ~4 characters per token; the store does not keep the request body.

| part | size | ≈ tokens |
|---|---|---|
| Global `~/.config/opencode/AGENTS.md` (sent to every session, including side calls) | 59.2 KB | ~15k |
| Sub-agent list in the task tool: **514 agents** (502 auto-registered models + 12 roles) | 34 KB | ~9–10k |
| Skills list: 104 unique skills (127 folders) | 32 KB | ~8–9k |
| Role `agent.md` | 5–9 KB | 1.5–2.5k |
| Project AGENTS.md | envie 8 KB / ronda 24 KB / leasebot 33 KB / better-ui 347 KB | 2k / 6k / 8k / ~90k+ (measured +137k) |
| Remainder: tool schemas, opencode base prompt, environment, brief | | ~15–20k |

The lead chat adds another ~50–60k: the Manta lead tool set (~74 tools with long descriptions), the Manta agent.md, the roster, the topic note and the knowledge briefing. That is inferred from the difference, not itemised.

### What the prefix costs

- Carried as cache reads on every call over 7 days: **$1,382 (14.6% of the total)**. That is 48,814 label-handler calls × 57k, 54,947 hand-off calls × 82k, and 8,029 lead-chat calls × 129k.
- It is also re-paid in full at write price on each first call ($530) and on each cache miss (section 4).

### Compactions and handoffs

- **Compactions:** 112 in 7 days. 106 were in hand-off jobs, 5 in label handlers and 1 in a lead chat. Lead chats grow to 400–660k tokens and are almost never compacted.
- **Handoffs:** 12 in `handoffs.json` in total.

## 4. Waste signals

### 4a. Cache re-writes: the largest avoidable cost

A re-write is a call where more than half the prompt was uncached.

| cause | calls | tokens | $ | share of all write/miss $ |
|---|---|---|---|---|
| Re-write with **no idle gap** (< 1 min) | 4,129 | 449 M | **1,799** | 33% |
| Re-write **after idle > 5 min** (cache expired) | 1,131 | 339 M | **1,674** | 31% |
| Normal incremental writes (new tokens) | 110,985 | 435 M | 1,439 | 26% |
| First call (prefix write) | 2,292 | 157 M | 530 | 10% |
| After a 1–5 min gap | 49 | 9 M | 42 | 1% |

**After idle > 5 min.** Lead chats $1,074, user's own Manta chat $372, routines $197.
- Lead chats: 750 of 775 pauses over 5 minutes ended in a full re-write, at about $1.40 each and up to $3 at 600k context. **That is half of all lead-chat cost** ($1,074 of $2,139).
- The user's own Manta chat: $372 of $651 (57%).
- Routines: about 1 re-write per run, mostly runs that wait (sleep) between steps. Daily ronda pulse: $130 of $155 on its 14 Dec run.

**No idle gap.** By provider: Opus $619, Sonnet $352, gpt-6.3-astra $445, gpt-6.2-sol $210, gpt-6.2-astra $169. By kind: hand-offs $1,001, lead chats $417, label handlers $194.

For the 1,083 Anthropic cases, the shape of the cache read shows two patterns:
- **290 full misses** (cache read 0, $327). This shape matches a seat/account move (200 moves in ~2 days) or a restart that changes the system prompt. The store does not record which.
- **793 partial misses** ($643): the first ~62k (tools and system) are still cached, and everything after is re-written. Something changed an earlier message. One candidate is opencode's `compaction.prune: true`, which replaces old tool outputs. Manta's own tool-output trimmer is in shadow mode only (9,434 shadow trims, 0 real), so it is not the cause.
- Only 175 coincide with a synthetic message (a sub-agent result injected) and 90 with an "instructions changed" system notice.

**OpenAI fresh input.** 485M fresh tokens; gpt-6.2-sol is 38% uncached (271M of 708M). This counts against the exhausted Codex quota.

### 4b. Large tool outputs carried in context (24 h sample, 21,246 tool calls)

- Tool outputs totalled **88M characters (~25M tokens)** in 24 h: 70M from shell, 11M from read.
- Carry cost is the output written once and then re-read on every later call in the session: **≈ $419 of $1,590 (26%)**.
  - Shell outputs of 5–20k characters: 3,247 calls, $162.
  - Shell outputs over 20k characters: 771 calls, $121.
  - Reads over 5k characters: 616 calls, $60.
- 222 outputs exceeded 40k characters (10.6M characters together).

### 4c. Repeated reads (24 h)

- 1,384 reads. 237 were the same file and range again in the same session (17%), re-reading 0.76M characters.
- 74 cases of the same file read 3 or more times in a session. This is small: about $5–10 a day.

### 4d. Polling (24 h)

491 calls whose only action was a sleep/wait shell or a status check, costing **$72 (4.5%)**:
- 238 sleep-polls in hand-off jobs ($13);
- 50 in lead chats ($11);
- 26 lead-chat `tracker_read` checks ($23);
- 11 `delegate_list` checks ($7).

### 4e. Re-dispatches and fan-out

- **Tracker label handlers:** 1,115 sessions over 390 items (median 2 sessions per item, max 10).
  - 226 item/label pairs ran more than one round: 255 extra rounds, **$476 (25% of label-handler cost)**.
  - 38 sessions ended in 5 calls or fewer ($4).
  - Only 9 pairs ran at the same time on the same item ($14), so duplicate concurrent work is negligible.
- **Hand-offs:** 220 requests produced 1,102 jobs (median 3 per request, p90 10, max 89).
  - One request, "product-wide token savings", spawned **89 jobs for $556**: 45 dev, 36 tech-lead.
  - "Consolidated conversations" spawned 66 jobs for $363.
- **Fix rounds start fresh sessions rather than resuming**, so reloading old contexts is small. Background sessions resumed after more than 30 minutes 61 times, re-writing about $13.

## 5. Top 20 sessions, 7 days (24% of all cost)

| # | session | kind | project | title | calls | $ | first prompt k | peak ctx k | idle re-write $ | no-gap re-write $ | cache read $ | output $ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | ses_85e62e3d0579 | lead chat | cantina | Pilot1 pause status and ship-line readiness | 402 | 174 | 110 | 552 | 123 | 23 | 23 | 3 |
| 2 | ses_d9feb8d0dffe | own Manta chat | manta | Simplifying agent interaction & conversation UX | 345 | 157 | 106 | 554 | 118 | 15 | 19 | 4 |
| 3 | ses_ffc3bd305f64 | routine | ronda | Daily ronda pulse · 14 Dec | 326 | 155 | 281 | 546 | 130 | 4 | 15 | 3 |
| 4 | ses_5726216cd18c | own Manta chat | manta | Clear expired OpenAI seat & sidebar workspaces | 572 | 148 | 108 | 657 | 83 | 19 | 37 | 6 |
| 5 | ses_818a6033b2a4 | lead chat | cantina | Pilot1 gateway config fix and re-prove deploy | 443 | 147 | 110 | 612 | 96 | 18 | 26 | 4 |
| 6 | ses_bd4ca36eb741 | lead chat | leasebot | Tenanture rent reconciliation: oldest-month-first | 309 | 144 | 120 | 569 | 61 | 61 | 17 | 3 |
| 7 | ses_d9f4e1260ffe | lead chat | ronda | Ronda pricing model strategy | 376 | 135 | 114 | 603 | 79 | 26 | 23 | 4 |
| 8 | ses_567c2f42bbd9 | own Manta chat | manta | MantaUI: coordinator + workers v1 shipping | 376 | 132 | 110 | 660 | 56 | 45 | 24 | 4 |
| 9 | ses_06096238bf22 | lead chat | leasebot | Tenanture rent reconciliation pilot | 414 | 127 | 121 | 597 | 57 | 38 | 27 | 3 |
| 10 | ses_9899869282df | lead chat | envie | Reel moments v3 API deploy window | 411 | 126 | 111 | 571 | 78 | 17 | 24 | 4 |
| 11 | ses_b5f50ed3c29d | lead chat | envie | Deploy batch + reel checks | 519 | 112 | 111 | 657 | 42 | 22 | 39 | 5 |
| 12 | ses_a8754074a349 | lead chat | cantina | GPT stall diagnosis and next steps | 225 | 107 | 256 | 504 | 75 | 15 | 13 | 2 |
| 13 | ses_b1ecf86f8e21 | lead chat | envie | Runner review, capture ready | 474 | 99 | 121 | 606 | 39 | 20 | 32 | 5 |
| 14 | ses_ef44db86267f | routine | ethernal | Ethernal signup funnel by channel | 475 | 96 | 149 | 631 | 31 | 20 | 37 | 5 |
| 15 | ses_eae8ec02c1c3 | lead chat | envie | Checks, dashboard, logo | 371 | 83 | 110 | 601 | 47 | 5 | 26 | 3 |
| 16 | ses_c251d99348b0 | lead chat | envie | Analytics 1 live verified | 405 | 79 | 111 | 549 | 34 | 12 | 27 | 4 |
| 17 | ses_e358ed92a6af | own Manta chat | manta | MantaUI PRs: waiting on 3 tech-lead reviews | 303 | 70 | 107 | 441 | 34 | 16 | 14 | 3 |
| 18 | ses_df14d10e4ffe | lead chat | ethernal | Ethernal security vulnerabilities | 353 | 69 | 201 | 600 | 11 | 23 | 29 | 3 |
| 19 | ses_0af27544bd7a | lead chat | leasebot | Tenanture rent reconciliation pilot | 328 | 68 | 125 | 426 | 16 | 31 | 16 | 3 |
| 20 | ses_8a07f962cdff | lead chat | envie | Reel audio round 2 review pending | 235 | 65 | 122 | 430 | 39 | 11 | 11 | 2 |

**What the top 20 have in common.** All 20 are long-lived Opus lead-type conversations: lead chats, the user's own chat and two routines.
- They start at a 106–281k prefix and grow to 430–660k.
- Output is about 2% of their cost.
- **Cache re-writes after idle pauses are 54% of their cost** ($1,249 of $2,293). The conversation sits idle more than 5 minutes waiting for the user or a background job, then every resumption re-writes 400–600k tokens at $5/M.
- None of them compacted.

## 6. Data gaps

- **Request contents are not stored.** System prompt, tool schemas and instructions are not in the store, so the prefix is measured only as a total and itemised from file sizes.
- **Cache-miss causes are not recorded.** There is no record of seat moves per call, of when prune ran, or of a system-prompt hash. `optimizer-log.json` has no session ids and keeps only about 2 days; `seat-assignments.json` holds only 135 current sessions.
- **Agent trials, tracker triage, knowledge and curator calls are not in the store.** They exist only as ledger lines (tokens and $ per run, no session id or model), and trial sessions are deleted after the trial.
- **OpenAI cost is recorded as $0.** I priced it myself; `voskaai/default` has no price.
- **`delegate-jobs.json` was compacted to 156 jobs**, so classification relies on the request store. 76 "other" sessions were classed as lead chats by directory.
- **Subscription quota per call is not recorded.** Mapping $ to seat % needs `usage-history.json`.
- **Tool-output analysis covers 24 h only** (548 MB of message JSON per day); 7-day figures for 4b–4d are not computed.
