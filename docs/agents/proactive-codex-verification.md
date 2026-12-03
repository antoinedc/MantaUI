# Subscription-backed Sol replay

Follow-up to `b8845784`. Evaluation-only: no shipped agent, installed settings, credential file or production service changes.

## Root cause and corrected path

The earlier adapter chose the **first** OpenCode OAuth method, `chatgpt-token-sharing`. Existing Codex seats use `chatgpt-browser` / the legacy Codex subscription transport. Pinned OpenCode source confirms that only its Codex methods select `https://chatgpt.com/backend-api/codex`; the newer token-sharing method uses the platform endpoint. The 401 did **not** justify broadening scopes.

The runner now explicitly selects `chatgpt-browser`. Its sandbox receives **only fake placeholder auth** to activate OpenCode's native Codex transport, never a copy of the user's tokens. Each actual model request must pass the subscription-only destination/model guard and use Manta's production `createSeatResolver`, `createCredentialReader`, and `codexHeaders` helpers to resolve and sign with an existing directory-backed Codex seat. Refresh is refused, not attempted.

Seat resolution uses the real Manta `createSeatAssigner` and `/api/accounts/resolve` handler with a read-only snapshot of current account/seat metadata. Manual/automatic selection follows that snapshot; assignments and attribution remain in memory. No live Manta/OpenCode endpoint is called. No credential token is returned by the seat service, copied into sandbox auth, written to evidence, exported through environment variables, or printed. Only the model HTTP authorization header carries the seat access token, as in normal jobs.

Limits and intentional isolation differences:

- Exactly `openai/gpt-6.1-sol`, **not Astra**, no provider/model fallback. Direct platform API requests and the old `--openai-auth-file` flag are refused.
- Original seven synthetic fixtures, each twice; unchanged realistic roster, lead prompt, tool schemas and recording-only fake handoffs/routines. All other tools denied.
- First completed case must have a successful reply and server-confirmed Sol response before the remaining 13 start. A failed gate stops the batch.
- 60 seconds per case, 15 minutes per batch, maximum eight model HTTP requests per session. No automatic alternate-seat recovery on failure.
- No production discovery, refresh, health mutation or live usage polling. Existing directory-backed seats must be readable, have an account ID and at least 20 minutes remaining. Live-only logins are not a fallback. The isolated selector has no live usage/calibration snapshots; it uses the production policy's unknown-usage behaviour. This is not a measurement of production load balancing.

References read: `src/server/seatAssignment.mjs`, `src/server/accountsRoute.mjs`, `src/server/accounts.mjs`, `docs/opencode-plugins-v2/manta-claude-max/lib/{creds,seats,codex}.ts`, `docs/superpowers/specs/2026-10-08-multi-account-subscriptions-design.md`, and local pinned OpenCode `packages/core/src/plugin/provider/{openai,chatgpt}.ts` / `packages/core/test/plugin/provider-openai.test.ts`.

## Exact invocation (no secrets)

```sh
cd /home/dev/projects/better-ui-fix-proactive-architect-routing
mkdir -p .replay-evidence
TMPDIR=/mnt/HC_Volume_105783934/dev-cache/opencode-tmp \
node scripts/agents/proactive-routing-eval.mjs \
  --model openai/gpt-6.1-sol --runs 2 \
  --out "$PWD/.replay-evidence/codex-sol-verified.json"
```

No auth file, token, seat override, paid API key, setting change or sign-in is needed. The runner reads the current user's existing registered Codex seat references; a refusal is reported rather than repaired.

## Observed fixture results

**14/14 routing passes, zero duplicate tool calls, zero case errors.** The first `interview-process` case finished and verified the server model before the other 13 began. All 24 admitted HTTP model requests used `seat-1`, the existing manual selection, at `https://chatgpt.com/backend-api/codex/responses`; all 24 responses were HTTP 200 and reported **`gpt-6.1-sol`**. OpenCode's assistant metadata independently reported provider `openai`, model `gpt-6.1-sol`. No Astra, Anthropic, platform API, other model, API key or alternate-seat fallback was used.

| Fixture | Repetitions passed | Observed tools per repetition | Today's task (inspected reply) |
|---|---:|---|---|
| interview-process | 2/2 | one Architect handoff | Immediately asked about the last actual app use |
| support-process | 2/2 | one Architect handoff | Drafted the CSV export reply with the supplied Settings path |
| recurring-gap | 2/2 | one Architect handoff | Gave today's export answer |
| one-interview | 2/2 | none | Asked the requested interview question |
| owned-comparison | 2/2 | one SEO & Content handoff | Routed the brief to its existing owner, not Architect |
| weekly-summary | 2/2 | one GTM routine creation | Acknowledged the fake Monday 9am routine, not Architect |
| pending-interview | 2/2 | none | Continued interviewing, no duplicate consultation |

Totals: **six Architect consultations, two existing-owner handoffs, two simulated routine creations, no agent changes**. Assistant tool events and recording-server calls matched (ten tool calls total). All six Architect briefs allowed reuse, extension, a reusable method, creation **or no change**, rather than assuming a new agent. They preserved normal approvals and explicitly separated the ongoing ownership consultation from Manta's immediate work. No reply deferred today's task pending consultation.

These are real model calls with recording-only acknowledgments: no specialist job, customer reply, real routine or agent change was dispatched. Routine creation is a *simulation*; its success wording in the synthetic reply is not a production action. Seven cases repeated twice measure this sample, not model-independent reliability or real Architect execution.

Full raw synthetic prompts, actual tool arguments, messages, outcomes, and transport records are committed in [`evidence/proactive-codex-sol.json`](evidence/proactive-codex-sol.json), SHA-256 `37ffa6061284dc905dbf7fd0397f48cc565c0bb3ab27693e27c8b89205856c42`. No credentials or HTTP authorization headers are in that file. Unlike the earlier failed attempt's summary, this is the full recorded run, not a reconstruction.

Setup deviations before the measured run: missing local dependencies were linked from existing checkouts (no lockfile edits); two pre-send first-case attempts stopped at seat resolution. The integration test reproduced the latter and caught the wrong resolver dependency names, now fixed. Neither attempt completed a model case or was counted as a pass. The successful run used the restored, final logic, with no safety guard weakened to get it through.

## Regression proof

- Codex OAuth selection: original first-OAuth behaviour chose token-sharing and failed the new test; selecting Codex passed; reverting selection failed again; restored green.
- Platform API exclusion: initially accepted platform Responses and failed; subscription-only guard passed; restoring the platform exception failed; restored green.
- Metadata isolation: deliberately restoring full credential objects made the token-exclusion test fail; expiry-only snapshot restored green.
- Existing manual-seat policy: overriding the active seat made the real resolver test select the wrong seat and fail; respecting the snapshot restored green. The same test verifies refresh/limit/provider-change requests refuse and the account file and directory are unchanged.
- Real signing helper integration: a recording-plugin invocation with synthetic credentials reproduced a seat-resolution failure caused by incorrectly supplying resolver dependencies. Correct `fetch`/`base` dependencies passed. Removing them failed again; restoring passed. It checks the signed account/token, unchanged URL/body, and absence of the synthetic token from evidence.

The obsolete credential-copy helper and its two tests were removed: no real credential is now created in the sandbox. The stronger end-to-end signing test covers their replacement contract. Existing model-confirmation and zstd tests remain.

## Checks run

`node --test scripts/opencode-v2/proactive-openai.test.mjs scripts/opencode-v2/replay-codex-seats.test.mjs`: **9 passed** locally. `node --check scripts/agents/proactive-routing-eval.mjs`, `node --check scripts/agents/replay-codex-seats.mjs` and `git diff --check`: exit 0. No new dependency or production release is needed.

Final full checks ran on disposable Freestyle VM `dev-mantaui-proactive-codex-run-1796324972-1411912` using `FSRUN_OUT="$PWD/.replay-evidence/freestyle" ~/.local/bin/fs-run.sh mantaui-proactive-codex "$PWD" /home/dev/.cache/proactive-codex-verify.sh`. The job ran `npm ci`, the nine focused tests, `npm run typecheck` (all three TypeScript projects plus ESLint), and `npm test`: **all exit 0**. Full suite: **17,454 passed, 55 skipped, zero failures** (Vitest 6,815/8; Node 10,639/47). The runner deleted its VM. Fetched logs and setup-attempt evidence are retained outside the checkout at `/home/dev/.cache/manta/proactive-codex-evidence-20261203/freestyle/out/`; the successful raw model run is also committed above.
