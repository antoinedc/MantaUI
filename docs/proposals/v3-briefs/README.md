# v3 Wave 0 briefs (ready for @dev)

Proposal: `docs/proposals/2026-12-14-manta-coordinator-workers-v3.md` on branch `daemons-proposal-v3`, pinned at commit `fad4f636` (read it with `git show fad4f636:docs/proposals/2026-12-14-manta-coordinator-workers-v3.md`). Appendix A (protocol) and Appendix B (state machines, invariants, scenarios) are normative.

| Unit | Brief | Branch | Can start now? |
|---|---|---|---|
| U1 Protocol package | `U1-protocol.md` | `v3/u1-protocol` | Yes |
| U2 Conformance + fault suite | `U2-conformance.md` | `v3/u2-conformance` | Yes, in parallel with U1 (written from the spec, by a different agent; it binds to U1's exports once U1 lands, see the brief) |
| U15 App contract suite | `U15-app-contract.md` | `v3/u15-app-contract` | Yes, fully independent |
| U13 Packaging | `U13-packaging.md` | `v3/u13-packaging` | Yes, fully independent |

All four run in parallel now: 4 agents. U1 and U2 must be different agents (and ideally different sessions with no shared context). U2's final step waits for U1's branch to exist; everything before it doesn't.

On return: each branch goes to @tech-lead for owner review. R1 (contract freeze) = U1 reviewed against U2, plus U15's inventory reviewed against the apps' code. Nothing in Wave 1 starts before R1.

Rules common to every brief are in `_common.md` and are copied into each brief so each stands alone.
