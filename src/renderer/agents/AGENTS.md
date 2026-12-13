# Fleet page: where request tracking shows (src/renderer/agents/)

Notes for `src/renderer/agents/`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under `src/renderer/agents/`.

<!-- from "## REQUEST TRACKING RECORDS FACTS, NEVER A WORKFLOW" -->

**Where tracking shows (2026-12-05, spec `docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md`).** Not as requests: Fleet's Projects view draws the
decisions card first (Needs you read only), then each project once as a two-column block (summary | Working now, stacked in a narrow column), Quiet last. A
request no longer reaches the page at all (consolidated work, phase 1, 2026-12-10): the second paragraph that folded one outcome sentence into a project's summary, the "Work items" blocks, the Quiet row's work-items line and "More details" were removed, and with them the page's request read (`useFleetRequests`) and `FleetOutcome` / `selectProjectOutcomes`. A project block is its title, first paragraph (`fleetSummary.ts` decides whether a stored summary is plain enough to draw) and Working now. The private request viewer was unreachable from any screen and was deleted (2026-12-10): the renderer client (`requests/client.ts`, `api.ts`, `ResultActions.tsx`, `Requests.css`), the main-process bridge (`requestViewerPolicy.ts`, `requestDownload.ts`, the `requests:download` handler and the frame guard) and the `tests/requests/` harness. The box's `requests:*` channels stay (a versioned contract that older desktops still call); only `requests/contracts.ts` and its test fixture remain in the renderer, for the Fleet fixtures and one chat test. A later outcome card designs its own surface. Chat draws no request card,
quote or tracking banner and no longer hides a job's card because a request is linked to it. The box still tracks everything; the request Details timeline and
the Retry tracking button had no place in the approved layout and are gone from the renderer. Never add a block, list or card that grows with the number of requests.

