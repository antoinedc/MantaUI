# Fix design: conversation lists and project opens that take 5-36 s (#455, 2026-12-24)

Reviewed: `5effcc3c`, code only, from a task machine. The live log was not readable and no reproduction was run.
Choice: **read the "last line" of all listed sessions from opencode's database in one bounded read, instead of one opencode request per session.**

## Problem and root cause
**General cause (CONFIRMED in code): a list on screen sends one opencode request per row, all at once, with no time limit.**
- `agents:conversations` with `lines: true` asks for a last line for every conversation (`agents.mjs:9393`). Only the agent profile's Past conversations tab asks for lines.
- A row with no fresh report or to-do reads the transcript (`sessionLine.mjs:60-107`, wired at `index.mjs:3189`). It wants 6 messages, but `readTimeline` always asks for pages of 200 records (`opencode.mjs:673, 689`).
- Answers are kept 20 s, the tab polls every 30 s, so each poll reads every conversation again, old ones included. The box had 47 conversations on 20 Dec (B4 review).
- The main pool has 16 sockets and this read has no cap, so it can also delay other opencode reads.
- `agents:tasks` uses the same reader for its running rows (`agents.mjs:7776`). One unanswered request holds the whole page until the shared 60 s limit (`needsMemo.mjs`).

**What it explains**
| Symptom | Status |
|---|---|
| Lists over 5 s, worst 36 s | HYPOTHESIS, good fit. A caller arriving after a hint waits for up to two reads in a row. Needs the check below |
| "tasks failed ... 60 s", 11 times | HYPOTHESIS. This wait has no limit; other waits in that page were not ruled out |
| Opens at 13:26 and 01:00 | HYPOTHESIS: the 4-5 s server freeze in those minutes, plus about 1.8 s to start the profiler. An open makes no opencode request on its normal path; it does when it must create a chat |
| Open at 17:28 (5.4 s) | NOT EXPLAINED |

Since that log, main gained #2163, #2233 (freezes), #2150 (idle folders) and #2169 (opencode 2.6.7). The cause above is unchanged on main.
No build is proposed for project opens: re-measure first (#274).

## Settle the hypothesis from the existing log (lead, on the box)
For each minute where `[latency] rpc` shows `agents:conversations` max >= 5000 ms, read `rpc:agents:conversations` in the same minute's `[latency] oc-req` line.
- Dozens of requests: this cause. The list without lines makes none when the database answers.
- None: another cause; look for `[cpu-profile]` in that minute.
This need not block the build: the fan-out is a defect either way.

## Options
| Option | Right on case and neighbours | Cost | Verdict |
|---|---|---|---|
| A. One database read for all rows, time-limited fallback | Lists and Fleet rows; independent of opencode's load | one short indexed read per session, off the main thread | **Chosen**: same seam as #2040 and #2043 |
| B. Cap and time-limit the requests | Stops the pile-up, but the list stays slow or loses lines | still one request per row | Only for the fallback |
| C. Keep lines until the session changes | Good when idle; first open still reads all | new cache rules | Not needed after A |
| D. Drop the lines | Fast | removes something users see | Rejected |

At 10x (about 500 rows): A is 500 indexed seeks in one job; today is 500 requests through 16 sockets.

## Brief for @dev (small)
Goal: the conversation list and Fleet never wait on opencode for a row's last line.
- **Build 1:** a task in `dbTasks.mjs` that takes session ids and returns each one's last assistant text. Same meaning as today: the newest assistant message with text among the session's newest 6 user/assistant messages, all its text parts joined. Use the existing (session, type, seq) index; cut the text from its END (the line is the last one). Run it in the `user` lane with a 5 s limit.
- **Build 2:** `createSessionLines` takes a batch reader: collect the rows with no report or to-do, ask once, keep the 20 s memory.
- **Build 3, fallback:** sessions that run on a task machine are not in this database, and the database may be unreadable. Those rows use today's request, at most 4 at a time, with one 3 s limit for the whole batch (`listMessages` accepts a signal). A row out of time keeps its last known line, else shows none.
- **Settled:** absent from the database means fallback, not "empty". Raise the line memory's 200-entry limit above the rows of one list, or longer lists re-read every time.
- **Out of bounds:** screens, polling, `listMessages` itself, the 60 s limit, project opens, a new cache layer.
- **Tests, red today:** 50 conversations with lines make 0 opencode requests; an opencode that never answers still gives the list and Fleet in under 5 s, one machine session included.
- **Independent case:** a Fleet page with 12 running chats and no reports makes 0 requests for lines.
- **Must stay:** same line as today for: report, to-do, several text parts, tool-only last message, no assistant text in the newest 6, running turn, empty session. Compare old and new readers on a fixture; the lead repeats it read-only on the live list, every difference explained.
- **Before/after:** time and request count for 50 conversations of 200 records against a stub opencode answering in 500 ms.
- Related tests while iterating, full suite once. **On return: send the branch to @tech-lead for owner review.**

## Live check after release (24 h, with #274)
- `rpc:agents:conversations` near 0 in `oc-req`; list max under 5 s in minutes with no freeze.
- No "tasks failed: the read did not answer within 60 s". If it returns, add timing per part of that page.
- Project opens over 5 s: note whether the minute has a freeze and whether a chat was created. If not a freeze, reopen as its own item.

## Decisions for the user
None. No control, setting or step changes.
