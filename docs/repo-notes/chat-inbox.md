# Messages sent while the agent works (inbox, steer)

Read this on demand: sending while the agent works, pending card, Stop. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Patterns worth knowing" -->

- **Messages sent during a handoff (`handoff-queue-1`).** The composer is not paused: they wait on the box
  (`src/server/handoff/AGENTS.md`), are listed in the same `inbox` frame after OpenCode's own items, and run after the
  handoff. `opencode:prompt` answers `{held: true}`. × / Wait / Send now use the same channels; while a row is held the box
  answers them itself. On a box without the capability the app pauses as before.

- **Messages sent while the agent is working — native steer + the server
  inbox (no abort, no client queue).** When the user submits while `running`
  is true, the message is delivered INTO the running turn by opencode itself:
  `opencodePrompt(..., { delivery: "steer" })` / `opencodeRunCommand({ ...,
  delivery: "steer" })` (`POST /api/session/{id}/prompt|command` with
  `delivery`). V2 injects it at the turn's next step, so the agent reads it
  without waiting for the whole turn and **nothing is aborted**. This replaced
  the old drain (abort at the next tool boundary + a client `messageQueue` +
  a `[running, messageQueue]` drain effect + `isDrainAbortError` suppression);
  all of that is deleted — do NOT reintroduce an abort-to-send or a client-side
  queue. Server side: `src/server/opencode.mjs` forwards `delivery` and, when
  it is set, SKIPS `syncSessionControls` (a steered message never switches the
  session's model/agent mid-turn; the pickers apply from the next idle send).

  **Enter = Now, ⌥Enter = After this turn (v2-next, D-A1).** While the agent
  runs, Enter is the steer send above ("Now"); **⌥Enter** (Alt+Enter on
  Windows/Linux) is the SAME busy send with `delivery: "queue"` — the message
  waits for the turn to end. Same refusals, same question-rejection, same one
  in flight, same draft-clearing rule: `submit(…, { delivery })` just threads the
  choice into `sendWhileBusy`. Idle, ⌥Enter is an ordinary send (identical to
  Enter; `submit` ignores `delivery` outside the busy branch). `InputArea`
  consumes the chord with `preventDefault` so macOS Option+Enter inserts nothing.
  The chord, the running hint row (`⏎ send now · ⌥⏎ after this turn`, `Alt+⏎` off
  macOS), the **Send** label (not "Queue") and the running placeholder
  ("Message the agent…") all key off one optional prop, `onSubmitAfterTurn`,
  which only the session composer passes.

  **The busy send is its own path** (`sendWhileBusy` in `ChatPanel.tsx`, the
  pure decisions in `src/renderer/inboxState.ts`), not the idle `submit()`:
  it never touches `running`, adds no optimistic transcript row (the pending
  card shows the message until it is delivered), and applies no model/agent.
  Local slash commands (`/clear`, `/fork`, `/compact`, `/help`) are REFUSED
  with a visible message ("Stop the agent or wait for it to finish before
  /clear"); an opencode `/name args` goes as a steered command. One busy send
  is in flight per panel (a second Enter is ignored; the Send button is
  disabled). The composer is cleared only AFTER the box accepted the message,
  and only if it still holds exactly the submitted draft — otherwise just the
  submitted attachments are removed and the user's newer text stays; on failure
  nothing is cleared and the error is shown. A pending **question** is rejected
  first, awaited (`rejectPendingQuestions` in `useSseBus.ts`; a card is removed
  only once ITS rejection succeeded); if that fails NOTHING is sent and the
  error is shown. A pending permission is left alone.

  **The pending card is the box's `inbox` frame, not local state.**
  `PendingMessagesCard` (`src/renderer/PendingMessagesCard.tsx`, in the same
  ambient-stack slot and priority the old "⏳ queued" card had) lists
  `inboxItems` — the box interpreter's FULL list of pending user messages for
  the session (`{epoch, rev, items}`), so it survives a reload and shows on a
  second desktop. It is seeded by `opencode:inbox` on open and on every
  `resync` (the client-synthesised events-reconnect frame).
  **Acceptance rule (K3, `acceptInbox` / `createInboxTracker`):** per session
  keep the `{epoch, rev}` shown plus a client-wide set of retired epochs; the
  same epoch replaces only with a higher `rev`; a new non-retired epoch (a
  restarted server) replaces and retires the old one; a retired epoch's payload
  is always dropped; an RPC answer requested before the latest `resync` is
  dropped (a late reply from a dead server must not overwrite the new one); and
  an answer arriving after the panel moved to another session is dropped (the
  tracker is disposed with the effect). Clients never build the list from raw
  events.

  **The card's shape (approved mockup, no reordering — D-A2).** Header
  `Pending · N message(s)` + **↑ edit last**; one row per item, oldest first:
  the text on one line with an ellipsis, then per kind: a Now (`steer`) row has
  NO badge, a quiet `sent after this step` (`runs next` once the agent is not
  running) and a bordered **Wait** button; an After this turn (`queue`) row has
  the neutral **After this turn** badge and a primary **Send now** button;
  every row has a bordered **×** (same style as Wait). When the agent is NOT
  running and at least one After item remains, a footer reads "Agent stopped —
  these are waiting. Send now, or ×." (`showStoppedFooter`). The text/label
  rules are pure helpers in `inboxState.ts`.

  **A send into a running turn shows at once.** The busy send adds a local
  "sending…" row (spinner, controls disabled) and clears the composer before
  the request goes out; a prompt carries a client-minted `msg_` id
  (`opencodePrompt(..., { delivery, messageID })`), so the box's own row
  replaces it exactly; a failed send removes the row, puts the draft and its
  attachments back (if the composer is still empty) and shows the error.
  Busy sends are chained, not refused: a second Enter goes out after the first.
  **An idle send never flashes the card**: V2 lists it in the inbox for an
  instant, but it is already the optimistic transcript row, so inbox items that
  appear during an idle send (and 3 s after) are hidden for up to 5 s
  (`cardItems` in ChatPanel).

  **Send now / Wait are N1** (`opencode:inbox-set-delivery`,
  `window.api.opencodeInboxSetDelivery({ sessionId, id, delivery })`): Send now
  asks for `steer`, Wait for `queue`. The outcome comes from authoritative
  evidence on the server and `describeInboxSetDelivery` maps it: `changed` →
  nothing more to do (the next `inbox` frame flips the badge); `delivered` →
  toast "Already sent to the agent"; `unknown` → error banner "Couldn't confirm
  the change — check the pending list"; a thrown error → an error banner with
  its message. One action in flight per row: cancel and delivery changes share
  one busy set, and a busy row's controls are all disabled.

  **× and ↑ edit last keep the cleanup spec's semantics.** Both call
  `opencode:inbox-cancel` (the ↑ key on an empty composer and the header's
  "↑ edit last" button are the same `editLastInboxItem`: the newest item not
  already being acted on), whose outcome comes from authoritative evidence only
  — `cancelled` (the text goes back to the composer for edit-last; an
  attachments note says to re-attach), `delivered` ("Already sent to the
  agent"), `unknown` ("Couldn't confirm it was cancelled — it may still be
  sent", and NOTHING is restored, since restoring could make the user send it
  twice). `describeInboxCancel` owns that mapping. Every branch reports.

  **Stop is unchanged for the user.** Esc / the stop button →
  `opencodeAbort` → V2 `POST /api/session/{id}/interrupt?resume=true`: the turn
  stops (the box's `aborted` frame shows the "Aborted" notice, as always) and
  pending *steering* input then runs as the next turn; *queued* prompts stay
  parked. Internal callers of the abort path keep `resume=false`. Nothing in the
  renderer issues an abort any more except the user's Stop, so the `aborted`
  frame is always shown.

