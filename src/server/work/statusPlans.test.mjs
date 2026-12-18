// Load rule (spec 2026-12-18-work-modes-backend §0.3, §9, A9.1 and A9.3): every statement the status reads and the "last looked" mark issue is answered from an
// index and is bounded, and nothing here reaches a JSON store or the opencode database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { SQL } from "./statusReads.mjs";
import { SQL as MARK_SQL, TOPICS_SQL } from "./projectMark.mjs";
import { planOf, planProblems } from "./queryPlan.mjs";
import { statusWorld } from "./statusWorld.mjs";

const BUSY = ["item_run", "item_event", "item", "item_link", "dispatch", "item_label", "artifact"];
// the live runs: a partial index that holds only the runs in flight (at most the box's job cap and its queue)
const LIVE_INDEX = ["item_run_live"];

test("A9.1 no statement of the status reads or the mark scans a busy table", (t) => {
  const h = statusWorld(t).store.trackerHandle();
  assert.deepEqual(planProblems(h, { ...SQL, ...MARK_SQL }, { forbid: BUSY, allowScan: LIVE_INDEX }), []);
});

test("A9.1 each status statement starts from the index the spec names for it", (t) => {
  const h = statusWorld(t).store.trackerHandle();
  const uses = (name, index) => assert.ok(planOf(h, SQL[name]).some((step) => step.includes(index)), `${name} should use ${index}: ${planOf(h, SQL[name]).join(" | ")}`);
  uses("live", "item_run_live");
  uses("failed", "item_run_strip");
  uses("failed", "item_run_item"); // "a newer run on the item"
  uses("strip", "COVERING INDEX item_run_strip"); // the 24-hour range is read from the index alone
  uses("doneSince", "COVERING INDEX item_run_done"); // one COUNT per project, from the index alone
  uses("launchable", "dispatch_state");
  uses("nextUp", "item_project");
  assert.match(planOf(h, SQL.nextUp).join(" | "), /SEARCH item USING INDEX item_project \(project_slug=\? AND state_category=\?\)/);
  assert.match(planOf(h, MARK_SQL.markOf).join(" | "), /SEARCH project_mark USING (COVERING )?INDEX sqlite_autoindex_project_mark_1 \(project_slug=\?\)/);
});

test("A9.1 no status statement scans a table at all (the one SCAN is the project list handed in as JSON)", (t) => {
  const h = statusWorld(t).store.trackerHandle();
  const scans = [];
  for (const [name, sql] of Object.entries(SQL)) for (const step of planOf(h, sql)) if (/^SCAN /.test(step) && !step.includes("item_run_live")) scans.push(`${name}: ${step.split(" ").slice(0, 2).join(" ")}`);
  assert.deepEqual(scans, ["doneSince: SCAN p"]);
  for (const name of ["limits", "waits"]) assert.match(planOf(h, SQL[name]).join(" | "), /dispatch_state \(state=\?\)/, name);
});

test("A9.1 every statement is bounded: a LIMIT, a time window, a key, or the rows of waiting tasks", () => {
  for (const name of ["failed", "nextUp"]) assert.match(SQL[name].replace(/\s+/g, " "), /LIMIT \d+/, name);
  assert.match(SQL.strip, /ended_at>=\?/);
  assert.match(SQL.doneSince, /ended_at >/);
  assert.match(SQL.strip, /GROUP BY project_slug, hour, status/, "counted in SQL, not read run by run");
  assert.match(SQL.failed, /ended_at>=\?/);
});

test("the topics store is read once, at boot, by one narrow statement", () => {
  assert.match(TOPICS_SQL, /FROM project_thread/);
});

const FILES = ["statusReads.mjs", "statusRule.mjs", "statusRpc.mjs", "projectMark.mjs", "needsCounts.mjs", "versions.mjs"];

test("A9.3 no status read opens the job store, the routines store or the opencode database", () => {
  const here = new URL(".", import.meta.url);
  const bad = [];
  for (const f of FILES) {
    const src = readFileSync(new URL(f, here), "utf8");
    for (const m of src.matchAll(/from\s+"([^"]+)"/g)) if (/delegate|routines|opencode|jobStore|jobRetention|dbTasks|\.json/.test(m[1])) bad.push(`${f} imports ${m[1]}`);
    for (const m of src.matchAll(/delegate-jobs|routines\.json|opencode\.db|readFile|readJson|loadRecords/g)) bad.push(`${f} mentions ${m[0]}`);
  }
  assert.deepEqual(bad, []);
  assert.ok(readdirSync(here).includes("statusReads.mjs"));
});

test("A9.3 the reads work with nothing but the request store: the registry list, the Needs-you counts and the ready counts are the only other inputs", async (t) => {
  const w = statusWorld(t);
  await w.run();
  const calls = [];
  const { createStatusReads } = await import("./statusReads.mjs");
  const reads = createStatusReads({
    handle: w.store.trackerHandle(), versions: w.versions, now: () => w.now,
    needs: { get: async () => { calls.push("needs"); return { stamp: 1, counts: { byProject: {}, total: 0 } }; } },
    readyCounts: () => { calls.push("ready"); return { byProject: {}, total: 0 }; },
    projects: async () => { calls.push("projects"); return w.projectList; },
  });
  await reads.home();
  assert.deepEqual(calls.sort(), ["needs", "projects", "ready"]);
});
