// status.mjs — a topic's status, computed on read from facts (consolidated work, spec §2). Nothing here is stored: a crash between
// "work ended" and "marked" can therefore never leave a stale "In progress". Pure; the planner uses it for the report and the screens
// of the next stage use the same function. Words are facts only (no process vocabulary).

/** A topic whose outcome was seen this long ago leaves the active list (rules §4). */
export const OLDER_AFTER_MS = 2 * 24 * 3600_000;
/** A topic with nothing running, nothing waiting and no new message for this long closes by itself (spec §4 "quiet close"). */
export const QUIET_AFTER_MS = 3 * 24 * 3600_000;

/** How a piece of work ended, as far as it counts against a topic: these three leave the topic waiting on the person. */
export const WAITING_WORK_OUTCOMES = Object.freeze(["failed", "blocked", "stopped"]);

/**
 * @param {{
 *   openAsks?: number,            // open questions + permission requests in a session of the topic
 *   holds?: number,               // tracker holds on an item linked to the topic
 *   lastWork?: { outcome: string, endedAt?: number|null } | null,  // how the topic's newest piece of work ended
 *   runningWork?: number,         // running, queued or paused jobs and subagents of the topic
 *   turnRunning?: boolean,        // a turn answering one of its messages is running
 *   liveCard?: boolean,           // an active live card (a later stage; false until then)
 *   doneAt?: number|null,
 *   newestMessageAt?: number|null // newest member message
 * }} facts
 * @returns {"waiting"|"inProgress"|"done"|"open"}
 */
export function topicStatus(facts, now) {
  const f = facts ?? {};
  const working = (f.runningWork ?? 0) > 0 || f.turnRunning === true;
  if ((f.openAsks ?? 0) > 0 || (f.holds ?? 0) > 0) return "waiting";
  // the last piece of work ended badly and nothing has run since
  if (f.lastWork && WAITING_WORK_OUTCOMES.includes(f.lastWork.outcome) && !working) return "waiting";
  if (working || f.liveCard === true) return "inProgress";
  if (Number.isFinite(f.doneAt) && !(Number.isFinite(f.newestMessageAt) && f.newestMessageAt > f.doneAt)) return "done";
  return "open";
}

/** Done, its outcome seen, and the two days since are over: the topic belongs in "Older". */
export function isOlder(topic, now) {
  return Number.isFinite(topic?.doneAt) && Number.isFinite(topic?.outcomeSeenAt) && now >= topic.outcomeSeenAt + OLDER_AFTER_MS;
}
