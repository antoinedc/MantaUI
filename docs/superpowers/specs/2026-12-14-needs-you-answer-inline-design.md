# Needs you: answer inline — design note

Date: 2026-12-14 · Builds on the approved spec `2026-12-14-needs-you-answer-inline.md` (§3, §5, §11a) · Mockup: `2026-12-14-needs-you-answer-inline-mockup.html` (self-contained; theme, narrow width and the design notes toggle at the top; every control works with mock calls).

**Problem in one line:** the user can't settle a tracker question from Needs you, and can't tell what an answer would do; the card must ask one plain question, say what each choice leads to, and let them answer, take the recommendation, dismiss it, or look at the item.

## 1. Layout (one item-wait, top to bottom)

Everything is today's `ItemShell` + `QuestionCard` + `DoneRow` in `NeedsYou.tsx`; only the wording and three small `QuestionCard` changes are new (§6).

1. **Label row** (unchanged): red "Waiting on you" label, left. Right: the **age** (replaces today's bare `relativeAgo`). Wraps under the label on narrow widths.
2. **Title** (unchanged): `#12 Export reports as CSV`.
3. **Who-line** (unchanged): Manta badge, **Manta**, and `itemWaitWords().who`.
4. **Lead** (the "why" line, unchanged except: the box-worded reasons lose their closing "Tell Manta …" sentence, which becomes the question; §3).
5. **Error slot** (existing `role="alert"` line in `ItemShell`).
6. **`QuestionCard`** (existing, inside the existing offline `fieldset`):
   - header: the question sentence as the card title (pass it as `header`, leave `question` empty, so it reads in ink, not the faint subtitle);
   - options (existing option rows, "Recommended" green pill, recommended preselected);
   - the typed answer box (existing; a textarea when there are no options; hidden for choice-only);
   - the **next-lines** in the card's existing `note` slot: two lines, "If you answer: …" / "If you dismiss: …";
   - actions (existing row): primary on the left, **Dismiss** (ghost) on the right.
7. **View item**: a link-style button right-aligned under the card, where today's "Open session" sits (same classes as `OpenSession`). Replaces "Open conversation".

One primary action per card: the primary button. Dismiss is ghost; View item is a quiet link.

## 2. Copy

### 2.1 Card strings

| Key | Text |
|---|---|
| age | `Asked {n} {minute(s)/hour(s)/day(s)} ago` (same word form as `updatedLabel` in `fleetView.ts`; "Asked just now" under a minute) |
| age, refreshed (refreshes 1–2, not yet at cap) | `Asked 1 day ago · still relevant, checked 2 hours ago` |
| age, at cap (refreshes = 2 and older than 24 h since the last check) | `Asked 3 days ago · still open` |
| primary, recommended option selected, no typed text | `Go with “{recommended}”` |
| primary, otherwise | `Submit` |
| primary, after a failed send | `Submit again` (Go with keeps its label; the alert says it failed) |
| primary, busy | `Sending…` |
| Dismiss | `Dismiss` · tooltip `Stop asking this question` |
| Dismiss, busy | `Dismissing…` |
| text box, options present | placeholder `Or type your own answer…` (today's) |
| text box, no options | placeholder `Type your answer…`, accessible name `Your answer` |
| empty Submit, text card | `⚠ Type an answer, or dismiss the question.` |
| empty Submit, choice-only | `⚠ Pick one, or dismiss the question.` |
| counter (from 900 characters) | `{n} / 1000` |
| View item | `View item` · accessible name `View item #12: {title}` |

### 2.2 Next-lines (`note` slot), by `next.kind`

| `next.kind` | If you answer: | If you dismiss: |
|---|---|---|
| `resume`, `how: "launch"` (a task is queued) | `{Agent} picks this up again with your answer.` | `{Agent}’s step continues without this question.` |
| `resume`, `how: "round"` (the handler that asked) | `{Agent} picks this up again with your answer.` | `{Agent} doesn’t pick it up again. Manta picks the next step without asking this again.` |
| `manta-step` | `Manta acts on your answer for “{step}”.` | `“{step}” is closed without acting.` |
| `apply`, no-project | `The item moves to the project you choose, right away.` | `The item is dropped.` |
| `apply`, duty-conflict | `The agent you choose {sorts / chases} them from now on.` | `Manta keeps doing it.` |
| `sorter` | `Manta picks the next step with your answer.` | `Manta picks the next step without asking this again.` |

The primary and Dismiss buttons carry `aria-describedby` → the next-lines, so a screen reader hears the consequence with the button.

### 2.3 After a press (`DoneRow`, stays until the user leaves the page)

| Outcome | Text |
|---|---|
| Answer / Go with | `Answer sent: “{answer or choice}”. {the "If you answer" sentence}` |
| apply, no-project | `Answer sent: “Website”. The item is now in Website.` |
| apply, duty-conflict | `Answer sent: “Tech Lead”. Tech Lead sorts them from now on.` |
| Dismiss | `Dismissed. {the "If you dismiss" sentence}` |
| `STALE` refusal | `Already settled: {server reason}.` (e.g. `it was answered on your phone`) |

### 2.4 Box-worded reasons: the question sentence (client-worded, `question === ""`)

| Reason | Question |
|---|---|
| no-handler | `Who should take the next step, or should Manta skip it?` |
| label-repeat | `Try once more, change the plan, or drop it?` |
| no-next-label | `What’s the next step, or is this done?` |
| stuck | `Hand it to someone else, change it, or drop it?` |
| no-project | `Which project is this for?` |
| duty-conflict | `Who should sort this project’s new items?` / `Who should chase this project’s stuck items?` |

Their lead line keeps today's first sentence(s) and drops the "Tell Manta …" sentence.

### 2.5 View item dialog

| Key | Text |
|---|---|
| heading (`h1`) | `#12 {title}` |
| meta | `{projectName} · {Open / In progress / Done / Dropped}` |
| sections | `Why it was filed` · `Open steps` · `Question` · `History` |
| step row | `{name} · round {n} — {note}` |
| no steps | `No open steps.` |
| question | the sentence, then `Asked {age}` |
| no question | `No open question.` |
| history foot | `The last 20 events, oldest first.` |
| loading | `Loading item…` + three skeleton lines |
| `NOT_FOUND` | `This item no longer exists. It may have been merged into another item or removed.` (`role="alert"`) |
| `UNAVAILABLE` | the server's sentence (`role="alert"`) |
| close | `Close` |

Event wording (`who`: you → "You", manta and box → "Manta", agent → its name, else "An agent"; time as `11 Dec, 14:05`):

| Kind | Text |
|---|---|
| held | `{Who} asked you: “{note}”` |
| answered by you | `You answered: “{answer}”` · dismissed: `You dismissed the question.` |
| answered by facts | `The question was settled on its own: {why}` |
| answered by recheck | `The question expired: {why}` |
| answered by sorter | `Manta settled the question: {why}` |
| refreshed | `Manta checked the question: still relevant. {why}` |
| label-added | `{Who} added the step “{step}”{ for {agentName}}.` |
| label-removed | `The step “{step}” was closed{: note}.` |
| work-started | `{agentName} started work on “{step}”.` |
| work-ended | `{agentName} finished work on “{step}”{: note}` |
| commented | `{Who} commented: {note}` |
| state-set | `{Who} changed its state{: note}.` |
| merged | `Merged into another item{: note}.` |
| shipped | `Shipped{: note}.` |
| anything else | `Updated.` |

## 3. States

| State | When | What the user sees | Primary action |
|---|---|---|---|
| Options + recommendation | `options` and `recommended` | recommended preselected with its pill; primary reads `Go with “B”` | Go with |
| Options, no recommendation | `options` only | nothing preselected; `Submit` | Submit |
| Free text | no `options` | textarea (2–8 lines, grows), `Submit` | Submit |
| Choice-only | `choiceOnly` | options, no text box | Submit |
| Refreshed | `refreshes` 1–2 | first in its project group; age adds `· still relevant, checked …` | as above |
| At cap | `refreshes = 2`, last check > 24 h ago | natural place; age adds `· still open` | as above |
| Busy | call out | the whole card's `fieldset` disabled; pressed button reads `Sending…` / `Dismissing…` | — |
| Empty Submit | Submit with nothing chosen or typed | error text with icon under the field; field outlined; focus moves to it | Submit |
| Refused (`UNAVAILABLE`, `INVALID`, network) | call fails | `role="alert"` line above the card with the server's sentence; choice and text kept; `Submit again` | Submit again |
| `STALE` | hold moved on | the card becomes a `DoneRow`: `Already settled: {why}.`; the list reloads | — |
| Done | success | `DoneRow` with the consequence | — |
| Offline | box unreachable | today's behaviour: the card's fieldset is disabled with the unreachable tooltip; View item disabled the same way | — |
| View item: loading / loaded / not found / unavailable | | §2.5 | Close |

Transitions: card → busy → done row (or back to the card with the alert). A `STALE` reply turns the card into the settled row first, then reloads, so the reason stays visible after the reload drops the item.

## 4. Keyboard and accessibility

- Tab order in a card: options (one tab stop, arrow keys move between radios), text box, primary, Dismiss, View item.
- Enter in the text box submits (the existing behaviour); in the textarea Shift+Enter is a new line, and Enter checks `isComposing` first (`ime-safe-enter-submit`).
- Validation: the text box has `required`/`maxlength=1000` and the card form keeps Submit **enabled**; an empty Submit shows the error with `:user-invalid`, sets `aria-invalid="true"` and links the error with `aria-describedby` only while shown, and moves focus to the field (`required-field-feedback`, `accessible-error-announcement`). Choice-only does the same on the option group.
- Refusals use the existing `role="alert"` line; the done row is the existing `role="status"`.
- View item: native `<dialog>` opened with `showModal()`, named by `aria-labelledby` → its `h1`; no `role="dialog"`, `aria-modal`, focus trap or Esc handler. `autofocus` on `Close` (the only control); Esc and the back gesture close it; focus returns to View item natively. `closedby="any"` is added as progressive enhancement (it is read-only, so a click outside loses nothing). `overscroll-behavior: contain` on `dialog:modal` and `::backdrop`. The header and Close stay put; only the body scrolls (`dialog`).
- Loading body carries `aria-busy="true"`.
- Contrast: all text uses existing tokens that pass the contrast gate; the next-lines are `tx2`; the error is `danger`. Targets: buttons 32 px high, option rows full width, View item ≥ 28 px.
- Reduced motion: the skeleton pulse runs only under `prefers-reduced-motion: no-preference`.

## 5. What @dev reuses or changes

| Piece | Reuse / change |
|---|---|
| `ItemShell`, `DoneRow`, offline `fieldset`, `UNREACHABLE_TITLE` (`NeedsYou.tsx`) | Reuse as is; `ItemShell`'s right-hand age gets a text override for item-waits. |
| `QuestionCard` (`Cards.tsx`) | Reuse, with three small additions, all off by default so task questions don't change: (1) `goWith` — when the selection is exactly the recommended option and no text is typed, the primary reads `Go with “B”`; (2) honour `custom: false` on a question (hide the text box: choice-only); (3) `busy?: "submit" \| "dismiss"` for the busy labels. With no options the free box renders as a textarea with the "Type your answer…" placeholder, and Submit stays enabled with native validation. |
| `note` slot of `QuestionCard` | The next-lines. |
| `Button`, `Pill`, `Card` | Unchanged. |
| `OpenSession` link classes | View item. |
| `StopTaskDialog` pattern (`agents/StopTaskDialog.tsx`) | View item dialog: same `showModal()` effect, `returnValue` handling and chrome; wider (`min(560px, 100vw − 32px)`), `max-height: min(80vh, 720px)`, flex column with a scrolling body. |
| `updatedLabel` (`fleetView.ts`) | The age words ("Asked 2 days ago"). |
| `itemWaitWords` (`trackerView.ts`) | Keeps `who` and `lead`; gains the question sentence for box-worded reasons (§2.4) and stops appending "Tell Manta …" to the lead. |

**Payload mapping** (client): typed text present → `answer` (with an option also chosen: `"{option} — {text}"`); option only → `choice` (the `optionValues` entry when present). Go with → `choice: recommended`.

## 6. Decisions the spec left open (made here)

1. **Go with is the primary button's label, not a second button.** With the recommendation preselected (spec §3), a separate "Go with" next to "Submit" would be two buttons that send the same thing. So the primary reads `Go with “B”` while B is selected and nothing is typed, and `Submit` once the user picks another option or types. AC-6 holds (the card shows `Go with “B”`; pressing it sends `choice:"B"`; no recommendation → no such label). *Alternative if you prefer the literal reading:* a separate primary `Go with “B”` plus a default-tone `Submit`, with nothing preselected.
2. **Option plus typed text** is sent as one free-text answer, `"{option} — {text}"`, because the RPC takes exactly one of `answer` / `choice` and the existing card lets the user do both.
3. **The question is the card's title** (ink), not the faint subtitle task questions use.
4. **Both consequences are shown before the press** (two short lines), and the chosen one is repeated in the done row. This is the direct answer to "I'm not exactly sure what it would do".
5. **Box-worded reasons get real questions** (§2.4); the spec's "the closing Tell Manta … sentence becomes the question" would have produced instructions, not questions.
6. **`apply` copy refined**: "{Choice} is set right away" reads oddly for a project or an agent; §2.2 words each case.
7. **Refresh age says "checked {n} hours ago"** instead of "checked today", which turns false after midnight.
8. **`STALE` becomes a settled row**, not an alert, so the reason survives the reload that removes the card.
9. **Submit stays enabled** on item-wait cards with native validation (spec §9, guide `required-field-feedback`), instead of today's disabled-until-answered `QuestionCard` rule. Task questions keep today's rule.
10. **View item allows click-outside to close** (`closedby="any"`, progressive): the dialog is read-only.
11. **Dismiss on no-project stays one press**, as approved; its next-line says plainly "The item is dropped."

## 7. New concepts

None beyond the approved spec. Marked "NEW" in the mockup (spec items, new to the product): the next-lines, the `Go with` label, View item and its dialog, and the refreshed/at-cap age wording.

## 8. Proposals (not in the mockup; each needs your OK)

- **Undo for Dismiss on a no-project item** (a few seconds), because that one press drops the item. Today it relies on the next-line warning only.
- **"Try again" in the View item dialog** when the item can't be read; today the only way is Close and reopen.

## 9. Acceptance additions (on top of spec §7)

- The primary label follows the selection as in §6.1; with no `recommended` it never reads "Go with".
- A box-worded card shows the §2.4 question and its lead has no "Tell Manta" sentence.
- Empty Submit shows the §2.1 error, sets `aria-invalid="true"`, and focuses the field; typing clears it.
- `STALE` leaves a `DoneRow` reading `Already settled: …`.
- Each done row carries the §2.3 consequence.
- View item: focus starts on Close; Esc closes; focus returns to View item; only the body scrolls.

## Guides used (modern-web-guidance)

`dialog`, `required-field-feedback`, `accessible-error-announcement`, `form-fields-automatically-fit-contents` (textarea `field-sizing: content`, progressive: without it the textarea is a fixed 2 lines and scrolls), `ime-safe-enter-submit`.
