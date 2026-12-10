# Token optimisation plan for Manta's agent harness (2026-12-09)

Author: @tech-lead (design pass). Status: **plan; step 0 (partial) and step 1 are built in draft PR #1876** (see the amendment below). Builds on `docs/audits/unhobbling-2026-12.md` (main, c3137416).
Reviewed against: main at c3137416, OpenCode V2 pinned at 2.0.30 (`scripts/opencode-v2/version.mjs`).

## Amendment (2026-12-09, after step 0)

Step 0's measurement (`docs/audits/token-footprint-2026-12-09.md`, real pinned binary, mock model) contradicts parts of this plan. Where the
sections below disagree with this amendment, **this amendment wins**; figures it supersedes are marked "superseded".

- **Tasks already get a deny-by-default ruleset.** OpenCode 2.0.30 leaves a tool out of the outgoing request when the session's permission rules
  deny it, and every specialist task (Dev, Architect, reviewers) is created with such a ruleset. A Dev task therefore carries **3.1k tokens of Manta
  tools, not 28k**, and its tool list was already scoped before this plan.
- **P1 (per-session tool scoping) saves 7.7k tokens per request for lead chats and plain chats** (≈ -17% of the captured request, ≈ -6.7% of the
  real first request, median 115.3k) **and 0 for tasks**; about 9.4k for an agent's own conversation (not captured separately). The spec's "every
  non-Architect session" and "a Dev job drops ≥ 7k" are superseded.
- **P3 (Code Mode for the long tail) is likewise a lead-chat saving only**, for the same reason: a task's rules already leave those tools out. The
  spec's "≈6k on every session" is superseded.
- **What dominates a Dev task in this repository is the root `AGENTS.md`**: 95.5k of 107.4k captured tokens (≈ 89%; 192.6k real by the ledger's
  median). P2 is the saving that matters for tasks.
- **Step 0 is partial.** Built: the first-request footprint per kind and place (capture and ledger). Not built: per-job cache statistics (requests,
  cache writes after the first, cache share), the cache-bust rate, the per-project split, the extension of `measure-static.mjs`; the capture-versus-
  ledger gap (44k vs 115k for a lead chat) is reported as unexplained. P4 and P7 stay undecided until those numbers exist.
- **Step labels:** PR #1876 builds "steps 0–1 of the spec" (step 0 partial, step 1 = P1). Earlier names for the same work ("step 1" for the report,
  "step 2" for tool scoping) are retired.
- **Acceptance gate for step 1, relaxed (decision of the lead, 2026-12-10):** the routing eval R1–R4 and the Architect propose+trial smoke are
  **not run**. They are replaced by the real-binary end-to-end `scripts/opencode-v2/tool-scope.e2e.mjs` (7/7: tool counts in the outgoing request
  92 with no box answer, 85 lead chat, 89 Architect round, 84 an agent's own conversation, 83 Dev task, 92 on fallback) plus the unit tests
  (`agentsToolSet.test.mjs`, `tool-scope.test.mjs`). Reason: the change is fail-open (any error keeps every tool), the lead keeps `agent_handoff`,
  and the Architect keeps all six of its tools, so the remaining risk is a missing tool, which the end-to-end counts check directly.

## Verdict in one paragraph

The cheapest large savings are not new machinery: **OpenCode V2 already ships the three state-of-the-art mechanisms** (Code Mode with a
token-capped tool catalog, a per-request tool list filtered by permissions or by a plugin hook, and lazily loaded nested `AGENTS.md`), and
Manta opts out of all three today (every plugin tool is registered `codemode:false`, every session gets every tool, and this repo keeps
all its notes in one root `AGENTS.md`). Turning them back on, carefully, takes a Manta-led chat from **44k to 36k captured tokens of fixed prefix per model request (-17%; ≈ -6.7% of the real 115k first request)** (P1, measured), and a
Dev task in this repo from **107k to ≈18k (-83%)** once the root `AGENTS.md` is split (P2; P1 and P3 change nothing for tasks), before any rewording. *The original
figures here (141k → 47k for a Dev task, 45k → 30k for a led chat) are superseded by the amendment above.* A fourth item fixes a cache leak:
blocks Manta adds to the system prompt per reply make the whole conversation re-cache when they change. We do **not** build our own MCP
orchestration layer, we do **not** rewrite requests to use Anthropic's tool search, and we do **not** add context editing on top of the
optimizer's sticky trims (reasons under "Set aside").

## What it costs today (measured, no model call)

`node --experimental-strip-types scripts/audit/unhobbling/measure-static.mjs` on c3137416; tokens = bytes / 4 (repo convention,
`src/server/contextReport.mjs`). Rows marked *unverified* are estimates: they need the step-0 measurement below.

| Surface | Where it applies | ≈ tokens per request | Source |
|---|---|---:|---|
| Manta plugin tool definitions, 80 tools (`codemode:false`) | every session **without a deny-by-default ruleset** (lead and plain chats, an agent's own conversation); a Dev task carries 3,100 of them | 28,253 | measured; scope superseded by the amendment |
| — of which Architect-only (`agent_propose` 16.3 KB, `agent_trial` 9.2 KB, `agent_trial_wait/_read`, `agent_read`, `skills_installed`) | every session; used only by Architect rounds | 7,027 | measured |
| — of which lead-only (`agent_handoff` 3.8 KB, `agent_change` 5.9 KB) | every session; refused outside a led chat | 2,444 | measured |
| — of which long tail with no special rendering (plugin_*, forge_rules_*, webhook_*, schedule_*, peers_*, manta_* app, secrets_*, session_link/unlink, knowledge_*, tracker_*, box_read, routine_update/run/delete/list, stop_page/list_pages, resource_snapshot, plan_render) | every session | ≈8,500 | measured, grouping is mine |
| This repo's `AGENTS.md` (371 KB, 61 sections, 83 lines citing tickets or dates) | every session whose folder is in this repo (Dev tasks, led chats here) | 94,918 | measured; it grew 8k tokens since the audit 2 days ago |
| `GUIDANCE.md` (Manta's part of the global `AGENTS.md`) | every session on every box | 5,555 | measured (21.7 KB; the audit's 39.9 KB figure predates the CTO removal) |
| The user's own sections of the global `AGENTS.md` | every session on this box | unverified, ≈10–15k | read from this job's own prompt; run `wc -c ~/.config/opencode/AGENTS.md` |
| Lead brief | led chats | 3,365 | measured |
| OpenCode base prompt + `anthropic.txt` + built-in tool definitions + Code Mode catalog | every session | unverified, assumed 6–10k | not measurable from the repo |
| Agent compiled prompt (Dev template + research base block + skills index) | agent tasks | unverified, assumed 3–5k | |

So a Dev task in this repo starts each request at **≈141k tokens** (28.3 + 94.9 + 5.6 + ~8 + ~4), a led chat in another project at **≈45k**. *Superseded by the amendment: a Dev task carries 3.1k of Manta tools,
so it is 107.4k captured (192.6k real by the ledger median); a led chat in another folder is 44.0k captured (115.3k real).*

## Cost and scale sheet

*Superseded where marked: the "Per Dev task today" and "After P1–P3" columns used a 141k prefix and a P1/P3 saving on tasks that the measurement disproves. Corrected rows are given in
italics under the table, with the same formulas and prices; the other assumptions are unchanged and still unverified.*

Unit: one Dev task in this repo. Assumption (unverified, step 0 replaces it): 60 model requests per task, one cache write at the start,
reads after; Sonnet 5.5 prices from Anthropic's pricing table fetched 2026-12-09 ($2 / MTok input, $2.50 5-minute write, $0.10 read,
because 5.5 models read cache at 0.05x). On a Claude Max seat these are quota units, not dollars; how cache reads count against Max
windows is **unverified**.

| Resource | Per Dev task today | After P1–P3 | 10x tasks/day | 100x | Limit / price (source, date) | First to bite? |
|---|---|---|---|---|---|---|
| Fixed prefix tokens per request | 141k | ≈47k (+≈10k of area notes loaded once as messages) | same per task | same | — | Context window: Manta's auto-handoff budget is 60% of the window (`handoff/policy.mjs:55`); on a 200k-window model 141k is already over the 120k budget. Which window Dev runs with is unverified |
| Cache write of the prefix (once, more after any >5 min gap) | 141k × $2.50/M = **$0.35** | $0.12 | ×10 | ×100 | Anthropic prompt caching, 2026-12-09 | Each tool run longer than ~5 min (e.g. the 4.5 min ronda verify) expires the cache and pays the write again |
| Cache reads of the prefix (59 requests) | 59 × 141k × $0.10/M = **$0.83** | $0.28 | ×10 | ×100 | same | — |
| **Fixed-prefix cost per task** | **≈$1.18** | **≈$0.40 (-66%)** | $11.80 → $4.00 /day | $118 → $40 /day | | |
| Led chat, per reply with 10 requests | 45k prefix ≈ $0.16 | 30k ≈ $0.11 | | | | |
| Cache bust when a per-reply system block changes, 80k-token conversation | 80k × ($2.50 − $0.10)/M = **$0.19** (Opus 5.5: $0.38) | $0 after P4 | | | | frequency unknown: step 0 counts it |

*Corrected for a Dev task in this repo (superseded rows above): fixed prefix **107k** (captured; 192.6k by the ledger) today and **≈18k after P2 only** (P1 and P3 change nothing for tasks); cache write
107.4k × $2.50/M = $0.27 → $0.045; reads 59 × 107.4k × $0.10/M = $0.63 → $0.11; fixed-prefix cost per task **≈$0.90 → ≈$0.15 (-83%)**; ×10 tasks/day $9.0 → $1.5, ×100 $90 → $15. Led chat in another
folder, per reply with 10 requests: 44.0k captured ≈ $0.15 → 36.3k after P1 ≈ $0.12 (real prefix 115k, so ≈ $0.39 → ≈ $0.37 by the same formula). The context-window row: 107k captured is under the 120k
auto-handoff budget on a 200k window; the ledger's 192.6k is not.*

Levers used, cheapest first: don't send what the session cannot use (P1), send it only when the task touches it (P2), send a short
catalog instead of full definitions (P3), keep the cached prefix stable (P4), then reword (P5–P6).

## Research: what the state of the art is, and what OpenCode 2.0.30 has

Research library entries saved today (both fresh, 0 days old): "Agent harness token reduction techniques …" and "OpenCode V2 context
assembly …". Bookface had nothing more specific than vendor launches.

1. **Deferred tool loading / tool search.** Anthropic API: tools marked `defer_loading` stay out of context until Claude searches; the
   docs report "Tool search typically reduces this by over 85 percent" and recommend it above 10 tools or 10k tokens of definitions;
   selection accuracy degrades past 30–50 loaded tools; deferred tools keep the prompt cache. Claude Code turns it on by default.
   **OpenCode V2 does the same thing its own way:** plugin and MCP tools default to Code Mode, listed in a catalog capped at ~2,000 tokens
   (descriptions cut to 120 characters) with a `search(...)` for the rest. Manta turned this off for all 80 tools
   (`docs/opencode-plugins-v2/manta/index.ts:44-52`) so the renderer sees tool parts by name.
2. **Code Mode / code execution with tools.** Anthropic's single example: 150,000 → 2,000 tokens (98.7%), explicitly not a benchmark;
   secondary sources report an independent check at ~78% fewer input tokens with more output tokens and ~7% more latency (not read at
   source: **unverified**). It needs a sandbox; OpenCode V2 has one (`execute`, a confined interpreter, no filesystem, 8 concurrent calls).
   Nested calls run under the outer `execute` call, so **Manta checks that look for a tool part named after the tool will not find one**
   (`agents.mjs:2667` `verifyInvocation`; the delivery capture in `requests/deliverableCapture.mjs:13`).
3. **Per-role tool scoping.** OpenCode V2 drops a tool from the request when the session's last matching permission rule denies it, and a
   plugin `context` hook may remove tool definitions per request (OpenCode docs and a source walkthrough at commit d759c548aa, 2026-11-14;
   **not yet checked on 2.0.30**). Manta's lead chats run as the default `build` agent (`agentsLeadScope.test.mjs:140`), so per-agent
   permission rules cannot tell a led chat from a plain one; the server's own session classification can.
4. **Prompt caching.** Hierarchy tools → system → messages; "Changes at each level invalidate that level and all subsequent levels."
   5-minute writes 1.25x, 1-hour writes 2x, reads 0.1x (0.05x on Opus 5.5 / Sonnet 5.5). On 5.x models an instruction appended as a
   mid-conversation system message does not invalidate the cache. OpenCode V2 already orders its instruction sources most-shared first and
   sends a changed source as an appended system message, leaving the baseline (and the cache) intact. **Manta's plugin bypasses that:** the
   lead brief, the tracker notes and the running-work block are pushed into `event.system` (`manta/lib/lead.ts:172-176`), and the notes and
   running work change between replies.
5. **Trimming tool results.** Already done: the optimizer's sticky per-model trims (AGENTS.md "Manta Optimizer") plus OpenCode's own bound
   (2,000 lines / 50 KiB per result, configurable with `tool_output`). Anthropic's server-side `clear_tool_uses` exists but invalidates the
   cache each time it fires and overlaps the sticky trims.
6. **Compaction and handoff.** Already done: Manta's auto-handoff at 60% of the window, idle compaction in the optimizer, OpenCode's own
   compaction (window − max(15%, 16k), keeps the newest 15k). Anthropic calls server-side compaction the primary strategy. Nothing to add
   now; P2 and P1 move the handoff point later by shrinking the fixed prefix.
7. **Splitting instruction files.** Claude Code: under 200 lines per file, subdirectory files and path-scoped rules load on demand,
   `@imports` do not save context. **OpenCode V2 loads a nested `AGENTS.md` as a message the first time the agent reads a file in that
   directory** (already relied on: this repo's note on why `docs/opencode-tools/GUIDANCE.md` is not named `AGENTS.md`).

## Options ranked

Saving = tokens off every request in the sessions it applies to. Effort: S ≤ 1 day, M ≤ 3 days. Quality risk is what the eval must rule out.

| # | Change | Saving per request | Applies to | Effort | Quality risk | Decision |
|---|---|---:|---|---|---|---|
| P1 | Per-session tool scoping in the plugin hook: Architect-only tools only in Architect rounds; `agent_handoff`/`agent_change` only in led chats; `agent_start_task` only in an agent's own conversation | 7.7k (lead and plain chats), ≈9.4k (own conversation), **0 for tasks** (amended) | lead chats, plain chats, an agent's own conversation | S | low: those sessions are refused the tools today anyway | **built (PR #1876)** |
| P2 | Split this repo's `AGENTS.md` into a ≤ 25 KB root plus per-area `AGENTS.md` files in the directories they describe | ≈80k (root 95k → ≤ 6k; areas load once, as messages, only when touched) | every session in this repo; **the saving that matters for tasks** (≈ 89% of a Dev task here, amended) | M (doc work) | medium: a rule the task needs may not load. Eval + a rule-recall check | **build, user approves (authoritative doc)** |
| P3 | Code Mode for the long tail (≈34 KB of tools without special rendering or call verification) | ≈6k net (8.5k out, catalog is already paid); **lead and plain chats only** (amended) | lead chats, plain chats, an agent's own conversation | M | medium: one extra step to reach a rare tool; risk of a broken tool that keys on its name | **build after a 2.0.30 spike** |
| P4 | Move per-reply blocks (tracker notes, running work) out of `event.system` into OpenCode instruction entries / appended system messages | 0 per request; removes a full-conversation cache rewrite each time a block changes | led chats | M | low | **spike, then build if the bust rate is real** |
| P5 | Trim the largest tool descriptions that stay direct (`delegate` 5.5 KB repeats the routing table also in GUIDANCE; `agent_handoff` 3.8 KB; `agent_propose` 16 KB, Architect-only after P1) | ≈1.5–2k | every session | S | low–medium | after P1–P3 |
| P6 | Shorter global guidance (audit F-03) | ≈1.4k | every session, every box | S | research score dropped in the audit eval | **held: wait for the S2 re-run** |
| P7 | 1-hour cache TTL for background jobs whose requests are more than 5 minutes apart | rewrites avoided; 2x write instead of repeated 1.25x | long jobs | S | none | measure first (step 0); build only if > 1 rewrite per job on average |

## Set aside

- **Our own MCP orchestration layer.** OpenCode V2 already is one (Code Mode, search, sandbox); a second layer adds a process and a
  failure mode for no measured gain. Revisit only if P3's spike shows Code Mode cannot carry Manta tools.
- **Rewriting requests in `manta-claude-max` to add Anthropic's `defer_loading` + tool search.** The response then carries
  `server_tool_use` / `tool_search_tool_result` blocks that OpenCode's provider layer would have to store and send back unchanged;
  **unverified** that 2.0.30 does, and it would only work on Anthropic models. Code Mode is provider-neutral.
- **Server-side context editing** (`clear_tool_uses`). Overlaps the optimizer's sticky trims, breaks the cache each time it fires, and
  auto-handoff already bounds long sessions. Revisit if step 0 shows tool results, not the fixed prefix, dominate long Dev tasks.
- **Lower `tool_output` bound.** Only after step 0 shows how often results approach 50 KiB.

## Walk-through of one real request after P1–P3

A Dev task starts in a worktree of this repo. OpenCode sends: base prompt, the ≤ 2k Code Mode catalog, global `AGENTS.md`, the 6k root
`AGENTS.md`, Dev's compiled prompt, and only the tools Dev sessions keep (3.1k; already so today, amended). The task reads `src/server/delegate.mjs`;
OpenCode appends `src/server/AGENTS.md`'s delegation notes as one message (cache-friendly: appended, not inserted). It needs
`schedule_create` (now in Code Mode): it calls `execute` with `await tools.manta.schedule_create(...)`; if the signature is not in the
catalog it first returns `search("schedule")` — one extra step. **Failure:** if the plugin's tool-set answer cannot be fetched, the hook
must fail open to today's full tool list (never to a reduced one), so a server hiccup costs tokens, not a broken session. **Double run:**
the answer is cached per session and only changes when the session's classification changes (a live job ends), which costs one cache
write, once. **Two users:** per-box, nothing shared.

## Build order (PR-sized)

Every PR: targeted tests locally, full check once at the end on a Freestyle VM (`fs-run.sh` / `ronda-verify.sh` equivalents for this repo);
heavy evals on a Freestyle VM with `voskaai/default` judging on the box (it is GLM, a different family from the Claude task model). No
user-facing control is added anywhere.

### Step 0 — Measure the real footprint (S, no behaviour change)
- A read-only script `scripts/audit/tokens/footprint.mjs` over the opencode message ledger (through `resolveDbPath()` and the bounded
  readers in `dbTasks.mjs`, never the main thread, never the live DB path directly): for sessions of the last 7 days, the **first
  request's** `input + cache.read + cache.write`, per kind (led chat, plain chat, job by agent, Architect round, routine run) and per
  project; per job: requests, cache writes after the first (expiries), share of input from cache.
- Extend `measure-static.mjs`: per-kind tool totals (the CTO regex there now matches nothing; replace it with the P1 kind map), and the
  root vs area `AGENTS.md` split.
- **Accept:** a committed report `docs/audits/token-footprint-<date>.md` with the before numbers; static and live first-request numbers
  agree within 15% or the gap is explained (that gap is the OpenCode base prompt and built-ins, unmeasured today).

### Step 1 — P1 per-session tool scoping (S)
- The plugin's `context` hook asks the box once per session for the tool set (`GET /api/agents/tool-set?sessionID=`, cached like the lead
  brief, same fail-open rule: on any error keep the full list) and removes the rest from the request's tool definitions.
- The server decides from facts it already has: Architect round (job record / agent key) → keep Architect tools; `classify` = led → keep
  lead tools; own conversation (`ownChat`) → keep `agent_start_task`. Everything else drops those groups. The groups are one exported
  table next to the tool definitions, with a test that every tool name in it exists.
- **Must not change:** what Architect rounds, led chats and agent conversations can call; the refusals the server already gives.
- **Accept (amended):** the real-binary end-to-end (`tool-scope.e2e.mjs`, 7/7) and the unit tests replace the routing eval R1–R4 and the Architect smoke (not run; see the
  amendment for why); a plugin test proves fail-open. *"A Dev job's first request drops ≥ 7k tokens" is **not applicable**: a task's deny-by-default ruleset already removes
  those tools, so its first request cannot drop. The lead-chat capture drops 7.7k.*

### Step 2 — P4 spike, then build (S spike + M build)
- Spike on the pinned binary (sandbox harness `scripts/opencode-v2/sandbox.mjs`): does 2.0.30 expose instruction entries over the API, and
  does a changed entry arrive as an appended system message with the cache read intact (compare `cache.read` across two requests)?
- If yes: tracker notes and running work move there; the lead brief stays in `system` (stable per chat).
- **Accept:** in a scripted led chat, a notes change costs no cache write beyond the new message (ledger), and the lead-plugin tests keep
  passing. If no: write down the bust rate from step 0 and stop unless it exceeds one bust per five replies.

### Step 3 — P3 Code Mode for the long tail (spike S + build M)
- Spike: on 2.0.30, register one Manta tool with `codemode:true`; confirm the model reaches it through `execute`, that the plugin's
  `execute` wrapper still gets the session/message ids, and what the transcript shows.
- Build: a per-tool `codemode` flag in `tools/index.ts` from an explicit allow-list. A tool may move only if (a) no renderer or server
  code keys on its tool-part name (today: `todo_write`, `send_file`, `serve_page`, `media_*`, `delegate*`, `handoff`, `notify`,
  `routine_create`, `agent_start_task`, `research_library_save`, `request_context` key on names), (b) its route does not verify
  the live call by tool-part name (`agent_*`, `request_*` and anything through `verifyInvocation` stay direct), (c) it is rare (step 0
  gives call counts). A test pins the list against both rules.
- **Accept:** a new eval kind "tool reach" (5 prompts that need a moved tool: list webhooks, save a plugin, read a tracker item, …)
  passes 5/5 in 3 repeats; tool-definition tokens drop ≥ 5k net in step 0's script (lead and plain chats; a task's tools are already 3.1k).

### Step 4 — P2 split this repo's AGENTS.md (M) — needs the user's go-ahead
- Root (≤ 25 KB): what the product is, the pipeline, build/test commands, the Freestyle rule, the non-negotiable invariants (never stub a
  control, no unapproved controls, request tracking records facts, state files through `statePath()`, the 500-body contract, upgrades
  are automatic, release by tag) and **a map: area → file**.
- Area notes move, unchanged in substance, to an `AGENTS.md` in the directory they describe (`src/server/requests/`,
  `src/server/handoff/`, `src/renderer/explorer/`, `scripts/release/`, `mobile/native/` already exists, …). History narratives ("Origin",
  dated incidents, ticket numbers) go to `docs/history/` and are not loaded. Where a directory is too broad to host a note
  (`src/server/`), the root map names the file to read.
- **Must not change:** any rule's meaning. A script lists every heading of the old file and where it went; nothing is lost silently.
- **Accept:** coding eval C1–C4 (3 repeats, the audit's adopt rule: cost lower or within noise, score and pass rate not lower) plus a
  new "rule recall" kind: 5 tasks whose right answer depends on a moved rule (new state file → `statePath()`; new DB test → `*.db.test.ts`;
  a new opencode one-shot on Anthropic → hidden session; a class-1 500 body; a release tag pushed alone) pass 5/5.

### Step 5 — P5 tool description trims (S)
- After P1/P3, trim the direct tools still over 2 KB; the routing table lives once (the lead brief), not in `delegate`.
- **Accept:** routing R1–R4 and coding C1–C4 not lower; bytes measured by `measure-static.mjs`.

### Step 6 — P6/P7 (S each), gated
- P6 global guidance: only if the S2 re-run the lead is running clears the research regression.
- P7: only if step 0 shows more than one cache write per job after the first on average.

## Agent-instruction changes (through @architect, not planned as code)

1. **Manta lead `agent.md`**: the revised body measured with F-04 (`scripts/audit/unhobbling/variants/manta-agent.revised.md`); the user
   said yes on 2026-12-09. Re-run routing R1–R4 with it.
2. **Architect template and skills** (agent.md 16.8 KB, skills 28.6 KB): audit F-07, goal + completion criteria instead of a numbered
   process. Only Architect sessions pay for it.
3. **Research base block** (`src/server/researchBlock.mjs`, compiled into every agent's prompt): `SEARCH_FIRST` and
   `RESEARCH_GUIDANCE` say the library rule twice (audit F-14). It is server code but it is every agent's instructions: wording by
   @architect, code by @dev, research eval S1–S2.
4. Tool scoping (P1) does not change any agent's permissions file: it is enforced per request in the plugin, so no agent block changes.

## Decisions for the user (recommendation first)

1. **Split this repo's `AGENTS.md` (P2)** into a short root plus per-area files that load when a task touches that area. Recommended: it is
   the saving that matters for tasks (the root file is ≈ 89% of a Dev task's request in this repo, ≈80k tokens per request in every session working on Manta) and the file is the
   project's authoritative doc, so it needs your go-ahead.
2. **Code Mode for rarely used Manta tools (P3).** A lead-chat saving only (tasks already have those tools removed by their rules). Recommended after the spike if the ≈6k off
   every lead and plain chat request is worth one extra step to reach a rare tool.
3. Accept that `voskaai/default` (GLM) judges every eval here, as in the audit.

## Unverified

- OpenCode 2.0.30 behaviour for: hook-based tool removal, instruction entries over the API, Code Mode with plugin tools (the sources read
  are the V2 docs and a source walkthrough at commit d759c548aa; the spikes in steps 2–3 settle it).
- The size of OpenCode's base prompt and built-in tools, and of the user's own global `AGENTS.md` sections (step 0).
- Requests per Dev task (assumed 60) and the model window Dev tasks run with (decides whether 141k is over the auto-handoff budget).
- How Claude Max quota counts cache reads.
- The independent Code Mode benchmark figures (secondary sources only).
