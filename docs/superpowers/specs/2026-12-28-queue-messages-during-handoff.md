# Messages sent during a handoff wait on the box (2026-12-28)

Read at main 0db600ac. **Choice: put them in the handoff engine's existing journal (`state.held` in `handoffs.json`) and list that journal in the existing `inbox` frame.** No new store, screen, control or library.

## Why the journal
It already survives a restart, keeps order, moves to the successor when the handoff commits (`writeLinks`), drains to the current session when it doesn't (`endRun`, `abortToReady`, `rollback`), and settles an uncertain post by message id (`postReconcile`). Today only background results use it while the text is written; a prompt goes straight out and collides with the handoff (`admit`, `endsHold`), and during the switch it is refused (`admitFromSender`).

Rejected: OpenCode's own inbox (the old session would run the message, and it can't move between sessions); an in-app queue (lost when the app closes); a new store (a second order and a second recovery).

## Contract (pinned; both apps build on it)
- **Capability `handoff-queue-1`** in `BOX_CAPABILITIES`. With it an app never pauses. Missing or not known yet: today's pause, unchanged.
- **`thread:get` is unchanged**, `paused` included, so older apps pause as today. New apps read only `handoff.state === "running"`.
- **`opencode:prompt` during a handoff** answers `{held: true, messageId, deliveredTo}` once the message is on disk. Never the "busy" refusal. Same `messageID` again: same answer, one message. Clients must send a `messageID`. A missing `delivery` is stored as `steer`.
- **`opencode:inbox` and the `inbox` frame** list held prompts after OpenCode's own items, same item shape, one row per id, with a higher `rev` on every change. Held synthetics are not listed.
- **Actions on a held row** (same channels and outcomes): × and edit last → `cancelled` with `item`; Wait / Send now → `changed`. During a handoff "Send now" only switches it to `steer`; it never bypasses the handoff. Once its post has begun, the normal OpenCode path answers, asked on the live session.
- **Stop** is unchanged and does not touch the queue.
- **`opencode:run-command`** during a handoff is refused with the existing "A handoff is starting — try again in a moment."; the app keeps the text. A run with `background: true` works as today.

## Delivery
| What happens | Where the queue goes |
|---|---|
| Success | New session, in order, after the handoff message |
| Failure, five-minute limit, cancel, `/clear` | Current session, in order (`/clear`: before the clear, as held results today) |
| Something else moves the chat on while the text is written | Current session; the handoff then retries or stops, as today |
| manta-server restarts | Kept; follows the resumed or failed handoff |
| OpenCode restarts | Kept; the drain retries, checking by id first |

**OpenCode definitely refuses a queued message** (today: reported and dropped). A message from an app moves to a new section `state.returned[session]` of the same file and is listed as `queue`. The existing card then reads "Agent stopped — these are waiting. Send now, or ×." Send now posts it again and waits for the answer; a second refusal shows its reason and the row stays. Returned rows never block later messages, and follow a later handoff.

## Every way in
| Entry | During a handoff |
|---|---|
| Composer, attachments (stored as paths) | Changes: queued |
| Voice, spoken note | Changes: queued as one message; the note is a hidden file of it, so it moves and is removed with it |
| Slash commands | Changes: refused, text kept. OpenCode's command route takes no message id, so exactly-once can't be kept |
| `/clear`, `@agent` tasks, background runs | Stay |
| `/compact` | Stays blocked |
| Schedules, webhooks, peers, question answers, tracker posts | While the text is written: now wait too, instead of colliding. During the switch: unchanged |
| Task results | Stay (already held) |

## Box changes
- `handoff/engine.mjs`
  - `handingOff(target)`: `writing.has(target)`, or a `starting` record with `how: "clear"` from it. `admit` holds every prompt and synthetic while it is true. Delete the `endsHold` branch.
  - `admitUserPrompt`, used only by `opencode:prompt`. In order: id already in `held` / `returned` → the held answer; if it would be held, ask the parts it is forwarded past **and the target itself** whether they have the id (`partHolding`), with or without `resend` (desktop retries don't set it); then re-check synchronously and enqueue marked `fromApp`, or admit normally. Keep today's `resend` check otherwise.
  - `heldItems(sid)`, `cancelHeld(id)`, `setHeldDelivery(id, delivery)`. Never touch an `attempted` or claimed item. Edit the array in place and end an emptied hold as `dropHeldForSchedule` does.
  - `onHeldChanged(sid)` after every change to `held` / `returned`; both sessions when the queue moves.
  - `setPaused(false)` must not drain a target in `writing`.
  - `guardCommand(sid, {background})` refuses while `handingOff`, except background runs outside the switch.
- `handoff/state.mjs`: `returned` in `emptyState` and `normalizeState`. `handoff/wiring.mjs`, `index.mjs`: wire `onHeldChanged`.
- `streamInterp.mjs`: injected `heldItems`, merged in `inboxSnapshot`; `heldChanged(sid)` raises `rev` and emits (hydrates first if unknown).
- `rpc.mjs`: the prompt door, and held-first in the two inbox actions; keep `requests.cancel`.
- `boxCapabilities.mjs`, `src/shared/api.ts` (the prompt's reply), notes in `src/server/handoff/AGENTS.md`, `chat-inbox.md`, `agents-handoff-and-tasks.md`.

## Desktop changes
- `ChatPanel.tsx`: `paused` also needs `handoff-queue-1` to be absent; `handingOff` = capability and row `running`. `submit` uses `sendWhileBusy` when `running || handingOff`, except the app's own commands. If an idle send answers `held`, drop its optimistic row, set running false, stop hiding its inbox row and refresh the inbox. Compact stays disabled while `handingOff`.
- `PendingMessagesCard.tsx`: no "Agent stopped" footer while `handingOff`. Row note stays "runs next".
- `handoff.ts`: no "You can write again" words when nothing was paused.
- The pause code in `InputArea`, `useComposerController`, `useComposerAttachments`, `useVoice` stays for older boxes and is simply never switched on. Delete it when boxes without the capability are no longer supported.

## iPhone changes (`mobile/native/`)
- `BoxCapabilities.swift`: `handoffQueue`. `ChatSessionStore.swift`: `handoffPaused` false with it; `sendOrSteer` takes the `sendWhileRunning` path while handing off; a queued send must not leave the chat shown as running.
- `MantaAPIClient.swift`: read `held` from the prompt's reply. `PendingMessagesCard.swift`: same footer rule. `HandoffModels.swift`: same words rule.
- `ComposerView`, `VoiceOutbox` (`toDraft`), `refusedWhilePaused`: unchanged, for older boxes. A take is posted normally when not paused.

## Tests (ordinary paths)
Box, in `engine.queue.test.mjs` plus the rpc and `streamInterp` tests:
1. Success: three messages, one with an attachment, run once each in the new session, in order, after the handoff message; none is in the handoff text and the text is written once.
2. Failed write, five-minute limit and cancel: all reach the current session, in order.
3. Restart while writing and while switching: same results.
4. Lost reply then retry with the same id: while queued, after delivery, and when the first try had reached the old session just before the handoff.
5. ×, edit last, Wait, Send now on a queued row; frames carry a rising `rev`.
6. Refused message: stays listed, later ones go, Send now retries.
7. A schedule firing while the text is written neither drains the queue nor restarts the handoff.
8. A spoken message arrives once, still marked as spoken; a slash command is refused.

Each app: new box (no pause, row appears, survives the session switch), old box (pauses as today), late `held` answer to an idle send. Old app with a new box: `paused` still served.

Left out: a crash between two saves milliseconds apart.

## Tasks
Two tasks, in parallel, on the contract above: **A** box + desktop + shared (`src/`, `docs/`), **B** iPhone (`mobile/native/` only, including its fixture box). Merge A first; B is inert until a box has the capability.
