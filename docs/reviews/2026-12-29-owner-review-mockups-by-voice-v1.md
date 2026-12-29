# Owner review: mockups by voice, V1 (one press, one honest verdict)

29 Dec 2026, @tech-lead. Plan: `docs/superpowers/specs/2026-12-29-mockups-by-voice-technical.md`.

```
VERDICT: CHANGES (one blocking cause, one small fix beside it)
COMMIT: 7023ae8975437a12b94669d9cd465f12bf9c9a3d
RAN: targeted tests + typecheck on the commit and on it merged with main 647d5bcd; the app's own Electron check; a probe of two more pages
```

Everything around the press is right: who may ask, what is refused, the message checks, no visible change, one voice control. What fails is the
promise the feature rests on: **"it is showing" is said of things nobody can see**, on ordinary mockup patterns.

## Blocking

### 1. "Showing" is decided without looking at what hides or moves the result
Evidence: `evidence/mockups-by-voice-v1-2026-12-29/` (`common.html`, `results.txt`), asked through the real app and call path.

| Named result | Verdict | What was on screen | Pressed? |
|---|---|---|---|
| Text in a folded panel (`max-height: 0`, clipped), button wired to nothing | `already` | Nothing | No |
| A folded panel that its button opens | `already` | Nothing | **No: voice can never open it** |
| A drawer parked just outside the window | `already` | Nothing | **No: voice can never open it** |
| A line at the bottom of a scrolling box | `done` | Nothing: still below the box's edge | Yes |
| A message that slides in over 0.25 s | `not-done` | The message, fully visible | Yes |

The first four break "Done when" 1 and 3 and would make Manta say "“L” is (already) showing". The last makes it say "the mockup did not show it".

**Cause, one for all five.** The kit decides `already` / `done` from styles alone (`pageViewsScript.mjs` `press`, `act`, `arrived`), then `press.mjs`
`inSight` runs once, afterwards. It compares rectangles with the canvas and the window only (`meets`, `within`):
- a box that clips its content inside the page is not considered; touching an edge, or having no height, counts as seen;
- a failed look comes too late to press the control, or to wait for an animation.

**My plan's share:** 2.5 step 5 named boards and the window only, and put the look after the verdict. Built as written; the plan was too narrow.

**Likelihood:** real. Folding or off-screen panels are in many of this repo's own mockups (`docs/screens/`). Nobody sees it before V2.

**Fix.** For a voice press, "the result is there" means *the right result, with some of its area really visible*, wherever it is asked:
1. Use the browser's `IntersectionObserver` (visible area above zero). It already accounts for clipping boxes, scrolling boxes, fixed elements and
   transforms; it told all five cases apart in the probe. No hand-made walk up the ancestors. A `display: contents` wrapper is still judged by its shown children.
2. Before pressing: logically there, and visible once brought into view → `already`. Still not visible → it isn't there: **press the control**.
3. After pressing: the look is part of the 600 ms wait. Move the view (refit, scroll, inner boxes included) only when the result has stopped moving
   and is still out of sight. `done` once visible, `not-done` at the end.
4. A note reopening its screen keeps today's behaviour exactly (`restore` and `press` as it calls them).

A window that isn't being drawn gives no observer answer, hence no verdict: the existing 2 s failure, "I don't know if the mockup changed", is the right one.

## Fix in the same round (not blocking alone)

### 2. In Full size, a result named on the element around the boards is always "not shown"
`boards.html`: pressing "Full" works and is visible, the verdict is `not-done`, and his zoom is reset. The mockup spec §3.1 explicitly allows that place
("state, theme, width on one root"). `canvas.clip` treats everything not inside the canvas as hidden behind it; an element that *contains* the canvas isn't.
Fix in `press.mjs`, not in `clip` (the note markers use it).

No other finding.

## The seven "Done when" lines

| # | Result | Checked by |
|---|---|---|
| 1 Verdicts from a real page script | **Partial** | Every verdict is produced; `already` / `done` can be false (finding 1) |
| 2 Presses nothing when it must not | Met | Tests read and run; a real click after and before the words in Electron; no handler called |
| 3 Boards moved away | **Partial** | Dragged-away boards come back in Electron. Results hidden inside a board: finding 1 |
| 4 Use, Move, Comment, previews | Met | Tests and Electron |
| 5 Bad `pressed` dropped, 2 s failure | Met | Wrong word, extra key, wrong or late number, second answer, another window |
| 6 `shown` follows the version menu, old forms parse | Met | Never the new version before its own load; absent `shown` accepted, malformed refused |
| 7 Converted mockup in Electron | Met | "Sandbox limit reached" and the dark theme, on what is visible, with pictures |

Contracts 2.1, 2.4 (window side) and the message of 2.5: as written.

## The other points
- **Safety.** Only the app's window is heard by the page, and only this frame by the app. Only stored controls are pressed, never a link itself. A hostile page
  can answer `done` falsely, about its own screen only: its answer is one word of a fixed list. Opening a link still needs a real click on it.
- **No regression.** The refactor of `press` for notes is behaviour for behaviour the same; its tests pass, as do the panel's, the tools' and the voice ones.
- **Nothing visible.** No control, setting, confirmation or new text a user can meet. Nothing on the box asks for `show_on_mockup`; the box on main ignores
  `shown`, and the first choice picks its fields one by one, so nothing new reaches it.
- **One voice control.** The same call, `do` / `did` exchange, window command table and page registration as the note commands. Not a parallel one.
- **Narrow window and full size, which @dev had not checked.** Stacked boards: a result 1,800 px down is scrolled to and `done`. Full size: a result inside a board is `done`; finding 2 for the other.

## @dev's three choices
- **"Loaded" is the page's load event: agreed.** It is the moment the app uses too.
- **Board names, the zoom figure and note markers don't count as use: agreed.** They move the view, not the mockup's screen.
- **Age not adjusted for travel time: agreed.** A click in the first instant after his words (the travel time) isn't refused. The next look tells the truth anyway.

## Fit with #2567 (T6)
Merged in main as `647d5bcd`. V1 merges with that main without conflict; typecheck and related tests pass on the result (642 server, 1,376 window).

**V2 waits for V1 only.** Section 5's two-stage start (everything but `wiring.mjs` first) is void. The plan was wrong to say T6 leaves `commands` and `text`
alone, but the changes don't touch V2's design:

| File | What #2567 changed | For V2 |
|---|---|---|
| `commands.mjs` | How a project's answer is cut into sentences (`fit`, from `lookup.mjs`) | Don't use `fit`: V2's sentences are fixed. Add one entry, as planned |
| `text.mjs` | One sentence, `andMore`, per language | Add beside it |
| `voice-call.md` | Rewritten around answers, fillers, times | Add the five lines to the new text; don't restore old lines |
| `chooser`, `desk`, `wiring`, `testKit`, the 292 chooser cases | Nothing | The brief stands: `ask`, `remember`, `drop`, `ctx.at` are there |

One thing to know in V2: if he adds words before the choice is used, `ctx.at` stays at the end of his *first* words. A click in between then refuses. That is the safe side: keep it.

## Not checked
A real Mac; the app in dark appearance; the full suite again; the Electron check on the merged result (tests and typecheck only there); a result covered by another
element, such as a dialog on top (visible area doesn't tell; rare, not asked for).

## Next brief, to launch as written
> **To:** @dev. **Start from** `7023ae89`, with today's main merged in. **Read:** this review; plan 2.5; `press.mjs`, `pageViewsScript.mjs`, `canvas.mjs` (`clip`, `refit`).
> **Goal:** `already` and `done` are said only of a result with visible area, and a result that isn't visible is pressed for, not reported as there.
> **Build:** findings 1 and 2, as written in "Fix".
> **Settled:** the messages, verdict words, refusals, 600 ms, 2 s. `IntersectionObserver`, no library, no list of CSS patterns.
> **Own:** `press.mjs`, `pageViewsScript.mjs`, their tests, `wm-voice-press-electron.cjs`. **Forbidden:** everything else, `src/server/voice/` first of all.
> **Done when**, in the app's Electron, with `common.html` and `boards.html` from the evidence folder added to the script:
> 1. Dead button on a folded panel → `not-done`. Folding panel, drawer → pressed, `done`, and visible. Sliding message → `done`. Bottom of a scrolling box → scrolled to and `done`.
> 2. Each asked a second time → `already`, handler not called again.
> 3. Independent case, not in my pages: a folded panel *inside a board*, with the boards dragged away → `done` and visible.
> 4. Full size, result on the element around the boards → `done`, his zoom unchanged.
> 5. All of today's checks still pass, a note reopening its screen included, with `pageViewsScript.test.mjs`'s existing cases unedited.
>
> **Checks:** related tests and typecheck while fixing; the full check once at the end on Freestyle.
> **On return:** the lead sends the branch to @tech-lead for owner review (round 2: these two findings and what changed since `7023ae89`).
