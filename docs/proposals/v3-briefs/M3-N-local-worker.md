# M3-N: this box is a worker too
Common rules: `_common.md` (off means off, frozen package, no new control). Read on `78c3ad85`. By @tech-lead, 24 Dec. One @dev, branch `v3/m3-n-local`. Size: M.
No engine was run and the live box was not read for this brief: what rests on that is marked **unverified** and is step 0.

## The choice
**Today's launch stays as it is up to the opening prompt. From there the daemon owns the run, and the box can take it back at any moment.** The worktree, session, window, permissions, seat and notes are made as today. The daemon sends the prompt, watches, decides the end and reports the result. It is an ordinary session in the same OpenCode, so today's path can always finish it.

| Option | Why (not) |
|---|---|
| Daemon only copies conversations | Safe, but proves nothing about running tasks |
| Daemon makes folder and session too, as on a machine | Rebuilds the launch (parent, metadata, move, pin) for no gain now |
| **Hand over at the opening prompt** | Smallest difference for the agent; going back needs no restart |

## Settings: `~/.manta/workers.json`, read at each launch and in the existing settle pass
`"local": { "enabled": true, "projects": ["<id>"], "agents": ["<id>"], "atOnce": 1 }`. Missing = off. Independent of `enabled` (machines): it must work with no Freestyle key, no public address and no machine listed.

- **Through it first:** the first round of one handed-off task at a time, own worktree, listed project and agent. Any model, subagents included: the engine is the box's.
- **Today's path:** follow-ups, resumes, trackers, routines, the Architect, read-only tasks, commands, all chats. A follow-up of a local run is a plain round of today's (no `place` copied).

## Build
0. **Prove first, on a throwaway 2.6.7 engine** (`src/worker/runner.e2e.mjs` has the kit): a message id sent twice makes one turn, also after a restart; reading newest-first gives the same records as oldest-first; whether the event stream can be narrowed to a session. If the first is false, stop and report: the take-back rests on it.
1. **`src/worker/attached.mjs`:** `createEngine`'s interface over the running engine. Address and password as the server has them (`~/.manta/opencode-password`), PID from the supervisor (`readOpencodeMainPid`).
   - `start()` waits for the service's engine and never spawns. `stop()` does nothing. `createSession()` only checks that the session exists in the expected folder. `reapOrphans()` does nothing: a command moved to its own scope must survive.
   - `alive()` = the same process still exists. **A slow answer is not a dead engine:** today three 5-second timeouts end every running task.
   - Git: `checkout` checks folder and branch and changes nothing; `deliver` reads the head and answers `delivered: true`; nothing is stranded. No setup command, pack, engine log or bundle.
2. **`src/worker/index.mjs`:** kind `local` picks the adapter above. **No loopback listener:** its port, 8787, is the server's own here, and the add-ons already talk to the server. When refused, exit instead of waiting for a new code.
3. **`src/worker/runner.mjs`, `engine.mjs`:**
   - Ignore sessions that have no known parent here: today every subagent on the box would be looked up. Tie a command's events to its session, so other work doesn't wake our judge.
   - **Read only what is new.** Every event now re-reads the whole conversation from the engine. On a machine that is the task's own engine; here it is the shared thread that limits the box. Read newest-first down to the last finished record; one full read at the end. Machines gain too.
4. **Coordinator:** allow kind `local`; one route that registers this worker and gives its enrol code. `pick`: a worker without a `jobId` now gets *any* queued run, so the local worker would take a run waiting for its Freestyle machine. Local worker ↔ `workdir.source: "local"` only. A local run never reaches the machines' plugin (`submitted` would buy a machine). With only `local` on, don't load that plugin.
5. **`src/server/workers.mjs`, `delegate.mjs`:**
   - In the write that sets `submitting`, also store `place: { on: "machine", local: true, key }`. Then submit. Not assigned within 5 s: the coordinator withdraws the run only if it is still queued, checked and done in one step; then drop `place` and send as today with the **same message id**. If it was assigned meanwhile, the daemon keeps it. If the coordinator doesn't answer: take back.
   - `onMachine` keeps meaning "the daemon settles it". Add `offBox` = on a machine and not local, and use it where the code means *another computer*: the ten slots, restart and idle checks (`localSessions`, `boxTasks`), login renewal, publish branch, cleanup and leftover commands, rounds and resume, the "machine is kept" note. List every `onMachine` use in the report with the choice made.
   - The session host doesn't own local sessions, and their live events and questions from the coordinator are dropped: the server already hears them from OpenCode. Otherwise text and questions show twice.
   - **Take back** = stop the daemon's service, drop `place` from its running records, mark the worker gone; today's settle pass goes on with the same session. In that order, repeatable, finished at boot if cut off. **Never `abandon` or stop a run the daemon has started: that interrupts the agent.** Used when the setting goes off and when the worker is offline for 2 min. The next switch-on enrols a new worker with an empty journal.
   - A result whose session is being handed off, or is no longer the record's session: drop `place`, acknowledge the result, let today's path go on. Otherwise a long task that changes session is reported finished half-way.

**Tell unit H now:** a local run's conversation is in both files. Its readers must leave out `source: "local"`, or search hits and usage count double.

## Never, on a shared box
Start, stop, signal or restart the engine · create, move or delete a session or folder · change the engine's environment, configuration or password file · read or act on a session outside its task's tree · commit, clean or push · listen on a port. Each has a test with a second, foreign session, command and folder beside the task, compared before and after.

## Starting and supervising it
- **Linux:** the server writes the user service `manta-worker.service` from the existing template (PATH only, 0600), starts it when `local` goes on, stops it on take-back, and restarts it at boot when its build differs. It is its own service: a server restart leaves it running, a crash brings it back in 2 s, and its journal carries on.
- **Installer and update: nothing to add.** The server makes the service, so new and existing installs get the same. Off by default everywhere.
- **Environment capture is not needed:** agents still run in the OpenCode service. The daemon needs only PATH and HOME.
- **Mac:** the LaunchAgent start/stop calls are missing and the attached path is untested there. **Without systemd or launchd:** no supervisor. Both stay on today's path and log one line.

## Proof
**Tests (@dev):**
- Off: no process, port, file or service. On, without a Freestyle key: one task works.
- Same scripted task on both paths: same result text, ending, branch, usage, transcript and events, each shown once. Also: subagent, background command, question, stop, pause, time limit, message mid-turn, session handoff.
- At each step of launch and ending, kill in turn the daemon, the server and the coordinator: one prompt, one result.
- Engine restarted: today's one automatic resume, once. Engine frozen for 60 s: nothing ends.
- Setting off mid-turn: the turn is not interrupted, today's path reports it, OpenCode's PID is unchanged.
- **Independent case:** a local run and a Freestyle run queued together never swap workers.

**Agent probe:** one read-only task through each path: user, working folder, PATH, *names* of variables, tool list, hash of the instructions. Any difference other than ids, folder and times is a stop.

**Live box (lead):** ten real tasks, one at a time, paired with similar ones on today's path. Limits are my judgement; take the baseline the day before.

| Measure | Go | Stop and switch off |
|---|---|---|
| Results | 10 of 10, once, same ending | one lost, doubled or wrong |
| Other sessions, folders, engine PID | untouched | any touched |
| End of turn → result | p95 ≤ 10 s | > 30 s twice |
| OpenCode main thread, during the run against its pair | ≤ +5 points of a core | > +10 points |
| Server main thread | not higher | > +5 points |
| Daemon | ≤ 5 % of a core, ≤ 200 MB | > 15 % or 400 MB |
| Taken back without being asked | 0 | 2 |

One deliberate switch-off during a real task is part of the ten. The rest of the box's work continues throughout.

## After N (replaces the outline's order)
1. **N wide:** rounds, trackers and routines too, `atOnce` up to ten, then every agent. Settings and small fixes, no new unit.
2. **O + Q, together: a chat on its own machine.** O opens the conversation there through the existing seam. Q is commands, files and terminals for *remote* sessions only.
3. **R: the lead's chat on such a machine,** with a wider tool list. It has no local shell because it isn't on the box.
4. **P: delete the job engine's worker half,** after a clean week of N wide. It doesn't block O, Q or R. Installs without Freestyle then depend on N alone, so N is not a throwaway.

**Cut:**
- Copying the box's chats into the store and switching their reads. A chat on a machine is stored there anyway; old chats stay readable in OpenCode.
- Moving the write lock and folder unloading into the daemon. They matter only on the shared box and work today.
- Terminals and files of *local* sessions through the worker.
- A special refusal of local shells for the lead.
- Environment capture and copied drop-ins, unless M4 replaces the OpenCode service. I advise against that.
- To decide before M4: with old chats staying put, the 15 GB history import may not be needed.

## Out of bounds
Frozen package, chats, screens, anything in O to R, the live box, turning it on. H owns the history readers, I the recovery, J the files.

## Questions for the user
None for N. Before O: which chats move first, and what an always-ready chat machine may cost a day.

**Main risk:** the daemon adds load to the one OpenCode everybody shares. Build item 3 and the +5-point limit are there for that.
**On return: send the branch to @tech-lead for owner review**, with the `onMachine` list and step 0's output.
