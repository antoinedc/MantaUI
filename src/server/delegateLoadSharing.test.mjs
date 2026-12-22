// A look-up in the task list must not parse the store again while the files have not changed (tech review 2026-12-22: the server parsed
// its 5.4 MB task file 61-73 times a minute for 3-6 changes), and must never answer with a state older than the last write.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { statePath } from "../shared/paths.mjs";

// Every parse / full write of the MAIN store, whoever makes it. Installed before delegate.mjs is imported: its snapshot cache keeps the
// JSON.parse of that moment.
let parses = 0;
let saves = 0;
const realParse = JSON.parse;
const realStringify = JSON.stringify;
JSON.parse = function (text, ...rest) {
  if (typeof text === "string" && text.startsWith('{"jobs":[')) parses++;
  return realParse.call(this, text, ...rest);
};
JSON.stringify = function (value, ...rest) {
  if (Array.isArray(value?.jobs) && typeof value.gen === "string") saves++;
  return realStringify.call(this, value, ...rest);
};
const { loadJobs, saveJobs, setJobLabel, createDelegateEngine } = await import("./delegate.mjs");
const { defaultJobProgress } = await import("./jobProgressView.mjs");

const MAIN = statePath("delegate-jobs.json");
const running = (i, extra = {}) => ({
  id: `run${i}`, name: `run${i}`, status: "running", engine: "v2", origin: "delegate", completionOwner: "manta", childSessionID: `ses_run${i}`, parentSessionID: "ses_p",
  attempt: 1, createdAt: 1, startedAt: Date.now(), submittedAt: 2, launchState: "running", baseCeilingMs: 4 * 3600_000, ceilingMs: 4 * 3600_000, extensions: [], ceilingWarnedFor: null,
  endReason: null, endedBlocked: false, lastProgressAt: null, activity: "starting", model: "anthropic/claude-a", jobProgress: defaultJobProgress(), ...extra,
});
const ten = () => Array.from({ length: 10 }, (_, i) => running(i));
const toolDone = (sid) => ({ type: "message.part.updated", properties: { sessionID: sid, part: { type: "tool", tool: "bash", state: { status: "completed" } } } });
const seed = async (jobs) => {
  await saveJobs(jobs);
  parses = 0;
  saves = 0;
};
beforeEach(() => {
  rmSync(MAIN, { force: true });
  rmSync(`${MAIN}.live`, { force: true });
});

test("100 finished tool steps on running tasks, with no file change, parse the task file at most once", async () => {
  await seed(ten());
  const engine = createDelegateEngine({});
  for (let i = 0; i < 100; i++) await engine.observeEvent(toolDone(`ses_run${i % 10}`));
  assert.ok(parses <= 1, `parsed ${parses} times`);
  assert.equal(saves, 0);
});

// The sweep as the box runs it (the default store), over 10 running tasks: `more` adds what makes it write.
const sweepOnce = async (more) => {
  const jobs = [...ten(), ...more];
  await seed(jobs);
  const sessions = new Set(["ses_p", ...jobs.map((j) => j.childSessionID)]);
  const engine = createDelegateEngine({
    listActiveIds: async () => ten().map((j) => j.childSessionID),
    readSession: async (sid) => (sessions.has(sid) ? { state: "found", session: { id: sid } } : { state: "missing" }),
    sessionExists: async (sid) => sessions.has(sid),
    listChildSessions: async () => [],
    listRawTimeline: async () => [],
    listInbox: async () => [],
    listMessages: async () => [],
  });
  parses = 0;
  await engine.sweep();
};

test("a sweep over 10 running tasks parses the task file at most once, plus once per save", async () => {
  await sweepOnce([]);
  assert.ok(parses <= 1 + saves, `parsed ${parses} times for ${saves} saves`);
});

test("a sweep that has records to write parses the task file at most once, plus once per save", async () => {
  // two finished tasks without a worktree whose window was never closed: the sweep closes them and saves each
  const ended = (id) => running(id, { status: "done", finishedAt: Date.now(), completionDelivery: "delivered", windowIndex: null });
  await sweepOnce([ended(20), ended(21)]);
  assert.ok(saves >= 2, `the sweep wrote (${saves})`);
  assert.ok(parses <= 1 + saves, `parsed ${parses} times for ${saves} saves`);
  assert.equal((await loadJobs()).filter((j) => j.cleanedUp === true).length, 2);
});

test("a look-up is never older than the last write: a full save, a progress-only one, and another process's write", async () => {
  await seed([running(1)]);
  assert.equal((await loadJobs())[0].status, "running");
  await setJobLabel("run1", "progress only", {}, {});
  assert.equal((await loadJobs())[0].jobProgress.label, "progress only");
  await saveJobs([running(1, { name: "full" })]);
  assert.equal((await loadJobs())[0].name, "full");

  const delegate = fileURLToPath(new URL("./delegate.mjs", import.meta.url));
  const code = `import { saveJobs } from ${realStringify(delegate)}; await saveJobs(${realStringify([running(1, { name: "other process" })])});`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: process.env, timeout: 60_000 });
  assert.equal(child.status, 0, String(child.stderr));
  assert.equal((await loadJobs())[0].name, "other process");

  // an in-place write, as a script that edits the file would make it
  writeFileSync(MAIN, readFileSync(MAIN, "utf-8").replace('"other process"', '"edited by hand"'));
  assert.equal((await loadJobs())[0].name, "edited by hand");
});
