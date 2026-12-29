// What state a server of the user's own is in: one answer, for the app's list and for placement (#486, PR 3). Also FR-11's ranking
// (docs/superpowers/specs/2026-12-24-own-servers.md) and the rest after failed starts. Pure but for the clock it is given.
const GB = 1e9;
/** A safety check that has been "not passed" for less than this is being run again, after an update or a repair. */
const WALLS_AGAIN_MS = 60_000;
/** Two launches in a row failed to start there. */
const REST_MS = 15 * 60_000;

/** Only this one takes a new task. */
export const TAKES_NEW = "ready";
/** A follow-up is also sent in these: its workspace is there, and the server itself says whether it can wake it. */
const TAKES_FOLLOW_UP = ["ready", "full", "preparing"];
export const takesFollowUp = ({ state, reason }) => TAKES_FOLLOW_UP.includes(state) || (state === "unused" && (reason === "low_memory" || reason === "low_disk"));

const unused = (reason, more = {}) => ({ state: "unused", reason, ...more });

/**
 * `s`: what the box knows of it (`ownServers.list()`): { removing, cleanFailed, contact, silentSince, updating, updateFailed,
 * wallsFailedSince, readings, maxTasks (the user's number for it, or null) }. `facts`: { now, running and lostAt (the coordinator's), copies (project copies being made there),
 * startsUntil (resting after failed starts) }. → { state, reason?, since?, until? }; the first row that applies.
 */
export function serverState(s, { now, running = 0, lostAt, copies = 0, startsUntil } = {}) {
  const silent = s.contact === "silent";
  if (s.removing) return { state: "removing", ...(silent ? { since: s.silentSince } : {}) };
  if (s.cleanFailed) return unused("clean_failed");
  if (s.contact === "reconnecting") return { state: "reconnecting" };
  if (silent) return { state: "unreachable", since: s.silentSince, ...(running > 0 && lostAt ? { until: lostAt } : {}) };
  const r = s.readings ?? {};
  const walls = r.walls === false;
  if (s.updating || (walls && now - s.wallsFailedSince < WALLS_AGAIN_MS)) return { state: "updating" };
  if (walls) return unused("not_isolated");
  if (r.diskFree < 10 * GB) return unused("low_disk");
  if (r.memoryAvailable < GB) return unused("low_memory");
  if (startsUntil > now) return unused("starts_failed", { until: startsUntil });
  if (r.running >= r.max) return { state: copies > 0 && r.running - copies < r.max ? "preparing" : "full" };
  if (s.maxTasks && running >= s.maxTasks) return { state: "full" };
  return { state: "ready", ...(s.updateFailed ? { reason: "update_failed" } : {}) };
}

/** FR-11. `placing`: tasks on their way there, which the readings don't count yet. No readings: it ranks last. */
function scoreOf({ readings: r, placing }) {
  if (!r) return -Infinity;
  return Math.min((r.max - r.running - placing - 1) / r.max, (r.memoryAvailable - 1.5 * GB) / r.memoryTotal, Math.max(0, 1 - r.load / r.cores));
}

/** → the servers ({ addedAt, readings, placing }), best first, each with its `score`. Equal: fewer running tasks, then added first. */
export function rankServers(servers) {
  const running = (s) => (s.readings?.running ?? 0) + s.placing;
  return servers.map((s) => ({ ...s, score: scoreOf(s) })).sort((a, b) => b.score - a.score || running(a) - running(b) || a.addedAt - b.addedAt);
}

/** Memory only: a restart of the box forgets it, and the next failure counts from one. */
export function createStartTracker(now = Date.now) {
  const failed = new Map(); // serverId → { count, until }
  return {
    started(serverId, ok) {
      if (ok) return void failed.delete(serverId);
      const count = (failed.get(serverId)?.count ?? 0) + 1;
      failed.set(serverId, { count, until: count >= 2 ? now() + REST_MS : 0 });
    },
    restingUntil(serverId) {
      const until = failed.get(serverId)?.until;
      return until > now() ? until : undefined;
    },
  };
}
