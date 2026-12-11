# @dev brief — Consolidated work, phase 4b: live progress cards and background notes (desktop renderer)

Design: `docs/screens/consolidated-work/mockup-r4.html` (the live card states) and `rules.md` §6–§7, **minus the overrides**
(spec §11: no Handled quietly anywhere). Contract: **`phase-3-4-contract.md` (binding)** — §5 parts, `LiveCard`,
`background:live-cards`, `background.updated`, `info.origin`.

**Base:** `main` once **3b** has merged (you extend its focus and transcript). You can start the pure parts and the card component
earlier from 3b's branch, but the PR is based on `main` after 3b. **Ships in the same release as 4a.** On return, send the branch to
@tech-lead for owner review.

## Rules for this task
- **Controls:** the live card's `<details>` "Earlier check-ins · N" and, on a note or card with a topic, the existing chip/focus
  behaviour. **Nothing else** — no dismiss, no mute, no Handled quietly, no "show quiet messages", no settings.
- Never stub a control; every press reports. Modern web guidance first (`accordion`, `accessibility` — one polite live-region
  announcement per status change, none for "no change"; `content-first-noise-reduction`), native `<details>`, end with the
  "Modern Web Guidance" disclosure. Transcript memoization rules as in 3b (lookups are panel-scope Maps; no new props into memoized
  rows). Heavy work on Freestyle; targeted tests while iterating; full check once at the end; duplication gate passes; draft PR,
  never merge. Desktop only.

## What to build
1. **Types + client:** `OpencodeLiveCardPart`, `OpencodeTopicNotePart`, `LiveCard` and `info.origin` in `src/shared/types.ts` /
   `topicsWire.ts` exactly per the contract; `backgroundLiveCards` in `Api` / `httpApi`; `useLiveCards(sessionId)` reading on open,
   on the hint naming the session, on `resync`; `{supported:false}` → nothing drawn.
2. **Live card** (`src/renderer/background/LiveCard.tsx`) drawn at a `live-card` part **only when** the part's message is the card's
   current `messageId` (older anchors draw nothing: one copy). Content: what is watched, the status line, "checked 14:30 · next 15:00"
   (relative-time ticking at most once a minute), `needsYou` → the red "?" treatment, `<details>` "Earlier check-ins · N" with one line
   per history range ("14:00–15:30 · no change"), ended → final status, no next time. One polite live-region announcement when
   `status` changes.
3. **Topic focus (3b):** a running live card of the focused topic is pinned at the top, under the focus line; the topic card's status
   is the topic's (3a already reports In progress while a card runs).
4. **Topic note** (`topic-note` part): a short Manta message styled as Manta's own text (not a founder bubble), with its source in
   small text ("From the scheduled check-in"); belongs to its topic in focus.
5. **Background-origin user messages** (`info.origin` set, e.g. a `background-ask` prompt): drawn as a one-line box note ("Manta was
   asked to check this with you · from the scheduled check-in"), not a founder bubble; still in its topic.
6. **Demo + visual rows:** `?demo&desktop&state=topics&variant=livecard|livecard-news|livecard-ended|note`, rows light and dark,
   differences from the mockup in `conformance.md`.

## Acceptance criteria
1. One copy of each live card at its current anchor; a no-news update changes only the time; news moves it to the end (new anchor)
   with one announcement; ended shows the final status.
2. In focus the running card is pinned at the top; notes and background-origin messages sit in their topic.
3. No quiet message appears anywhere; no control beyond the list above.
4. Typing with live cards on screen re-renders no transcript row (render-count test).
5. Visual rows pass; typecheck, `npm test`, duplication gate pass on Freestyle.

## Tests to write
`LiveCard.test.tsx` (current vs stale anchor, history, needsYou, ended, one announcement per status change and none for no change),
`useLiveCards.test.ts` (hint filter, resync, stale answer dropped, unsupported), focus pin test (3b's focus with a card), note and
origin rendering tests, the render-count test.

## Real check (with 4a merged, on a sandboxed box)
Run 4a's `background-triage.e2e.mjs` scenario against the app's demo-less sandbox: a schedule firing creates the card; a second
no-news firing changes only the time; a news firing moves it to the end. Screenshots in the PR.

## Report back
Branch and commit; demo URLs; conformance notes; guides used + disclosure; real-check screenshots; Freestyle and duplication-gate
results; any control you thought was needed and didn't build.

## What the owner (@tech-lead) checks in review
1. Control inventory (only the history fold); no quiet item reachable.
2. One-copy rule against stale anchors; announcements only on status change.
3. Memoization (render-count test is real) and native `<details>` / live region per the guides.
4. Contract shapes identical to `phase-3-4-contract.md`.
After merge (lead runs it on this box, with 4a released): a recurring check-in shows one card that updates in place; its topic chip
keeps its blue dot; nothing else from that check-in appears in the chat.
