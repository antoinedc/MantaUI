# Rare Manta tools behind Code Mode, and the 50/50 trial (token savings wave 1, initiative 5)

Read this on demand: `tools/codemode.ts`, `lib/codemode.ts`, `codemode-arms.jsonl`, an `execute` call that names a `tools.manta.*` tool, the Code Mode arm of a session.
Spec: `docs/superpowers/specs/2026-12-16-token-savings-wave1.md` (initiative 5). Measurements and the offline evaluation: `docs/audits/codemode-wave1-2026-12-17.md`.

## What the pinned OpenCode (2.0.30) does with a plugin tool in Code Mode (proven on the real binary, `scripts/opencode-v2/codemode.e2e.mjs`)

- A plugin tool registered with `options: { codemode: true }` is NOT in the request's tool list. It is one entry of the Code Mode catalog, a block of the system prompt;
  the model reaches it from inside the generic `execute` tool (`await tools.<name>()`, or `tools.<namespace>.<name>()` with a namespace). The plugin's own `execute`
  wrapper runs, with the calling session's id and message id (so `resolveToolContext` works unchanged).
- The transcript shows ONE `execute` part; the nested tool is in `state.metadata.toolCalls` as `"<namespace>.<name>"` with its input. Anything keyed on the tool name sees only `execute`.
- A tool registered twice, once direct and once `{ codemode: true, namespace }`, coexists. The `context` hook's `event.tools` holds only the direct one.
- The catalog has a budget of about 2,000 tokens, shared with OpenCode's own `opencode` namespace (about 1,600 of them). A bigger catalog turns "partial": it lists some tools
  (`- manta (43 tools, 17 shown)`; it looks like the ones with the shortest signatures), adds a `search({ query, namespace, limit, offset })` definition, and sends the model to it.
  `search` returns the FULL description and the signature of a tool (the catalog cuts a description to 120 characters).
- The catalog respects a session's rules. A deny-by-default task ruleset denies `execute`: the session then has no Code Mode at all, and a Code Mode tool is NOT listed directly
  (the docs say it is, for MCP tools; for a plugin tool on 2.0.30 it is simply unreachable). So a tool is only ever taken out of a request that still carries `execute`.

## The mechanism

`index.ts` registers every tool in `tools/codemode.ts` `CODE_MODE_TOOLS` TWICE: direct (as before) and Code Mode under the namespace `manta`. `lib/codemode.ts` decides per request,
in the `context` hook, after the tool scoping (`lib/toolScope.ts` now says whether the box answered):

| arm | what the request carries |
|---|---|
| `direct` (today) | every tool direct; the `manta` group is cut out of the Code Mode block, and the block is rewritten to the "complete" form OpenCode prints without it, so the request is byte for byte today's (`codemode.e2e.mjs` checks the block) |
| `codemode` | the moved tools are removed from `event.tools`; the catalog stays as OpenCode built it |

The arm is `sha256(sessionID)` first 32 bits, even = `codemode` (the shell-output cap trial, `src/server/shellCapTrial.mjs`, reads the FIRST BYTE of the same hash: a different bit, so the two 50/50 splits are independent, pinned by `codemode.test.mjs`): a pure function of the id, never changes in a conversation, recomputable by a report. It is applied only when ALL hold:
the trial is on, the box answered the tool-set question (AC5.4: a box that can't answer keeps every tool direct, as the tool scoping does; a session that has already had an answer counts as answered when a later ask fails, because the scoping reuses its last list: tracker #151, so the arm never flips mid-chat), the request carries `execute`
(a task's rules deny it: both arms look the same), and the catalog block really holds the `manta` group (a direct copy is never removed without a way to reach it).
Anything else is the `direct` arm. Never throws, never delays a request.

`MANTA_CODEMODE_TRIAL=0` (also `off`, `false`, `no`) in the environment of opencode-serve switches it all off: one registration per tool, no hook effect. Not a user setting.

Recording: one content-free line per session (and per change of its facts) in `<state home>/.manta/codemode-arms.jsonl` (rotated at 5 MB to `.1`):
`{ t, sid, intended, applied, execute, catalog, v }`. `intended` is the arm the id gives; `applied` what the request got. Compare by `intended` (intention to treat).

## Which tools move

An explicit list, so a new tool is direct until someone adds it. Stays direct: used on >= 1% of a lead chat's model calls over the last 7 days (`KEPT_DIRECT_BY_USE`), or
something keys on the tool name (`KEPT_DIRECT_BY_NAME`: the renderer's cards, `verifyInvocation`, the autonomy rules, the global guidance that sends the model to a long description),
or a direct neighbour passes for it when it is hidden (`KEPT_DIRECT_BY_NEIGHBOUR`). `codemode.test.mjs` pins it: every registered tool is in exactly one list, no tool keyed by name is
behind Code Mode (AC5.5), no tool used on >= 1% is. Usage comes from `node scripts/audit/tokens/tool-usage.mjs --days 7` (read-only, a few minutes, flags a violation).
A background task never loses a tool: its rules deny `execute`, so `lib/codemode.ts` leaves its request alone.

## The 7-day check

`node scripts/audit/tokens/codemode-trial-report.mjs --days 7` reads `codemode-arms.jsonl` and the store: per arm, over the sessions that had Code Mode, tool calls that failed
or named a tool that doesn't exist per 100, `execute` calls that only search, model calls per user message, prompt tokens per call, and the spec's rule: keep Code Mode if errors per
100 tool calls do not rise by more than 1 and model calls per user message by more than 5%; revert otherwise; "not enough data" under 30 sessions per arm.
Create the routine when this merges (user rule: a check "in a week" is a routine, not a memory): a one-off, ~7 days after the first record exists, running that command
(read-only), reporting the table and the verdict, then disabling itself.

## Gaps and limits

- **A call from inside `execute` is not seen by anything that keys on the tool part.** The box verifies a live call by tool name and call id (`verifyInvocation`, agents.mjs: the agent, topic, tracker, research,
  delegate, send_file ... tools): through Code Mode the part is `execute`, so such a tool must stay direct. `codemode.test.mjs` derives the set (a tool whose request carries its call id is verified) and fails
  if one is behind Code Mode; `codemode.e2e.mjs` calls every moved tool from `execute` and asserts no request to the box carries a call id.
- **A per-tool permission rule (deny or ask on a tool name) does not apply to a call made from inside `execute`** (found in review of #1941; the rule is on the `execute` call, and OpenCode does not check the nested tool
  against the session's rules for it). So no ruleset that leaves `execute` allowed may rely on a rule that names a moved tool. `codemode.test.mjs` checks every ruleset the box builds (routine runs, task and trial rulesets, the
  autonomy denies, the plan agent block): today only deny-by-default sets (which deny `execute`: no Code Mode, tools stay direct) name tools, and none that allows `execute` names a moved one. A user's own
  `opencode.jsonc` permission rules are outside that test: a deny on a moved tool there is bypassed in the Code Mode arm.
- The catalog text is OpenCode 2.0.30's. `codemode.e2e.mjs` fails on a different wording; bump the pinned binary and the e2e together. If the group can't be found the request is the `direct` arm
  (recorded `catalog: "absent"`); a box that already has so many MCP tools that its catalog is partial without ours gets a catalog that is NOT byte for byte today's in the `direct` arm
  (it stays partial; the group is cut) — the record still says `cut`.
- A tool's description is cut to 120 characters in the catalog; `search` has it whole. A tool whose guidance defers to a long description stays direct (`widget_show`).
- Prompt-injected text that names a moved tool (the knowledge briefing says "read one with knowledge_read") now sends the model to the catalog or `search`.
