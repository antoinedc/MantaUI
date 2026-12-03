# Request pilot persistence checkpoint — not a shipped feature

This directory is an **internal, unwired implementation checkpoint** for
`docs/superpowers/specs/2026-12-03-request-centric-fleet-pilot.md`.
It does not make the box advertise `answers:true` or `delivery:true`.
Neither founder script A nor B can run from this checkpoint. Do not merge or
release it as the combined pilot.

## Implemented here

- Lazy, separate SQLite metadata store through `statePath`, private directory
  and file modes, short transactions, no OpenCode DB writes or job-store reads.
- Enrollment/successor identity, reserved vs delivered positive-human intake,
  exact UTF-16 intent spans, stable request IDs and numeric human revisions.
- Pending source binding, persisted operation/attempt/child/prompt/result IDs,
  conflicting-input refusal, unresolved-operation exclusion and unknown states.
- Durable evidence journal and explicit reference edges. Agent context is
  limited to an enrolled chain, or one bound attempt plus its input closure;
  sibling request/attempt output is not inferred from parenthood or recency.
- Review/finding reference checks, independent clean-tree identity checks and
  explicit C2 resolutions of findings actually supplied to the fix.
- Signed, scoped evidence cursors invalidated by a changed watermark; retained
  reads with tracking off; no automatic metadata pruning.

`store.test.mjs` exercises these interfaces using isolated temporary files.
The review/fix/re-review test is a **store-level simulation**, not proof that
a resumed model autonomously calls the real tools or launches those jobs.

## Authority boundary

Do not expose `enroll`, `reserveHuman`, `delivered`, `classify`,
`reserveOperation`, `transitionOperation` or `recordEvidence` directly to a
model, renderer or generic HTTP endpoint. They accept facts from the future
authenticated engine/collectors, not facts they independently establish.
In particular, `recordEvidence` is not a trusted runner, snapshot collector,
review tool-call verifier or deployment gate. Storing a build/deployment/
verification record currently makes **no** "working" projection.

The read values here are internal persistence values, **not** the complete
§8 `RequestRead`/`RequestDetail` wire contract. List/context pagination, unified
attempt/evidence sequencing, full shared schemas and read transactions still
need completion before a route can expose them. The schema version is a
development version, not an installed release manifest.

## Required continuation before combined acceptance

1. Shared AJV schemas/runtime dependency and qualified two-pass recorded
   semantic fixtures; extraction queue and chronological catch-up/checkpoints.
2. Intake integration at send/admission/delivery, successor wiring, actual
   invocation matching and durable replay lookup **before consume** in all
   instrumented dispatch paths. Plugin tools, twins, inventory and guidance.
3. Delegate's matching durable reservation **before worktree effects**, same
   preallocated launch IDs, strict two-store recovery, permission checks,
   revision-based worktree start and immutable snapshot/terminal collectors.
4. Receipt snapshots for actual file/page invocations, safe authenticated
   resolve/content/download routes, HTTPS private tickets and isolated desktop
   viewer/navigation enforcement. No CSP widening or token in the iframe URL.
5. Evidence-backed delivery reducer and independent trusted fixture helper,
   exact-build human confirmation, C1 review barrier, all pinned checks,
   target-generation/lease receipts, notification outbox and uncertainty.
6. V5 Fleet/chat request surfaces, honest capability/enrollment controls,
   shared connection-generation fencing, retained details/history and feedback.
7. Packaged candidate diagnostics, automatic upgrade/install tests, real
   runtime/desktop security gates and one matched candidate for founder A/B.

Founder UAT must use ordinary flows and desktop reconnect only. Forced
crashes, pruning, corrupt stores and missed-hint injection remain isolated
from the founder's shared server/jobs, on the same eventual candidate build.
