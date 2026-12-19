// The per-project version of the work-modes reads (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §9.3 and §6 bus hints).
//
// Every writer that changes what a project's reads show (an item or a run, a hold, a wait, an artifact, the "last looked" mark) names the project it
// touched. A read is cached against the version of what it reads and recomputed only when that moves, so an idle screen costs nothing. A writer that
// can't name its project (a tracker pass over many rows) says so with `touch([])`, which moves every project: a cache is dropped too often, never kept
// too long.
//
// `work.changed {projects, version}` goes out on the bus so clients refetch instead of polling: at most one per project per second (the first at once,
// ONE more when more writes arrived inside the window), however many writes there were. A hint with no project means "everything may have changed".

export const HINT_WINDOW_MS = 1000;
const ALL = "*";

/**
 * @param {{ publish?: (evt: object) => void, now?: () => number, setTimer?: typeof setTimeout, windowMs?: number }} [deps]
 */
export function createWorkVersions({ publish = () => {}, now = Date.now, setTimer = setTimeout, windowMs = HINT_WINDOW_MS } = {}) {
  let seq = 0; // the box's version: it moves on every change of any project
  let allAt = 0; // the version at which "everything changed" was last said
  const own = new Map(); // project → the version at which it last changed
  const hints = new Map(); // project (or ALL) → { last, timer }

  const versionOf = (project) => Math.max(own.get(project) ?? 0, allAt);

  function hint(key) {
    const h = hints.get(key) ?? { last: -Infinity, timer: null };
    hints.set(key, h);
    const send = () => {
      h.last = now();
      h.timer = null;
      publish({ kind: "work.changed", payload: key === ALL ? { projects: [], version: seq } : { projects: [key], version: versionOf(key) } });
    };
    if (h.timer) return; // a trailing hint is already on its way and will carry the newest version
    const wait = h.last + windowMs - now();
    if (wait <= 0) { send(); return; }
    h.timer = setTimer(send, wait);
    h.timer?.unref?.();
  }

  function bump(project) {
    seq += 1;
    own.set(project, seq);
    hint(project);
  }
  function bumpAll() {
    seq += 1;
    allAt = seq;
    hint(ALL);
  }

  return {
    /** The box's version (moves on any change). */
    box: () => seq,
    /** The version of one project (moves on a change of it or of everything). */
    of: versionOf,
    bump,
    bumpAll,
    /**
     * `projects`: the projects a write touched (`null` or `""` for an item of no project, which no project read shows). An empty or missing list means
     * the writer doesn't know which: everything changed.
     */
    touch(projects) {
      if (!Array.isArray(projects) || projects.length === 0) { bumpAll(); return; }
      for (const p of new Set(projects)) if (typeof p === "string" && p) bump(p);
    },
    stop() { for (const h of hints.values()) if (h.timer) clearTimeout(h.timer); hints.clear(); },
  };
}
