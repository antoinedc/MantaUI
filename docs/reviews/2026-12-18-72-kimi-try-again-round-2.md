# Review #72 round 2 — Kimi "Try again" region fix

**Verdict: APPROVE WITH NOTES** — commit `86618943` (branch `72-fix-kimi-try-again-must`, merge-base `1f188b5f` = origin/main, 0 behind). The round-1 Blocking finding (dead "Try again" on the Kimi row) is fixed and the new tests bite. No new Blocking finding.

## Round-1 finding
- **Kimi "Try again" sent the row id `kimi-for-coding` to providerHealth.retry → FIXED.** `rpc.mjs` `accounts:retry` now maps `KIMI_ROW_ID` to `providerIDForAdapter("kimi")` (usage.mjs → kimi adapter `connectedProviderID`, the region that holds the key, kimi.ai first) and retries that id. Other ids pass through unchanged. No key held → `{ok:false, message:"Kimi has no API key connected — connect Kimi first, then try again."}`, nothing retried. A throwing lookup → caught, `ok:false` with the error text. Before the fix the engine's `retry("kimi-for-coding")` found no adapter, reset nothing and answered `cleared:true` — i.e. a false "back in the pool".

## Author's claims
- "Resolve the row to the held region; no key → clear failure" — held (code read + tests + mutations below).
- "Full suite green on Freestyle" — held: re-run, 11,619 node pass / 0 fail, 368 vitest files pass, typecheck (tsc ×3 + eslint) exit 0.

## Checks
- Kimi row → held region (cn and global): met, MEASURED (rpc.test.mjs, two cases).
- Non-split row id unchanged, lookup not consulted: met, MEASURED.
- No region key → clear `ok:false` message, no retry: met, MEASURED.
- Tests bite: MEASURED. Disabling the Kimi branch → 4/6 accounts:retry tests fail; dropping only the `!target` guard → the no-key test fails. Restored after.
- Renderer: AccountsCard sends the row id (`status.id`), iOS the same (`ProviderConnectionsStore` `status.id`) — both go through the fixed path. The row's displayed health (`accountsRowState`) reads the first region member with a health entry; retry targets the region holding the key — same region once connect leaves one credential.

## Findings (none Blocking)
1. **Should — "Get a key" link points to the China console.** `subscriptionProviders.mjs` Kimi `console: "https://www.kimi.com/code/console"`. Kimi's own FAQ points overseas (kimi.ai) users to `www.kimi.ai/code/console` (research library entry, 1 day old, one source). An overseas user following the link lands on the wrong site and mints a key there. Pre-existing on main (not introduced by #72), but #72 now treats kimi.ai as the primary region. Weighing: realistic for every overseas user / no data at risk, user can find the right site / one-string change. **What would pass:** point it at `https://www.kimi.ai/code/console` (the region tried first), or leave it and file a follow-up.
2. **Note — no live-key test; region detection rests on a 401 probe + a third-party report.** `kimiRegion.mjs` says so itself. The kimi.com 2xx path is proven (the usage meter has used it since BET-737); the kimi.ai path relies on Kimi's documented overseas base URL plus a 401 JSON for a fake key. If detection is wrong the outcome is visible ("key didn't work" / "couldn't reach Kimi") and nothing is stored, so no silent misfile and no data loss. **Acceptable to ship**; **What would pass:** one connect with a real kimi.ai key after deploy (a follow-up check, not a merge gate).
3. **Note — an unreachable kimi.ai falls through to kimi.com, so during a kimi.ai outage a global key that kimi.com accepts is filed as `cn`.** `connectKimiKey` treats "unknown" as "try next" (tested on purpose: "a network failure on kimi.ai falls through to kimi.com"). That fall-through is what lets a box that can't reach kimi.ai connect a kimi.com key, so it's a reasonable call. A key filed there was accepted by kimi.com, so it most likely still works; re-pasting after the outage moves it. Rare, recoverable. The doc (`docs/subscription-providers.md` §Update) says kimi.com is asked "only if that returned 401/403", which the code doesn't do. **What would pass:** fix that one doc sentence to match the code.
4. **Nit — the retry message now shows the raw region id** (`kimi-code-plan-global is back in the pool…`) rather than "Kimi". Same pattern as `anthropic …` before; no change needed for merge.

Security of the key flow: key sent only over HTTPS to the two Kimi hosts, kimi.ai first; the warn log names the region and the error name, never the key; the key isn't returned to the client. An outage (5xx/429/timeout) on both regions returns `unreachable` and isn't reported as a wrong key; nothing is stored. Not re-litigated: the connect/auto-detect design, the usage meter and resume (round 1).

## What I ran (Freestyle, `fs-run.sh`)
- Typecheck: exit 0.
- Server: kimiRegion, rpc, subscriptionProviders, usage, usageResume, accountsRowState, endpointHealth, providerHealth, opencodeGo: 369/369 pass.
- Renderer: AccountsCard (.ts/.tsx), chatUtils, streamInterpretation, useSseBusFrames: 852/852 pass.
- Mutations: 2 (both caught).
- Full `npm test`: exit 0 (11,619 pass, 0 fail; 368 vitest files). An earlier run exited 1 only because my script ran `git init` in the VM's /work; that was my mistake, and the clean re-run is the result above.
- Read in full: the fix commit; the rpc.mjs connect/disconnect/retry diff; kimiRegion.mjs; the kimi usage adapter; the accountsRowState, subscriptionProviders, endpointHealth and index.mjs diffs. iOS/Swift and the rest of the 33-file diff were not re-read (round 1).
