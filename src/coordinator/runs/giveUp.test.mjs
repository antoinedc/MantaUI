// The joined path of a run that is given up while Freestyle won't delete: the real job engine, the server's `remote`, the link, the
// coordinator's process and its machines over the fake Freestyle.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createDelegateEngine, MAX_RUNNING_JOBS, startJob } from "../../server/delegate.mjs";
import { jobStoreFakes, listProjectsFake, sayAndFinish, sessionReadFakes, timelineFakes, windowFakes, worldMaps } from "../../server/fixtures/delegateWorldFakes.mjs";
import { createWorkers } from "../../server/workers.mjs";
import { createBox, until } from "./rig.mjs";

const LONG = { timeout: 90_000 };
const PARENT = "ses_parent";
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A server with workers on, over `box`'s coordinator, and one handed-off task. */
async function handOff(t, { prepareFails = "npm ci failed", start = true } = {}) {
  const server = {};
  const box = await createBox(t, { server });
  await box.ready();
  box.prepareFails = prepareFails;
  const settingsFile = join(box.dir, "workers.json");
  writeFileSync(settingsFile, JSON.stringify({ enabled: true, keyFile: "/none", agents: ["dev"], maxMachines: 3, dailyUsd: 30, projects: { "proj-1": { setup: "true" } } }));
  // the agent's definition, without which no task goes to a machine
  const configFile = join(box.dir, "opencode.json");
  writeFileSync(configFile, JSON.stringify({ agent: { "agent-dev": { mode: "all", description: "Dev", prompt: "You are Dev." } } }));
  const configBefore = process.env.MANTA_OPENCODE_CONFIG;
  process.env.MANTA_OPENCODE_CONFIG = configFile;
  t.after(() => {
    if (configBefore === undefined) delete process.env.MANTA_OPENCODE_CONFIG;
    else process.env.MANTA_OPENCODE_CONFIG = configBefore;
  });
  const loginFile = join(box.dir, "login.json");
  writeFileSync(loginFile, JSON.stringify({ claudeAiOauth: { accessToken: "MARKER-model-token" } }));

  const jobs = [];
  const calls = { create: [], send: [], kill: [], stamp: [], synth: [], abort: [] };
  const { sessions, active, inboxes, timelines, messages, windows } = worldMaps({ parent: PARENT, repo: box.repo });
  const state = { now: 1_700_000_000_000, nextWindow: 5 };
  const boxGit = async (args) => {
    if (args.includes("config")) return { stdout: "t\n" };
    return run("git", args);
  };
  const deps = {
    getWindowOption: async () => "job",
    sleep: async () => {},
    ...jobStoreFakes({ jobs, state }),
    listProjects: listProjectsFake({ windows, cwd: box.repo }),
    newWindow: async (i) => {
      const index = state.nextWindow++;
      windows.push({ index, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd });
      return { sessionId: i.existingSessionId, windowIndex: index };
    },
    ...windowFakes({ calls, windows }),
    gitAddWorktree: async ({ name }) => {
      const path = join(box.dir, "wt", name);
      await run("git", ["-C", box.repo, "worktree", "add", "-q", "-b", `job/${name}`, path, box.baseSha]);
      return { path, branch: `job/${name}`, base: { ref: "origin/main", sha: box.baseSha, source: "remote" } };
    },
    gitRemoveWorktree: async () => ({ removed: true }),
    resolveJobBase: async () => ({ ref: "origin/main", sha: box.baseSha, source: "remote" }),
    gitRun: async (args) => (args.includes("--show-toplevel") ? { stdout: `${box.repo}\n` } : boxGit(args)),
    ...sessionReadFakes({ sessions, active, fail: {} }),
    listChildSessions: async () => [],
    ...timelineFakes({ timelines, inboxes }),
    createChildSession: async (i) => {
      calls.create.push(i);
      sessions.set(i.id, { id: i.id, parentID: i.parentID, directory: box.repo });
      return { id: i.id };
    },
    moveSession: async (sid, directory) => void (sessions.get(sid).directory = directory),
    sendChildPrompt: async (i) => {
      calls.send.push(i);
      timelines.set(i.sessionId, [{ type: "user", id: i.messageID }]);
      active.add(i.sessionId);
    },
    deleteSession: async () => {},
    postSynthetic: async (sid, body) => void calls.synth.push({ sid, body }),
    pinKnowledgeSession: async () => ({ disabled: true }),
    listMessages: async (sid) => messages.get(sid) ?? [],
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async (sid) => void calls.abort.push(sid),
    sessionExists: async () => true,
    listModels: async () => [{ providerID: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }],
    oc: {},
  };

  const w = { box, calls, deps, jobs, state, job: () => jobs[0], ...sayAndFinish({ messages, sessions, active, state }) };
  let workers;
  /** A server process over the same records; a second call is a server that was restarted, its coordinator with it. */
  w.boot = async () => {
    if (workers) await box.kill();
    workers = await createWorkers({
      oc: { setSessionHost: () => {} },
      engine: () => w.engine,
      records: async () => jobs,
      git: (args) => boxGit(args),
      copiesDir: join(box.dir, "copies"),
      registry: async () => ({ lookup: async () => ({ slug: "proj-1" }) }),
      seats: () => ({ resolve: async () => ({ live: false, credentialFile: loginFile }) }),
      onAccounts: () => () => {},
      publicUrl: () => "https://box.example",
      boxId: () => "box-1",
      api: "http://127.0.0.1:9",
      releaseRoot: join(box.dir, "release"),
      onEvent: () => {},
      resync: async () => {},
      hasForm: async () => false,
      settingsFile,
      log: (m) => box.logs.push(m),
      start: ({ handlers }) => {
        server.result = (key, r) => handlers.result(key, r);
        return { ...box.link, close: async () => {} }; // the rig closes it
      },
    });
    deps.remote = workers.remote();
    w.engine = createDelegateEngine(deps);
  };
  t.after(() => workers.close());
  await w.boot();
  if (!start) return w;

  box.control({ fail: { deleteVm: "freestyle is down" } });
  const res = await startJob({ prompt: "Fix the parser", name: "fix it", parentSessionID: PARENT, parentDirectory: box.repo, isolation: "worktree", agent: "agent-dev", model: "anthropic/claude-haiku-4-5", actor: "agent" }, deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  return w;
}

const onBox = async (w) => {
  await until(() => w.calls.send.length === 1, 20_000);
  assert.equal(w.job().status, "running");
  assert.equal(w.job().place, undefined);
  await until(() => w.box.logs.some((l) => l.includes("freestyle is down")));
  assert.equal(w.box.vms().length, 1, "not deleted yet");
  assert.equal((await w.box.link.capacity()).machines, 1, "and still counted");
};
/** Freestyle answers again; the sweep takes the machine. */
const swept = async (w) => {
  w.box.control({});
  await w.box.sweep();
  await until(() => w.box.vms().length === 0);
  assert.equal((await w.box.link.capacity()).machines, 0);
};
const oneResult = async (w) => {
  const sid = w.job().childSessionID;
  w.say(sid, "I fixed it.");
  w.finish(sid, "succeeded");
  await w.engine.reconcileV2();
  await until(async () => (await w.engine.reconcileV2(), w.calls.synth.length >= 1));
  await sleep(300);
  await w.engine.reconcileV2();
  assert.equal(w.job().status, "done");
  assert.equal(w.calls.synth.length, 1);
  assert.equal(w.calls.send.length, 1, "it ran once on the box");
};

test("preparation fails and the delete fails: the task runs once on the box, one result, and the sweep takes the machine", LONG, async (t) => {
  const w = await handOff(t);
  await onBox(w);
  await oneResult(w);
  await swept(w);
});

test("the same with a restart in between: still once on the box, one result, no machine", LONG, async (t) => {
  const w = await handOff(t);
  await onBox(w);
  await w.boot();
  await w.engine.reconcileV2();
  assert.equal(w.box.vms().length, 1, "Freestyle is still down");
  await oneResult(w);
  await swept(w);
});

test("stop on such a task really ends it", LONG, async (t) => {
  const w = await handOff(t);
  await onBox(w);
  const res = await w.engine.stopJob(w.job().id);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.job().status, "stopped");
  assert.deepEqual(w.calls.abort, [w.job().childSessionID]);
  await swept(w);
});

test("a tracker task refused, asked again, then stopped before it starts: the coordinator still answers, with one result", LONG, async (t) => {
  const w = await handOff(t, { prepareFails: null, start: false });
  const { box } = w;
  w.jobs.push(...Array.from({ length: MAX_RUNNING_JOBS }, (_, i) => ({ id: `box${i}`, status: "running", origin: "delegate", childSessionID: `ses_box${i}`, completionOwner: "manta", engine: "v2" })));
  const jobId = "job_aaaaaaaa-0000-4000-8000-000000000001";
  const ask = (tries) => startJob({
    prompt: "Fix the parser", name: "fix it", parentSessionID: "ses_tracker", parentDirectory: box.repo, isolation: "worktree", agent: "agent-dev", model: "anthropic/claude-haiku-4-5", actor: "agent",
    premint: { jobId, childSessionId: `ses_${"a".repeat(32)}`, launchMessageId: `msg_${"a".repeat(32)}`, completionMessageId: `msg_${"b".repeat(32)}` },
    tracker: { itemId: "itm_1", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_1", project: "p", tries },
  }, w.deps);

  const answers = async () => assert.notEqual(await Promise.race([box.link.capacity(), sleep(10_000).then(() => "silent")]), "silent", "the coordinator froze");
  box.control({ fail: { createVm: "freestyle is down" } });
  assert.equal((await ask(1)).ok, false);
  await sleep(300);
  await answers();
  w.state.now += 60_000; // the tracker asks again later
  box.control({ hold: "exec" }); // the machine is made but not enrolled: the run can't start
  const pending = ask(2);
  await until(() => box.machineLog().some((l) => l.op === "held"), 20_000);
  const key = w.jobs.at(-1).place?.key ?? box.sql("SELECT key FROM run ORDER BY rowid DESC LIMIT 1")[0].key;
  await box.link.stop(key);
  box.control({});
  await until(() => box.results.some((r) => r.key === key), 20_000);
  await answers();
  await pending;
  await sleep(300);
  assert.deepEqual(box.results.filter((r) => r.key === key).map((r) => r.endCode), ["cancelled-before-start"]);
});
