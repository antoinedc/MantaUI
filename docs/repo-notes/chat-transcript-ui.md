# Chat transcript: frames, ContextBar, composer meta, streaming

Read this on demand: stream frames, ContextBar, streaming text, tool output. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Chat-mode windows" -->

- **The renderer consumes box-interpreted `stream` frames, not raw opencode
  events** (`useSseBus.ts` `case "<sub>"`; the box side is
  `src/server/streamInterp.mjs`, whose header has the full V2-event → frame
  table — frame vocabulary and payloads are unchanged by the V2 cutover, spec
  K2). The ones with non-obvious UI behaviour:
  - `stepEnded` — live token/cost snapshot. `stepTokens` state is preferred over
    the transcript-scraped `latestTokens` so the SessionHeader context pill
    updates between tool calls. Its `finish` is classified via
    `classifyFinish()` into `"output-cap" | "context-wall" | "tool-cutoff" |
    null`; non-null results arrive as `truncation` frames and land in
    `finishByMessageId`, rendered as an inline orange `⚠ truncated (…)` pill on
    the matching `MessageRow`. `tool-cutoff` (max_tokens mid tool block) means
    the tool JSON is incomplete and a retry is needed.
  - `compaction` {phase: started|delta|ended} — drives the inline
    `CompactionCard`; `ended` holds "Compacted" for 2.5s. `transcriptStale`
    (sent once the compaction's execution settles) triggers the refetch.
  - `todos` — `liveTodos` state, preferred over transcript-scraped
    `activeTodos`; also resets `todosDismissed` so a fresh TodoWrite resurfaces
    the card.
  - `retry` — drives the `RetryCard` (`attempt`, `message`, optional `action`);
    cleared on the next running/step frame.
  - `commandExecuted` — `{messageID, name, arguments}` for a slash command's USER
    message, emitted by the box once it has attributed that message (see
    "Command origin" below); populates `commandByMessageId` so `MessageRow`
    shows the collapsed `› ▸ /name args` `UserCommandBar` instead of the
    expanded template as the user's turn.
  - `inbox` — the full pending-message list (see "Messages sent while the agent
    is working"); applied under the epoch/rev acceptance rule.
  - `questions` / `permissions` / `attention` — the Question and Permission
    cards and the sidebar badge.
  - `childSession` / `subagent.child` — subagent wiring (see "Subagent rendering").
  - Branch: still the local `git branch --show-current` poll (see `/vcs` note);
    the `vcs.branch.updated` event is not consumed.

The `QuestionCard` component (bottom of `ChatPanel.tsx`) renders above
`PermissionCard`. Each card shows question header + body text, clickable option
buttons (toggleable multi-select when `multiple:true`), an **always-shown**
free-text input ("Or type your own answer…"), and Submit / Cancel. The
free-text box is no longer gated on opencode's `custom:true` flag — the user
can type a custom reply for ANY question (desktop + mobile, since mobile reuses
this component). On submit, typed text is appended AFTER any selected option
labels for that question (`buildQuestionAnswers` in `chatUtils.ts`, pure +
tested), so a picked option and a typed clarification both reach the model;
Enter in the input submits when the whole request is answerable. Submit is
disabled until every question has at least one selection or non-empty typed
text (`canSubmitQuestion`, also pure + tested).

**Pattern: live-event state preferred over transcript-derived `useMemo`.**
The transcript only refreshes on the 300ms debounced refetch — a long tool
roundtrip leaves footers and cards stale until the next part arrives.
Several `useMemo` selectors over `messages` now check a "live" state first
and fall back to the message scan:
- `latestTokens` prefers `stepTokens` (from the `stepEnded` frame)
- `activeTodos` prefers `liveTodos` (from the `todos` frame)
- `branch` is pure state (initial fetch + 5s poll + submit refetch +
  see `/vcs` note above)
- `finishByMessageId` is pure state (from `truncation` frames) — survives refetch because the canonical messages
  payload doesn't carry per-step finish metadata.
- `commandByMessageId` is pure state (from the `commandExecuted` frame) — it
  covers the moment between the frame and the next refetch; the durable source
  is `info.command` on the message itself (below).
When adding a new live-event consumer in ChatPanel, follow the same shape:
`useState` reset on session change, set in the frame handler, consumed via a
`liveX ?? transcript-derived` selector. Don't try to mutate messages
in-place — the canonical refetch will overwrite you.

**Command origin — recorded by the box, not guessed by the renderer.** V2
stores a slash command's message as a plain user message holding the expanded
template, with no marker (and `GET /api/command` returns no template). The box
therefore records, per command it runs, which user message came from which
`/name args` (`src/server/commandOrigins.mjs`, durable), and stamps
`info.command = { name, arguments }` onto that message in `opencode:messages` /
`opencode:message`; it also emits the `commandExecuted` frame. `userCommandInfo`
(ChatPanel, panel-scope memo) prefers `info.command`, then the live
`commandByMessageId` entry for the USER message id. There is NO text-matching
fallback any more (`detectCommandFromText` / template-prefix matching are
deleted: V2 has no templates). A command message the box could not attribute
unambiguously is deliberately left untagged and shows its full text — wrong
attribution is worse than none, so do not add a renderer-side heuristic.

**ContextBar — lives in the SessionHeader (`SessionHeader.tsx`, the row at
the top of the pane), not the composer footer.** What AGENTS.md calls the
"context bar" is the context pill at the right of the session header: a mini
segmented bar inside the pill plus a larger segmented bar + full breakdown in
its click-to-open popover. The stale-cache warning is part of that same pill
(see below), not a separate element.

**ContextBar denominator is the active model's real `limit.context`**, not
a hardcoded 200k. `resolveContextLimit(activeModel)` reads
`model.limit.context` (Opus 4.7 = 1M, Sonnet 4 = 200k) so the bar reflects
what the provider will actually accept; falls back to `ASSUMED_CONTEXT_TOKENS`
(200k) only when no model is selected yet. Tooltip at ≥90% surfaces
"consider /compact soon"; at 100% says "Compact recommended". If you add
a new place that shows ctx %, use the same helper — don't reintroduce the
200k hardcode.

**ContextBar numerator = input + cache.read + cache.write** (all three
Anthropic input buckets are disjoint and ALL consume the request's context
window). Earlier code used `input + cache.read` and under-counted on
cache-warming turns. Math + per-segment widths live in
`computeContextBreakdown()` in `chatUtils.ts` (tested). The bar is
SEGMENTED: fresh-input slice in the stage color, cache.write slice in
amber (`#f59e0b`), cache.read slice in teal (`#0ea5a4`). (The older mobile-CSS
hiding of the bar via a `span[class*="w-24"]` selector is gone — that
`mobile.css` and the class were retired with BET-559/578; nothing hides the
bar today.)

<!-- from "## Chat-mode windows" -->

**Composer meta row — what it actually owns today.** The composer
(`InputArea.tsx`) below the session header owns COMPOSING only. Its meta
footer row holds: the model picker (model + effort + fast-toggle, inside
`ModelPicker`), the mic and attach buttons (input-mode affordances), and on
the right the usage dial (`UsageDial`) plus the ⏰ schedules / 🔑 secrets /
🪝 webhooks `SessionToolbar` buttons, with a transient voice/running status
string ("transcribing… · esc cancels" / "recording · ⏎ send · ⇧⌘M stop ·
space pause · esc cancel" / "esc · interrupt") appearing while voice or a turn is active.
A trust toggle ("Permissions on — click to bypass" / "Bypassing permissions")
sits on its own row beneath the footer. Status that describes the SESSION
(branch, context pill, stale-cache warning, fork/compact/clear/delete) lives
in the SessionHeader, not here — BET-415's organising split.

**Text-delta streaming (V2: phrase-level, no renderer buffer).** V2 emits text
deltas at phrase level, not character-by-character, so the old renderer-side
buffering (accumulate deltas, flush on paragraph / closed-fence boundaries with
a max-age fallback, force-flush before refetches) is gone — do not reintroduce
it. The box interpreter (`src/server/streamInterp.mjs`, "V2 deltas are
phrase-level: no buffering") forwards each delta as a `flush` frame
`{messageID, partID, field, text}`, and `useSseBus` applies it directly through
`applyStreamFlush` (`useTranscriptState.ts`), which splices the text into the
loaded part with the pure `mergeBufferedDeltas` (`src/shared/streamInterpretation.mjs`).

Race tolerance: if a `flush` arrives before the part's snapshot is loaded
(`mergeBufferedDeltas` reports the partID as unmatched), the handler calls
`scheduleRefetch()`; the refetch creates the part, and the next frame merges
cleanly. A panel that is not the active one records `refetchOwedWhileInactive`
instead of re-rendering a transcript nobody sees, and catches up on
re-activation. `messageChanged` frames (coalesced to ≤1 per message per 100 ms)
drive the targeted per-message refetch for everything that is not streamed text.

<!-- from "## Chat-mode windows" -->

`@`-typeahead file lookup is debounced 80ms (`fileSearchTimer`) so a
fast typist doesn't pile up parallel HTTP `opencodeFindFiles`
requests; the seq guard remains so any stale response is discarded.

**Typed `session.error` names.** The `session.error` handler switches on
`err.name` to prepend a context-appropriate prefix before the raw message:
`ProviderAuthError` → "Auth error: …", `ContextOverflowError` → "Context
full — try /compact: …", `MessageOutputLengthError` → "Response truncated
(hit output limit)", `StructuredOutputError`, `ApiError`. Add new branches
when opencode introduces new error class names; unknown names fall through
to the raw message.

**Live tool output (shell tailing) — polled by the box from `/api/shell`.**
V2 pushes no per-chunk shell event. When a `session.tool.progress` event names
`metadata.shellID`, `streamInterp.mjs` polls `GET
/api/shell/{id}/output?cursor=<n>` (`readShellOutput` in `opencode.mjs`, with
`location[directory]=` from the event) until the tool ends: the first 4 reads are
`SHELL_POLL_MS` = 250 ms apart, then 1 s while output arrives, and 3 s after an
empty read or once the display cap is reached. It emits **`toolOutput`** frames carrying only the NEW chunk
(`{sessionId, idx, text}`; cursor-based, never the full output). Each tool is
capped at `MAX_TOOL_OUTPUT_CHARS` = 20 000 characters, after which one
`… [output truncated]` marker is sent and the rest is dropped (an endless
`yes` can't balloon the device stream). A 404 means the shell is already gone —
the final output still arrives with the tool result. The renderer appends
`toolOutput` chunks to the running tool's body (`resolveToolOutput` →
`BashBody` → `ConnectorOutput` pin-to-bottom) and prefers the completed
`state.output` once the tool part carries it. The old failure modes (message
id read from the wrong event path, a starved 300 ms refetch debounce) were
about raw V1 `message.part.updated` traffic; the per-message splice max-wait
(`SPLICE_MAX_WAIT_MS = 250` in `useTranscriptState.ts`) remains for the
transcript refetch path. To debug "bash shows nothing until the end": confirm
the box emits `toolOutput` frames for the turn (`/events`), and that the
`shellID` poll isn't 404ing.


**Background messages (a scheduled check, webhook, message from another chat, plugin result, tracker question).** The box already records who sent each
prompt (`promptOrigins.mjs`); `promptOriginWire.mjs` puts it on the transcript's user messages as `info.origin = {kind, ref?}` (read-only, no model
call; contract `docs/screens/background-messages/wire-contract.md`, absent for a person, an unknown sender and an older box). The renderer
(`backgroundMessages.ts` pure planning, `BackgroundMessageRows.tsx` rows) draws such a message as ONE native `<details>` source row with Manta's reply
folded under it (first line visible; open = what was sent + the whole reply); a reply that asks (a pending question, or a `question` tool part) stays
open as an ordinary row. Consecutive background events with nothing from a person, no task result and nothing asking between them fold into one
"N background updates · <range>" block (one digest line per source, ×N + latest reply, failures first and always listed; open = a source row per
event). The plan is made in `Transcript.tsx` AFTER the topic filter, so a focused topic groups only its own events; Virtuoso is handed the planned
`rows` (a block's first message stands for the block, its other messages are folded away) and `locateRow` maps any message to the row that draws it.
Open state lives in `toolGroupExpansion` (keyed `bg:<id>` / `bg:grp:<first id>`), so a block that grows while open or scrolled away never closes or
jumps. Task results (`background-result`) keep their card and end a block. Use named groups (`group/row`, `group/grp`) for the `<details>` open
variant: a nested row inside an open block would otherwise match the block's `group-open`.
