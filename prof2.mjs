import { buildScaleStore, projectOfIndex, DAY } from "/work/src/server/work/scaleFixture.mjs";
import { addFeedRows } from "/work/src/server/work/feedTiming.test.mjs";
import { backfillEventProjects } from "/work/src/server/work/schema.mjs";
import { SOURCES, pageSql, countSql } from "/work/src/server/work/feedSql.mjs";
const NOW = 1_800_000_000_000;
const fx = buildScaleStore({ now: NOW, runsInWindow: 20000 });
addFeedRows(fx.handle); backfillEventProjects(fx.handle, { now: NOW });
const h = fx.handle;
const tot = {};
for (let round = 0; round < 3; round++) for (let i = 0; i < 37; i++) for (const s of SOURCES) {
  const t = performance.now();
  h.all(pageSql(s, "none"), ...s.params(projectOfIndex(i), NOW - 7 * DAY, NOW), 101);
  if (round) tot[s.name] = (tot[s.name] ?? 0) + (performance.now() - t);
}
for (const [k, v] of Object.entries(tot)) console.log("PAGE", k, (v / 74).toFixed(2), "ms avg limit101");
fx.close();
