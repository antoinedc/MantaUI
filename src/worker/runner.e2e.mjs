#!/usr/bin/env node
// M1-B acceptance on the REAL OpenCode (the pinned binary), with a scripted model and no API spend:
//
//   node src/worker/runner.e2e.mjs [name …]
//
// Everything lives in a throwaway directory: the engine gets its own HOME, its own port and its own password. Run it on Freestyle.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { joinRecords } from "../shared/workerProtocol/index.mjs";
import { ensureBinary } from "../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../scripts/opencode-v2/mock-anthropic.mjs";
import { createEngine } from "./engine.mjs";
import { createStack, makeGit, makeRepos } from "./testStack.mjs";

const HOUR = 3_600_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MARKER = "MARKER-7c1f-SECRET";
// OpenCode 2.6.7 runs a subagent in the background and reports to its parent when it has finished (a task's result must be said after that)
const REPORTED = 'state=\\"completed\\"';

// ---- the scripted model: the first user message names a script, the number of answers so far picks its step ----
const scripts = new Map();
const seen = []; // { script, text } of every turn request
const mock = await startMockAnthropic({
  decideFn: (body) => {
    if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "title" };
    const text = JSON.stringify(body.messages);
    const name = /SCRIPT\[([\w-]+)\]/.exec(JSON.stringify(body.messages[0]))?.[1];
    const turn = body.messages.filter((m) => m.role === "assistant").length;
    seen.push({ script: name, turn, text, at: Date.now() });
    const step = scripts.get(name)?.(turn, text) ?? "ok";
    return typeof step === "string" ? { kind: "text", text: step } : { kind: "tool", name: step.tool ?? "shell", input: step.input };
  },
});
const sh = (command, extra = {}) => ({ input: { command, description: "x", ...extra } });
const bg = (command) => sh(command, { background: true });
const steps = (...list) => (turn) => list[Math.min(turn, list.length - 1)];

const binary = await ensureBinary();
const root = await mkdtemp(join(tmpdir(), "manta-worker-e2e-"));
const home = join(root, "home");
mkdirSync(join(home, ".config", "opencode"), { recursive: true });
writeFileSync(join(home, ".config", "opencode", "opencode.jsonc"), JSON.stringify({ providers: { anthropic: { settings: { baseURL: `${mock.url}/v1` } } } }));
const env = { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, ANTHROPIC_API_KEY: MARKER };
const logs = [];
const logFile = join(root, "engine.log");
// (a page of 2 records: every read of a conversation goes through the engine's paging)
const engine = createEngine({ binary, env, cwd: home, logFile, pageSize: 2, log: (m) => logs.push(m) });
await engine.start();
const enginePid = () => JSON.parse(readFileSync(join(home, ".local", "state", "opencode", "service.json"), "utf8")).pid;
const repos = makeRepos(root);
const git = makeGit(root, repos);
const sentLogs = new Map(); // job → the engine's log as it was when it was sent
const attached = join(root, "attached-notes.txt");
writeFileSync(attached, "the secret word is ZUCCHINI\n");
const runnerOptions = { sendLog: async ({ jobId, file }) => void sentLogs.set(jobId, readFileSync(file, "utf8")), fetchAttachment: async () => attached };
const stack = createStack({ engine, git, repos, root, runnerOptions, log: (m) => logs.push(m) });
await stack.startDaemon();

const commandsOf = async (id) => engine.commands(`ses_${id.padEnd(26, "0")}`);
const processes = (pattern) => {
  try {
    return execFileSync("pgrep", ["-af", pattern], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

/** The stored conversation is the engine's own, record by record and part by part. */
async function assertStored(jobId, sessionId = `ses_${jobId.padEnd(26, "0")}`, convId = `conv-${jobId}`) {
  const own = (await engine.records(sessionId)).map((r) => r.record);
  await stack.until(() => isDeepStrictEqual(joinRecords(stack.store.parts(convId)), own), 15_000, `the stored records of ${convId}`).catch(() => {});
  assert.deepEqual(joinRecords(stack.store.parts(convId)), own);
  return own;
}
/** The subagent sessions of a task, each stored under its own conversation as the engine has it. */
async function assertChildrenStored(jobId) {
  const { sessions } = await engine.state(`ses_${jobId.padEnd(26, "0")}`);
  for (const sessionId of sessions.slice(1)) assert.ok((await assertStored(jobId, sessionId, `conv-${jobId}/${sessionId}`)).length >= 3, "the subagent's records");
  return sessions.length - 1;
}

const cases = {
  async "one task with a commit: stored records equal the engine's export"() {
    scripts.set("commit", steps(sh("echo hello > a.txt && git add a.txt && git commit -qm one && echo done"), "I committed a.txt"));
    stack.submit("commit", "SCRIPT[commit] make a commit");
    const r = await stack.result("commit");
    assert.equal(r.outcome, "done");
    assert.equal(r.endCode, "completed");
    assert.equal(r.resultText, "I committed a.txt");
    assert.equal(r.git.delivered, true);
    assert.equal(r.git.commits, 1);
    assert.equal(git.head("task/commit"), r.git.headSha);
    const own = await assertStored("commit");
    assert.ok(own.length >= 3, `${own.length} records`);
    const usage = stack.store.usage().filter((u) => u.jobId === "commit");
    assert.equal(usage.length, own.filter((x) => x.type === "assistant").length);
    assert.ok(stack.statuses.some((s) => s.convId === "conv-commit" && s.detail?.firstOutput?.ms >= 0), "the wait for a step's first output");
  },

  async "the wait for the first output is the model's, not the gap after the step is announced"() {
    mock.setDelay(3000);
    try {
      scripts.set("slow", steps("here"));
      stack.submit("slow", "SCRIPT[slow] answer");
      await stack.result("slow");
      const [wait] = stack.statuses.filter((s) => s.convId === "conv-slow" && s.detail?.firstOutput).map((s) => s.detail.firstOutput.ms);
      assert.ok(wait >= 3000 && wait < 10_000, `${wait} ms for a model that waits 3 s`);
    } finally {
      mock.setDelay(0);
    }
  },

  async "a 60 s background check: one result, after it, with the last message"() {
    scripts.set("check", (turn, text) => (text.includes("CHECK-RESULT-42") && turn >= 2 ? "the check passed" : steps(bg("sleep 60; echo CHECK-RESULT-$((40+2))"), "waiting for the check")(turn)));
    const started = Date.now();
    stack.submit("check", "SCRIPT[check] run the check");
    const r = await stack.result("check", 150_000);
    assert.ok(Date.now() - started >= 60_000);
    assert.equal(r.outcome, "done");
    assert.equal(r.resultText, "the check passed");
    assert.equal(stack.deliveries.filter((j) => j === "check").length, 1);
    await assertStored("check");
  },

  async "a server left running is stopped after the hour and named"() {
    scripts.set("server", steps(bg("exec -a manta-e2e-server sleep 4000"), "the server is up"));
    stack.submit("server", "SCRIPT[server] start a server");
    await stack.until(async () => seen.some((s) => s.script === "server" && s.turn === 1), 60_000);
    await sleep(3000);
    assert.equal(stack.jobState("server"), "running", "held while the command runs");
    stack.advance(HOUR + 60_000);
    const r = await stack.result("server");
    assert.equal(r.outcome, "done");
    assert.match(r.resultText, /^the server is up\n\nStopped after waiting for it: `exec -a manta-e2e-server sleep 4000`/);
    await stack.until(() => processes("manta-e2e-server").length === 0, 10_000, "the server to end");
    await stack.until(() => !stack.jobState("server") || stack.jobState("server") === "retained");
    await sleep(2000);
    assert.equal(stack.results.get("server"), r, "no second result");
    stack.advance(-(HOUR + 60_000));
  },

  async "woken after the hour, the task commits, and that is delivered with its result"() {
    const TOLD = "Commit your work now";
    scripts.set("late", (turn, text) =>
      !text.includes(TOLD)
        ? steps(bg("exec -a manta-e2e-late sleep 4000"), "waiting for the check")(turn)
        : text.includes("LATE-COMMITTED-42")
          ? "committed; the check is unverified"
          : sh("echo fix > fix.txt && git add fix.txt && git commit -qm fix && echo LATE-COMMITTED-$((40+2))"));
    stack.submit("late", "SCRIPT[late] fix and check");
    await stack.until(async () => seen.some((s) => s.script === "late" && s.turn === 1), 60_000);
    await sleep(3000);
    stack.advance(HOUR + 60_000);
    const r = await stack.result("late", 120_000);
    stack.advance(-(HOUR + 60_000));
    assert.equal(r.outcome, "done");
    assert.match(r.resultText, /^committed; the check is unverified\n\nStopped after waiting for it: `exec -a manta-e2e-late sleep 4000`/);
    assert.equal(r.git.commits, 1);
    assert.equal(r.git.delivered, true);
    assert.equal(seen.filter((s) => s.script === "late" && s.text.includes(TOLD) && !s.text.includes("LATE-COMMITTED")).length, 1, "told once");
  },

  async "the task's subagent started the command"() {
    scripts.set("parent", (turn, text) =>
      turn === 0 ? { tool: "subagent", input: { agent: "general", description: "review", prompt: "SCRIPT[child] start the check" } } : text.includes(REPORTED) ? "the child's check is over" : "the subagent started it");
    scripts.set("child", steps(bg("sleep 20; echo CHILD-DONE"), "started"));
    const started = Date.now();
    stack.submit("parent", "SCRIPT[parent] delegate the check");
    const r = await stack.result("parent", 150_000);
    assert.ok(Date.now() - started >= 20_000, "waited for the subagent's command");
    assert.equal(r.outcome, "done");
    assert.equal(r.resultText, "the child's check is over");
    assert.equal(await assertChildrenStored("parent"), 1);
    await assertStored("parent");
  },

  async "a subagent's records equal the engine's, also when the daemon is killed mid-turn"() {
    scripts.set("boss", (turn, text) =>
      turn === 0 ? { tool: "subagent", input: { agent: "general", description: "work", prompt: "SCRIPT[worker] do it" } } : text.includes(REPORTED) ? "the subagent did it" : "waiting for the subagent");
    scripts.set("worker", steps(sh("echo one"), sh("sleep 8; echo two"), "worked"));
    stack.submit("boss", "SCRIPT[boss] delegate");
    await stack.until(() => seen.some((s) => s.script === "worker" && s.turn === 1), 60_000);
    stack.killDaemon();
    await sleep(3000);
    await stack.startDaemon();
    const r = await stack.result("boss", 120_000);
    assert.equal(r.resultText, "the subagent did it");
    assert.equal(await assertChildrenStored("boss"), 1);
    await assertStored("boss");
    assert.equal(stack.store.usage().filter((u) => u.jobId === "boss").length, 6, "three steps of the task, the last on its subagent's report, and three of its subagent");
  },

  async "files left in no commit are named and stay; the engine's log is sent"() {
    scripts.set("left", steps(sh("echo changed > package-lock.json && echo new > untracked.txt"), "left them"));
    stack.submit("left", "SCRIPT[left] leave files");
    const r = await stack.result("left");
    assert.deepEqual(r.git.uncommitted, { count: 2, paths: ["package-lock.json", "untracked.txt"] });
    assert.equal(readFileSync(join(root, "work", "left.1", "untracked.txt"), "utf8"), "new\n");
    assert.match(sentLogs.get("left"), /level=INFO/);
  },

  async "an attached file reaches the model"() {
    scripts.set("attach", (_turn, text) => (text.includes("ZUCCHINI") ? "read it" : "no file"));
    stack.submit("attach", "SCRIPT[attach] read the file", { attachments: [{ sha256: "a".repeat(64), bytes: 28, name: "notes.txt" }] });
    const r = await stack.result("attach");
    assert.equal(r.resultText, "read it");
  },

  async "stop: its commands end, the result names them, nothing wakes after"() {
    scripts.set("stop", steps(bg("exec -a manta-e2e-stopped sleep 600"), sh("sleep 600"), "should not get here"));
    stack.submit("stop", "SCRIPT[stop] long work");
    await stack.until(async () => (await commandsOf("stop").catch(() => [])).length === 2, 60_000, "both commands");
    stack.coordinator.command("stop:1", "stop");
    const r = await stack.result("stop");
    assert.equal(r.outcome, "stopped");
    assert.equal(r.endCode, "stopped");
    assert.equal(r.stoppedCommands.length, 2);
    await stack.until(() => processes("manta-e2e-stopped").length === 0, 10_000, "the command to end");
    await sleep(3000);
    assert.equal((await engine.state("ses_stop0000000000000000000000")).active, false);
  },

  async "pause: takes effect at the next tool boundary"() {
    scripts.set("pause", steps(sh("sleep 5"), sh("sleep 5; echo second"), sh("sleep 600"), "never"));
    stack.submit("pause", "SCRIPT[pause] three steps");
    await stack.until(() => seen.some((s) => s.script === "pause"), 60_000);
    await sleep(1000);
    stack.coordinator.command("pause:1", "pause");
    const r = await stack.result("pause");
    assert.equal(r.outcome, "paused");
    assert.equal(seen.filter((s) => s.script === "pause" && s.turn >= 2).length, 0, "no further step");
  },

  async "a message mid-turn is read by the running turn"() {
    scripts.set("mid", (turn, text) => (turn === 0 ? sh("sleep 6") : text.includes("EXTRA-WORD") ? "got EXTRA-WORD" : "did not get it"));
    stack.submit("mid", "SCRIPT[mid] wait for a message");
    await stack.until(() => stack.jobState("mid") === "running" && seen.some((s) => s.script === "mid"), 60_000);
    stack.coordinator.conv("conv-mid", "prompt", { messageId: "msg_extra_mid", parts: [{ type: "text", text: "EXTRA-WORD please" }] });
    const r = await stack.result("mid");
    assert.equal(r.resultText, "got EXTRA-WORD");
    await assertStored("mid");
  },

  async "a message in the last second is answered before the task ends"() {
    scripts.set("last", (turn, text) => (text.includes("LAST-WORD") ? "answered LAST-WORD" : "finished"));
    let sent = false;
    stack.hooks.onStep = (a) => {
      // the moment the launch is over, the turn is about to end
      if (!sent && a.step === "launch" && a.params.convId === "conv-last") {
        sent = true;
        void stack.until(() => seen.some((s) => s.script === "last"), 30_000).then(() => stack.coordinator.conv("conv-last", "prompt", { messageId: "msg_extra_last", parts: [{ type: "text", text: "LAST-WORD" }] }));
      }
    };
    stack.submit("last", "SCRIPT[last] say something");
    const r = await stack.result("last");
    stack.hooks.onStep = null;
    assert.equal(r.outcome, "done");
    assert.equal(r.resultText, "answered LAST-WORD");
  },

  async "a failing setup command is prepare-failed, and a stop does not wait for a slow one"() {
    stack.submit("badsetup", "SCRIPT[never] x", { setup: "exit 3" });
    const bad = await stack.result("badsetup");
    assert.equal(bad.endCode, "prepare-failed");
    stack.submit("slowsetup", "SCRIPT[never] x", { setup: "exec -a manta-e2e-setup sleep 600" });
    await stack.until(() => processes("manta-e2e-setup").length > 0, 30_000);
    const at = Date.now();
    stack.coordinator.command("slowsetup:1", "stop");
    const r = await stack.result("slowsetup");
    assert.equal(r.outcome, "stopped");
    assert.ok(Date.now() - at < 10_000);
    await stack.until(() => processes("manta-e2e-setup").length === 0, 5000, "the setup to end");
  },

  async "the token limit stops the task and counts the last steps"() {
    scripts.set("tokens", steps(sh("echo 1"), sh("echo 2"), "done"));
    // each scripted step is about 45 tokens: the third, the last, crosses the limit
    stack.submit("tokens", "SCRIPT[tokens] spend", { limits: { maxTokens: 100 } });
    const r = await stack.result("tokens");
    assert.equal(r.endCode, "token-limit");
  },

  async "the daemon is killed at each step, the engine stays: one result each"() {
    for (const step of ["prepare", "launch", "finish", "abort", "pauseAtBoundary"]) {
      const id = `kill${step}`;
      scripts.set(id, steps(sh(`echo ${step} > f.txt && git add f.txt && git commit -qm ${step} && sleep 4`), `done ${step}`));
      let killed = false;
      stack.hooks.onStep = (a) => {
        if (killed || a.step !== step || a.jobId !== id) return;
        killed = true;
        stack.killDaemon();
        setTimeout(() => void stack.startDaemon(), 1500);
      };
      stack.submit(id, `SCRIPT[${id}] work`);
      const command = { abort: "stop", pauseAtBoundary: "pause" }[step];
      if (command) {
        await stack.until(() => stack.jobState(id) === "running" && seen.some((s) => s.script === id), 60_000);
        stack.coordinator.command(`${id}:1`, command);
      }
      const r = await stack.result(id, 120_000);
      stack.hooks.onStep = null;
      assert.ok(killed, `never reached ${step}`);
      assert.equal(r.outcome, { abort: "stopped", pauseAtBoundary: "paused" }[step] ?? "done", `${step}: ${JSON.stringify(r)}`);
      if (!command) assert.equal(r.resultText, `done ${step}`);
      await sleep(1000);
      assert.equal(stack.deliveries.filter((j) => j === id).length, 1);
      await assertStored(id);
    }
  },

  async "the daemon is killed while a task runs and while it waits"() {
    scripts.set("killrun", (turn, text) => (text.includes("WAITED-42") && turn >= 2 ? "saw it" : steps(bg("sleep 15; echo WAITED-$((40+2))"), "waiting")(turn)));
    stack.submit("killrun", "SCRIPT[killrun] wait");
    await stack.until(() => seen.some((s) => s.script === "killrun" && s.turn === 1), 60_000);
    stack.killDaemon();
    await sleep(20_000); // the command ends and the agent answers while nobody listens
    await stack.startDaemon();
    const r = await stack.result("killrun");
    assert.equal(r.resultText, "saw it");
    await assertStored("killrun");
  },

  async "the engine is killed at each step: a running task ends cut off, preparing does not notice"() {
    for (const step of ["prepare", "launch", "running", "abort", "pauseAtBoundary", "finish"]) {
      const id = `gone${step}`;
      const command = { abort: "stop", pauseAtBoundary: "pause" }[step];
      scripts.set(id, steps(sh(step === "running" || command ? "sleep 600" : "echo ok"), "done"));
      let killed = false;
      const kill = () => {
        killed = true;
        process.kill(enginePid(), "SIGKILL");
      };
      stack.hooks.onStep = (a) => {
        if (!killed && a.jobId === id && a.step === step) kill();
      };
      stack.submit(id, `SCRIPT[${id}] work`, step === "prepare" ? { setup: "sleep 4" } : {});
      if (step === "running" || command) {
        await stack.until(async () => (await commandsOf(id).catch(() => [])).length === 1, 60_000, "the command");
        if (command) stack.coordinator.command(`${id}:1`, command);
        else kill();
      }
      const r = await stack.result(id, 150_000);
      stack.hooks.onStep = null;
      assert.ok(killed);
      // preparing and finishing don't notice; launching and running are cut off; a stop or a pause under way still ends as asked
      const expected = { launch: "engine-lost", running: "engine-lost", abort: "stopped", pauseAtBoundary: "paused" }[step] ?? "completed";
      assert.equal(r.endCode, expected, `${step}: ${JSON.stringify(r)}`);
      await stack.until(() => engine.alive(), 60_000, "the engine to be back");
    }
    assert.deepEqual(processes("^sleep 600"), [], "what the killed engine left running");
  },

  async "the engine password is in no argument list, environment of a command, or log"() {
    scripts.set("env", steps(sh("env | cut -d= -f1; env | grep -ci password || true; ps -eo args | grep -c opencode"), "looked"));
    stack.submit("env", "SCRIPT[env] look");
    await stack.result("env");
    const password = JSON.parse(readFileSync(join(home, ".local", "state", "opencode", "service.json"), "utf8")).password;
    const everything = [JSON.stringify(stack.store.parts("conv-env")), readFileSync(logFile, "utf8"), logs.join("\n"), execFileSync("ps", ["-eo", "args"], { encoding: "utf8" })].join("\n");
    assert.ok(!everything.includes(password), "the engine password leaked");
    assert.ok(!logs.join("\n").includes(MARKER), "the model key in the runner's log");
  },
};

const wanted = process.argv.slice(2);
let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  if (wanted.length && !wanted.some((w) => name.includes(w))) continue;
  const at = Date.now();
  try {
    await run();
    console.log(`PASS ${name} (${Math.round((Date.now() - at) / 1000)} s)`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.stack?.split("\n").slice(0, 12).join("\n")}`);
    console.log(logs.slice(-25).join("\n"));
    stack.hooks.onStep = null;
    if (stack.daemon().dead) await stack.startDaemon();
  }
}
stack.close();
engine.stop();
await mock.close();
rmSync(root, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
