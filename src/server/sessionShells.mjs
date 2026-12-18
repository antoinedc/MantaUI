// A session's own background shell commands — one judgement shared by every engine that decides "is this headless run finished?"
// (background jobs: delegate.settleV2Job; routine runs: routines.settleRun). Tracker #9 / #16.
//
// A shell started with `background: true` (or moved there by ctrl+b) returns at once: its tool block is `completed` with
// `metadata.status: "running"` + `metadata.shellID`, the agent ends its turn, and opencode emits the turn's outcome. When the
// command ends opencode posts a `synthetic` (`metadata.shellID`, `metadata.state` completed|error|cancelled) into the SAME
// session and, unless it was cancelled by a restart (`resume:false`), wakes it for a turn that reads the result. The run is
// therefore not finished until that result is in and the session has replied to it. Completion evidence is the synthetic in
// the timeline; `listShells` only says "still running" (a finished shell leaves the list, so absence alone is not "done").

/** How long a command that is neither listed nor reported is waited for (over >= 2 checks) before it counts as cut off. */
export const SHELL_LOST_GRACE_MS = 90_000;
const LOST_RECORD_TTL_MS = 60 * 60_000;
const LOST_MAX_RECORDS = 500;
const COMMAND_MAX = 80;

const firstLineOf = (s) => String(s ?? "").split(/\r?\n/, 1)[0].trim().slice(0, COMMAND_MAX);

/** Every backgrounded shell command in a session's assistant records: Map shellID -> { id, command, startedAt }. */
function backgroundedShells(assistantRecords) {
  const out = new Map();
  for (const rec of assistantRecords) {
    for (const block of Array.isArray(rec?.content) ? rec.content : []) {
      if (block?.type !== "tool") continue;
      const st = block.state;
      const id = st?.metadata?.shellID;
      if (typeof id !== "string" || !id) continue;
      const moved = st?.input?.background === true || (st?.status === "completed" && st?.metadata?.status === "running");
      if (!moved) continue;
      out.set(id, { id, command: firstLineOf(st?.input?.command), startedAt: Number.isFinite(st?.time?.start) ? st.time.start : null });
    }
  }
  return out;
}

/**
 * Where each backgrounded shell of a session stands, from its timeline. Throws when it can't be read (the caller
 * treats that as "unknown", never "finished").
 * @returns {Promise<{ any: boolean, unresolved: Array<{id,command,startedAt}>, cancelled: Array<{id,command,startedAt}>, newestReplyAt: number|null, cancelledAt: number|null }>}
 *   `newestReplyAt`: the newest result that wakes the session; `cancelledAt`: the newest `cancelled` result (a restart's
 *   cancellation does not wake it).
 */
async function shellEvidence(sessionID, deps) {
  const none = { any: false, unresolved: [], cancelled: [], newestReplyAt: null, cancelledAt: null };
  if (typeof deps.listRawTimeline !== "function") return none;
  const shells = backgroundedShells((await deps.listRawTimeline(sessionID, { type: "assistant" })) ?? []);
  if (shells.size === 0) return none;
  const synthetics = (await deps.listRawTimeline(sessionID, { type: "synthetic" })) ?? [];
  const unresolved = [];
  const cancelled = [];
  let newestReplyAt = null;
  let cancelledAt = null;
  for (const s of shells.values()) {
    const results = synthetics.filter((r) => r?.metadata?.shellID === s.id);
    if (results.length === 0) {
      unresolved.push(s);
      continue;
    }
    for (const r of results) {
      const at = r?.time?.created ?? 0;
      if (r?.metadata?.state === "cancelled") {
        cancelledAt = Math.max(cancelledAt ?? 0, at);
        if (!cancelled.includes(s)) cancelled.push(s);
      } else newestReplyAt = Math.max(newestReplyAt ?? 0, at);
    }
  }
  return { any: true, unresolved, cancelled, newestReplyAt, cancelledAt };
}

/**
 * The shell part of a "has this run's turn really ended?" rule, for a session whose turn has ended.
 *
 * `hold` names why the run must stay running (`"background-shell"`); with `hold: null` the run may finish once the session has
 * replied to `newestReplyAt` (the caller applies its own reply-pending rule), with a note when a command was cut off.
 * `running` lists the commands still running (null: not read this time), for the caller's liveness picture.
 * Throws when something can't be read.
 *
 * @param {object} a
 * @param {string} a.id            the caller's key for the run (its cut-off record lives under it in `lost`)
 * @param {string} a.sessionID     the run's own session
 * @param {string} [a.directory]   the folder opencode lists its shells for
 * @param {number|null|(() => Promise<number|null>)} a.idleAt  when the session last went idle (lazy: read only when needed)
 * @param {Map} a.lost             the caller's in-memory cut-off records (a restart only restarts the grace)
 * @param {object} a.deps          { listRawTimeline, listInbox?, listShells, now? }
 * @param {number} [a.graceMs]
 * @returns {Promise<{ hold: string|null, newestReplyAt: number|null, cutOff: string[], running: Array<{id,command,startedAt}>|null }>}
 */
export async function judgeSessionShells({ id, sessionID, directory, idleAt, lost, deps, graceMs = SHELL_LOST_GRACE_MS }) {
  const ev = await shellEvidence(sessionID, deps);
  if (!ev.any) {
    lost.delete(id);
    return { hold: null, newestReplyAt: null, cutOff: [], running: [] };
  }
  // a result (or anything else) still queued for the session means another turn is about to run
  if ((((await deps.listInbox?.(sessionID)) ?? []).filter((i) => i?.type !== "move").length) > 0) return { hold: "background-shell", newestReplyAt: null, cutOff: [], running: null };

  let running = [];
  if (ev.unresolved.length > 0) {
    if (typeof deps.listShells !== "function") throw new Error("running shell commands can't be listed");
    const listed = (await deps.listShells({ directory })) ?? [];
    running = ev.unresolved.filter((u) => listed.some((s) => s.id === u.id && s.status === "running"));
  }
  if (running.length > 0) {
    lost.delete(id);
    return { hold: "background-shell", newestReplyAt: null, cutOff: [], running };
  }

  // Not running and no result: the shell ended just now (its result is about to land) or was cut off. A `cancelled` result the
  // session has not replied to may never wake it (a restart posts it that way). Either way: wait out the grace, then end.
  const gone = ev.unresolved;
  let unansweredCancel = false;
  if (ev.cancelledAt != null) {
    const idle = typeof idleAt === "function" ? await idleAt() : idleAt;
    unansweredCancel = !(idle != null && idle > ev.cancelledAt);
  }
  if (gone.length === 0 && !unansweredCancel) {
    lost.delete(id);
    return { hold: null, newestReplyAt: ev.newestReplyAt, cutOff: [], running: [] };
  }
  const now = (deps.now ?? Date.now)();
  for (const [k, r] of lost) if (now - r.updatedAt > LOST_RECORD_TTL_MS) lost.delete(k);
  while (lost.size >= LOST_MAX_RECORDS) lost.delete(lost.keys().next().value);
  const key = `${gone.map((s) => s.id).join(",")}|${ev.cancelledAt ?? ""}`;
  let rec = lost.get(id);
  if (!rec || rec.key !== key) rec = { key, firstSeenAt: now, checks: 0, updatedAt: now };
  rec.checks += 1;
  rec.updatedAt = now;
  lost.set(id, rec);
  if (rec.checks < 2 || now - rec.firstSeenAt < graceMs) return { hold: "background-shell", newestReplyAt: null, cutOff: [], running: [] };
  lost.delete(id);
  return { hold: null, newestReplyAt: ev.newestReplyAt, cutOff: (gone.length > 0 ? gone : ev.cancelled).map((s) => s.command || "a command"), running: [] };
}

/** The sentence a run's result gets when a background command of its own was cut off. */
export function shellCutOffNote(commands) {
  return commands.map((c) => `Its background command "${c}" was cut off before it finished.`).join(" ");
}
