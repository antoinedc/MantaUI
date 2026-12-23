#!/usr/bin/env node
// The join, step 3: the real daemon, engine and runner (parts A and B) on a REAL OpenCode with a scripted model and the Manta add-ons,
// against part C's real endpoint and store — all on one throwaway machine, no model spend:
//
//   node --import ./scripts/testSandbox.mjs --test src/coordinator/join/engine.e2e.mjs      (on Freestyle: it downloads OpenCode)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../../scripts/opencode-v2/mock-anthropic.mjs";
import { joinRecords } from "../../shared/workerProtocol/index.mjs";
import { createEngine } from "../../worker/engine.mjs";
import { git, until } from "../workers/rig.mjs";
import { createJoinRig, sid, startWorker, submitScript } from "./rig.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the scripted model: the first user message names a script, the number of answers so far picks its step ----
const scripts = new Map();
const seen = [];
const shell = (command, extra = {}) => ({ name: "shell", input: { command, description: "x", ...extra } });
const background = (command) => shell(command, { background: true });
const steps = (...list) => (turn) => list[Math.min(turn, list.length - 1)];
function decide(body) {
  if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "title" };
  const name = /SCRIPT\[([\w-]+)\]/.exec(JSON.stringify(body.messages[0]))?.[1];
  const turn = body.messages.filter((m) => m.role === "assistant").length;
  seen.push({ script: name, turn });
  note(`model ${name} turn ${turn}`);
  const step = scripts.get(name)?.(turn, JSON.stringify(body.messages)) ?? "ok";
  return typeof step === "string" ? { kind: "text", text: step } : { kind: "tool", name: step.name, input: step.input };
}

const note = (m) => process.env.JOIN_VERBOSE && process.stderr.write(`[join ${new Date().toISOString().slice(11, 19)}] ${m}\n`);
const cleanups = [];
let rig, served, mock, home, clone, daemon, daemonLog, binary;

before(async () => {
  note("fetching OpenCode");
  binary = await ensureBinary();
  note("binary ready");
  mock = await startMockAnthropic({ decideFn: decide });
  ({ rig, served } = await createJoinRig({ after: (f) => cleanups.push(f) }));

  // the add-ons' Code Mode trial moves tools by a hash of the session id, and a subagent's is random: these scripts need them all
  daemon = await startWorker(rig, { binary, mockUrl: mock.url, env: { MANTA_CODEMODE_TRIAL: "0" }, onLog: (d) => process.env.JOIN_VERBOSE && process.stderr.write(d) });
  ({ home, clone, log: daemonLog } = daemon);
});

after(async () => {
  await daemon?.stop();
  await mock?.close();
  for (const f of cleanups.reverse()) await f();
});

const enginePid = () => daemon.serviceFile().pid;
/** null between two engines, when there is no file yet. */
const pidNow = () => {
  try {
    return enginePid();
  } catch (e) {
    if (e.code === "ENOENT" || e instanceof SyntaxError) return null;
    throw e;
  }
};
const processes = (pattern) => {
  try {
    return execFileSync("pgrep", ["-af", pattern], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch (e) {
    if (e.status === 1) return [];
    throw e;
  }
};
/** The engine's own API, as a second client of the daemon's engine. */
async function ownEngine() {
  const engine = createEngine({ binary, env: { HOME: home, PATH: process.env.PATH }, cwd: home, logFile: join(rig.dir, "unused.log") });
  assert.ok(await engine.attach(), "the engine answers");
  return engine;
}

const submit = (job, limits) => submitScript(rig, job, { limits });
async function result(job, ms = 90000) {
  await until(() => rig.results.some((r) => r.key === `${job}:1`), ms).catch((e) => Promise.reject(new Error(`${e.message}\n${daemonLog.join("").slice(-4000)}`)));
  return rig.results.find((r) => r.key === `${job}:1`);
}

/** The stored conversation is the engine's own export, record by record. */
async function assertStored(convId, sessionId) {
  const own = (await (await ownEngine()).records(sessionId)).map((r) => r.record);
  await until(() => isDeepStrictEqual(joinRecords(rig.store.parts(convId)), own), 15000).catch(() => {});
  assert.deepEqual(joinRecords(rig.store.parts(convId)), own);
  return own.length;
}

test("a commit, a subagent that calls a Manta tool, a background command, and a file left uncommitted and named", { timeout: 150000 }, async () => {
  scripts.set("work", (turn, text) =>
    [
      shell("echo hello > a.txt && git add a.txt && git commit -qm one"),
      { name: "subagent", input: { agent: "general", description: "report", prompt: "SCRIPT[child] report" } },
      shell("echo draft > notes.txt"),
      background("sleep 20; echo CHECK-$((40+2))"),
    ][turn] ?? (text.includes("CHECK-42") ? "all done, the check passed" : "waiting for the check"));
  scripts.set("child", steps({ name: "progress_report", input: { label: "from the subagent" } }, "reported"));
  const started = Date.now();
  submit("work");
  const r = await result("work");
  assert.equal(r.outcome, "done", JSON.stringify(r));
  assert.ok(Date.now() - started >= 20000, "it waited for the background command");
  assert.equal(r.resultText, "all done, the check passed");
  assert.deepEqual([r.git.commits, r.git.delivered, r.git.uncommitted], [1, true, { count: 1, paths: ["notes.txt"] }]);
  assert.equal(git(rig.repo, "rev-parse", "task/work"), r.git.headSha);
  assert.equal(git(rig.repo, "log", "-1", "--format=%an <%ae>", "task/work"), "Owner <owner@example.com>");
  assert.equal(readFileSync(join(clone, "notes.txt"), "utf8"), "draft\n", "left as it was");

  const calls = served.filter((c) => c.path === "/api/progress");
  assert.equal(calls.length, 1, "the subagent's tool call reached the server once");
  const child = calls[0].payload.sessionID;
  assert.notEqual(child, sid("work"), "under the subagent's own session");
  assert.equal(calls[0].payload.label, "from the subagent");
  assert.ok((await assertStored("conv-work", sid("work"))) >= 6);
  assert.ok((await assertStored(`conv-work/${child}`, child)) >= 3);
  assert.equal(rig.store.getDelivered("work:1"), r.git.headSha);
});

test("stop: the task's commands end and are named", { timeout: 100000 }, async () => {
  scripts.set("stop", steps(background("exec -a manta-join-stopped sleep 600"), shell("sleep 600"), "should not get here"));
  submit("stop");
  await until(() => seen.some((s) => s.script === "stop" && s.turn === 1), 60000);
  await sleep(2000);
  rig.core.command("stop:1", "stop");
  const r = await result("stop");
  assert.deepEqual([r.outcome, r.endCode, r.stoppedCommands.length], ["stopped", "stopped", 2], JSON.stringify(r));
  await until(() => processes("manta-join-stopped").length === 0, 10000);
});

test("pause: it takes effect at the next tool boundary", { timeout: 100000 }, async () => {
  scripts.set("pause", steps(shell("sleep 5"), shell("sleep 600"), "never"));
  submit("pause");
  await until(() => seen.some((s) => s.script === "pause"), 60000);
  await sleep(1000);
  rig.core.command("pause:1", "pause");
  const r = await result("pause", 40000);
  assert.equal(r.outcome, "paused", JSON.stringify(r));
  assert.equal(seen.filter((s) => s.script === "pause" && s.turn >= 2).length, 0, "no further step");
});

test("a message mid-turn is read by the running turn", { timeout: 100000 }, async () => {
  scripts.set("mid", (turn, text) => (turn === 0 ? shell("sleep 6") : text.includes("EXTRA-WORD") ? "got EXTRA-WORD" : "did not get it"));
  submit("mid");
  await until(() => seen.some((s) => s.script === "mid"), 60000);
  rig.core.conv("conv-mid", "prompt", { messageId: "msg_extra_mid", parts: [{ type: "text", text: "EXTRA-WORD please" }] });
  assert.equal((await result("mid")).resultText, "got EXTRA-WORD");
  await assertStored("conv-mid", sid("mid"));
});

test("the engine killed once: the task is cut off, one restart, not two", { timeout: 150000 }, async () => {
  scripts.set("killed", steps(shell("exec -a manta-join-orphan sleep 600"), "done"));
  scripts.set("next", steps(shell("echo again"), "still works"));
  submit("killed");
  await until(() => processes("manta-join-orphan").length === 1, 60000);
  const first = enginePid();
  const pids = new Set([first]);
  const watch = setInterval(() => pidNow() && pids.add(pidNow()), 100);
  process.kill(first, "SIGKILL");
  const r = await result("killed");
  assert.equal(r.endCode, "engine-lost", JSON.stringify(r));
  assert.equal(r.complete, true, "read once the engine is back");
  await until(() => pidNow() && pidNow() !== first, 60000);
  await sleep(25000); // five of the runner's beats: a second owner would have started another by now
  clearInterval(watch);
  assert.equal(pids.size, 2, `engines seen: ${[...pids]}`);
  assert.equal(processes("serve --service").length, 1);
  assert.equal(daemonLog.join("").match(/the engine is gone/g)?.length, 1);
  assert.equal(processes("manta-join-orphan").length, 0, "what the dead engine left running");
  submit("next");
  assert.equal((await result("next")).resultText, "still works");
  assert.equal(pids.size, 2);
});

test("a question reaches the coordinator, and its answer reaches the model", { timeout: 100000 }, async () => {
  const questions = [{ header: "Pick", question: "which one?", options: [{ label: "one", description: "first" }, { label: "two", description: "second" }] }];
  scripts.set("small", (turn, text) => (turn === 0 ? { name: "question", input: { questions } } : /tool_result.{0,300}two/.test(text) ? "answered" : "not answered"));
  submit("small");
  const open = () => rig.store.getConv("conv-small")?.conv.asks ?? [];
  await until(() => open().length === 1, 30000);
  rig.core.conv("conv-small", "answer", { askId: open()[0].askId, answer: { answer: { q0: "two" } } });
  assert.equal((await result("small", 30000)).resultText, "answered");
});

const pick = [{ header: "Pick", question: "which one?", options: [{ label: "one", description: "first" }, { label: "two", description: "second" }] }];
const asksOf = (convId) => rig.store.getConv(convId)?.conv.asks ?? [];
/** A task that asks, then says it went on; its question is dismissed. → { r, askId } */
async function dismissed(job, extra) {
  scripts.set(job, (turn) => (turn === 0 ? { name: "question", input: { questions: pick } } : "went on without it"));
  submit(job);
  await until(() => asksOf(`conv-${job}`).length === 1, 30000);
  const { askId } = asksOf(`conv-${job}`)[0];
  rig.core.conv(`conv-${job}`, "answer", { askId, answer: { dismissed: true, ...extra } });
  return { r: await result(job, 40000), askId };
}

test("a question dismissed without a message: the real engine interrupts the turn", { timeout: 100000 }, async () => {
  const { r, askId } = await dismissed("dismiss");
  assert.notEqual(r.resultText, "went on without it", JSON.stringify(r));
  assert.equal(r.outcome, "failed", JSON.stringify(r));
  const engine = await ownEngine();
  assert.deepEqual(await engine.asks(sid("dismiss")), [], "nothing is left open");
  assert.equal((await engine.state(sid("dismiss"))).turnEnd, "interrupted");
  await engine.answer(sid("dismiss"), askId, { dismissed: true }); // already closed counts as done
});

test("a question dismissed with a message: the turn goes on", { timeout: 100000 }, async () => {
  const { r } = await dismissed("told", { message: "The user dismissed this question." });
  assert.deepEqual([r.outcome, r.resultText], ["done", "went on without it"], JSON.stringify(r));
  assert.deepEqual(await (await ownEngine()).asks(sid("told")), [], "nothing is left open");
});

test("a subagent's question dismissed without a message: the subagent stops, the task goes on", { timeout: 100000 }, async () => {
  scripts.set("parent", steps({ name: "subagent", input: { agent: "general", description: "ask", prompt: "SCRIPT[asker] ask" } }, "the task went on"));
  scripts.set("asker", steps({ name: "question", input: { questions: pick } }, "the subagent went on"));
  submit("parent");
  const open = () => rig.store.convsOf("w1").filter((c) => c.parent === "conv-parent").flatMap((c) => c.conv.asks.map((a) => ({ convId: c.id, ...a })));
  await until(() => open().length === 1, 40000);
  const [ask] = open();
  rig.core.conv(ask.convId, "answer", { askId: ask.askId, answer: { dismissed: true } });
  const r = await result("parent", 40000);
  assert.deepEqual([r.outcome, r.resultText], ["done", "the task went on"], JSON.stringify(r));
  assert.ok(!seen.some((s) => s.script === "asker" && s.turn > 0), "the subagent's turn was interrupted");
});

test("a question over 64 KiB is refused for the agent: the real engine takes the answer and the turn goes on", { timeout: 100000 }, async () => {
  const options = [{ label: "one", description: "first" }, { label: "two", description: "second" }];
  const questions = [{ header: "Pick", question: "x".repeat(70000), options }, { header: "Many", question: "which ones?", options, multiple: true }];
  scripts.set("ask", (turn, text) => (turn === 0 ? { name: "question", input: { questions } } : text.includes("over 64 KiB") ? "told to ask again" : "not told"));
  submit("ask");
  const r = await result("ask", 60000);
  assert.deepEqual([r.outcome, r.resultText], ["done", "told to ask again"], JSON.stringify(r));
  assert.equal(rig.store.quota("ask:1").asks, 0, "nothing of it is kept");
});

test("nothing the add-ons asked was refused but what a task may not do", () => {
  const log = daemonLog.join("");
  assert.doesNotMatch(log, /TypeError|ReferenceError/);
  console.log("tool calls forwarded:", JSON.stringify(Object.entries(served.reduce((n, c) => ((n[c.path.split("?")[0]] = (n[c.path.split("?")[0]] ?? 0) + 1), n), {}))));
});
