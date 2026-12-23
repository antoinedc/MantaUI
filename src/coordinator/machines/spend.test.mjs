import assert from "node:assert/strict";
import { test } from "node:test";
import { accrued, book, hourlyUsd, spentOn, worstCase } from "./spend.mjs";

const SIZE = { cpu: 8, memoryGiB: 16 };
const at = (s) => Date.parse(s);

test("an 8 vCPU / 16 GiB machine costs $0.52896 an hour (23 Dec 2026 prices)", () => {
  assert.equal(hourlyUsd(SIZE).toFixed(5), "0.52896");
});

test("a machine's disk is billed too, running or paused", () => {
  assert.equal(hourlyUsd({ ...SIZE, storageGiB: 64 }).toFixed(6), "0.534464");
  assert.equal(hourlyUsd({ cpu: 0, memoryGiB: 0, storageGiB: 80 }).toFixed(5), "0.00688");
});

test("a paused machine's storage is reserved against today only, however long it is kept", () => {
  const open = [{ cpu: 0, memoryGiB: 0, storageGiB: 80, since: at("2026-12-23T00:00:00Z"), maxRunSeconds: 7 * 86400, daily: true }];
  assert.equal(worstCase({}, open, at("2026-12-23T01:00:00Z")).toFixed(5), "0.16512");
});

test("a run is booked on the UTC days it covers", () => {
  const days = {};
  book(days, { ...SIZE, since: at("2026-12-23T23:00:00Z"), maxRunSeconds: 36000 }, at("2026-12-24T02:00:00Z"));
  assert.equal(days["2026-12-23"].toFixed(5), "0.52896");
  assert.equal(days["2026-12-24"].toFixed(5), "1.05792");
});

test("a run never counts past its time cap: Freestyle paused the machine then, whether the server was up or not", () => {
  const run = { ...SIZE, since: at("2026-12-23T01:00:00Z"), maxRunSeconds: 3600 };
  assert.equal(accrued(run, at("2026-12-23T20:00:00Z")).toFixed(5), "0.52896");
});

test("the worst case of a day is what was spent plus everything open machines may still cost", () => {
  const days = { "2026-12-23": 1 };
  const open = [{ ...SIZE, since: at("2026-12-23T10:00:00Z"), maxRunSeconds: 7200 }];
  const now = at("2026-12-23T11:00:00Z");
  assert.equal(spentOn(days, open, now).toFixed(5), "1.52896");
  assert.equal(worstCase(days, open, now).toFixed(5), "2.05792");
});

test("yesterday's runs don't count today", () => {
  assert.equal(spentOn({ "2026-12-22": 29 }, [], at("2026-12-23T00:00:01Z")), 0);
});

test("an open run that began yesterday counts from midnight", () => {
  const open = [{ ...SIZE, since: at("2026-12-22T22:00:00Z"), maxRunSeconds: 36000 }];
  assert.equal(spentOn({}, open, at("2026-12-23T01:00:00Z")).toFixed(5), "0.52896");
});
