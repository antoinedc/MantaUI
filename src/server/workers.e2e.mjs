#!/usr/bin/env node
// Machines through a REAL server start (temp home): the server, its coordinator process over the fake Freestyle, a real worker daemon
// with a real OpenCode as the "machine", another real OpenCode as the box's, one scripted model for both. No model spend.
// Run on Freestyle only (needs tmux): node --import ./scripts/testSandbox.mjs --test src/server/workers.e2e.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../scripts/opencode-v2/mock-anthropic.mjs";
import { basicAuthHeader, freePort, startSandbox } from "../../scripts/opencode-v2/sandbox.mjs";
import { questionStep, shellStep as shell, startDaemon } from "../coordinator/sessions/daemon.fixture.mjs";
import { hardenGitArgs } from "./gitHardening.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MODEL = "anthropic/claude-haiku-4-5";
const LOGIN = "MARKER-login-one";
const RENEWED = "MARKER-login-two";

// ---- the scripted model: the newest SCRIPT[name] a user wrote picks the script ----
const scripts = {
  plain: [{ kind: "text", text: "RESULT-plain" }],
  placed: [{ kind: "text", text: "RESULT-placed" }],
  again: [{ kind: "text", text: "RESULT-again" }],
  slow: [shell("sleep 25; echo slow"), { kind: "text", text: "RESULT-slow" }],
  cut: [shell("sleep 12; echo cut"), { kind: "text", text: "RESULT-cut" }],
  login: [shell("sleep 20; echo login"), { kind: "text", text: "RESULT-login" }],
  ask: [questionStep, { kind: "text", text: "asked" }],
  hold: [shell("sleep 110"), shell("sleep 110"), shell("sleep 110"), { kind: "text", text: "RESULT-hold" }],
};
const modelSaw = [];
const prompts = []; // the system prompt of every turn
const askSaw = []; // what the question tool answered, for a failure's message
function decide(body) {
  if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "a title" };
  const users = JSON.stringify(body.messages.filter((m) => m.role === "user"));
  modelSaw.push(users);
  prompts.push(JSON.stringify(body.system));
  if (users.includes("SCRIPT[ask]") && body.messages.length > 1) askSaw.push(JSON.stringify(body.messages.slice(-1)).slice(0, 600));
  const name = [...users.matchAll(/SCRIPT\[(\w+)\]/g)].at(-1)?.[1];
  if (users.includes("ANSWER-two")) return { kind: "text", text: "RESULT-answered" };
  if (name === "again") return scripts.again[0]; // a later round: earlier answers are no steps of it
  const turn = body.messages.filter((m) => m.role === "assistant").length;
  const steps = scripts[name] ?? [{ kind: "text", text: "noted" }];
  return steps[Math.min(turn, steps.length - 1)];
}

const cleanups = [];
let mock, sandbox, binary, dir, home, repo, port, proxyUrl, serverChild, cut = false;
const serverLog = [];
const refusedByBox = []; // what the box's OpenCode answered with an error, for a failure's message
let boxUrl;
let resultDelayMs = 0; // how long the box's OpenCode takes to be given a result
let slowAsksFile; // while it exists, a machine reads its open questions slowly (slowAsks.fixture.mjs)
const daemons = [];
const machines = new Map(); // vmId → { down, up }
const sockets = new Set();
let calls = new Map();
let callId = 0;

const git = (cwd, ...args) => execFileSync("git", hardenGitArgs(["-C", cwd, ...args]), { encoding: "utf8" }).trim();
const readIf = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const machineLog = () => readIf(join(dir, "machines.log")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const account = () => JSON.parse(readIf(join(dir, "account.json")) || '{"vms":[],"creates":[],"rules":[]}');
const state = (...p) => join(home, ".manta", ...p);
const writeLogin = (token) => writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "r", expiresAt: 9e12 } }));
const coordinators = () => {
  try {
    return execFileSync("pgrep", ["-f", "src/coordinator/main.mjs"], { encoding: "utf8" }).trim().split("\n");
  } catch {
    return [];
  }
};

async function until(what, check, ms = 90_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out: ${what}\n${serverLog.join("").slice(-5000)}\n--- machine\n${daemons.map((d) => d.log.join("").slice(-2000)).join("\n")}`);
    await sleep(250);
  }
}

async function box(path, init = {}) {
  const res = await fetch(`${sandbox.url}${path}`, { ...init, headers: { authorization: basicAuthHeader(sandbox.password), "content-type": "application/json" } });
  assert.ok(res.ok, `${path} ${res.status} ${await res.clone().text()}`);
  return res.status === 204 ? null : res.json();
}

/** `{ status }` of a request of the server, as a worker or a stranger would send it. */
const ask = (method, path, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ port, method, path, headers }, (res) => (res.resume(), resolve({ status: res.statusCode })));
    req.on("upgrade", (res, socket) => (socket.destroy(), resolve({ status: res.statusCode })));
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });

async function startServer({ slowBoot = false } = {}) {
  const env = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    HOME: home,
    MANTA_STATE_HOME: home,
    TMUX_TMPDIR: dir,
    MANTA_MOBILE_PORT: String(port),
    MANTA_MOBILE_HOST: "127.0.0.1",
    MANTA_OPENCODE_PASSWORD: sandbox.password,
    MANTA_GATEWAY_BASE: "off",
    WORKERS_E2E: JSON.stringify({ opencodeUrl: boxUrl, publicUrl: proxyUrl, dir, releaseRoot: join(dir, "release"), slowBoot }),
  };
  serverChild = spawn(process.execPath, ["--import", join(HERE, "workers.serverChild.fixture.mjs"), join(HERE, "index.mjs")], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  for (const s of [serverChild.stdout, serverChild.stderr]) s.on("data", (d) => serverLog.push(String(d)));
  let ready = false;
  serverChild.on("message", (m) => {
    if (m.ready) ready = true;
    calls.get(m.id)?.(m);
  });
  await until("the server listens", () => ready, 60_000);
}

async function stopServer(signal = "SIGTERM") {
  if (!serverChild || serverChild.exitCode !== null || serverChild.signalCode) return;
  const gone = new Promise((r) => serverChild.once("exit", r));
  serverChild.kill(signal);
  await gone;
}

const server = (op, args) =>
  new Promise((resolve, reject) => {
    const id = ++callId;
    calls.set(id, (m) => (calls.delete(id), m.error ? reject(new Error(m.error)) : resolve(m.value)));
    serverChild.send({ id, op, args });
  });

let lead;
async function startTask(script, { note = "", ...extra } = {}) {
  const res = await server("start", { ...extra, prompt: `SCRIPT[${script}] do the ${script} task${note}`, agent: "agent-dev", isolation: "worktree", model: MODEL, parentSessionID: lead, parentDirectory: repo, title: `${script}${note}` });
  assert.ok(res.ok, `${JSON.stringify(res)}\n${refusedByBox.slice(-5).join("\n")}\n${serverLog.join("").slice(-2000)}`);
  return res.job.id;
}
const job = async (id) => (await server("records")).find((j) => j.id === id);
const leadText = async () => JSON.stringify(await box(`/api/session/${lead}/message`));
/** The result cards in the lead's chat that hold `needle` (what its model then says about them is not one). */
const cards = async (needle) => (await box(`/api/session/${lead}/message`)).data.filter((m) => m.type !== "assistant" && JSON.stringify(m).includes(needle)).length;
/** The task's own end card in the lead's chat. */
const delivered = (id, needle) => until(`${needle} reaches the lead`, async () => (await job(id)).completionDelivery !== "pending" && (await leadText()).includes(needle) && job(id));

before(async () => {
  binary = await ensureBinary();
  mock = await startMockAnthropic({ decideFn: decide });
  dir = mkdtempSync(join(tmpdir(), "manta-workers-"));
  home = join(dir, "home");
  repo = join(dir, "project");
  slowAsksFile = join(dir, "slow-asks");
  for (const d of [join(home, ".claude"), state(), join(dir, "release", "src")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, "release", "RELEASE.json"), JSON.stringify({ git_sha: "abc" }));
  writeLogin(LOGIN);
  const origin = join(dir, "origin.git");
  execFileSync("git", hardenGitArgs(["init", "--quiet", "--bare", "-b", "main", origin]));
  execFileSync("git", hardenGitArgs(["init", "--quiet", "-b", "main", repo]));
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@example.com");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "first");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  // the box's agent: the server compiles it into its OpenCode config and `.compiled.md` itself
  const skill = join(home, ".manta", "agents", "dev", "skills", "probe");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: probe\ndescription: a probe skill\n---\nProbe.\n");
  writeFileSync(state("agents", "dev", "agent.md"), "---\nname: Dev\ndescription: Writes code.\nisolation: worktree\n---\nMARKER-compiled-prompt: you are Dev.\n");
  execFileSync("tmux", ["new-session", "-d", "-s", "project", "-c", repo], { env: { ...process.env, TMUX_TMPDIR: dir } });

  sandbox = await startSandbox({
    binary,
    env: { ANTHROPIC_API_KEY: "placeholder" },
    config: { providers: { anthropic: { settings: { baseURL: `${mock.url}/v1` } } }, agents: { "agent-dev": { mode: "primary", description: "Dev", system: "You are Dev." } } },
  });
  port = await freePort();
  const spy = createServer(async (req, res) => {
    if (resultDelayMs && req.method === "POST" && /\/synthetic$/.test(req.url.split("?")[0])) await sleep(resultDelayMs);
    const out = request(new URL(req.url, sandbox.url), { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      if (answer.statusCode >= 400) answer.on("data", (d) => refusedByBox.push(`${req.method} ${req.url} ${answer.statusCode} ${String(d).slice(0, 600)}`));
      answer.pipe(res);
    });
    out.on("error", () => res.destroy());
    res.on("close", () => out.destroy());
    req.pipe(out);
  });
  await new Promise((r) => spy.listen(0, "127.0.0.1", r));
  boxUrl = `http://127.0.0.1:${spy.address().port}`;
  cleanups.push(() => (spy.closeAllConnections(), spy.close()));
  // the machine's way to the server, so the test can cut it
  const proxy = createServer();
  proxy.removeAllListeners("connection");
  proxy.on("connection", (socket) => {
    if (cut) return socket.destroy();
    const to = connect(port, "127.0.0.1");
    for (const s of [socket, to]) {
      sockets.add(s);
      s.on("error", () => (socket.destroy(), to.destroy()));
      s.on("close", () => (sockets.delete(s), socket.destroy(), to.destroy()));
    }
    socket.pipe(to).pipe(socket);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  cleanups.push(() => proxy.close());
  lead = (await box("/api/session", { method: "POST", body: JSON.stringify({ location: { directory: repo } }) })).data.id;

  // the machines the fake Freestyle makes: a real daemon for each one that is enrolled; a pause stops its service, a start runs it again
  const machine = (vmId, { url, code }) => {
    const at = join(dir, `machine-${vmId}`);
    mkdirSync(at, { recursive: true });
    const run = () => {
      const d = startDaemon({ dir: at, binary, mockUrl: mock.url, url, code, kind: "freestyle-task", nodeArgs: ["--import", join(HERE, "../coordinator/sessions/slowAsks.fixture.mjs")], env: { MANTA_E2E_SLOW_ASKS: slowAsksFile } });
      daemons.push(d);
      return d;
    };
    let daemon = run();
    let turn = Promise.resolve();
    machines.set(vmId, {
      down: () => (turn = turn.then(async () => (await daemon?.stop(), (daemon = null)))),
      up: () => (turn = turn.then(() => void (daemon ??= run()))),
    });
  };
  let done = 0;
  const follow = setInterval(() => {
    const lines = machineLog();
    for (const line of lines.slice(done)) {
      if (line.op === "enrol") machine(line.vmId, line);
      else if (line.op === "stop") void machines.get(line.vmId)?.down();
      else if (line.op === "start") void machines.get(line.vmId)?.up();
    }
    done = lines.length;
  }, 100);
  cleanups.push(() => clearInterval(follow));
});

after(async () => {
  // for a failed run: everything the server and the machines said
  mkdirSync("out", { recursive: true });
  writeFileSync("out/server.log", serverLog.join(""));
  writeFileSync("out/machines.log", daemons.map((d) => d.log.join("")).join("\n----\n"));
  writeFileSync("out/fake.log", readIf(join(dir, "machines.log")));
  writeFileSync("out/records.json", readIf(state("delegate-jobs.json")));
  writeFileSync("out/refused.log", refusedByBox.join("\n"));
  writeFileSync("out/ask.log", askSaw.join("\n"));
  await stopServer("SIGKILL");
  for (const d of daemons) await d.stop();
  for (const f of cleanups.reverse()) await f();
  await sandbox?.stop();
  await mock?.close();
  try {
    execFileSync("tmux", ["kill-server"], { env: { ...process.env, TMUX_TMPDIR: dir } });
  } catch {
    /* gone */
  }
});

test("workers off: no process, no file, /worker/v1 is as closed as any route", { timeout: 120_000 }, async () => {
  await startServer();
  assert.deepEqual(coordinators(), []);
  assert.equal((await ask("POST", "/worker/v1/enroll")).status, 401);
  const id = await startTask("plain");
  assert.equal((await job(id)).place, undefined);
  assert.equal((await job(id)).launchState === "placing", false);
  await delivered(id, "RESULT-plain");
  assert.deepEqual(readdirSync(state()).filter((f) => f.startsWith("coordinator")), []);
  assert.deepEqual(coordinators(), []);
  assert.equal(machineLog().length, 0);
});

test("turned on while the server runs: refused runs on the box, then a task runs on a machine and its result reaches the lead", { timeout: 300_000 }, async () => {
  const slug = await server("slug", { directory: repo });
  assert.ok(slug, "the project has a slug");
  writeFileSync(state("freestyle-key"), "a-key-the-fake-never-reads");
  writeFileSync(state("workers.json"), JSON.stringify({ enabled: true, agents: ["dev"], maxMachines: 8, dailyUsd: 30, keyFile: state("freestyle-key"), projects: { [slug]: { setup: "true" } } }));

  // no snapshot yet: refused, so the box runs it under the same session
  const first = await startTask("plain");
  await until("the first task goes to the box", async () => (await job(first)).launchState !== "placing");
  assert.equal((await job(first)).place, undefined);
  assert.equal(coordinators().length, 1);
  await delivered(first, "RESULT-plain");
  assert.equal(account().creates.filter((s) => s.includes("-task-")).length, 0);

  await until("the snapshot is built", () => account().snapshots?.length > 0);
  await sleep(1000);
  const before = await cards("RESULT-plain");
  const second = await startTask("plain");
  assert.equal((await job(second)).place?.on, "machine");
  await until("its result", async () => (await job(second)).status === "done");
  await until("it reaches the lead", async () => (await cards("RESULT-plain")) > before);
  // the model on the machine got the box's compiled prompt, its skill paths moved to the machine's home, where the pack put the files
  const got = prompts.find((p) => p.includes("MARKER-compiled-prompt"));
  assert.ok(got, "the machine's model has the compiled prompt");
  const path = /File: (\/home\/manta-worker\/[\w./-]+SKILL\.md)/.exec(got)?.[1];
  assert.equal(path, "/home/manta-worker/.manta/agents/dev/skills/probe/SKILL.md");
  assert.ok(!got.includes(`${home}/`), "no box path in the prompt");
  const [vm] = [...machines.keys()];
  assert.ok(existsSync(join(dir, `machine-${vm}`, "home", path.slice("/home/manta-worker/".length))), "the skill is on the machine");
  assert.ok(modelSaw.some((m) => m.includes("not through fs-run")), "the machine prompt says to run tests there");

  // the machine's way in: its own token check, nothing else opens it
  const boxToken = JSON.parse(readFileSync(state("auth.json"), "utf8")).box_token;
  for (const authorization of ["Worker MARKER-wrong-token", `Bearer ${boxToken}`]) {
    const upgrade = await ask("GET", "/worker/v1", { authorization, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), "sec-websocket-protocol": "manta-worker.1" });
    assert.equal(upgrade.status, 401);
    assert.equal((await ask("GET", "/worker/v1/tools", { authorization })).status >= 400, true);
  }
  assert.doesNotMatch(serverLog.join(""), /MARKER-wrong-token|MARKER-login/);
});

/** Kills the server while the fake Freestyle holds `op`, and starts it again with that operation free. */
async function killWhileHeld(op, act) {
  const control = join(dir, "control.json");
  const held = () => machineLog().filter((l) => l.op === "held" && l.name === op).length;
  const before = held();
  writeFileSync(control, JSON.stringify({ hold: op }));
  void act(); // (the server dies under it: it never answers)
  await until(`${op} is held`, () => held() > before, 15_000);
  await stopServer("SIGKILL");
  await until("the coordinator ends with it", () => coordinators().length === 0, 20_000);
  writeFileSync(control, "{}");
  await startServer({ slowBoot: true });
}

test("the server is killed while a task is being placed, and while a follow-up round starts: both go on the machine, and nothing at boot comes too early", { timeout: 600_000 }, async () => {
  // a routine of the project: the boot reads its project too
  const boxToken = JSON.parse(readFileSync(state("auth.json"), "utf8")).box_token;
  const made = await fetch(`http://127.0.0.1:${port}/api/routines`, { method: "POST", headers: { authorization: `Bearer ${boxToken}`, "content-type": "application/json" }, body: JSON.stringify({ sessionID: lead, directory: repo, name: "yearly", prompt: "noted", cron: "0 0 1 1 *" }) });
  assert.ok(made.ok, `${made.status} ${await made.text()}`);

  const known = new Set((await server("records")).map((j) => j.id));
  await killWhileHeld("createVm", () => startTask("placed"));
  const [id] = (await until("the record", () => server("records"))).filter((j) => !known.has(j.id)).map((j) => j.id);
  await until("its result", async () => (await job(id)).status === "done", 150_000);
  assert.equal((await job(id)).place?.on, "machine");
  await delivered(id, "RESULT-placed");

  await killWhileHeld("startVm", () => server("send", { id, input: { prompt: "SCRIPT[again] once more", sessionID: lead } }));
  const round = async () => (await server("records")).find((j) => j.continues === id);
  await until("the round's result", async () => (await round())?.status === "done", 150_000);
  assert.equal((await round()).place?.on, "machine");
  await until("it reaches the lead", async () => (await cards("RESULT-again")) === 1);

  assert.deepEqual(serverLog.join("").split("\n").filter((l) => l.includes("before initialization")), []);
});

test("the server is killed mid-run: exactly one run and one result", { timeout: 300_000 }, async () => {
  const made = account().creates.filter((s) => s.includes("-task-")).length;
  const id = await startTask("slow");
  assert.equal((await job(id)).place?.on, "machine");
  await until("the command runs", () => modelSaw.some((m) => m.includes("SCRIPT[slow]")));
  await stopServer("SIGKILL");
  await until("the coordinator ends with it", () => coordinators().length === 0, 20_000);
  await startServer();
  await until("its result", async () => (await job(id)).status === "done", 150_000);
  await delivered(id, "RESULT-slow");
  await sleep(8000);
  assert.equal(await cards("RESULT-slow"), 1);
  assert.equal(account().creates.filter((s) => s.includes("-task-")).length, made + 1);
});

test("the link is cut and comes back", { timeout: 300_000 }, async () => {
  const id = await startTask("cut");
  await until("the command runs", () => modelSaw.some((m) => m.includes("SCRIPT[cut]")));
  cut = true;
  for (const s of sockets) s.destroy();
  await sleep(20_000);
  assert.equal((await job(id)).status, "running");
  cut = false;
  await until("its result", async () => (await job(id)).status === "done", 150_000);
  await delivered(id, "RESULT-cut");
});

test("a renewed login reaches the live run", { timeout: 300_000 }, async () => {
  const id = await startTask("login");
  await until("the command runs", () => modelSaw.some((m) => m.includes("SCRIPT[login]")));
  const rules = () => JSON.stringify(account().rules);
  assert.ok(rules().includes(LOGIN));
  writeLogin(RENEWED);
  await until("the machine's rule has the new login", () => rules().includes(RENEWED), 30_000);
  assert.equal((await job(id)).status, "running");
  await until("its result", async () => (await job(id)).status === "done", 150_000);
  assert.doesNotMatch(serverLog.join(""), /MARKER-login/);
});

test("a question asked on the machine appears, and its answer arrives there", { timeout: 300_000 }, async (t) => {
  // both ways this went wrong, forced: the live event of the question far ahead of its stored copy, and an answer given before the round's result is delivered
  writeFileSync(slowAsksFile, "");
  resultDelayMs = 3000;
  t.after(() => {
    rmSync(slowAsksFile);
    resultDelayMs = 0;
  });
  const id = await startTask("ask");
  const mine = () => JSON.parse(readIf(state("agents", ".questions.json")) || '{"questions":[]}').questions.filter((q) => q.rootJobId === id);
  // well inside the box's own catch-up sweep for missed questions, which would find it too, later
  const [question] = await until("the question is the user's to answer", () => mine().length && mine(), 20_000);
  assert.match(JSON.stringify(question), /which one/);
  await until("the task's round ends", async () => (await job(id)).status === "done", 150_000);
  assert.equal((await job(id)).completionDelivery, "pending", "the answer is given while the round's result is on its way");
  // the answer, as the app sends it
  const boxToken = JSON.parse(readFileSync(state("auth.json"), "utf8")).box_token;
  const res = await fetch(`http://127.0.0.1:${port}/rpc/agents%3Aquestion-answer`, { method: "POST", headers: { authorization: `Bearer ${boxToken}`, "content-type": "application/json" }, body: JSON.stringify({ args: [{ id: question.id, answers: [["two", "ANSWER-two"]] }] }) });
  assert.ok(res.ok, `${res.status} ${await res.text()}`);
  await until("the answer reaches the model on the machine", () => modelSaw.some((m) => m.includes("ANSWER-two")), 150_000);
  await until("the next round ends", async () => (await server("records")).some((j) => j.continues === id && j.status === "done"), 150_000);
  assert.equal((await server("records")).find((j) => j.continues === id).place.on, "machine");
});

test("a missing or secret-bearing definition sends the task to the box", { timeout: 300_000 }, async () => {
  const compiled = state("agents", "dev", ".compiled.md");
  const text = readFileSync(compiled, "utf8");
  const made = account().creates.filter((s) => s.includes("-task-")).length;
  for (const [put, why] of [[() => writeFileSync(compiled, `${text}\ntoken ghp_${"a1B2".repeat(9)}\n`), /looks like it holds a secret/], [() => rmSync(compiled), /compiled prompt of "agent-dev" can't be read/]]) {
    put();
    const id = await startTask("plain");
    await until("it goes to the box", async () => (await job(id)).launchState !== "placing");
    assert.equal((await job(id)).place, undefined);
    assert.match(serverLog.join(""), why);
    await until("the box runs it", async () => (await job(id)).status === "done");
    writeFileSync(compiled, text);
  }
  assert.equal(account().creates.filter((s) => s.includes("-task-")).length, made);
  assert.doesNotMatch(serverLog.join(""), /ghp_a1B2/);
});

test("ten running on the box: the next task runs on a machine; a refused one waits and gets a machine later", { timeout: 600_000 }, async () => {
  const on = readFileSync(state("workers.json"), "utf8");
  writeFileSync(state("workers.json"), JSON.stringify({ ...JSON.parse(on), enabled: false }));
  const held = [];
  for (let i = 0; i < 10; i++) held.push(await startTask("hold", { note: ` ${i}`, queueIfFull: true }));
  writeFileSync(state("workers.json"), on);
  const onBox = async () => (await server("records")).filter((j) => held.includes(j.id) && j.status === "running").length;
  assert.equal(await onBox(), 10);

  const eleventh = await startTask("plain", { note: " eleventh", queueIfFull: true });
  assert.equal((await job(eleventh)).place?.on, "machine");
  await until("its result", async () => (await job(eleventh)).status === "done", 150_000);

  // refused with no slot free: it waits, then gets a machine under a new run
  const compiled = state("agents", "dev", ".compiled.md");
  const text = readFileSync(compiled, "utf8");
  rmSync(compiled);
  const waiting = await startTask("plain", { note: " waiting", queueIfFull: true });
  assert.equal((await job(waiting)).status, "queued");
  writeFileSync(compiled, text);
  const another = await startTask("plain", { note: " another", queueIfFull: true });
  await until("its result", async () => (await job(another)).status === "done", 150_000);
  await until("the waiting one is done", async () => (await job(waiting)).status === "done", 150_000);
  assert.equal((await job(waiting)).place.on, "machine");
  assert.match((await job(waiting)).place.key, /:2$/);
  assert.equal(await onBox(), 10);
});
