# Needs you: answer inline — rendered screens

`app-*.png`: the built demo renderer (dark, 1440 px wide) with the four questions of the mockup answered by stubbed tracker calls (`capture.mjs`).
`mockup-*.png`: the approved mockup (`../2026-12-14-needs-you-answer-inline-mockup.html`), design notes hidden, same viewport.

Regenerate: `npm run build && node docs/superpowers/specs/needs-you-screens/capture.mjs <out-dir>` (on a Freestyle VM with Playwright's Chromium).
