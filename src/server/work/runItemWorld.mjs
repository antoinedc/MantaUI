// A test world for the run binder: a real request store (schema 4 plus the run table in a temp file), the tracker engine on it and the binder
// on the engine's seam. Labels are neutral (L1, L3) because product code carries no label name. Used by the work tests only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { createTrackerEngine } from "../tracker/engine.mjs";
import { createRunBinder } from "./runItem.mjs";

export const T0 = 1_800_000_000_000;
export const P = "proj-1";
export const Q = "proj-2";
export const you = (project = P) => ({ kind: "you", id: "user", project });

const SETUP = {
  labels: [
    { name: "L1", handlers: ["h1"], next: ["L3"], oneAtATime: false },
    { name: "L3", handlers: ["h3"], next: [], oneAtATime: true },
  ],
  rules: [],
};
const TEAM = [{ slug: "h1", duties: ["handle L1"] }, { slug: "h3", duties: ["handle L3"] }];

/**
 * `w.job(over)` makes the record of a delegate job (the fields the binder reads); `w.bind(job, ctx)` binds it; `w.rows()` / `w.events(item, kind)` read
 * the store. `w.branches` maps a folder to `{ branch, isDefault }` for the "same branch" rule; `w.folders` maps a folder to its project.
 */
export function runWorld(t, { storeOverrides = {}, store = null, engineOverrides = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-work-"));
  const w = { now: T0, seq: 0, choices: [{ slug: P, name: "Proj" }],  branches: new Map(), gitCalls: [], folders: new Map(), launches: [], warnings: [], path: join(dir, "state.sqlite") };
  w.store = store ?? createRequestStore({ path: w.path, now: () => w.now, ...storeOverrides });
  w.engine = createTrackerEngine({
    requestStore: w.store, setup: async () => SETUP, capabilities: async () => TEAM, now: () => w.now, autoKick: false,
    ensureTrackerSession: async (project, existing) => existing ?? `ses_tracker_${project}`,
    launch: async (spec) => { w.launches.push(spec); return { ok: true }; },
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn: (m) => w.warnings.push(m) },
    projectChoices: async () => w.choices,
    onChange: (info) => w.onChange?.(info), // (a test that watches the change hook sets `w.onChange`)
    ...engineOverrides,
  });
  w.binder = createRunBinder({
    seam: w.engine.workSeam, now: () => w.now, log: { warn: (m) => w.warnings.push(m) },
    identify: async (directory) => (w.folders.has(directory) ? { slug: w.folders.get(directory) } : null),
    branchOf: async (directory) => { w.gitCalls.push(["branch", directory]); return w.branches.get(directory)?.branch ?? null; },
    isDefaultBranch: async (directory) => { w.gitCalls.push(["default", directory]); return w.branches.get(directory)?.isDefault === true; },
  });
  t.after(() => { w.engine.stop(); w.store.close(); rmSync(dir, { recursive: true, force: true }); });
  const h = w.store.trackerHandle();
  w.sql = (text, ...args) => h.get(text, ...args);
  w.rows = (text = "SELECT * FROM item_run ORDER BY rowid", ...args) => h.all(text, ...args);
  w.events = (itemId, kind) => h.all(`SELECT * FROM item_event WHERE item_id=?${kind ? " AND kind=?" : ""} ORDER BY seq`, ...(kind ? [itemId, kind] : [itemId])).map((e) => ({ ...e, data: JSON.parse(e.data), actor: JSON.parse(e.actor) }));
  w.item = (id) => h.get("SELECT * FROM item WHERE id=?", id);
  w.items = (project = P) => h.all("SELECT * FROM item WHERE project_slug=? ORDER BY number", project);
  w.file = async (title = "An existing item", project = P) => (await w.engine.file(you(project), { title, why: "because" })).item;
  w.job = (over = {}) => {
    w.seq += 1;
    return {
      id: `job_${String(w.seq).padStart(8, "0")}`, origin: "delegate", completionOwner: "manta", status: "running", engine: "v2",
      agent: "agent-dev", agentName: "Dev", title: "Fix the table", titleSource: "given", name: "fix-the-table", prompt: "the full brief",
      parentSessionID: "ses_chat", parentDirectory: "/repo", childSessionID: `ses_child${w.seq}`, projectKey: P,
      launch: { model: { providerID: "anthropic", modelID: "claude" } }, createdAt: w.now, startedAt: w.now, ...over,
    };
  };
  w.bind = (job, ctx) => w.binder.bindRun(job, ctx);
  w.end = (job, patch = {}) => w.binder.runEnded({ ...job, status: "done", finishedAt: w.now, ...patch });
  /** A tracker dispatch for a new item: the job id its launch names (the dispatcher's own ids). */
  w.dispatchJob = async () => {
    const item = await w.file("A tracked item");
    await w.engine.label(you(), { item: item.id, add: ["L3"], note: "n" });
    await w.engine.dispatchDue();
    return { item, jobId: w.launches.at(-1).ids.jobId };
  };
  return w;
}
