# Token optimisation plan for Manta's agent harness (2026-12-09)

Author: @tech-lead (design pass). Status: **plan, nothing built**. Builds on `docs/audits/unhobbling-2026-12.md` (main, c3137416).
Reviewed against: main at c3137416, OpenCode V2 pinned at 2.0.30 (`scripts/opencode-v2/version.mjs`).

## Verdict in one paragraph

The cheapest large savings are not new machinery: **OpenCode V2 already ships the three state-of-the-art mechanisms** (Code Mode with a
token-capped tool catalog, a per-request tool list filtered by permissions or by a plugin hook, and lazily loaded nested `AGENTS.md`), and
Manta opts out of all three today (every plugin tool is registered `codemode:false`, every session gets every tool, and this repo keeps
all its notes in one root `AGENTS.md`). Turning them back on, carefully, takes a Dev task in this repo from **~141k to ~47k tokens of fixed
prefix per model request (-67%)** and a Manta-led chat from **~45k to ~30k (-33%)**, before any rewording. A fourth item fixes a cache leak:
blocks Manta adds to the system prompt per reply make the whole conversation re-cache when they change. We do **not** build our own MCP
orchestration layer, we do **not** rewrite requests to use Anthropic's tool search, and we do **not** add context editing on top of the
optimizer's sticky trims (reasons under "Set aside").

## What it costs today (measured, no model call)

`node --experimental-strip-types scripts/audit/unhobbling/measure-static.mjs` on c3137416; tokens = bytes / 4 (repo convention,
`src/server/contextReport.mjs`). Rows marked *unverified* are estimates: they need the step-0 measurement below.

| Surface | Where it applies | ≈ tokens per request | Source |
|---|---|---:|---|
| Manta plugin tool definitions, 80 tools (`codemode:false`) | every session | 28,253 | measured |
| — of which Architect-only (`agent_propose` 16.3 KB, `agent_trial` 9.2 KB, `agent_trial_wait/_read`, `agent_read`, `skills_installed`) | every session; used only by Architect rounds | 7,027 | measured |
| — of which lead-only (`agent_handoff` 3.8 KB, `agent_change` 5.9 KB) | every session; refused outside a led chat | 2,444 | measured |
| — of which long tail with no special rendering (plugin_*, forge_rules_*, webhook_*, schedule_*, peers_*, manta_* app, secrets_*, session_link/unlink, knowledge_*, tracker_*, box_read, routine_update/run/delete/list, stop_page/list_pages, resource_snapshot, plan_render) | every session | ≈8,500 | measured, grouping is mine |
| This repo's `AGENTS.md` (371 KB, 61 sections, 83 lines citing tickets or dates) | every session whose folder is in this repo (Dev tasks, led chats here) | 94,918 | measured; it grew 8k tokens since the audit 2 days ago |
| `GUIDANCE.md` (Manta's part of the global `AGENTS.md`) | every session on every box | 5,555 | measured (21.7 KB; the audit's 39.9 KB figure predates the CTO removal) |
| The user's own sections of the global `AGENTS.md` | every session on this box | unverified, ≈10–15k | read from this job's own prompt; run `wc -c ~/.config/opencode/AGENTS.md` |
| Lead brief | led chats | 3,365 | measured |
| OpenCode base prompt + `anthropic.txt` + built-in tool definitions + Code Mode catalog | every session | unverified, assumed 6–10k | not measurable from the repo |
| Agent compiled prompt (Dev template + research base block + skills index) | agent tasks | unverified, assumed 3–5k | |

So a Dev task in this repo starts each request at **≈141k tokens** (28.3 + 94.9 + 5.6 + ~8 + ~4), a led chat in another project at **≈45k**.

## Cost and scale sheet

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
| P1 | Per-session tool scoping in the plugin hook: Architect-only tools only in Architect rounds; `agent_handoff`/`agent_change` only in led chats; `agent_start_task` only in an agent's own conversation | 7.0k–9.5k | every non-Architect session | S | low: those sessions are refused the tools today anyway | **build first** |
| P2 | Split this repo's `AGENTS.md` into a ≤ 25 KB root plus per-area `AGENTS.md` files in the directories they describe | ≈80k (root 95k → ≤ 6k; areas load once, as messages, only when touched) | every session in this repo | M (doc work) | medium: a rule the task needs may not load. Eval + a rule-recall check | **build, user approves (authoritative doc)** |
| P3 | Code Mode for the long tail (≈34 KB of tools without special rendering or call verification) | ≈6k net (8.5k out, catalog is already paid) | every session | M | medium: one extra step to reach a rare tool; risk of a broken tool that keys on its name | **build after a 2.0.30 spike** |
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
`AGENTS.md`, Dev's compiled prompt, and only the tools Dev sessions keep (≈13k instead of 28k). The task reads `src/server/delegate.mjs`;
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
- **Accept:** routing eval R1–R4 and an Architect smoke (propose + trial on a fixture) unchanged; a Dev job's first request drops ≥ 7k
  tokens in step 0's script; a plugin test proves fail-open.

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
  passes 5/5 in 3 repeats; tool-definition tokens drop ≥ 5k net in step 0's script.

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
   the largest single saving (≈80k tokens per request in every session working on Manta) and the file is the project's authoritative
   doc, so it needs your go-ahead.
2. **Code Mode for rarely used Manta tools (P3).** Recommended after the spike: a rare tool then costs one extra step, in exchange for
   ≈6k tokens off every request.
3. Accept that `voskaai/default` (GLM) judges every eval here, as in the audit.

## Unverified

- OpenCode 2.0.30 behaviour for: hook-based tool removal, instruction entries over the API, Code Mode with plugin tools (the sources read
  are the V2 docs and a source walkthrough at commit d759c548aa; the spikes in steps 2–3 settle it).
- The size of OpenCode's base prompt and built-in tools, and of the user's own global `AGENTS.md` sections (step 0).
- Requests per Dev task (assumed 60) and the model window Dev tasks run with (decides whether 141k is over the auto-handoff budget).
- How Claude Max quota counts cache reads.
- The independent Code Mode benchmark figures (secondary sources only).

---

# Runtime flows (added 2026-12-10, @tech-lead)

The part above sized what every request *starts* with. This part measures what happens *between* requests on the live box: cache
lifetimes, what breaks the cached prefix, what job results and tool outputs cost once they are in a conversation, and how OpenAI
models are billed. Reviewed against main at 0c8ece82 (after the AGENTS.md split, #1877).

## How it was measured

- `scripts/audit/tokens/runtime-scan.mjs` reads the OpenCode V2 store **read-only** (1-hour windows on the time index, throwaway
  process): one row per model request (input, cache read, cache write, output, cost, timing, model), every tool result (text size;
  attachments counted apart), every job result, instruction update and compaction. `scripts/audit/tokens/runtime-report.mjs` prints
  every table below from that file. Window: 7 days to 2026-12-10, 59,698 model requests, 1,144 sessions.
- Prices: the store records each request's cost; a least-squares fit reproduces Anthropic's list prices exactly ($ per MTok, input /
  cache read / 5-minute write / output): Opus 5.5 4 / 0.20 / 5 / 20, Sonnet 5.5 2 / 0.10 / 2.50 / 10, Opus 4.8 5 / 0.50 / 6.25 / 25.
  Writes are 1.25x input, i.e. **every Anthropic request on this box uses the 5-minute cache**. A 1-hour write is 2x input
  (research library: "Agent runtime token savings …", 0 days old; "Agent harness token reduction techniques …", 1 day old).
- OpenAI requests run on a ChatGPT plan here (cost recorded as $0): their numbers are tokens (plan quota), not dollars.
- "Lost cache" = a request that read less than half of the previous request's prompt, same session and model. "Where it broke":
  *whole prefix* (read 0: tools or the top of the system prompt changed, a different account, or plain expiry), *after system* (read
  stopped exactly where the session's system prompt ends: a system block changed, or only the shared tools + system were still warm).
- This is one heavy box (≈$550/day of Anthropic list-price spend, $489 of it input side). Savings are given in $/day **here** and as
  a **percentage**, which is what carries to other users with the same session mix.

## What it costs today (Anthropic, input side, $/day)

| Session kind | Requests / 7 d | Input-side $/day | Note |
|---|---:|---:|---|
| Chats (incl. Manta-led, agent conversations) | 7,213 | 235.7 | median prompt ≈ 290k tokens (Opus 5.5, 1M window, handoff budget 600k) |
| Background jobs | 23,533 | 176.6 | |
| Routine runs | 4,806 | 70.8 | |
| Subagents | 779 | 6.0 | |

## Findings

**F1 — Cold cache after a pause is the largest runtime cost: $116/day (24% of input spend).** Anthropic's 5-minute cache is a hard
cliff: of 771 requests that came 5–60 minutes after the previous one, 753 rewrote the whole conversation (hits: 18). In chats:
346 cold restarts after a user message ($67/day) and **277 after a background job result woke the chat ($49/day)**: a job result
lands, the lead chat (≈260k tokens) is written again at 1.25x for a few hundred tokens of new content, about $1.30 each on Opus.
Simulation over the same 7 days (same requests, a 1-hour lifetime where a pause was 5–60 min; 1-hour writes priced 2x):

| 1-hour cache applied to | Chats | Jobs | Routines | All Anthropic input |
|---|---:|---:|---:|---:|
| nothing (today) | 235.7 | 176.6 | 70.8 | **489.2** |
| conversations only | **154.1 (-35%)** | 176.6 | 70.8 | **407.5 (-17%)** |
| conversations + routines | 154.1 | 176.6 | 74.3 (+5%) | 411.0 |
| everything | 154.1 | 215.4 (+22%) | 74.3 | 451.0 |

Jobs and routines make requests seconds apart, so the 2x write only costs them. This is the same split Claude Code ships by default
(main conversation 1 hour on a subscription, subagents 5 minutes). Within the 5-minute window, a new reply keeps its cache 95% of the
time (537 replies after a user message: 29 lost; 403 after a job result: 13 lost), so the per-reply lead blocks are not what makes
wake-ups cold: expiry is. Batching job-result wake-ups is not needed once the cache lasts an hour, and would delay what the user sees.

**F2 — The cached prefix also breaks with nothing in between: $49/day (10%).** 414 requests within one minute of the previous one,
mid-reply, lost the cache: chats $29/day, jobs $15, routines $5. Two shapes:
- *After system* (255): every one of them breaks exactly at the end of the session's system prompt, so a system block changed between
  two requests of the same reply. The blocks Manta adds there are fetched per request with short timeouts and are added late when a
  fetch fails: the lead brief (1.5 s timeout: nothing appended, asked again next request), the tracker notes and running work
  (a failed ask adds nothing and is retried 10 s later, so the block appears in the middle of the reply), the one-turn autonomy
  fallback, and the knowledge briefing (a transport failure is retried on the next request). The box's own measurements put
  manta-server's p90 for a trivial request at 1.3–3.5 s under load (AGENTS.md, 2026-12-03), above those timeouts. HYPOTHESIS for the
  exact block; the fix below holds for all of them.
- *Whole prefix* (159, 61 of them within 2 minutes of another session's loss): tools or the first system block changed, or the
  request went to another account (seat routing). HYPOTHESIS: an MCP server reconnecting, a config reload, a seat move. Unattributable
  from the store: needs the request fingerprint below.

**F3 — GPT-6.2 models pay full price for the whole system prompt on every request.** OpenAI's caching guide: "models starting with
GPT-6.2 append top-level instructions after input and bill those tokens at the uncached input rate, even on a cache hit" (research
library entry "OpenAI prompt caching on GPT-5.6+ and GPT-6.2 …", saved today). Measured: uncached input per request, median —
gpt-6-sol 318 tokens, gpt-6.1-sol 373, **gpt-6.2-sol 31,347, gpt-6.2-astra 35,240**, flat across a session (a 6.2 session: 42–46k
uncached on every request while its cached part grows). 8,438 GPT-6.2 requests/week carried 402M uncached tokens vs 593M cached.
Moving the instructions to the first developer message of `input` makes them cacheable: input cost of those requests drops by
≈**87%** at list prices (402M×1 + 593M×0.05 → ≈995M×0.05 + ~1k/request uncached). On a ChatGPT plan that is plan quota; on an
API key it is money (GPT-6.2 list price not checked: unverified).

**F4 — A job's first request reuses almost nothing.** Median first request of a job reads 8k tokens from cache and writes 55k; chats
and routines read 58–62k (their prefix is shared across sessions). Jobs of the same agent should share tools + base prompt + agent
prompt; something early in the prefix differs per job (HYPOTHESIS: the environment block with the worktree path and date sits before
the instructions, or per-job tool lists). 493 jobs/week × ≈47k avoidable write ≈ 23M tokens ≈ $8–16/day. Needs the fingerprint.

**F5 — Job results are small; their wake-up is not.** 799 job results reached chats in 7 days: median 3.4 KB (≈850 tokens), largest
11 KB, 0.7M tokens in total. Written once and then read by ≈112 later requests each, they cost **$2.7/day** (≈1% of chat input).
The server lines (branch, worktree, milestones, actions done without asking) are a few hundred characters of that. A compact result
plus a pointer would save ≈$1.5/day and add a tool call whenever the lead needs a detail. **Not worth building now**; the money is in
F1 (the cold wake-up).

**F6 — Tool output is dominated by agents printing files through the shell.** Text tool output, 7 days: shell 40M tokens (42k calls),
read 9M, research_fetch 3M, websearch/library/grep ≈1M each. Within shell: `sed`/`cat`/`head` of files 15M (avg 7.3 KB), `git
diff/log/show` 6M, search/list 6M, tests 1.7M. ANSI codes 0.3%, repeated lines 1.9%: there is nothing to strip mechanically. Carry cost
(written once, read by later requests) ≈$35/day for shell output. OpenCode's own 2,000-line / 50 KiB bound holds (234 truncated
results; 363 over 50 KB in total). The box's own trimming counterfactual (the optimizer, off here) puts the value of masking old
outputs at **$1–12/day**: with reads at 0.05x, re-caching after a trim eats most of the gain. The lever is behaviour: read files with
`read` and line ranges instead of printing them, and cap long command output with `tail`/`grep`. That is agent instructions
(@architect), not code. Image reads (568) are billed by pixels, not by base64 size, and are not a cost driver.

**F7 — Long chats.** 3,183 chat requests/week ran above 300k tokens of context and cost $151/day of the $236. The handoff budget is 60%
of the model's window (600k on a 1M model) and the default mode only suggests. A cost-aware cap (e.g. suggest at min(60% of window,
300k)) would cut that part roughly in half after handoff overheads: **estimate $15–35/day, unverified** (inputs: 180k fewer tokens
read per affected request at $0.20/M, minus one summary and one 120k first write per extra handoff, extra handoffs assumed ≈30/week).
It changes how often the existing handoff suggestion appears: a product decision, below.

**Also checked, nothing to do:** compactions (59/week; the first request after one rewrites by design); instruction updates (387/week,
nearly all small diffs; the 16 full-file copies were the old 380 KB AGENTS.md and are fixed by #1877); retries ("previous response was
interrupted": 12/week); routine runs (cost is the routines' own work; the 1-hour cache does not pay for them, see F1); OpenAI
gpt-6 / 6.1 caching (99% cached).

**Interaction with steps 1 and 3 above (tool scoping, Code Mode):** the tool list must be **fixed for a session's whole life**. A tool set
that changes mid-session (a classification that flips when a job ends, a tool moved in or out of Code Mode) is a *whole-prefix* loss on
every conversation it touches (F2). Keep that as an acceptance check on #1876.

## Options ranked (runtime)

| # | Change | Saving here | Share | Applies to | Effort | Risk | How we measure |
|---|---|---:|---:|---|---|---|---|
| R1 | 1-hour Anthropic cache for conversations (chats, agent conversations); 5 minutes for jobs, routines, subagents | **$82/day** | -35% chat input, -17% all Anthropic input | every Anthropic user who pauses 5–60 min | S–M | low: worse only for a user whose chats never pause; Claude Code's default | report §2 (5–60 min losses in chats → near 0) and §3; cost per chat request |
| R2 | GPT-6.2: send the system prompt as the first developer message, not top-level `instructions` | ≈**320M tokens/week** of plan quota | -87% input cost on GPT-6.2 requests | every GPT-6.2 user (ChatGPT plan or API key) | S + spike | medium: the ChatGPT Codex endpoint may insist on its `instructions` | report §5: uncached per request p50 31k → < 2k |
| R3 | Keep Manta's system blocks byte-stable within a reply, plus a per-request fingerprint log | **≈$49/day** (the rest attributed by the log) | -10% Anthropic input | every user | S | low | report §2 "<1m, nothing between" → near 0; fingerprint log names the changed block |
| R4 | Job prefixes shareable across jobs of the same agent (order the volatile environment last) | $8–16/day | -5–9% job input | every user who runs jobs | M, after R3's log | low–medium | report §4: job first-request read p50 8k → ≥ 50k |
| R5 | Agents read files with `read` + ranges, cap long command output (instructions) | ≈$9/day (assumes a quarter of file printing goes) | ≈-25% shell output | every user | S (@architect) | low; eval C1–C4 | report §6 shell tokens; coding eval unchanged |
| R6 | Cost-aware handoff suggestion for chats (min(60% window, 300k)) | $15–35/day, unverified | | Opus/large-window chats | S | medium: more handoffs | report §1 chat $/day; handoff count |
| R7 | Compact job results with a pointer | ≈$1.5/day | <1% | | S | low | §6 job result row | 
| R8 | Optimizer trims on by default | $1–12/day (box's own counterfactual) | | | S | medium (quality) | optimizer counterfactual |

Build R1, R2, R3 now; R4 after R3's log names the per-job difference; R5 through @architect; R6 is a decision; R7 and R8 not now.

## Decisions for the user (runtime)

1. **R1 changes what the existing "prompt cache" setting means when left at its default.** Recommended: a box with the setting never
   touched gets "conversations 1 hour, background work 5 minutes"; a user who explicitly picked 5 minutes or 1 hour keeps exactly that
   everywhere. No new control; the setting's help text says what the default does. The 1-hour writes cost more per write, so on a plan
   the first message of a conversation uses slightly more quota, and every reply within the hour uses much less.
2. **R6:** suggest a handoff earlier in very long chats (300k instead of 600k on 1M-window models). Recommended only after R1 ships and
   is measured: R1 already removes most of the cost of a long chat's pauses.
3. R5 is an agent-instruction change: @architect, with the coding eval.

## @dev briefs (runtime)

Each brief is self-contained. Common rules for all: no user-facing control or workflow step (per AGENTS.md); heavy checks on a
Freestyle VM (`~/.local/bin/fs-run.sh`), targeted tests while iterating, the full check once at the end; read-only on the live box;
never print secrets; commit to your branch, no PR merge. When the branch is back, send it to @tech-lead for owner review.

### Brief R3 — stable system blocks within a reply + request fingerprint (build first: it is also R1's and R4's measurement)

**Goal.** No Manta-added system block may appear, disappear or change between two model requests of the same reply, and every
Anthropic/OpenAI request leaves a content-free fingerprint so a cache loss can be attributed.

**Context.** 414 requests/week on the maintainer's box lost the prompt cache mid-reply (≈$49/day at list prices); 255 broke exactly at
the end of the system prompt. Manta's plugin adds per-request blocks with short timeouts and adds them late after a failed fetch:
`docs/opencode-plugins-v2/manta/lib/lead.ts` (lead brief: 1.5 s, null → nothing appended and asked again; tracker notes and running work:
a failed ask adds "" and is retried after `NOTES_FAIL_TTL_MS`; the one-turn `AUTONOMY_FALLBACK`), `manta/lib/briefing.ts` (a transport
failure "try again on the next request"). See spec `docs/specs/token-optimisation.md` §"Runtime flows" F2.

**Change.**
1. Decide each block **once per reply** (a reply = the user-turn count the plugin already computes) and reuse that decision for every
   request of the reply, success or failure. On a failed fetch: reuse the last text this session had (stale but byte-identical), else
   nothing for the whole reply. Never add a block on request N+1 of a reply that request N did not have.
2. The autonomy fallback: same rule (decided at the first request of the reply, kept for the reply).
3. Lead brief, first request of a new chat: prefetch on `session.created` (as `briefing.ts` does) so the first request already has it.
4. Knowledge briefing: a failed fetch counts as "missed for this start" (as a timeout already does), not "retry next request".
5. Fingerprint: in `manta-claude-max` (it sees the final body), append one JSON line per request to a bounded file under the state dir
   (through `statePath()` on the server side, or the plugin's equivalent; rotate at ~20 MB, keep one old file): time, sessionID,
   provider, model, seat id (or "live"), a short hash of the tools array, a short hash per system block, the message count, the cache
   ttl(s) sent, and — compared with the previous request of the same session — the first section that differs (`tools`,
   `system[i]`, `messages`, `model`, `seat`). **No content, no secrets, no ids of accounts beyond the seat id.**
6. Extend `scripts/audit/tokens/runtime-report.mjs` with a section that joins the fingerprint log to the store's cache losses by
   session + time and counts losses per "first differing section".

**Must not change.** What any block says; the lead brief's caching and its `cache:false` rule; the fail-open behaviour (a plugin bug
degrades to "no block", never a broken turn); request bodies.

**Tests.** Unit tests in the plugin: a failed notes/work/brief fetch mid-reply does not add the block on the next request of the same
reply; a new reply asks again; a stale text is reused byte-identical; the fingerprint marks the first differing section and contains no
message text (assert on a body with a known secret-looking string).

**Accept.** Plugin tests green; full check once on a Freestyle VM. After merge + release, the lead runs on the box:
`node scripts/audit/tokens/runtime-scan.mjs --days 3 --out /tmp/x.json && node scripts/audit/tokens/runtime-report.mjs /tmp/x.json`
— section 2's "<1m | … | nothing between | after system" rows near zero (today 106 chat + 80 job + 12 routine per week), and the new
section names the section behind every remaining loss.

### Brief R1 — 1-hour Anthropic cache for conversations, 5 minutes for background work

**Goal.** Requests of interactive conversations (a chat, Manta-led or not, and an agent's own conversation) ask Anthropic for the
1-hour cache; background jobs, subagents, routine runs and internal one-shots keep the 5-minute cache.

**Context.** Spec §"Runtime flows" F1: 753 of 771 requests that came 5–60 minutes after the previous one rewrote the whole
conversation; simulated over 7 days, 1 hour for conversations only cuts chat input cost 35% (all Anthropic input -17%); 1 hour for jobs
would cost +22% on jobs. Today the TTL is one global per-model setting (`cacheTtl`, `src/server/providers.mjs`
`selectCacheTtlTargets/planCacheTtlOps/syncCacheTtl`, notes `docs/repo-notes/chat-cache-ttl.md`); the `manta-claude-max` plugin folds the
top-level `cache_control` into the block breakpoints (`lib/body.ts` `normalizeCacheControl`) and already knows each request's sessionID
and parent (`lib/exchange.ts`, `parentOf`).

**Change.**
1. Policy, decided per session and fixed for the session's life: conversation = no parent session and not internal-marked
   (`metadata.manta.internal`, which routine runs and one-shots carry) → "1h"; anything else → "5m". Read it from the session record the
   plugin already fetches for `parentOf` (cache per session). Unknown (lookup failed) → leave the request as OpenCode built it.
2. User choice wins: if the user explicitly chose a TTL in Settings, apply that everywhere (today's behaviour). Only the never-chosen
   default gets the per-kind policy. If today's store cannot tell "never chosen" from "chose 5 minutes", add that distinction to the
   stored value (a migration that keeps every existing explicit choice) — **no new control**; update the setting's help text to say what
   the default does. (User decision 1 in the spec; build behind it only once the lead confirms.)
3. Apply in the plugin on Anthropic requests: every `cache_control` breakpoint in the request gets the session's ttl (all the same ttl,
   keeping Anthropic's "1h must not follow 5m" rule and the 4-breakpoint limit `normalizeCacheControl` already enforces). Works with and
   without seats (the unsigned path calls `normalizeCacheControlBody` too).
4. The stale-cache warning on the context pill predicts with the conversation's real TTL (1 hour under the default policy).

**Must not change.** Job/routine/subagent requests (byte-identical bodies to today); explicit user choices; the single opencode.jsonc
writer; no opencode restart.

**Tests.** Plugin unit tests: root non-internal → all breakpoints ttl 1h; child session / internal root → untouched; explicit user
setting overrides; never more than 4 breakpoints; lookup failure → untouched. Server/renderer tests for the setting migration and the pill.

**Accept.** Targeted tests, then the full check once on a Freestyle VM; the cache-breakpoint e2e (`scripts/opencode-v2/cache-breakpoints.e2e.mjs`)
still passes with a 1h conversation. Live check after release (the lead, 7 days later): runtime-report §2 "5-60m | chat" rows fall from
≈620/week to < 60, §1 chat input $/day falls ≥ 25% at a similar request count, job rows unchanged. Create the follow-up routine for that
check when it ships (user rule: every "check later" is a routine).

### Brief R2 — GPT-6.2: make the system prompt cacheable

**Goal.** On OpenAI models whose top-level `instructions` are billed uncached on every request (GPT-6.2 and later per OpenAI's caching
guide), send the system prompt as the first `developer` message of `input` so it is part of the cached prefix.

**Context.** Spec F3: gpt-6.2-sol / astra requests carry a flat 31–35k uncached tokens each (gpt-6 / 6.1: ~300), 402M uncached tokens a
week on the maintainer's box; moving them cuts those requests' input cost ≈87%. Requests go through `manta-claude-max`
(`lib/exchange.ts` recognises the ChatGPT Codex endpoint; today "URL and body are never touched" for it, `lib/codex.ts`).

**Change.**
1. Spike first (sandbox, scripts/opencode-v2 harness with a local recording server): what body OpenCode 2.0.30 sends for a GPT-6.2
   model on (a) the ChatGPT Codex endpoint and (b) an API-key OpenAI provider; where the system prompt sits. Then **one** real request on
   the box's own ChatGPT login with the rewritten body to see whether the Codex endpoint accepts a short `instructions` plus a developer
   message (normal model usage, no paid API). If it refuses, keep the smallest `instructions` it accepts and move the rest.
2. Rewrite in the plugin, only for models in a versioned allow-list (`gpt-6.2*` and later; unknown → untouched): the system text moves to
   a leading developer message, byte-identical across requests of a session; tools, order and everything else untouched.
3. Same for API-key OpenAI requests if they pass through the plugin; if they don't, say so in the report and stop there.

**Must not change.** Requests to other OpenAI models; Anthropic requests; seat routing and identity headers.

**Tests.** Body-rewrite unit tests (6.2 moved, 6.1 untouched, idempotent, a body that already has a developer message first);
the spike's recorded bodies as fixtures.

**Accept.** Live check after release: runtime-report §5, gpt-6.2 "uncached p50" from ≈31k to < 2k with the same request mix; no rise in
OpenAI errors in the plugin's `_error` log lines.

### Not briefed now
- R4 waits for R3's fingerprint to name what differs between two jobs' first requests.
- R5 goes to @architect: Dev/agent templates say "read files with the read tool and a line range; never print a whole file with
  cat/sed; pipe long command output through tail or grep". Measure with runtime-report §6 and the coding eval.
- R6 is a user decision; R7 and R8 are not worth building now.
