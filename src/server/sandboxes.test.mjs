// The `sandboxes` entry of `servers:list`: its state, figures and unsaved work, read from the machines' file and the coordinator.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readFreestyleSandbox } from "./sandboxes.mjs";

const HOUR = 3600000;
const NOW = Date.parse("2026-12-26T12:00:00Z");
const SETTINGS = { enabled: true, projects: "all", agents: "all", maxMachines: 3, dailyUsd: 60 };

/** One paused machine that holds work; `over` changes it. */
const kept = (deleteAt, over = {}) => ({ state: "paused", keep: true, rescue: { tries: 2, done: "failed" }, deleteAt, billing: { cpu: 0, memoryGiB: 0, storageGiB: 36, since: NOW, maxRunSeconds: 3600, daily: true }, ...over });

function read({ data = {}, settings = SETTINGS, key = "sk-SECRET", address = "https://box.example", live = async () => ({ machines: 0, spentUsd: 1 }), ...more } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "m-sandbox-"));
  const stateFile = join(dir, "machines.json");
  const keyFile = join(dir, "key");
  if (data !== null) writeFileSync(stateFile, typeof data === "string" ? data : JSON.stringify(data));
  if (key) writeFileSync(keyFile, key);
  return readFreestyleSandbox({
    settings: () => settings, settingsFileThere: () => false, keyCopy: keyFile, publicUrl: () => address, stateFile, live,
    taskOf: async (runKey) => ({ title: `title of ${runKey}`, project: "web" }), now: () => NOW, waitMs: 50, log: () => {}, ...more,
  });
}

test("ready: names, limits, the price of a sandbox and the usage of the last 30 days", async () => {
  const entry = await read({ data: { machines: {}, builds: {}, usage: { freestyle: { from: 0, days: { "2026-12-26": { usd: 2, hours: 5 }, "2026-10-01": { usd: 9, hours: 9 } } } }, days: { "2026-12-26": 14.1 } } });
  assert.deepEqual(entry, {
    id: "freestyle", name: "Freestyle", secret: "MANTA_FREESTYLE_KEY", state: "ready", running: 0, maxRunning: 3, todayUsd: 14.1, dailyUsd: 60,
    each: { cores: 2, memoryGb: 4, hourUsd: entry.each.hourUsd },
    usage: { from: 0, days: [{ day: "2026-12-26", usd: 2, hours: 5 }] }, unsaved: { count: 0, first: [] },
  });
  assert.equal(entry.each.hourUsd.toFixed(2), "0.13");
});

test("running counts as the limit does; full at the limit; no sandbox id or key leaves", async () => {
  const machine = (state) => ({ state, billing: null, vmId: "vm-ID", workerId: "w-ID", slug: "manta-task-ID" });
  const entry = await read({ data: { machines: { "j1:1": machine("running"), "j2:1": machine("creating"), "j3:1": machine("doomed"), "j4:1": kept(NOW + HOUR, { vmId: "vm-ID" }) }, builds: {} } });
  assert.equal(entry.running, 3);
  assert.equal(entry.state, "full");
  assert.doesNotMatch(JSON.stringify(entry), /vm-ID|w-ID|manta-task|sk-SECRET|workerId|vmId|runKey/);
});

test("unsaved work: how many, and the five that go first with their task and project", async () => {
  const machines = Object.fromEntries([7, 2, 6, 1, 5, 3, 4].map((n) => [`j${n}:1`, kept(NOW + n * HOUR)]));
  machines["gone:1"] = kept(NOW - 1); // past its date
  machines["clean:1"] = kept(NOW + HOUR, { keep: false });
  const { unsaved } = await read({ data: { machines, builds: {} } });
  assert.equal(unsaved.count, 7);
  assert.deepEqual(unsaved.first.map((u) => u.title), ["title of j1:1", "title of j2:1", "title of j3:1", "title of j4:1", "title of j5:1"]);
  assert.deepEqual(unsaved.first[0], { title: "title of j1:1", project: "web", deleteAt: NOW + HOUR });
});

test("the states, the first that applies", async () => {
  const state = async (how) => {
    const { state: s, why, keyFile, since, until } = await read(how);
    return Object.fromEntries(Object.entries({ state: s, why, keyFile, since, until }).filter(([, v]) => v !== undefined));
  };
  const blocked = (why, extra) => async () => ({ machines: 0, spentUsd: 0, blocked: why, ...extra });
  const silent = { machines: {}, builds: {}, silent: { freestyle: 5 } };
  assert.deepEqual(await state({ settings: null, key: "" }), { state: "off" });
  assert.deepEqual(await state({ key: "" }), { state: "off" });
  assert.deepEqual(await state({ settings: { enabled: false }, settingsFileThere: () => true }), { state: "off", why: "settings" });
  assert.deepEqual(await state({ address: "" }), { state: "no_address" });
  assert.deepEqual(await state({ live: async () => { throw new Error("gone"); }, data: silent }), { state: "unknown" });
  assert.deepEqual(await state({ live: () => new Promise(() => {}) }), { state: "unknown" });
  assert.deepEqual(await state({ live: blocked("switching"), data: silent }), { state: "switching" });
  assert.deepEqual(await state({ live: blocked("no-key") }), { state: "off" });
  assert.deepEqual(await state({ live: blocked("refused"), data: silent }), { state: "key_refused" });
  assert.deepEqual(await state({ data: silent, live: blocked("full", { until: 9 }) }), { state: "unreachable", since: 5 });
  assert.deepEqual(await state({ live: blocked("full", { until: 9 }) }), { state: "account_full", until: 9 });
  assert.deepEqual(await state({ live: async () => ({ machines: 0, spentUsd: 60 }) }), { state: "daily_limit" });
});

test("a key file written by hand: its key counts, and a refusal says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-sandbox-key-"));
  writeFileSync(join(dir, "k"), "sk");
  const entry = await read({ key: "", settings: { ...SETTINGS, keyFile: join(dir, "k") }, live: async () => ({ machines: 0, spentUsd: 0, blocked: "refused" }) });
  assert.deepEqual([entry.state, entry.keyFile], ["key_refused", true]);
});

test("off still has its usage and unsaved work, and asks the coordinator nothing", async () => {
  const entry = await read({ key: "", settings: null, live: async () => assert.fail("asked"), data: { machines: { "j1:1": kept(NOW + HOUR) }, builds: {}, usage: { freestyle: { from: 0, days: { "2026-12-25": { usd: 1, hours: 2 } } } } } });
  assert.equal(entry.usage.days.length, 1);
  assert.equal(entry.unsaved.count, 1);
  assert.equal(entry.dailyUsd, 5);
});

test("no file yet: nothing was used; a file that can't be read: usage null, never an error's text", async () => {
  assert.deepEqual((await read({ data: null })).usage, { from: NOW, days: [] });
  const broken = await read({ data: "{ not json" });
  assert.equal(broken.usage, null);
  assert.doesNotMatch(JSON.stringify(broken), /json|not/i);
  assert.equal((await read({ taskOf: async () => { throw new Error("BOOM"); }, data: { machines: { "j1:1": kept(NOW + HOUR) }, builds: {} } })).unsaved.first[0].title, "a task");
});

test("anything else that fails leaves an entry that says it isn't known", async () => {
  const entry = await read({ publicUrl: () => { throw new Error("BOOM"); } });
  assert.equal(entry.state, "unknown");
  assert.equal(entry.usage, null);
});

test("a usage ledger without its start date is usage that can't be read; the rest is as ever", async () => {
  const entry = await read({ data: { machines: {}, builds: {}, usage: { freestyle: { days: {} } } } });
  assert.deepEqual([entry.state, entry.usage], ["ready", null]);
});

test("whether the two limits can be set on the page travels with the entry; with nothing to set, no word of it", async () => {
  assert.equal((await read({ limits: () => "editable" })).limits, "editable");
  assert.equal((await read({ limits: () => "unreadable", settings: null })).limits, "unreadable");
  assert.ok(!("limits" in (await read({ limits: () => undefined }))));
});
