# Handoff in one conversation: how to build it

25 December 2026 · Status: ready to build · Design, approved by the user: `docs/screens/handoff/decisions.md`, `proposal.html` · Engine spec it builds on: `2026-10-26-auto-handoff.md` · Code read at `e087ccfe`.

## 1. The choice

**A handoff keeps creating a fresh session. The box says which sessions form one conversation and what the handoff is doing; each app loads the parts one by one with the transcript read it already has, and draws them as one list.**

- The box owns every rule: the order of the parts, which message is the handoff text, the state of the row, whether typing is paused.
- The apps own only "put this part above that one".
- The live part refreshes exactly as today. Earlier parts are read once and then left alone.

### Options compared

| | A. The box returns one joined transcript | **B. The box describes the thread, the apps load parts (chosen)** | C. Stay in one session, use OpenCode's compaction |
|---|---|---|---|
| Correct on the failing case | Yes | Yes | No: `session.compact` takes a session id, a message id and a delivery, never our text. OpenCode writes its own summary, and its plugin hook may only add system lines (`manta-optimizer/index.ts`, `compaction` hook) |
| Live updates | Every refetch (debounced 300 ms, many per turn) re-joins and re-sends earlier parts, or needs a cache | Unchanged: refetch, splice, run state and live frames all work per session | Unchanged |
| Extra reads, ten-session chain | Up to nine more transcripts per refetch when all are loaded | At most one more part on open, one per "Load earlier" (section 7) | None |
| Shared by desktop, web, iPhone | Most | All rules; about one list operation is written twice | All |
| Machine tasks (`2026-12-23-manta-workers-rev3.md`) | A second transcript path the store must also answer | Same reads, by session id, through the same client. The store can later answer the thread call itself | Same reads |
| Older app or box | New response shape | Additive | Existing chains still need A or B |
| Decision | Rejected: cost on the hot path | **Chosen** | Rejected: loses the written handoff, stacks summaries, the reason handoff exists |

This is a two-way door: no stored transcript changes. The only new stored fact is the id of each part's handoff message.

### Libraries considered

| Need | Candidate | Decision |
|---|---|---|
| Adding older messages above without a jump | react-virtuoso, already used (`^4.18.11`; newest 4.18.27, 17 Dec 2026, MIT, not deprecated, no advisories; deps.dev, read 25 Dec 2026) | Keep. `firstItemIndex` already does this for "Load earlier". No upgrade needed |
| Opening the row | Native `<details>` (guide `accordion`); a component library's accordion | Native. Already used by `EarlierPartFold`; find-in-page and keyboard come with it |
| Opening animation | `interpolate-size`, `::details-content` (guide `animate-to-intrinsic-sizes`) | Optional extra: limited support, without it the row opens instantly. Off under reduced motion |
| Announcements | A polite live region (guide `accessibility`) | Native |
| Handoff steps | A state machine library | No. The engine already has durable, tested steps |
| Thread over sessions | OpenCode compaction | Rejected above |
| iPhone list and sheet | The list and sheet already in the app | Keep |

## 2. One thread from several sessions

### What the box provides (capability `handoff-thread-1`)

**`thread:get(sessionId)`** accepts any session of the chain and answers from memory, with no OpenCode read:

```
{ threadId, liveSessionId,
  parts: [{ sessionId }],               // oldest first, live last, replacement links only
  handoff: null | { id, state: "suggested"|"waiting"|"running"|"failed", paused, reason? } }
```

- `threadId` is the oldest session of the chain. It doesn't change when the conversation continues, nor when its oldest parts are deleted: startup cleanup keeps or drops a chain's replacement links together.
- **Every window in the session list also carries `threadId`.** The window is moved to the new session before the replacement link is written (`attachWindow`, then `writeLinks`), so for a start in progress the thread is that of the session being replaced. Without this the panel is rebuilt in the gap.
- **`view.handoff` on a message** (transcript read and single-message read, `view: true`) marks the message holding the handoff text. Only the id stored on the link marks a message. Without one nothing in the text proves where the handoff ends and the user's own words begin, so no message is marked and it shows in full. No extra read.

### What an app does

| Case | Rule |
|---|---|
| Open | Read the live part as today (last 100 messages). If it returned fewer than its limit and there is an earlier part, also read the last 100 of the part before it. Never more than one extra part |
| Load earlier | Same button. It completes the oldest shown part; if that is complete, it reads the part before it. One read per press. Hidden when the first part is complete |
| Between parts | The marked message is drawn as the row. If the next part starts without one (section 6), a plain "Handoff" row with nothing to open |
| Live updates | Only the live part is refetched and spliced. A frame for an earlier loaded part (a late tool or subagent result) refetches that part once, debounced |
| Actions on an earlier message | Copy, quote, opening files and subagents use the message's own session id. Nothing that changes a session targets an earlier part |
| Facts about the current session | Context meter, cache, todos, automatic naming, "last message" and running state read the **live part only**. Only drawing, jumping and copying read the joined list. Otherwise the meter shows the old, full session right after a handoff |
| Search | With `thread: true`, the box adds the earlier parts of each window's conversation to the scope and groups them under that conversation. A hit keeps its own `sessionId` and adds `openSessionId` (the live one). Same 8 s budget |
| Jump or link to an earlier message | If the id is in no window, ask `thread:get`, open the live session, then load parts one at a time until the message is there. A hit inside the handoff text opens the row (on the iPhone, the sheet). Not found: say so |
| Rename | The window name already stays. The new session is created with the old one's title. Automatic naming counts per thread, so a handoff doesn't rename the chat |
| Unread, needs you | Keyed by the live session, as today. The old session's marks are cleared at the switch (B2) |
| Notifications | The address is a session id, which may since have been replaced: same rule as links |
| Delete | One conversation is one delete: all parts, oldest first, live last. Only when the app sends `wholeThread: true`; an older app still deletes just the live part, because its user can't see that there is more. A part that can't be deleted gives the existing warning. Branches keep their own session. Refused, with nothing changed (`{ok:false, error}`, the sentence to show): from a window that doesn't show the live part; while a handoff or another operation runs on it; on an agent's chat (it keeps its own delete); when an earlier part holds a chat kept on its own (a background task, a window, a handoff link), because OpenCode deletes children with their parent; when that can't be checked. A part's own subagents go with it |
| Archived earlier part | Served by the archive as today. Reading doesn't bring it back |
| Deleted earlier part | The read says it is gone: show today's "This session was deleted." line in its place. Load earlier continues with the part before it. Any other failure keeps the button and says so |

## 3. The switch

**The panel belongs to the thread, not to the session.** On desktop and web the panel's key and the visited list use `threadId`; on the iPhone the screen's identity does. The session id becomes a value that changes inside a living panel.

When it changes within the same thread:

| Stays | Changes |
|---|---|
| Text, cursor, selection, focus, attached files, uploads still running, mentions, recording in progress, plan mode, model choice, scroll position, opened rows | The loaded messages become an earlier part, untouched; the new live part starts empty and loads; context meter, questions, permissions and the waiting-messages list reload |

- Every effect that today resets something on a session change is sorted into "this session" or "this conversation". Clearing attachments and mentions, plan mode's reset, the scroll reset and the naming counter move to the conversation.
- `/clear` starts another thread, so it still gives a clean panel.
- The model and mode copy to the new session stays as it is.

**Messages from elsewhere, or sent just as it starts**

- **Writing does not hold prompts.** A racing Send, an older app, or a prompt from a schedule or webhook goes to the old chat by its normal path. Activity after the writer's starting point invalidates that write; do not switch using stale text. For an explicit one-press request, one collision can return it to `waiting` and try a fresh write when quiet, within the original deadline. A second collision ends the run as a suggestion if it has usable text, otherwise a visible failure. A handoff the agent asked for keeps its place the same way (26 December 2026): its first collision drops the agent's text, waits for the turn (not timed meanwhile) and writes one fresh text; a handoff it asked for without a full text waits and writes like that from the start. It is withdrawn, leaving no suggestion, after a collision with a text the box wrote, a failed, stopped or unseen turn end once the box writes it, or auto mode switched off. An automatic handoff gets no retry: an overtaken one is withdrawn, and the next turn end over budget starts a new one. Once a person presses Hand off on one that is on its way, it is theirs.
- Background results use their existing paths. Box-posted results can use the existing automatic-write hold. OpenCode's own child/shell results are **not** held during writing on today's box; they may start a turn there. The existing switch fence and result relay still apply once the switch starts. No new ordering promise between the sources.
- Keep the existing short switch, its message ID and restart reconciliation. Do not extend its queue into writing or add a new receipt or refusal store. A known gap in the current switch can lose an acknowledged message on final refusal; **do not release one-press on that boundary until it is safe**, as set out in the B2 brief.
- New apps stop sends and commands locally while paused. An old app's command during writing uses normal behavior; the short switch still uses the box's existing “try again”. A recording that ends during the pause goes to the draft, unsent. An already-submitted iPhone outbox item follows its ordinary send path.
- `/clear` and legacy delete arbitrate with the switch: before the first successor message could have been sent, they can end the handoff and proceed on the verified window/session; after that they say “try again” while it finishes. A fresh chat from `/clear` never inherits the old chat's messages. Whole-conversation delete stays out of B2.

## 4. The row and the paused composer

| Engine | `handoff.state` | `paused` |
|---|---|---|
| Card ready, not dismissed | `suggested` | no |
| Text being prepared for a suggestion | none, nothing is shown | no |
| Asked for with `/handoff` or the button while the agent works | `waiting` | no |
| Writing the text of a handoff that will start, or starting it as a replacement | `running` | yes |
| Failed | `failed` + reason | no |
| Done | none: the marked message is the row | no |

- Apps never work this out and never use a timer. They read it on open, on reconnect and on each `handoff` event.
- `/handoff` and Hand off start at once when the app sends `start: true`. Older apps still get a card to review.
- Hand off on a suggestion uses the text already written.
- **`waiting`, approved by the user on 25 December 2026.** Pressed mid-turn, nothing would seem to happen, sometimes for a long time. It uses the running row with the words "Handing off when this turn ends…"; no new control. If a queued message starts another turn, it waits for that one too. If the turn is stopped or fails, it becomes a suggestion, as today.
- Sending a message with a suggestion on screen dismisses it through the existing call, as approved. A failed row uses the same call with `silence: false`, so a failure doesn't turn off later suggestions.
- An agent's `handoff` tool call draws nothing by itself; the row at the end of the thread speaks for it. A tool call that errors stays an ordinary failed tool line.

**The pause always ends**

| What happens | Result |
|---|---|
| Text can't be written | At most two attempts of 120 s, then `failed`: composer back |
| The start is refused, or the chat turns out to be busy | Rolled back: composer back |
| Another turn starts before the switch | Its messages stay in the old chat. An explicit one-press request can return to `waiting` once, with the composer available, then write again when quiet. If it cannot safely do so, it ends visibly |
| A handoff nobody pressed for is withdrawn (§3) | No row: composer back, nothing left to start later |
| Server restarts while writing | Resume once within the same deadline, after checking the old chat for intervening work. If it is busy, wait for a proven end; if the outcome cannot be established, fall back to a card or failure. A second restart during writing fails it |
| Server restarts while starting | Continues from the saved step, as today |
| Stuck before the first message could have gone out | At the deadline the run fails, releases its claim and cannot send or move the window late |
| Stuck after the first message may have gone out (OpenCode not answering) | At the deadline the box ends the pause and the row still says “Handing off…”. The box reconciles the original ID forward; it does not guess whether the post landed. The ordinary switch rules still apply to sends |

Five minutes is the total from the first pause: the original budget of 2 × 120 s of writing plus 60 s to start. It survives retries, re-waiting and restarts, and a cold transcript read cannot block acceptance of the press. The box owns the deadline; apps never time it themselves.

## 5. Where the handoff text comes from

- **From the message itself**: the new session's first user message, for as long as the conversation exists. The record isn't needed.
- At commit the box stores that message's id on the replacement link. Links live as long as either session does; records go after 30 days or beyond 500.
- At boot, links whose record still exists get their id filled in. Older ones have none: their text shows in full.
- The message also holds the open questions that were passed on. They are shown: it is what the agent received.

## 6. Existing conversations

| Conversation | Gets |
|---|---|
| Continued, its handoff record still there | The new look, nothing to migrate |
| Continued, the record already pruned | One thread. A plain row without "Show message" and the text as an ordinary message |
| Continued with the old "carried-over context" or "Edit first" | One thread. The text is mixed into the user's own message, so a plain row without "Show message" and the message as it is |
| Branched ("Start in new session") | Its handoff text behind the row while the record or stored id exists, else shown in full. Not joined: the original went on separately. "Previous sessions" and the read-only view stay for these |
| A card waiting during the update | Becomes a suggestion or failed row |

How many chains exist and how long they are isn't measured: this machine has no copy of the live state.

## 7. Cost for a chain of ten sessions

Counted from the code. "Read" = one request to OpenCode beyond the live transcript.

| Moment | Today (desktop) | New |
|---|---|---|
| Open | 45 session lookups (9 for the live session, then 8+7+…+0 as the app walks back) + 1 session listing | One `thread:get` (no OpenCode read) and the current session's handoff list, which costs one session lookup per earlier part and is read twice on a cold open. If the live part is short: 1 transcript page (up to 140 records) + 1 session lookup |
| Each refresh while working | Live part | Same |
| Load earlier | Whole session | Whole part, one per press |
| Jump into the oldest part | Not possible | Up to 9 parts, one after the other, only when the user asks |
| Search | Live sessions | Up to 10 per conversation, same 8 s budget, off the main thread |

At 100 sessions, open stays the same. A chain is cut at 1000 earlier parts (50 until 26 Dec: a conversation of 59 lost its beginning). The session list adds one in-memory lookup per window.

## 8. Old and new versions together

| | Newer box | Older box |
|---|---|---|
| **Newer app** | With `handoff-run-1`, read waiting/running/pause from the box and send `start: true`. Thread support is still separately gated on `handoff-thread-1` | Without `handoff-run-1`, `/handoff` gives the old suggestion; no pause. Without `handoff-thread-1`, show the live part, open earlier ones through “Previous sessions”, and keep the panel through a switch using the session pair in the event |
| **Older app** | Existing card, calls and pending-message UI. A send racing writing goes to the old chat normally and can interrupt the handoff. No new pause on these apps | As today |

Going back to an older box is safe: it ignores the extra field on the link.

## 9. What is removed

| Removed | Desktop and web | iPhone |
|---|---|---|
| Handoff card and its buttons; the card in the agent's tool call | D2 | I2 |
| "Carried-over context" block | D1 | I1 |
| "Earlier part" fold and its buttons | D1 | – |
| "Continued from … · View previous" | – | I1 |
| "Previous sessions" and the read-only view, for continued chats on a newer box | D1 | I1 |
| Moving to another panel, carrying the composer over | D1 (model and mode copy stays) | I1 |
| Edit-first drafts, branch start, rewrite, retry, copy in the app | D2 | I2 |
| The same calls on the box (`rewrite`, `retry`, `draft-consumed`, start as branch or draft, rewrite estimate) | C1, later | C1, later |

C1 waits until no supported app uses these calls. The cheaper writer for suggestions, the branch links and the sending of old carried-over text stay.

## 10. Known and accepted

- There is no Stop control for a handoff. Existing sends, `/clear` and delete can end its reversible part; after the first message may have gone out, the switch reconciles forward.
- In "suggest" mode, one sent message ends suggestions for that session. This is the approved rule; the next session suggests again.
- A long pause is possible: up to 240 s of writing, usually less. Not measured here.
- A message from another device appears only when delivered.
- Folding long sent messages on desktop is built separately; it must skip messages marked `view.handoff`.
- `/handoff` after a long break now uses the chat's own model instead of the cheaper one, as automatic handoffs do, because nobody reviews the text. It re-reads the whole chat at uncached price.

## 11. Order

```
B1 box: the thread ──► B2 box: the run ──► D2 desktop rows and pause
        │                      └─────────► I2 iPhone rows and pause
        ├──► D1 desktop thread ──► D2
        └──► I1 iPhone thread ───► I2                 C1 clean-up: later
```

| Piece | Size | The user notices |
|---|---|---|
| B1 | Medium | A continued chat keeps its title |
| B2 | Medium | One press starts it; a racing send can interrupt it; a restart resumes the writing once |
| B3 | Medium | Nothing yet: deleting a whole conversation is safe, and apps may offer it |
| D1 | **Large** | On desktop: one thread, handoff text behind a thin row, same panel, draft and recording kept |
| D2 | Medium | On desktop: thin rows instead of the card, composer paused while it runs |
| I1 | **Large** | The same as D1 on the iPhone |
| I2 | Medium | The same as D2 on the iPhone |
| C1 | Small | Nothing |

In parallel: B2, D1 and I1 (after B1); then D2 and I2. B3 is parked and is not required for B2. The apps send `wholeThread` only when the box says `handoff-delete-1` (B3); without it, delete is still single-session. Between D1 and D2 the old card still works inside the new thread.

## 12. Briefs

Rules for every brief: work on your own branch; publish it as a draft. No control, setting or step beyond the approved design. Heavy checks run on a separate machine, related tests while iterating, the full check once at the end. Update the matching file in `docs/repo-notes/`. No private names: the repository is public. Any API type is added in `src/shared/api.ts` by B1 or B2 only. **When @dev returns the branch, send it to @tech-lead for review.**

### B1 · Box: the thread

> Build sections 2, 5 and 6 (box side) of `docs/superpowers/specs/2026-12-25-handoff-one-conversation.md`.
>
> **Owned:** `src/server/handoff/{engine,state,wiring}.mjs` (links, title and thread reads only), new `src/server/handoff/thread.mjs` (pure), `transcriptView.mjs`, `opencode.mjs` (view option only), `messageSearch.mjs`, `sessionClose.mjs`, `sessionStatus.mjs`, `rpc.mjs`, `index.mjs` wiring, `boxCapabilities.mjs`, `src/shared/{api,types}.ts`, the matching `httpApi.ts` lines and the demo coverage.
>
> **Do:** `thread:get` with `handoff` derived from today's records (`paused` is always false until B2); `threadId` on every window; the message id on the link, filled in at boot from records; `view.handoff` on both reads; the title on the created session; search `thread: true`; close with `wholeThread: true`; the capability id, added last.
>
> **Tests:** thread asked from the first, middle and live session, a branch, a chain above 50, a cycle; the window's `threadId` is unchanged at every engine step of a start, especially between moving the window and writing the link, and after a crash there; the marked message with the record pruned, with an old link without an id, with a carried-over message (not marked), in a partial read (not marked by headings); delete with and without `wholeThread`, one part already gone, one failing; search groups an earlier part under its live chat. **Independent case:** a ten-session chain answers `thread:get` with zero OpenCode calls (counting stub).
>
> **Must not change:** answers to callers that don't send the new options, apart from added fields.

### B3 · Box: deleting a whole conversation

> After B1. B1 merged with `sessions:close` `wholeThread` refused, because `docs/reviews/2026-12-25-owner-review-handoff-b1-r2.md` found three ways it could lose or strand history. Fix those three and build that review's "Finished tasks" brief (a finished task's transcript goes with the conversation; running, queued or paused work, and anything kept on its own, refuses). Then allow the flag and add the capability `handoff-delete-1`.
>
> **Owned:** `sessionClose.mjs`, `sessionMaterialize.mjs` (the shared exclusion only), the delete hold and the start claim in `src/server/handoff/engine.mjs`, the wiring in `rpc.mjs`, `boxCapabilities.mjs`, tests.
>
> **Must not change:** close and delete without the flag.

### B2 · Box: the run

> After B1; B3 stays parked. Build sections 3 and 4 (box side) from current main, not from the rejected B2 branch. See the [replacement build brief](../../reviews/2026-12-25-fix-design-handoff-smaller-b2.md).
>
> **Owned:** `src/server/handoff/{engine,state,policy,thread}.mjs`, `handoffRoute.mjs`, handoff lines of `rpc.mjs` and `src/shared/api.ts`, `boxCapabilities.mjs` (`handoff-run-1`).
>
> **Do:** `start: true`, one waiting/running row, box-owned pause/deadline, one restart recovery, `silence: false`, and retire the old session's marks after the durable link without answering questions. Use main's existing prompt and result paths. Add only the narrow clear/delete exclusion and stale-window check B2 needs.
>
> **Tests:** compare base and candidate at each write/switch restart cut, with two apps, a real wrapped-shell result, a schedule and a webhook; compare message IDs, destination and final outcome. Cover failed and stale clear/delete, the cold transcript stall, the first-send ambiguity and a client subscribing at boot. Fix the focused replay so it checks window identity and inbox revision behavior, not incidental numbers.
>
> **Must not change:** suggestions in preparation never hold or pause; ordinary inbox, routine/task settlement and usage-resume behavior are not replaced. No full-store write per event (`src/server/handoff/AGENTS.md`). Do not enable the new run until the shared switch's acceptance gate is green.

### D1 · Desktop and web: the thread

> After B1. Can run beside B2 and I1. Load the `modern-web-guidance` skill first (`accordion`, `animate-to-intrinsic-sizes`, `accessibility`). Build sections 2, 3 and 8 (app side) and the D1 rows of section 9.
>
> **Owned:** `src/renderer/App.tsx` (panel key, visited list, links), `ChatPanel.tsx`, `Transcript.tsx`, `HandoffParts.tsx`, `handoff.ts`, `handoffCarry.ts`, `handoffStore.ts`, `SessionHeader.tsx`, `hooks/{useTranscriptState,useHandoffPanel,useSseBus,useComposerController,useVoice}.ts`, search and close callers.
>
> **Do:** one hook holds the parts; the existing transcript hook keeps owning the live one. Reuse the `EarlierPartFold` markup for the row "Handoff · Show message / Hide message"; the text scrolls in its own area. Go through every effect keyed on the session id in these files and list each in the pull request as "session" or "conversation".
>
> **Traps:** tool runs are stored per session, so the joined list needs each part's own. "Load earlier" measures its shift on visible rows. Don't build new objects per row (typing gets slow).
>
> **Tests:** a commit while text is typed with the cursor in the middle, an upload is running and a recording is on: all survive, and the panel isn't remounted; the same when the window list arrives before the event, and after a reconnect that missed the event; the context meter doesn't show the old session after the switch; load earlier across three parts without a jump, one read each; a deleted middle part; search and a notification for an old part; `/clear` still resets; an older box. **Independent case:** a chain made before this change with its record pruned. Pictures at 1360 and 390 px, light and dark, against `proposal.html`.

### D2 · Desktop and web: rows and pause

> After B2 and D1. Load the `modern-web-guidance` skill first. Build section 4 (app side) and the D2 rows of section 9.
>
> **Owned:** `HandoffParts.tsx`, `handoff*.ts`, `ToolCall.tsx`, `Transcript.tsx` (tail), `InputArea.tsx`, `ComposerParts.tsx`, `ChatPanel.tsx`, `useHandoffPanel.ts`, `useVoice.ts`, `SessionHeader.tsx` (Hand off).
>
> **Do:** suggested, waiting, running and failed rows with the approved words; `StatusLogo` for running; the text box is `readOnly`, not disabled, and keeps its size; send, attach, drop, paste, record and automatic submits are blocked while `paused`; a recording that ends then goes to the draft; one polite announcement each for start, done and failure; remove the card and everything only it used.
>
> **Tests:** each row; pause only from the box, including reload, return to waiting and deadline, with no app timer. A Send racing the pause follows the normal send outcome once; never resend it on switch or unpause. A recording that finishes paused stays in the draft, including after failure. Dismiss on send; an older box offers a suggestion and never pauses. Pictures of each state against `proposal.html`.

### I1 · iPhone: the thread

> After B1. Can run beside B2 and D1. Read `mobile/native/AGENTS.md` first. Build sections 2, 3 and 8 (app side) and the I1 rows of section 9.
>
> **Owned:** `mobile/native/MantaUI/{ChatScreen,ChatSessionStore,ChatModels,HandoffStore,HandoffModels,HandoffViews,SessionTreeModels,TranscriptRow,TranscriptComponents,MantaEventStore}.swift`, the transcript, session and search calls of the API client, deep links, their tests.
>
> **Do:** the screen's identity becomes the thread; the chat store moves to the next session while keeping its loaded messages as an earlier part; the row opens the existing sheet. Each part keeps its own window size; load earlier widens the oldest shown part, then moves to the one before. Keep the voice outbox's reassignment.
>
> **Traps:** an empty answer for the new session must not blank the list, and the existing guard against that must not mistake the old part for the new one. Read the transcript-list crash history before changing row identity.
>
> **Tests:** the D1 list, as far as it applies, on the store and models; a handoff while the app is in the background; a spoken message queued across the switch. Pictures on a simulator, light and dark, normal and largest text.

### I2 · iPhone: rows and pause

> After B2 and I1. Build section 4 (app side) and the I2 rows of section 9.
>
> **Owned:** `mobile/native/MantaUI/{HandoffViews,HandoffStore,HandoffModels,ComposerView,ChatScreen,ChatOverflowSheet,VoiceRecordingSurface,ToolActivity}.swift` and tests.
>
> **Do and test:** as D2. The keyboard stays up when the pause starts. VoiceOver says start, done and failure once each. Keep the existing outbox identity across the switch; an already-submitted item uses its normal outcome, and unpausing must not submit it again.

### C1 · Clean-up, later

> When the lead confirms that no supported app uses them: remove the calls listed in section 9, their engine code and tests. **Must stay:** delivery of carried-over text already waiting, branch links, `summariesFor`.

## 13. After release

The lead runs this on a test chat, on desktop and iPhone at once:

1. Type a draft on the desktop, then hand off from the iPhone. Both show the running row and a paused composer; both end in the same thread, with the draft in place.
2. During the writing, send a message through a schedule. It arrives once, after the row.
3. Restart the server during the writing. The handoff completes.
4. Close and reopen the chat, load earlier, search for a word from the first part, jump to it.
5. Delete the chat. None of its parts comes back in search.
