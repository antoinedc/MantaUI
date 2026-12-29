# Owner review: a server's project copy is rebuilt once a workspace is free (2026-12-29)

```
VERDICT: SIGN OFF
COMMIT: 26bcd046e2 (against c1f5d2856e)
RAN: imagesRetry 12/12; machines 63, ownPlugin 27, snapshot 23, plugin (machines) 8, all pass; three probes of my own
UNVERIFIED: full suite and typecheck (the lead runs them); how long a rebuild takes on the real server; a live run
```
**Cause:** the launch that asks for a rebuild also gives away the only place, and nothing asked again when it came back. Fixed for every project on every own server, not only the reported one.

## 1. A follow-up while the rebuild holds the only place: degraded, never lost. Not blocking
Path: `remoteJobs.nextRound` → `ownPlugin.submitted` → `giveMachine` → `machines.resume` → `assertRoom` refuses **before** the record or the workspace is touched. If the rebuild slips in after that check, `workspace.mjs` `wake` refuses under the `place` lock; a workspace with unsaved files is put back to rest.

| What the task left | Before | Now, only while the rebuild holds the place |
|---|---|---|
| All committed and delivered | Wakes its own workspace | `roundToBox`: goes on on the box from its branch, with a summary of the conversation (12,000 tokens at most). Its workspace is deleted: installed and ignored files go, no commit does |
| Files in no commit | Wakes its own workspace | Refused at once: "couldn't send to the job: … no room". Workspace kept 7 days. Sent again after the rebuild, it wakes with its files |
| Committed, and the box is at its task limit | Wakes its own workspace | Refused at once, as in the row above |

Proof: probe with 0 and 1 uncommitted files (real own-server plugin, a stand-in server with one place): refused as `full`, workspace still `resting` after the give-up, awake again on the next send. The box half was read in `delegate.mjs` and its tests (`delegateRemote.test.mjs`, "never moves to the box while work is only on the machine", "then a box round when no machine takes it"); that file could not run here (a package is missing).

**Same outcome as today** when another task has the place (box log, 29 Dec 05:42).

**How long the place is held:** not logged, so not known. Estimate 1 to 5 minutes: `npm ci` 20 s (install design, 25 Dec, on a build VM), a project copy 15 to 23 s (this server's log), plus the download and the user's npm commands. Ceilings: 10 minutes for the install, 15 for the whole.

**How likely** (box log, 26 to 29 Dec, this server):
- Follow-ups in general come fast: 7 of 19 within about 5 minutes.
- After the 12 tasks that had made this project's rebuild lose, 10 have a known end. No follow-up came within 10 minutes; the nearest was 63 minutes later. Another task came within 10 minutes 3 times: it now runs elsewhere.

**Not now:** waiting for 10 quiet minutes before the rebuild (one timer, about 6 lines). It protects fast follow-ups, but the rebuild loses to the next task again: 3 of those 10 times. Take it if fast fix rounds are seen moving to the box.

## 2. No loop
- The builder's own removal goes straight to the provider (`dropBuild`) and never calls `freed`. A retry is taken off the list before it runs.
- A refused rebuild sends nothing: the server refuses in `reserve`, before `download`. The cost is packing on the box. (The 74 MB at each launch is another path.)
- Probe, three projects waiting: 3 tries at the first task end, then 2, then 1, then 0; one copy made each time, nothing between two ends.
- A launch that fails after taking a place also counts as "freed": one extra try per failed launch.

## 3. Freestyle and other reasons: unchanged
- Freestyle never answers "busy" (`freestyle.mjs` `refusal`: refused, full or nothing), so its waiting list is always empty.
- Failed build: 10 minutes. Full account: 1 hour. Failed install: 6 hours. A changed key clears only the full mark. All as before, and the retry passes the same checks.

## 4. The tests prove it
On the old code five of the six fail; the sixth guards "another reason still waits 10 minutes" and passes on both, as it should. Without the "freed during the try" line exactly the third test fails.

## Notes, none blocking
1. **Watch the disk on the first rebuild.** A rebuild checks that 10 GB are free, not that they stay free after its own copy (`prepare`; `make` does check). It now runs just when a finished workspace is still on the disk for up to 4 hours. This server was short of disk for hours on 28 Dec and refused a copy for it on 29 Dec 07:32. Below 10 GB it takes no task and wakes none. Older gap, not caused here; whether it happens depends on sizes I could not read.
2. **Several projects on one place** are rebuilt one per task end. Fine at today's four projects.
3. **After a box restart** the waiting list is empty: the next launch puts the project back on it.
4. The comment at the top of `images.mjs` has a capital in mid-sentence ("One that found no room").

## Live check after the merge and the box update
The update itself makes the copy out of date. Start one task on the server, let it end, start nothing else.
- The log shows one "no room" line, then a new copy without another launch. Note the minutes.
- The server's page does not turn to "low disk"; the next task starts from the new copy.
- If it does turn to "low disk", note 1 becomes the next fix: count the copy's size before a rebuild, as `make` does.
