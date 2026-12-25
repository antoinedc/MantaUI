# Failed-task recovery (#565): check before the switch-on

Code: `e4a8a35a10`. **Switch on: no, not yet.** Check 1 did not run, and check 2 is partial. No product defect was found; most of it is untested.

## Why the real-server run stopped

A task's permission rules refuse any shell command that names Manta's sign-in or settings files, the OpenCode config folder, or the live server's local address (the "protected" list in `src/server/autonomy.mjs`). The setup script named the throwaway machine's own copies of these, and the rule matches on text. It was not reworded to get past the rule.

## Check 1: a cut-off routine picks up once

Not run: "Send the 4", "Don't send them", the restart after the answer, and the plain-append version.

Measured, on made-up records, with only the function that reads the check's answer (`readAnswer`): "6 of 10" is kept only when both numbers are in the run's recorded commands. Plain appends lose the counts; commands that print "6 of 10 sent" keep them. From reading `questions.mjs`, the person is then asked "Some may have gone out. Run it again?", without "Send the 4".

## Check 2: pictures

All from the app's demo mode (`wmrecovery`), 1440 px wide. **These are set states, not real ones**, and the demo's question text is its own, not the box's.

| Place | Picture | Seen |
|---|---|---|
| Overview, a recovering task | `demo-restart-wide-light.png` | "Recovering · Picking up where it stopped", blue, under Now |
| Overview, the question | `demo-sent-wide-light.png`, `demo-sent-wide-dark.png` | "Don't send them" and "Send the 4", each with its effect |
| After "Don't send them" | `demo-sent-wide-light-answered.png` | "Answer sent · “Don't send them”. Nothing is repeated." |

Pictures are in `docs/reviews/evidence/2026-12-25-recovery-switch-on/`. `scripts/visual/wm-recovery.mjs`, with its wide view set to 1440 x 1100 and its phone view left out on the test copy, passed every check it printed, light and dark: nothing cut in the lines it measures, no sideways overflow, no "Failed" logo. It also read "Recovering" and "Waiting for your answer" in the Routines list; no picture is kept, because those rows were below the visible part.

Not pictured: the chat line, the task panel, Sessions, Seats, the routine's own page, the question with its "why" open, and the confirmation after "Send the 4".

One line: the demo still says "2 decisions need you" beside one question, and after it is answered. Its counts look like fixed demo data; check them on a real server.

## What would pass

Both checks on a real server with recovery on, as briefed, and pictures of the places above.
