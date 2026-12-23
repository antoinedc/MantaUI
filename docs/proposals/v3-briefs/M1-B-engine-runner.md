# M1-B: OpenCode on the machine, and running one task
Common rules: `_common.md`. Branch `v3/m1-b-engine-runner`. Runs beside A, C, D.

**Goal.** Perform the steps the worker core asks for, stream the conversation, and decide when a task is really over by the same rule as the box.

**Build**
1. `src/worker/engine.mjs`: the **only** file that knows OpenCode's API (2.0.30; another version is another adapter). `createEngine({ binary, env, cwd, logFile }) → { start, attach, alive, createSession({ id, directory, model, agent, ruleset, title }), prompt(sid, { id, parts }), answer, abort, records(sid, { after }), events(fn), commands(sid), stopCommand(id) }`. Own process group, own password per start. `createSession` and `prompt` with an id it already has change nothing. `records: "opencode-2.0"`.
2. `src/worker/runner.mjs`: `createRunner({ core, engine, git, dir, now }) → { perform(action), onEvent(e), flush(convId) }`.
   - Every step returns a promise and stops soon after its `signal` aborts (a stop must not wait for `npm ci`).
   - prepare: A's `git.checkout`, then `workdir.setup` only when the lock file differs from the snapshot's.
   - launch: session with the coordinator's id, then the first message with its id.
   - observe: after a daemon restart, read what was missed, then judge.
   - abort: remove the task's commands first, then interrupt. Report them as `stoppedCommands`.
   - finish: flush everything, deliver, `finished`. Three delivery attempts, then `delivered: false` and the machine is kept.
   - On every finished tool step: flush, and deliver when the branch moved. A lost machine then costs at most uncommitted edits.
   - Send: `conv.part` for changed parts (`splitRecord`, `chunkPart`), `conv.status` with outcome and running commands, `conv.event` while watched, `job.usage` per step, `job.progress` at most every 5 s. Await each `emit`.
   - Take revisions from `core.nextRev()`. Send a record's blocks before its final head. On `resync`, read the engine's records after `after` and send them again.
3. `src/shared/jobEnd.mjs`: **pure** `decideEnd({ turnEnd, active, commands, inbox, idleSince, now, ceilingAt, readable })` → `settle | hold | nudge | stop`, exactly rules 1–8 of `docs/reviews/2026-12-23-fix-design-task-waits-for-its-commands.md`. The box's job engine will call the same function (#323): no import from `src/worker` or `src/server`.
4. Limits on the machine: time limit, 15 min without progress (a running command counts as progress as in `jobLiveness.mjs`), tokens.
5. Read `core.messageVersion` before judging and pass it with the outcome; a refused outcome means judge again.

**Out of bounds:** the link, enrolment, server code, `delegate.mjs`.

**Accept** (real OpenCode 2.0.30 with the scripted model, on Freestyle)
- One task with a commit; the stored records equal the engine's own export, part by part.
- A 60 s background check: one result, after it, with the last message. A server left running: stopped after the hour (moved clock) and named.
- Stop, pause, message mid-turn, message in the last second; daemon killed and engine killed at each step.
- `decideEnd`: a table test per rule, and a replay of the 848 rounds of 22 Dec if #323's corpus is in the repo; say so if it isn't.
- Independent case: a task whose subagent started the command.
