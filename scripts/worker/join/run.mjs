// The join's run on real Freestyle (brief M1-J): the coordinator's process and the stand-in server on this box, the machines on Freestyle,
// a relay between them. Started by run.sh, which makes the throwaway folder, its clones and packages.
//
//   FREESTYLE_API_KEY=… [OPENCODE_GO_KEY=…] node run.mjs <dir> <probe|dry|real|down>…
//
// Everything it makes is named dev-mantaui-join-… and is deleted at the end, also on failure or Ctrl-C (KEEP=1 keeps the snapshot for
// another run). OPENCODE_GO_KEY is read from the environment and goes only into the machine's edge rule.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { Freestyle } from "freestyle";
import { createFreestyleClient } from "../../../src/coordinator/machines/client.mjs";
import { createSqliteStore } from "../../../src/coordinator/store/sqliteStore.mjs";
import { joinRecords } from "../../../src/shared/workerProtocol/index.mjs";
import { startMockAnthropic } from "../../opencode-v2/mock-anthropic.mjs";
import { keyScan } from "./keyscan.mjs";
import { dial } from "./relay.mjs";

const PREFIX = "dev-mantaui-join-";
const BASE = "398c4ee000"; // the commit before #424's fix
const SETUP = "npm ci --no-audit --no-fund";
const PNPM = { id: "pnpm-case", version: "10.34.1", setup: "pnpm install --frozen-lockfile" };
const KEY_FILE = join(homedir(), ".manta-secrets", "FREESTYLE_API_TOKEN");
const PORTS = { public: 47611, api: 47612 };

const [dir, ...phases] = process.argv.slice(2);
const goKey = process.env.OPENCODE_GO_KEY?.trim();
delete process.env.OPENCODE_GO_KEY;
// a task's `login` as the server is given it: a route for GLM; for the scripted runs one whose host the machine never needs
const goRoute = () => JSON.stringify({ domain: "opencode.ai", path: "/inference/go/openai/v1/chat/completions", headers: { authorization: `Bearer ${goKey}` } });
const dryRoute = (token) => JSON.stringify({ domain: "example.com", path: "/manta-join", headers: { authorization: `Bearer ${token}` } });
const release = join(dir, "release");
const project = join(dir, "project");
const t0 = Date.now();
const say = (...m) => console.log(`${String(Math.round((Date.now() - t0) / 1000)).padStart(5)}s`, ...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const idFile = join(dir, "box");
if (!existsSync(idFile)) writeFileSync(idFile, `join-${randomBytes(3).toString("hex")}`);
const box = readFileSync(idFile, "utf8").trim();
const client = createFreestyleClient({ keyFile: () => KEY_FILE });
const freestyle = new Freestyle({ apiKey: readFileSync(KEY_FILE, "utf8").trim() });
const machinesFile = join(dir, "machines.json");

// ---- what is ours on the account, and its removal ----
const ours = (slug) => slug.startsWith(PREFIX) && !slug.startsWith(`${PREFIX}run-`); // (-run-: fs-run's own, which deletes them)
async function listOurs() {
  const vms = (await client.listVms()).vms.filter((v) => ours(v.slug));
  const snapshots = (await client.listSnapshots()).filter((s) => ours(s.slug));
  const rules = (await freestyle.tls.rules.list({ limit: 100 })).rules.filter((r) => r.domain?.startsWith(PREFIX));
  return { vms, snapshots, rules };
}
async function down({ keepSnapshot = false } = {}) {
  const found = await listOurs();
  for (const r of found.rules) await freestyle.tls.rules.delete(r.id).catch((e) => say(`rule ${r.domain} not deleted: ${e.message}`));
  for (const v of found.vms) await client.deleteVm(v.id).catch((e) => say(`machine ${v.slug} not deleted: ${e.message}`));
  if (!keepSnapshot) for (const s of found.snapshots) await client.deleteSnapshot(s.id).catch((e) => say(`snapshot ${s.slug} not deleted: ${e.message}`));
  const left = await listOurs();
  say(`left under ${PREFIX}: machines [${left.vms.map((v) => v.slug)}] snapshots [${left.snapshots.map((s) => s.slug)}] rules [${left.rules.map((r) => r.domain)}]`);
}

// ---- the way in ----
let relay = null;
let domain = null;
async function up() {
  const slug = `${PREFIX}relay-${randomBytes(3).toString("hex")}`;
  domain = `${slug}.style.dev`;
  const key = randomBytes(24).toString("hex");
  const vm = await client.createVm({ slug, snapshotId: "freestyle/ubuntu", ttlSeconds: 4 * 3600, autoDeleteSeconds: 0, metadata: { owner: "manta", purpose: "dev-build", project: "mantaui" }, firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] } });
  execFileSync("tar", ["-czf", join(dir, "relay.tgz"), "-C", release, "node_modules/ws", "scripts/worker/join/relay.mjs"]);
  await client.writeFile(vm.id, "/root/relay.tgz", readFileSync(join(dir, "relay.tgz")));
  await client.exec(vm.id, `mkdir -p /root/r && tar -xzf /root/relay.tgz -C /root/r && systemd-run --unit=join-relay --setenv=RELAY_KEY=${key} "$(command -v node)" /root/r/scripts/worker/join/relay.mjs 8080`);
  await freestyle.tls.rules.create({ action: "allow", domain, source: { public: true }, destination: { vmId: vm.id, port: 8080 } });
  relay = dial({ url: `https://${domain}`, key, port: PORTS.public });
  for (let i = 0; i < 60 && relay.ready() < 4; i++) await sleep(1000);
  assert.ok(relay.ready() >= 4, `the relay at ${domain} takes no connection from this box`);
  say(`relay up: https://${domain} (${relay.ready()} connections held open from this box)`);
}

// ---- one task through a stand-in server ----
function writeJob(name, { model, baseSha, prompt, mock, repo = { id: "mantaui", path: project, setup: SETUP, forge: join(dir, "forge") } }) {
  const jobId = `join-${name}-${Date.now().toString(36)}`;
  const author = { name: git(repo.path, "config", "user.name"), email: git(repo.path, "config", "user.email") };
  const params = {
    kind: "job",
    convId: `conv-${jobId}`,
    projectId: repo.id,
    credMode: "edge",
    workdir: { source: "bundle", branch: `manta/${jobId}`, baseSha, localPath: repo.path, setup: repo.setup, author },
    session: { id: `ses_${randomBytes(13).toString("hex")}`, agent: "build", model, ruleset: [{ action: "*", resource: "*", effect: "allow" }], title: name, prompt: { messageId: `msg_${randomBytes(13).toString("hex")}`, text: prompt } },
    limits: { ceilingMs: 60 * 60000, stallMs: 15 * 60000 },
  };
  const job = {
    release,
    dir,
    publicPort: PORTS.public,
    apiPort: PORTS.api,
    forge: repo.forge,
    mock,
    task: { jobId, params, events: join(dir, `${jobId}.events`), submitted: join(dir, `${jobId}.submitted`) },
    config: {
      dbPath: join(dir, "coordinator.sqlite"),
      logDir: join(dir, "logs"),
      tmpDir: join(dir, "tmp"),
      accept: { min: "0.0.0", max: "99.0.0" },
      desired: { build: "1.0.0", sha256: "0".repeat(64), url: "https://example.invalid/worker" },
      plugin: join(release, "src/coordinator/machines/plugin.mjs"),
      machines: {
        url: `https://${domain}`,
        box,
        prefix: PREFIX,
        stateFile: machinesFile,
        keyFile: KEY_FILE,
        releaseRoot: release,
        snapshotTtlSeconds: 6 * 3600,
        settings: { maxMachines: 2, dailyUsd: 8, projects: { mantaui: { setup: SETUP, cpu: 8, memoryGiB: 16 }, [PNPM.id]: { setup: PNPM.setup } } },
      },
    },
  };
  writeFileSync(join(dir, `${jobId}.json`), JSON.stringify(job), { mode: 0o600 });
  return { ...job.task, file: join(dir, `${jobId}.json`), key: `${jobId}:1`, params };
}

let server = null;
function startServer(task, token) {
  server = spawn(process.execPath, [join(release, "scripts/worker/join/server.mjs"), task.file], { env: { ...process.env, JOIN_MODEL_TOKEN: token }, stdio: ["ignore", "ignore", "pipe"] });
  server.stderr.on("data", (d) => process.stderr.write(d));
}
const events = (task) => (existsSync(task.events) ? readFileSync(task.events, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
let shown = 0;
function show(task) {
  const all = events(task);
  for (const e of all.slice(shown)) if (["ready", "submit", "submitted", "run", "result", "log", "api-refused"].includes(e.type)) say(JSON.stringify(e).slice(0, 700));
  shown = all.length;
  return all;
}
async function until(task, what, test, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
    const all = show(task);
    const hit = test(all);
    if (hit) return hit;
    const refused = all.find((e) => e.type === "submitted" && e.ok === false);
    if (refused) throw new Error(`not submitted: ${refused.error}`);
    if (server.exitCode !== null) throw new Error(`the stand-in ended (${server.exitCode})`);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const control = async (path) => (await fetch(`http://127.0.0.1:${PORTS.api}${path}`)).json();
const machineOf = (key) => JSON.parse(readFileSync(machinesFile, "utf8")).machines[key];

// ---- what the machine holds after its result ----
/** The machine's state for 90 s after its result, each change with its second. */
async function settled(vmId) {
  const from = Date.now();
  const seen = [];
  while (Date.now() - from < 90000) {
    const state = (await client.getVm(vmId))?.state ?? "gone";
    if (state !== seen.at(-1)?.[0]) seen.push([state, Math.round((Date.now() - from) / 1000)]);
    await sleep(2000);
  }
  return seen.map(([state, at]) => `${state} from ${at} s`).join(", ");
}
/** The paused machine is started again: its memory and disk are as the task left them. */
async function wake(vmId) {
  await client.updateVm(vmId, { autoDeleteSeconds: -1, maxRunSeconds: 1800 });
  await client.startVm(vmId);
  await sleep(8000);
}
/** The stored conversations are the engine's own, record by record, subagents included. */
async function compareStored(vmId, task) {
  await client.exec(vmId, `runuser -u manta-worker -- env HOME=/home/manta-worker /usr/local/bin/node /opt/manta/scripts/worker/join/export.mjs ${task.params.session.id} /tmp/export.json`, { timeoutMs: 120000 });
  // (compressed: a long task's records are large)
  const own = JSON.parse(gunzipSync(Buffer.from(await client.exec(vmId, "gzip -c /tmp/export.json | base64 -w0", { timeoutMs: 120000 }), "base64")).toString("utf8"));
  const store = createSqliteStore(join(dir, "coordinator.sqlite"));
  try {
    const lines = [];
    for (const [sessionId, records] of Object.entries(own)) {
      const convId = sessionId === task.params.session.id ? task.params.convId : `${task.params.convId}/${sessionId}`;
      const stored = joinRecords(store.parts(convId));
      const different = records.filter((r, i) => !isDeepStrictEqual(r, stored[i])).length + Math.max(0, stored.length - records.length);
      lines.push(`${convId === task.params.convId ? "root" : "subagent"}: engine ${records.length} records, stored ${stored.length}, different ${different}`);
      if (different) process.exitCode = 1;
    }
    return lines.join("; ");
  } finally {
    store.close();
  }
}

function report(task, all, result, repo = project) {
  const used = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let usd = 0;
  const seen = new Set();
  for (const e of all.filter((x) => x.type === "usage")) {
    if (seen.has(e.usage.id)) continue;
    seen.add(e.usage.id);
    for (const k of Object.keys(used)) used[k] += e.usage.tokens[k] ?? 0;
    usd += e.usage.usd ?? 0;
  }
  const at = (type) => all.find((e) => e.type === type)?.at;
  const outputs = all.filter((e) => e.type === "conv" && e.status?.detail?.firstOutput);
  const waits = outputs.map((e) => e.status.detail.firstOutput.ms).sort((a, b) => a - b);
  const s = (ms) => (ms === undefined || Number.isNaN(ms) ? "?" : `${(ms / 1000).toFixed(1)} s`);
  say(`tokens ${JSON.stringify(used)}, cost $${usd.toFixed(3)} (as the engine priced it), model steps ${seen.size}`);
  say(`submit → machine online ${s(at("submitted") - at("submit"))}, → first output ${s(outputs[0]?.at - at("submit"))}, median wait per step ${s(waits[Math.floor(waits.length / 2)])}, → result ${s(at("result") - at("submit"))}`);
  const stalls = existsSync(join(dir, "stall.log")) ? readFileSync(join(dir, "stall.log"), "utf8").split("\n").filter(Boolean).map((l) => l.split(" ").map(Number)) : [];
  const between = (from, to) => Math.max(0, ...stalls.filter(([t]) => t >= from && t <= to).map(([, ms]) => ms));
  say(`longest stall of the coordinator's process: while the snapshot and machine were made ${between(at("submit"), at("submitted"))} ms, during the task ${between(at("submitted"), at("result"))} ms`);
  say(`frames stored per second at the peak ${Math.max(0, ...all.filter((e) => e.type === "frames-peak").map((e) => e.perSecond))}`);
  const calls = {};
  for (const e of all.filter((x) => x.type === "call")) calls[`${e.what} ${e.status}`] = (calls[`${e.what} ${e.status}`] ?? 0) + 1;
  say(`add-on requests answered: ${JSON.stringify(calls)}`);
  const logs = existsSync(join(dir, "logs")) ? readdirSync(join(dir, "logs"), { recursive: true }).map(String).filter((f) => f.includes(task.jobId)) : [];
  say(`engine log arrived: ${logs.map((f) => `${f} (${statSync(join(dir, "logs", f)).size} bytes)`).join(", ") || "NO"}`);
  const branch = task.params.workdir.branch;
  const commits = result.git.commits ? git(repo, "log", "--format=%h %an <%ae> %s", `${task.params.workdir.baseSha}..${branch}`) : "";
  say(`result: ${result.outcome}/${result.endCode}, git ${JSON.stringify(result.git)}${result.note ? `\nnote: ${result.note}` : ""}`);
  say(`box-side branch ${branch}: ${commits ? `\n${commits}` : "no commit"}; remotes of the box clone: ${git(repo, "remote") || "none"}`);
  say(`result text:\n${result.resultText}`);
}

const oneResult = (all) => all.filter((e) => e.type === "result").map((e) => e.result);

async function runTask(name, options, token, during) {
  const task = writeJob(name, options);
  shown = 0;
  say(`task ${name}: ${task.jobId}`);
  startServer(task, token);
  await during?.(task);
  await until(task, "the result", (all) => oneResult(all).length, 75 * 60000);
  await sleep(5000); // a second result would have come by now
  const all = show(task);
  const results = oneResult(all);
  assert.equal(results.length, 1, "one result, taken once");
  report(task, all, results[0], options.repo?.path);
  return { task, result: results[0] };
}
const stopServer = async () => {
  server.kill("SIGKILL");
  await sleep(1000);
};

/** A base commit with `config` as the task's own engine config: never in the release. */
function configBase(repo, config, why) {
  git(repo, "checkout", "-q", "-B", "dry-base", "main");
  writeFileSync(join(repo, "opencode.jsonc"), JSON.stringify(config));
  git(repo, "add", "opencode.jsonc");
  git(repo, "commit", "-qm", why);
  const baseSha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  return baseSha;
}
// (the engine sends a request only when it holds a key: the edge replaces it)
const goBase = (repo) => configBase(repo, { providers: { "opencode-go": { settings: { apiKey: "placeholder-replaced-at-the-edge" } } } }, "the model's placeholder key");

/** A scripted model, and the base commit of a task that talks to it: named in the task's own base, never in the release. */
async function scripted(repo, scripts) {
  const seen = [];
  const mock = await startMockAnthropic({
    decideFn: (body) => {
      if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "title" };
      const script = /SCRIPT\[([\w-]+)\]/.exec(JSON.stringify(body.messages[0]))?.[1];
      const turn = body.messages.filter((m) => m.role === "assistant").length;
      seen.push(`${script}:${turn}`);
      const step = scripts[script]?.(turn, JSON.stringify(body.messages)) ?? "ok";
      return typeof step === "string" ? { kind: "text", text: step } : { kind: "tool", ...step };
    },
  });
  const baseSha = configBase(repo, { providers: { anthropic: { settings: { baseURL: `https://${domain}/mock/v1` } } } }, "dry run: the scripted model");
  return { mock, seen, baseSha };
}

/** The independent case: another project, another package manager. Made here, with its lock file. */
function makePnpmProject() {
  const path = join(dir, "pnpm-project");
  const forge = join(dir, "pnpm-forge");
  if (!existsSync(path)) {
    mkdirSync(path);
    git(path, "init", "-q", "-b", "main");
    git(path, "config", "user.name", "Join Case");
    git(path, "config", "user.email", "join@example.com");
    writeFileSync(join(path, "package.json"), JSON.stringify({ name: "join-case", private: true, packageManager: `pnpm@${PNPM.version}`, scripts: { test: "node -e \"console.log('DEP-' + require('ms')('2s'))\"" }, dependencies: { ms: "2.1.3" } }, null, 2));
    writeFileSync(join(path, ".gitignore"), "node_modules/\n");
    execFileSync("npx", ["-y", `pnpm@${PNPM.version}`, "install", "--lockfile-only", "--store-dir", join(dir, "pnpm-store")], { cwd: path, env: { ...process.env, npm_config_cache: join(dir, "npm-cache") } });
    rmSync(join(path, "node_modules"), { recursive: true, force: true });
    git(path, "add", "-A");
    git(path, "commit", "-qm", "a pnpm project with one dependency");
    execFileSync("git", ["clone", "-q", "--no-hardlinks", path, forge]);
  }
  return { id: PNPM.id, path, setup: PNPM.setup, forge };
}

const PHASES = {
  // a second project, with pnpm, from no snapshot to a result
  async pnpm() {
    const repo = makePnpmProject();
    const steps = [
      { name: "write", input: { path: "note.txt", content: "written with the write tool\n" } }, // the file guard asks the box first
      { name: "shell", input: { command: "pnpm test > out.txt 2>&1; cat out.txt && git add note.txt out.txt && git commit -qm 'the test output'", description: "test" } },
    ];
    const scripts = { pnpm: (turn, text) => steps[turn] ?? (text.includes("DEP-2000") ? "the dependency works" : "the dependency is missing") };
    const { mock, baseSha } = await scripted(repo.path, scripts);
    const { task, result } = await runTask("pnpm", { model: "anthropic/claude-haiku-4-5", baseSha, prompt: "SCRIPT[pnpm] go", mock: Number(new URL(mock.url).port), repo }, dryRoute("placeholder-no-real-model"));
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.equal(result.resultText, "the dependency works");
    assert.deepEqual([result.git.commits, result.git.delivered, result.git.uncommitted], [1, true, { count: 0, paths: [] }]);
    const vmId = machineOf(task.key).vmId;
    say(`machine after the result: ${await settled(vmId)}`);
    say(`removal: ${JSON.stringify(await control(`/control/remove?key=${encodeURIComponent(task.key)}`))}; the machine is ${(await client.getVm(vmId)) ? "STILL THERE" : "gone"}`);
    await stopServer();
    await mock.close();
  },


  // one line, no tools: the path, the rule and the key work; a clean machine is paused, then removed
  async probe() {
    assert.ok(goKey, "OPENCODE_GO_KEY is not set");
    const { task, result } = await runTask("probe", { model: "opencode-go/glm-5.4", baseSha: goBase(project), prompt: "Reply with the single word OK. Do not use any tool." }, goRoute());
    assert.equal(result.outcome, "done", JSON.stringify(result));
    const vmId = machineOf(task.key)?.vmId;
    say(`machine after the result: ${await settled(vmId)}`);
    say(`removal: ${JSON.stringify(await control(`/control/remove?key=${encodeURIComponent(task.key)}`))}; the machine is ${(await client.getVm(vmId)) ? "STILL THERE" : "gone"}`);
    await stopServer();
  },

  // the whole path with the scripted model; the coordinator's process and then the stand-in are killed -9 while the task waits
  async dry() {
    const scripts = {
      work: (turn, text) =>
        [
          { name: "shell", input: { command: "echo hello > a.txt && git add a.txt && git commit -qm 'dry run' && echo ok", description: "commit" } },
          { name: "subagent", input: { agent: "general", description: "report", prompt: "SCRIPT[child] report" } },
          { name: "shell", input: { command: "echo draft > notes.txt", description: "leave a file" } },
          { name: "shell", input: { command: "sleep 120; echo CHECK-$((40+2))", description: "wait", background: true } },
        ][turn] ?? (text.includes("CHECK-42") ? "dry run done" : "waiting for the check"),
      child: (turn) => (turn === 0 ? { name: "progress_report", input: { label: "from the subagent" } } : "reported"),
    };
    const { mock, seen, baseSha } = await scripted(project, scripts);
    const dryToken = `sk-dry${randomBytes(30).toString("hex").slice(0, 45)}`;
    let vmBefore;
    const { task, result } = await runTask("dry", { model: "anthropic/claude-haiku-4-5", baseSha, prompt: "SCRIPT[work] go", mock: Number(new URL(mock.url).port) }, dryRoute(dryToken), async (task) => {
      await until(task, "the task to wait for its command", () => seen.includes("work:4"), 40 * 60000);
      vmBefore = machineOf(task.key).vmId;
      const first = (await control("/control/pid")).pid;
      say(`killing the coordinator's process (${first}) with -9`);
      process.kill(first, "SIGKILL");
      await until(task, "another coordinator process", (all) => all.filter((e) => e.type === "log" && /ended/.test(e.message)).length, 30000);
      await sleep(8000);
      say(`coordinator's process now: ${(await control("/control/pid")).pid}`);
      say("killing the stand-in server with -9 and starting it again");
      await stopServer();
      await sleep(3000);
      startServer(task, dryRoute(dryToken));
    });
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.equal(machineOf(task.key).vmId, vmBefore, "the machine the same");
    say(`machine the same after both kills (${vmBefore}); task machines on the account: ${(await listOurs()).vms.filter((v) => v.slug.includes("-task-")).length}`);
    assert.deepEqual(result.git.uncommitted, { count: 1, paths: ["notes.txt"] });
    assert.ok(result.note?.includes("notes.txt"), "the result says which file keeps the machine");
    say(`machine after the result: ${await settled(vmBefore)}`);
    say(`removal of a kept machine: ${JSON.stringify(await control(`/control/remove?key=${encodeURIComponent(task.key)}`))}`);
    await wake(vmBefore);
    say(`stored against the engine's export: ${await compareStored(vmBefore, task)}`);
    const scan = await keyScan(client, vmBefore, dryToken);
    say(`key search (dry token): ${scan.line}`);
    assert.ok(scan.ok);
    await stopServer();
    await client.deleteVm(vmBefore);
    await mock.close();
  },

  async real() {
    assert.ok(goKey, "OPENCODE_GO_KEY is not set");
    const { task, result } = await runTask("424", { model: "opencode-go/glm-5.4", baseSha: goBase(project), prompt: readFileSync(join(dir, "brief.md"), "utf8") }, goRoute());
    const vmId = machineOf(task.key)?.vmId;
    say(`machine after the result: ${await settled(vmId)}, ${machineOf(task.key)?.keep ? "kept" : "not kept"}`);
    await wake(vmId);
    say(`stored against the engine's export: ${await compareStored(vmId, task)}`);
    const scan = await keyScan(client, vmId, goKey);
    say(`key search: ${scan.line}`);
    if (!scan.ok) process.exitCode = 1;
    const removal = await control(`/control/remove?key=${encodeURIComponent(task.key)}`);
    say(`removal: ${JSON.stringify(removal)}; the machine is ${(await client.getVm(vmId)) ? "still there (deleted by this run's cleanup)" : "gone"}`);
    writeFileSync(join(dir, "424.diff"), `${git(project, "diff", task.params.workdir.baseSha, task.params.workdir.branch)}\n`);
    await stopServer();
  },
};

let cleaning = null;
const cleanup = () => {
  cleaning ??= (async () => {
    server?.kill("SIGKILL");
    relay?.close();
    await down({ keepSnapshot: process.env.KEEP === "1" });
    if (process.env.KEEP !== "1") rmSync(machinesFile, { force: true });
  })();
  return cleaning;
};
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void cleanup().finally(() => process.exit(130)));

let failed = null;
try {
  if (!phases.includes("down")) {
    await up();
    for (const phase of phases) await PHASES[phase]();
  }
} catch (e) {
  failed = e;
  console.error(e.stack ?? e);
} finally {
  await cleanup();
}
process.exit(failed ? 1 : (process.exitCode ?? 0));
