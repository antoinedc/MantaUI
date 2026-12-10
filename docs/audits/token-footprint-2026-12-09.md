# Token footprint of the first request, per kind of conversation (2026-12-09)

Step 0 (partial) of `docs/specs/token-optimisation.md`, with the before/after of its step 1 (per-session tool scoping). **Step 0 is partial:** built are the first-request footprint per kind and place (capture and ledger); per-job cache statistics (requests, cache writes after the first, cache share), the cache-bust rate and the per-project split are not built, and `measure-static.mjs` is not extended.
Measured on c3137416 + this branch; OpenCode V2 2.0.30. No behaviour change comes from the script: `scripts/audit/tokens/footprint.mjs`
is read-only (`--capture` runs the real binary in a throwaway sandbox against a scripted stand-in for the model, no paid call;
`--ledger` opens the live store read-only, one indexed lookup per recent session).

Tokens in the capture tables are bytes / 4 (the repo's convention, `src/server/contextReport.mjs`). The ledger tables are the provider's own
prompt tokens (input + cache read + cache write) of each session's first assistant row, which is one request.

## Two findings that change the spec's plan

1. **A task's tool list was already scoped, by its permission rules.** OpenCode 2.0.30 leaves a tool out of the outgoing request when the
   session's permission rules deny it (probe: a session created with deny-all + allow `read` and one plugin tool sent exactly those two,
   against 13 tools without the rules). Every specialist task (Dev, Architect, reviewers…) is created with a deny-by-default ruleset
   (`buildWorktreeAgentRuleset`, `buildArchitectRuleset`, `buildReadOnlyAgentRuleset`), so a Dev task's request never carried
   `agent_propose`, `agent_handoff` and the rest. **Step 1 (tool scoping) therefore changes nothing for tasks**; it changes the requests of lead chats, plain
   chats and an agent's own conversation (the sessions with no ruleset). The spec's "a Dev job's first request drops ≥ 7k tokens" does not hold:
   a Dev task carries 3.1k tokens of Manta tools, not 28k.
2. **The static estimate in the spec is far below what real requests weigh.** Real first requests are 55k (Dev, other folders) and 115k (lead chat,
   other folders) against 12k and 44k captured. The capture sees everything Manta controls plus OpenCode's own prompt and tools; what it cannot see is
   below. In this repository the root `AGENTS.md` is by far the largest single surface (95k tokens by bytes / 4).

## What one real first request carries, by surface (capture, tokens = bytes / 4)

One session per kind on the real binary with the real `manta` plugin, the real lead brief, `GUIDANCE.md` as the global `AGENTS.md`, the Dev and
Architect template bodies as agent prompts, and each task's real base ruleset. "Before" = the box can't answer the tool-set question, so every tool
the session's rules allow is sent (what ships today); "after" = scoped.

### A session in a folder with no `AGENTS.md`

| kind | system prompt | AGENTS.md (project) | guidance | lead brief | OpenCode's own tools | Manta tools before | Manta tools after | **total before** | **total after** | change |
|------|---------------|---------------------|----------|------------|----------------------|--------------------|-------------------|------------------|-----------------|--------|
| lead chat | 2.2k | 0 | 5.6k | 3.5k | 3.3k | 29.4k | 21.7k | **44.0k** | **36.3k** | -17% |
| @dev task | 836 | 0 | 5.6k | 0 | 2.3k | 3.1k | 3.1k | **11.8k** | **11.8k** | 0% |
| @architect task | 4.3k | 0 | 5.6k | 0 | 1.1k | 10.2k | 10.2k | **21.2k** | **21.2k** | 0% |
| other agent task | 466 | 0 | 5.6k | 0 | 1.3k | 3.1k | 3.1k | **10.5k** | **10.5k** | 0% |

### A session in this repository (root `AGENTS.md`, loads; includes the section this branch adds)

| kind | system prompt | AGENTS.md (project) | guidance | lead brief | OpenCode's own tools | Manta tools before | Manta tools after | **total before** | **total after** | change |
|------|---------------|---------------------|----------|------------|----------------------|--------------------|-------------------|------------------|-----------------|--------|
| lead chat | 2.2k | 95.5k | 5.6k | 3.5k | 3.3k | 29.4k | 21.7k | **139.5k** | **131.8k** | -5% |
| @dev task | 853 | 95.5k | 5.6k | 0 | 2.3k | 3.1k | 3.1k | **107.4k** | **107.4k** | 0% |
| @architect task | 4.3k | 95.5k | 5.6k | 0 | 1.1k | 10.2k | 10.2k | **116.7k** | **116.7k** | 0% |
| other agent task | 483 | 95.5k | 5.6k | 0 | 1.3k | 3.1k | 3.1k | **106.0k** | **106.0k** | 0% |

Reading the tables:
- "system prompt" is OpenCode's base prompt (lead chat) or the agent's own prompt (Dev / Architect template bodies; the research block, skills index,
  seat brief and learned rules a real task adds are not in it; "other agent" has none because the prompt is the user's).
- The lead chat's Manta tools fall by 7.7k tokens: the Architect's group (7.0k) and `agent_start_task` (0.7k) leave; the two lead tools stay.
  That is the whole saving of step 1, and it applies to every request of every lead or plain chat (and about 9.4k for an agent's own conversation,
  which keeps `agent_start_task` and drops the Architect and lead groups; not captured separately).
- Manta tools are 3.1k in Dev, 10.2k in Architect tasks (their allowed set includes the Architect's six tools) and 29.4k in a lead chat.

## What real first requests weigh (ledger, last 5 days, 967 sessions created; the provider's own tokens)

| kind | folder | first requests | median | p25 | p75 |
|---|---|---:|---:|---:|---:|
| lead chat | this repository | 2 | 212.9k | 212.9k | 212.9k |
| lead chat | other folders | 156 | 115.3k | 109.2k | 119.6k |
| @dev task | this repository | 109 | 192.6k | 165.9k | 194.4k |
| @dev task | other folders | 251 | 54.9k | 36.9k | 57.3k |
| @architect task | this repository | 2 | 189.0k | 189.0k | 189.0k |
| @architect task | other folders | 14 | 53.6k | 49.8k | 57.0k |
| other agent task | this repository | 81 | 125.6k | 124.4k | 191.0k |
| other agent task | other folders | 291 | 54.2k | 36.1k | 58.7k |

("This repository" = a folder whose path contains `better-ui` or `MantaUI`, which includes worktrees of older commits whose `AGENTS.md` was smaller; the
spread is wide for that reason. Lead chats and Architect tasks in this repository are 2 samples each: indicative only.)

### Capture against ledger: the gap, and why the spec's 15% agreement bar is not met

| kind (other folders) | captured, bytes / 4 | ledger median | not attributed |
|---|---:|---:|---:|
| lead chat | 44.0k | 115.3k | 71.3k |
| @dev task | 11.8k | 54.9k | 43.1k |
| @architect task | 21.2k | 53.6k | 32.4k |
| other agent task | 10.5k | 54.2k | 43.7k |

What the capture cannot see, so the rest is unattributed, not explained (candidates, none measured):
- **The user's own global OpenCode setup**: the non-Manta sections of the global `AGENTS.md`, the skill catalogue OpenCode lists in the `skill` tool,
  any MCP server's tools. They load into every session of this box and a sandbox does not have them. Reading them from this job was refused (the
  config folder is outside the work area), so their size is **not measured**.
- **What a real task adds to the prompt**: the brief, the seat brief, learned rules, the job boilerplate, the knowledge briefing (project rules). The
  capture sends a one-line message.
- **Tokenisation**: bytes / 4 is a convention. In this repository the ledger's Dev delta between "this repository" and "other folders" is 138k
  tokens against 95k captured, so dense Markdown may cost ~1.4x; the same delta for other agents is only 71k (older, smaller worktree files), so no single
  ratio is derived.
- **A lead chat carries about 28k more than a task** beyond everything captured (lead brief, running-work and tracker notes, the research block, more
  per-chat additions); not itemised.

A follow-up that would attribute it exactly: run the harness-capture plugin (`scripts/opencode-v2/harness-capture-plugin.ts`) on a real session of this
box, which sees the actual request body. That touches the live opencode, so it was not done here.

## Before / after of step 1, per kind

| kind | Manta tools, before → after (tokens, bytes / 4) | total request, capture (other folders) | live first request, ledger median → estimated after |
|---|---|---|---|
| lead chat | 29.4k → 21.7k (-7.7k) | 44.0k → 36.3k (-17%) | 115.3k → about 107.6k (-6.7%), this repo: 139.5k → 131.8k captured (-5%) |
| @dev task | 3.1k → 3.1k | 11.8k → 11.8k (0%) | 54.9k → 54.9k |
| @architect task | 10.2k → 10.2k | 21.2k → 21.2k (0%) | 53.6k → 53.6k |
| other agent task | 3.1k → 3.1k | 10.5k → 10.5k (0%) | 54.2k → 54.2k |

The "estimated after" for the lead chat subtracts the captured 7.7k from the ledger median; the real change in provider tokens is likely a little
larger (JSON tool schemas tokenise at fewer bytes per token than prose). It is an estimate, not a measurement.

## Consequences for the plan

- P1 (this step) is worth 7.7k per request on lead and plain chats and nothing on tasks. It is still correct and cheap, but it is not the 33% / 67% of
  the spec's cost sheet, and the spec's sheet for Dev tasks is wrong on the tool line (3.1k, not 28k).
- The Dev-task cost in this repository is the root `AGENTS.md`: 95.5k of the 107k captured (about 89%), and 138k of the 192k real by the ledger's own
  delta. That makes P2 (splitting `AGENTS.md`) the step that matters for tasks, and P3 (Code Mode for the long tail) a lead-chat-only saving, since a task's
  rules already leave those tools out.
- The next measurement worth making is the attribution of the 43–71k above, which needs a capture of a real session's request.

## Reproduce

```
node scripts/audit/tokens/footprint.mjs --capture     # needs the repo's node_modules and the pinned binary (fetched and cached); no paid call
node scripts/audit/tokens/footprint.mjs --ledger --days 5
node scripts/opencode-v2/tool-scope.e2e.mjs          # per kind, the tools of the real outgoing request after scoping
```
