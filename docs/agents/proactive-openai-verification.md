# OpenAI-only proactive routing replay

**Historical failed attempt, superseded by [the subscription-backed runner](proactive-codex-verification.md).** The scope refusal below came from selecting the wrong OAuth method, not evidence that the existing Codex seats need broader permissions. The old `--openai-auth-file` invocation is now deliberately rejected. Do not provision API keys, broaden scopes or change credentials to address it.

## Scope

Follow-up to `ca4799a6`. Only the synthetic replay and its tests changed. The seven fixture tasks, roster, lead instructions and recording-only action implementations are unchanged. No private conversation was read. No production service, installed agent, provider setting, credential source or routine was changed.

Explicit OpenAI invocation:

```sh
cd /home/dev/projects/better-ui-fix-proactive-architect-routing
TMPDIR=/mnt/HC_Volume_105783934/dev-cache/opencode-tmp \
node scripts/agents/proactive-routing-eval.mjs \
  --model openai/gpt-6.1-sol \
  --openai-auth-file /home/dev/.manta-secrets/accounts/codex/seat-1/auth.json \
  --runs 2 \
  --out "$PWD/proactive-openai-sol.evidence.json"
```

The credential argument is a **file reference**, never a token value. This is the exact tested source credential reference. **It currently receives the scope refusal below; running the same command as the lead does not itself grant that credential new scopes.** A complete replay needs an existing permitted test credential that can call the native Responses endpoint. No new key, broader scope, different account or alternative route was obtained here.

## Adapter and limits

- `--model openai/gpt-6.1-sol` selects only the native OpenAI path. Other qualified models, Astra, a missing auth file, an Anthropic seat argument or more than two repetitions refuse before sending. The old unqualified Claude invocation remains available, but is never a fallback for OpenAI.
- The OpenAI sandbox loads the recording tool plugin and an OpenAI-only guard, **not** `manta-claude-max`. Both plugins must be active before a prompt. The model must be listed by the sandbox and is pinned on session creation; a fixed session title avoids auxiliary title-model calls.
- The existing permitted OAuth file is read inside the process. Only access token, expiry and account metadata enter a disposable sandbox credential; the real refresh token and all other providers are excluded. At least 20 minutes of validity is required. The sandbox gets an unusable refresh placeholder, never a real refresh token.
- The pre-send hook permits only provider `openai`, model `gpt-6.1-sol`, and the direct OpenAI Responses endpoints. Astra, Anthropic, other hosts and other models fail closed. Native zstd request bodies are decompressed **only for inspection**; the original request is not rewritten or redirected.
- Successful server Responses events must report exactly `gpt-6.1-sol`, and every assistant message must independently carry the approved OpenAI model. Requested pins alone do not establish that the model executed.
- Bounds: two runs per each of seven fixtures (14 planned), 60 seconds per case, 15 minutes for the batch, at most eight admitted model requests per session. A case error stops the batch; no credential/provider/model fallback is attempted.
- Only `agent_handoff`, `agent_change` and `routine_create` are enabled, using the existing recording-only local fake server. All other tools are denied. A simulated action cannot dispatch real work.

## Observed result — blocked, not a routing score

The final bounded attempt reached OpenAI for `interview-process`, run 1:

| Observation | Actual |
|---|---|
| Requested/provider metadata | `openai/gpt-6.1-sol` |
| Pre-send URL | `https://api.openai.com/v1/responses` |
| Native content encoding | `zstd` |
| Admitted model HTTP requests | 1 |
| HTTP response | **401** |
| OpenAI error | **Missing scopes: `api.responses.write`** |
| Turn outcome | `failed`, `provider.auth` |
| Recorded tool calls / duplicates | **0 / 0** (no quality conclusion possible) |
| Valid completed routing runs | **0 of 14 planned** |
| Case errors / remaining unrun | **1 / 13** |
| Server-confirmed executing model | **Not established**: authentication failed before a successful model response |

This is a credential/API-scope blocker, **not a Manta role denial**, and not evidence that the routing fix passes or fails on GPT-6.1 Sol. The role permitted the test command; the request was rejected by OpenAI. No Anthropic or Astra call was used and no alternative identity or endpoint was tried after the 401.

Earlier setup-only attempts exposed the pinned binary's integration-catalogue readiness race (now bounded to 30 seconds, matching the existing Codex harness), and the native OpenAI zstd encoding (now covered by a regression). The model guard stopped those compressed-body attempts before sending; they are not counted as fixture runs or passes.

The observed transport records and failure are preserved in [the evidence summary](evidence/proactive-openai-sol.json). The original full temporary JSON was inspected, but was subsequently removed from the shared scratch directory; the committed summary transcribes the observed safe fields and is not presented as the full raw transcript. Use a durable project-local `--out` path as above for the lead's next run.

## Checks

`node --test scripts/opencode-v2/proactive-openai.test.mjs`: **6 passed**. The access-only credential test first failed on refresh-token copying. All five policy guards were then removed and all five tests failed; restoration passed. The zstd regression first failed with the exact native JSON-parse symptom, passed with decoding, failed with the decoder removed, then passed again after restoration. No assertions were weakened.

`node --check scripts/agents/proactive-routing-eval.mjs` and `git diff --check` pass. Full typecheck/tests run only on a disposable `dev-mantaui-proactive-openai-*` Freestyle VM. The first runner attempt never started its job because its temporary job script disappeared (`exit 127`); that attempt is not a check result.

Final Freestyle run used `~/.local/bin/fs-run.sh mantaui-proactive-openai "$PWD" /mnt/HC_Volume_105783934/dev-cache/opencode-tmp/proactive-openai-verify.sh`, with automatic VM deletion. Observed: `npm ci` exit 0; the six focused tests pass; `npm run typecheck` exit 0; `npm test` exit 0. Vitest: **6,815 passed / 8 skipped**. Node: **10,636 passed / 47 skipped**, **0 failures**. Logs were fetched to `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/proactive-openai-final-check/out/` (shared scratch retention is not guaranteed).

## Remaining work

At this historical checkpoint the 14-run measurement was not done. The owner clarified that existing subscription-backed Codex seats, not platform API authentication, are required. The follow-up corrects the runner rather than changing credentials. The source change is evaluation-only and needs no production rollout.
