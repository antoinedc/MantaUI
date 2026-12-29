import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { placeOnServer, placeRun } from "./placement.mjs";
import { createWorkerSettings } from "./settings.mjs";

const settings = { enabled: true, projects: { app: { setup: "npm ci" } }, agents: ["dev"], maxMachines: 3, dailyUsd: 30 };
const job = { agent: "agent-dev", isolation: "worktree", launch: { model: { providerID: "anthropic", modelID: "claude-sonnet" } } };
const facts = { settings, projectId: "app", snapshotReady: true, machines: 2, spentUsd: 29, baseExists: true };

const rows = [
  ["all conditions hold", {}, {}, "machine"],
  ["every project and agent", { agent: "agent-qa" }, { projectId: "other", settings: { ...settings, projects: "all", agents: "all" } }, "machine"],
  ["every project, project unknown", {}, { projectId: null, settings: { ...settings, projects: "all" } }, "box"],
  ["every agent, not an agent's task", { agent: "build" }, { settings: { ...settings, agents: "all" } }, "box"],
  ["the account takes no task now", {}, { blocked: "full" }, "box"],
  ["no settings", {}, { settings: null }, "box"],
  ["turned off", {}, { settings: { ...settings, enabled: false } }, "box"],
  ["project not listed", {}, { projectId: "other" }, "box"],
  ["project unknown", {}, { projectId: null }, "box"],
  ["an object's own member is not a project", {}, { projectId: "constructor" }, "box"],
  ["agent not listed", { agent: "agent-qa" }, {}, "box"],
  ["not an agent's task", { agent: "build" }, {}, "box"],
  ["works in the chat's folder", { isolation: "none" }, {}, "box"],
  ["no worktree asked for", { isolation: undefined }, {}, "box"],
  ["not a Claude model", { launch: { model: { providerID: "openai", modelID: "gpt" } } }, {}, "box"],
  ["no model named", { launch: { model: null } }, {}, "box"],
  ["a routine that edits, as a named agent", { routine: { routineId: "r" } }, {}, "machine"],
  ["a routine kept on the box", { routine: { routineId: "r" }, onBox: true }, {}, "box"],
  ["a read-only routine", { routine: { routineId: "r" }, isolation: "none" }, {}, "box"],
  ["a routine with no agent", { routine: { routineId: "r" }, agent: "build" }, {}, "box"],
  ["a tracker handler", { tracker: { itemId: "i" } }, {}, "machine"],
  ["the Architect", { architect: { rootJobId: "a" } }, {}, "box"],
  ["a round of a task that ran on the box", { continues: "old" }, {}, "box"],
  ["a round of a task that ran on a machine", { continues: "old", place: { on: "machine" } }, {}, "machine"],
  ["no snapshot ready", {}, { snapshotReady: false }, "box"],
  ["at the machine limit", {}, { machines: 3 }, "box"],
  ["machine count unknown", {}, { machines: undefined }, "box"],
  ["no machine limit set", {}, { settings: { ...settings, maxMachines: undefined } }, "box"],
  ["at the daily limit", {}, { spentUsd: 30 }, "box"],
  ["spend unknown", {}, { spentUsd: undefined }, "box"],
  ["the base commit is not here", {}, { baseExists: false }, "box"],
];

test("placeRun: a machine only when every condition holds", () => {
  for (const [name, jobOver, factsOver, on] of rows) {
    const out = placeRun({ ...job, ...jobOver }, { ...facts, ...factsOver });
    assert.equal(out.on, on, name);
    assert.ok(out.why, `${name}: says why`);
  }
});

test("the settings file: missing, unreadable or off means off; read again when it changes; never written", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-workers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "workers.json");
  const warned = [];
  const read = createWorkerSettings({ file, log: (m) => warned.push(m) });

  assert.equal(read(), null);
  assert.equal(existsSync(file), false);
  assert.deepEqual(warned, []);

  const write = (text, second) => {
    writeFileSync(file, text);
    utimesSync(file, second, second);
  };
  write(JSON.stringify(settings), 1000);
  assert.deepEqual(read(), settings);
  write("{ not json", 2000);
  assert.equal(read(), null);
  assert.equal(read(), null);
  assert.equal(warned.length, 1, "said once per version of the file");
  write(JSON.stringify({ ...settings, enabled: false, stopRunning: true }), 3000);
  assert.deepEqual(read(), { ...settings, enabled: false, stopRunning: true }, "off, and what it says about running tasks is kept");
  write("null", 4000);
  assert.equal(read(), null);
  rmSync(file);
  assert.equal(read(), null);
});

test("a server of the user's own: what the task is first, then whether the server can take it", () => {
  const job = { isolation: "worktree", launch: { model: { providerID: "anthropic" } }, agent: "agent-anything" };
  const facts = { reachable: true, snapshotReady: true, room: 1, baseExists: true };
  assert.equal(placeOnServer(job, facts).on, "machine");
  for (const [change, why] of [[{ reachable: false }, /reached/], [{ walls: false }, /safety check failed/], [{ snapshotReady: false }, /prepared/], [{ room: 0 }, /full/], [{ baseExists: false }, /base commit/]]) {
    const placed = placeOnServer(job, { ...facts, ...change });
    assert.equal(placed.on, "box");
    assert.match(placed.why, why);
  }
  assert.equal(placeOnServer({ ...job, routine: true }, facts).on, "machine");
  assert.match(placeOnServer({ ...job, routine: true, onBox: true }, facts).why, /on the box/);
});
