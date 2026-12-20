// The real-data coverage check (spec 2026-12-18-work-modes-backend §8 A1.11, build step W7): on a COPY of the box's live stores, how much of today's work the
// work-modes backend covers. Used by `scripts/work-modes/coverage-gate.mjs`.
//
// SAFETY, the point of this file: nothing live is ever written. `copyStores` reads the live request store through a read-only connection (`VACUUM INTO`
// writes only the copy) and copies the three JSON files; everything after that opens the copy, in a temp folder the caller removes. The backfills and the
// run table the live box doesn't have yet are made IN THE COPY. The live stores are only named in `copyStores`; no other function here takes their paths.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { statePath } from "../../shared/paths.mjs";
import { statusSentence } from "../../shared/workWords.mjs";
import { listOutbox } from "../outbox.mjs";
import { createRequestStore } from "../requests/store.mjs";
import { loadPages } from "../servePage.mjs";
import { backfillArtifacts } from "./artifactBackfill.mjs";
import { createArtifactBook, KINDS } from "./artifactBook.mjs";
import { createWorkFeed } from "./feed.mjs";
import { createMarkReader, createStatusBlock } from "./feedWiring.mjs";
import { BACKFILL_MARKER, createRunBinder } from "./runItem.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { backfillEventProjects } from "./schema.mjs";
import { createStatusReads } from "./statusReads.mjs";

const DAY = 86_400_000;
/** The topic baseline the filed items per project per day are compared with (spec §10: Envie 24/day). */
export const FILED_PER_DAY_BASELINE = 24;
export const COVERAGE_TARGET = 0.99;

/** Where the box keeps the stores this check copies (`statePath`: the box's own state folder, `MANTA_STATE_HOME` honoured). */
export const liveStores = () => ({
  store: statePath("requests", "state.sqlite"),
  jobs: statePath("delegate-jobs.json"),
  projects: statePath("knowledge", "projects.json"),
  routines: statePath("routines.json"),
});

/**
 * Copies what the check reads into `dir`. The request store goes through a READ-ONLY connection and `VACUUM INTO` (a consistent copy, WAL included, that
 * writes only `dir`); the JSON files are copied byte for byte. Returns the paths of the copies. A missing file is an error, not an empty answer.
 */
export function copyStores({ live, dir }) {
  mkdirSync(dir, { recursive: true });
  const copies = { store: join(dir, "state.sqlite"), jobs: join(dir, "delegate-jobs.json"), projects: join(dir, "projects.json"), routines: join(dir, "routines.json") };
  const source = new DatabaseSync(live.store, { readOnly: true });
  try { source.exec(`VACUUM INTO '${copies.store.replaceAll("'", "''")}'`); } finally { source.close(); }
  for (const key of ["jobs", "projects", "routines"]) {
    if (!live[key]) continue;
    if (!existsSync(live[key])) throw new Error(`${live[key]} doesn't exist`);
    copyFileSync(live[key], copies[key]);
  }
  return copies;
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const asList = (parsed, key) => { const v = Array.isArray(parsed) ? parsed : parsed?.[key] ?? []; return Array.isArray(v) ? v : Object.values(v); };
const isDelegateRun = (j) => j?.origin === "delegate" && (j.completionOwner ?? "manta") === "manta" && !j.architect;
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

/**
 * How honest the run table is (tracker #149), read from the table itself: rows dated after `now`, backfill rows that no evidence of a start backs
 * (`phantom`), lost rows whose item has the tracker's own `work-ended` for their job (`lostButEnded`), the items that show a phantom run, and the share
 * of runs made since the backfill (the box's go-live of the table; backfill rows excluded) that have an item.
 */
export function runTableHealth(h, now) {
  const one = (sql, ...args) => Number(h.get(sql, ...args).n);
  const since = Number(h.get("SELECT value FROM work_meta WHERE key=?", BACKFILL_MARKER)?.value) || 0;
  const real = one("SELECT COUNT(*) AS n FROM item_run WHERE how<>'backfill' AND created_at>=?", since);
  const withItem = one("SELECT COUNT(*) AS n FROM item_run WHERE how<>'backfill' AND created_at>=? AND item_id IS NOT NULL", since);
  return {
    futureRows: one("SELECT COUNT(*) AS n FROM item_run WHERE created_at>?", now),
    phantomBackfillRows: one("SELECT COUNT(*) AS n FROM item_run WHERE how='backfill' AND status='lost' AND started_at IS NULL AND ended_at IS NULL"),
    lostButEnded: one("SELECT COUNT(*) AS n FROM item_run r WHERE r.status='lost' AND r.end_reason='record-gone' AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=r.item_id AND e.kind='work-ended' AND json_extract(e.data,'$.jobId')=r.job_id AND json_extract(e.data,'$.status') IN ('done','failed','stopped'))"),
    itemsShowingAPhantom: one("SELECT COUNT(DISTINCT item_id) AS n FROM item_run WHERE how='backfill' AND status='lost' AND started_at IS NULL AND ended_at IS NULL"),
    runsSinceBackfill: real, withItemSinceBackfill: withItem, sharePercentSinceBackfill: pct(withItem, real),
  };
}

/** Today's agents' configured models by slug (`model:` in each agent.md front matter), for the "next" rows. */
export function agentModelsOf(agentsDir = statePath("agents")) {
  const out = {};
  if (!existsSync(agentsDir)) return out;
  for (const slug of readdirSync(agentsDir)) {
    const file = join(agentsDir, slug, "agent.md");
    if (existsSync(file)) out[slug] = /^model:\s*(.+)$/m.exec(readFileSync(file, "utf8").split("\n---")[0])?.[1]?.trim() ?? null;
  }
  return out;
}

/**
 * @param {{ copies: {store: string, jobs: string, projects: string, routines?: string}, needs: {byProject: Record<string, number>, total: number}|null,
 *   now?: number, days?: number, project?: string|null, models?: Record<string, string|null>, outbox?: () => Promise<object[]>, pages?: () => object[] }} o
 *   `repair`: apply the one-time run-table repair to the COPY and report the table's health before and after (`out.repair`).
 *   `needs`: the box's Needs-you counts (null = not asked; the status of a project with a question waiting would then read too calm, and the report says so).
 *   `outbox` and `pages` list the box's sent files and served pages (read only) for the artifact backfill of the copy.
 */
export async function coverageReport({ copies, needs, now = Date.now(), days = 7, project = null, repair = false, models = {}, outbox = () => listOutbox(), pages = () => loadPages() }) {
  const since = now - days * DAY;
  const records = asList(readJson(copies.jobs), "jobs");
  const registry = asList(readJson(copies.projects), "projects").filter((p) => p && typeof p.slug === "string");
  const names = registry.map((p) => ({ slug: p.slug, name: p.displayName || p.name || p.slug }));
  const store = createRequestStore({ path: copies.store, now: () => now }); // (the copy: this creates the run table and artifact tables the live box doesn't have yet)
  try {
    const h = store.trackerHandle();
    const out = { at: new Date(now).toISOString(), windowDays: days };

    // ---- runs: which share has an item ----
    // (the two helpers are the repair's: R6 reads an item and writes a state-set event; in the copy the tracker's deadline bookkeeping around an event is not needed)
    const seam = { ...h, tx: (fn) => h.tx(fn), itemRow: (id) => h.get("SELECT * FROM item WHERE id=?", id),
      event: (itemId, kind, actor, data = {}) => h.run("INSERT INTO item_event(item_id,kind,actor,data,at,project_slug) VALUES (?,?,?,?,?,(SELECT project_slug FROM item WHERE id=?))", itemId, kind, JSON.stringify(actor), JSON.stringify(data), now, itemId) };
    const binder = createRunBinder({ seam, now: () => now });
    const hadTable = Number(h.get("SELECT COUNT(*) AS n FROM item_run").n) > 0;
    const backfill = hadTable ? null : binder.backfill(records);
    out.runTable = hadTable ? "the box's own run table" : `replayed: the box hasn't built its run table yet; ${backfill.rows} runs were made from the job records in the COPY (each run the tracker already linked to an item)`;
    if (repair) {
      const before = runTableHealth(h, now);
      const applied = binder.repair();
      out.repair = { applied, before, after: runTableHealth(h, now) };
    }
    const rowOf = new Map(h.all("SELECT job_id, item_id, project_slug, how FROM item_run").map((r) => [r.job_id, r]));
    const itemProject = new Map(h.all("SELECT l.ref AS job_id, i.project_slug AS project_slug FROM item_link l JOIN item i ON i.id=l.item_id WHERE l.kind='job'").map((r) => [r.job_id, r.project_slug]));
    const recent = records.filter((j) => isDelegateRun(j) && Number(j.createdAt) >= since);
    const byProject = {};
    const how = {};
    let withItem = 0, noProject = 0;
    for (const j of recent) {
      const row = rowOf.get(j.id);
      const slug = j.tracker?.project ?? j.projectKey ?? j.project?.slug ?? row?.project_slug ?? itemProject.get(j.id) ?? null;
      if (!slug) { noProject += 1; continue; }
      const has = !!row?.item_id || !!j.item?.id;
      const p = (byProject[slug] ??= { runs: 0, withItem: 0 });
      p.runs += 1;
      if (has) { p.withItem += 1; withItem += 1; how[row?.how ?? "stamped"] = (how[row?.how ?? "stamped"] ?? 0) + 1; }
    }
    const inProjects = recent.length - noProject;
    out.runs = { records: recent.length, noProject, inProjects, withItem, withoutItem: inProjects - withItem, sharePercent: pct(withItem, inProjects), targetPercent: COVERAGE_TARGET * 100, how,
      byProject: Object.fromEntries(Object.entries(byProject).sort((a, b) => b[1].runs - a[1].runs).map(([s, v]) => [s, { ...v, sharePercent: pct(v.withItem, v.runs) }])) };
    out.runs.meetsTarget = out.runs.sharePercent != null && out.runs.sharePercent >= COVERAGE_TARGET * 100;
    // items the box filed for a run that named none (A1.11), per project per day, against the topic baseline
    const filed = h.all("SELECT project_slug, date(created_at/1000,'unixepoch') AS day, COUNT(*) AS n FROM item WHERE filer_kind='box' AND filer_id='launch' AND created_at>=? GROUP BY project_slug, day", since);
    const worst = {};
    for (const f of filed) if (f.n > (worst[f.project_slug]?.n ?? 0)) worst[f.project_slug] = { day: f.day, n: f.n };
    out.filedForLaunches = { perProjectPerDayBaseline: FILED_PER_DAY_BASELINE, busiestDayByProject: worst, overBaseline: Object.entries(worst).filter(([, v]) => v.n > FILED_PER_DAY_BASELINE).map(([s]) => s) };

    // ---- artifacts: by kind ----
    const book = createArtifactBook({ handle: h, now: () => now, warn: () => {} });
    let artifactNote = "the box's own artifact table";
    if (Number(h.get("SELECT COUNT(*) AS n FROM artifact").n) === 0) {
      // the box hasn't recorded any yet: the one-time 7-day backfill, run in the copy. A session is placed by the store (a run's session, a lead chat enrolled in a request), else by the job records, else not at all
      const sessionProject = new Map(records.map((j) => [j.childSessionID, j.tracker?.project ?? j.projectKey ?? j.project?.slug ?? rowOf.get(j.id)?.project_slug ?? itemProject.get(j.id)]).filter(([s, p]) => s && p));
      const res = await backfillArtifacts({ book, runs: createRunLookup({ handle: h }), listFiles: outbox, loadPages: pages, pageUrl: (s) => `https://box.invalid/pages/${s}/`, now: () => now,
        projectOfSession: async (sessionID) => sessionProject.get(sessionID) ?? null, warn: () => {} });
      artifactNote = `replayed: the box has recorded none yet; the 7-day backfill ran in the COPY (${res.status}; ${res.skipped.noProject} sent files or pages belong to a conversation the stores don't place, which the live registry (the session's folder) would)`;
    }
    const kindRows = h.all("SELECT kind, COUNT(*) AS n FROM artifact GROUP BY kind");
    const kinds = Object.fromEntries(KINDS.map((k) => [k, kindRows.find((r) => r.kind === k)?.n ?? 0]));
    out.artifacts = { source: artifactNote, total: Object.values(kinds).reduce((a, b) => a + b, 0), byKind: kinds,
      bySource: Object.fromEntries(h.all("SELECT source, COUNT(*) AS n FROM artifact GROUP BY source").map((r) => [r.source, r.n])),
      ready: book.readyCounts().total, readyByProject: book.readyCounts().byProject };

    // ---- every project's status, and the feed's Overview of one ----
    backfillEventProjects(h, { now });
    const versions = { box: () => 0, of: () => 0 };
    const reads = createStatusReads({ handle: h, versions, now: () => now, needs: { get: async () => ({ stamp: 1, counts: needs ?? { byProject: {}, total: 0 } }) }, readyCounts: () => book.readyCounts(), projects: async () => names });
    const home = await reads.home();
    out.needs = needs ? { included: true, total: needs.total, byProject: needs.byProject } : { included: false, warning: "Needs-you counts were not asked: a project with a question waiting reads as calmer than it is" };
    out.projects = [];
    for (const p of home.projects) {
      const rule = (await reads.statusOf(p.slug))?.rule ?? [];
      out.projects.push({ slug: p.slug, name: p.name, status: p.status, matched: rule.filter((r) => r.matched).map((r) => r.state), facts: p.facts, sentence: statusSentence(p.facts) });
    }
    out.box = { facts: home.box.facts, sentence: statusSentence(home.box.facts) };

    const wanted = project ?? registry.find((p) => String(p.displayName || p.name || "").toLowerCase() === "envie")?.slug;
    if (!wanted || !names.some((p) => p.slug === wanted)) throw new Error(`no project to show the Overview of: pass --project <slug> (${project ? `${project} isn't in the registry` : "no project is named Envie"})`);
    const scheduled = [];
    if (copies.routines && existsSync(copies.routines)) {
      const paths = new Map(registry.flatMap((p) => (p.paths ?? []).map((path) => [path, p.slug])));
      for (const r of asList(readJson(copies.routines), "routines")) if (r.enabled !== false && paths.has(r.directory)) scheduled.push({ project: paths.get(r.directory), id: r.id, name: r.name, nextAt: r.nextRunAt ?? null });
    }
    const feed = createWorkFeed({ handle: h, versionOf: () => 0, now: () => now, artifacts: book, lastLooked: createMarkReader(h), statusBlock: createStatusBlock(reads),
      liveLine: () => null, scheduled: async () => scheduled, agentModels: async () => models });
    out.overview = { project: wanted, workProject: await feed.project({ project: wanted }),
      notKnownOffline: "the activity line of a running task (it is in the box's memory) is empty here" };
    return out;
  } finally { store.close(); }
}

/** The report as lines for a person. */
export function renderReport(r) {
  const L = [];
  const share = (s) => (s == null ? "n/a" : `${s}%`);
  L.push(`Work-modes coverage on a copy of the live stores · ${r.at} · last ${r.windowDays} days`, `run table: ${r.runTable}`, "");
  L.push(`RUNS WITH AN ITEM: ${share(r.runs.sharePercent)} (${r.runs.withItem} of ${r.runs.inProjects} runs of a project; ${r.runs.noProject} runs belong to no project) · target ${r.runs.targetPercent}% · ${r.runs.meetsTarget ? "meets it" : "BELOW IT"}`);
  L.push(`  by how the item was found: ${JSON.stringify(r.runs.how)}`);
  for (const [slug, v] of Object.entries(r.runs.byProject)) L.push(`  ${slug.padEnd(28)} ${String(v.withItem).padStart(4)} / ${String(v.runs).padEnd(4)} ${share(v.sharePercent)}`);
  if (r.repair) L.push(`  run table repair (on the copy): ${JSON.stringify(r.repair.applied)}`, `    before: ${JSON.stringify(r.repair.before)}`, `    after:  ${JSON.stringify(r.repair.after)}`);
  L.push(`  items filed for launches, busiest day by project (baseline ${r.filedForLaunches.perProjectPerDayBaseline}/day): ${JSON.stringify(r.filedForLaunches.busiestDayByProject)}${r.filedForLaunches.overBaseline.length ? ` · OVER: ${r.filedForLaunches.overBaseline.join(", ")}` : ""}`, "");
  L.push(`ARTIFACTS: ${r.artifacts.total} (${Object.entries(r.artifacts.byKind).map(([k, n]) => `${k} ${n}`).join(", ")}) · Ready ${r.artifacts.ready} · by source ${JSON.stringify(r.artifacts.bySource)}`, `  ${r.artifacts.source}`, "");
  L.push(`PROJECT STATUS (Needs you ${r.needs.included ? `${r.needs.total}` : "NOT INCLUDED"}${r.needs.warning ? ` — ${r.needs.warning}` : ""})`);
  for (const p of r.projects) L.push(`  ${p.slug.padEnd(28)} ${p.status.padEnd(9)} ${p.sentence}`);
  L.push(`  box: ${r.box.sentence}`, "", `WORK:PROJECT of ${r.overview.project} (${r.overview.notKnownOffline})`, JSON.stringify(r.overview.workProject, null, 2));
  return L.join("\n");
}
