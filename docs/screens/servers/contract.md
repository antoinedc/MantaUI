# Settings → Servers: hand-off (#486, PR 4)

Design: `mockup.html` (it wins on looks and wording). Reasons for the choices: `decisions.md`.
Behaviour: `docs/superpowers/specs/2026-12-24-own-servers.md` and `docs/reviews/2026-12-25-tech-review-own-servers.md`; the review wins.
Both are still on branch `needs-tech-check-add-your-own-job_3309b55b-c4de-43e7-af91-a4471b3fa934`.
Round 2 (25 Dec) checked the design against PR 1 as built (74689d0db6). What changed is listed at the end of `decisions.md`.

**Goal.** Someone whose box is too small adds a Linux server with one command, sees whether it takes work, and can take it away safely.

**In:** the list, Add server, Remove. **Out:** choosing a server for a task, limits, pause, rename, history, charts, notifications, iPhone.
Don't add any other control.

## Flow
- **Entry:** Settings → Servers, a new section in SETUP after Box (lucide `Server` icon; a `custom` schema entry so search finds "server"; desktop only).
- **Add:** Add server → panel opens above the list → copy → run it on the server → the panel says the server is setting itself up →
  its first real call to the box: the row appears, the panel closes, the line beside the button says so.
  If the setup stops: the panel says so at its top and shows a new command. No row at any point.
- **Repair:** the same steps on a server already in the list. Its row stays as it is.
  Closing the panel (×, Escape, or Add server again) does not cancel the command. Nothing is asked of the box until Add server is pressed.
- **Remove:** Remove… → confirm → the row says Removing → the row goes and the line says so. With no contact: confirm → clean-up command → Done.

## Components
| Part | Use | Change |
|---|---|---|
| Page, card, rows | `GroupCard`, `wm-srow` look | A row holds name + pill, a readings line, a reason line |
| State | `StatePill` (`work/settingsParts.tsx`) | New tone `run`: accent on accent-bg, dot pulsing like `StatusDot` running |
| Confirm | `ConfirmModal`, `confirmTone="danger"` | None |
| Clean-up command | `Modal` size sm **without** `onDismiss` | None. The command is shown only here |
| Copy | `Button` with a text label; clipboard through the preload bridge, as in `UpgradeGate` | Not `CopyButton`: it hides a failed copy |
| Errors, older box | `Callout`, `UpdateBoxNote` | None |

No new tokens. New hook classes: `manta-servers-add`, `manta-servers-panel`, `manta-servers-copy`, `manta-servers-remove`.

## States and wording
| State | Pill (tone) | Reason line |
|---|---|---|
| ready | Ready (ok) | none |
| ready + `update_failed` | Ready (ok) | The last update didn't work. It keeps running the previous version, and Manta tries again by itself. |
| full | Full (quiet) | New tasks go elsewhere until one of these ends. |
| preparing | Preparing (run) | Copying your recent projects to it. It takes tasks when that's done. |
| reconnecting | Reconnecting (run) | Your box just restarted. New tasks go elsewhere until this server calls it. **No Remove button** |
| updating | Updating (run) | Its running tasks go on. New ones go elsewhere until it's done. (No tasks: New tasks go elsewhere until it's done.) |
| removing | Removing (run) | Finishing N tasks, then Manta cleans it up. / Cleaning up. **No Remove button** |
| removing + `since` | Removing (danger) | No contact since T, so it isn't cleaned up yet. Wait for it to come back, or remove it now and clean it up by hand. |
| unreachable | No contact since T (danger) | [If it isn't back by U, its N tasks are stopped and your chat is told. \| New tasks go elsewhere.] Check that it's on and online. If it is, run a new Add server command on it to repair the connection. |
| unused `low_memory` | Low on memory (warn) | Less than 1 GB is free. It takes new tasks again when there's more. |
| unused `low_disk` | Low on disk (warn) | It needs 10 GB free to take new tasks. Free up some space on it. |
| unused `starts_failed` | Tasks didn't start (warn) | The last two couldn't start here and went elsewhere. Manta tries this server again at U. |
| unused `too_old` | Update failed (warn) | Its version is too old for your box, so it gets no new tasks. Manta tries the update again by itself. |
| unused `not_isolated` | Not safe for tasks (danger) | It no longer keeps tasks away from your files and private network, so it runs none. Restart it to check again, or remove it. |
| unused `clean_failed` | Not removed (danger) | Manta couldn't clean it up. It gets no tasks. Try Remove again. |
| unused, unknown reason | Not taking tasks (warn) | New tasks go elsewhere. |

**The box (always the first row).** The server the user already has is listed with nothing to press; it replaces the empty state.
Same look and readings line as the others. Its name, with "This box" quiet beside it. No Remove and no other control (unpairing stays on the Box page).

| State | Pill (tone) | Reason line |
|---|---|---|
| running < places | Ready (ok) | Your chats run here, and tasks when no other server takes them. |
| running ≥ places | Full (quiet) | New tasks wait here until one of these ends, unless another server has room. |

`servers:list` always carries it: `box: { name, running, places, cpuPct, memUsedPct, diskFreeGb }`. An added server with the box's name shows "added …".

- **Readings:** "2 of 10 tasks running · Processor 25% used · Memory 38% used · 182 GB disk free". Leave out what is `null`; never show 0 for unknown.
  All unknown on a ready server: "No readings yet". With no contact, show only the tasks running. Processor is load ÷ cores, at most 100%.
- **Times:** the user's clock; add the day when it isn't today.
- **Equal names:** both rows also show "added 24 Dec, 14:02", and both Remove dialogs start with "The one added 24 Dec, 14:02.":
  the clean-up command would also work on the wrong server. Names wrap, never cut.
- **Add panel after the command is used:** no command and no Copy; the texts are in the mockup (setting itself up, repairing, stopped).
  When the panel is closed meanwhile, only the list and the line beside the button tell the end.
- **Order:** the order they were added. Rows never move by load.
- **Whole page:** loading, only the box, couldn't load, older box, can't add (reason beside the disabled button; the box's row still shows). All in the mockup, as are the Add panel's and dialogs' sentences.

## What the box must send (for @tech-lead; changes to spec §7)
1. `reason` is one of the codes above, not a sentence: the app words it, and an unknown code has a fallback.
2. `servers:list` rows also carry `addedAt` (already stored) and `until`: the time its tasks move (unreachable) or it is tried again (`starts_failed`).
   A restart of the box restarts the 10 minutes, so the app can't work this out from `since`.
3. `servers:addCommand` also returns `addId` and `tailnetOnly`. `servers:changed` carries `joined: { addId, name, again }`, so the panel knows its
   command worked. Without it, repairing a known server adds no row and the panel would wait for ever. See 6 for when it is sent.
4. `servers:remove` answers as soon as the removal has begun; the end arrives through the list. PR 1's call holds until the cleaning is over (up to 15 min).
   When it answers with `cleanupCommand`, show that dialog, whatever the row said before: contact can be lost in between.
5. A server that is being removed and goes silent keeps `removing`, with `since`.

1 to 5 were accepted by @tech-lead on 25 Dec (review of PR 1, section 4). **6 to 8 are new and need a yes from @tech-lead:**

6. **A server is listed from its first real call, not from the moment the command is used.** PR 1 writes the row before the download and
   install (22 s in the timed run) and takes it away when they fail.
   - `servers:list` leaves out a server that has never made a real poll (`check: true` doesn't count). That has to be stored: `heardAt` is lost at a restart.
   - `servers:changed` carries `joining: { addId, name, again }` when the code is used, `joined` at the first real poll with the new
     credential, and `joinFailed: { addId, name }` when the row is dropped.
   - A server that hasn't called 15 minutes after its join is dropped by the box and its access ends. That also clears what a killed
     setup or a power cut leaves, which the server can't report. A repair is never dropped.
7. **A cut in the first 1–2 seconds leaves no row** (review round 4's comment on #486: in `joinServer`, stop when the connection is gone, before saving).
   With 6 such a row would no longer show, but it should not be written either. Needed before this screen ships.
8. **After a box restart, "not heard yet" is not "no contact".** `state: "reconnecting"` from the box's start until the server's first call,
   for at most 60 s (its retries are up to 30 s apart); then `unreachable`, with `since` = the box's start.
   - `servers:remove` refuses during that minute. Today it takes such a server for silent, ends its access and leaves everything on it.
   - Store `since` when a server becomes unreachable, so one that was silent before the restart still says so at once and can be removed.

## Accessibility and size
- Native guides: `copy-button`, `accessibility`, `dialog`. The app's `Modal` is kept instead of `<dialog>` for one look across Settings.
- Opening the panel focuses its heading, so the two sentences are read before the command. Closing it returns focus to Add server.
- After confirming Remove, focus goes to that row's name; when the row goes, to Add server. Redrawing the list never drops focus.
- One `role="status"` line, always in the page, announces added, repaired and removed. Announce once that a setup stopped.
  Changing readings and "setting itself up" are not announced.
- When the panel changes by itself, keep the focus; only if the focused control went (Copy), move it to the panel's heading.
- Remove's accessible name includes the server's name. Pulsing stops with reduced motion.
- Down to the 800 px minimum window: readings and long names wrap, Remove stays at the right, nothing scrolls sideways.

## Must keep
- With no server added, no command, timer or request beyond reading the list.
- The two sentences stay above the command, visible whenever a command is.
- "X was added" is never said before the server has called the box.
- The confirmation names the unsaved tasks (first 5, then "and N more") and its button says "Remove and lose this work".
  When the box can't tell (`unsaved: null`): "Manta can't tell right now if some work is only on this server. If there is, it will be lost."
- A failed Remove request leaves the row as it was and says "Couldn't remove X: the box didn't answer. Try again."

## Acceptance
- Each table row above, from a fixture, shows its pill, line and button (or none).
- A server joining while the page is open: the panel says it is setting itself up; at its first call the row appears without a reload,
  the panel closes, the line names it.
- Ctrl-C during the setup: no row at any moment; the panel says it stopped and shows a new command that works.
- The setup killed so that it can't report: no row, and after 15 minutes the box has dropped it.
- Box restarted with one healthy and one long-silent server: Reconnecting then Ready, without Remove meanwhile; the other keeps its old "No contact since".
- A known server running the command: one row, "X was already here. Its connection is repaired." One that is being removed, or wasn't cleaned up: "X is connected again, but you removed it, so it gets no tasks."
- 15 minutes with the panel open: a new command, the note above it, and Copy copies the new one. With the panel closed, none is made.
- A blocked clipboard says so and selects the command.
- Escape and a click outside don't close the clean-up dialog.
- `null` readings are absent; two "ubuntu" servers can be told apart in the list and in both Remove dialogs.
- Light and dark, 800 and 1280 px.

## New concepts
| New | Asked for? | Value | To build | Decision |
|---|---|---|---|---|
| Servers: list, add, remove | Asked, approved 24 Dec | The feature | Spec PRs 1–4 | None |
| Two sentences on what a server exposes | Spec and tech review | Informed choice | Text | None |
| Command that renews itself | My proposal | No dead command, no extra button | Same timer idea as `AddPhonePanel` | Default: yes |
| "Not safe for tasks" | Tech review finding 2 | Says why it is idle | The box already gets this with the readings | None |
| "added …" on equal names | My proposal | Not removing the wrong server | Text from `addedAt` | Default: yes |
| Setup shown in the panel before the server is listed | My proposal, round 2 | Never says "added" for a setup that then fails | Points 6 and 7: a stored mark and two events | Default: yes |
| "Reconnecting" after a box restart | My proposal, round 2 | A healthy server can't be removed by mistake | Point 8: one state and a stored time | Default: yes |
| Box page: "Unpair this box" | Spec asked for wording | Can't be confused with removing a server | Two strings on desktop | **User** |

## Open: don't decide in the build
**Box page wording.** Recommended: "Remove server" → "Unpair this box" on desktop, same action. iPhone has no Servers page and keeps its wording.
Until the user says yes, leave the Box page as it is; the rest doesn't depend on it.
