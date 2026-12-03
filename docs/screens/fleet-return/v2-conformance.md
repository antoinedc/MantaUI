# V2 conformance — 2026-12-03

## Scope

`mockup-v2.html` is a synthetic-only, offline refinement of V1. `mockup.html`, its existing checks and captures are unchanged. No production source, server state or actual project records are modified.

## Expected visual result

- Same V1 light/dark palette, rail, project heading, spacing system and status vocabulary. No rebrand or additional dashboard columns.
- One featured surface in either visit. Morning: requested artifact with direct link and one-line description. Afternoon: stalled review with current state and pending next check.
- No repeated overview paragraph. Secondary recovery and unchanged mockup use short lines rather than competing feature cards.
- Healthy recurring watch and minor shipped fix remain collapsed. Tasks and notable events are local to the relevant work disclosure. Source/time is visible without expansion; agent commentary is identified separately in source details.
- V1 font fallback remains accepted for self-contained portability. The shell still cannot be claimed to match an unavailable Fleet implementation.

## Static checks

- Standalone JavaScript syntax checked.
- No resource imports, external URLs, network calls or persistent storage.
- V1 file and check byte-equivalence verified against `879ab18e`.
- All colors and font stacks inherited from V1; the added CSS changes type hierarchy, emphasis, spacing and containment only.

## Browser verification

Targeted check: `check-v2.mjs`. Ran successfully on a disposable Freestyle VM, not the shared box. Covers focal-item count/order, source routing and claim separation, task/events disclosure, native keyboard disclosures, artifact booking/back, Ask error/retry/input retention, data states, four widths and reduced motion. No page errors. VM deleted by the runner after completion.

- Wide/narrow widths checked for overflow: 1440, 1024, 760, 390px. Wide captures are 1280px; narrow captures are 390px.
- Visually inspected both visits, both themes, wide and narrow (all eight PNGs under `verification-v2/out/`). The featured link/review remains the first meaningful item after the project heading; secondary changes do not compete. No text clipping or horizontal overflow. Narrow review heading wraps naturally, without shrinking type.
- Disclosures and source/Ask routes passed interaction checks; keyboard Enter expands/collapses the shipped-fix disclosure. Pending next checks do not imply verified recovery or resumed work.
- Verdict: matches the V2 hierarchy contract in `v2-decisions.md`. Palette, shell and status vocabulary remain V1. No further visual changes required after inspection.
- Limitations: no native app run, screen-reader test, live records, user study or exact Fleet comparison. This is a clickable local HTML exploration, not production implementation. No hosted page was published.
