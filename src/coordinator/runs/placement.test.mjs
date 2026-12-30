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
  ["every agent, not an agent's task", { agent: "build", isolation: undefined }, { settings: { ...settings, agents: "all" } }, "machine"],
  ["the account takes no task now", {}, { blocked: "full" }, "box"],
  ["no settings", {}, { settings: null }, "box"],
  ["turned off", {}, { settings: { ...settings, enabled: false } }, "box"],
  ["project not listed", {}, { projectId: "other" }, "box"],
  ["project unknown", {}, { projectId: null }, "box"],
  ["an object's own member is not a project", {}, { projectId: "constructor" }, "box"],
  ["agent not listed", { agent: "agent-qa" }, {}, "box"],
  ["not an agent's task", { agent: "build" }, {}, "box"],
  // (whether a folder holds work in no commit is read by the job engine before it asks)
  ["works in the chat's folder", { isolation: "none" }, {}, "machine"],
  ["another provider's model (its route is asked for when it is sent)", { launch: { model: { providerID: "openai", modelID: "gpt" } } }, {}, "machine"],
  ["no model named", { launch: { model: null } }, {}, "box"],
  ["a routine cleared to leave", { routine: { routineId: "r", mayLeave: true } }, {}, "machine"],
  ["a routine with no mark", { routine: { routineId: "r" } }, {}, "box"],
  ["a cleared routine kept on the box", { routine: { routineId: "r", mayLeave: true }, onBox: true }, {}, "box"],
  ["a tracker handler", { tracker: { itemId: "i" } }, {}, "machine"],
  ["the Architect", { architect: { rootJobId: "a" }, isolation: "none" }, {}, "machine"],
  ["the Architect, started outside a project", { architect: { rootJobId: "a" }, isolation: "none" }, { projectId: null, settings: { ...settings, projects: "all" } }, "box"],
  ["a round of a task that ran on the box", { continues: "old" }, {}, "machine"],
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
  assert.equal(placeOnServer({ ...job, routine: { mayLeave: true } }, facts).on, "machine");
  assert.match(placeOnServer({ ...job, routine: {} }, facts).why, /not cleared to leave/);
});

test("a read-only routine, or one with no agent, needs the same mark as any routine, on either kind of machine", () => {
  const routine = { ...job, routine: { routineId: "r" } };
  const open = { ...facts, settings: { ...settings, agents: "all" } };
  const own = { reachable: true, snapshotReady: true, room: 1, baseExists: true };
  for (const over of [{ isolation: "none" }, { agent: "build" }, { agent: "build", isolation: undefined }]) {
    for (const placed of [placeRun({ ...routine, ...over }, open), placeOnServer({ ...routine, ...over }, own)]) {
      assert.equal(placed.on, "box");
      assert.match(placed.why, /not cleared to leave/);
    }
    const marked = { ...routine, ...over, routine: { routineId: "r", mayLeave: true } };
    assert.deepEqual([placeRun(marked, open).on, placeOnServer(marked, own).on], ["machine", "machine"]);
  }
});
