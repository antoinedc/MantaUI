# Speed check run 3 (#274): not valid yet, how to run it, what each result means (2026-12-24)

Reviewed: `7b8f97c0`, from a task machine. The live server's log can't be read from here, so **nothing below is a new live measurement**.
Choice: **no new build. Run the check on the box, on 25 Dec in the morning at the earliest, and judge the conversation list only after #455 ships.**

## Why not today
- The last freeze fix, #2233, reached main on 24 Dec at 04:04 (CET). Its first 24 hours can't end before 25 Dec 04:04, later if it was deployed later.
- The server was hung on 24 Dec from 07:16 to 09:30 (#590). The check counts running time, not clock time, so those hours don't flatter the rate.
- Which commit the live server runs is unknown here.

## Where the three questions stand
| Question | Last known (source) | On main since | State |
|---|---|---|---|
| Freezes of 2 s or more, target under 5/h | 37.6/h on 22 Dec before the fixes. 22 Dec 15:00-19:00: 2-6/h. After the 19:16 restart: none logged in 68 min, but one 4.7 s pause on the gauge (`2026-12-22-tech-review-server-load.md`) | #2122, #2123 (22 Dec), #2163 (23 Dec), #2233, #2256 (24 Dec) | Large drop, target **not proven**: the windows are short |
| Conversation list, typical under 300 ms | ~485 ms (run 2); 237 ms in calm minutes (`2026-12-22-fix-design-freezes-and-slow-screens.md`) | nothing for its main suspected cause | Cause confirmed in code, share of the delay not proven: one OpenCode request per conversation for its last line. Fix specified in **#455**, not built |
| "[pending-asks] couldn't read … aborted" | 3-10 lines an hour (same note) | nothing, by decision | **No fix.** The once-a-minute check got no answer from OpenCode in time. The last known questions are kept and new ones still arrive by event |

One case to watch in the last row: after a reconnect, Needs you reads OpenCode directly until one whole pass succeeds. That is slower, not wrong. The checker counts failed whole passes apart.

## Run it (on the box, read-only)
Start time = the first start of a server whose commit contains `aa04efbe` (`git merge-base --is-ancestor aa04efbe <live commit>`).
```
journalctl --user -u manta-server --since "<start time>" -o cat --no-pager | node docs/reviews/evidence/speed-check/speed-check.mjs
```
It marks anything under 20 h of running time as not a full run. It was tried on synthetic lines made with the server's own formatters (`sample-log.mjs`), not on a live log.
The daily routine behind #208 already does this check; give it this command so runs can be compared.

## What each result means
| Result | Do |
|---|---|
| Freezes under 5/h | Close the freeze part. Drop the old #272 branch (`b4ae2af07`) |
| Freezes 5/h or more | One new tech check with the checker's "led by" lines and the five longest profile files. Fix by cause, as on 22 Dec |
| Few freezes, but clearly more minutes with a pause of 2 s or more | The profiler misses some, or its own start is the pause. Send both figures |
| List under 300 ms | Close the list part; #455 stays worth building for its 5-36 s worst cases |
| List 300 ms or more, #455 not live | Expected. No new work; measure again 24 h after #455 is live |
| List 300 ms or more, #455 live and its OpenCode requests near 0 | #455 was not the whole cause. Take one 60 s profile with the page open, then a new tech check |
| Pending-asks lines at 10/h or fewer | Nothing |
| Clearly more than 10/h, or whole passes failing repeatedly | OpenCode is slow to answer: look at its load, not at this reader |

## Decisions for the user
None. No screen, setting or step changes.

## Unverified
- Every live figure after 22 Dec 20:28, including what #208's runs of 23 and 24 Dec reported: their reports are not on the tracker.
- The live commit, and how much of the 485 ms the per-conversation requests cost.
