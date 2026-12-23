#!/usr/bin/env node
// A task cut off because OpenCode restarted is resumed once, told which of its commands were killed (#2159), also when the restart changes
// OpenCode's version: the real binaries (one history, one address), delegate engine, job store and Resume; a scripted model, no API spend.
//
//   node scripts/opencode-v2/resume-across-upgrade.e2e.mjs [from] [to]     (default: 2.0.30, the previous release, to the pinned one)
//   …mjs 2.6.7 2.6.7 --other-service     meanwhile another OpenCode service opens the same history: 2.6.7 closes the task's session to every
//                                        later message, and the box marks it again before resuming it
//
// Takes about two minutes: the judge waits out its grace in real time. SAFETY: sandbox only (own port, random password, own HOME/XDG).

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { OPENCODE_V2_VERSION } from "./version.mjs";
import { createCheck, writeMantaConfig } from "./e2e-check.mjs";
import { sleep } from "./shell-kit.mjs";
import { basicAuthHeader, freePort, sandboxEnv, spawnServe } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { ocReadDeps } from "./oc-read-deps.mjs";
import { MODES } from "../../src/server/autonomy.mjs";

const args = process.argv.slice(2);
const OTHER_SERVICE = args.includes("--other-service");
const [FROM = "2.0.30", TO = OPENCODE_V2_VERSION] = args.filter((a) => !a.startsWith("--"));
const { results, check } = createCheck({ max: 1500 });
const root = mkdtempSync(join(tmpdir(), "resume-up-"));
const password = randomBytes(16).toString("hex");
const env = sandboxEnv(root, { password, extra: { ANTHROPIC_API_KEY: "mock" } });
const repo = join(root, "repo");
for (const d of [env.HOME, join(env.XDG_CONFIG_HOME, "opencode"), env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME, repo]) mkdirSync(d, { recursive: true });

const resumed = [];
const decideFn = (body) => {
  const all = JSON.stringify(body.messages);
  if (!all.includes("TASK-MARK")) return { kind: "text", text: "ok" };
  if (all.includes("OpenCode restarted while you were working")) {
    resumed.push(body);
    return { kind: "text", text: "RESUMED-DONE" };
  }
  const n = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result").length;
  if (n === 0) return { kind: "tool", name: "shell", input: { command: "sleep 301 && echo background-cmd", background: true } };
  return { kind: "tool", name: "shell", input: { command: "sleep 302 && echo foreground-cmd", timeout: 600000 } };
};
const mock = await startMockAnthropic({ decideFn });
writeMantaConfig(env, mock.url);

const oc = await import("../../src/server/opencode.mjs");
let child;
const port = await freePort(); // one address across the restart, as on a box
async function serve(version) {
  const bin = await ensureBinary({ version });
  child = spawnServe(bin, port, { cwd: repo, env, logFile: join(root, `serve-${version}.log`) });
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
/** What `systemctl restart` does: the whole group, shells included. */
async function kill() {
  const gone = new Promise((r) => child.once("exit", r));
  process.kill(-child.pid, "SIGTERM");
  const pid = child.pid;
  const force = setTimeout(() => process.kill(-pid, "SIGKILL"), 10_000);
  await gone;
  clearTimeout(force);
}

try {
  await serve(FROM);
  const delegateMod = await import("../../src/server/delegate.mjs");
  const { createHandedActions } = await import("../../src/server/work/handedActions.mjs");
  const { createJobLiveness } = await import("../../src/server/jobLiveness.mjs");
  const jobsFile = join(mkdtempSync(join(tmpdir(), "resume-jobs-")), "jobs.json");
  const windows = [];
  const posted = [];
  const cuts = [];
  const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const makeEngine = () => {
    let actions;
    const engine = delegateMod.createDelegateEngine({
      autoResume: async (job, { cut }) => (cuts.push(cut), actions.resumeAfterRestart(job.id, cut)),
      redactText: async (t) => t,
      load: () => delegateMod.loadJobs(jobsFile),
      save: (jobs) => delegateMod.saveJobs(jobs, jobsFile),
      publish: () => {},
      liveness: createJobLiveness(),
      autonomyPolicy: async () => ({ ...MODES.balanced }),
      home: join(root, "home"),
      listProjects: async () => [{ tmuxSession: "probe", defaultCwd: repo, windows: windows.map((w) => ({ ...w, paneCurrentPath: repo })) }],
      newWindow: async ({ existingSessionId }) => {
        const index = 10 + windows.length;
        windows.push({ index, opencodeSessionId: existingSessionId });
        return { sessionId: existingSessionId, windowIndex: index };
      },
      killWindow: async () => {},
      stampOwner: async () => {},
      getWindowOption: async () => "job",
      clearProgress: async () => {},
      readProgress: async () => null,
      listMessages: (sid) => oc.listMessages(sid),
      abortSession: (sid) => oc.abortSession(sid),
      rejectQuestion: (a) => oc.rejectQuestion(a),
      listQuestions: (sid) => oc.listQuestions(sid),
      listPermissions: (sid) => oc.listPermissions(sid),
      ...ocReadDeps(oc),
      cancelInboxItem: (sid, id) => oc.cancelInboxItem(sid, id),
      createChildSession: (i) => oc.createSession(i),
      moveSession: (sid, dir) => oc.moveSession(sid, dir),
      sendChildPrompt: (i) => oc.sendPrompt(i),
      sessionExists: (sid) => oc.sessionExists(sid),
      deliver: async () => undefined,
      postSynthetic: async (sid, body) => (posted.push({ sid, body }), oc.postSynthetic(sid, body)),
      openCommandWindows: () => [],
      oc,
    });
    actions = createHandedActions(
      {
        jobOf: async (id) => (await delegateMod.loadJobs(jobsFile)).find((j) => j.id === id) ?? null,
        readSession: async (sid) => {
          const r = await oc.readSession(sid);
          return { state: r.state, directory: r.session?.directory };
        },
        pathExists: async () => true,
        samePath: (a, b) => a === b,
        branchOf: async () => null,
        continueJob: (id, input) => engine.continueJob(id, input),
        canRedispatch: () => false,
        redispatch: async () => {},
      },
      { warn: () => {} },
    );
    return engine;
  };
  const jobs = () => delegateMod.loadJobs(jobsFile);
  let engine = makeEngine();
  const parent = await oc.createSession({ directory: repo, model: MODEL });
  windows.push({ index: 100, opencodeSessionId: parent.id });
  const started = await engine.startJob({ prompt: "TASK-MARK run the two commands", name: "cut-task", parentSessionID: parent.id, parentDirectory: repo, model: MODEL, permission: [{ permission: "*", pattern: "**", action: "allow" }] });
  const sid = started.job?.childSessionID;
  check("the task started on " + FROM, started.ok && !!sid, JSON.stringify(started));
  const running = async () => {
    const t = await oc.listRawTimeline(sid, { type: "assistant" });
    const calls = t.flatMap((m) => m.content ?? []).filter((c) => c.type === "tool" && c.name === "shell");
    return calls.length === 2 && calls[1].time?.ran;
  };
  for (let i = 0; i < 100 && !(await running()); i++) await sleep(200);
  check("its background and foreground commands are running", await running());
  await kill();
  if (OTHER_SERVICE) {
    const bin = await ensureBinary({ version: TO });
    execFileSync(bin, ["service", "start"], { env, cwd: repo, timeout: 30_000 });
    await sleep(9000);
    execFileSync(bin, ["service", "stop"], { env, cwd: repo, timeout: 30_000 });
  }
  await serve(TO);
  if (OTHER_SERVICE) {
    const mark = (await oc.readSession(sid)).session?.metadata?.codemodeAgent;
    check("the other service closed the task's session", mark?.closed === true, JSON.stringify(mark));
  }
  engine = makeEngine(); // manta-server restarted by the update too
  await engine.reconcileV2();
  await sleep(delegateMod.LOST_RUN_GRACE_MS + 1000); // the judge's grace, in real time (a moved clock would date the resumed round in the future)
  await engine.reconcileV2();
  let all = await jobs();
  const old = all.find((j) => j.id === started.job.id);
  const round = all.find((j) => j.continues === started.job.id);
  check("the cut round is failed as cut off and resumed once", old?.status === "failed" && !!round && old.supersededBy === round.id, JSON.stringify(all.map((j) => [j.id, j.status, j.error, j.continues, j.completionDelivery])));
  check("the same session", round?.childSessionID === sid);
  console.log("  killed commands listed:", JSON.stringify(cuts));
  check("both killed commands are listed", cuts.length === 1 && cuts[0]?.some((c) => c.includes("background-cmd")) && cuts[0]?.some((c) => c.includes("foreground-cmd")), JSON.stringify(cuts));
  for (let i = 0; i < 150 && resumed.length === 0; i++) await sleep(200);
  check("the resumed request reaches the model, with the list", resumed.length >= 1 && JSON.stringify(resumed[0].messages).includes("foreground-cmd"), `${resumed.length}`);
    for (let i = 0; i < 100 && (await oc.listActiveSessionIds()).includes(sid); i++) await sleep(200);
  await engine.reconcileV2();
  await sleep(500);
  await engine.reconcileV2();
  all = await jobs();
  const done = all.find((j) => j.id === round?.id);
  check("the resumed round finishes", done?.status === "done", JSON.stringify(done && [done.status, done.error, done.result]));
  await sleep(2000);
  const inParent = (await oc.listRawTimeline(parent.id, { type: "synthetic" })).concat(await oc.listInbox(parent.id));
  check("the chat gets exactly one result (the box's), none from OpenCode itself", posted.length === 1 && !inParent.some((r) => (r.metadata ?? r.payload?.metadata)?.source === "subagent" && !(r.metadata ?? r.payload?.metadata)?.manta && !String(r.text ?? r.payload?.text).startsWith("[background job")), JSON.stringify(inParent).slice(0, 900));
  check("no second resume", (await jobs()).filter((j) => j.continues).length === 1);
} catch (e) {
  check("ran to completion", false, e?.stack ?? e);
} finally {
  if (child && child.exitCode === null) await kill().catch(() => {});
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
