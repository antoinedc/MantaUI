# Owner review: failed-task recovery, brief 7 (desktop screens), #565

Reviewed: dcaed684, ae185a34, **c190df54** (last). Tested on top of main 0ddd9d2d (the three commits apply there with no conflict).

## Verdicts

- **A. Merge with recovery off: SIGN OFF.** A box with recovery off, or an older box, shows today's screens and today's working buttons.
- **B. Switch-on: NOT YET. One thing is missing:** the box must send the "why this needs you" context of a failure question (finding 1). After that, the switch-on commit below.

## Finding

**1. Blocks the switch-on, not the merge: the failure question can't be opened, and the approved design says it can.**
- The approved design lists "open the context" among what the user can do when asked, and reuses "its context panel". In the mockup the question is a link on all three question cards, to "What led here" and "If it waits".
- The desktop part is ready: any question with a `contextKey` becomes a link. The box adds that key only to tracker holds; failure questions are appended after it without one (`agents.mjs`, `itemWaitsOf`). `needs:context` would also refuse such a key (`contextRpc.mjs`, `KEY_RE`).
- This is a gap in my technical spec (§7 and §8 never mention it), not an error in the build. Plain text is the honest state until the box sends it.
- **What would pass:** the brief below. No model call: the recovery records already hold the facts.

## The five checks

1. **Off or older box: unchanged.** Every new branch depends on the `failure-recovery-1` capability or on a `recovery` / `failure` field. With the switch off the box builds no recovery view, so it sends neither; an older box doesn't know them. Resume, Run again and Drop are drawn from the box's `actions` list, whose code and component are untouched. If the capability can't be read, the screens stay as today.
2. **Every control works.** Send and Dismiss show their result; a failed send says why, keeps the choice and offers "Send again" (probed). "Sign in again" can't open the wrong thing: this question exists only for a provider with connected accounts, and the box supports those for Claude and OpenAI only (`ACCOUNT_PROVIDERS`). Both guesses are right (probed). Any other name would open the same Accounts page with nothing expanded, never nothing. No fix needed. If a third account provider is added, send the provider id then.
3. **An answer goes once, to the right question.** Probed: a double press sends one answer; a task joining keeps the choice and the token; the second project's card gets "Already settled"; changed options reset the card and its token. The box settles it in one transaction. An answer also covers a task that joined just before it was sent, as the design says.
4. **Clickable question:** a box change is needed (finding 1).
5. **No server logic changed**, and no transcript row or chat panel code. On main the three commits change nothing under `src/server` or `src/coordinator`.

## Tests (throwaway VM, on main + the three commits)

| Run | Result |
|---|---|
| Typecheck and lint | pass |
| Renderer, off | 444 files, 7,629 pass |
| Renderer, on | 444 files, 7,629 pass |
| Server, on, with the test list edited but not the master table | 14,311 pass, 1 fail: the master table |
| Capability test, on, with both edits | 15 of 15 pass |

The server suite wasn't run with the switch off: these commits change no server file.

## Merging

The branch as it stands conflicts with main in `src/server/delegate.mjs` (one line) and the area log. For `delegate.mjs` take **main's version**: it has both the incomplete-record mark and the newer machine fields. Afterwards `git diff origin/main -- src/server src/coordinator` must be empty.

## Brief for @dev: context of a failure question (box only)

- **Build:** each failure question carries `contextKey: "q:failure:<question id>"`. `needs:context` accepts that key and answers `state: "written"` in the existing shape:
  - `ledHere`: dated lines from the recovery records, the runs and the saved check result (each failed run and its cause, each new try, what the check found; for a group, the tasks that joined);
  - `options`: the question's own options and effects;
  - `ifItWaits`: the mockup's sentence where the facts support it, otherwise left out.
- **Rules:** a read, no model call, nothing queued for the context writer. Never state a count or time the records don't hold. A settled or unknown question answers as the other keys do.
- **Forbidden:** desktop code, new texts on the card, new controls, turning the switch on.
- **Checks:** the three question cases of the mockup, a group over two projects, a question whose run record was cleaned up; with the switch off nothing is sent.
- **On return:** send the branch to @tech-lead for owner review.

## The switch-on commit (exact content)

After the brief above is merged, one commit with only:

1. `src/server/work/recovery/flag.mjs`: `FAILURE_RECOVERY = true`.
2. `src/server/boxCapabilities.test.mjs`: add `"failure-recovery-1"` at the end of `LATER_IDS`.
3. `docs/superpowers/specs/2026-10-28-ios-desktop-parity/00-master.md`, after the `work-overview-1` row:

   `| `failure-recovery-1` | failed tasks | `recovery` on tasks, routines and runs, `failure` on Needs-you entries; sent only while recovery is on | desktop, iPhone | today's screens |`

Then the full suite once with it on, expecting 0 failures. Release order stays spec §16: iPhone build available, box, desktop apps.

**Live check after the box update (lead):** within minutes the failures already on the box each show as Recovering or in one question, with no notification for them; no project says Failed; opening a question shows what led to it. Then the one-week check of §16 as a routine.

## Not blocking

- A task's status line inside a chat still says "failed" in red with recovery on. The design's surface list doesn't include the chat.
- When another device answered first, the row reads "Already settled · already settled." The words repeat.
- An older desktop's "Sign in again" says to sign in from Settings instead of opening it.
