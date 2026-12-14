import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeSettleLag, parseLog, renderReport } from "./settle-lag-report.mjs";

const D1 = Date.UTC(2026, 11, 10, 12, 0, 0);
const D2 = Date.UTC(2026, 11, 11, 12, 0, 0);
const seg = (at, lagMin, over = {}) => ({ at, jobId: "j", status: "done", lastProgressAt: at - lagMin * 60_000, ...over });

test("per day: jobs, p50, p90, max and how many were later than 10 and 30 minutes", () => {
  // ten jobs, lags 1..9 and 53 minutes
  const lines = [...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => seg(D1, m)), seg(D1, 53), seg(D2, 12)];
  const [a, b] = summarizeSettleLag(lines, { tz: "UTC" });
  assert.equal(a.day, "2026-12-10");
  assert.equal(a.jobs, 10);
  assert.equal(a.p50, 5);
  assert.equal(a.p90, 9);
  assert.equal(a.max, 53);
  assert.equal(a.over10, 1);
  assert.equal(a.over30, 1);
  assert.deepEqual([b.day, b.jobs, b.over10, b.over30], ["2026-12-11", 1, 1, 0]);
});

test("only done segments with a known last-progress time count; marker lines and stopped jobs are skipped", () => {
  const rows = summarizeSettleLag(
    [{ type: "deployed", at: D1 }, seg(D1, 3, { status: "failed" }), seg(D1, 3, { lastProgressAt: null }), seg(D1, 4)],
    { tz: "UTC" },
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].jobs, 1);
  assert.equal(rows[0].max, 4);
});

test("settledBy counts are listed per day", () => {
  const [row] = summarizeSettleLag([seg(D1, 1, { settledBy: "event" }), seg(D1, 1, { settledBy: "recheck" }), seg(D1, 1, { settledBy: "event" }), seg(D1, 1)], { tz: "UTC" });
  assert.deepEqual(row.settledBy, { event: 2, recheck: 1 });
  assert.match(renderReport([row]), /event 2, recheck 1/);
});

test("a log line cut off mid-write is skipped, not fatal", () => {
  assert.equal(parseLog(`${JSON.stringify(seg(D1, 1))}\n{"at":17972\n`).length, 1);
});
