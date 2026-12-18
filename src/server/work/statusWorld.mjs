// A test world for the status reads: the run world (a real request store, the tracker engine, the run binder) with the status reads on top.
// Needs-you counts, the registry's projects and the ready counts are fixtures here; everything else is read from the store. Used by the work tests only.
import { P, Q, runWorld, T0, you } from "./runItemWorld.mjs";
import { createWorkVersions } from "./versions.mjs";
import { createStatusReads } from "./statusReads.mjs";

export { P, Q, T0, you };

export function statusWorld(t, { projects = [{ slug: P, name: "Project one" }, { slug: Q, name: "Project two" }] } = {}) {
  const w = runWorld(t);
  // the box's own wiring (index.mjs): the tracker engine's change hook moves the versions of the projects it names
  w.onChange = (info) => { w.hooks += 1; if (info?.unknown) w.versions.touch([]); else if (info?.projects?.length) w.versions.touch(info.projects); };
  w.hooks = 0;
  w.hints = [];
  w.waiting = 0;
  w.timers = [];
  w.versions = createWorkVersions({ publish: (evt) => w.hints.push(evt), now: () => w.now, setTimer: (fn, ms) => { const timer = { fn, ms, unref() {} }; w.timers.push(timer); return timer; } });
  /** Lets the hint window pass and sends the trailing hints (the hints are coalesced to one per project per second). */
  w.flushHints = () => { w.now += 2000; for (const timer of w.timers.splice(0)) timer.fn(); w.now += 2000; };
  w.needs = { byProject: {}, total: 0, stamp: 1 };
  w.ready = { byProject: {}, total: 0 };
  w.projectList = projects;
  /** Status reads over `handle` (a counting wrapper, say) and the world's fixtures; `over` replaces any input. */
  w.readsOver = (handle = w.store.trackerHandle(), over = {}) => createStatusReads({
    handle, versions: w.versions, now: () => w.now,
    needs: { get: async () => ({ stamp: w.needs.stamp, counts: { byProject: w.needs.byProject, total: w.needs.total } }) },
    readyCounts: () => w.ready,
    projects: async () => w.projectList,
    ...over,
  });
  w.reads = w.readsOver();
  /** Lets the hint window pass and sends the trailing hints (the hints are coalesced to one per project per second). */
  w.flushHints = () => { w.now += 2000; for (const timer of w.timers.splice(0)) timer.fn(); w.now += 2000; };
  w.needs = { byProject: {}, total: 0, stamp: 1 };
  w.ready = { byProject: {}, total: 0 };
  w.projectList = projects;
  w.reads = createStatusReads({
    handle: w.store.trackerHandle(), versions: w.versions, now: () => w.now,
    needs: { get: async () => ({ stamp: w.needs.stamp, counts: { byProject: w.needs.byProject, total: w.needs.total } }) },
    readyCounts: () => w.ready,
    projects: async () => w.projectList,
  });
  /** `n` questions for the person in a project (the stamp moves, as the real counts' does). */
  w.askYou = (project, n = 1) => { w.needs.byProject[project] = n; w.needs.total = Object.values(w.needs.byProject).reduce((a, b) => a + b, 0); w.needs.stamp += 1; };
  /** A running run of a project (a delegate record, bound to an item). */
  // (each run gets its own title: two launches with the same given title are one piece of work and share an item)
  w.run = async (over = {}, project = P) => { const job = w.job({ projectKey: project, title: `Task ${w.seq + 1}`, ...over }); await w.bind(job); return job; };
  /** A run that ended `status`, `agoMs` ago. */
  w.ended = async (status, { agoMs = 60_000, project = P, ...over } = {}) => {
    const job = await w.run({ createdAt: w.now - agoMs - 1000, startedAt: w.now - agoMs - 1000, ...over }, project);
    w.binder.runEnded({ ...job, status, finishedAt: w.now - agoMs });
    return job;
  };
  /** A tracker row waiting to launch on a new item of a project: the dispatch is `waiting`. */
  w.waitingRow = async (project = P) => {
    const item = await w.file(`A waiting item ${++w.waiting}`, project);
    await w.engine.label(you(project), { item: item.id, add: ["L3"], note: "n" });
    const d = w.sql("SELECT * FROM dispatch WHERE item_id=?", item.id);
    return { item, dispatch: d };
  };
  w.waitRow = (dispatchId, kind) => w.store.trackerHandle().run("INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) VALUES (?,?,?,?,?)", dispatchId, kind, "because", w.now, w.now);
  w.limitRow = (dispatch, { provider = "openai", label = "Codex", resetsAt = w.now + 3_600_000, project = P } = {}) => {
    w.waitRow(dispatch.id, "limit");
    w.store.trackerHandle().run("INSERT INTO tracker_limit(dispatch_id,project_slug,provider,provider_label,resets_at) VALUES (?,?,?,?,?)", dispatch.id, project, provider, label, resetsAt);
  };
  w.status = async (project = P) => (await w.reads.counts()).projects[project].status;
  w.home = async (project = P) => (await w.reads.home()).projects.find((p) => p.slug === project);
  return w;
}
