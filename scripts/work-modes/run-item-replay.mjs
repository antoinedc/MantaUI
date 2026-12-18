#!/usr/bin/env node
// Replay of the run → item rules (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §1.2) over a READ-ONLY copy of the box's records:
// which share of the runs of a project would get an item, by which rule, and how many items the box would file per project per day.
// Nothing is written: the request store is opened read-only and the job records are only read.
//
//   node scripts/work-modes/run-item-replay.mjs <request-store-copy.sqlite> <delegate-jobs.json> [--days 7] [--json]
//
// What it can't know offline (and says so): the project of a run with no recorded project (it uses the project of the run's linked item, then of
// another run in the same folder), the branch checked out in a folder (it uses the branch of the earlier run whose worktree that folder is), and
// whether an item was closed meanwhile (items the replay files stay open for the whole window; items that exist keep their real state).
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith("--") && !/^\d+$/.test(a));
const days = Number(args[args.indexOf("--days") + 1]) || 7;
if (files.length < 2) {
  console.error("usage: run-item-replay.mjs <request-store-copy.sqlite> <delegate-jobs.json> [--days 7] [--json]");
  process.exit(2);
}
const db = new DatabaseSync(files[0], { readOnly: true });
const parsed = JSON.parse(readFileSync(files[1], "utf-8"));
const all = Array.isArray(parsed) ? parsed : parsed.jobs ?? [];
const normalise = (text) => String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

const newest = Math.max(...all.map((j) => Number(j.createdAt) || 0));
const since = newest - days * 86_400_000;
const records = all
  .filter((j) => j?.origin === "delegate" && (j.completionOwner ?? "manta") === "manta" && !j.architect && Number(j.createdAt) >= since)
  .sort((a, b) => a.createdAt - b.createdAt);

// the real facts the rules read
const items = db.prepare("SELECT id, project_slug, number, state_category, dedupe_key FROM item").all();
const itemById = new Map(items.map((i) => [i.id, i]));
const itemByNumber = new Map(items.map((i) => [`${i.project_slug}#${i.number}`, i]));
const openByKey = new Map(items.filter((i) => ["open", "active"].includes(i.state_category)).map((i) => [`${i.project_slug}\0${i.dedupe_key}`, i]));
const dispatchItem = new Map(db.prepare("SELECT job_id, item_id FROM dispatch").all().map((r) => [r.job_id, r.item_id]));
const linkItem = new Map(db.prepare("SELECT ref, item_id FROM item_link WHERE kind='job'").all().map((r) => [r.ref, r.item_id]));
const evidenceJob = db.prepare("SELECT o.job_id AS job FROM evidence ev JOIN attempt a ON a.id=ev.attempt_id JOIN operation o ON o.id=a.operation_id WHERE ev.id=? AND ev.kind='code-version'");

const folderProject = new Map();
const knownProject = (j) => j.tracker?.project ?? j.projectKey ?? j.project?.slug ?? null;
for (const j of all) {
  const p = knownProject(j) ?? itemById.get(linkItem.get(j.id) ?? dispatchItem.get(j.id))?.project_slug ?? null;
  if (p && j.parentDirectory && !folderProject.has(j.parentDirectory)) folderProject.set(j.parentDirectory, p);
}
const projectOf = (j) => knownProject(j) ?? itemById.get(linkItem.get(j.id) ?? dispatchItem.get(j.id))?.project_slug ?? folderProject.get(j.parentDirectory) ?? null;

const itemOfJob = new Map(); // job id → item key (a real id or a simulated one)
const itemOfBranch = new Map(); // `${project}\0${branch}` → item key
const folderBranch = new Map(); // a worktree folder → its branch
const filed = new Map(); // `${project}\0${key}` → simulated item
const out = { runs: records.length, noProject: 0, how: {}, filedItems: [], perProjectDay: {} };
const count = (how) => { out.how[how] = (out.how[how] ?? 0) + 1; };

for (const j of records) {
  const project = projectOf(j);
  if (!project) { out.noProject += 1; continue; }
  let item = null;
  let how = null;
  const real = dispatchItem.get(j.id) ?? null;
  if (real) { item = real; how = "dispatch"; }
  if (!item && j.itemRef?.item) {
    const row = itemByNumber.get(`${project}#${String(j.itemRef.item).replace(/^#/, "")}`) ?? itemById.get(j.itemRef.item);
    if (row?.project_slug === project) { item = row.id; how = "named"; }
  }
  if (!item && !j.routine) {
    const prior = j.continues ? itemOfJob.get(j.continues) ?? linkItem.get(j.continues) ?? dispatchItem.get(j.continues) : null;
    if (prior) { item = prior; how = "continues"; }
    for (const evidence of j.requestTracking?.inputEvidenceIds ?? []) {
      if (item) break;
      const job = evidenceJob.get(evidence)?.job;
      const versioned = job ? itemOfJob.get(job) ?? linkItem.get(job) ?? dispatchItem.get(job) : null;
      if (versioned) { item = versioned; how = "code-version"; }
    }
    const branch = !item && j.parentDirectory ? folderBranch.get(j.parentDirectory) : null;
    if (branch && itemOfBranch.get(`${project}\0${branch}`)) { item = itemOfBranch.get(`${project}\0${branch}`); how = "branch"; }
  }
  if (!item) {
    const title = String(j.title || j.name || "Untitled task").replace(/\s+/g, " ").trim().slice(0, 120);
    // only a title the launch gave dedupes (a first sentence of the prompt or a name slug names nothing)
    const key = j.routine ? `routine:${j.routine.routineId}` : j.titleSource === "given" ? `run:${normalise(title)}`.slice(0, 200) : `run:${j.id}`;
    const existing = openByKey.get(`${project}\0${key}`) ?? filed.get(`${project}\0${key}`);
    if (existing) { item = existing.id ?? existing; how = "dedupe"; }
    else {
      const created = `sim:${filed.size + 1}`;
      filed.set(`${project}\0${key}`, created);
      item = created;
      how = "filed";
      out.filedItems.push({ project, day: day(j.createdAt), title });
      const cell = `${project} ${day(j.createdAt)}`;
      out.perProjectDay[cell] = (out.perProjectDay[cell] ?? 0) + 1;
    }
  }
  count(how);
  itemOfJob.set(j.id, item);
  if (j.branch) itemOfBranch.set(`${project}\0${j.branch}`, item);
  for (const f of [j.worktree, j.executionDirectory]) if (f && j.branch) folderBranch.set(f, j.branch);
}

const withProject = records.length - out.noProject;
const withItem = Object.values(out.how).reduce((n, v) => n + v, 0);
const fromExisting = (out.how.dispatch ?? 0) + (out.how.named ?? 0) + (out.how.continues ?? 0) + (out.how["code-version"] ?? 0) + (out.how.branch ?? 0);
const cells = Object.entries(out.perProjectDay);
const projects = [...new Set(cells.map(([c]) => c.split(" ")[0]))];
const result = {
  windowDays: days, runs: records.length, runsOfAProject: withProject, noProject: out.noProject,
  gotAnItem: withItem, shareWithItem: withProject ? withItem / withProject : null,
  byRule: out.how, inheritedOrExisting: fromExisting, shareWithoutFiling: withProject ? (withProject - (out.how.filed ?? 0)) / withProject : null,
  filedItems: out.filedItems.length,
  filedPerProjectPerDay: Object.fromEntries(projects.map((p) => {
    const mine = cells.filter(([c]) => c.startsWith(`${p} `)).map(([, n]) => n);
    return [p, { days: mine.length, max: Math.max(...mine), mean: Number((mine.reduce((a, b) => a + b, 0) / days).toFixed(2)), total: mine.reduce((a, b) => a + b, 0) }];
  })),
  filedPerProjectDay: out.perProjectDay,
};
console.log(JSON.stringify(result, null, 2));
