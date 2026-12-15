# @dev brief — Consolidated work, phase 3b: the project chat with topics (desktop renderer)

Design source (looks win): `docs/screens/consolidated-work/mockup-r4.html` (open it; the "Mock:" buttons step through the
states), `rules.md` §1–§5, `decisions.md` rounds 2–4 — **minus the founder's overrides** in spec §11: no "Handled quietly"
anywhere, no "Keep as chat", no "Make this a topic", no "Undo the sorting", no Personal thread. Spec §5.3. Contract with the box:
**`phase-3-4-contract.md` (binding)** — §2 channels, §3 send, §4 hint, §5 parts, §6 tree fields.

**Base:** `write-phase-2-dev-brief-topic` (= main with phase 1). **Start now.** The box side (3a) is built in parallel; you code
against the contract with demo fixtures and rebase onto `main` when phase 2 / 3a merge (then run the real-box check). On return,
send the branch to @tech-lead for owner review.

## Rules for this task
- **Only these controls, all approved:** topic chips (click = focus + reply target), "Show the whole chat" in the focus line,
  "All topics" header button (appears only when there is something the chips don't show), "+N" chip (opens All topics), × / Esc
  out of focus, ⋯ on a **user** message of the project chat → **Move to topic…** (choices: the active topics + "No topic (plain
  chat)"), the **Undo** in that move's toast, **Move it there** on a "Looks related to …" line, **Open** on an Agent work row
  (existing), "Earlier, in *title*" fold that opens the existing read-only earlier-part view, links on outcome cards. **Nothing
  else**: no "Keep here", no "Keep as chat", no "Make this a topic", no "Mark done", no Handled quietly, no pin, no filter or sort
  control in All topics, no settings. Anything else that seems needed → stop and report.
- **Never stub a control** (`AGENTS.md`): every press does the thing and shows it, or fails and says why. Move and Undo await the
  box and toast both outcomes (`downloadFeedback.ts` shape).
- **Modern web guidance first:** before writing UI, `DISABLE_TELEMETRY=1 npx -y modern-web-guidance@latest search "<capability>"`
  then `retrieve` — at least `accordion`, `menu`, `single-line-overflow`, `same-document-transitions` (or
  `scoped-component-transitions`), `accessibility`, `content-first-noise-reduction`, `scroll-completion-effects`. Native first:
  `<details>` for Agent work and history, `popover` + anchor positioning + command invokers for the Move menu, `aria-pressed`
  toggle buttons for chips, `interpolate-size` for the chip widening, `document.startViewTransition` for entering / leaving focus
  (off under reduced motion). End your report with the skill's "Modern Web Guidance" disclosure section.
- **Reuse, don't rebuild:** the composer (`InputArea`), the question card, `BackgroundResultCard`, `AgentWorkLine`, the read-only
  previous-session view (`HandoffParts` / earlier part), `Toast`, `Segmented`, the right-slot owner (`setRightPanel` in
  `explorer/explorerStore.ts`, add `"topics"` to its union), the sidebar status dots.
- **Transcript performance:** focus filters Virtuoso's **data**; it never passes new props to memoized rows (`MessageRow`,
  `AssistantPart`, …). Topic / card / suggestion lookups are panel-scope `useMemo` Maps; no object literal built inside the row
  map (AGENTS.md "Transcript row memoization").
- **Degrade exactly:** `{supported:false}` or an unknown channel → the phase-1 chat, pixel for pixel (no chips, no button, no ⋯).
- Heavy work on Freestyle only (`~/.local/bin/fs-run.sh manta <worktree> '<cmd>'`); fix loops run targeted tests (`vitest related
  <files>`); the full check (`npm ci && npm run typecheck && npm test`) once at the end. `scripts/check-duplication-gate.sh` must
  pass. Draft PR at most; **never merge**. Desktop only (iOS is a later follow-up).

## What to build

### A. Wire types and client (`src/shared/topicsWire.ts`, `api.ts`, `httpApi.ts`)
Create `src/shared/topicsWire.ts` from contract §2 and §5 **verbatim**. Add `topicsThread`, `topicsList`, `topicsMembership`,
`topicsMove`, `topicsUndoMove`, `topicsSeen` to the `Api` and `httpApi` (`/rpc/topics:*`), and `topicId?` on `opencodePrompt`'s
options. Part union in `types.ts`: `OpencodeTopicOutcomePart` (the other two are 4a/4b's). Tree node: `projectChat?: boolean`.
A hook `useTopics(sessionId)` (`src/renderer/topics/useTopics.ts`) reads thread + membership on open, on the
`topics.updated` hint naming this session, and on `resync`; drops a late answer for a session the panel left (the inbox-tracker
pattern).

### B. Chips (`topics/TopicChips.tsx`, above the composer)
Active topics (status ≠ done) sorted waiting → inProgress → open, ties by `updatedAt` desc; up to 4, then "+N" (opens All
topics). Dot: red with "?" (waiting), the sidebar's pulsing blue dot (in progress), grey (open) — the same components / tokens as
the sidebar. Chip text = the full title (its accessible name); single line with ellipsis; widens to its full title on `:hover` and
`:focus-visible` while the following chips shrink, "+N" always visible (guide `single-line-overflow` method 2,
`interpolate-size: allow-keywords`, no motion under reduced motion). `aria-pressed`; selected = solid, reads "Replying in
*title*" with a × inside. Chips keep their order when clicked. Keyboard: Tab through chips, Enter / Space toggle, Esc leaves focus.

### C. Focus (`topics/focus.ts` pure + ChatPanel wiring)
Selecting a chip shows only that topic: its user messages (explicit membership, or the whole session when `sessionTopic`), the
assistant messages whose `parentID` is one of them, the outcome part of that topic, background-result messages of its work
(`resultMessageId`), and the topic card. One quiet line at the top: "*title* · Show the whole chat". The next send carries
`topicId`. Esc, ×, clicking the chip again or "Show the whole chat" → whole chat, scrolled back to where the founder was. A topic
with `source` shows at the top of its focus a `<details>` fold "Earlier, in *source.title*" whose content is the existing
read-only view of that session (open it on expand; do not load it before). Focus is per session, in memory (not persisted).
Entering / leaving uses a view transition, off under reduced motion.

### D. Cards in the transcript (`topics/TopicCard.tsx`, `topics/OutcomeCard.tsx`)
- **Topic card** under the reply named in `membership.cards`: title, status dot, who is working (agents of running work), and a
  `<details>` **Agent work · N** (closed by default) listing `work` rows: title, agent, state, elapsed / when, model, **Open**
  (existing open-session action) and, for an ended one with a result, the existing result card folded inside. "Started from
  *startedFrom*" when set.
- In the **whole chat**, a background-result message of a topic's work is drawn inside that topic's card, not standalone (rules
  §6 "Inside the topic's Agent work"); a result whose job has no topic keeps today's card.
- **Outcome card** for a `topic-outcome` part: "Asked" (quote), conclusion (or "Where it stood" for `doneKind: quiet`, "Stopped ·
  you dropped it" for `stopped`), how long (start → end, plain words), links (PR / URL / file; report links labelled "From the
  report"). Data from the thread / list by `topicId`; a missing topic → a plain "This topic was removed" line, never a crash.
- **"This became a topic · *title* · with the N earlier messages about it"** under the reply in `membership.promotions` (one line,
  no control).
- **"Looks related to *title* · Move it there"** under the reply in `membership.suggestions`: Move it there = `topics:move` of that
  `userMessageId` → toast "Moved to *title* · Undo"; once the message is in that topic the line is gone. No "Keep here".

### E. Move to topic… (`topics/MoveMenu.tsx`)
⋯ on hover / focus of a **user** message (project chat or a source session's view; never assistant messages, never other chats).
`popover` menu anchored to the ⋯ (anchor positioning, command invoker): active topics (dot + title) and "No topic (plain chat)",
the current one marked and disabled. Choosing → `topics:move` → toast "Moved to *title*" / "Moved to plain chat" with **Undo**
(`topics:undo-move`, then toast "Move undone"); any `{ok:false}` → error toast with the box's sentence. Keyboard: arrows, Enter,
Esc returns focus to ⋯.

### F. Since you were here, All topics, seen
- **Divider** "Since you were here · *when*" before `sinceYouWereHere.firstMessageId`; on open, the chat scrolls there (awaited
  `scrollTo`, guide `scroll-completion-effects`) instead of the bottom, once per open; jump-to-latest works as today.
- **All topics** (`topics/AllTopicsPanel.tsx`, right slot `"topics"`, closed by default): header button shows only when some topic
  is done or older, or more than 4 are active. Sections: Waiting on you, In progress (open ones included, rules §1), Done, Older
  (loaded with `topics:list include older` when expanded, `<details>`). A row click = focus that topic (closing the panel on a
  narrow pane). The panel replaces Explorer / Artifacts as they replace each other.
- **Seen:** call `topics:seen` per contract §2 (leaving the active visible pane; outcome cards ≥ 50 % on screen, batched).

### G. Sidebar (`sessionTree.ts`, `Sidebar.tsx`)
Contract §6: in a workspace with a `projectChat` node, live work under `topicSource` roots joins the project chat's "Agent work ·
N". Nothing else changes; a box without the fields → phase 1 exactly.

### H. Demo and visual rows
Demo state `?demo&desktop&state=topics[&variant=new|two|back|focus|move|panel|outcome|unsupported]` over a fixture in
`api/demoTopics.ts` matching the mockup's three moments (brand-new project, two topics going, back after a week) plus focus, Move
menu open, All topics open, an outcome card and the unsupported fallback. Add `tests/visual` rows for each; capture them light and
dark; compare against `mockup-r4.html` and list deliberate differences in `docs/screens/consolidated-work/conformance.md`.

## Acceptance criteria
1. Every state of `mockup-r4.html` except the overridden ones (Handled quietly, Keep as chat, Make this a topic, Keep here) is
   reachable in the demo and matches the mockup (conformance file lists differences with reasons).
2. Selected chip → the send carries `topicId`; with no chip, none. Focus shows exactly the §C set; leaving restores the scroll.
3. Chips: order, max 4 + "+N", dots, widening on hover and keyboard focus, accessible names = full titles, reduced motion honoured.
4. Move + Undo round-trip against the box (after rebase) and in the demo; failures show the box's sentence; ⋯ only on user messages.
5. Outcome / topic / promotion / suggestion cards draw from ids + thread data; a hint re-reads; a stale answer is dropped.
6. All topics appears only per §F; Older loads on demand; the right slot keeps one owner.
7. `{supported:false}` / unknown channel → the phase-1 chat with zero added elements (snapshot test).
8. Typing in the composer with 500 messages and focus on re-renders no transcript row (React profiler test or render-count test on
   the memoized rows).
9. Visual rows pass; typecheck, `npm test`, duplication gate pass on Freestyle.

## Tests to write
- `topics/focus.test.ts` (pure): membership + parentID derivation, source sessions, outcome / result inclusion, plain chat.
- `topics/chips.test.ts(x)`: sort, cap, "+N", `aria-pressed`, Esc, reply target in the send call.
- `TopicCard` / `OutcomeCard` tests: every status, work states, quiet / stopped wording, missing topic, report-link label.
- `MoveMenu.test.tsx`: user messages only, current disabled, move → toast with Undo → undo → toast; `{ok:false}` path; keyboard.
- `AllTopicsPanel.test.tsx`: visibility rule, sections, Older on demand, row → focus.
- `useTopics.test.ts`: hint filtering, resync, stale-answer drop, unsupported fallback.
- `sessionTree` test: topicSource work joins the project chat's Agent work; old box unchanged.
- `ChatPanel` render-count test for decision 8; `Transcript` test that focus changes the data array only.
- Since-you-were-here: divider position, scroll-on-open once, seen calls (leave, outcome visibility, batching).

## Real check (after rebasing on 3a)
On a sandboxed box (`scripts/opencode-v2/sandbox.mjs` + a scratch topics store from 3a's corpus gate, never the live box): open
Envie's project chat; check the chips against `topics:thread`, focus one topic and compare the shown messages with
`topics:membership`; move a message and undo it; send with a chip selected and confirm the box recorded `reason: "chip"`.
Screenshots of each into the PR description.

## Report back
Branch and commit; demo URLs per state; the conformance file; the guides retrieved and the Modern Web Guidance disclosure; the
real-check screenshots; Freestyle and duplication-gate results; anything left out; any control you thought was needed and didn't
build.

## What the owner (@tech-lead) checks in review
1. Control inventory: every interactive element in the diff is on the approved list above; none of the overridden ones exist.
2. Contract: the client reads exactly contract §2 / §5 / §6 shapes; `topicsWire.ts` identical to the contract; degrade path.
3. Memoization: no new props into memoized rows; focus filters data; the render-count test is real (fails if broken).
4. Native platform pieces used per the guides (`<details>`, popover + anchor, `aria-pressed`, `interpolate-size`, view
   transitions with reduced-motion off); no JS re-implementation of a guide-backed native feature.
5. Every press reports both outcomes; no fire-and-forget, no empty catch.
6. Run the demo states and the visual rows myself; compare with the mockup.
7. After rebase: the real check on the sandbox, and the sidebar rule with 3a's tree fields.
After merge (lead runs it, once 3a is also merged and the release is out): Envie's sidebar row opens the project chat with chips;
focus, Move/Undo and All topics work; a brand-new project shows no chips and no All topics button.
