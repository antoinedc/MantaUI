// The real-data coverage check (W7, spec A1.11): it works on a COPY and never writes the live stores. The "live" stores here are a real request store and three JSON files in a folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const fingerprint = (dir) => Object.fromEntries(readdirSync(dir).filter((f) => isContent(f, dir)).sort().map((f) => [f, `${statSync(join(dir, f)).size}:${statSync(join(dir, f)).mtimeMs}:${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}`]));

test("the coverage check copies first and leaves every live file byte for byte as it was", async (t) => {
  const { dir, live } = liveFolder();
  const work = mkdtempSync(join(tmpdir(), "coverage-copy-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const before = fingerprint(dir);
  const copies = copyStores({ live, dir: work });
  assert.ok(Object.values(copies).every((p) => p.startsWith(work)), "everything it opens afterwards is in the temp folder");
  await coverageReport({ copies, needs: { byProject: {}, total: 0 }, now: NOW, outbox: async () => [], pages: () => [] });
  assert.deepEqual(fingerprint(dir), before);
});

test("it reports the share of runs with an item, artifact counts by kind, every status and the Overview of Envie", async (t) => {
  const { dir, live } = liveFolder();
  const work = mkdtempSync(join(tmpdir(), "coverage-copy-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const r = await coverageReport({ copies: copyStores({ live, dir: work }), needs: { byProject: { [SLUG]: 1 }, total: 1 }, now: NOW, outbox: async () => [], pages: () => [] });
  // two runs of the project inside the window (the Architect round and the 30-day-old run don't count); one has its item
  assert.equal(r.runs.inProjects, 2);
  assert.equal(r.runs.withItem, 1);
  assert.equal(r.runs.sharePercent, 50);
  assert.equal(r.runs.meetsTarget, false);
  assert.deepEqual(r.runs.byProject[SLUG], { runs: 2, withItem: 1, sharePercent: 50 });
  assert.deepEqual(r.artifacts.byKind, { text: 0, link: 0, file: 0, report: 0 });
  assert.equal(r.projects.length, 1);
  assert.equal(r.projects[0].status, "needs-you", "the question that waits makes it Needs you");
  assert.equal(r.overview.project, SLUG, "Envie is found by its name");
  assert.equal(r.overview.workProject.project, SLUG);
  assert.ok(r.overview.workProject.next.some((n) => n.kind === "scheduled"), "the routine's next run is in Next");
  assert.match(renderReport(r), /RUNS WITH AN ITEM: 50% \(1 of 2 runs of a project; 0 runs belong to no project\)/);
});

test("without the Needs-you counts the report says so, and a project that isn't in the registry is refused", async (t) => {
  const { dir, live } = liveFolder();
  const work = mkdtempSync(join(tmpdir(), "coverage-copy-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const copies = copyStores({ live, dir: work });
  assert.equal((await coverageReport({ copies, needs: null, now: NOW, outbox: async () => [], pages: () => [] })).needs.included, false);
  await assert.rejects(coverageReport({ copies, needs: null, now: NOW, project: "nope", outbox: async () => [], pages: () => [] }), /nope isn't in the registry/);
});

test("a live store that doesn't exist is an error, not an empty report", () => {
  const work = mkdtempSync(join(tmpdir(), "coverage-copy-"));
  try { assert.throws(() => copyStores({ live: { store: join(work, "missing.sqlite") }, dir: join(work, "c") })); } finally { rmSync(work, { recursive: true, force: true }); }
});
