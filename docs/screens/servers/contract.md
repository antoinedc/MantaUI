# Settings → Servers: hand-off (#486, PR 4)

Design: `mockup.html` (it wins on looks and wording). Reasons for the choices: `decisions.md`.
Behaviour: `docs/superpowers/specs/2026-12-24-own-servers.md` and `docs/reviews/2026-12-25-tech-review-own-servers.md`; the review wins.
Both are still on branch `needs-tech-check-add-your-own-job_3309b55b-c4de-43e7-af91-a4471b3fa934`.

**Goal.** Someone whose box is too small adds a Linux server with one command, sees whether it takes work, and can take it away safely.

**In:** the list, Add server, Remove. **Out:** choosing a server for a task, limits, pause, rename, history, charts, notifications, iPhone.
Don't add any other control.

## Flow
- **Entry:** Settings → Servers, a new section in SETUP after Box (lucide `Server` icon; a `custom` schema entry so search finds "server"; desktop only).
- **Add:** Add server → panel opens above the list → copy → run it on the server → the row appears, the panel closes, the line beside the button says so.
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
| updating | Updating (run) | Its running tasks go on. New ones go elsewhere until it's done. (No tasks: New tasks go elsewhere until it's done.) |
| removing | Removing (run) | Finishing N tasks, then Manta cleans it up. / Cleaning up. **No Remove button** |
| removing + `since` | Removing (danger) | No contact since T, so it isn't cleaned up yet. Wait for it to come back, or remove it now and clean it up by hand. |
| unreachable | No contact since T (danger) | [If it isn't back by U, its N tasks go on elsewhere. \| New tasks go elsewhere.] Check that it's on and online. If it is, run a new Add server command on it to repair the connection. |
| unused `low_memory` | Low on memory (warn) | Less than 1 GB is free. It takes new tasks again when there's more. |
| unused `low_disk` | Low on disk (warn) | It needs 10 GB free to take new tasks. Free up some space on it. |
| unused `starts_failed` | Tasks didn't start (warn) | The last two couldn't start here and went elsewhere. Manta tries this server again at U. |
| unused `too_old` | Update failed (warn) | Its version is too old for your box, so it gets no new tasks. Manta tries the update again by itself. |
| unused `not_isolated` | Not safe for tasks (danger) | It no longer keeps tasks away from your files and private network, so it gets none. Restart it to check again, or remove it. |
| unused `clean_failed` | Not removed (danger) | Manta couldn't clean it up. It gets no tasks. Try Remove again. |
| unused, unknown reason | Not taking tasks (warn) | New tasks go elsewhere. |

- **Readings:** "2 of 10 tasks running · Processor 25% used · Memory 38% used · 182 GB disk free". Leave out what is `null`; never show 0 for unknown.
  All unknown on a ready server: "No readings yet". With no contact, show only the tasks running. Processor is load ÷ cores, at most 100%.
- **Times:** the user's clock; add the day when it isn't today.
- **Equal names:** both rows also show "added 24 Dec, 14:02". Names wrap, never cut.
- **Order:** the order they were added. Rows never move by load.
- **Whole page:** loading, empty, couldn't load, older box, can't add (reason beside the disabled button). All in the mockup, as are the Add panel's and dialogs' sentences.

## What the box must send (for @tech-lead; changes to spec §7)
1. `reason` is one of the codes above, not a sentence: the app words it, and an unknown code has a fallback.
2. `servers:list` rows also carry `addedAt` (already stored) and `until`: the time its tasks move (unreachable) or it is tried again (`starts_failed`).
   A restart of the box restarts the 10 minutes, so the app can't work this out from `since`.
3. `servers:addCommand` also returns `addId` and `tailnetOnly`. `servers:changed` carries `joined: { addId, name, again }`, so the panel knows its
   command was used. Without it, repairing a known server adds no row and the panel would wait for ever.
4. `servers:remove` answers as soon as the removal has begun; the end arrives through the list. PR 1's call holds until the cleaning is over (up to 15 min).
   When it answers with `cleanupCommand`, show that dialog, whatever the row said before: contact can be lost in between.
5. A server that is being removed and goes silent keeps `removing`, with `since`.

## Accessibility and size
- Native guides: `copy-button`, `accessibility`, `dialog`. The app's `Modal` is kept instead of `<dialog>` for one look across Settings.
- Opening the panel focuses its heading, so the two sentences are read before the command. Closing it returns focus to Add server.
- After confirming Remove, focus goes to that row's name; when the row goes, to Add server. Redrawing the list never drops focus.
- One `role="status"` line announces added, repaired and removed. Changing readings are not announced.
- Remove's accessible name includes the server's name. Pulsing stops with reduced motion.
- Down to the 800 px minimum window: readings and long names wrap, Remove stays at the right, nothing scrolls sideways.

## Must keep
- With no server added, no command, timer or request beyond reading the list.
- The two sentences stay above the command, always visible.
- The confirmation names the unsaved tasks (first 5, then "and N more") and its button says "Remove and lose this work".
- A failed Remove request leaves the row as it was and says "Couldn't remove X: the box didn't answer. Try again."

## Acceptance
- Each table row above, from a fixture, shows its pill, line and button (or none).
- A server joining while the page is open appears without a reload; the panel closes; the line names it.
- A known server running the command: one row, "X was already here. Its connection is repaired."
- 15 minutes with the panel open: a new command, the note above it, and Copy copies the new one. With the panel closed, none is made.
- A blocked clipboard says so and selects the command.
- Escape and a click outside don't close the clean-up dialog.
- `null` readings are absent; two "ubuntu" rows can be told apart.
- Light and dark, 800 and 1280 px.

## New concepts
| New | Asked for? | Value | To build | Decision |
|---|---|---|---|---|
| Servers: list, add, remove | Asked, approved 24 Dec | The feature | Spec PRs 1–4 | None |
| Two sentences on what a server exposes | Spec and tech review | Informed choice | Text | None |
| Command that renews itself | My proposal | No dead command, no extra button | Same timer idea as `AddPhonePanel` | Default: yes |
| "Not safe for tasks" | Tech review finding 2 | Says why it is idle | The box already gets this with the readings | None |
| "added …" on equal names | My proposal | Not removing the wrong server | Text from `addedAt` | Default: yes |
| Box page: "Unpair this box" | Spec asked for wording | Can't be confused with removing a server | Two strings on desktop | **User** |

## Open: don't decide in the build
**Box page wording.** Recommended: "Remove server" → "Unpair this box" on desktop, same action. iPhone has no Servers page and keeps its wording.
Until the user says yes, leave the Box page as it is; the rest doesn't depend on it.
