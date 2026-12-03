# Combined Fleet pilot — implementation checkpoint

**Status: incomplete, not founder-testable, not ready to merge/release.**
Base: current main `e5fd8c1e`. Normative spec imported from `db00a5a6`, V5
from `a849dd26`, round-two review from `57729428`. The spec now includes the
lead's durable scoped context and isolated-fault-UAT clarifications, the
pure-module verifier choice (Opus S1), and untracked root exploration (S2).

## Acceptance actually exercised

Command: `node --import ./scripts/testSandbox.mjs --test src/server/requests/store.test.mjs`.
All store tests use synthetic, temporary SQLite files, never shared server,
OpenCode, provider, agent or job state. They are **partial domain coverage** of
G1/G2/G4/G5, not full acceptance of those gates.

| Store test | Initial red / take-the-change-out proof observed |
|---|---|
| Resumed lead reads issued source/operation/attempt IDs | Context absent initially; removing returned request rows loses the request ID |
| Bound child rejects sibling request data | Enrollment-wide evidence read exposed the sibling evidence ID |
| Explicit input evidence closure | Removing persisted reference edges loses the revision behind the input finding |
| Old child stays on its ask revision | Reading current request revision gives 2 instead of bound revision 1 |
| C1 → fix → C2 with IDs obtained from reopened context | Omitting resolution persistence leaves the finding open |
| C2 cannot resolve an unaddressed finding | Removing fix-input membership check accepts the unrelated resolution |
| Durable paged evidence and scoped cursors | Evidence read absent initially; reversing journal ordering returns the wrong first ID |
| Pending first dispatch and unknown replay after tracking off | Applying enrollment enablement before duplicate lookup refuses the retained outcome |
| Disable cancels intake and prevents unlaunched effects | Removing the launch enablement guard permits a new effect while off |
| Corrupt/newer isolated state preservation | Removing the version guard produces a raw missing-table failure instead of explicit unsupported version |
| Duplicate intake/classification/evidence | Unconditionally advancing the watermark turns a replay into a new mutation |
| Actionable missing-source refusal | Removing the source guard attempts to bind undefined into SQLite instead of returning REQUEST_REQUIRED |
| Whole-context 64 KiB budget | Not charging duplicate revision categories allows an oversized context |
| Registry slug identity | Removing the shared slug validator accepts a display name as project identity |

Each named removal was restored, and the complete targeted file passed again
after restoration. Check final VM logs for full repository checks; passing
repository checks does not imply the unwired feature is complete.

## No A/B or installed-candidate claim

- **A1–A5:** not passed. No live ordinary-chat extraction, request Fleet/chat
  UI, receipt snapshots, private viewer or receipt-scoped desktop download.
- **B1–B6:** not passed. Store-level reference/recovery checks exist, but no
  live tools, delegate adapter, actual reviewed snapshot collector, fixture
  controller/deployment/verifier or scoped completion outbox is connected.
- **G1–G8:** partial synthetic store coverage only. No live model recording,
  pinned-runtime launch recovery, real desktop/CSP security, packaged update
  or matched candidate installation gate has run.
- The autonomous resumed-lead requirement still needs proof through real
  tool invocation/dispatch, not just the store-level simulation committed here.
- No production deployment authority, permission bypass, new agent, provider
  credential, setting change, public artifact or notification was introduced.

## Opus round-two disposition

- S1/S2: settled in the normative spec; their runtime implementation is pending.
- Obligation 1: actionable refusal tested at the store boundary; live handoff,
  tool description and synced guidance still pending.
- Obligation 2: revision-based worktree start pending.
- Obligation 3: clean-tree resolution checks exist; commit instructions,
  real snapshot capture and blocked uncommitted-output state pending.
- Obligation 4: ticket routes/auth/upgrade exemption/log redaction/viewer pending.
- Obligation 5: durable duplicate lookup exists internally; before-consume
  integration into the real agent/delegate engines pending.
- Obligation 6: founder's actual permission policy/UAT not inspected or changed.
- Obligation 7: direct runtime AJV dependency and per-architecture package
  verification pending; no dependency was added in this checkpoint.

No PR is opened: the job's explicit final instruction reserves that decision
for the lead/user. No merge or deploy was performed.

## Verification run

Freestyle runner: `~/.local/bin/fs-run.sh mantaui-fleet "$PWD" '<job>'` on
`freestyle/ubuntu-lg`, synthetic state only, SHA-checked Node **24.19.0**
(the packaged runtime), `npm ci --no-audit --no-fund`. The runner's exit
receipt is `requests=0 typecheck=0 test=0 build=0`.

| Exact command in `/work` | Observed result |
|---|---|
| `node --import ./scripts/testSandbox.mjs --test src/server/requests/store.test.mjs` | 14 passed, 0 failed |
| `npm run typecheck` | exit 0 (all three tsc projects + ESLint) |
| `npm test` | exit 0; Vitest 349 files / 6,815 passed / 8 skipped; node:test 10,641 passed / 47 skipped |
| `npm run build` | exit 0; main/preload/renderer bundles built |

The Freestyle archive is not a git checkout: history-dependent conformance
checks explicitly skipped, along with existing conditional skips. This is
not a visual-conformance, packaged-install, live-tool or founder-UAT result.
Only the targeted store file ran locally (Node 22.22.2, 14 passed). No full
test/typecheck/build ran on the shared box. `git diff --check HEAD` was clean.

Retained local logs:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-pilot-checks/out/`.

## Normative behavior checklist

This matrix is deliberately stricter than "unit tests green": no full FR is
claimed complete while its runtime/public interface is absent.

| Requirement | Checkpoint coverage / still missing |
|---|---|
| FR-001 identities | Internal request/ask/record/operation/attempt IDs; registry authority/aliases not integrated |
| FR-002 enrollment | Internal enrollment/off/successor boundary tests; actual led-chat/project checks and UI absent |
| FR-003 ordinary intent | Exact accepted spans/revisions; semantic writer, chronology and ordinary-flow extraction absent |
| FR-004 first dispatch | Pending source resolution/no sole-request fallback; verified calling-tool context and actual dispatch absent |
| FR-005 one launch or none | Single-store reservation/replay/unknown tests; delegate-side reservation and strict effect reconciliation absent |
| FR-006 checkpoint repair | No real timeline/inbox checkpoint or reconnect reconciliation yet |
| FR-007 store/extraction | Separate private SQLite journal; answer tables, extraction queue and shared AJV schemas absent |
| FR-008 child provenance | Own-attempt/input-closure reads; verified spawning edges and terminal/prune collectors absent |
| FR-009 immutable bytes | No file/page receipt collection or snapshot recovery yet |
| FR-010 private viewer | No resolve/content/ticket/download/viewer implementation yet |
| FR-011 evidence | Stored references and C2 finding resolution checks; actual immutable tree/build/runner provenance collectors absent |
| FR-012 delivery | No evidence-backed delivery projection; no "working" claim is emitted |
| FR-013 notifications | No scoped consent/outbox/router integration; existing pushes untouched |
| FR-014 shared read | Internal detail/evidence/scoped-context values; complete wire schemas and paging still missing |
| FR-015 hint/fence | No shared Fleet/chat connection-generation/read fencing yet |
| FR-016 errors/compatibility | Internal safe domain errors; class-1 routes/capability fallback not connected |
| FR-017 installed fixture | No candidate diagnostics, packaged helper or installation/UAT result yet |
| FR-018 permissions/activation | No activation/barrier/verifier adapter; actual permission policy untouched |
