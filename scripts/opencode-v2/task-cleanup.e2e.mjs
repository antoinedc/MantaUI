#!/usr/bin/env node
// A task's folder goes when its work is really over (no-trash design 2026-12-22, brief B2), against the REAL pinned OpenCode binary: the real
// delegate engine, the real shell list, real git worktrees, a real job store file and the real /proc check. Only the model (mock-anthropic.mjs,
// no API spend) and tmux are stand-ins; each stand-in window runs a real process in its folder, as the chat window's holder shell does.
//
//   node scripts/opencode-v2/task-cleanup.e2e.mjs            (the main case waits 60 s for its command)

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

// The model: a task whose prompt says CMD=<…> starts that command in the background and ends its turn; when the command's end wakes it, it
// commits a file and ends again. SLOWSTART keeps it from answering at all (so it can be stopped while its command runs: see below).
const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"));
const COMMIT = "echo done > out.txt && git add out.txt && git -c user.name=t -c user.email=t@t commit -qm done";
const mock = await startMockAnthropic({
  decideFn: (body) => {
    const tools = (body.tools ?? []).map((t) => t.name);
    const last = body.messages.at(-1);
    if (!tools.includes("shell")) return { kind: "text", text: "ok" };
    if ((last.content ?? []).some?.((c) => c.type === "tool_result")) return { kind: "text", text: "waiting for the run…" };
    const text = textOf(last);
    const cmd = /CMD=<([^>]*)>/.exec(text)?.[1];
    if (cmd) return { kind: "tool", name: "shell", input: { command: cmd, description: "gate", background: true } };
    // OpenCode 2.6.7 wraps the result as <background-result kind="shell"> (session/background-result.ts); 2.0.30 used <shell id="…">
    if (/<background-result kind="shell"/.test(text) && /state="completed"/.test(text)) return { kind: "tool", name: "shell", input: { command: COMMIT, description: "commit" } };
    return { kind: "text", text: "ok" };
  },
});

const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
const config = { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } };
const sb = await startSandbox({ binary, dirs: ["repo"], config, env: { ANTHROPIC_API_KEY: "mock" } });
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const oc = await import("../../src/server/opencode.mjs");
oc._setApiBase(sb.url);
const local = await import("../../src/server/local.mjs");
const { gitRun } = await import("../../src/server/gitExec.mjs");
const { scanHeldPaths } = await import("../../src/server/tempFolderGc.mjs");
let delegate = await import("../../src/server/delegate.mjs");

const repo = sb.dirs.repo;
git(repo, "init", "-q", "-b", "main");
git(repo, "commit", "-q", "--allow-empty", "-m", "init");
const parent = (await oc.createSession({ directory: repo, title: "lead", permission: [{ permission: "*", pattern: "*", action: "allow" }] })).id;

// ---- the engine over a real store file; `ctl` breaks a read or slows a removal ----
const jobsFile = join(mkdtempSync(join(tmpdir(), "task-cleanup-jobs-")), "jobs.json");
const ctl = { shellListDown: false, removing: null, sendFails: false, now: 0 };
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
    listRunningShells: async (directory) => {
      if (ctl.shellListDown) throw new Error("shell list is down");
      return oc.listRunningShells({ directory });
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
async function start(cmd, extra = {}) {
  const name = `task-${++n}`;
  const res = await delegate.startJob({ prompt: `CMD=<${cmd}>`, name, parentSessionID: parent, parentDirectory: repo, model: MODEL, ...extra }, deps());
  if (!res.ok) throw new Error(res.error);
  return res.job.id;
}
const ended = (id) => until(`task ${id} ended`, async () => (await jobOf(id)).status !== "running");
const branchExists = (name) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").includes(name);

try {
  console.log("\n[1] the turn ends during a 60 s command; it wakes, commits, ends → folder and window go, branch stays");
  const a = await start("sleep 60; echo gate");
  await ended(a);
  let j = await jobOf(a);
  check("the task is done at the end of its first turn, its command still running", j.status === "done" && (await shellsOf(j)).length === 1, j.status);
  check("the lead's result says a command is still running", results_.at(-1).text.includes("Still running when it ended: `sleep 60; echo gate`"), results_.at(-1).text);
  for (let i = 0; i < 4; i++) await pass();
  check("folder and window kept while the command runs", (await kept(a)) && windows.some((w) => w.session === j.childSessionID));
  const written = statSync(jobsFile).mtimeMs;
  for (let i = 0; i < 4; i++) await pass();
  check("waiting for its command, four more passes don't rewrite the job store", statSync(jobsFile).mtimeMs === written && (await kept(a)));
  await until("folder of the 60 s task gone", () => gone(a), { ms: 120_000 });
  check("after the command ended and the task committed: folder and window gone", await gone(a));
  check("its branch stays, with the commit made after the end", branchExists(j.branch) && git(repo, "log", "--format=%s", "-1", j.branch).trim() === "done");

  console.log("\n[2] the command list can't be read → kept, then removed");
  ctl.shellListDown = true;
  const b = await start("sleep 2");
  await ended(b);
  await sleep(6000);
  for (let i = 0; i < 3; i++) await pass();
  check("kept while the list can't be read (the command and the commit are over)", await kept(b), JSON.stringify((await jobOf(b)).cleanupReason));
  ctl.shellListDown = false;
  await until("removed once readable", () => gone(b));
  check("removed once it can be read", await gone(b));

  console.log("\n[3] a follow-up sent while the folder is being removed");
  let release;
  let removing;
  const inRemoval = new Promise((r) => (removing = r));
  const c = await start("sleep 5");
  ctl.removing = () => {
    removing();
    return new Promise((r) => (release = r));
  };
  await Promise.race([until("removal of the follow-up task started", async () => !!release, { ms: 60_000 }), inRemoval]);
  j = await jobOf(c);
  const follow = delegate.continueJob(c, { prompt: "one more thing", sessionID: parent }, deps());
  ctl.removing = null;
  await sleep(300);
  release();
  const res = await follow;
  check("the follow-up is accepted", res.ok === true, JSON.stringify(res));
  check("and has its folder back, on the same branch", existsSync(j.worktree) && git(j.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim() === j.branch);
  await ended(res.job.id);
  await until("follow-up folder gone", () => gone(res.job.id));
  check("which goes when that round is over", await gone(res.job.id));

  console.log("\n[4] Stop: on the ended task during the wait, and on a task whose command runs");
  const d = await start("sleep 15");
  await ended(d);
  j = await jobOf(d);
  const refused = await delegate.stopOwnedJob(d, { sessionID: parent }, deps());
  check("stopping an ended task is refused and removes nothing", refused.ok === false && refused.status === 409 && (await kept(d)) && (await shellsOf(j)).length === 1, JSON.stringify(refused));
  await until("removed after the command", () => gone(d));
  check("then removed when its command ended", await gone(d));
  const e = await start("sleep 20");
  await until("command running", async () => (await shellsOf(await jobOf(e))).length === 1, { settle: false });
  const stopped = await delegate.stopJob(e, deps());
  j = await jobOf(e);
  check("Stop ends the task; OpenCode leaves its background command running", stopped.ok && j.status === "stopped" && (await shellsOf(j)).length === 1, JSON.stringify({ stopped, status: j.status }));
  for (let i = 0; i < 3; i++) await pass();
  check("its folder is kept while that command runs", await kept(e));
  await until("stopped task removed", () => gone(e));
  check("and removed when it ends", await gone(e));

  console.log("\n[5] a command that never ends");
  const f = await start("sleep 100000");
  await ended(f);
  j = await jobOf(f);
  ctl.now = 26 * 3600_000; // a day later
  for (let i = 0; i < 3; i++) await pass();
  ctl.now = 0;
  check("still kept a day later (nothing bounds it: the command is never killed)", await kept(f));
  check("the lead was told which command still runs", results_.at(-1).text.includes("Still running when it ended: `sleep 100000`"));

  console.log("\n[6] a box restart while the command runs");
  delegate = await import("../../src/server/delegate.mjs?box-restart"); // a fresh engine: nothing in memory, the same store file
  await pass();
  check("kept after the box restart while the command runs", await kept(f));
  execFileSync("pkill", ["-f", "^sleep 100000$"]);
  await until("removed after restart", () => gone(f));
  check("removed once the command ended (and the task committed)", await gone(f));

  console.log("\n[7] an OpenCode restart while the command runs");
  const port = new URL(sb.url).port;
  const serve = async () => {
    const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", port], { cwd: sb.projectDir, env: sandboxEnv(sb.root, { password: sb.password, extra: { ANTHROPIC_API_KEY: "mock" } }), stdio: "ignore" });
    await until("opencode back", async () => fetch(`${sb.url}/api/plugin`, { headers: { authorization: sb.auth } }).then((r) => r.ok, () => false), { settle: false });
    return child;
  };
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    // OpenCode 2.6.7 takes its shells down with it when killed (2.0.30 left them running): the command that must outlive it leaves its session
    const g = await start(signal === "SIGKILL" ? "setsid sleep 100001 & wait" : "sleep 100002");
    await ended(g);
    process.kill(server?.pid ?? sb.pid, signal);
    await sleep(1500);
    await pass();
    check(`${signal}: kept while OpenCode is down`, await kept(g));
    server = await serve();
    if (signal === "SIGKILL") {
      j = await jobOf(g);
      check("SIGKILL: the command outlives OpenCode and is no longer listed", (await shellsOf(j)).length === 0 && execFileSync("pgrep", ["-f", "^sleep 100001$"], { encoding: "utf8" }).trim() !== "");
      for (let i = 0; i < 3; i++) await pass();
      check("SIGKILL: its folder is kept, the process is seen in it", (await kept(g)) && (await jobOf(g)).cleanupReason === "in-use", (await jobOf(g)).cleanupReason);
      execFileSync("pkill", ["-f", "^sleep 100001$"]);
      ctl.now = 6 * 60_000;
    }
    await until(`${signal}: removed`, () => gone(g));
    ctl.now = 0;
    check(`${signal}: folder and window gone once nothing runs there`, await gone(g));
  }

  console.log("\n[8] a launch that never started, and a routine run");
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

  console.log("\n[9] the folder is already gone and OpenCode doesn't have it loaded → closed in one pass");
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

  console.log("\n[10] what is left");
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
    execFileSync("pkill", ["-f", "^sleep 10000[0-2]$"]);
  } catch {
    /* none left */
  }
  await mock.close();
  await sb.stop();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
