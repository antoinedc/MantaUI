# Combined registered A/B review checkpoint

Branch: `dev/fleet-v5-desktop-integration`.
Parent desktop/server checkpoint: `44d86cc85708dc55c3596fdfff8ac707692ffe5b`.
Clarification checkpoint: `62058532` plus registered acceptance `d43cd69b`.

## Scoped assembly

| Source | Candidate |
|---|---|
| `61229390` clarification/consent | `62058532` (identical stable patch ID) |
| `c957c6a2` delegated delivery/evidence | `d49b4768` |
| `36bb3da5` additive B registration | `2ef1ae96` (resolved overlaps) |
| `32cd2894` wiring-prefix fix/notes | `99a34fd9` (RPC prefix already restored) |

Core `9f34b94f` was already equivalent in ancestry and was **not** picked again.
The receipt/artifact slices and their registration remain present. No merge,
release, settings edit, live deployment or user-state mutation was performed.

Conflict decisions:

- Keep both artifact registration/sweep/disposal and B registration/attachment
  suppression. Neither adapter replaces the other; the existing request router
  tries fixed B routes before passing artifact routes to their owner.
- Preserve the **exact qualified extraction module** from `61229390`, including
  its immutable recording hashes, clarification selectors and independent
  consent assessor. The older B schema/prompt is not substituted for it.
- Serialize B's classification journal only **after** the core independently
  assesses nominations, using the accepted packet's original source and the
  same normalized proposals the core commits. Recovery preserves notification
  and clarification fields rather than stripping them or regenerating intent.
- Expose B's actual project-scoped targets through the core's `listTargets`
  contract. Default B consent consumes the core's already accepted current
  policy; it cannot re-authorize a raw nomination through another model call.
- Require exact accepted target, original source and optional clarification
  span. Handle confirmed notification-only follow-ups without revising work.
  Keep the canonical core policy in detail reads (including null after a new
  revision), not B's internal/stale journal representation.

## Focused evidence and regression proof

First assembled focused run: **5 passed, 2 failed**. The legacy B consent test
expected an older error string; it now asserts the qualified error's exact code
and message. Registered B failed before getting an issued request because its
older target enumeration did not reach the core. The updated registered
clarification scenario also reproduced `error` instead of `partial` with the
old bridge. These were integration failures, not dismissed baseline failures.

After the bridge repair: **246 focused tests passed, zero failures/skips**,
including actual review/fix/re-review and fixture verification. Expanded final
focused run: **7 passed, zero failures/skips**, adding a no-model canonical
consent boundary and actual delegated child artifact HTTP capture/read. The
new test requires refusal for foreign targets, source text, clarification spans
and next-revision reuse; it cannot accidentally pass by making a new provider
call because no model is supplied.

`scripts/request-pilot/proof.test.mjs` retains all prior guard removals and adds
two for accepted-core target/clarification binding. Its registered-target
mutation now names the qualified schema's stronger test-environment predicate;
no assertion or guard was removed to accommodate integration.
Collected Node 24.19.0 result: **all 27 removal/restoration proofs passed**,
including both new canonical-consent guards and actual registered B flow.

The earlier clarification checkpoint's collected Node 24.19.0 run passed
**124 targeted tests**, affected server/web types, scoped lint and registered
Electron UAT A. Both new clarification scenarios failed with its runtime delta
removed and passed restored. These are historical parent checks, not a fresh
full-suite result for this combined checkpoint.

## What A and B actually exercise

The registered HTTPS A host now registers **both** real B delivery and artifact
adapters on the same core/store. A exercises ordinary prompt RPC/enrollment,
two overlapping mockup/CSV asks, CSV+finding and exact native IPC downloads,
revision/current-ticket isolation, explicit history, native Escape, auth and
enrollment revocation, durable reconnect, and narrow/wide desktop reads. The
clarification check now prepares its target using B's real fixture registration,
not a test-only target enumerator; confirmed consent binds only the selected
mockup, while CSV bytes/finding and null consent remain unchanged.

The registered B scenario now uses the real auth engine/device registry and
real artifact registration as well as core/B registration. It runs actual agent
and delegate engines, job-before-worktree reservation, pause/resume, Git output
snapshots, a retained C1 finding, owned fix inputs and independent C2 review.
Its actual child `send_file` HTTP invocation captures an attempt-bound immutable
receipt; authenticated historical content returns the exact committed HTML.
Fixture activation uses the real isolated worker and a scripted exact-build
terminal confirmation; the independent verifier runs in a separate process and
checks all pinned criteria. Completion/event IDs, pruning recovery, freshness
and store reopen/reconnect are checked on that same candidate code.

**Synthetic boundaries:** OpenCode/tmux transport, model outputs, consent
decisions, registry identity and the notification sink are scripted. The sink
can acknowledge an event; production's existing router cannot prove device
acceptance and honestly retains an unknown outcome. A loads the production
preload/IPC in a test Electron host, not a signed installed app. B's HTTP harness
uses real auth but is not a full production `index.mjs` startup. No destructive
case touches an installed/founder environment.

## Explicit remaining qualifications

- No fresh live-provider lead/Dev/Reviewer B run was observed. The imported
  recorded OpenAI qualification covers its specified extraction corpus/model,
  not delegated B behavior or every configured writer.
- No signed matched desktop/server installation, macOS/Windows native Reveal,
  real pairing/proxy/log-policy acceptance or complete installed G1–G8 result
  is claimed. The previous Linux/server packaging smoke is for the parent;
  this round's combined build gate is separate evidence.
- B's private target-view seam still explicitly refuses: the imported artifact
  adapter does not implement `targetView`. Immutable receipt/history views are
  exercised; viewing the **current live fixture** in the desktop remains an
  engineering integration gap, not a founder-only task or a successful view.
- Founder-only after engineering/review/install gates: real consent choice,
  judging natural-language outputs, exact-build terminal confirmation and
  confirming saved-file/native Reveal usability on the founder's own machine.

## Verification commands and logs

Focused:

```sh
node --import ./scripts/testSandbox.mjs --test src/server/requests/*.test.mjs src/server/rpc.requests.test.mjs src/server/agentSuggestions.test.mjs src/server/errorBodyContract.test.mjs src/server/push.test.mjs scripts/requestPilot.test.mjs scripts/opencode-v2/request-tools.test.mjs tests/requests/registeredClarification.check.mjs
node --import ./scripts/testSandbox.mjs --test scripts/request-pilot/proof.test.mjs
```

The final combined gate is `npm run typecheck`, `npm test`, `npm run build`,
followed by registered Electron acceptance and the explicit clarification
check. Those commands run once on the disposable `dev-mantaui-ab-*` Freestyle
VM after the focused fix loop. This checkpoint does not pre-claim their result;
the collected logs/result accompany the final SHA in the integration report.

Evidence destination:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-ab-final/`.
Earlier clarification logs:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-clarification-registered/out/`.
