// A9.1: every statement the artifact record runs answers from an index, bounded. A table scan fails the build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "./artifactFixture.mjs";
import { STATEMENTS, BOUNDED_SCANS, pageSql } from "./artifactBook.mjs";
import { RUN_STATEMENTS } from "./runLookup.mjs";
import { PAGE_CHANGE_STATEMENTS } from "./pageChanges.mjs";

const planOf = (fx, sql) => {
  const args = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 1);
  if (sql.includes("json_each(?)")) args[args.length - 1] = "[]";
  return fx.handle.all(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail);
};
const tablesOf = (fx) => new Set(fx.handle.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name));

function scans(plan, tables) {
  return plan.map((d) => /^SCAN (\w+)/.exec(d)).filter((m) => m && tables.has(m[1])).map((m) => m[0]);
}

test("A9.1 no artifact statement scans a table; the one allowed scan is a scan of its named partial index", () => {
  const fx = openFixture();
  try {
    const tables = tablesOf(fx);
    const bad = [];
    for (const [name, sql] of Object.entries(STATEMENTS)) {
      const plan = planOf(fx, sql);
      const hits = scans(plan, tables);
      if (BOUNDED_SCANS[name]) {
        if (!plan.some((d) => d.startsWith(`SCAN artifact USING INDEX ${BOUNDED_SCANS[name]}`) || d.startsWith(`SCAN artifact USING COVERING INDEX ${BOUNDED_SCANS[name]}`))) bad.push(`${name}: expected a scan of only ${BOUNDED_SCANS[name]}, got ${plan.join(" | ")}`);
      } else if (hits.length) bad.push(`${name}: ${plan.join(" | ")}`);
    }
    assert.deepEqual(bad, []);
  } finally { fx.close(); }
});

test("A9.1 every statement of the page changes is a key lookup", () => {
  const fx = openFixture();
  try {
    const tables = tablesOf(fx);
    const bad = Object.entries(PAGE_CHANGE_STATEMENTS).map(([name, sql]) => [name, planOf(fx, sql)]).filter(([, plan]) => scans(plan, tables).length);
    assert.deepEqual(bad, []);
  } finally { fx.close(); }
});

test("A9.1 every shape of the list page is an index range in order, with no table scan and no sort", () => {
  const fx = openFixture();
  try {
    const tables = tablesOf(fx);
    const bad = [];
    for (const project of [true, false]) for (const kinds of [0, 1, 2, 3, 4]) for (const cursor of [true, false]) for (const older of [true, false]) {
      const sql = pageSql({ project, kinds, cursor, older });
      const plan = planOf(fx, sql);
      const want = project ? "artifact_project" : "artifact_time";
      if (scans(plan, tables).length || plan.some((d) => /TEMP B-TREE/.test(d)) || !plan.some((d) => d.startsWith(`SEARCH artifact USING INDEX ${want} `))) {
        bad.push(`${JSON.stringify({ project, kinds, cursor, older })}: ${plan.join(" | ")}`);
      }
    }
    assert.deepEqual(bad, []);
  } finally { fx.close(); }
});

test("A9.1 the Ready lists read the partial index, the chip counts the narrow one, the cheap lookups their keys", () => {
  const fx = openFixture();
  try {
    assert.match(planOf(fx, STATEMENTS.readyOfProject).join(" | "), /SEARCH artifact USING INDEX artifact_ready \(project_slug=\?\)/);
    assert.doesNotMatch(planOf(fx, STATEMENTS.readyOfProject).join(" | "), /TEMP B-TREE/);
    assert.match(planOf(fx, STATEMENTS.chipCounts).join(" | "), /SEARCH artifact USING (COVERING )?INDEX artifact_chips \(project_slug=\?\)/);
    assert.match(planOf(fx, STATEMENTS.bySourceKey).join(" | "), /SEARCH artifact USING INDEX sqlite_autoindex_artifact_\d \(source_key=\?\)/);
    assert.match(planOf(fx, STATEMENTS.newerVersion).join(" | "), /artifact_version/);
    assert.match(planOf(fx, STATEMENTS.projectSlugs).join(" | "), /SEARCH artifact USING COVERING INDEX/);
    // a routine run's pages: the project's time range, no scan and no sort
    assert.match(planOf(fx, STATEMENTS.pagesOfRun).join(" | "), /SEARCH artifact USING INDEX artifact_project \(project_slug=\? AND created_at>\? AND created_at<\?\)/);
    assert.doesNotMatch(planOf(fx, STATEMENTS.pagesOfRun).join(" | "), /TEMP B-TREE/);
    // the PR catch-up's "which runs already have a PR artifact": one time range of artifact_time, newest first, no sort
    assert.match(planOf(fx, STATEMENTS.jobsOfSourceSince).join(" | "), /SEARCH artifact USING INDEX artifact_time \(created_at>\?\)/);
    assert.doesNotMatch(planOf(fx, STATEMENTS.jobsOfSourceSince).join(" | "), /TEMP B-TREE/);
  } finally { fx.close(); }
});

test("A9.1 the producer lookups, with and without the run table, answer by key", () => {
  const fx = openFixture();
  try {
    // (the run table W1 adds, with its session index, exists when the store opens)
    const tables = tablesOf(fx);
    const bad = [];
    for (const [name, sql] of Object.entries(RUN_STATEMENTS)) {
      if (name === "hasRunTable") continue; // reads the schema once per process
      const hits = scans(planOf(fx, sql), tables);
      if (hits.length) bad.push(`${name}: ${planOf(fx, sql).join(" | ")}`);
    }
    assert.deepEqual(bad, []);
  } finally { fx.close(); }
});

test("A9.3 the artifact reads never import the job store, the routines store or the opencode database", async () => {
  const { readFileSync } = await import("node:fs");
  for (const f of ["artifactBook.mjs", "runLookup.mjs", "artifactRpc.mjs", "artifactSchema.mjs", "pageChanges.mjs", "deliver.mjs", "pullArtifacts.mjs"]) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
    const imports = [...src.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]);
    assert.deepEqual(imports.filter((m) => /delegate|routines|opencodeDb|dbTasks|jsonStore/.test(m)), [], `${f} imports`);
  }
});
