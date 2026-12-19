// A9.2 for the project feed (spec 2026-12-18-work-modes-backend §8): at ten times today's store, each read's p95 is ≤ 10 ms of main-thread time cold and ≤ 1 ms from the
// cache. Measured on a Freestyle VM, not on the shared dev box (WORK_TIMING=1, as for statusTiming.test.mjs); the fixture's own check always runs.
// The store is W3's scale fixture plus the rows only the feed reads: the event kinds it shows (created, state-set, held, your answers) and requests, at the same ten-fold density.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkFeed } from "./feed.mjs";
import { createArtifactBook } from "./artifactBook.mjs";
import { backfillEventProjects } from "./schema.mjs";
import { addFeedRows, buildScaleStore, DAY, projectOfIndex, SCALE_PROJECTS } from "./scaleFixture.mjs";

const NOW = 1_800_000_000_000;
const MEASURE = process.env.WORK_TIMING === "1";
const COLD_MS = 10;
const WARM_MS = 1;
const RUNS = 60;
const ITEMS = 9_000;
const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];

function feedOver(fx, { cold }) {
  let version = 1;
  const feed = createWorkFeed({
    handle: fx.handle, now: () => NOW, versionOf: () => (cold ? version++ : 1),
    lastLooked: (slug) => NOW - (1 + Number(slug.slice(5)) % 7) * 3_600_000,
    artifacts: createArtifactBook({ handle: fx.handle, now: () => NOW }), liveLine: () => null, scheduled: async () => [], agentModels: async () => ({}),
  });
  return feed;
}

test("the fixture holds what it says: the feed's kinds at ten-fold density on top of the status fixture", (t) => {
  const fx = buildScaleStore({ now: NOW });
  t.after(() => fx.close());
  addFeedRows(fx.handle, { now: NOW });
  backfillEventProjects(fx.handle, { now: NOW });
  const count = (sql, ...a) => fx.handle.get(sql, ...a).n;
  assert.equal(count("SELECT COUNT(*) AS n FROM item_event"), 157_000 + 5_000 + 6_000 + 1_500 + 1_100);
  assert.equal(count("SELECT COUNT(*) AS n FROM request"), 2_000);
  assert.ok(count("SELECT COUNT(*) AS n FROM item_event WHERE kind='created' AND at>=?", NOW - 7 * DAY) >= 4_990);
  assert.equal(count("SELECT COUNT(*) AS n FROM item_event WHERE project_slug IS NULL AND kind IN ('shipped','answered','held','created','state-set') AND at>=?", NOW - 7 * DAY), 0, "every event the feed reads has its project");
});

for (const inWindow of [5_000, 20_000]) {
  test(`A9.2 ${inWindow} runs in the 7-day window: work:project, work:activity and work:item are ≤ ${COLD_MS} ms (p95) cold and ≤ ${WARM_MS} ms from the cache`, { skip: !MEASURE && "measured on a Freestyle VM: WORK_TIMING=1" }, async (t) => {
    const fx = buildScaleStore({ now: NOW, runsInWindow: inWindow });
    t.after(() => fx.close());
    addFeedRows(fx.handle, { now: NOW });
    backfillEventProjects(fx.handle, { now: NOW }); // (what the box does at boot for events written without their project: the fixture's rows)
    const reads = {
      "project": (feed, i) => feed.project({ project: projectOfIndex(i) }),
      "activity limit 50": (feed, i) => feed.activity({ project: projectOfIndex(i), limit: 50 }),
      "activity limit 100": (feed, i) => feed.activity({ project: projectOfIndex(i), limit: 100 }),
      "activity since the last look": (feed, i) => feed.activity({ project: projectOfIndex(i), after: NOW - 6 * 3_600_000, limit: 100 }),
      "item": (feed, i) => feed.item({ item: `itm_${(i * SCALE_PROJECTS + 3) % ITEMS + 1}` }),
    };
    const over = [];
    for (const [name, read] of Object.entries(reads)) {
      const coldFeed = feedOver(fx, { cold: true });
      await read(coldFeed, 0); // (the first read opens statements and warms the page cache: not counted)
      const cold = [];
      for (let i = 1; i <= RUNS; i++) {
        const t0 = process.hrtime.bigint();
        await read(coldFeed, i);
        cold.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      const warmFeed = feedOver(fx, { cold: false });
      await read(warmFeed, 1);
      const warm = [];
      for (let i = 0; i < 200; i++) {
        const t0 = process.hrtime.bigint();
        await read(warmFeed, 1);
        warm.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      console.log(`[A9.2 feed] ${inWindow} in window · ${name}: cold p95 ${p95(cold).toFixed(2)} ms (median ${[...cold].sort((a, b) => a - b)[RUNS >> 1].toFixed(2)}, max ${Math.max(...cold).toFixed(2)}) · cached p95 ${p95(warm).toFixed(3)} ms`);
      if (p95(cold) > COLD_MS) over.push(`${name} cold p95 ${p95(cold).toFixed(2)} ms > ${COLD_MS} ms`);
      if (p95(warm) > WARM_MS) over.push(`${name} cached p95 ${p95(warm).toFixed(3)} ms > ${WARM_MS} ms`);
    }
    assert.deepEqual(over, []); // (every read is measured and printed first, so one slow read doesn't hide the others)
  });
}
