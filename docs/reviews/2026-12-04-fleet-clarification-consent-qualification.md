# Clarification, scoped consent and extraction qualification

Base: `9f34b94f`; branch `implement-both-request-centric-f`.
Owned scope only: request store/engine/extraction/shared read types, their tests,
synthetic recordings and a local recording driver. No renderer, viewer, fixture,
B orchestration, plugin tools, global writer settings or agent files changed.

## Definition of done and behavior

- An ambiguous delivered human instruction stays unassigned with a durable
  server-issued selector and the clarification banner. The next explicit
  disambiguation can resolve only that enrollment's unresolved selector, once.
- Original and clarifying spans survive reopening and appear in scoped context
  and retained detail. Work clarification revises only its intended ask. Foreign
  selectors and repeated resolution refuse without revising another request.
- Notification-only instructions do not revise requested work and cannot become
  execution-dispatch sources. This also applies to a formerly ambiguous
  notification after it has been resolved.
- A notification nomination requires exact current-source coordinates, an issued
  request when applicable, and a registered test target. An independent tool-less
  assessment checks the full human source, not a quoted substring/model claim.
- Clarified notification consent requires both delivered human sources: a real
  original instruction and a current explicit request/target disambiguation.
  A declined assessment leaves the original unassigned, not enabled. Policy
  retains `sourceSpan` plus `clarificationSpan`; no work revision is invented.
- A new ask revision does not inherit old consent. Explicit same-rule reuse
  additionally requires an enabled policy for the exact current candidate
  revision/request and same target. Foreign, missing and stale policies refuse.
- Intent and consent outputs are durably accepted before application. An
  isolated failure after assessment reuses both outputs on reopen, with no
  extra model call, duplicate request or duplicate numeric revision.
  The original intent/consent packet is also pinned by enrollment/kind/source:
  changing target enumeration order cannot create a new logical extraction.
  Current registered-target membership is rechecked before accepting consent.

These are metadata/consent decisions, not deployment permission or proof of
completion. No notification is sent by this change.

## Qualification method and honest red evidence

Synthetic worked-example labels are in
`src/server/requests/fixtures/semantic.cases.mjs`. CI reads actual provider
recordings offline and checks exact packet/prompt hashes, schema version,
contract source hash, expected decisions and request-store projections using
fresh server-issued IDs. No credentials or live provider are available to CI.

The small recording driver is bundled on Freestyle, then run on the signed-in
box through the existing `generateTextStrict` OpenAI-seat/hidden-session path.
That local step is inference I/O, not a local build/test suite. Calls are
tool-less, bounded to two concurrent calls and 20 s each. Only synthetic packet
data is supplied. Auth remains on the signed-in box and is never copied to a VM
or stored in a recording. The probe returned the requested synthetic JSON.

Observed red checks before the corresponding behavior existed:

- Ambiguous source context incorrectly said `resolved`, not `uncertain`.
- Notification nominations were rejected, producing zero requests.
- Notification clarification produced tracking `error`, not a resolved policy.
- The offline gate refused missing real two-pass recordings.
- A later isolated replay check changed registry enumeration order between
  acceptance and application: four model calls occurred instead of the required
  two. Source-scoped packet lookup now reuses the original accepted input/output
  rather than constructing a new extraction from the changed read order.
- The first live 28-case/two-pass round had seven failures: incorrect exact
  character offsets, ambiguous-notification typing and an overly absolute
  filename instruction that prevented a valid prose+eligible-receipt bundle.
- Copyable UTF-16 whole/line coordinates fixed ordinary span counts without
  repairing or loosening any ingestion assertion. A second full recording left
  two failures, both notification-sentence offset arithmetic. Single-intent
  nominations now copy the whole scoped intent range, still independently
  checked against the complete original text.

One initial label was corrected **toward the stronger §4.3 requirement**:
ambiguous notification is `uncertain`, not a discarded `follow_up`. A regression
now requires a pending selector, the banner, both-source resolution and no
dispatch authority. This is not a relaxed assignment assertion: the request ID
and consent stay null until actual clarification. All other original labels
were retained; additional clarified-notification/quoted-original/work-original
cases were added before the final recording. Unqualified diagnostic recordings
are not substituted for the final corpus.

## Verification commands and acceptance coverage

All heavy checks and bundling use disposable `dev-mantaui-fleet-*` Freestyle
VMs through `fs-run.sh`, which removes its own VM even on failure. Tests mutate
only isolated temporary stores, never live user history/stores.

```sh
node --import ./scripts/testSandbox.mjs --test src/server/requests/*.test.mjs
node --import ./scripts/testSandbox.mjs --test src/server/rpc*.test.mjs src/server/requests/*.test.mjs src/server/opencode.test.mjs src/server/safeApiError.test.mjs src/server/fleetHints.test.mjs src/server/handoff/*.test.mjs
npx tsc --noEmit -p tsconfig.server.json
npx tsc --noEmit -p tsconfig.web.json
npx tsc --noEmit -p tsconfig.node.json
npx eslint src/server/requests
git diff --check
```

Coverage:

| Acceptance | Test |
|---|---|
| Unassigned ambiguity → intended mockup revision, CSV unchanged, both sources, reopen | `integration.test.mjs`: “an ambiguous ordinary revision…” |
| Independent consent, request/target scope, revision reset, explicit reuse, quoted text declined | “completion consent needs…” |
| Accepted results replay after pre-application failure | “accepted intent and independent consent outputs…” |
| Ambiguous notification → both-source consent; declined assessment stays pending; no revision/dispatch | “an ambiguous notification is clarified…” |
| Foreign selector/repeated resolution/original-source binding | `store.test.mjs`: “clarification selectors cannot cross enrollment…” |
| Notification-only source never launches work | “notification-only consent neither revises…” |
| Legacy v1 migration adds one selector without rewriting output/hash | “an older v1 uncertain checkpoint…” |
| Exact UTF-16 including supplementary characters/newlines | `extraction.test.mjs`: “the extractor supplies exact UTF-16…” |
| Invented request/target, cross-span, unknown fields refused | “notification nominations reject…” |
| Complete independent assessment; absent/foreign/stale reuse refused | “consent assessments must cover…” |
| Two live recorded passes replay parser/domain results offline, with ambiguity/no unintended revisions | `semantic.test.mjs` |

Final live recording: **OpenAI `gpt-6.1-sol`, schema/prompt version 4, two
independent passes of 32 cases, zero qualification failures**. This includes
64 top-level responses plus six independent assessments of actual intent
nominations: **70 real provider responses**. The immutable raw outputs are in
`src/server/requests/fixtures/semantic.recordings.json`.

Contract SHA-256:
`b35a8581f6b6f11da40159606cefcd299a0c0ff841bfb91a5a7cf2b1982652f2`.
The source hash was checked before copying the generated recording; it was not
hand-written or substituted with fixture model responses. The recording driver
was invoked with `--record --model gpt-6.1-sol --out <owned-cache-file>`.

Final disposable-VM gate on Node **26.13.0**: **810 targeted tests passed,
zero failed/skipped**. The request-only baseline and restored runs each passed
**36 tests**. All **16** deliberate removal/corruption scenarios below went red;
original code/recordings were restored before the passing runs. Three TypeScript
commands and targeted ESLint each exited **0**. `git diff --check` passed.

Logs: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-semantics-final-gates/out/`.
Runner: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-semantics-verify.sh`.
An additional disposable-VM run using CI's Node 24 series, **24.19.0**, also
passed **810 targeted tests, zero failed/skipped**, exit **0**. Exact command:

```sh
npx --yes --package=node@24.19.0 node --import ./scripts/testSandbox.mjs --test src/server/rpc*.test.mjs src/server/requests/*.test.mjs src/server/opencode.test.mjs src/server/safeApiError.test.mjs src/server/fleetHints.test.mjs src/server/handoff/*.test.mjs
```

Node 24 logs:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-semantics-node24/out/`.
No full repository suite/build or installed A/B UAT is claimed.

Removal-proof mapping (all restored green):

| Test | Removed/broken behavior that went red |
|---|---|
| Ordinary ambiguity clarification | Pending selector supplied to extraction |
| Independent consent | Independent confirmation requirement (quoted nomination wrongly enabled) |
| Pre-application recovery | Accepted guard result returned on replay |
| Pre-application recovery | Source-scoped packet snapshot (registry reorder caused four calls, not two) |
| Clarification domain | One-resolution guard |
| Clarification domain | Enrollment scope on selector lookup |
| Clarification domain | Original-source retention |
| Notification-only source | Dispatch exclusion |
| Legacy migration | Backfill selector creation |
| UTF-16 coordinates | Copyable coordinate guide |
| Nomination validation | Registered-target requirement |
| Assessment validation | Current/owned prior-policy requirement |
| Assessment validation | Complete assessment of all nominations |
| Notification clarification | Retained clarification span |
| Notification clarification | Declined assessment leaves original unassigned |
| Offline semantic replay | Recorded ambiguous result corrupted into an unintended revision |

## Remaining gates requiring integration/sibling work

- B must register project-scoped `delivery.listTargets` before consent can name
  a fixture; without it the backend cannot silently invent a target.
- B must consume the pinned policy only with current request revision/target,
  enrollment on, actual independent verification, existing permissions/router
  settings and its durable notification outbox. Consent is not execution approval.
- B dispatch replay/collectors and the artifact worker's verified provenance,
  snapshots/viewer registration remain their separate commits. The advisory
  classification callback alone is still not a durable launch authority.
- Renderer/plugin integration and installed matched-candidate A/B/desktop gates
  remain separate. This does not claim model-driven B review/fix/re-review.
- The recorded OpenAI model qualifies that named model/corpus, not every
  configured writer. Existing global writer settings were deliberately not
  changed; the installed candidate's selected writer must match qualification
  or be separately qualified before founder UAT.
