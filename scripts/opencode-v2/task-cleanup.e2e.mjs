#!/usr/bin/env node
// A task waits for its own commands (docs/reviews/2026-12-23-fix-design-task-waits-for-its-commands.md), and its folder goes when its work is
// really over (no-trash design 2026-12-22, brief B2), against the REAL pinned OpenCode binary: the real
// delegate engine, the real shell list, real git worktrees, a real job store file and the real /proc check. Only the model (mock-anthropic.mjs,
// no API spend) and tmux are stand-ins; each stand-in window runs a real process in its folder, as the chat window's holder shell does.
//
//   node scripts/opencode-v2/task-cleanup.e2e.mjs            (the first case waits 60 s for its command; the whole run takes about 8 min)

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { sandboxEnv, startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { createChecker } from "./smoke-check.mjs";
import { ocReadDeps } from "./oc-read-deps.mjs";

const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
const { results, check } = createChecker();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...a], { encoding: "utf8" });

// The model. A task whose prompt says CMD=<…> starts that command in the background and ends its turn. When the command's end wakes it, it runs
// the next one (CHECKS=<n> in the prompt), then commits a file and ends again. SUB=<…> has a subagent start the command. SLOW holds the reply
// after the command starts (a task that is working). A session woken by a removed command is answered slowly, so the box's interrupt comes first.
const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"));
const COMMIT = "echo done >> out.txt && git add out.txt && git -c user.name=t -c user.email=t@t commit -qm done";
const run = (command) => ({ kind: "tool", name: "shell", input: { command, description: command === COMMIT ? "commit" : "gate", background: command !== COMMIT } });
let mock;
mock = await startMockAnthropic({
  decideFn: (body) => {
    mock?.setDelay(0);
    const tools = (body.tools ?? []).map((t) => t.name);
    const last = body.messages.at(-1);
    if (!tools.includes("shell")) return { kind: "text", text: "ok" };
    const all = body.messages.filter((m) => m.role === "user").map(textOf).join("\n");
    if ((last.content ?? []).some?.((c) => c.type === "tool_result")) {
      const call = body.messages.at(-2)?.content?.find?.((c) => c.type === "tool_use");
      if (call?.input?.command === COMMIT) return { kind: "text", text: "all done, committed" };
      if (/SLOW/.test(all)) mock.setDelay(20_000);
      return { kind: "text", text: "waiting for the run…" };
    }
    const text = textOf(last);
    if (/no longer running|restarted while you were working/.test(text)) return run(COMMIT);
    // (READLATE: the answer takes a while, so the box's look ends while the turn still runs)
    if (/also check the docs READLATE/.test(text)) {
      mock.setDelay(6000);
      return { kind: "text", text: "read your message" };
    }
    if (/also check the docs/.test(text)) return { kind: "text", text: "read your message" };
    const sub = /SUB=<([^>]*)>/.exec(text)?.[1];
    if (sub) return { kind: "tool", name: "subagent", input: { agent: "general", description: "review", prompt: `CMD=<${sub}>` } };
    const cmd = /CMD=<([^>]*)>/.exec(text)?.[1];
    if (cmd) return run(cmd);
    // OpenCode 2.6.7 wraps the result as <background-result kind="shell">; 2.0.30 used <shell id="…">
    if (/<shell id=|<background-result kind="shell"/.test(text) && /state="completed"/.test(text)) {
      if (/WAKELATE/.test(all)) mock.setDelay(20_000); // the woken turn works long enough for OpenCode to die in it
      const first = /CMD=<([^>]*)>/.exec(all)?.[1];
      const done = all.split('state="completed"').length - 1;
      return done < Number(/CHECKS=(\d+)/.exec(all)?.[1] ?? 1) ? run(first) : run(COMMIT);
    }
    if (/NotFoundError/.test(text)) {
      mock.setDelay(5000);
      return { kind: "text", text: "woken after a removal" };
    }
    return { kind: "text", text: "ok" };
  },
});

const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
// (a task's own session is a child of the lead's chat: without this depth it can't start subagents at all)
const config = { experimental: { subagent_depth: 2 }, provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } };
const sb = await startSandbox({ binary, dirs: ["repo"], config, env: { ANTHROPIC_API_KEY: "mock" } });
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const oc = await import("../../src/server/opencode.mjs");
oc._setApiBase(sb.url);
const local = await import("../../src/server/local.mjs");
const { gitRun } = await import("../../src/server/gitExec.mjs");
const { scanHeldPaths } = await import("../../src/server/tempFolderGc.mjs");
const { createJobLiveness } = await import("../../src/server/jobLiveness.mjs");
const { createHandedActions } = await import("../../src/server/work/handedActions.mjs");
let delegate = await import("../../src/server/delegate.mjs");

const repo = sb.dirs.repo;
git(repo, "init", "-q", "-b", "main");
git(repo, "commit", "-q", "--allow-empty", "-m", "init");
const parent = (await oc.createSession({ directory: repo, title: "lead", permission: [{ permission: "*", pattern: "*", action: "allow" }] })).id;

// ---- the engine over a real store file; `ctl` breaks a read or slows a removal ----
const jobsFile = join(mkdtempSync(join(tmpdir(), "task-cleanup-jobs-")), "jobs.json");
const ctl = { shellListDown: false, removing: null, sendFails: false, removeFails: false, onList: null, now: 0 };
const windows = [];
let server = null; // an OpenCode this script restarted
const results_ = [];
function deps() {
  return {
    load: () => delegate.loadJobs(jobsFile),
    save: (jobs) => delegate.saveJobs(jobs, jobsFile),
    storePath: jobsFile,
    now: () => Date.now() + ctl.now,
    publish: () => {},
    listProjects: async () => [{ tmuxSession: "e2e", defaultCwd: repo, windows: windows.map((w) => ({ index: w.index, opencodeSessionId: w.session, paneCurrentPath: w.cwd })) }],
    newWindow: async ({ existingSessionId, cwd }) => {
      const index = windows.length + 1 + results_.length + Math.floor(Math.random() * 1e6);
      windows.push({ index, session: existingSessionId, cwd, holder: spawn("sleep", ["infinity"], { cwd, stdio: "ignore" }) });
      return { sessionId: existingSessionId, windowIndex: index };
    },
    killWindow: async ({ windowIndex }) => {
      const at = windows.findIndex((w) => w.index === windowIndex);
      if (at !== -1) windows.splice(at, 1)[0].holder.kill();
    },
    getWindowOption: async () => "job",
    stampOwner: async () => {},
    clearProgress: async () => {},
    readProgress: async () => null,
    listMessages: (sid) => oc.listMessages(sid),
    abortSession: (sid) => oc.abortSession(sid),
    ...ocReadDeps(oc),
    // ("slow": the real reader giving up on an OpenCode that does not answer in its time)
    // the box's own Resume of a cut run, as index.mjs wires it (`resumeAfterRestart`)
    autoResume: (job, { cut }) =>
      createHandedActions({
        jobOf,
        readSession: async (sid) => {
          const r = await oc.readSession(sid);
          return { state: r.state, directory: r.session?.directory ?? r.session?.location?.directory };
        },
        pathExists: existsSync,
        samePath: (a, b) => realpathSync(a) === realpathSync(b),
        branchOf: async (dir) => git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(),
        continueJob: (id, input) => delegate.continueJob(id, input, deps()),
        canRedispatch: () => false,
        redispatch: async () => ({ ok: false }),
      }).resumeAfterRestart(job.id, cut),
    listRunningShells: async (directory) => {
      if (ctl.onList?.directory === directory) {
        const { during } = ctl.onList;
        ctl.onList = null;
        const listed = await oc.listRunningShells({ directory });
        await during();
        return listed;
      }
      if (ctl.shellListDown === "slow") return sleep(4000).then(() => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
      if (ctl.shellListDown) throw new Error("shell list is down");
      return oc.listRunningShells({ directory });
    },
    removeShell: (shell) => {
      if (ctl.removeFails) throw new Error("the box went down");
      return oc.removeShell(shell);
    },
    heldPaths: scanHeldPaths,
    redactText: async (t) => t,
    createChildSession: (i) => oc.createSession(i),
    moveSession: (sid, dir) => oc.moveSession(sid, dir),
    sendChildPrompt: async (i) => {
      if (ctl.sendFails) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      return oc.sendPrompt(i);
    },
    gitAddWorktree: (i) => local.gitAddWorktree(i),
    gitRemoveWorktree: async (i) => {
      await ctl.removing?.();
      return local.gitRemoveWorktree(i, { unlockManta: true });
    },
    gitRun,
    sessionExists: (sid) => oc.sessionExists(sid),
    deleteSession: (sid) => oc.deleteSessionRaw(sid),
    postSynthetic: (sid, body) => {
      results_.push(body);
      return oc.postSynthetic(sid, body);
    },
    openCommandWindows: () => [],
    oc,
  };
}

const jobOf = async (id) => (await delegate.loadJobs(jobsFile)).find((j) => j.id === id);
/** The box's two timers: the settle pass, and the sweep's retry of a result not yet delivered. */
const pass = async () => {
  await delegate.retryPendingDeliveries(deps());
  await delegate.reconcileV2Jobs(deps());
};
async function until(label, pred, { ms = 90_000, settle = true } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (settle) await pass();
    if (await pred()) return true;
    await sleep(500);
  }
  const rows = (await delegate.loadJobs(jobsFile)).filter((j) => j.cleanedUp !== true).map((j) => [j.name, j.status, j.cleanedUp, j.cleanupReason, j.completionDelivery]);
  check(`(timeout) ${label}`, false, JSON.stringify(rows));
  return false;
}
const shellsOf = async (job) => (await oc.listRunningShells({ directory: job.worktree })).filter((s) => s.sessionID === job.childSessionID && s.status === "running");
const gone = async (id) => {
  const j = await jobOf(id);
  return j.cleanedUp === true && !existsSync(j.worktree) && !windows.some((w) => w.session === j.childSessionID);
};
const kept = async (id) => {
  const j = await jobOf(id);
  return j.cleanedUp !== true && existsSync(j.worktree);
};
let n = 0;
async function start(cmd, extra = {}, words = "", prompt = `${words}CMD=<${cmd}>`) {
  const name = `task-${++n}`;
  const res = await delegate.startJob({ prompt, name, parentSessionID: parent, parentDirectory: repo, model: MODEL, ...extra }, deps());
  if (!res.ok) throw new Error(res.error);
  return res.job.id;
}
const ended = (id) => until(`task ${id} ended`, async () => (await jobOf(id)).status !== "running");
const branchExists = (name) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").includes(name);

const active = async (sid) => (await oc.listActiveSessionIds()).includes(sid);
const messages = async (sid) => JSON.stringify(await oc.listRawTimeline(sid));
const assistantTexts = async (sid) => (await oc.listRawTimeline(sid, { type: "assistant" })).flatMap((r) => (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text));
const listedIn = async (dir) => (await oc.listRunningShells({ directory: dir })).filter((s) => s.status === "running");
const resultsOf = (id) => results_.filter((r) => r.metadata?.manta?.jobId === id);
const alive = (pattern) => {
  try {
    return execFileSync("pgrep", ["-f", "--", pattern], { encoding: "utf8" }).trim().split("\n").length;
  } catch {
    return 0;
  }
};
const waiting = async (id) => {
  const ok = await until(`task ${id} waits for its command`, async () => ((await jobOf(id)).commandWait?.commands?.length ?? 0) > 0);
  return ok ? jobOf(id) : null;
};
const passes = async (n = 3) => {
  for (let i = 0; i < n; i++) await pass();
};
/** One look with the clock moved `min` minutes on: the hour is measured from OpenCode's own turn end. An end it causes is let finish first. */
const later = async (min) => {
  ctl.now = min * 60_000;
  await passes(1);
  for (let i = 0; i < 100 && (await delegate.loadJobs(jobsFile)).some((x) => x.completionDelivery === "pending"); i++) await sleep(100);
  ctl.now = 0;
};
/** A folder refused once (a process still dying, another command in it) is tried again after 5 min: the clock is moved past that. */
const goneInTime = async (label, id) => {
  ctl.now = 3 * 3600_000;
  await until(label, () => gone(id), { ms: 30_000 });
  ctl.now = 0;
};
const done = (id) => until(`task ${id} done`, async () => (await jobOf(id)).status !== "running" && resultsOf(id).length === 1);

try {
  console.log("\n[1] a 60 s check: one result, sent after it, with the task's real last message and commit");
  const a = await start("sleep 60; echo gate");
  let j = await waiting(a);
  const startedAt = Date.now();
  check("the task stays running while its command runs", j.status === "running" && (await shellsOf(j)).length === 1 && resultsOf(a).length === 0, j.status);
  const written = statSync(jobsFile).mtimeMs;
  await passes(4);
  check("waiting, four more passes don't rewrite the job store", statSync(jobsFile).mtimeMs === written);
  await until("the 60 s task done", async () => (await jobOf(a)).status !== "running" && resultsOf(a).length === 1, { ms: 120_000 });
  j = await jobOf(a);
  check("one result, sent after the command ended", resultsOf(a).length === 1 && Date.now() - startedAt > 45_000 && j.status === "done", `${j.status} after ${Math.round((Date.now() - startedAt) / 1000)} s`);
  check("it carries the task's real last message, and nothing about commands", resultsOf(a)[0].text.includes("all done, committed") && !/Still running|Stopped/.test(resultsOf(a)[0].text), resultsOf(a)[0].text);
  await until("folder of the 60 s task gone", () => gone(a));
  check("folder and window go; the branch keeps the commit", (await gone(a)) && git(repo, "log", "--format=%s", "-1", j.branch).trim() === "done");

  console.log("\n[2] three checks in a row, 25 min each by moved clock: none stopped");
  const b = await start("sleep 6; echo check CHECKS=3", {}, "CHECKS=3 ");
  const turnEnds = new Set();
  await until("three waits", async () => {
    const w = (await jobOf(b)).commandWait;
    if (w?.commands?.length && !turnEnds.has(w.idleSince)) {
      turnEnds.add(w.idleSince);
      await later(25);
      check(`check ${turnEnds.size}: still running 25 min after its turn ended`, (await jobOf(b)).status === "running" && (await shellsOf(await jobOf(b))).length === 1);
    }
    return (await jobOf(b)).status !== "running";
  });
  await done(b);
  check("three waits, one result with the last message, nothing stopped", turnEnds.size === 3 && resultsOf(b).length === 1 && resultsOf(b)[0].text.includes("all done, committed") && !resultsOf(b)[0].text.includes("Stopped"), `${turnEnds.size} waits`);

  console.log("\n[3] at the hour: a plain command, one with children, one that ignores the signal");
  const other = (await oc.createSession({ directory: repo, title: "other", permission: [{ permission: "*", pattern: "*", action: "allow" }] })).id;
  for (const [name, command, pattern] of [
    ["plain", "sleep 7001; echo x", "sleep 7001"],
    ["with children", "(sleep 7002 & sleep 7002 & wait) | cat", "sleep 7002"],
    ["ignoring the signal", 'trap "" TERM INT HUP; while true; do sleep 0.7003; done', "0.7003"],
  ]) {
    const id = await start(command);
    j = await waiting(id);
    await later(61);
    await done(id);
    const text = resultsOf(id)[0]?.text ?? "";
    check(`${name}: ends normally with its last message and one line naming the command`, (await jobOf(id)).status === "done" && text.split("\n").filter((l) => l.startsWith("Stopped after waiting for it: `")).length === 1 && text.includes(command) && text.includes("waiting for the run"), text);
    await until(`${name}: processes gone`, async () => alive(pattern) === 0, { ms: 10_000, settle: false });
    await sleep(6000);
    check(`${name}: processes gone, nothing listed, no turn follows`, alive(pattern) === 0 && (await shellsOf(j)).length === 0 && !(await active(j.childSessionID)) && !(await assistantTexts(j.childSessionID)).includes("woken after a removal"), await messages(j.childSessionID).then((m) => m.slice(-600)));
    await goneInTime(`${name}: folder gone`, id);
    check(`${name}: the folder goes`, await gone(id));
  }

  console.log("\n[4] Stop while waiting and while working; another session's command in the same folder survives");
  for (const mode of ["waiting", "working"]) {
    const id = await start(mode === "working" ? "sleep 7110" : "sleep 7111", {}, mode === "working" ? "SLOW " : "");
    await until(`${mode}: command running`, async () => (await shellsOf(await jobOf(id))).length === 1, { settle: false });
    if (mode === "waiting") await waiting(id);
    j = await jobOf(id);
    await oc.sendPrompt({ sessionId: other, text: "hello" });
    const theirs = await fetch(`${sb.url}/api/shell?location%5Bdirectory%5D=${encodeURIComponent(j.worktree)}`, { method: "POST", headers: { authorization: sb.auth, "content-type": "application/json" }, body: JSON.stringify({ command: "sleep 7200", cwd: j.worktree, timeout: 0, metadata: { sessionID: other } }) });
    check(`${mode}: another session's command started in the same folder`, theirs.ok, String(theirs.status));
    if (mode === "working") check("the task is working", await active(j.childSessionID));
    const res = await delegate.stopJob(id, deps());
    await until(`${mode}: result`, async () => resultsOf(id).length === 1);
    check(`${mode}: stopped, and the result says its command was stopped with it`, res.ok && resultsOf(id)[0].text.includes("Stopped with it: `sleep 711"), resultsOf(id)[0]?.text);
    await sleep(6000);
    check(`${mode}: its command is gone, the other one still runs, no turn follows`, alive("^sleep 711[01]$") === 0 && alive("^sleep 7200$") === 1 && !(await active(j.childSessionID)) && !(await assistantTexts(j.childSessionID)).includes("woken after a removal"));
    execFileSync("pkill", ["-f", "^sleep 7200$"]);
    await goneInTime(`${mode}: folder gone`, id);
    check(`${mode}: folder gone`, await gone(id));
  }

  console.log("\n[5] delegate_send and an answered question during the wait: read at once, same round, one result");
  const c = await start("sleep 25; echo gate");
  j = await waiting(c);
  const sent = await delegate.steerOwnedJob(c, { prompt: "also check the docs", sessionID: parent }, deps());
  await until("the message was read", async () => (await assistantTexts(j.childSessionID)).includes("read your message"), { ms: 10_000, settle: false });
  check("delegate_send: taken and read at once, while the command still runs", sent.ok === true && (await assistantTexts(j.childSessionID)).includes("read your message") && (await shellsOf(j)).length === 1, JSON.stringify(sent));
  await passes(2);
  const answered = await delegate.deliverToTask(c, "Answer from the user: also check the docs", {}, deps());
  await until("the answer was read", async () => (await assistantTexts(j.childSessionID)).filter((t) => t === "read your message").length === 2, { ms: 10_000, settle: false });
  check("an answered question: sent into the session", answered.delivery === "steer", JSON.stringify(answered));
  await done(c);
  check("same round, one result", resultsOf(c).length === 1 && (await delegate.loadJobs(jobsFile)).filter((x) => x.childSessionID === j.childSessionID).length === 1);

  console.log("\n[6] a list that fails or does not answer: held; at the hour it ends and says so");
  for (const how of ["failing", "slow"]) {
    const id = await start("sleep 7300");
    j = await waiting(id);
    ctl.shellListDown = how === "slow" ? "slow" : true;
    await later(2);
    await later(59);
    check(`${how}: held while the list can't be read`, (await jobOf(id)).status === "running" && resultsOf(id).length === 0 && alive("^sleep 7300$") === 1);
    await later(61);
    await until(`${how}: result`, async () => resultsOf(id).length === 1, { settle: false });
    check(`${how}: ends at the hour and says it couldn't check`, (await jobOf(id)).status === "done" && resultsOf(id)[0].text.includes("Couldn't check for commands still running"), resultsOf(id)[0]?.text);
    ctl.shellListDown = false;
    ctl.now = 61 * 60_000;
    await until(`${how}: stopped once readable`, async () => alive("^sleep 7300$") === 0);
    ctl.now = 0;
    check(`${how}: the command is stopped once the list is readable again`, alive("^sleep 7300$") === 0 && !(await jobOf(id)).stopOwed);
    await until(`${how}: folder gone`, () => gone(id));
  }

  {
    const id = await start("sleep 7301");
    j = await waiting(id);
    process.kill(sb.pid, "SIGSTOP");
    try {
      ctl.now = 61 * 60_000;
      await passes(1);
      ctl.now = 0;
      check("OpenCode answering nothing, past the hour: not ended, not stopped", (await jobOf(id)).status === "running" && resultsOf(id).length === 0 && alive("^sleep 7301$") === 1);
    } finally {
      process.kill(sb.pid, "SIGCONT");
    }
    await later(61);
    await until("stalled OpenCode: result", async () => resultsOf(id).length === 1, { settle: false });
    check("once it answers again, the task ends at the hour", resultsOf(id)[0].text.includes("Stopped after waiting for it: `sleep 7301`") && alive("^sleep 7301$") === 0, resultsOf(id)[0]?.text);
    await goneInTime("stalled OpenCode: folder gone", id);
  }

  console.log("\n[7] 16 min of waiting isn't stalled; a routine with a 30 min limit ends by rule 3");
  const liveness = createJobLiveness({ now: () => Date.now() + ctl.now });
  const sweep = () => delegate.sweepDelegateJobs({ ...deps(), liveness }, { settle: false });
  const s = await start("sleep 7400");
  await waiting(s);
  const r = await start("sleep 7401", { routine: { routineId: "r2", runId: "run2" }, maxDurationMinutes: 30 });
  await waiting(r);
  await sweep();
  ctl.now = 16 * 60_000 + 5000;
  await sweep();
  check("16 min of waiting: not stalled", (await jobOf(s)).status === "running" && (await jobOf(r)).status === "running");
  ctl.now = 31 * 60_000;
  await sweep();
  ctl.now = 0;
  await until("routine run ended", async () => resultsOf(r).length === 1, { settle: false });
  check("the routine run ends normally at its 30 min limit, its command stopped and named", (await jobOf(r)).status === "done" && resultsOf(r)[0].text.includes("Stopped after waiting for it: `sleep 7401`") && alive("^sleep 7401$") === 0, resultsOf(r)[0]?.text);
  check("the other task still waits", (await jobOf(s)).status === "running" && alive("^sleep 7400$") === 1);
  await delegate.stopJob(s, deps());
  await until("stopped", () => gone(s));

  console.log("\n[8] a tracker review whose subagent started the command");
  const tracker = { itemId: "itm_1", labelId: "lab_1", label: "review", round: 1, dispatchId: "d_1", project: "e2e" };
  const t = await start("", { tracker }, "", "SUB=<sleep 20; echo review>");
  await until("the review waits", async () => ((await jobOf(t)).commandWait?.commands?.length ?? 0) > 0);
  check("held while the subagent's command runs", (await jobOf(t)).status === "running" && resultsOf(t).length === 0, (await jobOf(t)).status);
  await until("review done", async () => (await jobOf(t)).status !== "running" && resultsOf(t).length === 1, { ms: 150_000 });
  j = await jobOf(t);
  check("one result after the command ended, nothing stopped", j.status === "done" && resultsOf(t).length === 1 && alive("^sleep 20$") === 0 && !resultsOf(t)[0].text.includes("Stopped"), resultsOf(t)[0]?.text);
  await until("review folder gone", () => gone(t));
  const u = await start("", { tracker: { ...tracker, dispatchId: "d_2" } }, "", "SUB=<sleep 7500>");
  await until("the second review waits", async () => ((await jobOf(u)).commandWait?.commands?.length ?? 0) > 0);
  await later(61);
  await until("second review result", async () => resultsOf(u).length === 1);
  await sleep(6000);
  check("at the hour the subagent's command is stopped and named, and no turn follows", resultsOf(u)[0].text.includes("Stopped after waiting for it: `sleep 7500`") && alive("^sleep 7500$") === 0 && (await oc.listActiveSessionIds()).length === 0, resultsOf(u)[0].text);
  await until("second review folder gone", () => gone(u));

  console.log("\n[9] the box restarts during the wait, and between the end's write and its stop");
  const restart = async (tag) => (delegate = await import(`../../src/server/delegate.mjs?${tag}`)); // a fresh engine: nothing in memory, the same store file
  const f = await start("sleep 7600");
  await waiting(f);
  await restart("box-restart");
  await passes();
  check("after a box restart the wait goes on", (await jobOf(f)).status === "running" && alive("^sleep 7600$") === 1);
  ctl.removeFails = true;
  ctl.now = 61 * 60_000;
  await passes(1);
  ctl.now = 0;
  await sleep(1000);
  j = await jobOf(f);
  check("ended with the stop still owed", j.status === "done" && j.stopOwed?.why === "wait" && alive("^sleep 7600$") === 1, JSON.stringify({ status: j.status, owed: j.stopOwed }));
  ctl.removeFails = false;
  await restart("box-restart-2");
  ctl.now = 61 * 60_000;
  await until("stop done after restart", async () => alive("^sleep 7600$") === 0);
  ctl.now = 0;
  check("after the restart the settle pass stops it", alive("^sleep 7600$") === 0 && !(await jobOf(f)).stopOwed);
  await until("folder gone", () => gone(f));

  console.log("\n[10] the command list is unreadable while a task's command runs and ends");
  ctl.shellListDown = true;
  const g2 = await start("sleep 3");
  await sleep(8000);
  await passes();
  ctl.shellListDown = false;
  await done(g2);
  check("carries on and ends as usual", resultsOf(g2)[0].text.includes("all done, committed"));
  await until("folder gone", () => gone(g2));

  console.log("\n[11] a follow-up sent while the folder is being removed");
  let release;
  let removing;
  const inRemoval = new Promise((done) => (removing = done));
  const e = await start("sleep 5");
  ctl.removing = () => {
    removing();
    return new Promise((done) => (release = done));
  };
  await Promise.race([until("removal of the follow-up task started", async () => !!release, { ms: 60_000 }), inRemoval]);
  j = await jobOf(e);
  const follow = delegate.continueJob(e, { prompt: "one more thing", sessionID: parent }, deps());
  ctl.removing = null;
  await sleep(300);
  release();
  const res = await follow;
  check("the follow-up is accepted", res.ok === true, JSON.stringify(res));
  check("and has its folder back, on the same branch", existsSync(j.worktree) && git(j.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim() === j.branch);
  await ended(res.job.id);
  await until("follow-up folder gone", () => gone(res.job.id));
  check("which goes when that round is over", await gone(res.job.id));

  console.log("\n[12] OpenCode restarts during the wait, clean and killed: one message, the task carries on, one result");
  const port = new URL(sb.url).port;
  const serve = async () => {
    const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", port], { cwd: sb.projectDir, env: sandboxEnv(sb.root, { password: sb.password, extra: { ANTHROPIC_API_KEY: "mock" } }), stdio: "ignore" });
    await until("opencode back", async () => fetch(`${sb.url}/api/plugin`, { headers: { authorization: sb.auth } }).then((r) => r.ok, () => false), { settle: false });
    return child;
  };
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const pattern = signal === "SIGKILL" ? "^sleep 100001$" : "^sleep 100002$";
    // (OpenCode 2.6.7 takes its shells down when killed: the command that must outlive it leaves its session)
    const id = await start(signal === "SIGKILL" ? "setsid sleep 100001 & wait" : "sleep 100002");
    j = await waiting(id);
    process.kill(server?.pid ?? sb.pid, signal);
    await sleep(1500);
    await passes();
    check(`${signal}: still waiting while OpenCode is down`, (await jobOf(id)).status === "running" && resultsOf(id).length === 0);
    server = await serve();
    await done(id);
    const told = (await messages(j.childSessionID)).split("Commands you started in the background are no longer running").length - 1;
    check(`${signal}: told once, carried on, one result`, told === 1 && (await jobOf(id)).status === "done" && resultsOf(id).length === 1 && resultsOf(id)[0].text.includes("all done, committed") && (await delegate.loadJobs(jobsFile)).filter((x) => x.childSessionID === j.childSessionID).length === 1, `told ${told}; ${resultsOf(id)[0]?.text}`);
    if (signal === "SIGKILL") {
      // the command outlives a killed OpenCode, unlisted: the folder is kept while a process is in it
      check("SIGKILL: its folder is kept while the process lives", alive(pattern) === 1 && (await kept(id)));
      execFileSync("pkill", ["-f", pattern]);
      ctl.now = 6 * 60_000;
    }
    await until(`${signal}: folder gone`, () => gone(id));
    ctl.now = 0;
  }

  console.log("\n[R1] a message accepted while the box looks at the task at its hour");
  for (const via of ["delegate_send", "an answer"]) {
    const id = await start(via === "delegate_send" ? "sleep 7801" : "sleep 7802");
    j = await waiting(id);
    let out;
    ctl.onList = {
      directory: j.worktree,
      during: async () => {
        out = via === "delegate_send" ? await delegate.steerOwnedJob(id, { prompt: "also check the docs READLATE", sessionID: parent }, deps()) : await delegate.deliverToTask(id, "also check the docs READLATE", {}, deps());
        for (let i = 0; i < 40 && !(await active(j.childSessionID)); i++) await sleep(50);
      },
    };
    await later(61);
    check(`${via}: accepted during the hour's look, and the task is held`, (out?.ok === true || out?.delivery === "steer") && (await jobOf(id)).status === "running" && resultsOf(id).length === 0, JSON.stringify(out));
    await until(`${via}: its turn is over`, async () => (await assistantTexts(j.childSessionID)).includes("read your message") && !(await active(j.childSessionID)), { settle: false });
    await passes(1);
    await later(61); // the command still runs: the hour after that turn
    await until(`${via}: result`, async () => resultsOf(id).length === 1, { settle: false });
    check(`${via}: the message is answered in the one result`, resultsOf(id).length === 1 && resultsOf(id)[0].text.includes("read your message"), resultsOf(id)[0]?.text);
    await goneInTime(`${via}: folder gone`, id);
    check(`${via}: the folder goes`, await gone(id));
  }

  console.log("\n[R3] OpenCode dies while the woken turn works: resumed once, one final result");
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const seen of [true, false]) {
      const tag = `${signal}, ${seen ? "a look saw the turn" : "no look saw it"}`;
      const id = await start("sleep 6; echo gate", {}, "WAKELATE ");
      j = await waiting(id);
      const sid = j.childSessionID;
      await until(`${tag}: woken`, () => active(sid), { settle: false });
      await sleep(1000);
      if (seen) await passes(1);
      process.kill(server?.pid ?? sb.pid, signal);
      await sleep(1500);
      server = await serve();
      const rounds = async () => (await delegate.loadJobs(jobsFile)).filter((x) => x.childSessionID === sid);
      const posted = () => results_.filter((r) => r.metadata?.childID === sid);
      await until(`${tag}: over`, async () => (await rounds()).every((x) => x.status !== "running" && x.status !== "queued") && posted().length > 0, { ms: 240_000 });
      const all = await rounds();
      check(`${tag}: the cut round, then one resume`, all.length === 2 && all[0].error === delegate.LOST_RUN_MESSAGE && all[1].status === "done", JSON.stringify(all.map((x) => [x.status, x.error])));
      check(`${tag}: one final result, never the interim message`, posted().length === 1 && posted()[0].text.includes("all done, committed"), posted().map((r) => r.text).join(" ||| "));
      await goneInTime(`${tag}: folder gone`, all[1].id);
    }
  }

  console.log("\n[13] a launch that never started, and a routine run");
  ctl.sendFails = true;
  const h = await start("sleep 1");
  ctl.sendFails = false;
  ctl.now = 40 * 60_000; // past the window in which the opening prompt is sent again
  await until("never-started launch released and removed", () => gone(h));
  ctl.now = 0;
  j = await jobOf(h);
  check("never started: released, then its folder and window go", j.launchState === "never_started" && (await gone(h)), j.launchState);
  const i = await start("sleep 3", { routine: { routineId: "r1", runId: "run1" } });
  await ended(i);
  await until("routine run removed", () => gone(i));
  check("a routine run's folder and window go too", (await jobOf(i)).routine?.routineId === "r1" && (await gone(i)));

  console.log("\n[14] the folder is already gone and OpenCode doesn't have it loaded → closed in one pass");
  for (const session of ["present", "missing"]) {
    const g = await start("sleep 4");
    await ended(g);
    j = await jobOf(g);
    writeFileSync(join(j.worktree, "unsaved.txt"), "x\n");
    await until("kept for its unsaved file", async () => (await jobOf(g)).cleanupReason === "dirty");
    await oc.unloadLocation({ directory: j.worktree });
    rmSync(j.worktree, { recursive: true, force: true });
    git(repo, "worktree", "prune", "--expire=now");
    if (session === "missing") await oc.deleteSessionRaw(j.childSessionID);
    const asked = await fetch(`${sb.url}/api/shell?location%5Bdirectory%5D=${encodeURIComponent(j.worktree)}`, { headers: { authorization: sb.auth } });
    check(`session ${session}: OpenCode answers 404 LocationNotFoundError for that folder`, asked.status === 404 && (await asked.text()).includes("LocationNotFoundError"), String(asked.status));
    ctl.now = 6 * 60_000;
    await pass();
    ctl.now = 0;
    check(`session ${session}: record and window closed by one pass`, (await jobOf(g)).cleanedUp === true && !windows.some((w) => w.session === j.childSessionID), JSON.stringify((await jobOf(g)).cleanupReason));
  }

  console.log("\n[15] what is left");
  const left = git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length - 1;
  check("no task folder left", left === 0, git(repo, "worktree", "list"));
} catch (err) {
  check("the run finished", false, err?.stack ?? String(err));
  try {
    console.log(readFileSync(jobsFile, "utf8").slice(0, 4000));
  } catch {
    /* no store */
  }
} finally {
  for (const w of windows) w.holder.kill();
  server?.kill();
  try {
    execFileSync("pkill", ["-f", "sleep (7[0-9][0-9][0-9]|10000[0-2]|0\\.7003)"]);
  } catch {
    /* none left */
  }
  await mock.close();
  await sb.stop();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
