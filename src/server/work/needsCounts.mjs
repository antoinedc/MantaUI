// What waits for the person, counted per project, from the Needs-you read the sidebar already pays for (spec §4.1, §9.3).
//
// That read is not new work and is not an index read: it merges the task questions, the Architect's changes, the reviews of ended jobs, the chat questions and the
// tracker's holds. So it is asked at most once per `ttlMs`, one asker at a time (concurrent reads share the answer), and again right away when a hint says a
// question or a change moved (`taskQuestion`, `agentChange`). The noisy `agentFleet` hint only brings the next read forward to the end of the window, and
// only while someone has read these counts lately: an idle box asks nothing.
//
// The count of a project is its decisions (`decisionsOf`, the same rule as the sidebar and the Fleet overview) plus its open task questions and the chats waiting for a permission: a project with
// one needs the person (round 6: "at least one open real question"). A decision tied to no project is in the box total only.
import { decisionsOf } from "../../shared/fleetProjects.mjs";

export const NEEDS_TTL_MS = 15_000;
/** The counts are pushed (a fresh read when a hint says they moved) only while a screen has asked for them within this long. */
export const WATCH_MS = 5 * 60_000;
const IMMEDIATE_HINTS = new Set(["taskQuestion", "agentChange"]);
const NEEDS_HINTS = new Set(["agentFleet", ...IMMEDIATE_HINTS]);
const PUSH_DELAY_MS = 1000;

/** `{ byProject: { slug: n }, total }` of one Needs-you read. */
export function needsCountsOf(needs) {
  const byProject = {};
  let total = 0;
  const add = (project) => { total += 1; if (project) byProject[project] = (byProject[project] ?? 0) + 1; };
  for (const d of decisionsOf(needs, () => "")) add(d.project);
  // one failure question for several projects counts once in the box, and 1 in each of them
  for (const w of needs?.itemWaits ?? []) {
    if (w.failure?.projects?.length > 1) for (const p of w.failure.projects) byProject[p] = (byProject[p] ?? 0) + 1;
  }
  for (const q of needs?.questions ?? []) if (q?.state === "open") add(q.project);
  for (const c of needs?.chatPermissions ?? []) add(c.project); // a chat waiting for a permission waits like a question does
  return { byProject, total };
}

/** The projects whose count differs between two reads (empty when only the box total moved: a decision tied to no project). */
const differing = (a, b) => [...new Set([...Object.keys(a.byProject), ...Object.keys(b.byProject)])].filter((k) => (a.byProject[k] ?? 0) !== (b.byProject[k] ?? 0));
const sameCounts = (a, b) => a.total === b.total && differing(a, b).length === 0;

/**
 * @param {{ read: () => Promise<object>, now?: () => number, ttlMs?: number, onChange?: (projects: string[]) => void, setTimer?: typeof setTimeout, warn?: (...a: any[]) => void }} deps
 *   `read` is the box's Needs-you read. `onChange(projects)` is called when the counts differ from the last ones read: with the projects whose count moved (empty: only the box total did).
 */
export function createNeedsCounts({ read, now = Date.now, ttlMs = NEEDS_TTL_MS, onChange = () => {}, setTimer = setTimeout, warn = console.warn } = {}) {
  let last = null; // { at, counts, stamp }
  let stale = false;
  let inflight = null;
  let stamp = 0;
  let askedAt = -Infinity;
  let timer = null;

  function fetchNow() {
    if (inflight) return inflight;
    inflight = (async () => {
      const counts = needsCountsOf(await read());
      stale = false;
      const changed = !last || !sameCounts(last.counts, counts);
      const before = last;
      if (changed) stamp += 1;
      last = { at: now(), counts, stamp };
      if (changed && before) onChange(differing(before.counts, counts)); // (the first read changes nothing: nobody has seen older counts)
      return last;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  return {
    /** The counts and a stamp that changes whenever they do. A failed read throws: a status computed without the person's questions would be wrong. */
    async get() {
      askedAt = now();
      if (last && !stale && now() - last.at < ttlMs) return last;
      return fetchNow();
    },
    /** A hint on the bus: counts may have moved. */
    hint(kind) {
      if (!NEEDS_HINTS.has(kind)) return;
      if (IMMEDIATE_HINTS.has(kind)) stale = true;
      if (now() - askedAt > WATCH_MS || timer) return;
      const due = stale ? PUSH_DELAY_MS : Math.max(PUSH_DELAY_MS, (last?.at ?? 0) + ttlMs - now());
      timer = setTimer(() => { timer = null; void fetchNow().catch((e) => warn("[work] the Needs-you counts couldn't be read:", e?.message ?? e)); }, due);
      timer?.unref?.();
    },
    stop() { if (timer) clearTimeout(timer); timer = null; },
  };
}
