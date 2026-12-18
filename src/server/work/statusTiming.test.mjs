// A9.2 (spec 2026-12-18-work-modes-backend §8): at ten times today's store, each status read's p95 is ≤ 10 ms of main-thread time cold and ≤ 1 ms from the cache.
// The spec has it measured on a Freestyle VM, not on the shared dev box, so the measuring tests run only with WORK_TIMING=1 (`WORK_TIMING=1 node --test …`);
// the fixture's own check always runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStatusReads } from "./statusReads.mjs";
import { createWorkVersions } from "./versions.mjs";
import { buildScaleStore, DAY, projectOfIndex, SCALE_PROJECTS } from "./scaleFixture.mjs";
import { STATEMENTS as ARTIFACT_STATEMENTS } from "./artifactBook.mjs";

const NOW = 1_800_000_000_000;
const MEASURE = process.env.WORK_TIMING === "1";
const COLD_MS = 10;
const WARM_MS = 1;
const RUNS = 40;

const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];
const projects = Array.from({ length: SCALE_PROJECTS }, (_, i) => ({ slug: projectOfIndex(i), name: `Project ${i}` }));

function readsOver(fx) {
  const versions = createWorkVersions({ publish: () => {}, now: () => NOW });
  let stamp = 1;
  const reads = createStatusReads({
    handle: fx.handle, versions, now: () => NOW,
    needs: { get: async () => ({ stamp, counts: { byProject: { "proj-3": 2 }, total: 2 } }) },
    // the artifact record's own Ready count is part of the cost of a cold read: it is run on the real 10k-row table here, in the timing, not stubbed
    readyCounts: () => { const byProject = {}; let total = 0; for (const r of fx.handle.all(ARTIFACT_STATEMENTS.readyCounts)) { byProject[r.project_slug] = r.n; total += r.n; } return { byProject, total }; },
    projects: async () => projects,
  });
  return { reads, versions, coldKey: () => { stamp += 1; } };
}

for (const inWindow of [5_000, 20_000]) {
  test(`the fixture holds what it says: ${inWindow} runs ended in the last 7 days of 50k, 157k events, 9k items`, (t) => {
    const fx = buildScaleStore({ now: NOW, runsInWindow: inWindow });
    t.after(() => fx.close());
    const count = (sql, ...a) => fx.handle.get(sql, ...a).n;
    assert.equal(count("SELECT COUNT(*) AS n FROM item_run"), 50_000);
    assert.ok(Math.abs(count("SELECT COUNT(*) AS n FROM item_run WHERE ended_at>=?", NOW - 7 * DAY) - inWindow) <= 40, "(the first 30 runs are in flight)");
    assert.equal(count("SELECT COUNT(*) AS n FROM item_event"), 157_000);
    assert.equal(count("SELECT COUNT(*) AS n FROM item"), 9_000);
    assert.equal(count("SELECT COUNT(*) AS n FROM artifact"), 10_000);
    assert.ok(count("SELECT COUNT(*) AS n FROM dispatch WHERE state='waiting'") >= 600);
  });

  test(`A9.2 ${inWindow} runs in the 7-day window: work:home and work:counts are ≤ ${COLD_MS} ms (p95) cold and ≤ ${WARM_MS} ms from the cache`, { skip: !MEASURE && "measured on a Freestyle VM: WORK_TIMING=1" }, async (t) => {
    const fx = buildScaleStore({ now: NOW, runsInWindow: inWindow });
    t.after(() => fx.close());
    const { reads, versions, coldKey } = readsOver(fx);
    const first = await reads.home(); // (the first read opens statements and warms the page cache: not counted)
    assert.equal(first.projects.length, SCALE_PROJECTS);
    for (const [name, read] of [["home", () => reads.home()], ["counts", () => reads.counts()]]) {
      const cold = [];
      for (let i = 0; i < RUNS; i++) {
        versions.touch([projectOfIndex(i)]);
        coldKey();
        const t0 = process.hrtime.bigint();
        await read();
        cold.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      const warm = [];
      await read();
      for (let i = 0; i < 200; i++) {
        const t0 = process.hrtime.bigint();
        await read();
        warm.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      console.log(`[A9.2] ${inWindow} in window · ${name}: cold p95 ${p95(cold).toFixed(2)} ms (median ${p95(cold.slice(0, 20)).toFixed(2)}, max ${Math.max(...cold).toFixed(2)}) · cached p95 ${p95(warm).toFixed(3)} ms`);
      assert.ok(p95(cold) <= COLD_MS, `${name} cold p95 ${p95(cold).toFixed(2)} ms > ${COLD_MS} ms`);
      assert.ok(p95(warm) <= WARM_MS, `${name} cached p95 ${p95(warm).toFixed(3)} ms > ${WARM_MS} ms`);
    }
  });
}
