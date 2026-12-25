#!/usr/bin/env node
// A routine run cut off because OpenCode restarted is resumed once (failed-tasks design, brief 4), on the real pinned OpenCode V2 binary, with the real
// routines engine, job engine, resume, repeat gate and routines-side reads. Only the model (a scripted Anthropic stand-in), tmux and the outside check's
// model call are faked. Two runs are cut by one restart: a project run (a background job) and a headless one in no project. No API spend.
//
//   node scripts/opencode-v2/routine-resume-restart.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server (:8787) are never contacted.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { basicAuthHeader, freePort, sandboxEnv, spawnServe } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { probeEngineDeps } from "./e2e-engine.mjs";
import { createCheck, writeMantaConfig } from "./e2e-check.mjs";

const { results, check } = createCheck({ max: 1500 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), "routine-resume-"));
process.env.MANTA_STATE_HOME = join(root, "state");
const password = "routine-resume-probe";
const env = sandboxEnv(root, { password });
const repo = join(root, "repo");
const other = join(root, "other");
for (const d of [env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME, join(env.XDG_CONFIG_HOME, "opencode"), repo, other]) mkdirSync(d, { recursive: true });
execFileSync("git", ["init", "-q", repo]);

const resumes = [];
const decideFn = (body) => {
  if (!(body.tools ?? []).length) return { kind: "text", text: "title" };
  const all = JSON.stringify(body.messages);
  if (all.includes("OpenCode restarted while you were working")) {
    resumes.push(body);
    return { kind: "text", text: "RESUMED-DONE" };
  }
  if (all.includes("REPROMPT") || all.includes("without calling routine_report")) return { kind: "text", text: "RESUMED-DONE" };
  return { kind: "tool", name: "shell", input: { command: "sleep 300 && echo routine-cmd", timeout: 600000 } };
};
const mock = await startMockAnthropic({ decideFn });
writeMantaConfig(env, mock.url);

const oc = await import("../../src/server/opencode.mjs");
let child;
const port = await freePort();
async function serve() {
  child = spawnServe(await ensureBinary(), port, { cwd: repo, env, logFile: join(root, "serve.log") });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${url}/api/plugin`, { headers: { authorization: basicAuthHeader(password) } })).ok) break;
    } catch {}
    if (i > 600) throw new Error("opencode not ready");
    await sleep(100);
  }
  process.env.MANTA_OPENCODE_PASSWORD = password;
  oc._setApiBase(url);
}
async function kill() {
  const gone = new Promise((r) => child.once("exit", r));
  process.kill(-child.pid, "SIGTERM");
  const pid = child.pid;
  const force = setTimeout(() => process.kill(-pid, "SIGKILL"), 10_000);
  await gone;
  clearTimeout(force);
}

try {
  await serve();
  const delegateMod = await import("../../src/server/delegate.mjs");
  const { createRoutinesEngine } = await import("../../src/server/routines.mjs");
  const { createHandedActions } = await import("../../src/server/work/handedActions.mjs");
  const { createRepeatGate } = await import("../../src/server/work/recovery/repeatGate.mjs");
  const { createOutsideCheck } = await import("../../src/server/work/recovery/outsideCheck.mjs");
  const { createJobLiveness } = await import("../../src/server/jobLiveness.mjs");
  const jobsFile = join(root, "jobs.json");
  const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const windows = [];
  const posted = [];
  let store = null;
  const jobs = () => delegateMod.loadJobs(jobsFile);
  const chat = await oc.createSession({ directory: repo, model: MODEL });
  windows.push({ index: 100, opencodeSessionId: chat.id });

  /** manta-server: a new one after the restart, over the same files. */
  const boot = () => {
    let actions, routines;
    const gate = createRepeatGate({
      loadJobs: jobs,
      readHistory: (sid) => oc.listRawTimeline(sid, { type: "assistant" }),
      listChildSessions: (sid) => oc.listChildSessions(sid),
      folderExists: existsSync,
      check: createOutsideCheck({ ask: async () => JSON.stringify({ effect: "none", evidence: [{ quote: "sleep 300 && echo routine-cmd" }] }), rereadAfterMs: 0 }),
      log: { log() {}, warn: console.warn },
    });
    const engine = delegateMod.createDelegateEngine({
      autoResume: async (job, { cut, sent }) => actions.resumeAfterRestart(job.id, cut, sent),
      mayRepeat: gate.mayRepeat,
      sentBy: gate.sentBy,
      ...probeEngineDeps({ oc, delegate: delegateMod, liveness: createJobLiveness(), jobsFile, home: join(root, "home"), repo, windows }),
      postSynthetic: async (sid, body) => (posted.push({ sid, body }), oc.postSynthetic(sid, body)),
      routineResult: (job) => routines.routineResult(job),
      routineResumes: (job) => routines.routineResumes(job),
      afterJobEnded: (job) => routines.settleFromJob(job),
    });
    actions = createHandedActions({
      jobOf: async (id) => (await jobs()).find((j) => j.id === id) ?? null,
      readSession: async (sid) => {
        const r = await oc.readSession(sid);
        return { state: r.state, directory: r.session?.directory };
      },
      pathExists: async (p) => existsSync(p),
      samePath: (a, b) => a === b,
      branchOf: async () => null,
      continueJob: (id, input) => engine.continueJob(id, input),
      canRedispatch: () => false,
      redispatch: async () => {},
    }, { warn: () => {} });
    routines = createRoutinesEngine({
      load: async () => structuredClone(store),
      save: async (s) => void (store = structuredClone(s)),
      readMemory: async () => "",
      writeMemory: async () => {},
      removeMemory: async () => {},
      oc,
      tmux: { listProjects: async () => [] },
      local: { isDirectory: existsSync, git: async () => ({ stdout: "" }) },
      push: { fireNotify: async () => {} },
      publish: () => {},
      config: async () => ({ routinesConcurrency: 2 }),
      generateText: async () => "",
      schedule: { listJobs: async () => [] },
      contextFiles: async () => [],
      agents: {},
      itemsOfRun: () => [],
      getJob: async (id) => (await jobs()).find((j) => j.id === id) ?? null,
      jobs: { start: (input) => engine.startJob({ ...input, model: MODEL }), stop: (id) => engine.stopJob(id) },
      chats: { projectOf: async (dir) => (dir === repo ? { slug: "app", name: "App" } : null), open: async () => ({ sessionId: chat.id, chatName: "App" }) },
      mayRepeat: gate.mayRepeat,
      sentBy: gate.sentBy,
      cutCommands: (job) => delegateMod.readJobCutCommands(job, { listRawTimeline: (sid, o) => oc.listRawTimeline(sid, o), listInbox: (sid) => oc.listInbox(sid), redactText: async (t) => t }),
    });
    return { engine, routines };
  };

  let box = boot();
  const make = (name, directory) => box.routines.create({ name, prompt: `Do ${name}`, directory, cron: "0 3 1 1 *", access: "read", model: MODEL, rollUp: false });
  const ids = [];
  for (const [name, dir] of [["project run", repo], ["headless run", other]]) {
    const r = await make(name, dir);
    ids.push((await box.routines.runNow(r.id)).run.id);
  }
  await box.routines.drain();
  const run = (id) => store.runs.find((r) => r.id === id);
  const running = async (sid) => (await oc.listRawTimeline(sid, { type: "assistant" })).flatMap((m) => m.content ?? []).some((c) => c.type === "tool" && c.name === "shell" && c.time?.ran);
  for (const id of ids) {
    for (let i = 0; i < 150 && !(await running(run(id).sessionID)); i++) await sleep(200);
    check(`${run(id).routineName}: its command is running`, await running(run(id).sessionID), JSON.stringify(run(id)));
  }
  const sessions = ids.map((id) => run(id).sessionID);

  await kill();
  await serve();
  box = boot(); // manta-server restarted too
  const pass = async () => {
    await box.engine.reconcileV2();
    await box.routines.sweep();
    await box.routines.drain();
  };
  await pass();
  await sleep(delegateMod.LOST_RUN_GRACE_MS + 1000);
  await pass();
  for (let i = 0; i < 150 && resumes.length < 2; i++) {
    await pass(); // the gate's check runs apart from the pass that asked
    await sleep(200);
  }
  check("both resumed requests reach the model", resumes.length === 2, `${resumes.length}`);
  check("each is told the command that was killed", resumes.every((b) => /- sleep 300 && echo routine-cmd/.test(JSON.stringify(b.messages))), JSON.stringify(resumes.map((b) => b.messages.at(-1))));
  for (let i = 0; i < 100 && ids.some((id) => run(id).status === "running"); i++) {
    await sleep(500);
    await pass();
  }
  for (const [i, id] of ids.entries()) {
    const r = run(id);
    check(`${r.routineName}: the one run is done, in the same session, with one report`, r.status === "done" && r.sessionID === sessions[i] && !!r.report && store.runs.filter((x) => x.routineId === r.routineId).length === 1, JSON.stringify([r.status, r.error, r.report]));
  }
  const rounds = (await jobs()).filter((j) => j.continues);
  check("the project run's task was resumed once, and the run follows it", rounds.length === 1 && run(ids[0]).jobId === rounds[0].id, JSON.stringify((await jobs()).map((j) => [j.id, j.status, j.error, j.continues])));
  await pass();
  // (read from each session's history: a later request to the model repeats the whole conversation, the resume message included)
  const sent = await Promise.all(sessions.map(async (sid) => (await oc.listRawTimeline(sid, { type: "user" })).filter((m) => JSON.stringify(m).includes("OpenCode restarted while")).length));
  check("each session got one resume message, and there is no second round", sent.join() === "1,1" && (await jobs()).filter((j) => j.continues).length === 1, JSON.stringify(sent));
} catch (e) {
  check("ran to completion", false, e?.stack ?? e);
} finally {
  if (child && child.exitCode === null) await kill().catch(() => {});
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
