// `work:counts` and `work:home` (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §4 and §6): each project's status, its counts, the facts the status
// sentence is built from, and the 24-hour strip of runs finished per hour.
//
// Load rule (§0.3, §9): nothing here opens the job store, the routines store or the opencode database. Every statement below starts from an index and is
// bounded; `SQL` lists them all so `statusPlans.test.mjs` can run EXPLAIN QUERY PLAN on each. Runs are never read one by one: the strip and the finished-since-look
// counts are counted in SQL, from covering indexes (`item_run_strip`, `item_run_done`), so a cold read costs the same at ten times today's history (`statusTiming.test.mjs`). One snapshot answers both reads for the whole box. It is kept until
// a write moves the box's version, the Needs-you counts change, the set of projects with a workspace changes (a project just set up is listed at once), the hour
// turns (the strip), a failure leaves its 24 hours, or a minute has passed (the project list and names are read from the registry, which has no hint here).
import { BOX_ID, slugFor } from "../knowledge/identity.mjs";
import { statusOf } from "./statusRule.mjs";
import { FAILED_WINDOW_MS as WINDOW_MS, STANDING_FAILURE } from "./failureRule.mjs";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** How far back "finished since you last looked" reaches, and the window when nothing was ever looked at is the last day. */
export const SINCE_LOOK_CAP_MS = 7 * DAY_MS;
export const FAILED_WINDOW_MS = WINDOW_MS;
/** The longest a snapshot is kept without a hint (the registry's project list and names have none). */
export const MAX_AGE_MS = 60_000;
const FAILED_ROWS_MAX = 500;

export const SQL = Object.freeze({
  // the runs in flight: the partial index holds only these (at most the box's job cap, plus the queued ones)
  // (a queued run of an item that has another run going is not "queued": that item is running, and Next lists it under Now alone)
  live: `SELECT r.project_slug AS project_slug, r.status AS status, COUNT(*) AS n FROM item_run r WHERE r.status IN ('queued','running')
    AND NOT (r.status='queued' AND r.item_id IS NOT NULL AND EXISTS (SELECT 1 FROM item_run x INDEXED BY item_run_live WHERE x.project_slug=r.project_slug AND x.status IN ('queued','running') AND x.status='running' AND x.item_id=r.item_id))
    GROUP BY r.project_slug, r.status`,
  // failed in the last 24 h and nothing picked it up: no newer run on the item (of any status: queued, running, done, a failure of its own that then counts by itself), no hold on it,
  // no row of it waiting or claimed; a run of an item that is closed (done or dropped) is not a failure anyone has to look at. A run cut off by a restart is a failure like any
  // other until its restart exists (`feedSql` `failedRetriedCount` is the same probe for Earlier's counts: keep the two in step)
  failed: `SELECT r.project_slug AS project_slug, r.ended_at AS ended_at FROM item_run r INDEXED BY item_run_strip
    WHERE ${STANDING_FAILURE}
    LIMIT ${FAILED_ROWS_MAX}`,
  // the strip: runs that ended in the last 24 h, counted in SQL by project and hour, leaving out runs that were lost (a few hundred small rows, never the runs themselves);
  // `item_run_strip` holds exactly these columns, so the range is read from the index alone
  strip: "SELECT project_slug, CAST((ended_at-?)/3600000 AS INTEGER) AS hour, COUNT(*) AS n FROM item_run INDEXED BY item_run_strip WHERE ended_at IS NOT NULL AND ended_at>=? AND status<>'lost' GROUP BY project_slug, hour",
  // finished since the last look: one COUNT per project over `item_run_done` (the done runs only, by project and time), from its mark (at most 7 days back; none: the last day)
  doneSince: `SELECT p.value AS project_slug, (SELECT COUNT(*) FROM item_run r INDEXED BY item_run_done WHERE r.project_slug=p.value AND r.status='done'
      AND r.ended_at > COALESCE(MAX((SELECT m.last_looked_at FROM project_mark m WHERE m.project_slug=p.value), ?), ?)) AS n FROM json_each(?) p`,
  // waits on a plan limit: one row per provider, from `tracker_limit` (one row per waiting task: bounded by the tasks that wait)
  limits: `SELECT tl.project_slug AS project_slug, tl.provider AS provider, tl.provider_label AS label, MIN(tl.resets_at) AS until, COUNT(*) AS n
    FROM tracker_limit tl JOIN dispatch d ON d.id=tl.dispatch_id JOIN item i ON i.id=d.item_id
    WHERE d.state='waiting' AND i.state_category IN ('open','active') AND NOT EXISTS (SELECT 1 FROM item_run r INDEXED BY item_run_live WHERE r.project_slug=i.project_slug AND r.status IN ('queued','running') AND r.item_id=d.item_id) GROUP BY tl.project_slug, tl.provider, tl.provider_label`,
  // waits on the box's own gates (the background budget, a free slot, other): `tracker_wait` has one row per waiting task
  waits: `SELECT i.project_slug AS project_slug, w.kind AS kind, COUNT(*) AS n, MIN(w.reason) AS reason FROM tracker_wait w JOIN dispatch d ON d.id=w.dispatch_id JOIN item i ON i.id=d.item_id
    WHERE d.state='waiting' AND i.state_category IN ('open','active') AND i.project_slug IS NOT NULL AND w.kind<>'limit' AND NOT EXISTS (SELECT 1 FROM item_run r INDEXED BY item_run_live WHERE r.project_slug=i.project_slug AND r.status IN ('queued','running') AND r.item_id=d.item_id) GROUP BY i.project_slug, w.kind`,
  // tracker rows waiting to launch that nothing holds back: the dispatcher will start them (`dispatch_state` is the waiting rows only)
  launchable: `SELECT i.project_slug AS project_slug, COUNT(*) AS n FROM dispatch d JOIN item i ON i.id=d.item_id
    WHERE d.state='waiting' AND d.handler<>'manta' AND i.project_slug IS NOT NULL AND i.state_category IN ('open','active') AND i.held IS NULL AND (i.not_before IS NULL OR i.not_before<=?)
      AND NOT EXISTS (SELECT 1 FROM tracker_wait w WHERE w.dispatch_id=d.id) AND NOT EXISTS (SELECT 1 FROM tracker_limit tl WHERE tl.dispatch_id=d.id)
      AND NOT EXISTS (SELECT 1 FROM item_run r INDEXED BY item_run_live WHERE r.project_slug=i.project_slug AND r.status IN ('queued','running') AND r.item_id=d.item_id)
    GROUP BY i.project_slug`,
});

const PROVIDER_WAIT = "plan";
// a wait of another kind (the box refused for a reason that is neither): still a wait the sentence must say, or a blocked project would read "nothing is waiting"
const GATE_WAIT = Object.freeze({ budget: "budget", slots: "slots", other: "other" });

// the registry's slug for the Box pseudo-project: `slugFor(canonicalId, name)` of its fixed identity (`box-26f8567f25`), not the bare canonical id
const BOX_SLUG = slugFor(BOX_ID, "Box");

/** `(slugs) => { slug: name }` over the registry's projects. The Box pseudo-project is Manta's own work, and the sidebar calls it "Manta". A project the registry doesn't know is left out. */
export const createProjectNames = (projects) => async (slugs) => {
  const names = new Map((await projects()).map((p) => [p.slug, p.name]));
  names.set(BOX_SLUG, "Manta");
  return Object.fromEntries(slugs.filter((s) => names.has(s)).map((s) => [s, names.get(s)]));
};

/**
 * @param {object} deps
 * @param {{ all: Function, get: Function }} deps.handle the request store's `trackerHandle()`
 * @param {{ box: () => number, of?: (project: string) => number }} deps.versions
 * @param {{ get: () => Promise<{ stamp: number, counts: { byProject: Record<string, number>, total: number } }> }} deps.needs
 * @param {() => { byProject: Record<string, number>, total: number }} deps.readyCounts
 * @param {(() => Promise<Array<{ slug: string, name: string, real?: boolean, why?: string }>>) & { openKey?: () => Promise<string> }} deps.projects the registry's projects, in its order; `real: false` leaves one out (unless it needs you, has an unread Ready artifact or an open failure; `why: "temporary"` always). `openKey` moves when the list must be read again
 * @param {{ counts: () => Map<string, number> }|null} [deps.recovery]  failure recovery, when it is on (recovery/view.mjs): no project is then failed
 * @param {() => number} [deps.now]
 */
export function createStatusReads({ handle, versions, needs, readyCounts, projects, recovery = null, now = Date.now }) {
  let kept = null; // { key, expiresAt, snapshot }
  let inflight = null;

  const by = (rows) => { const m = new Map(); for (const r of rows) { const k = r.project_slug; if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };

  async function build(needsNow, version) {
    const t = now();
    const hourEnd = Math.floor(t / HOUR_MS) * HOUR_MS + HOUR_MS;
    const stripStart = hourEnd - 24 * HOUR_MS;
    const live = by(handle.all(SQL.live));
    // with recovery on, a failure is being recovered (counted as running) or asked about: none stands by itself
    const failed = by(recovery ? [] : handle.all(SQL.failed, t - FAILED_WINDOW_MS));
    const recovering = recovery?.counts() ?? new Map();
    const ready = readyCounts();
    // a project the registry marks not real (`real: false`, realProjects.mjs) is left out of the rail and Home, unless something waits on the person in it:
    // a decision (needs), an unread Ready artifact, or a failure nobody picked up
    // A temporary folder's project (`why: "temporary"`) is never listed, whatever waits in it (its questions and artifacts reach Home by their own reads), but its
    // figures stay in the box's totals: it is built like the others and left out of the answers at the end
    // The Box pseudo-project (Manta's own conversation; it has no folder) is never listed, whatever waits in it: its decisions and Ready artifacts stay in the box's totals below
    const list = (await projects()).filter((p) => p.slug !== BOX_SLUG).filter((p) => p.why === "temporary" || p.real !== false || (needsNow.counts.byProject[p.slug] ?? 0) > 0 || (ready.byProject[p.slug] ?? 0) > 0 || (failed.get(p.slug)?.length ?? 0) > 0);
    const unlisted = new Set(list.filter((p) => p.why === "temporary").map((p) => p.slug));
    const doneSince = new Map(handle.all(SQL.doneSince, t - SINCE_LOOK_CAP_MS, t - DAY_MS, JSON.stringify(list.map((p) => p.slug))).map((r) => [r.project_slug, r.n]));
    const limits = by(handle.all(SQL.limits));
    const gates = by(handle.all(SQL.waits));
    const launchable = new Map(handle.all(SQL.launchable, t).map((r) => [r.project_slug, r.n]));
    const count = (rows, status) => rows?.find((r) => r.status === status)?.n ?? 0;

    let oldestFailed = Infinity;
    const out = [];
    for (const { slug, name } of list) {
      const recoveringHere = recovering.get(slug) ?? 0;
      const running = count(live.get(slug), "running") + recoveringHere;
      const queued = count(live.get(slug), "queued");
      const failedRuns = failed.get(slug) ?? [];
      for (const f of failedRuns) oldestFailed = Math.min(oldestFailed, f.ended_at);
      const finishedSinceLook = doneSince.get(slug) ?? 0;
      const planWaits = (limits.get(slug) ?? []).map((l) => ({ kind: PROVIDER_WAIT, scope: "project", provider: l.label || l.provider, count: l.n, until: l.until }));
      const gateWaits = (gates.get(slug) ?? []).filter((g) => GATE_WAIT[g.kind]).map((g) => ({ kind: GATE_WAIT[g.kind], scope: "project", count: g.n, ...(g.kind === "other" && g.reason ? { reason: String(g.reason).slice(0, 120) } : {}) }));
      const limitRows = planWaits.reduce((n, w) => n + w.count, 0);
      const waitRows = (gates.get(slug) ?? []).reduce((n, g) => n + g.n, 0);
      const needsHere = needsNow.counts.byProject[slug] ?? 0;
      const status = statusOf({ needs: needsHere, failed: failedRuns.length, running, queued, waiting: waitRows, limits: limitRows, launchable: launchable.get(slug) ?? 0 });
      out.push({
        slug, name, status, running, needs: needsHere, ready: ready.byProject[slug] ?? 0,
        facts: {
          ...(recovery ? { recovering: recoveringHere } : {}),
          running, queued, launchable: launchable.get(slug) ?? 0, finishedSinceLook, needs: needsHere, ready: ready.byProject[slug] ?? 0, failedOpen: failedRuns.length,
          waits: [...planWaits, ...gateWaits],
        },
      });
    }
    const sum = (f) => out.reduce((n, p) => n + f(p), 0);
    const waits = new Map();
    for (const w of out.flatMap((p) => p.facts.waits)) {
      const key = `${w.kind}\u0000${w.provider ?? ""}`;
      const had = waits.get(key);
      waits.set(key, had ? { ...had, count: had.count + w.count, ...(w.until != null ? { until: Math.min(had.until ?? Infinity, w.until) } : {}) } : { ...w, scope: "box" }); // the box's row adds the projects' up: it says so
    }
    const box = {
      needs: needsNow.counts.total, ready: ready.total,
      facts: { ...(recovery ? { recovering: sum((p) => p.facts.recovering) } : {}), running: sum((p) => p.running), queued: sum((p) => p.facts.queued), launchable: sum((p) => p.facts.launchable), finishedSinceLook: sum((p) => p.facts.finishedSinceLook), needs: needsNow.counts.total, ready: ready.total, failedOpen: sum((p) => p.facts.failedOpen), waits: [...waits.values()] },
    };
    const listed = out.filter((p) => !unlisted.has(p.slug));
    return {
      version, stripStart,
      expiresAt: Math.min(t + MAX_AGE_MS, hourEnd, oldestFailed + FAILED_WINDOW_MS),
      counts: { box: { needs: box.needs, ready: box.ready }, projects: Object.fromEntries(listed.map((p) => [p.slug, { status: p.status.state, needs: p.needs, ready: p.ready, running: p.running }])) },
      home: { box, projects: listed.map((p) => ({ slug: p.slug, name: p.name, status: p.status.state, facts: p.facts })) },
      rule: Object.fromEntries(listed.map((p) => [p.slug, p.status])),
    };
  }

  /**
   * `work:home`'s answer: the snapshot's projects with their 24-hour strips. The strip is the one part only the Home cards show, and the dearest statement of the snapshot, so it
   * is read when Home asks (once per snapshot, which is kept at most to the end of the hour the strip is counted in), not by every read that needs a project's status.
   */
  function homeOf(s) {
    if (!s.homeWithStrips) {
      const rows = by(handle.all(SQL.strip, s.stripStart, s.stripStart));
      s.homeWithStrips = { box: s.home.box, projects: s.home.projects.map((p) => {
        const strip = Array(24).fill(0);
        for (const r of rows.get(p.slug) ?? []) strip[Math.max(0, Math.min(23, r.hour))] += r.n;
        return { ...p, strip };
      }) };
    }
    return s.homeWithStrips;
  }

  /** The snapshot of the box now: kept until something it was built from moves (see the header). */
  async function snapshot() {
    const version = versions.box(); // read before the build: a write during it leaves the snapshot older than the box, so the next read builds again
    const needsNow = await needs.get();
    const key = `${version}:${needsNow.stamp}:${(await projects.openKey?.()) ?? ""}`;
    if (kept && kept.key === key && now() < kept.expiresAt) return kept;
    if (inflight?.key === key) return inflight.promise;
    const promise = (async () => {
      const built = await build(needsNow, version);
      kept = { key, ...built };
      return kept;
    })().finally(() => { if (inflight?.promise === promise) inflight = null; });
    inflight = { key, promise };
    return promise;
  }

  return {
    snapshot,
    async counts() { const s = await snapshot(); return { version: s.version, ...s.counts }; },
    async home() { const s = await snapshot(); return { version: s.version, ...homeOf(s) }; },
    /** One project's status block (`state` and the rule table with its counts): what the project page's pill explains (W4 reads it). */
    async statusOf(slug) { return (await snapshot()).rule[slug] ?? null; },
  };
}
