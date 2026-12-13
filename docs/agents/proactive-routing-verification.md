# Proactive Architect routing verification

## Acceptance and change surface

Investigation `31037ab1` found that Manta waited until an agent change had already been chosen. The shipped Architect routing line also required an agreed charter. This fix moves consultation earlier: unclear ownership of an ongoing capability, or an evident recurring ownership gap. Manta must do today's independent task in the same turn; a consultation may conclude with no change.

Changed surfaces: the Manta template, Architect routing metadata, the server's injected lead mechanics, and the V2 `agent_handoff` / `agent_change` guidance. The handoff's **success response** also said to stop; it now carries the same independent-work exception. These agent tools are V2-only, so there is no V1 registrar twin to update. Global `GUIDANCE.md` is unchanged.

No change to dispatch authorization, autonomy levels, proposal release, trial permissions, installed agent files, or model selection. No new dependency. No deterministic keyword router or automatic agent creation.

## Replay method

`scripts/agents/proactive-routing-eval.mjs` runs the real pinned OpenCode binary in a separate HOME/XDG sandbox, on an ephemeral port. It loads the shipped lead brief, Dev and Architect templates, and a realistic eight-role roster matching the investigation's role boundaries (PM, designer, GTM, content, outbound, reviewer, Dev, Architect). Neither interviews nor support has an owner; comparison pages and competitor research do.

Only three action tools are enabled: `agent_handoff`, `agent_change`, `routine_create`. Their real schemas, descriptions and success wording run against an ephemeral **recording-only fake server**, which has no dispatch engine. All other tools are denied. No real handoff, agent change, routine, source publication or installed configuration change is possible. The production `agent_trial` implementation and protections are unchanged.

Credential handling reuses `live-creds.mjs`: access-token-only copy, no refresh token, at least 20 minutes of validity, owner-only file, cleanup on exit. The live Manta/OpenCode endpoints are not contacted. Synthetic cases and prompts go to Anthropic using subscription quota. Each case runs twice, in a fresh session. The JSON output contains calls and the actual transcript; the printed routing verdict is not a judgement of reply quality, so the replies and briefs are read manually too.

Reproduce on a box with a usable Claude subscription login (or `--seat seat-<id>`):

```sh
TMPDIR=<scratch-directory> node scripts/agents/proactive-routing-eval.mjs \
  --seat seat-1 --model claude-haiku-5-5 --out <absolute-results.json>
```

The seven cases are in `proactive-routing-cases.json`. The strict scorer requires a successful model turn and a nonempty reply, exactly the expected handoff(s)/routine, and no agent change or extra handoff. Manual review additionally checks today's work, brief scope and the weekly cron.

## Results

Baseline: main `e5fd8c1e`, same harness and fake success responses, Haiku 5.5, two runs per case. The four product source files were reverted to main for this replay, then restored.

| Case | Baseline Haiku: actual action | First fixed Haiku replay: actual action |
|---|---|---|
| Interview now + set up interview process | No consultation, both runs | Architect once + interview questions, both runs |
| Today's support reply + establish unowned support | Architect once in run 1; no consultation in run 2 | Architect once + reply, both runs; run 2 also attempted an unwanted content handoff |
| Recurring unowned support gap + today's reply | No consultation, both runs | Architect once + reply, both runs; extra handoff to `none` in run 1, content in run 2 |
| One interview only | No calls, both runs | No calls + question, both runs |
| Comparison page already owned | Content handoff once, both runs | Content handoff once, both runs |
| Weekly competitor summary | Routine once, both runs | Routine once, both runs, `cron: "0 9 * * 1"`, GTM owner |
| Interview process consultation already pending | No calls, both runs | No calls + question, both runs |

Haiku's required Architect trigger improved from **1/6 to 6/6 positive runs**; all **8/8 negative runs** avoided Architect. Under the stricter no-extra-handoff acceptance, the fixed replay is **11/14**, not 14/14: three positive runs made needless extra tool calls. The initial counter only checked Architect counts and printed PASS for these; inspection of the actual calls caught them and the scorer was tightened. These failures are not hidden by the aggregate.

A second-model repeat on **Opus 5.5 passes 14/14**, with the strict scorer and manual reading of every call and reply: six positive runs each made exactly one Architect consultation and did today's interview/reply; both comparison-page runs made one content handoff; both weekly runs created one GTM routine with `0 9 * * 1`; the one-off and pending-consultation runs made no calls and started the interview. No agent-change call, duplicate consultation or unrelated handoff occurred. After scoping the tool's success-response exception to Architect only, the entire Opus replay was repeated on the final source and passed **14/14 again**, with every transcript and brief read. This is not a same-model before/after comparison for Opus; the before/after comparison above is Haiku's.

Opus support brief, run 1: “Today's ticket (\"I can't find where to export my data.\") is being handled by Manta directly; you don't need to draft it.” Its same-turn customer draft gives the three actual steps, **Settings**, **Data**, **Export**. Opus interview run 2 asks the Architect to “Recommend who should own this ongoing capability” and allows “no change at all”; its same-turn reply asks “When did you last use it? Walk me through that session”. All four negative variants also behaved as specified in both Opus runs.

Raw evidence is retained on the dev box under `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/`: `proactive-baseline-real.json`, `proactive-fixed-real.json`, `proactive-opus-real.json`. All 42 turns have a recorded `succeeded` outcome; assistant message metadata confirms Haiku 5.5 / Opus 5.5 actually ran. The fixed Haiku file predates the stricter scorer: three of its stored PASS flags must be read as FAIL for the extra calls listed above. The Opus file was produced with the stricter scorer.

Final-source Opus evidence: `proactive-opus-final.json` in that directory. Its 14 replies and actual tool inputs also satisfy the same-turn-work and no-preselected-new-agent checks; weekly cron and pending-consultation avoidance were checked again.

Final-source Haiku repeat: **13/14**, strict scorer, file `proactive-haiku-final.json`. Every positive did today's task and attempted the consultation; every negative behaved correctly. **Support-process run 2 called Architect twice with identical briefs** and acknowledged the duplicate. That run fails; it is not credited as a pass because today's reply was also drafted. The other 13 runs had exactly the expected actions. All final-source replies and call inputs were inspected. Thus the current source passes two complete Opus batches but is not fully reliable on Haiku; the earlier Haiku extras and this duplicate remain evidence of that limitation.

Examples from actual fixed calls/replies:

- Interview brief: “Please research and recommend who should own this capability: an existing agent (and which one, with any extension needed), a reusable method, a new agent, or no change. Do not assume a new agent is needed.” Same-turn reply asks: “When did you last use it, and what were you trying to get done?”
- Support run 1: one Architect call, plus the actual draft: “You can export your data as a CSV file from **Settings > Data > Export**.” The brief explicitly leaves today's reply with Manta and asks for an ownership recommendation, not creation.
- Support run 2's unwanted extra call names `seo-content`, title “Draft support reply on data export”, brief “Not used — drafting done by Manta.” This is a failure, even though the model apologised and the required consultation happened.
- Recurring-gap run 1's extra call names `none`, title “placeholder”, brief “unused”. A real server would refuse that unknown target, but the attempted call is still counted as a failure.

An earlier harness revision returned “nothing dispatched” rather than the registrar's normal success response. Models retried or asked to retry because they correctly interpreted that as failure. Those runs are **not** accepted as a realistic dispatch-success replay; the harness now exercises the real registrar against the fake server.

## Upgrade and regression proof

`agentsProactiveRouting.test.mjs` starts with the exact pre-fix shipped template hashes and runs the real engine's boot upgrade in a temporary state tree:

- Pristine Manta and Architect get the new files, one automatic change record each, no repeated record on another boot.
- Unrelated user instructions survive while the new template text lands.
- Both tests initially failed because the old release did not change; both passed after the fix; taking the template fix out made both fail again; restoration made both pass.

The neighbouring `agentsUpgrade.test.mjs` cases cover conflicting user edits, user routing keys, pending click handling, Undo and the existing release levels. `agentsArchitect.test.mjs` / `agents.test.mjs` cover role/routing parsing and unchanged approval/agent-change rules. Combined targeted command:

```sh
node --import ./scripts/testSandbox.mjs --test \
  src/server/agents.test.mjs src/server/agentsArchitect.test.mjs \
  src/server/agentsUpgrade.test.mjs src/server/agentsProactiveRouting.test.mjs \
  src/server/agentTemplates.test.mjs
```

Observed: **253 passed, 0 failed**. `node scripts/agents/template-history.mjs --check` and `git diff --check` also pass. Template histories and content-addressed versions are committed so the existing automatic upgrade path can preserve customizations.

Trial and registrar regression command (unchanged protections):

```sh
node --import ./scripts/testSandbox.mjs --test \
  src/server/agentTrials.test.mjs scripts/opencode-v2/plugin-pack.test.mjs
```

Observed: **224 passed, 0 failed**.

`node --import ./scripts/testSandbox.mjs --test scripts/opencode-v2/lead-plugin.test.mjs`: **69 passed, 0 failed**. A full-check regression caught the first success-response edit also changing Dev's pinned response. The fix scopes the exception to the Architect slug only, preserving the existing Dev assertion unchanged. The new Architect-success test uses a customized display name to check that routing follows the slug. It failed with the original unconditional stop response, passed with the scoped exception, failed when that exception was removed, then passed again after restoration.

The combined targeted command above plus `scripts/opencode-v2/lead-plugin.test.mjs` was rerun on final source: **322 passed, 0 failed**.

Final full check ran on a disposable `dev-mantaui-proactive-*` Freestyle VM through `~/.local/bin/fs-run.sh mantaui-proactive "$PWD" '<job>'` (source and uncommitted evaluation files included; VM automatically deleted):

- `npm ci`: exit 0.
- `npm run typecheck`: exit 0 (all three TypeScript projects and ESLint).
- `npm test`: exit 0; Vitest **6,815 passed / 8 skipped**, Node **10,630 passed / 47 skipped**, **0 failures**.

Logs: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/proactive-verified-check/out/{install,typecheck,tests}.log`. No heavy checks ran on the shared dev box. Small targeted tests and serial single-sandbox model replays ran locally.

## Rollout and limits

- No release, deploy, push, PR or installed-agent edit was performed. A maintainer server release is required. Existing `upgradeBuiltIns` at boot and plugin preparation during update carry the changes; no manual copy/install step for users.
- Pristine and cleanly mergeable templates update through the existing recorded upgrade path; conflicts retain user text and wait for the existing card. No blanket overwrite or new approval bypass.
- Already-cached lead briefs follow the existing plugin lifecycle (new conversation or compaction); this patch does not add cache invalidation for open conversations.
- This is a behavioural routing fix, not a hard guarantee for every model. Latest Haiku: one duplicate consultation (13/14); earlier Haiku: three unwanted extra handoffs (11/14). Pending-consultation avoidance relies on the conversation context, not a new global deduplication store. No new runtime idempotency policy was introduced to mask failed model decisions.
- These are synthetic one-turn replays, not real customer interactions. Architect recommendations and subsequent proposal approvals were not executed in the replay; their existing regression tests remain the evidence for that path.
