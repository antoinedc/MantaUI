# Returning to a project in Fleet — clickable exploration

Mode: Operate. Scope: synthetic, local HTML only; not approved for implementation.

A founder returns to a project and needs to continue without asking for status again. Completed chores, a requested artifact, active user impact and scheduled observations currently compete for attention. Success: the founder reaches the requested mockup immediately and can distinguish current evidence from a future check on either visit.

## Inventory and boundaries

- No Fleet screen or Fleet-specific design spec was found in this checkout (`src/renderer`, `docs`). Do not claim pixel-matched Fleet conformance. The shell is provisional; preserve the real Fleet shell when integrating elsewhere.
- Reused: `src/renderer/tokens.css` light/dark palette and type stacks; `docs/screens/session/mockup.html` rail/header anatomy; `ctoWorkCardsView.tsx` status and delivery distinctions; `CtoPanel.tsx` freshness/error principles; `docs/unified-cto-spec.md` §3 shared Manta conversation and §4 evidence context; `docs/cto-outcome-autonomy-spec.md` completion versus verified outcome.
- One-off scheduled checks exist (`src/server/schedule.mjs`); recurring routines are supplied as existing product context in the brief, but their implementation is not present in this checkout. Keep them distinct and include their relevant next observation in the work narrative. The prototype creates neither.
- Artifact opening, booking and replies are local simulations. No API, live history, production records, external assets, storage, telemetry or network access.
- Do not build the fictional repairs product. The inset repair screen exists solely to prove the requested link goes directly to judgeable work.

## New concepts

| Concept | Source | Value | Build consequence |
|---|---|---|---|
| New · return brief | Requested | Impact-first catch-up within the existing project | Aggregate existing project work, artifact references, routines and scheduled checks with explicit coverage/freshness; no new task entity or read/dismiss flag |

The visible New marker applies to the whole proposed brief. Visit/state/theme controls are test chrome, not product settings. Ask Manta is a contextual entry into the existing shared conversation, not a second conversation or newly woken project agent.

## Hierarchy and decisions

1. A direct requested-artifact link plus one sentence. No extra “artifact ready” notification card or status narrative before the link.
2. User-impacting work on visit one; stalled review on visit two. Evidence and next check are on the same item. Future tense never counts as success.
3. Recovered user impact remains visible for the next visit, with observed proof, below the stalled item. Healthy watch remains collapsed and discoverable below active work.
4. Small shipped bug starts collapsed on both visits; no congratulatory headline.
5. Details expand in place. Ask Manta carries project/visit context; mock replies explicitly scripted. No real remediation, dispatch, merge or release action.

This is a judgement call on ordering, not a claim from a user study. Open decision for approval: exact ranking/retention policy for recovered incidents. Recommend retaining a newly recovered user-impacting incident for the next return, but not every successful hourly watch.

## Controls and states

| State | Reach | Expected |
|---|---|---|
| Visit 1 | Top selector | Requested mockup; two blocked builders; isolated test is not release proof; one-off 09:30 check; quiet hourly watch at 10:00 |
| Visit 2 | Top selector | Same mockup; stalled review prominent; verified recovery below it; no suggestion that pending 14:00 check resumed work |
| Loading | Data state | Explicit loading, no empty-success assertion; finish simulated load returns to current |
| Empty | Data state | No records connected; restore example or Ask Manta |
| Partial | Data state | Current work retained; watch coverage missing; last confirmed watch date explicit |
| Refresh error | Data state | Last-known view retained with error, retry restores current |
| Ask error | Ask Manta, error checkbox, submit | Input preserved; explanation and recovery; uncheck and retry |
| Artifact success/disabled | Direct link, choose quote | Visible simulated booking confirmation; action disabled once complete with visible explanation |

All detail rows use non-exclusive native `details`/`summary`; no hidden essential evidence. Links use fragments, back returns to project. Theme preserves visit. Data-state/visit changes deliberately return to the project. Textareas use textContent/value, not user HTML. Refresh failure never clears the last known facts.

## Primitive contract

- `.shell`: 208px rail, remaining project canvas; 160px rail below 850px. Below 600px hide inert rail, retain content. This is a desktop exploration that tolerates narrow preview sizes, not a new web/PWA product.
- `.page`: max 960px; 40px horizontal and 32px top inset; body 14px/1.45, narrative 15px/1.55, metadata 12px, title 24px/600. System fallback if Inter is not installed; no font download.
- Palette snapshot inline for offline portability, from `tokens.css`. Application integration must use live tokens, not duplicate the snapshot. Metadata uses tx3 rather than lower-contrast tx4. Radii 6/8/12px.
- Blue 6px pulsing dot for in progress; amber waiting, green verified, always paired with words. Animation disabled for reduced motion.
- One filled primary only in simulated Ask view. The project’s requested mockup is the strongest navigation link; Ask controls stay secondary.
- Native buttons, links, select and disclosures; visible focus, 24px minimum targets (buttons 32px), labelled textarea; semantic headings without headings nested in summary.
- Guides consulted via telemetry-off CLI: `html`, `accessibility`, `accordion`. Native disclosures beat a library or hand-rolled accordion; no added dependency.

## Must keep for any @dev handoff after approval

Synthetic prototype only until approved. Reuse real Fleet shell, source references and existing shared conversation; no new persistent “read” state. Verify project identity, last observation and next check against real sources. Include routines and schedules separately in aggregation; do not infer no pending work from silence. No builds/full tests on the shared box; Freestyle only. Modern Web Guidance search/retrieve with telemetry off remains mandatory.
