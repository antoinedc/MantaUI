# M1-F in three parts: the agreements between them
`M1-F-job-seam.md` stays the spec. This says who builds what, and the exact seams. Step 1 (the setting, `placeRun`) is built. A part that needs a seam changed stops there and says so; it doesn't change it alone.

| Part | Owns |
|---|---|
| **F1, the process** | `src/coordinator/runs/plugin.mjs`, `src/coordinator/link/serve.mjs` and `link/client.mjs` (the calls below only), one public call in `src/coordinator/machines/{plugin,snapshot}.mjs` |
| **F2, the job engine** | `src/server/delegate.mjs` |
| **F3, the server's half** | `src/coordinator/runs/remoteJobs.mjs`, `src/server/index.mjs` |

F1 and F3 meet at seam 1, F2 and F3 at seam 2. F1 and F2 never meet. Each part tests against a fake of the seam it uses.

## Seam 1: the link client (F1 builds, F3 uses)
Existing calls stay. `key` = `${jobId}:${attempt}`.
- `prepare({ projectId, repoDir })` → `{ ready }`. Answers at once. Not ready: the build starts in the background, one per project; a failed build is logged and tried again at a later call, at most every 10 minutes.
- `capacity()` → `{ machines, spentUsd }`: machines running now or being made; today's spend.
- `submit(...)`: as today, and
  - attempt > 1: the machine kept for this `jobId` is woken (`resume`); when it is gone, a new one is made. The answer has `fresh: true` in that case and for attempt 1.
  - never builds a snapshot: none ready → `{ ok: false, code: "no-snapshot" }` and nothing is stored.
  - the same key again (after a restart of either side) → the same answer, never a second machine; a finished run is not started again.
- `abandon(key)` → `{ ok: true }`: the task runs on the box instead. The run is stopped, its result is never sent, its session is no longer listed or answered by `/engine/*`, its machine is deleted. Works at every moment, also for an unknown key and after a restart, and can be repeated.
- `remove(key)`: a live run is stopped first.

## Seam 2: `remote`, given to the job engine (F3 builds, F2 uses)
The engine gets `deps.remote`, or nothing when workers are off; without it no line of today's path changes. A job on a machine has `place: { on: "machine", key }` in its record, and that field alone decides.
- `launch(job, { model, agent, prompt, permission, baseCommit })` → `{ accepted: true, sessionId }` or `{ accepted: false, why }`. Never throws, answers within 20 s. It calls `placeRun` itself. `accepted: false` = nothing of the run is left that could reach the job. `model` is passed whole, effort level included.
- `nextRound(job, { text })` → `{ accepted: true, sessionId, fresh }` or `{ accepted: false, why }`. `fresh`: the earlier conversation isn't loaded; the engine puts one sentence about it in the round's text. A round never moves to the box: not accepted = the engine's existing failed-start path.
- `stop(job)`, `pause(job)`, `remove(job)`: resolve when the coordinator has it. `remove`: the branch was merged or dropped.

The engine gives back, for `remote` to call:
- `remoteResult(jobId, attempt, result)`: resolves only when the ending is safely stored; the same result again changes nothing. The engine maps the result's reason to its own end reasons.
- `remoteProgress(jobId, progress)` and `remoteWaiting(jobId)`: a message is waiting for a task that has ended → one round, however many calls.

An interrupted turn arrives as a result `failed` / `agent-failed` with "the turn was interrupted". The engine decides by what was asked (stop, pause, a question); a plain interrupt, one nobody asked for, ends as it does for a task on the box today: `failed`, "interrupted".

## Added after the owner review of E (23 Dec)
A separate task fixes the owner review's findings in `link/sessionHost.mjs`, `sessions/remoteHost.mjs` and the coordinator's `machines` login; F doesn't touch those.

- **Logins (F3, was missing here).** The link's `login` call exists. `remote` sends each refreshed login to every live run that uses it, retries until it is accepted or the run ends, and sends it again if it changed while the machine was being made or resumed. If the call needs a change in `link/*`, F1 makes it.
- **The job's record decides (F2, F3).** An unread session list means "unknown", never "gone": don't settle a job on a machine until the coordinator has answered, also after a server restart.
- **Re-read after a cut (F3).** Connect `onResync` to the chat re-read and to the job engine's search for missed questions, for the named sessions only. Take the link's `question` event too.
- **Read at connect (F3)** what the link sends only once: open questions, waiting messages, run states.
- **Stop and pause (F2)** go through `remote.stop` / `remote.pause`, never an interrupt of the conversation. A stored decision wins over "interrupted".
- **Questions (F2)** use the box's own path: a placeholder answer, then a message. Test it with a fourth open question.
- **Also (F2, F3):** a task on a machine is denied the subagent tool; the "cancelled before start" result of a failed submit is ignored.

## Settled after F3's first half (23 Dec)
These replace anything above that says otherwise.

1. **`job.place.key` names the run.** F2 passes it in every `remote` call, `launch` included. Its two halves are the `jobId` (the task's first job id, also for follow-ups) and the attempt that go to the link. F3 never builds a key from `job.id` or `job.attempt`.
2. **A key is used once.** F2 keeps the highest attempt it ever asked for in `place.tried`. The next round asks for `tried + 1`, also after a round that was refused; the record's own `place.key` goes back to the last round that ran.
3. **Abandoning a follow-up never deletes the kept machine.** F1: `abandon(key)` deletes the machine only when it was made for that very key. A machine woken from an earlier round is stopped, paused again and stays the job's kept machine, uncommitted files and keep time included. A later round finds it.
4. **`remove(key)`** acts on the job's kept machine, whichever attempt it last ran.
5. **Usage.** One more call on the engine: `remoteUsage(key, row)`. It resolves when the row is stored in the job's usage (`jobProgress.usage`, today's `mergeUsage`); the same row id again changes nothing, also after a restart. F2 builds it, F3 connects the link's `usage` handler to it.
6. **F3 is two tasks.** F3b finishes `runs/remoteJobs.mjs`. F3c wires `src/server/index.mjs`, after F1, F2, F3b and the E fixes are joined.

## For the join and F3c, from F2's report
- The kept-until date needs nothing new: `main.mjs` already puts the machine's own sentence, date included, in `result.note`, and F2 shows it. The join's e2e checks that it reaches the lead.
- A usage row that arrives after a resume carries the earlier attempt's key, and F2 finds no job for it. `remoteUsage` then adds it to the task's newest round (same first job id), still once per row id.
