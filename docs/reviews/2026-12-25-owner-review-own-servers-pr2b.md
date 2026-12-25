# Owner review: own servers PR 2b, tasks survive a reboot (#486)

```
VERDICT: SIGN OFF for merge switched off. Not yet cleared for a first real-model task (one run missing, below).
COMMIT: 323e8861f1 (only 6254f5f2f1..323e8861f1 was reviewed)
RAN: round2.sh on Ubuntu 24.04, unmodified, all passed; 295 related tests pass, 1 skipped, with the changes on main 5ebbdd26aa
UNVERIFIED: systemd's own record of starts; the port under attack while a logged-in worker is killed; an outage of minutes; the cause
            the lead sees after a failed safety check
BLOCKING: none
```
Results: `evidence/own-servers-2026-12-25-tasks/review/results-pr2b.txt`. Debian 12, the old-code control and the full machine test are Dev's committed outputs, read and not rerun.

## The two gaps

**Gap 1, closed.** The worker's service now carries two conditions, this boot's wall proof and its own login (`workspace.mjs:308-310`). systemd checks them on every start, whoever asks, the held port included. Only project preparation is exempt, and it uses no login. A restore reads the newest login after asking the server (`ownPlugin.mjs:87-93`).

**Gap 2: Dev is right and my round 3 finding was wrong.** I took the rule "a box resume never moves to a machine" (`roundToMachine`, `delegate.mjs:9060`) as covering every task. It is reached only by tasks that ran on the box: a task that ran on a server keeps its place (`:7409`) and leaves through the remote path first (`:7480`). `delegateRemote.test.mjs:491` pins it. My own run shows it through real completion: one continuation, same workspace, the local-only file and the delivered commit both read, one result. Also with box and server restarting together.

## The six points

**1. Is "no start without a login" proven?** Enough to merge, by combining the unit test (both conditions written), systemd's rule, and the machine runs. The machine check named "don't start the worker" does not prove it alone: it looks about 3 s after the connections, and it also passed on the old code.
- Dev's reading of the old-code run doesn't fit its output. A port that systemd gives up on ends `failed`, `trigger-limit-hit`. The control shows `inactive`, `success`: a clean stop, which is what the box does when it rests a workspace (`halt`).
- Likely story (inference, not observed): the old worker did start without a login, reported its lost engine, and the box rested it before the check looked. The later start (74 s against 42 to 45 s) fits. So "the port stays held" is the check that really tells old from new.
- Consequence: the reason given for the two socket lines (systemd gives the port up) is sound from systemd's manual and source, but this control doesn't demonstrate it.
- **Smallest missing check:** print systemd's journal for the workspace from boot to login. New code: 0 starts. Old code: at least 1.

**2. The four dropped checks.** None has to return before merge.
| Check | Decision |
|---|---|
| Login refused once, then accepted | Not needed again: the login proxy and the Claude add-on are unchanged since it passed. Watch it in the pilot |
| Safety check before task start | Not needed: the start condition enforces it, and the failed-proof case tests it. The journal gives the order for free |
| Login on calls after boot | Put back with the journal check: the scripted model already records it, one assertion |
| A stated cause when the safety check fails | **Put back before the first real task.** Today's run stops looking after about 2 minutes; the task is only declared lost after 10 |

**3. Isolation evidence holds; the port-attack evidence is out of date.** The isolation tests ran from inside a running, logged-in worker next to another one, on this product code (`result-vm-e2e-reboot.txt`). The older script (`own-servers-2026-12-25/join-update-remove.sh`, part 3b) attacks the port while the worker is killed 15 times. Without a login it now attacks no worker, and this PR changed exactly that socket. Give it a login and rerun 3b before the first real task. systemd's source shows the flush only accepts and closes connections, so I expect it to pass.

**4. Can the dropped connection lose or double a message?** It can fail a tool call visibly; it can't double one. That port carries the agent's calls to Manta's tools, not the conversation or the result, which go through the worker's journal. A dropped connection was never read by the worker, and the tool client retries only a refused connection, not a reset (`manta/lib/server.ts`), so the agent gets an error and may call again. The window is small: systemd drops what waits when a worker crashes; on an ordered restart a job is queued and it doesn't flush (systemd 252 and 255 source). A call the worker had already taken when it crashed was uncertain before this PR too.

**5. An outage of minutes:** part of the first 10 real tasks, on a harmless one, about 5 minutes with the server off. The restore path doesn't depend on the duration, the 10-minute rule has unit tests, and the failure mode is a question, not a repeat.

**6. An incomplete record that "asks" is safe to leave.** The worker reports when it couldn't send everything, and a server declared lost is always marked incomplete; the gate then turns "repeat" into "ask" (`repeatGate.mjs`, tests pass on main). The workspace is kept. The cost is one question, against a possible double send. Count how often it happens in the pilot.

## Before the first real-model task on an own server
One throwaway-machine run, no product change expected:
1. systemd's journal from boot to login: 0 starts on the new code, at least 1 on the old.
2. Attack 3b with a logged-in worker: port never taken, the worker comes back.
3. After a failed safety check, wait past 10 minutes: one report, with a cause, work kept, no continuation.
4. Every model call after the reboot carries the login.

If 1 or 2 fails, tasks on own servers stay off and it comes back to me. Someone must first settle the permission rule: it refused Dev's diagnostic and then mine.

## Minor, no item filed
- After a failed safety check the lead will probably read "its server was silent for 10 minutes" although the server answers. Safe but misleading; run 3 will show the wording.
- The control file's header should not be read as "the old code lost the port by giving it up".

## Cherry-pick
All eight, in order: f60cf2adbc (the product change), 7f483f750d, 2fee210178, 04a65ab744, 66ef1a2371, c6717ad8ec, 466d1cee8e, 323e8861f1; then this review's commit. They apply cleanly on main. Don't take f60cf2adbc alone: the shipped machine test needs c6717ad8ec and 466d1cee8e. The project's full check still runs on the result.
