// What a provider's usage ledger counts: cost and agent hours per UTC day, for 30 days, from the moment it began.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hourlyUsd } from "./spend.mjs";
import { addCost, addHours, beginUsage, ledgerOf, usageNow, workEnd } from "./usage.mjs";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const at = (s) => Date.parse(`${s}Z`);
const SIZE = { cpu: 2, memoryGiB: 4, storageGiB: 32 };
const run = (since, maxRunSeconds = 100 * 3600) => ({ ...SIZE, since, maxRunSeconds });
const empty = () => ({ machines: {}, builds: {} });
const near = (got, want) => assert.ok(Math.abs(got - want) < 1e-9, `${got} is not ${want}`);

test("a run across midnight UTC is split between two days, in cost and in hours", () => {
  const data = empty();
  beginUsage(data, "p", at("2026-12-20T00:00:00"));
  const since = at("2026-12-23T23:00:00");
  const end = at("2026-12-24T02:00:00");
  addCost(data.usage.p, run(since), end);
  addHours(data.usage.p, since, end, end);
  const { days } = usageNow(data, "p", end);
  assert.deepEqual(days.map((d) => d.day), ["2026-12-23", "2026-12-24"]);
  near(days[0].hours, 1);
  near(days[1].hours, 2);
  near(days[0].usd, hourlyUsd(SIZE));
  near(days[1].usd, 2 * hourlyUsd(SIZE));
});

test("two agents for one hour give two hours", () => {
  const data = empty();
  const now = at("2026-12-23T12:00:00");
  beginUsage(data, "p", now - DAY);
  addHours(ledgerOf(data, "p"), now - HOUR, now, now);
  addHours(ledgerOf(data, "p"), now - HOUR, now, now);
  near(usageNow(data, "p", now).days[0].hours, 2);
});

test("a sandbox past its time limit stops counting", () => {
  const since = at("2026-12-23T10:00:00");
  assert.equal(workEnd({ billing: run(since, 2 * 3600) }, since + 9 * HOUR), since + 2 * HOUR);
});

test("day 30 is still there, the one before it is gone", () => {
  const data = empty();
  const now = at("2026-12-30T12:00:00");
  beginUsage(data, "p", now - 60 * DAY);
  addHours(data.usage.p, now - 30 * DAY, now - 30 * DAY + HOUR, now - 30 * DAY + HOUR); // 30 days ago: day 31
  addHours(data.usage.p, now - 29 * DAY, now - 29 * DAY + HOUR, now - 29 * DAY + HOUR); // day 30
  addHours(ledgerOf(data, "p"), now - HOUR, now, now);
  assert.deepEqual(usageNow(data, "p", now).days.map((d) => d.day), ["2026-12-01", "2026-12-30"]);
  assert.deepEqual(Object.keys(data.usage.p.days), ["2026-12-01", "2026-12-30"]);
});

test("earlier days aren't filled in: cost and hours start when the ledger begins, also for what is open then", () => {
  const data = empty();
  const now = at("2026-12-23T10:00:00");
  data.machines["j:1"] = { state: "running", billing: run(now - 5 * HOUR) };
  data.builds.proj = { billing: run(now - 5 * HOUR) };
  assert.equal(beginUsage(data, "p", now), true);
  assert.equal(beginUsage(data, "p", now + HOUR), false, "it begins once");
  const later = usageNow(data, "p", now + HOUR);
  assert.equal(later.from, now);
  near(later.days[0].hours, 1); // the running machine, not the builder
  near(later.days[0].usd, 2 * hourlyUsd(SIZE));
});

test("what is open counts in the answer without being written down", () => {
  const data = empty();
  const now = at("2026-12-23T12:00:00");
  beginUsage(data, "p", now - DAY);
  data.machines["j:1"] = { state: "running", agentSince: now - HOUR, billing: run(now - HOUR) };
  near(usageNow(data, "p", now).days[0].hours, 1);
  assert.deepEqual(data.usage.p.days, {});
});

test("two providers never mix, and one without a ledger has nothing", () => {
  const data = empty();
  const now = at("2026-12-23T12:00:00");
  beginUsage(data, "a", now - DAY);
  beginUsage(data, "b", now - DAY);
  addHours(data.usage.a, now - HOUR, now, now);
  assert.deepEqual(usageNow(data, "b", now).days, []);
  assert.deepEqual(usageNow(data, "none", now), { from: now, days: [] });
  addCost(undefined, run(now - HOUR), now); // no ledger: nothing to do
});

test("a ledger of the wrong shape can't be read, and is neither written to nor begun again", () => {
  const now = at("2026-12-23T12:00:00");
  const days = { "2026-12-23": { usd: 1, hours: 1 } };
  for (const bad of [null, "x", { days }, { from: 0 }, { from: 0, days: null }, { from: 0, days: [] }, { from: 0, days: { "2026-12-23": null } }, { from: 0, days: { "2026-12-23": { usd: 1 } } }]) {
    const data = { ...empty(), usage: { p: structuredClone(bad) } };
    assert.equal(usageNow(data, "p", now), null, JSON.stringify(bad));
    assert.equal(beginUsage(data, "p", now), false);
    addCost(ledgerOf(data, "p"), run(now - HOUR), now);
    addHours(ledgerOf(data, "p"), now - HOUR, now, now);
    assert.deepEqual(data.usage.p, bad);
  }
  const broken = { ...empty(), usage: "x" };
  assert.equal(beginUsage(broken, "p", now), false);
  assert.equal(usageNow(broken, "p", now), null);
});
