# V2 — hierarchy refinement, not a redesign

Mode: Operate. V1 (`mockup.html`) stays unchanged. Preview: `mockup-v2.html`.

A returning founder needs to identify the next relevant thing without reading a digest. V1 repeats the project narrative above the artifact and gives recovery as much space as the stalled work. V2 succeeds if the focal item is clear on each visit while supporting evidence remains one click away.

## Judgement calls

- Visit 1: the requested artifact is the only featured surface, directly linked with its one-line description. The known preview incident remains visible below it, with current impact and its next check; it is not hidden as a successful check. Assumption: recovery is actively underway and requires no founder decision, so trying the requested artifact is the useful next action.
- Visit 2: the unstarted review replaces the artifact as the only featured surface. The unchanged artifact becomes a plain secondary link. Do not retain a competing featured mockup merely because it was requested earlier.
- Remove the duplicated introductory digest from the default view. This is crossed out here for traceability: ~~project-level prose repeating the featured and secondary items~~. The useful artifact description remains next to its link. A second summary would not add information in these two states.
- Newly recovered impact becomes a short secondary change, not another expanded status card. Its source opens verification details; the unchanged healthy hourly watch and small shipped fix stay closed.
- Flatten the boxed Ask footer to a quiet separator and action. Preserve the shared-conversation affordance and scripted error/input-retention demonstration.
- Expose one short source/time link per consequential claim. Clicking it separates verified observations from explicitly labelled agent commentary. The agent’s “implementation complete” message does not prove a reviewed or shipped implementation.
- Task stages and notable events are tucked into the relevant work disclosure, not a new task board or permanent activity feed. Preserve project identity, shell, palette, 208px rail, light/dark themes, blue running dot, and V1 type/radius vocabulary.

## Inventory / new concepts

New concepts beyond V1: none. Source observations, work stages, event chronology and agent messages already appear in the existing CTO evidence/work patterns and V1 detail rows. V2 only reorganizes their presentation. The existing New return-brief marker remains. No settings, new persisted state, second project conversation, agent, or backend change.

## State contract

| State | Expected |
|---|---|
| Visit 1 | Exactly one `.feature.focus`: directly linked requested artifact. Preview incident is visible secondary content; source at 08:56 and pending 09:30 one-off check remain explicit. |
| Visit 2 | Exactly one `.feature.focus`: stalled review. Source checked 13:28, no reviewer, no release; one-off 14:00 check is pending. Recovered builders are concise; unchanged artifact is a plain link. |
| Quiet checks | Small shipped fix and healthy routine start collapsed; last result/source and next run inside. Recurring and one-off work remain distinct. |
| Work details | Task list and notable events expand in place. Implementation completion remains an agent claim until separately verified. |
| Source details | Local route, observation timestamp, source kind and separate Agent commentary. Back returns to the same visit. All references are invented, never live-service links. |
| Loading / empty / partial / refresh failure | V1 controls retained. Missing read never means empty success; partial keeps the same cached observation; failed refresh preserves last-known claims with warning. |
| Artifact / Ask | V1 interaction retained: direct mockup, visible simulated booking confirmation; question preserved on simulated error and retry. |

## Exact refinement primitives

- `.feature.focus`: existing featured-card shell, 24px inset (20px narrow); one 20px/600 heading, 13px explanatory line and 12px source link. No colored edge, metrics, columns or extra dashboard sections.
- `.secondary`: 14px/600 work title, 13px supporting text, 12px source. Only one meaningful change per paragraph. Work details and successful checks use native non-exclusive `details`/`summary`.
- Source links are underlined/dotted and keyboard-focusable; no hover-only provenance. Source view uses a semantic definition list. No headings or links inside disclosure triggers.
- Wide: V1 rail and reading width. Narrow: V1 rail collapse, natural text wrapping, no reordered CSS flow. All controls remain native and all source routes return to project. No added dependency or imported asset.
- Guides retrieved with telemetry disabled: `content-first-noise-reduction`, `html`. Native disclosures beat a library/custom accordion. Impeccable `distill` and `craft-floor` applied to remove repetition, not identity.

## Approval / handoff

Prototype only; @dev waits for approval. Recommendation to validate: does a failed handoff outrank an unchanged requested artifact on the next return? V2 chooses yes. No claim of measured task-time improvement or exact Fleet conformance: Fleet implementation remains absent in this checkout. Keep V1 for comparison.

Any implementation must verify sources and freshness against real records, not rephrase agent commentary as verified state. No production edits. Heavy checks and visual runs remain Freestyle-only; frontend implementers must repeat telemetry-off Modern Web Guidance search/retrieve.
