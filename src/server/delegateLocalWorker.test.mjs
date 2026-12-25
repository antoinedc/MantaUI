// A handed-off task the local worker runs (M3-N): the job engine's side, with a fake of `deps.local` unless a test says otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCoordinator } from "../coordinator/link/client.mjs";
import { createLocalWorker } from "./localWorker.mjs";
import { countsTowardCap, createDelegateEngine, offBox, onMachine, startJob } from "./delegate.mjs";
import { jobStoreFakes, listProjectsFake, sayAndFinish, sessionReadFakes, timelineFakes, windowFakes, worldMaps } from "./fixtures/delegateWorldFakes.mjs";

const PARENT = "ses_parent";
const REPO = "/repo";
const SHA = "a".repeat(40);

function world({ takes = true, more = {} } = {}) {
  const jobs = [];
  const calls = { create: [], send: [], window: [], kill: [], del: [], synth: [], abort: [], rmWorktree: [], stamp: [], git: [], pin: [], local: [] };
  const { sessions, active, inboxes, timelines, messages, windows } = worldMaps({ parent: PARENT, repo: REPO });
  const state = { now: 1_700_000_000_000, nextWindow: 5 };
  const local = {
    // (as the real one: a follow-up or a resume is never claimed)
    claim: async (job) => (job.launch.continuation || job.launch.restore ? null : { on: "machine", local: true, key: `${job.id}:1`, session: job.childSessionID }),
    hand: async (job) => (calls.local.push(["hand", job.launchState, job.place.key]), takes),
    settle: async () => true,
    sweep: async () => {},
    stop: async (job) => void calls.local.push(["stop", job.place.key]),
    pause: async (job) => void calls.local.push(["pause", job.place.key]),
    limits: async (job, limits) => void calls.local.push(["limits", job.place.key, limits]),
  };
  const deps = {
    local,
    getWindowOption: async () => "job",
    sleep: async () => {},
    ...jobStoreFakes({ jobs, state }),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    ...windowFakes({ calls, windows, state }),
    gitAddWorktree: async ({ name }) => ({ path: `/wt/${name}`, branch: `job/${name}`, base: { ref: "origin/main", sha: SHA, source: "remote" } }),
    gitRemoveWorktree: async (i) => (calls.rmWorktree.push(i), { removed: true }),
    resolveJobBase: async () => ({ ref: "origin/main", sha: SHA, source: "remote" }),
    gitRun: async (args) => ({ stdout: args.includes("--show-toplevel") ? `${REPO}\n` : args.includes("rev-parse") ? `${SHA}\n` : "" }),
    ...sessionReadFakes({ sessions, active, fail: {} }),
    listChildSessions: async () => [],
    ...timelineFakes({ timelines, inboxes }),
    createChildSession: async (input) => {
      sessions.set(input.id, { id: input.id, parentID: input.parentID, directory: REPO });
      return { id: input.id };
    },
    moveSession: async (sid, directory) => void (sessions.get(sid).directory = directory),
    sendChildPrompt: async (input) => void calls.send.push(input),
    deleteSession: async (sid) => void calls.del.push(sid),
    postSynthetic: async (sid, body) => void calls.synth.push({ sid, body }),
    pinKnowledgeSession: async () => ({ disabled: true }),
    listMessages: async (sid) => messages.get(sid) ?? [],
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async (sid) => void calls.abort.push(sid),
    sessionExists: async () => true,
    oc: {},
    ...more,
  };
  return { deps, calls, jobs, sessions, engine: createDelegateEngine(deps), ...sayAndFinish({ messages, sessions, active, state }) };
}

async function start(w) {
  const res = await startJob({ prompt: "Fix the bug", name: "fix the bug", parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  return w.jobs.find((j) => j.id === res.job.id);
}
const result = (over = {}) => ({ outcome: "done", endCode: "completed", endReason: null, resultText: "I fixed it.", git: { branch: "job/fix-the-bug", baseSha: SHA, headSha: SHA, delivered: true, commits: 0, uncommitted: { count: 1, paths: ["x"] } }, ...over });
const settled = () => new Promise((r) => setTimeout(r, 30));

test("the local worker sends the prompt: the record says so before it does, and it counts in the ten", async () => {
  const w = world();
  const job = await start(w);
  assert.deepEqual(w.calls.local, [["hand", "submitting", `${job.id}:1`]]);
  assert.equal(w.calls.send.length, 0);
  assert.equal(job.launchState, "running");
  assert.equal(job.worktree, "/wt/fix-the-bug");
  assert.deepEqual([onMachine(job), offBox(job), countsTowardCap(job)], [true, false, true]);
});

test("not taken: sent from here under the record's own message id, with no place left", async () => {
  const w = world({ takes: false });
  const job = await start(w);
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.calls.send[0].messageID, job.launch.messageId);
  assert.equal(job.place, undefined);
});

test("stop goes to the worker, never an interrupt from here; its result ends the task once, with no note of a machine", async () => {
  const w = world();
  const job = await start(w);
  await w.engine.stopJob(job.id);
  assert.deepEqual(w.calls.local.at(-1), ["stop", `${job.id}:1`]);
  assert.equal(w.calls.abort.length, 0);
  for (let i = 0; i < 2; i++) await w.engine.remoteResult(job.id, 1, result({ outcome: "stopped", endCode: "stopped" }));
  await settled();
  assert.equal(w.jobs.find((j) => j.id === job.id).status, "stopped");
  assert.equal(w.calls.synth.length, 1);
  assert.doesNotMatch(w.calls.synth[0].body.text, /machine/);
});

test("an engine that died, or a session that moved on, goes back to today's path instead of ending", async () => {
  for (const change of [(job) => ({ result: result({ outcome: "failed", endCode: "engine-lost" }), job }), (job) => ((job.childSessionID = "ses_successor"), { result: result(), job })]) {
    const w = world();
    const { result: r, job } = change(await start(w));
    await w.engine.remoteResult(job.id, 1, r);
    assert.equal(job.id && w.jobs.find((j) => j.id === job.id).status, "running");
    assert.equal(w.jobs.find((j) => j.id === job.id).place, undefined);
  }
});

test("the worker switched off: its running task is today's again, on the same session, and is not interrupted", async () => {
  const w = world();
  const job = await start(w);
  await w.engine.releaseLocal();
  const after = w.jobs.find((j) => j.id === job.id);
  assert.deepEqual([after.status, after.place, after.childSessionID], ["running", undefined, job.childSessionID]);
  assert.equal(w.calls.abort.length + w.calls.del.length, 0);
});

test("a local run's folder with a running command is never removed", async () => {
  for (const running of [true, false]) {
    let session = null;
    const listRunningShells = async () => (running ? [{ id: "sh_1", status: "running", sessionID: session, command: "sleep 600" }] : []);
    const w = world({ more: { pathExists: async () => true, listRunningShells } });
    const job = await start(w);
    session = job.childSessionID;
    await w.engine.remoteResult(job.id, 1, result({ git: { branch: "job/fix-the-bug", baseSha: SHA, headSha: SHA, delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } } }));
    await settled();
    await w.engine.reconcileV2();
    await settled();
    assert.equal(w.jobs.find((j) => j.id === job.id).status, "done");
    assert.equal(w.calls.rmWorktree.length > 0, !running, running ? "removed under a running command" : "the control: without a command it goes");
  }
});

test("local work is never \"left on a machine\": nothing uncommitted or undelivered is recorded as being elsewhere", async () => {
  const w = world();
  const job = await start(w);
  await w.engine.remoteResult(job.id, 1, result({ git: { branch: "job/fix-the-bug", baseSha: SHA, headSha: SHA, delivered: false, commits: 1, uncommitted: { count: 1, paths: ["x"] } } }));
  await settled();
  const done = w.jobs.find((j) => j.id === job.id);
  assert.deepEqual([done.status, done.place.onlyThere, done.place.note], ["done", undefined, undefined]);
});

test("a paused local task is resumed from here, as any task on this server: not handed over again", async () => {
  const w = world();
  const job = await start(w);
  assert.equal((await w.engine.pauseJob(job.id)).ok, true);
  await w.engine.remoteResult(job.id, 1, result({ outcome: "paused", endCode: "paused" }));
  await settled();
  const res = await w.engine.resumeJob(job.id);
  assert.equal(res.ok, true, JSON.stringify(res));
  const resumed = w.jobs.find((j) => j.id === job.id);
  assert.deepEqual([resumed.status, resumed.attempt, resumed.place], ["running", 2, undefined]);
  assert.equal(w.calls.send.length, 1, "the prompt goes from here");
  assert.equal(w.calls.local.filter(([name]) => name === "hand").length, 1);
});

test("a follow-up of a local run that a machine turns down goes on here: no machine run is removed, nothing says it moved", async () => {
  let branch;
  const w = world({
    more: {
      pathExists: async () => true,
      gitRun: async (args) => ({ stdout: args.includes("symbolic-ref") ? `refs/heads/${branch}\n` : args.includes("--show-toplevel") ? `${REPO}\n` : args.includes("rev-parse") ? `${SHA}\n` : "" }),
    },
  });
  const job = await start(w);
  branch = job.branch;
  job.launch.model = { providerID: "anthropic", modelID: "m" };
  await w.engine.remoteResult(job.id, 1, result({ git: { branch, baseSha: SHA, headSha: SHA, delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } } }));
  await settled();
  const asked = [];
  w.deps.remote = {
    room: async () => "yes",
    nextRound: async () => (asked.push("nextRound"), { accepted: false, why: "no machine" }),
    remove: async () => void asked.push("remove"),
  };
  const res = await w.engine.continueJob(job.id, { prompt: "Now add a test", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(asked, ["nextRound"]);
  const round = w.jobs.find((j) => j.continues === job.id);
  assert.deepEqual([round.status, round.place, round.childSessionID], ["running", undefined, job.childSessionID]);
  assert.doesNotMatch(w.calls.send.at(-1).text, /This round runs on/);
});

test("switched on while the server runs: the next task is handed over without a restart", async () => {
  const w = world({ more: { local: undefined } });
  const handed = [];
  w.deps.local = { claim: async (job) => ({ on: "machine", local: true, key: `${job.id}:1`, session: job.childSessionID }), hand: async (job) => (handed.push(job.id), true), sweep: async () => {} };
  const res = await w.engine.startJob({ prompt: "Fix the bug", name: "fix the bug", parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(handed, [res.job.id]);
  assert.equal(w.calls.send.length, 0);
});

test("no worker answers: the run is withdrawn and the prompt goes from here; its \"cancelled before start\" ends nothing", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-untaken-"));
  let engine;
  let heard;
  const result = new Promise((resolve) => (heard = resolve));
  const coordinator = startCoordinator({
    config: { api: "http://127.0.0.1:9", dbPath: join(dir, "c.sqlite"), accept: { min: "0.0.0", max: "999.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" } },
    handlers: { result: async (key, r) => (await engine.remoteResult(key.slice(0, -2), 1, r), heard(r)) },
    fetchForge: async () => assert.fail("nothing is fetched"),
    scanner: { snapshot: () => ({}) },
    log: () => {},
  });
  t.after(async () => (await coordinator.close(), rmSync(dir, { recursive: true, force: true })));
  // the order that does harm, forced: the server takes the run's result before it reads the answer to its withdrawal
  const link = { ...coordinator, withdraw: async (key) => { const answer = await coordinator.withdraw(key); await result; return answer; } };
  const service = { supported: () => true, install: async () => {}, start: async () => {}, restart: async () => {}, stop: async () => {} };
  const local = createLocalWorker({
    settings: () => ({ enabled: true, projects: ["p"], agents: ["dev"] }), link: () => link, engine: () => engine,
    records: async () => [], projectOf: async () => "p", syncControls: async () => {}, url: "http://127.0.0.1:9", version: "1",
    service, stateFile: join(dir, "local-worker.json"), profile: join(dir, "profile"), assignMs: 100, log: () => {},
  });
  const w = world({ more: { local } });
  engine = w.engine;
  const res = await startJob({ prompt: "Fix the bug", name: "fix the bug", agent: "dev", parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal((await result).endCode, "cancelled-before-start");
  await settled();
  assert.equal(w.calls.send.length, 1, "one prompt");
  assert.deepEqual(w.jobs.map((j) => [j.status, j.launchState, j.place]), [["running", "running", undefined]]);
  assert.equal(w.calls.synth.length, 0, "no result");
});

test("more time goes to the worker before it is recorded; a worker that doesn't take it leaves the limit as it was", async () => {
  const w = world();
  const job = await start(w);
  const before = job.ceilingMs;
  const ask = () => w.engine.extendJob(job.id, { minutes: 30, reason: "almost there", sessionID: PARENT });
  const ok = await ask();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(w.calls.local.at(-1), ["limits", `${job.id}:1`, { ceilingMs: before + 30 * 60_000 }]);
  const record = () => w.jobs.find((j) => j.id === job.id);
  assert.equal(record().ceilingMs, before + 30 * 60_000);

  // two at once add up
  await Promise.all([ask(), ask()]);
  assert.equal(record().ceilingMs, before + 90 * 60_000);
  assert.deepEqual(w.calls.local.at(-1)[2], { ceilingMs: before + 90 * 60_000 });

  w.deps.local.limits = async () => {
    throw new Error("the coordinator did not answer in time");
  };
  const engine = createDelegateEngine(w.deps);
  const no = await engine.extendJob(job.id, { minutes: 30, reason: "more", sessionID: PARENT });
  assert.equal(no.ok, false);
  assert.equal(no.status, 502);
  assert.match(no.error, /did not take the new time limit \(the coordinator did not answer in time\)/);
  assert.equal(record().ceilingMs, before + 90 * 60_000);
  assert.equal(record().extensions.length, 3);
});
