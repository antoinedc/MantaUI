# Request B delivery slice — integration handoff

Base: `bb26a913`. Branch: `connect-delegated-work-to-review`.
Normative contract: `docs/superpowers/specs/2026-12-03-request-centric-fleet-pilot.md`.
Read alongside the existing implementation checkpoint, not as founder sign-off.

**This is an unwired backend/tool/fixture slice, not an installed combined pilot.**
No central server registration, renderer, file/page tools, core `requests/store.mjs`,
production state, provider configuration, agent instructions or permissions were edited.
The operator tests create and activate disposable synthetic loopback targets only.

## Definition of done and evidence

| Behavior | Public entry/test |
|---|---|
| Exact running invocation + delivered source; pending classification launches nothing; replay precedes consume; new call cannot escape unknown | `createRequestDelivery.dispatch`, `delivery.test.mjs` |
| Agent handoff and delegate use preallocated identities, reserve the job before git, keep existing authorization; pause/resume gets a replacement attempt | Real `agents.handoff`, `resumeJob`, `finishV2Job` in `liveBinding.test.mjs`; OpenCode/tmux are scripted, git and both stores are real |
| C1 injection precedes Reviewer; fix starts from C1; C2 resolves only the supplied C1 finding/review | Same real-engine test, reading IDs through `delivery.context` with actual synthetic tool parts; one request/revision throughout |
| Evidence survives job removal and an enrolled lead successor | Same test, isolated job-array pruning and `delivery.repoint` |
| Actual clean output, immutable snapshot and before/after review tree; dirty/untracked input refused | `snapshots.test.mjs`; terminal collectors before result delivery/cleanup |
| Fixed build from the approved Git object, interactive exact-build human confirmation, real loopback activation, distinct verifier process | `fixture.test.mjs` |
| All three pinned criteria, dataset/harness and before/after/final serving tuple; no old-green fallback | `scripts/request-pilot/fixture.test.mjs`, `fixture.test.mjs`; missing/duplicate checks and generation swap refuse |
| Candidate helper executes from installed-style source layout with no node_modules/npm/build; noninteractive activation refuses | `scripts/requestPilot.test.mjs` |
| One logical event, target/revision/positive-consent gating, send uncertainty with no blind resend | `notifications.test.mjs`, projection assertions in `fixture.test.mjs` |
| Both delegate twins and handoff/chat-start forward all new fields/context; pending never reports a started job | `scripts/opencode-v2/request-tools.test.mjs`; existing plugin inventory/schema/execution parity suite |

`scripts/request-pilot/proof.test.mjs` removes eleven guards in a **disposable source
copy**, demands semantic red tests, restores them, and demands green tests. It never
edits this checkout or shared state. Its subprocess environment deliberately removes
`NODE_TEST_CONTEXT`: otherwise Node silently skips recursively launched test files.
Initial dispatch/collector/verifier/outbox tests were red before their implementations.
The real-engine fix-round test also caught a missing fresh autonomy loader in the new
continuation path; that path now checks current policy without widening permissions.

## Wiring required from the integration worker

1. Construct `createRequestDelivery({store,listMessages,readJobs,readPrompt,repositoryOf})`
   lazily against the **same path** as `createRequestStore` (default
   `statePath("requests","state.sqlite")`). Use strict delegate reads, exact-ID
   `oc.readMessageStrict`, and normal registry lookup returning `{slug,canonicalId}`.
   Intake/delivery chronology and positive human origin remain the core engine's job;
   do not feed a reserved/unknown/synthetic source as delivered.
2. Pass that instance to `createAgentsEngine`, `createDelegateEngine` dependencies,
   and `createProductionHandoff`. Agent handoff/chat-start wrappers are already in
   those real methods. Terminal cleanup/result delivery refuses to discard evidence
   when the collector is missing or fails; uncommitted output stays blocked/retained.
3. Wrap the **generic** `/api/delegate` and `/api/delegate/:id/send` entry points in
   `delivery.dispatch({tool,input,launch})` before their normal approval/start path.
   Pass original public arguments and actual `sessionID/messageID/callID`; for send,
   include the route's decoded `id` in the verified public input. The launch callback
   still calls the existing approval/ownership code. Do not pass an internal launch
   ticket over HTTP. Root `task` exploration stays untracked.
4. Construct `createFixtureController({store,delivery,registerProject})`, where
   `registerProject` uses the normal registry's `identify`, then call
   `delivery.setBeforeReview(fixture.beforeReview)`. At C's accepted source binding,
   call `fixture.bind({targetId,request})` **before** its review: that pins the plan
   and the only request eligible for the one-shot fault barrier. Never infer C by
   title, recency or project alone.
5. Register `createRequestDeliveryRoutes({delivery,fixture,readJson})` behind existing
   auth/upgrade gates. It owns only AI context/observe and loopback operator prepare.
   **There is no activation HTTP endpoint.** The helper's `run --target ...` opens
   the local operator terminal and confirms the exact build. Preparation's normal
   registration callback is required; absent wiring refuses without making a repo.
6. On classification resolution, boot, OpenCode reconnect and bounded recovery sweep,
   call `delivery.reconcile({launch:{agent_handoff:agents.handoff,
   agent_start_task:agents.chatStart,delegate:genericStart,delegate_send:genericSend}})`.
   Supply the same ordinary authorization callbacks, not raw prompt senders. Existing
   job recovery skips `request-reserved` records; strict matching child/prompt evidence
   can adopt a launch, never mint another identity to escape uncertainty.
7. Construct `createDeliveryProjection` with the core engine's **independent positive
   consent validator** and the existing notification router. Call `setNotifyPolicy`
   only for positively verified delivered human consent, and `project(request)` after
   evidence/enrollment changes and on request reads. Projection + logical event write
   share one extension transaction. Flush its outbox through the existing router:
   map a positive durable router acknowledgement to `accepted`, proven-not-sent to
   `not_sent`, everything else to uncertainty. An unqueryable leg is never resent.
   Suppress only ordinary informational job-done pushes for
   `delivery.isDurablyAttached(sessionId)`; keep blocking/error and non-pilot pushes.
8. Merge the projection/evidence extension into the shared wire contract and shared
   AJV validation owned by the integration worker. In particular do not expose the
   journal, filesystem directories, internal notify policy, or raw class-2 errors as
   RequestRow UI fields. Use `fixture.readTarget` inside the authenticated viewer
   adapter: it reads the **currently serving** fixed root HTML with manifest/digest
   checks; it does not mint tickets or claim browser interaction was verified.

The extension adds `request_delivery` to the existing SQLite file. Its narrow
effective-input/resume/repoint transactions extend attempt/operation bindings without
changing the original invocation hash or source intent. They do not edit the core
store implementation or open/write the OpenCode database. The fixture's original
call nomination and effective C1/fault refs are separately durable.

## Explicit remaining limits — do not advertise combined acceptance

- No central registration or extraction/consent writer, @agent user-segment adapter,
  verified `task` descendant mapping, client projection, private viewer, or router
  connection is supplied by this slice. These are integration/other worker surfaces.
- Crash-after-reservation recovery conservatively stays unknown when strict reads
  cannot prove the exact launch. The complete pinned-OpenCode two-store crash matrix
  and autonomous real-model recordings have **not** been demonstrated here.
- An interrupted fixture snapshot construction or orphaned controller lease fails
  closed and needs isolated controller reconciliation; it is not automatically
  rerun under a new ID. The full crash/lease-recovery matrix remains a release gate.
- The projection derives from retained trusted observations; it does not itself
  periodically re-probe external target freshness. The viewer checks the live
  generation/digest, but a background freshness collector is still required before
  advertising a continuously current verified state in Fleet.
- The installed-layout smoke is not a packaged multi-architecture release/install,
  signed desktop candidate, browser click-path/CSP test, or founder A/B UAT. No such
  artifact was published and no production deployment occurred.
- No new dependency was added. The shared runtime AJV/schema and packaging gate
  remain owned by integration; keep capability `delivery:false` until connected.

## Check record

Targeted Freestyle run before the last collector hardening: 26 tests passed, including
the real-engine resume/C1/fix/C2 test and installed-layout smoke; all eleven isolated
take-the-fix-out/restoration proofs passed; targeted ESLint exit 0. An earlier expanded
neighbor run passed 450 tests (delegate, agent, handoff and plugin parity included).
Pinned Node **24.19.0**, SHA256-verified from the release's own manifest, on a
disposable Freestyle VM: the final implementation's 26 targeted tests and all eleven
take-the-fix-out/restoration proofs passed; `npm run typecheck` exited 0 and
`npm run build` exited 0. The first full `npm test` passed all 349 Vitest files
(6815 tests, 8 skipped) and found exactly two stale exact-key assertions in
`lead-plugin.test.mjs`: the specified tracking fields had intentionally extended
the schemas. Those assertions now pin the **full expanded key lists**, with the
required keys/additionalProperties assertions unchanged. Final pinned-runtime
re-run: all 68 `lead-plugin.test.mjs` tests passed; `npm run typecheck` exited 0;
`npm test` exited 0 (349 Vitest files, 6815 passed/8 skipped; node:test 10653
passed/47 skipped, zero failures). No new test is skipped. The implementation
did not change after its passing build; only these two exact-schema tests and
this handoff note changed.

Logs: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/request-b-final/out/`
(targeted, proof, typecheck, first full suite, build) and
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/request-b-schema-final/out/`
(68-test regression run, final typecheck/full suite). Both Freestyle runners
exited and removed their disposable VMs.

Reproduction commands (heavy commands run on a disposable Freestyle VM):

```sh
node --import ./scripts/testSandbox.mjs --test src/server/requests/*.test.mjs scripts/requestPilot.test.mjs scripts/opencode-v2/request-tools.test.mjs
node --import ./scripts/testSandbox.mjs --test scripts/request-pilot/proof.test.mjs
npm run typecheck
npm test
npm run build
```

Local static verification: `git diff --cached --check` and
`git diff --cached --name-only --diff-filter=AM -z -- '*.mjs' | xargs -0 -r -n1 node --check`
both exited 0 after the whole diff was read.

### Modern Web Guidance

Consulted `sortable-table`, `html`, `security` for the synthetic fixture: semantic
table, real header button, active-column `aria-sort`, live sort announcement,
custom-command click fallback, sandboxed fixed-route target. No production renderer
changed; browser interaction, visual rendering and CSP enforcement were not tested.
