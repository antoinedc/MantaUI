// The joined path of a run that is given up while Freestyle won't delete: the real job engine, the server's `remote`, the link, the
// coordinator's process and its machines over the fake Freestyle.
import { DEFAULT_MAX_RUNNING_JOBS } from "../../shared/jobLimit.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createDelegateEngine, startJob } from "../../server/delegate.mjs";
import { jobStoreFakes, listProjectsFake, sayAndFinish, sessionReadFakes, timelineFakes, windowFakes, worldMaps } from "../../server/fixtures/delegateWorldFakes.mjs";
import { createWorkers } from "../../server/workers.mjs";
import { createRepeatGate } from "../../server/work/recovery/repeatGate.mjs";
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
  w.jobs.push(...Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => ({ id: `box${i}`, status: "running", origin: "delegate", childSessionID: `ses_box${i}`, completionOwner: "manta", engine: "v2" })));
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

test("a machine lost after its link dropped: what it did then is unknown, so it isn't resumed and the failure says so (recovery off)", LONG, async (t) => {
  const w = await handOff(t, { prepareFails: null, start: false });
  const resumed = [];
  w.deps.autoResume = async (job) => void resumed.push(job.id);
  const history = async (sid) => (await w.box.engine(`/api/session/${sid}/message`)).body.data ?? [];
  w.deps.mayRepeat = createRepeatGate({ loadJobs: async () => w.jobs, readHistory: history, folderExists: () => false, check: async () => ({ effect: "none" }), log: { log: () => {}, warn: () => {} } }).mayRepeat;
  w.engine = createDelegateEngine(w.deps);
  const res = await startJob({ prompt: "Send the digest", name: "digest", parentSessionID: PARENT, parentDirectory: w.box.repo, isolation: "worktree", agent: "agent-dev", model: "anthropic/claude-haiku-4-5", actor: "agent" }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const worker = await w.box.worker();
  const job = w.job();
  await until(() => [...worker.tasks.values()].some((a) => a.step === "launch"), 20_000);
  let seq = 1; // (the prompt is the first message)
  const did = (name, input) => {
    const id = `m${++seq}`;
    return worker.part({ convId: job.place.conv ?? `job-${job.id}`, sessionId: job.childSessionID, messageId: id, messageSeq: seq, partId: `${id}:0`, ordinal: 0, rev: 1, final: true, part: { id, type: "assistant", content: [{ type: "tool", name, state: { status: "completed", input, output: "ok" } }] } });
  };
  await did("read", { filePath: "a.txt" });
  await until(async () => JSON.stringify(await history(job.childSessionID)).includes("a.txt"));
  worker.down();
  await did("shell", { command: "python send.py" }); // never reaches the box
  w.box.control({ gone: [w.box.vms()[0].id] });
  await w.box.sweep();
  await until(() => resumed.length + w.calls.synth.length > 0, 20_000);
  assert.ok(!JSON.stringify(await history(job.childSessionID)).includes("send.py"), "the send is not in the record");
  assert.deepEqual(resumed, []);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.job().status, "failed");
  assert.ok(w.calls.synth[0].body.text.includes("Error: the run was cut off — the machine running it was lost. Something may already have been sent."), w.calls.synth[0].body.text);
});

// ---- a follow-up a machine turns down: the task's conversation stays with it ----

const EARLIER = "Rewrote the tokenizer.";

/** A task whose first round ran on a machine, which is now paused; `say` of it is in the coordinator's record. */
async function ranOnMachine(t) {
  const w = await handOff(t, { prepareFails: null, start: false });
  const { box, jobs, deps } = w;
  // the box's history of a session, as the coordinator answers for it
  deps.listMessages = async (sid) => {
    const res = await box.engine(`/api/session/${sid}/message`);
    if (res.status !== 200) throw new Error("session not found");
    return res.body.data.filter((r) => r.type === "assistant").map((r) => ({ info: { id: r.id, role: "assistant" }, parts: r.content.filter((c) => c.type === "text") }));
  };
  deps.redactText = async (s) => s;
  w.engine = createDelegateEngine(deps);
  const res = await startJob({ prompt: "Fix the parser", name: "fix it", parentSessionID: PARENT, parentDirectory: box.repo, isolation: "worktree", agent: "agent-dev", model: "anthropic/claude-haiku-4-5", actor: "agent" }, deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  w.first = res.job.id;
  w.session = res.job.childSessionID;
  const worker = await box.worker();
  await until(() => [...worker.tasks.values()].some((a) => a.step === "launch"), 20_000);
  await worker.part({ convId: jobs[0].place.conv ?? `job-${w.first}`, sessionId: w.session, messageId: "m2", messageSeq: 2, partId: "m2:0", ordinal: 0, rev: 1, final: true, part: { id: "m2", type: "assistant", content: [{ type: "text", text: EARLIER }] } });
  await worker.end(w.first, 1);
  await until(() => jobs[0].status === "done" && jobs[0].completionDelivery !== "pending", 20_000);
  await until(() => box.vms()[0]?.state === "paused");
  /** What the coordinator answers for the task's conversation: the status, and whether the first round's work is in it. */
  w.history = async () => {
    const r = await box.engine(`/api/session/${w.session}/message`);
    return [r.status, JSON.stringify(r.body).includes(EARLIER)];
  };
  w.fillBox = () => jobs.push(...Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => ({ id: `box${i}`, status: "running", origin: "delegate", childSessionID: `ses_box${i}`, completionOwner: "manta", engine: "v2", launchState: "placing-x" })));
  w.freeSlot = () => jobs.splice(jobs.findIndex((j) => j.id === "box0"), 1);
  w.followUp = (id = w.first, more = {}) => w.engine.continueJob(id, { prompt: "also the lexer", sessionID: PARENT, queueIfFull: true, ...more });
  return w;
}

const REFUSALS = {
  "the machine limit, taken by another task": {
    why: /limit|machines/i,
    async make({ box }) {
      assert.equal((await box.submit("j2")).ok, true);
      await box.link.settings({ projects: { "proj-1": { setup: "true" } }, maxMachines: 1, dailyUsd: 30 });
    },
  },
  "a failed wake": {
    why: /freestyle is down/,
    make: ({ box }) => box.control({ fail: { startVm: "freestyle is down", createVm: "freestyle is down" } }),
  },
};

/** The box took the follow-up: it was told the earlier work, and the coordinator no longer answers for the session. */
async function tookItOver(w, why) {
  await until(() => w.calls.send.length === 1, 20_000);
  assert.ok(w.calls.send[0].text.includes(EARLIER), w.calls.send[0].text);
  await until(async () => (await w.history())[0] === 404);
  assert.ok(w.box.logs.some((l) => why.test(l)), `the machine turned it down for that reason: ${w.box.logs.filter((l) => !l.startsWith("info"))}`);
}

for (const [name, refusal] of Object.entries(REFUSALS)) {
  test(`a follow-up turned down by ${name} waits with its conversation, and the box starts it with the earlier work`, LONG, async (t) => {
    const w = await ranOnMachine(t);
    await refusal.make(w);
    w.fillBox();
    const res = await w.followUp();
    assert.deepEqual([res.ok, res.queued], [true, true], JSON.stringify(res));
    await until(async () => (await w.history()).join() === "200,true");
    assert.equal(w.calls.send.length, 0);
    w.freeSlot();
    await w.engine.startQueued();
    await tookItOver(w, refusal.why);
  });

  test(`a follow-up turned down by ${name} with a slot free goes to the box with the earlier work`, LONG, async (t) => {
    const w = await ranOnMachine(t);
    await refusal.make(w);
    const res = await w.followUp();
    assert.equal(res.ok, true, JSON.stringify(res));
    await tookItOver(w, refusal.why);
  });
}

test("a follow-up turned down and then expired in line leaves the box's next round a session the coordinator no longer answers for", LONG, async (t) => {
  const w = await ranOnMachine(t);
  await REFUSALS["a failed wake"].make(w);
  w.fillBox();
  const waiting = await w.followUp();
  assert.equal(waiting.queued, true, JSON.stringify(waiting));
  await until(async () => (await w.history()).join() === "200,true");
  // 24 h in line: it ends without having run
  w.state.now += 25 * 3600_000;
  await w.engine.startQueued();
  await until(() => w.jobs.find((j) => j.id === waiting.job.id)?.status === "failed");
  await until(() => w.jobs.find((j) => j.id === waiting.job.id).completionDelivery !== "pending", 20_000);
  w.freeSlot();
  const res = await w.followUp(waiting.job.id);
  assert.equal(res.ok, true, JSON.stringify(res));
  await until(() => w.calls.send.length === 1, 20_000);
  assert.ok(w.calls.send[0].text.includes(EARLIER), w.calls.send[0].text);
  assert.deepEqual((await w.history())[0], 404);
});
