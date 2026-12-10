# Fleet page: where request tracking shows (src/renderer/agents/)

Notes for `src/renderer/agents/`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under `src/renderer/agents/`.

<!-- from "## REQUEST TRACKING RECORDS FACTS, NEVER A WORKFLOW" -->

**Where tracking shows (2026-12-05, spec `docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md`).** Not as requests: Fleet's Projects view draws the
decisions card first (Needs you read only), then each project once as a two-column block (summary | Working now, stacked in a narrow column), Quiet last. A
request reaches the page only as AT MOST ONE plain outcome sentence per project that already has a block, folded into its summary (`fleetOutcomes.ts`: recent,
timestamped, current-revision, plain-text, not a repeat of the summary; else a fact; else nothing; link = existing `ResultActions`). It reads only a complete, current request read (`currentFleetRequests`): while loading, and after a failed, unsupported or stale read (a refresh that failed after a good one keeps its old rows in the client) nothing is drawn and no banner is added; decisions never depend on it. The browser harness `tests/requests/` (`check.mjs`, `realServer.check.mjs`, `prove.mjs`) drives the real FleetPage and ChatPanel; recipe in `docs/reviews/2026-12-05-fleet-a3-and-request-harness.md`. Chat draws no request card,
quote or tracking banner and no longer hides a job's card because a request is linked to it. The box still tracks everything; the request Details timeline and
the Retry tracking button had no place in the approved layout and are gone from the renderer. Never add a block, list or card that grows with the number of requests.

