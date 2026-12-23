// "Is this task over?" — rules 1–8 of docs/reviews/2026-12-23-fix-design-task-waits-for-its-commands.md, for the box's job engine and the
// worker's runner alike. Pure: the caller reads the engine, the clock is passed in, nothing is stored or sent here.
//
// The caller keeps `waiting` from one answer and passes it to the next: rule 6 (the wake never comes) needs what was being waited for.
//
//   settle  the last turn is the result
//   hold    not over; look again (30 s, or at the next event)
//   nudge   the commands are gone and the task was never woken: send ONE message naming `commands`, under an id made of task and `idleSince`
//           ("already there" counts as sent)
//   stop    the wait is over: end normally, stop `commands` and name them (`checked: false`: the list couldn't be read, say so)
//
// Rule 4 (stop, time limit while working, stalled) is the caller's: those end a task whatever this says, and stop its commands with it.
// A running turn or one that hasn't ended yet is therefore always `hold`, also past the ceiling.

import { firstLine, redactCommandSecrets, stillRunningText } from "./jobEndFacts.mjs";

export const WAIT_MS = 3_600_000;
export const WAKE_CHECK_MS = 30_000;
// Commands that are gone without a word (OpenCode restarted): the task is told, and has this long to answer when they
// went before its hour was over. Gone at the hour is the end of the wait (OpenCode unloads an idle folder then).
export const GONE_GRACE_MS = 300_000;

/**
 * @typedef {{ id: string|null, command: string, startedAt: number|null }} Command
 * @typedef {{ idleSince: number, commands: Command[]|null, goneAt: number|null, nudged: boolean }} Waiting
 */

/**
 * @param {object} a
 * @param {"succeeded"|"failed"|"interrupted"|"question"|null} a.turnEnd how the last turn ended; null: none has ended
 * @param {boolean} a.active a turn of the task or of a subagent is running
 * @param {Command[]} a.commands their running commands (`ownCommands`)
 * @param {number} a.inbox notices not yet delivered to the task
 * @param {number|null} a.idleSince when the last turn ended (the engine's own time)
 * @param {number} a.now
 * @param {number} a.ceilingAt when the task's time limit is reached
 * @param {boolean} a.readable the command list (and subagent state) could be read
 * @param {Waiting|null} [a.waiting] from the previous answer
 * @param {number} [a.waitMs] how long a task waits (`limits.waitMs`); an hour
 * @returns {{ action: "settle"|"hold"|"nudge"|"stop", reason: string, waiting: Waiting|null, commands?: Command[], checked?: boolean }}
 */
export function decideEnd({ turnEnd, active, commands, inbox, idleSince, now, ceilingAt, readable, waiting = null, waitMs = WAIT_MS }) {
  const answer = (action, reason, keep = null, more = {}) => ({ action, reason, waiting: keep, ...more });
  // (what was waited for is kept: a subagent's turn leaves the task's own last turn where it is, and the task itself was still not woken)
  if (active) return answer("hold", "working", waiting && { ...waiting, goneAt: null });
  if (!turnEnd) return answer("hold", "no-turn");
  if (turnEnd !== "succeeded") return answer("settle", `turn-${turnEnd}`); // rule 5

  const same = waiting?.idleSince === idleSince ? waiting : null; // another turn has ended since: a new wait (rule 2)
  const running = readable ? commands : [];
  const gone = readable && running.length === 0 && inbox === 0;
  const unwoken = gone && !!same?.commands?.length; // rule 6
  if (gone && !unwoken) return answer("settle", "done");

  const hour = idleSince + waitMs;
  const goneAt = unwoken || !readable ? (same?.goneAt ?? null) : null; // (one unreadable look doesn't forget that they went)
  const waitEnds = goneAt !== null ? Math.max(hour, goneAt + GONE_GRACE_MS) : hour;
  const limit = now >= ceilingAt ? "time-limit" : idleSince !== null && now >= waitEnds ? "wait-over" : null;
  const seen = running.length ? running : (same?.commands ?? null);
  if (limit) return answer("stop", limit, null, { commands: seen ?? [], checked: readable }); // rule 3

  const keep = { idleSince: /** @type {number} */ (idleSince), commands: seen, goneAt, nudged: same?.nudged ?? false };
  if (!unwoken) return answer("hold", readable ? "waiting" : "unreadable", keep); // rule 1
  keep.goneAt = goneAt ?? now;
  if (!keep.nudged && now - keep.goneAt >= WAKE_CHECK_MS) return answer("nudge", "no-wake", { ...keep, nudged: true }, { commands: seen });
  return answer("hold", "no-wake", keep);
}

/**
 * Rule 7: the task's own running commands, by session id, from the engine's list (`{ id, status, command, sessionID, startedAt }`), one line
 * each with credential forms replaced. `startedBefore`: leave out what was started after the task ended.
 * @returns {Command[]}
 */
export function ownCommands(list, sessionIds, { startedBefore = Infinity } = {}) {
  const own = new Set(sessionIds);
  return (Array.isArray(list) ? list : [])
    .filter((s) => s?.status === "running" && own.has(s.sessionID) && !(s.startedAt > startedBefore))
    .map((s) => ({ id: s.id ?? null, command: oneLine(s.command), startedAt: Number.isFinite(s.startedAt) ? s.startedAt : null }));
}

const oneLine = (command) => firstLine(redactCommandSecrets(command), 120);

/**
 * The result's line for commands that were stopped: after the wait (rule 3), or with the task (rule 4). null when there is none.
 * @param {Command[]} commands
 * @param {{ afterWait: boolean, endedAt?: number }} a
 */
export function stoppedLine(commands, { afterWait, endedAt }) {
  return stillRunningText({ stopped: afterWait ? "wait" : "with", running: commands.map((c) => ({ command: oneLine(c.command), startedAt: c.startedAt })) }, endedAt);
}
