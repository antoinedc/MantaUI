// A9.1 for the project feed: every statement it runs answers from an index and is bounded; a scan of a busy table fails the build.
// The list is the feed's own (`SQL` and every shape of the activity merge), so a statement added there is planned here without anyone remembering to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { feedFixture } from "./feedFixture.mjs";
import { SQL, SOURCES, activityStatements } from "./feedSql.mjs";
import { planOf, planProblems } from "./queryPlan.mjs";

// Every table a feed statement reads that grows with history (or with the number of items); none may be read whole.
const BUSY = ["item_event", "item_run", "artifact", "request", "item", "dispatch", "item_label", "item_link", "label", "tracker_wait", "tracker_limit"];
const all = () => ({ ...SQL, ...activityStatements() });
const withStore = (fn) => { const w = feedFixture(); try { return fn(w.h); } finally { w.close(); } };

test("A9.1 no feed statement scans a table: each starts from an index", () => withStore((h) => {
  assert.deepEqual(planProblems(h, all(), { forbid: BUSY }), []);
}));

test("A9.1 the feed statements start from the indexes the design names", () => withStore((h) => {
  const plan = (name) => planOf(h, all()[name]).join(" | ");
  assert.match(plan("liveRuns"), /SEARCH r USING INDEX item_run_live \(project_slug=\? AND status=\?\)/);
  assert.match(plan("waitingDispatches"), /SEARCH d USING INDEX dispatch_state \(state=\?\)/);
  assert.equal(all().openItems, undefined, "no read of a project's open items is left: Next never lists them");
  // the feed's event kinds: a range of (project, kind, at) of the project's own events, never another project's and never the busy kinds
  for (const name of ["shippedCount", "shippedNames", "decisionsCount", "decisionsNames"]) assert.match(plan(name), /SEARCH e USING (COVERING )?INDEX item_event_feed \(project_slug=\? AND kind=\? AND at>\? AND at<\?\)/, name);
  for (const name of ["checksCount", "checksNames", "failedCount", "failedNames", "failedThenPassedCount", "failedRetriedCount"]) assert.match(plan(name), /item_run_ended \(project_slug=\? AND ended_at>\? AND ended_at<\?\)/, name);
  for (const name of ["failedThenPassedCount", "failedRetriedCount"]) assert.match(plan(name), /SEARCH n (EXISTS )?USING (COVERING )?INDEX item_run_item \(item_id=\? AND created_at>\?\)/, name);
  assert.match(plan("itemRuns"), /item_run_item \(item_id=\?\)/);
  assert.match(plan("itemEvents"), /item_event_item \(item_id=\?\)/);
  assert.match(plan("itemByNumber"), /item_project \(project_slug=\?\)/);
  assert.match(plan("itemRequest"), /SEARCH l USING (COVERING )?INDEX sqlite_autoindex_item_link_\d \(item_id=\? AND kind=\?\)/);
}));

test("A9.1 every page of every source is an index range already in order: no sort, and the count is the same range", () => withStore((h) => {
  const want = { runStarted: "item_run_started", runEnded: "item_run_ended", artifact: "artifact_project", request: "request_project" };
  for (const s of SOURCES) {
    for (const [shape, sql] of Object.entries(activityStatements()).filter(([k]) => k.startsWith(`${s.name}:`))) {
      const plan = planOf(h, sql).join(" | ");
      const index = want[s.name] ?? "item_event_feed";
      assert.match(plan, new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index} `), shape);
      if (!shape.endsWith(":count")) assert.doesNotMatch(plan, /TEMP B-TREE/, `${shape} sorts: ${plan}`);
    }
  }
}));

test("A9.1 the only sorts are over the live runs, one item's own labels and request links, and the distinct tasks of one project in one window: all small by design", () => withStore((h) => {
  const sorting = Object.keys(all()).filter((name) => planOf(h, all()[name]).some((d) => /TEMP B-TREE/.test(d)) && !name.endsWith(":count"));
  assert.deepEqual(sorting.sort(), ["checksItems", "decisionsItems", "failedItems", "itemRequest", "liveRuns", "openLabelOf", "shippedItems"]);
}));
