# Rare Manta tools behind Code Mode: measurements (token savings wave 1, initiative 5)

Date 2026-12-17. Spec: `docs/superpowers/specs/2026-12-16-token-savings-wave1.md`. How it works: `docs/repo-notes/tool-codemode.md`. Raw data: `docs/audits/codemode-wave1-data/`.
Pinned OpenCode 2.0.30. All token figures: the provider's own counts unless marked "bytes / 4" (the repo's convention for what the mock-model e2e can see).

## 1. What the box's calls say (7 days to 16 Dec, store read-only, `scripts/audit/tokens/tool-usage.mjs`)

12,794 lead-chat model calls (plain top-level `build`: the lead's chats, the user's own chats, routine runs) and 111,544 task model calls. A call inside `execute` is counted under its own name.

Used on >= 1% of lead-chat calls (stay direct): `agent_handoff` 13.07%, `schedule_create` 2.31%, `schedule_cancel` 2.14%, `tracker_read` 2.02%, `tracker_label` 1.66%, `box_read` 1.39%,
`schedule_list` 1.13%, `routine_report` 1.13% (and OpenCode's own `shell` 53.5%, `question` 1.1%). Next: `serve_page` 0.83, `delegate_list` 0.81, `tracker_file` 0.63, `tracker_set` 0.62, `tracker_suggest` 0.53,
`tracker_comment` 0.42, `media_show` 0.32, `routine_create` 0.31, `knowledge_search` 0.29, `routine_update` 0.29, `knowledge_note` 0.26, `routine_list` 0.24, `secrets_provide` 0.24, `knowledge_read` 0.23, `peers_message` 0.23, …; about 25 Manta tools were never called.
The same table for tasks (not Code Mode: their rules deny `execute`): `progress_report` 5.6%, `todo_write` 2.6%, `tracker_read` 1.2%, `tracker_label` 1.0%, then under 1%.

Placement (`CODE_MODE_TOOLS`, 34 tools after the review fix, section 6): forge_rules_* (4), knowledge_* (3), manta_* (4), peers_* (3), plugin_* (6), progress_report, plan_render, resource_snapshot,
routine_delete / list / run, secrets_list / provide, session_link / unlink, stop_page, list_pages, webhook_list / remove. None of them is used on >= 1% of lead-chat calls
(the tool prints a violation and exits 1 if one is).

Stays direct (the other 50 of 84): the 8 above by use; by name (rules 2 and 3): todo_write, send_file, serve_page, media_begin / save / show, routine_create / update / report, delegate and its four siblings, handoff, notify,
every agent_* and skills_installed, topic_*, request_context / request_report, research_library_save, webhook_create (an autonomy rule denies it by name); `widget_show` (the global guidance sends the model to its long description);
`tracker_comment` (a direct neighbour passes for it: section 4). Differences from the spec's list: `routine_update` stays direct (the renderer draws a card for it by name: `routineToolParts.ts`);
`progress_report` moves in a chat and stays direct in a task (a task's rules deny `execute`, so a moved tool there would be unreachable: section 2). `research_*` and `tracker_*` first moved and came back: section 6.

## 2. What 2.0.30 supports (spike, real binary)

Plugin tools CAN sit behind Code Mode. `{ codemode: true }` takes a tool out of the tool list and into the catalog; the model calls `tools.<name>()` (`tools.manta.<name>()` with a namespace) from `execute`; the plugin's
`execute` wrapper runs with the calling session's id and message id; the transcript shows one `execute` part with `metadata.toolCalls = [{ tool: "manta.webhook_list", input }]`. Findings that shaped the design:

- A tool registered twice (direct, and Code Mode under a namespace) coexists; the `context` hook's `event.tools` has only the direct one. That is the only per-session switch the plugin API gives:
  `codemode` is a property of the registration, not of a session.
- A session whose rules deny `execute` (every task: deny-by-default) has no Code Mode, and a `codemode: true` plugin tool is then NOT listed directly (the docs promise that for MCP tools; for a plugin tool it is unreachable).
  So a tool is only taken out of a request that carries `execute`, and a task keeps every tool its rules allow.
- The catalog's budget (~2,000 tokens) is mostly spent by OpenCode's own `opencode` namespace; our 43 tools show as `- manta (43 tools, 17 shown)` plus a `search({ query, namespace, limit, offset })` definition. `search` returns the whole description.

## 3. Prefix size (`scripts/opencode-v2/codemode.e2e.mjs`, the real request, mock model; bytes / 4) and the provider's count

| | trial off / "direct" arm | "codemode" arm | change |
|---|---:|---:|---:|
| tools in the request | 89 | 47 | -42 |
| Manta tool definitions | 24,351 | 15,555 | -8,796 |
| Code Mode block (catalog) | 1,613 | 2,587 | +974 |
| whole request | 29,930 | 22,111 | -7,819 (-26.1%) |
| first call of a run, provider tokens (Sonnet 5.5, `codemode-reach.eval.mjs`, built-in shell / file / web tools denied in both arms) | 39,724 | 28,472 | -11,252 (-28.3%) |
| prompt tokens per call, whole run | 39,814 | 29,655 | -10,159 |

The "direct" arm's request is byte for byte the trial-off request (tool list, Code Mode block). A second session of the "codemode" arm sends the same tools and block (prompt cache).
AC5.1 (Manta tool definitions <= 8k tokens, from 21.7k): NOT met. The tools that rules 2 and 3 keep direct weigh 15.5k by this count (delegate 6.1 KB, agent_change 6.0, agent_handoff 4.7, routine_create 2.8,
widget_show 2.7, delegate_send 2.6, todo_write 2.3, routine_report 2.1, …); the spec's 8k cannot be reached while those stay direct. Reachable: -8.8k (bytes / 4), -11.3k provider tokens per call. AC5.1's second half (every tool in rules 2-3 is still direct) holds and is tested.

## 4. Offline selection test (AC5.2, `scripts/opencode-v2/codemode-reach.eval.mjs`; live, 3 repeats, the real plugin and `manta-claude-max`, seat-2 of the box)

16 prompts, each needs one Manta tool: the 8 of AC5.2 (list webhooks, save a plugin, read a knowledge page, list routines, check resources, message a peer, list pages, provide a secret), 3 more that need a moved tool
(close a tracker item, delete a routine, search knowledge), 5 that need a tool that stays direct (set a reminder, list schedules, list jobs, read a tracker item, comment on a tracker item). Pass = the right tool ran with
arguments that satisfy its schema and the prompt, reached the way its arm reaches it. The tool's answer is not scored (the box is a fake).

| model | arm | pass, all (16 x 3) | the 8 of AC5.2 (24) | moved-tool prompts (33) | direct-tool prompts (15) | model calls per run | `execute` runs that searched |
|---|---|---:|---:|---:|---:|---:|---:|
| Sonnet 5.5 | direct | 48/48 | 24/24 | 33/33 | 15/15 | 2.06 | 0 |
| Sonnet 5.5 | codemode | 48/48 | 24/24 | 33/33 | 15/15 | 2.44 (+18%) | 15 |
| Haiku 5.5 | direct | 48/48 | 24/24 | 33/33 | 15/15 | 2.25 | 0 |
| Haiku 5.5 | codemode | 45/48 | 22/24 | 30/33 | 15/15 | 2.48 (+10%) | 13 |

AC5.2 (moved arm >= 23/24 on the 8 and not below the direct arm): met on Sonnet 5.5 (the model class that leads chats), NOT met on Haiku 5.5 (22/24: `secrets_provide` 1/3, the model took the visible `secrets_list`;
and `tracker_set` 2/3 outside the 8). AC5.3 (routing eval R1-R4 not lower): that eval is one-shot text with no tools (`scripts/agents/lead-eval.mjs`), so tool placement cannot change it; the direct-tool prompts above
(the same tools, with the catalog present) are 15/15 in both arms on both models. What changed in the design because of this test:

- `tracker_comment` stays direct. With it behind Code Mode, "add this comment to tracker item #7" ended in `tracker_label` (which takes a `note`) 3/3 on Haiku and 1/3 on Sonnet.
- Tried and dropped: one system block naming every moved tool (~350 tokens). It took Haiku's moved prompts from 30/36 to 36/36, but "remind me in 30 minutes to check the deploy" (a direct tool) then failed 5 of 8
  (the model went for `resource_snapshot`): a worse trade than the one wrong pick it fixed. Not shipped.
- The cost of the step: +10% to +18% model calls per run in this one-task-per-run test (a rare tool needs a `search`, or a wasted `execute`). The live rule is calls per USER message, +5% at most.
- List-price equivalent of the runs (plan quota, not money): Sonnet 0.66 (direct) vs 1.08 (codemode) per 48 runs, Haiku 0.057 vs 0.073: the codemode arm ran second and paid its own cold prefix writes four times (4 workers),
  plus `search` results; a warm 12-run check on Sonnet (same prompts, both arms) was 0.204 vs 0.200. A one-task session cannot show a per-call prefix saving; the live A/B can.
- Spend of all live eval runs, list-price equivalent (plan quota, not money): Sonnet 5.5 $4.26 (two 96-run sets and a 24-run cache probe), Haiku 5.5 $0.47 (five sets, 400 runs in all), about $4.7 in total, on seat-2 of the box (7-day window 11% before).

## 5. Limits

- Haiku-class models miss a hidden tool whose neighbour is visible. Leads run bigger models; tasks (where Haiku-class models do run) have no Code Mode. If a lead ever runs a small model, the trial report shows it per arm.
- 1 prompt per tool, 3 repeats: it catches "the model never finds the tool", not a 2% rate.

## 6. Review fix (PR #1941): tools the box verifies by call id come back to direct; re-measured

The box checks a live call by its tool part's name and call id (`verifyInvocation`, agents.mjs: `bindResearcher`, the tracker's `trackerCaller`). Through Code Mode the only part is `execute`, so it refused
`tracker_file`, `tracker_set`, `tracker_suggest`, `tracker_duty`, `research_fetch`, `research_read`, `research_search`, `research_library_find`. They are direct again (`KEPT_DIRECT_BY_NAME`), and `codemode.test.mjs`
now DERIVES the verified set (every tool is run with a call id against a recording `fetch`: a tool whose request carries it is verified) instead of trusting a list; `codemode.e2e.mjs` calls every moved tool from `execute`
and asserts nothing sent to the box carries a call id.

| | trial off / "direct" | "codemode" | change |
|---|---:|---:|---:|
| tools in the request | 89 | 55 | -34 |
| Manta tool definitions (bytes / 4) | 24,351 | 18,798 | -5,553 |
| Code Mode block (catalog) | 1,613 | 2,587 | +974 |
| whole request (bytes / 4) | 29,930 | 25,356 | -4,574 (-15.3%) |
| first call, provider tokens (Sonnet 5.5, 6 runs per arm) | 39,718 | 33,070 | -6,648 (-16.7%) |

The tool split changed only for these 8 (tracker_set is no longer a "moved" prompt of the eval); the section 4 results were measured with them hidden, so they are a worst case for the 8 that came back.
The 34 tools still behind Code Mode: none is verified by call id (derived), none is keyed by name, none is used on >= 1% of lead-chat calls.
