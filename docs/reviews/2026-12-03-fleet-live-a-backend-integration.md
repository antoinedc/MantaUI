# Live A backend integration handoff

Base: `bb26a913`, branch `implement-both-request-centric-f`.
Scope: server wiring, enrollment/intake/attribution, receipt association, scoped
read contracts, verified agent context, shared Fleet hint and server reconnect.
This does not claim installed founder UAT or combined A/B delivery support.

## Runtime changes

- `index.mjs` creates one request engine/store, installs the real prompt
  observer, wires existing authenticated RPC/HTTP dispatch, subscribes before
  reconnect reconciliation, uses the verified handoff successor callback,
  and runs a bounded enrolled-session sweep. One existing `agentFleet` hint
  is coalesced at one second, without private payloads or a new event family.
- `rpc.mjs` reserves a stable message ID before ordinary admission. The
  server-set human origin still wins over client fields. CTO/internal and
  unregistered paths keep their existing behavior. Cancellation only records
  an authoritative cancelled outcome.
- `opencode.mjs` observes reservation and accepted/refused/unknown outcomes at
  the one real V2 prompt chokepoint. The canonical timeline reader has an
  opt-in record-metadata extension; existing readers keep the old response.
  Attribution does not delay a subsequent ordinary/steer prompt.
- `requests/engine.mjs` serializes per enrollment, persists exact accepted
  model output, freezes completed-source candidate context, rechecks pending
  assistant IDs, and handles timeline gaps without falsely advancing coverage.
  Store-write faults retain old data with a safe error label even when writing
  that label to SQLite also fails.
- `requests/extraction.mjs` uses AJV for unknown-field rejection and bounded
  input/output validation, exact UTF-16 spans, issued identities and receipt
  ownership. AJV 8.20.0 is a direct runtime dependency because the normative
  spec chooses it; provider signing and the existing cheap writer are reused.
- `requests/store.mjs` adds durable queue/source/answer/receipt/read metadata
  without altering the OpenCode store. Ordinary tool receipts are associated
  using canonical consumed-human segments and actual assistant tool-call IDs;
  original producer identity remains unchanged. Receipt input ordering is
  explicit, so assigning a receipt cannot silently change its extraction key.
- `requests/routes.mjs`, `src/shared/requests.ts`, `src/shared/api.ts` define
  v1 scoped reads and safe errors. Unregistered capabilities are unsupported,
  not fake empty data. Private viewer/delivery adapters remain unavailable.

## Checkable acceptance and regression tests

All new tests use isolated stores. Model answers are scripted fixtures, not
claims about live-model semantic quality. `opencode.test.mjs` drives the real
RPC → V2 sender → canonical mapper → request engine path with a transport
fixture; it does not call the persistence projection directly to create an
answer.

| Acceptance | Test |
|---|---|
| Real chat send, canonical human delivery, normal answer, no extra job/prompt | `opencode.test.mjs`: “ordinary chat RPC through the real V2 sender…” |
| Tracking write fails but chat still sends; retained report visibly stale | Same test, injected isolated SQLite write failures |
| Reserve precedes actual POST; accepted/refused/unknown remain distinct | `opencode.test.mjs`: “the live V2 prompt chokepoint…” |
| Canonical user/assistant/idle identities, old reader compatibility | `opencode.test.mjs`: “request catch-up can opt into canonical…” |
| Overlapping asks, separate finding/file bundles, one human revision, CSV unchanged, reopen without another model reply | `requests/integration.test.mjs`: “ordinary RPC chat creates two overlapping requests…” |
| Cancelled, generated and unknown-origin input creates no request; subsequent ordinary chat works | “cancelled, app-generated and unknown-origin…” |
| Missing history holds scan checkpoint; repair resumes; failed refresh retains report | “an incomplete timeline holds its checkpoint…” |
| Context requires the actual running empty-input tool call, with scoped issued IDs | “agent context is fresh…” |
| Malformed attribution/foreign receipt refuses without an answer | “a malformed model result cannot attach…” |
| Slow bookkeeping cannot block an overlapping steer send | “a slow attribution model cannot block…” |
| Earlier-step receipt joins final prose; original producer retained | “a private receipt from an earlier tool step…” |
| Already-scanned unfinished reply can complete later and reconnect recovers it | “reconnect rereads unfinished assistant IDs…” |
| One reconnect page preserves the old answer before a later delivered revision | “one reconnect page retains the earlier answer…” |
| Actual admitted successor, Tracking off retained details, foreign conversation off | “an admitted successor retains enrollment…” |
| Scoped pinned read pages, stale/foreign cursor refusal, metadata/finding retained after expiry | “public list pagination pins its scope…” |
| Unsupported runtime is explicit, never fake empty pilot | `rpc.requests.test.mjs`: “an unregistered request backend…” |
| Actual RPC rejects unknown fields/malformed JSON safely | “the actual request RPC rejects unknown fields…” |
| Actual RPC preserves a safe failure instead of empty success/raw paths | “the actual request RPC preserves a failure…” |

The original 14 store tests remain separate evidence for bound evidence
closure and request identity, **not** autonomous model review/fix proof.

## Observed red checks

- The first unsupported-RPC test returned `null`, not the required unsupported
  capability envelope, before registration existed.
- Reconnect initially changed answer IDs/record revisions. Captured candidate
  context and explicit receipt ordering remove the changing input; an isolated
  SQLite reproduction confirmed that the enrollment/request index changes
  unsorted receipt order when assignment changes.
- An already-scanned unfinished reply initially returned no answer after its
  completion. Durable unfinished-ID reads repair this exact symptom.
- A reconnect page containing an answer followed by a human revision initially
  lost the earlier answer from history. Earlier completed sources are now
  attributed before the next delivered human source changes their candidates.
- TTL metadata initially still said `available` after expiry; reads now expose
  `expired`, retaining the finding/hash without inventing a checked timestamp.
- An isolated write failure initially left Tracking `current`; the live sender
  now records a read-side error independently of a successful SQLite write.
- The adjacent handoff conformance check caught a changed `const` declaration;
  the existing assertion was kept and the implementation preserves it.

Final targeted commands run on disposable Freestyle VMs (the runner ships the
uncommitted tree, installs with `npm ci --no-audit --no-fund`, and deletes the
VM through its cleanup trap):

```sh
node --import ./scripts/testSandbox.mjs --test src/server/rpc*.test.mjs src/server/requests/*.test.mjs src/server/opencode.test.mjs src/server/safeApiError.test.mjs src/server/fleetHints.test.mjs src/server/handoff/*.test.mjs
npx tsc --noEmit -p tsconfig.server.json
npx tsc --noEmit -p tsconfig.web.json
npx tsc --noEmit -p tsconfig.node.json
npx eslint src/server/requests src/server/rpc.mjs src/server/index.mjs src/server/opencode.mjs src/server/opencode.test.mjs src/server/rpc.requests.test.mjs src/server/safeApiError.mjs
git diff --check
```

Final Freestyle gate: **799 targeted tests passed, zero failed/skipped**.
All three TypeScript commands and targeted ESLint exited **0**. All **19**
removal scenarios below went red; restored code then passed **209** tests
covering every new test plus the request-store and V2 sender neighbors.
The successor removal specifically refused `Source not found`, and the bundle
removals failed when required output was absent; these were behavioral failures,
not syntax/import failures. `git diff --check` also passed locally.

Logs: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-integration-verified/out/`.
Runner: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-integration-proof.sh`.
No full repository suite/build is part of this round, as requested. No red
test remains in the final targeted gate; installed/live-model gates remain
explicitly unrun, not presumed passing.

Removal-proof targets (each test is then rerun with the original code restored):

| Test | Removed/broken behavior |
|---|---|
| Unregistered backend | Request RPC registration |
| Unknown fields/JSON | Route input-object guard |
| Safe RPC failure | Safe domain-error wrapping |
| Live prompt chokepoint | Pre-POST observer |
| Canonical boundaries | Opt-in canonical record metadata |
| Real V2 path | Positive-human source admission |
| Overlapping bundles | Atomic answer-bundle persistence |
| Generated/unknown input | Positive origin requirement |
| Timeline gap | Incomplete-history fence |
| Agent context | Actual running-tool invocation guard |
| Malformed attribution | Visible attribution failure state |
| Slow writer | Send/background-bookkeeping independence |
| Cross-step receipt | Canonical eligible-receipt lookup |
| Unfinished source | Exact unfinished-ID reread |
| Successor | Recorded enrollment-chain extension |
| Expiry | Known TTL availability projection |
| Write failure | Read-side error when SQLite cannot persist the error |
| Foreign conversation | Conversation-scoped tracking banner |
| Catch-up chronology | Earlier answer attribution before later human revision |

## Integration obligations still outside this commit

The artifact storage/viewer/receipt-capture worker, renderer worker and B
orchestration/fixture worker retain their assigned paths. No edits were made
to their modules, plugin tool schemas, renderer, desktop permissions or global
agent settings. Registration signatures and remaining boot integration are in
`src/server/requests/README.md`.

- Install the independent artifact adapter and real verified tool receipt
  capture. Add only its validated ticket route's exemption, no-CORS and
  redaction, after its security gates pass. No auth exemption was added here.
- Install B's verified dispatch/replay/collector/reducer/fixture modules and
  project trusted delivery/notification facts into these reads. The advisory
  classification callback is not a durable launch/recovery authority.
- Extend intent target/notification/clarification semantics and qualify the
  required two-pass recorded semantic corpus. This answer-only extractor
  deliberately records no completion consent; ambiguous intake remains visibly
  partial rather than choosing an ID. Over-cap/unsupported semantic cases
  refuse tracking instead of pretending completeness.
- Connect the renderer/shared reconnect fence and plugin tools. Test actual
  desktop controls, installed same-candidate A/B and runtime model-driven B
  review/fix/re-review. Transport fixtures do not establish those outcomes.

No merge, push, PR, deploy or publish was performed. Freestyle test VMs are
short-lived and owned by the runner's cleanup trap; no live store was used.
