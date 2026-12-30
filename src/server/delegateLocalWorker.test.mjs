// A handed-off task the local worker runs (M3-N): the job engine's side, with a fake of `deps.local` unless a test says otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCoordinator } from "../coordinator/link/client.mjs";
import { sleep, until } from "../coordinator/link/load.mjs";
import { createRemoteJobs } from "../coordinator/runs/remoteJobs.mjs";
import { createBox, LOGIN } from "../coordinator/runs/rig.mjs";
import { startWorker } from "../worker/index.mjs";
import { fakeEngine, fakeRunner, makeTaskRepo } from "../worker/testRunner.mjs";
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
  const res = await startJob({ prompt: "Fix the bug", name: "fix the bug", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" }, w.deps);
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

test("a worker's failure after the hour's wake is posted with its report; any other failure is not", async () => {
  const report = "Implemented the fix.\n\nStopped after waiting for it: `npm test`";
  for (const woken of [true, false]) {
    const w = world();
    const job = await start(w);
    await w.engine.remoteResult(job.id, 1, result({ outcome: "failed", endCode: "agent-failed", endReason: "provider.unknown: overloaded", resultText: report, ...(woken ? { stoppedCommands: [{ id: "sh_1", command: "npm test", startedAt: 0 }] } : {}) }));
    await settled();
    const ended = w.jobs.find((j) => j.id === job.id);
    assert.deepEqual([ended.status, ended.result], ["failed", woken ? report : null]);
    assert.equal(w.calls.synth[0].body.text.includes(report), woken);
    assert.match(w.calls.synth[0].body.text, /Error: provider\.unknown: overloaded/);
  }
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
  let sent;
  const w = world({
    more: {
      pathExists: async () => true,
      gitRun: async (args) => ({ stdout: args.includes("symbolic-ref") ? `refs/heads/${branch}\n` : args.includes("--show-toplevel") ? `${REPO}\n` : args.includes("rev-parse") ? `${SHA}\n` : "" }),
    },
  });
  const job = await start(w);
  branch = job.branch;
  sent = () => w.calls.send;
  job.launch.model = { providerID: "anthropic", modelID: "m" };
  await w.engine.remoteResult(job.id, 1, result({ git: { branch, baseSha: SHA, headSha: SHA, delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } } }));
  await settled();
  const asked = [];
  w.deps.remote = {
    room: async () => "yes",
    holds: async () => false,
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
  const res = await w.engine.startJob({ prompt: "Fix the bug", name: "fix the bug", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" });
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
  const res = await startJob({ prompt: "Fix the bug", name: "fix the bug", agent: "dev", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" }, w.deps);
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

// ---- both kinds of worker on: the real coordinator with its machines plugin over a fake Freestyle, the real daemon beside the server ----

/** `listed`: the project is in the machines' list. `answers`: a daemon runs for the local worker. */
async function both(t, { listed = true, answers = true, launchMs, assignMs, holdPrompt = false, holdSubmit = false, withdraw, more = () => ({}) } = {}) {
  const server = {};
  // (the real daemon says its own build, the played machines 1.0.0)
  const box = await createBox(t, { server, accept: { min: "0.0.0", max: "999.0.0" } });
  const dir = mkdtempSync(join(tmpdir(), "manta-both-"));
  const repo = join(dir, "task");
  const sha = makeTaskRepo(repo)("rev-parse", "HEAD");
  const profile = join(dir, "profile");
  mkdirSync(profile);
  let daemon = null;
  let finish;
  const held = new Promise((r) => (finish = r));
  const launches = [];
  const engineFile = join(dir, "engine.json");
  // `holdPrompt`: the worker has the run and is stopped just before it sends the prompt
  let holding = holdPrompt;
  const at = (step) => (step === "launch" && holding ? new Promise(() => {}) : undefined);
  const run = () => void (answers && (daemon ??= startWorker({ dir: profile, home: dir, log: () => {}, pollMs: 100, createEngine: () => assert.fail("an engine of its own"), createAttached: fakeEngine(engineFile), createRunner: fakeRunner({ seen: launches, at, script: () => held }) })));
  const stopDaemon = async () => (await daemon?.stop(), (daemon = null));
  t.after(async () => (finish(), await stopDaemon(), rmSync(dir, { recursive: true, force: true })));

  let engine;
  let settings = { enabled: true, projects: ["p"], agents: ["dev"] };
  // `holdSubmit`: the hand-over is recorded and the coordinator has not received it until `arrive()`
  let arrive;
  const arrival = new Promise((r) => (arrive = r));
  let submitting = false;
  const link = {
    ...box.link,
    ...(holdSubmit ? { submit: async (run) => ((submitting = true), await arrival, box.link.submit(run)) } : {}),
    ...(withdraw ? { withdraw: (key) => withdraw(() => box.link.withdraw(key), w) } : {}),
  };
  const local = createLocalWorker({
    settings: () => settings, link: () => link, engine: () => engine, records: async () => w.jobs, projectOf: async () => "p", syncControls: async () => {}, url: box.url, version: "1",
    service: { supported: () => true, install: async () => {}, start: async () => run(), restart: async () => (await stopDaemon(), run()), stop: stopDaemon },
    stateFile: join(dir, "local-worker.json"), profile, log: () => {}, ...(assignMs ? { assignMs } : {}),
  });
  const remote = createRemoteJobs({
    link: box.link, engine: () => engine, home: "/home/me", launchMs, log: () => {},
    settings: () => ({ enabled: true, agents: ["dev"], maxMachines: 3, dailyUsd: 30, projects: listed ? { "proj-1": { setup: "true" } } : {} }),
    projectOf: async () => "proj-1", author: async () => ({ name: "n", email: "e@x" }), git: async () => "", loginFor: async () => LOGIN,
    onLoginChange: () => {}, liveRuns: async () => [], packFor: async () => undefined, question: async () => {}, conv: async () => {}, keyOfSession: async () => null,
  });
  const w = world({
    more: {
      local, remote,
      gitRun: async (args) => ({ stdout: args.includes("--show-toplevel") ? `${REPO}\n` : args.includes("rev-parse") ? `${sha}\n` : "" }),
      listModels: async () => [{ providerID: "anthropic", id: "claude-x", name: "Claude X" }],
      gitAddWorktree: async () => ({ path: repo, branch: "task-a", base: { ref: "origin/main", sha, source: "remote" } }),
      resolveJobBase: async () => ({ ref: "origin/main", sha, source: "remote" }),
      // (the session's own record of its opening prompt)
      listRawTimeline: async () => workerSent(),
      ...more(sha),
    },
  });
  engine = w.engine;
  let muted = false;
  server.result = async (key, r) => (muted ? undefined : engine.remoteResult(r.jobId, r.attempt, r));
  server.run = ({ key, status }) => local.ran(key, status);
  /** The opening prompts that reached the session, whoever sent them. */
  const workerSent = () => {
    try {
      return Object.values(JSON.parse(readFileSync(engineFile, "utf8")).sessions).flatMap((s) => s.records.filter((r) => r.type === "user"));
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  };
  /** The service is gone and the server takes the worker back, the setting still on. */
  const takeBackDead = async () => {
    await stopDaemon();
    await engine.releaseLocal();
  };
  const begin = async () => {
    const res = await startJob({ prompt: "Fix the bug", name: "fix the bug", agent: "agent-dev", model: "anthropic/claude-x", parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" }, w.deps);
    assert.equal(res.ok, true, JSON.stringify(res));
    return w.jobs.find((j) => j.id === res.job.id);
  };
  return { box, w, local, begin, finish, launches, workerSent, arrive, submitting: () => submitting, takeBackDead, muteResults: () => (muted = true), switchOff: async () => ((settings = undefined), await local.sweep()) };
}

/** The worker has the run: the prompt is its alone, and one result arrives. */
async function ranOnceOnTheWorker({ w, finish, launches, workerSent }, job) {
  await until(() => launches.includes("launch"), 10_000);
  finish();
  await until(() => w.calls.synth.length > 0, 8_000);
  await sleep(200);
  assert.equal(w.calls.send.length, 0, "nothing from the server");
  assert.deepEqual(workerSent().map((r) => r.id), [job.launch.messageId], "one prompt, by the worker");
  assert.equal(launches.filter((s) => s === "launch").length, 1);
  assert.equal(w.calls.synth.length, 1, "one result");
  assert.equal(w.jobs.find((j) => j.id === job.id).status, "done");
}

test("machines refuse the project: the local worker runs the task, once", { timeout: 90_000 }, async (t) => {
  const s = await both(t, { listed: false });
  await ranOnceOnTheWorker(s, await s.begin());
});

test("the machine launch times out and lands late: it is abandoned, and the local run is untouched", { timeout: 90_000 }, async (t) => {
  const s = await both(t, { launchMs: 1000 });
  await s.box.ready();
  s.box.control({ hold: "createVm" });
  const job = await s.begin();
  assert.ok(s.box.machineLog().some((l) => l.op === "held"), "the submission was on its way");
  await until(() => s.launches.includes("launch"), 10_000);
  s.box.control({});
  await until(() => s.box.account().creates.some((slug) => slug.includes("-task-")) && s.box.vms().length === 0, 20_000);
  const [machine] = s.box.sql("SELECT data FROM run WHERE key = ?", `${job.id}:1`).map((r) => JSON.parse(r.data));
  assert.equal(machine.abandoned, true);
  await ranOnceOnTheWorker(s, job);
});

test("a settle pass that finds an abandoned run: the worker hasn't it, and the server sends the prompt once", { timeout: 90_000 }, async (t) => {
  const s = await both(t, { answers: false, assignMs: 100 });
  const { w, box, local } = s;
  w.deps.remote = undefined;
  const job = await s.begin();
  // as a server cut off in the middle of the hand-over left it, on a key that was given up
  const key = `${job.id}:9`;
  await box.link.abandon(key);
  Object.assign(job, { launchState: "submitting", submittedAt: w.deps.now(), place: { on: "machine", local: true, key, session: job.childSessionID } });
  w.calls.send.length = 0;
  w.deps.listMessages = async () => [];
  assert.equal(await local.settle(job), false);
  const engine = createDelegateEngine({ ...w.deps, uncertainGraceMs: 0 });
  for (let i = 0; i < 4; i++) await engine.reconcileV2();
  assert.deepEqual(w.calls.send.map((c) => c.messageID), [job.launch.messageId]);
});

test("switched off after the machines refused the task: its prompt went out once", { timeout: 90_000 }, async (t) => {
  const s = await both(t, { listed: false });
  const job = await s.begin();
  await sleep(1000);
  await s.switchOff();
  assert.equal(s.w.calls.send.length + s.workerSent().length, 1);
  assert.equal(s.w.jobs.find((j) => j.id === job.id).place, undefined);
});

test("a task machine is never given the folder run of its own task", { timeout: 90_000 }, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const params = box.params("j1", 1);
  await box.link.submit({ jobId: "j1", attempt: 1_000_000, params: { ...params, convId: "local-j1", workdir: { ...params.workdir, source: "local" } } });
  assert.equal((await box.submit("j1")).ok, true);
  const worker = await box.worker();
  await until(() => [...worker.tasks.values()].length > 0, 20_000);
  await sleep(500);
  assert.deepEqual([...new Set([...worker.tasks.values()].map((a) => a.attempt))], [1]);
});

test("a follow-up that stays on this server has no place of the worker's: sent once, one result; a later machine round has its own key", { timeout: 90_000 }, async (t) => {
  let branch;
  let sent;
  const gitRun = (sha) => async (args) => ({ stdout: args.includes("symbolic-ref") ? `refs/heads/${branch}\n` : args.includes("--show-toplevel") ? `${REPO}\n` : args.includes("rev-parse") ? `${sha}\n` : "" });
  const s = await both(t, { listed: false, more: (sha) => ({ pathExists: async () => true, gitRun: gitRun(sha), listRawTimeline: async () => (sent?.() ?? []).map((c) => ({ id: c.messageID, type: "user" })) }) });
  const { w } = s;
  const job = await s.begin();
  await ranOnceOnTheWorker(s, job);
  branch = job.branch;
  sent = () => w.calls.send;

  const res = await w.engine.continueJob(job.id, { prompt: "Now add a test", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  const round = () => w.jobs.find((j) => j.continues === job.id);
  assert.deepEqual([round().status, round().place], ["running", undefined]);
  assert.equal(w.calls.send.length, 1, "sent once, from here");
  assert.equal(s.workerSent().length, 1, "nothing more by the worker");
  w.say(round().childSessionID, "Added.");
  w.finish(round().childSessionID, "succeeded");
  await w.engine.reconcileV2();
  await until(() => w.calls.synth.length === 2, 5000);
  await sleep(200);
  assert.deepEqual([round().status, w.calls.synth.length], ["done", 2]);

  const asked = [];
  w.deps.remote = { room: async () => "yes", holds: async () => false, nextRound: async (j) => (asked.push(j.place.key), { accepted: true, sessionId: "ses_machine" }) };
  const third = await w.engine.continueJob(round().id, { prompt: "And document it", sessionID: PARENT });
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.deepEqual(asked, [`${job.id}:3`]);
});

for (const how of ["switched off", "dead"]) {
  test(`the worker ${how} after it accepted, before the prompt: it is sent once under its own id`, { timeout: 90_000 }, async (t) => {
    const s = await both(t, { listed: false, holdPrompt: true });
    const { w } = s;
    const job = await s.begin();
    await until(() => s.launches.includes("launch"), 10_000);
    assert.equal(w.jobs.find((j) => j.id === job.id).launchState, "running");
    // (dead: what the settle pass does once it has been offline for 2 minutes)
    if (how === "dead") await s.takeBackDead();
    else await s.switchOff();
    const engine = createDelegateEngine({ ...w.deps, local: undefined, uncertainGraceMs: 0 });
    for (let i = 0; i < 4; i++) await engine.reconcileV2();
    assert.deepEqual(w.calls.send.map((c) => c.messageID), [job.launch.messageId]);
    assert.equal(s.workerSent().length, 0);
    assert.equal(w.calls.abort.length, 0);
  });
}

test("switched off after the prompt went out: the turn is left alone and nothing is sent again", { timeout: 90_000 }, async (t) => {
  const s = await both(t, { listed: false });
  const { w } = s;
  const job = await s.begin();
  await until(() => s.workerSent().length === 1, 10_000);
  await s.switchOff();
  const after = w.jobs.find((j) => j.id === job.id);
  assert.deepEqual([after.status, after.launchState, after.place], ["running", "running", undefined]);
  assert.equal(w.calls.send.length + w.calls.abort.length, 0);
});

test("taken back between the worker's yes and the record: the prompt is sent from here", async () => {
  const w = world();
  w.deps.local.hand = async () => {
    await engine.releaseLocal();
    return true;
  };
  const engine = createDelegateEngine(w.deps);
  const res = await engine.startJob({ prompt: "Fix the bug", name: "fix the bug", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent" });
  assert.equal(res.ok, true, JSON.stringify(res));
  const job = w.jobs.find((j) => j.id === res.job.id);
  assert.deepEqual(w.calls.send.map((c) => c.messageID), [job.launch.messageId]);
});

for (const verb of ["stop", "pause"]) {
  test(`${verb} before the hand-over reaches the coordinator: no prompt, from the worker or from here`, { timeout: 90_000 }, async (t) => {
    const s = await both(t, { listed: false, holdSubmit: true });
    const { w } = s;
    const started = s.begin().catch((e) => e);
    await until(() => s.submitting(), 10_000);
    const [job] = w.jobs;
    const res = await (verb === "stop" ? w.engine.stopJob(job.id) : w.engine.pauseJob(job.id));
    assert.equal(res.ok, true, JSON.stringify(res));
    s.arrive();
    await started;
    await sleep(1500);
    assert.equal(w.calls.send.length + s.workerSent().length, 0);
    assert.equal(s.launches.includes("launch"), false);
    assert.deepEqual([w.jobs[0].status, w.jobs[0].place], [verb === "stop" ? "stopped" : "paused", undefined]);
    assert.equal(w.calls.synth.length, verb === "stop" ? 1 : 0);
  });

  // a queued run is closed: the task's own hand-over, or the run's result, is heard before the answer to the stop or pause
  for (const first of ["hand-over", "result"]) {
    test(`${verb} of a run no worker took, the ${first} first: it ends as asked and nothing is sent`, { timeout: 90_000 }, async (t) => {
      let asked = 0;
      const s = await both(t, {
        listed: false, answers: false, assignMs: 1500,
        withdraw: async (ask, w) => {
          const mine = ++asked === 1; // the stop or pause; the hand-over asks when its time is up
          const answer = await ask();
          const heard = () => (first === "result" ? w.jobs[0].status !== "running" : asked > 1 && !w.jobs[0].place);
          if (mine) await until(heard, 10_000);
          return answer;
        },
      });
      const { w } = s;
      if (first === "hand-over") s.muteResults();
      const started = s.begin().catch((e) => e);
      await until(() => s.box.sql("SELECT data FROM run").some((r) => r.data.includes('"local-')), 10_000);
      const [job] = w.jobs;
      const res = await (verb === "stop" ? w.engine.stopJob(job.id) : w.engine.pauseJob(job.id));
      assert.equal(res.ok, true, JSON.stringify(res));
      await started;
      const engine = createDelegateEngine({ ...w.deps, local: undefined, uncertainGraceMs: 0 });
      for (let i = 0; i < 4; i++) await engine.reconcileV2();
      assert.deepEqual([w.jobs[0].status, w.jobs[0].place], [verb === "stop" ? "stopped" : "paused", undefined]);
      assert.equal(w.calls.send.length + s.workerSent().length, 0);
      assert.equal(w.calls.synth.length, verb === "stop" ? 1 : 0);
    });
  }

  test(`${verb} after the worker has the run goes to the worker`, { timeout: 90_000 }, async (t) => {
    const s = await both(t, { listed: false });
    const { w } = s;
    const job = await s.begin();
    await until(() => s.workerSent().length === 1, 10_000);
    const res = await (verb === "stop" ? w.engine.stopJob(job.id) : w.engine.pauseJob(job.id));
    assert.equal(res.ok, true, JSON.stringify(res));
    await until(() => s.box.sql("SELECT data FROM run WHERE key = ?", `${job.id}:1000000`).some((r) => r.data.includes(`"cancelRequested":"${verb}"`) || r.data.includes('"status":"terminal"')), 10_000);
    assert.equal(w.calls.abort.length, 0);
  });
}
