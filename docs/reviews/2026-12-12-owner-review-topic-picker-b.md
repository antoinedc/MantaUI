# Owner review — PR #1908, topic picker B · By status

Reviewer: @tech-lead · 2026-12-12 · PR head `b39db30f` (branch `build-topic-picker-b-by-status`), reviewed merged with current `main` (`02121f87`, includes #1906) at `owner-review-pr-1908-topic-picke`. Not merged.

```
VERDICT: CHANGES (one blocking, small)
COMMIT: b39db30f (+ main 02121f87 merged cleanly, no conflicts in this PR)
CORPUS: n/a (renderer-only; checked with 157 targeted tests, web typecheck, 317 box topic tests, and a real-browser render: docs/reviews/pr-1908-render/)
UNVERIFIED: the real packaged desktop (Electron 31 = Chromium 126) — rendered in current Chromium with the native anchor rule switched off to take the Chromium-126 path; VoiceOver/NVDA behaviour; a narrow (<900 px) window
```

## What the user asked, and whether it is built

"B by its status", as mocked: three buttons above the box (waiting on you / in progress / open) with counts and the sidebar's dots; zero groups hide; each opens a list just above it with full titles and one line each; waiting topics say what they wait on, with an Answer button; the "Replying in … ×" chip keeps the selection. Built, and it looks like the mockup (screenshots below). The chip row and its scroll machinery are gone (−1,500 lines, +830).

## Findings

### 1. BLOCKING — "Answer" is offered on topics that ask nothing

Evidence (render, `shots/native-1280-light-2-waiting.png`): with the richer fixture, "Newsletter signup form — *"Wire the signup form" was stopped*", "Invoice export — *"Invoice export" never started — nothing ran*" and "Deploy the staging build — *needs your OK*" all carry a red **Answer** button. `TopicStatusBar.tsx:252` shows it for every waiting topic except `kind === "tracker"`. On the box, `kind: "failed"` covers four different things (`core.mjs:234`, `endedWorkText` at `core.mjs:34`): a task that stopped with an open decision question (answerable), and a task that failed, was stopped, or never started (nothing to answer — the person can only look, retry or dismiss). Pressing Answer on the latter just focuses a topic that has no question in it.

Why it blocks: #1906 exists so that the app only says "waiting on you" when there is a real open decision; the picker is the most prominent place those items are listed, and a red call-to-action on "never started — nothing ran" re-introduces the false promise one layer up. The cost is small and the damage is on the exact list the user asked to make readable.

Cause: the renderer cannot tell the answerable `failed` from the others — the wire carries `kind` and a text, not whether a decision is open. (The `permission` and `question` kinds are answerable; `tracker` has its Needs-you item; `ask` is a finding to review.) Do not guess from the text.

What would pass:
- The box says it: `TopicWaiting` gets an optional `decision?: true`, set in `core.mjs` where `kind: "failed"` is built **only when `f.isDecision(lastJob)`** (the same value already used there for the text). Mirror it in `src/shared/topicsWire.ts` and `docs/specs/consolidated-work/phase-3-4-contract.md` (same path `workKey` took in #1906).
- The renderer shows **Answer** only for `question`, `permission`, `ask`, and `failed` with `decision === true`. Every other waiting row has no second button; the row itself is still one press to the topic (that is already the tracker behaviour). A box that predates the field sends no `decision`, so such a `failed` row simply has no button — a safe degrade.
- Tests: a box test per case (decision-blocked → `decision: true`; failed with an error, stopped, never started → absent); a `TopicStatusBar` test per kind, one row each, asserting which have Answer.
- Not allowed: matching the line's words ("needs your decision", "stopped") in the renderer.

### 2. NOTE — Deviations, judged against the mockup and the user rule

All four deviations leave out something the mockup showed; none adds a control. The user approved B as mocked, so omitting is safe under the rule; judgement per item:
- **Answer does not flash the question.** Acceptable. With a topic focused the chat shows only that topic, so the question is the screen (`shots/native-1280-light-4-answered.png`). But focus lands on the "waiting" status button (measured: `activeElement = manta-status-btn` after Answer, all themes/widths), not on the question. A keyboard user has to Tab to reach what they came to answer. Optional later improvement, not required to merge: focus the topic's question card once the plumbing exists.
- **Needs-you-backed (tracker) rows have no "Open it".** Acceptable for this PR: the mockup's button opened the item in Fleet → Needs you, which is a navigation this PR has no seam for. Without it the row focuses the topic, where nothing is actionable. File as a follow-up (open the Needs-you item from the row); do not fake it.
- **Open rows omit "· 3 d ago".** Acceptable but a pity: with 15–48 open topics the age is the only thing that tells rows apart. `whenLabel(updatedAt)` already exists in `model.ts`; adding it to `subline` for `open` is a one-line change if @dev wants it in this round (not required).
- **Pressing the current topic's row does not toggle it off.** Correct call. Verified in the browser: pressing it keeps the selection; the "Replying in … ×" chip (and Esc) leaves. The mockup's toggle on a list row was an artefact of its shared `pick`.

### 3. NOTE — Long waiting lines wrap (≤3 lines), they do not clip with an ellipsis

The brief asked to check clipping. The box caps the line at 160 characters (`core.mjs:15` `LINE_MAX`, `clip` in `endedWorkText`), the waiting subline is `white-space: normal` (as in the mockup), and the render of a 160-character "needs your decision: …" line shows three wrapped lines inside the row (`shots/native-1280-light-2-waiting.png`). Titles do clip with an ellipsis (`shots/native-1600-dark-2-open.png`). Readable and bounded; wrapping is better than clipping here because the line is the whole point. Keep.

### 4. NOTE — Three places say "what a topic waits on" three ways

`TopicStatusBar.subline` uses `waitingWords` (new, `model.ts:49`); `AllTopicsPanel.rowSub` (`AllTopicsPanel.tsx:25`) and `TopicCard.StatusLine` (`TopicCard.tsx:89`) still print a bare "Waiting on you" when the box sends no text — the very case the proposal doc named as the envie complaint. Use `waitingWords` in those two (one-line each). Also `rowSub`/`subline` are near-twins; that is two, not yet three — do not factor.

### 5. NOTE — modern-web-guidance compliance: passes

Checked against the `viewport-aware-dropdowns` and `toolbar` guides (retrieved today): `role="toolbar"` + label; one tab stop with manual roving **and** `focusgroup="toolbar wrap"` kept in markup, manual keys installed only when `focusGroup` is absent (matches the guide's fallback); real `<button type="button">`; `aria-expanded`/`aria-controls` on the triggers, no `aria-haspopup`; popover is `popover="auto"` set as an attribute; positioning `position-area: block-start span-inline-end` with `position-try-fallbacks` inside `@supports (position-area: …)`; the script placement (`placeFloating`) only where `CSS.supports("position-area", …)` is false; logical keywords only; 28 px targets; visible focus ring. Two small gaps, neither blocking: hover styles are not wrapped in `@media (hover: hover)` (same as the old chips), and the native-`focusgroup` branch (`hasNativeFocusgroup`) cannot be exercised on the desktop's Chromium 126 — it is guide-mandated, harmless, and untested in a real browser.

### 6. NOTE — Real-browser render: works at all desktop widths, both themes, both positioning paths

Run on a Freestyle VM (deleted), current Playwright Chromium against `npm run build`, a richer demo fixture applied on the VM only (7 waiting incl. 160-char line, stopped, never started, permission, tracker, finding; 15 open with long titles). Script and fixture patch: `docs/reviews/pr-1908-render/{render.mjs,richer-demo.patch.mjs,job.sh}`. Screenshots (28 files, 1280/1600 native, 1280 fallback, 1000 selected): `docs/reviews/pr-1908-render/shots/`; full measured log `shots/render-log.txt`.

Measured, 1000/1280/1600 px wide × light/dark × native and Chromium-126 path (the native `position-area` rule stripped and `CSS.supports` stubbed false): the list sits 6 px above its button, inside the viewport, same coordinates on both paths; first row takes the focus on open; clicking another group's button switches the list (one popover open); Esc closes the list and returns the focus to the button; **Esc inside a list with a topic selected closes only the list, the selection stays**; pressing the current row keeps the selection; the "Replying in …" chip truncates its title with an ellipsis at 1280 and does not push the buttons. 7 waiting rows fill the 440 px list and scroll inside it. Tests: 12 files, 157 passed (topics folder, both ChatPanel topic suites, demo topics); web typecheck clean; box topics tests 317 passed.

### 7. NOTE — #1904 (job cards per topic) conflicts with this PR

`git merge-tree` of this branch with #1904's head `5af88889`: a content conflict in `src/renderer/topics/useProjectTopics.tsx` (the import line: this PR swaps `TopicChips` for `TopicStatusBar`; #1904 adds `focusedJobKeys` to the next line) — trivial. The real one is semantic: #1904's new `ChatPanel.topics.test.tsx` cases drive topics with `chipsEl()[i].click()`, which no longer exists after #1908; they must switch to the new `pickTopic` helper. Whichever merges second carries that port. Recommend #1908 first (it is the visible change and its fix is small), then #1904 rebases.

### 8. NOTE — Visual baselines are stale

`tests/visual/screens.visual.ts-snapshots/topics-{two,back,focus}*` (pixels and `.aria.yml`) still show the chip row. CI does not run the visual gate (`ci.yml` BET-602 comment), so nothing fails, but the committed expectations are wrong. Regenerate with `npm run visual:update` on the same kind of runner as the existing baselines, then review each diff against the screenshots above; only `topics-*` files may change.

### Self-check (my own #1906 note)

My #1906 review said the picker should not offer Answer on topics that ask nothing — the build confirms the problem is real and is wider than that note: it also needs the box to say which `failed` items hold a decision (finding 1). No other part of my earlier note was contradicted.

## NEXT — @dev brief (same branch, same PR)

> **To @dev.** Goal: in PR #1908, make the red "Answer" button appear only on waiting topics that really ask the person something, finish the small consistency fixes, and refresh the stale visual baselines.
>
> **Read first:** `docs/reviews/2026-12-12-owner-review-topic-picker-b.md` (findings 1, 4, 7, 8); `src/server/topics/core.mjs` (~L234, `endedWorkText`, `f.isDecision`); `src/shared/topicsWire.ts`; `docs/specs/consolidated-work/phase-3-4-contract.md` §2; `src/renderer/topics/TopicStatusBar.tsx` (~L252).
>
> **Settled (do not reopen):** proposal B as mocked; no new controls; Answer = same action as the row (focus the topic); wrapping of waiting lines; no "Open it" button; row press does not toggle.
>
> **Build:**
> 0. Merge current `main` into the branch first (it now has #1906).
> 1. Box: add optional `decision?: true` to `TopicWaiting` (wire file + contract doc), set it where `kind: "failed"` is built in `core.mjs` only when `f.isDecision(lastJob)` is true. Nothing else on the wire changes.
> 2. Renderer: show the Answer button only when `kind` is `question`, `permission` or `ask`, or `kind === "failed" && decision === true`. All other waiting rows: no second button.
> 3. Use `waitingWords(...)` for the waiting line in `AllTopicsPanel.rowSub` and `TopicCard.StatusLine` so a waiting topic never prints a bare "Waiting on you".
> 4. Optional, if trivial: append `whenLabel(t.updatedAt, now)` to the "Open · nothing running" line.
> 5. Regenerate `topics-two`, `topics-back`, `topics-focus` baselines (`npm run visual:update`, pixels + aria), review the diffs, commit only `topics-*` changes.
>
> **Tests:** box: decision-blocked → `decision: true`; failed with an error, stopped, never started → no `decision`. Renderer: one waiting row per kind (question, permission, ask, failed+decision, failed, tracker) asserting exactly which have Answer; All topics row and card show words for a waiting topic without text. Do not match words in the line.
>
> **Out of bounds:** the chip-row replacement design, `useChipRow`, Needs-you navigation, #1904's files.
>
> **Done when:** targeted tests green (topics renderer folder, both ChatPanel topic suites, `src/server/topics/*.test.mjs`) and web typecheck clean — run on Freestyle, targeted only; full suite once at the end; a one-line before/after for each baseline you changed.
>
> **Report:** branch, commit, test results, deviations, anything left.
>
> **On return:** send the branch to @tech-lead for owner review.

After this round passes: SIGN OFF is expected; lead merges #1908, then #1904 rebases (finding 7).

## After merge — live check (lead)

On a box with the new server: open a project chat with waiting topics. The "N waiting on you" count must equal the open-decision count of Fleet → Needs you for that project (same rule as #1906); each waiting row reads in words; **Answer appears only on rows whose line says a question/OK/decision is waiting, and not on "was stopped", "never started" or "didn't finish"**; Esc closes a list without leaving the focused topic.

## What I checked (zero further findings)

Roving tab stop, arrow keys, ↓-into-list, light-dismiss vs. click-reopen race (real browser: group switch leaves one popover), Esc ownership between the list, the bar and the chat's own Esc handler (`useProjectTopics.tsx:235` skips events inside an open popover), keyed list remount on group switch, a group emptying while open, anchor-name uniqueness per chat (`useId`), chip row removal left no dangling references (`topic-chip` kept deliberately for the selected chip), duplication gate and CI green on the PR.
