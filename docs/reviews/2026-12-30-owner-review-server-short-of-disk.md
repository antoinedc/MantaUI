# Owner review: an own server too short of disk for a project's copy

VERDICT: **SIGN OFF**
COMMIT: 8568d040a5 (base e63d6baf9b). CORPUS: none for this area; related tests, removed-line checks and a queued/launch comparison on a Freestyle VM.
UNVERIFIED: a real server with a really full disk (live check below); the full `npm test` is @dev's claim.

## Checks
| # | Question | Result |
|---|---|---|
| 1 | Freestyle is reached; queued `room()` agrees | Met. Both use the same server question. Real `remoteJobs` + own-server plugin, server short of disk: queued "yes" and launched on Freestyle with it on; "no" and the box with it off; no copy attempted, nothing counted as a failed start. |
| 2 | Older server / older box | Met. No list in the answer: chosen as before. An older box reads only the number. |
| 3 | `room` stays fast and answers | Met. It reads the small records and the free space: no lock, no command. 201 records: 3.9 ms in-process. A missing or empty size excludes nothing; the record is replaced whole, so a half-written `.tmp` is not read. |
| 4 | No server hidden for good | Met. Free space is read at each question. A rebuilt copy has a new name and its own size; a dropped one loses its record. Every launch still asks for the copy to be kept up to date. |
| 5 | "busy" is right elsewhere | Met. Only `make` gives the disk refusal; image builds never do, so their wait for room is unchanged. `make` is retried only for "full", and "busy" pauses no account. |
| 6 | Tests check behaviour | Met. 601 related tests: 596 pass, 0 fail, 5 skipped. Seven fail on the old code. Each of five lines removed in turn makes at least one test fail. |

## Not blocking, no item
- A server that has not updated yet and refuses for disk no longer rests 15 minutes after two refusals, so until it updates its tasks go to the box, not Freestyle. It is told to update at its next contact; it lasts only if that update keeps failing.
- The committed tests do not ask the queued `room()` for this case; checked here in a scratch copy.

## After merge: live check
Once the server has updated and the project's copy is prepared again, with free disk between 10 GB and 10 GB + the copy: start a task. It must run on Freestyle, and the server's own `room` answer must name that copy. Free the disk: the next task goes to the server.
