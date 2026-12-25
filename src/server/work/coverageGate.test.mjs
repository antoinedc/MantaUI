// The real-data coverage check (W7, spec A1.11): it works on a COPY and never writes the live stores. The "live" stores here are a real request store and three JSON files in a folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openFixture } from "./artifactFixture.mjs";
import { copyStores, coverageReport, renderReport } from "./coverageGate.mjs";

const NOW = 1_800_000_000_000;
const SLUG = "envie-aaaaaaaaaa";

/** The live stores: an item with one linked run, and job records (two runs of the project, one an Architect round). */
function liveFolder() {
  const fx = openFixture({ now: () => NOW });
  const item = fx.addItem({ project: SLUG, number: 7 });
  fx.linkJob(item, "job_linked");
  fx.store.close();
  const job = (id, over = {}) => ({ id, origin: "delegate", completionOwner: "manta", projectKey: SLUG, status: "done", agent: "agent-dev", title: id, createdAt: NOW - 3_600_000, ...over });
  writeFileSync(join(fx.dir, "delegate-jobs.json"), JSON.stringify({ jobs: [job("job_linked"), job("job_loose"), job("job_arch", { architect: true }), job("job_old", { createdAt: NOW - 30 * 86_400_000 })] }));
  writeFileSync(join(fx.dir, "projects.json"), JSON.stringify({ projects: [{ slug: SLUG, displayName: "Envie", paths: ["/p/envie"] }] }));
  writeFileSync(join(fx.dir, "routines.json"), JSON.stringify({ routines: [{ id: "r1", name: "Daily", directory: "/p/envie", enabled: true, nextRunAt: NOW + 3_600_000 }] }));
  return { dir: fx.dir, live: { store: join(fx.dir, "state.sqlite"), jobs: join(fx.dir, "delegate-jobs.json"), projects: join(fx.dir, "projects.json"), routines: join(fx.dir, "routines.json") } };
}
// (SQLite's own `-shm` is the readers' shared index of a WAL store, not data, and an empty `-wal` is how a closed WAL store opens: neither is the store's content)
const isContent = (name, dir) => !name.endsWith("-shm") && !(name.endsWith("-wal") && statSync(join(dir, name)).size === 0);
/** The live folder and an empty folder for the copies; both are removed after the test. */
function world(t) {
  const { dir, live } = liveFolder();
  const work = mkdtempSync(join(tmpdir(), "coverage-copy-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  return { dir, live, work };
}
const fingerprint = (dir) => Object.fromEntries(readdirSync(dir).filter((f) => isContent(f, dir)).sort().map((f) => [f, `${statSync(join(dir, f)).size}:${statSync(join(dir, f)).mtimeMs}:${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}`]));

test("the coverage check copies first and leaves every live file byte for byte as it was", async (t) => {
  const { dir, live, work } = world(t);
  const before = fingerprint(dir);
  const copies = copyStores({ live, dir: work });
  assert.ok(Object.values(copies).every((p) => p.startsWith(work)), "everything it opens afterwards is in the temp folder");
  await coverageReport({ copies, needs: { byProject: {}, total: 0 }, now: NOW, outbox: async () => [], pages: () => [] });
  assert.deepEqual(fingerprint(dir), before);
});

test("it reports the share of runs with an item, artifact counts by kind, every status and the Overview of Envie", async (t) => {
  const { dir, live, work } = world(t);
  const r = await coverageReport({ copies: copyStores({ live, dir: work }), needs: { byProject: { [SLUG]: 1 }, total: 1 }, now: NOW, outbox: async () => [], pages: () => [] });
  // two runs of the project inside the window (the Architect round and the 30-day-old run don't count); one has its item
  assert.equal(r.runs.inProjects, 2);
  assert.equal(r.runs.withItem, 1);
  assert.equal(r.runs.sharePercent, 50);
  assert.equal(r.runs.meetsTarget, false);
  assert.deepEqual(r.runs.byProject[SLUG], { runs: 2, withItem: 1, sharePercent: 50 });
  assert.deepEqual(r.artifacts.byKind, { text: 0, link: 0, file: 0, report: 0, page: 0 });
  assert.equal(r.projects.length, 1);
  assert.equal(r.projects[0].status, "needs-you", "the question that waits makes it Needs you");
  assert.equal(r.overview.project, SLUG, "Envie is found by its name");
  assert.equal(r.overview.workProject.project, SLUG);
  // the fixture's item was filed by the box and has no record of what its task left
  assert.deepEqual([r.finishedTasks.close, r.finishedTasks.stayOpen, r.finishedTasks.closedUnlanded], [[], { unknown: 1 }, []]);
  assert.match(renderReport(r), /ITEMS FILED FOR A TASK: 0 would close, 1 stay open \(unknown 1\)/);
  assert.ok(r.overview.workProject.next.some((n) => n.kind === "scheduled"), "the routine's next run is in Next");
  assert.match(renderReport(r), /RUNS WITH AN ITEM: 50% \(1 of 2 runs of a project; 0 runs belong to no project\)/);
});

test("the dry run lists a finished task's item that would close, and counts why the others stay open, writing nothing to it", async (t) => {
  const { live, work } = world(t);
  const db = new DatabaseSync(live.store);
  db.exec("PRAGMA foreign_keys=OFF");
  for (const [n, status] of [[20, "done"], [21, "failed"]]) {
    db.prepare("INSERT INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES (?,?,?,?,'w','box','launch','open','{}',?,?,?)").run(`itm_${n}`, SLUG, n, `Task ${n}`, `k${n}`, NOW, NOW);
    db.prepare("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,ended_at) VALUES (?,?,?,'task','filed','t',?,?,?)").run(`job_${n}`, `itm_${n}`, SLUG, status, NOW - 10, NOW - 5);
    db.prepare("INSERT INTO evidence(id,request_id,request_revision,source_key,input_hash,kind,recorded_at,data) VALUES (?,'req',1,?,'h','work-ended',?,'{}')").run(`ev_${n}`, `work-ended:job_${n}`, NOW);
  }
  db.close();
  const copies = copyStores({ live, dir: work });
  const r = await coverageReport({ copies, needs: null, now: NOW, outbox: async () => [], pages: () => [] });
  assert.deepEqual(r.finishedTasks.close.map((c) => [c.number, c.why]), [[20, "the task finished; nothing to merge"]]);
  assert.deepEqual(r.finishedTasks.stayOpen, { unknown: 1, "failed or stopped": 1 });
  const after = new DatabaseSync(copies.store, { readOnly: true });
  assert.equal(after.prepare("SELECT state_category AS s FROM item WHERE id='itm_20'").get().s, "open");
  after.close();
});

test("without the Needs-you counts the report says so, and a project that isn't in the registry is refused", async (t) => {
  const { dir, live, work } = world(t);
  const copies = copyStores({ live, dir: work });
  assert.equal((await coverageReport({ copies, needs: null, now: NOW, outbox: async () => [], pages: () => [] })).needs.included, false);
  await assert.rejects(coverageReport({ copies, needs: null, now: NOW, project: "nope", outbox: async () => [], pages: () => [] }), /nope isn't in the registry/);
});

test("a live store that doesn't exist is an error, not an empty report", () => {
  const work = mkdtempSync(join(tmpdir(), "coverage-copy-"));
  try { assert.throws(() => copyStores({ live: { store: join(work, "missing.sqlite") }, dir: join(work, "c") })); } finally { rmSync(work, { recursive: true, force: true }); }
});
