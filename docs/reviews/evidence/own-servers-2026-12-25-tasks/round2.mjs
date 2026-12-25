// #486 PR 2 and its two reboot gaps, through the REAL task-completion path: the box is a real manta-server start (its job engine,
// coordinator, repeat check, result delivery) with a real OpenCode and a scripted model, the server is a systemd container (`srv`), and
// its tasks run a real worker and OpenCode behind the login proxy, with a scripted model there too (127.0.0.1:443, where
// api.anthropic.com points, counts direct calls). Every login is a planted worthless one. Run by round2.sh.
// It prints PASS / FAIL per check and goes on after a FAIL.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnServers } from "/work/src/server/ownServers.mjs";
import { hardenGitArgs } from "/work/src/server/gitHardening.mjs";
import { ensureBinary } from "/work/scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "/work/scripts/opencode-v2/mock-anthropic.mjs";
import { basicAuthHeader, startSandbox } from "/work/scripts/opencode-v2/sandbox.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sh = (command) => execFileSync("bash", ["-c", command], { encoding: "utf8" }).trim();
/** A shell line run in the server; "" when the server can't be asked. */
const srv = (script) => {
  try {
    return execFileSync("docker", ["exec", "-i", "srv", "bash", "-s"], { input: script, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
  } catch (e) {
    return String(e.stdout ?? "").trim();
  }
};
const until = async (what, seconds) => {
  for (let i = 0; i < seconds * 2; i++) {
    const value = await what();
    if (value) return value;
    await sleep(500);
  }
  return false;
};
const PORT = 8787;
const URL_ = `http://100.64.0.1:${PORT}`;
const TOKEN = "PLANTED-model-token-7f3a";
const MODEL_ID = "anthropic/claude-haiku-4-5";

// ---- the model inside the server: "RUN: <command>" runs it, then says so ("SLOWREPLY": in 20 parts, 5 s apart). A run the box resumed
// reads the file that exists only in its workspace and counts the delivered commit, then says what it read ----
const MODEL = `
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tcp } from "node:net";
const note = (o) => appendFileSync("/root/model.log", JSON.stringify({ t: Date.now(), ...o }) + "\\n");
tcp((s) => { appendFileSync("/root/direct.log", Date.now() + "\\n"); s.destroy(); }).listen(443, "127.0.0.1");
createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw || "{}");
  const names = (body.tools ?? []).map((t) => t.name);
  const login = createHash("sha256").update(String(req.headers.authorization)).digest("hex") === "${createHash("sha256").update(`Bearer ${TOKEN}`).digest("hex")}";
  const all = JSON.stringify(body.messages ?? []);
  const last = body.messages?.at(-1);
  const result = Array.isArray(last?.content) ? last.content.find((c) => c.type === "tool_result") : null;
  const tag = /TAG-[a-z]+/.exec(all)?.[0] ?? "none";
  const resumed = all.includes("The box resumes it now");
  note({ login, turn: names.length > 0, status: 200, tag, resumed });
  const asked = resumed ? "echo SEEN $(cat only.txt) COMMITS $(git log --format=%s | grep -c -x made)" : /RUN: ([^"\\\\]+)/.exec(all)?.[1];
  const command = names.length && !result ? asked : null;
  const send = (type, data) => res.write("event: " + type + "\\ndata: " + JSON.stringify({ type, ...data }) + "\\n\\n");
  const usage = { input_tokens: 10, output_tokens: 1 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { id: "msg_" + Date.now(), type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  if (command) {
    send("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_" + Date.now(), name: names.find((n) => /shell|bash/i.test(n)), input: {} } });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "check" }) } });
  } else {
    const slow = names.length && !resumed && all.includes("SLOWREPLY");
    const read = resumed ? (/SEEN[^"\\\\]*/.exec(JSON.stringify(result?.content ?? ""))?.[0] ?? "NOTHING-READ") : "";
    const text = resumed ? "CONTINUED " + tag + " " + read : "DONE " + tag;
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    if (slow) appendFileSync("/root/replying", "x");
    for (let i = 0; slow && i < 20; i++) {
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "p" + i + " " } });
      await new Promise((r) => setTimeout(r, 5000));
    }
    send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  }
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 20 } });
  send("message_stop", {});
  res.end();
}).listen(9999, "127.0.0.1");
`;

// ---- the box: its OpenCode's model is this one. It answers the repeat check: "ASKME" in the task's commands → something went out ----
const checks = [];
function decide(body) {
  const all = JSON.stringify(body.messages ?? []);
  if (!all.includes("Before the box repeats it")) return { kind: "text", text: "noted" };
  const sent = all.includes("ASKME");
  checks.push(sent ? "some" : "none");
  return { kind: "text", text: JSON.stringify({ effect: sent ? "some" : "none", kind: sent ? "send" : null, done: null, total: null, evidence: [{ quote: "git commit -qm made" }] }) };
}

const dir = mkdtempSync(join(tmpdir(), "manta-box-"));
const home = join(dir, "home");
const repo = join(dir, "project");
const state = (...p) => join(home, ".manta", ...p);
const git = (cwd, ...args) => execFileSync("git", hardenGitArgs(["-C", cwd, ...args]), { encoding: "utf8" }).trim();
for (const d of [join(home, ".claude"), state("agents", "dev")]) mkdirSync(d, { recursive: true });
writeFileSync("/work/RELEASE.json", JSON.stringify({ git_sha: "r1" }));
writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: "r", expiresAt: 9e12 } }));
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
writeFileSync(state("agents", "dev", "agent.md"), "---\nname: Dev\ndescription: Writes code.\nisolation: worktree\n---\nYou are Dev.\n");
execFileSync("tmux", ["new-session", "-d", "-s", "project", "-c", repo], { env: { ...process.env, TMUX_TMPDIR: dir } });

const binary = await ensureBinary();
const mock = await startMockAnthropic({ decideFn: decide });
const sandbox = await startSandbox({
  binary,
  env: { ANTHROPIC_API_KEY: "placeholder" },
  config: { providers: { anthropic: { settings: { baseURL: `${mock.url}/v1` } } }, agents: { "agent-dev": { mode: "primary", description: "Dev", system: "You are Dev." } } },
});
async function box(path, init = {}) {
  const res = await fetch(`${sandbox.url}${path}`, { ...init, headers: { authorization: basicAuthHeader(sandbox.password), "content-type": "application/json" } });
  if (!res.ok) throw new Error(`${path} ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

// the join command, written to the list the server reads
const { command } = await createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: state("own-servers.json"), cacheDir: join(dir, "rel") }).mintCommand(URL_);

let serverChild, callId = 0;
const calls = new Map();
const serverLog = [];
async function startServer() {
  const env = {
    PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, MANTA_STATE_HOME: home, TMUX_TMPDIR: dir,
    MANTA_MOBILE_PORT: String(PORT), MANTA_MOBILE_HOST: "0.0.0.0", MANTA_OPENCODE_PASSWORD: sandbox.password, MANTA_GATEWAY_BASE: "off", MANTA_OWN_SERVER_TASKS: "1",
    WORKERS_E2E: JSON.stringify({ opencodeUrl: sandbox.url, publicUrl: URL_, dir, releaseRoot: "/work", ownServer: true }),
  };
  serverChild = spawn(process.execPath, ["--import", "/work/src/server/workers.serverChild.fixture.mjs", "/work/src/server/index.mjs"], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  for (const s of [serverChild.stdout, serverChild.stderr]) s.on("data", (d) => serverLog.push(String(d)));
  let ready = false;
  serverChild.on("message", (m) => {
    if (m.ready) ready = true;
    calls.get(m.id)?.(m);
  });
  if (!(await until(() => ready, 60))) throw new Error(`the box server did not start: ${serverLog.join("").slice(-3000)}`);
}
async function killServer() {
  const gone = new Promise((r) => serverChild.once("exit", r));
  serverChild.kill("SIGKILL");
  await gone;
}
const server = (op, args) =>
  new Promise((resolve, reject) => {
    const id = ++callId;
    calls.set(id, (m) => (calls.delete(id), m.error ? reject(new Error(m.error)) : resolve(m.value)));
    serverChild.send({ id, op, args });
  });

srv("mkdir -p /etc/systemd/system/manta-login.service.d && printf '[Service]\\nEnvironment=MANTA_LOGIN_UPSTREAM=http://127.0.0.1:9999\\n' > /etc/systemd/system/manta-login.service.d/test.conf");
await startServer();
say("join", await new Promise((resolve) => {
  const p = spawn("bash", ["-c", `docker exec srv bash -c "$(printf %s ${Buffer.from(command.replace("sudo ", "")).toString("base64")} | base64 -d)" 2>&1 | tail -3`]);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.on("close", () => resolve(out.trim()));
}));
writeFileSync(join(dir, "model.mjs"), MODEL);
sh(`docker cp ${join(dir, "model.mjs")} srv:/root/model.mjs`);
srv(`node=$(find /opt -type f -name node -perm -u+x | head -1)
printf '[Service]\\nExecStart=%s /root/model.mjs\\nRestart=always\\n[Install]\\nWantedBy=multi-user.target\\n' "$node" > /etc/systemd/system/model.service
systemctl daemon-reload && systemctl enable --quiet --now model.service`);

const lead = (await box("/api/session", { method: "POST", body: JSON.stringify({ location: { directory: repo } }) })).data.id;
await server("slug", { directory: repo });
const records = () => server("records");
const rounds = async (id) => (await records()).filter((j) => j.rootJobId === id);
/** The messages the box put in the lead's chat that name `tag` (what the lead's model then says is not one). */
const cards = async (tag) => (await box(`/api/session/${lead}/message`)).data.filter((m) => m.type !== "assistant" && JSON.stringify(m).includes(tag)).map((m) => JSON.stringify(m));

async function startTask(tag, text) {
  const res = await server("start", { prompt: `${tag} ${text}`, agent: "agent-dev", isolation: "worktree", model: MODEL_ID, parentSessionID: lead, parentDirectory: repo, title: tag });
  if (!res.ok) throw new Error(`no task: ${JSON.stringify(res)}`);
  await until(async () => (await records()).find((j) => j.id === res.job.id)?.launchState !== "placing", 90);
  return (await records()).find((j) => j.id === res.job.id);
}
const homes = () => new Set(srv("ls /var/lib/manta-server/homes").split("\n").filter((h) => h.startsWith("t-")));
/** A task on the server, with the name of its workspace there. */
async function start(tag, text) {
  const before = homes();
  const job = await startTask(tag, text);
  check(`${tag}: it runs on the server`, job.place?.on === "machine", job.place ? job.place.key : "on the box");
  const name = await until(() => [...homes()].find((h) => !before.has(h)), 90);
  return { id: job.id, tag, name };
}
const state_ = (name) => /"state":"([a-z]+)"/.exec(srv(`grep -ho '"name":"${name}","state":"[a-z]*"' /var/lib/manta-server/workspaces/*.json`))?.[1];
const unitState = (name) => srv(`systemctl is-active manta-ws@${name}.service`);
const socketState = (name) => srv(`systemctl is-active manta-ws@${name}.socket`);
const processes = (name) => Number(srv(`id=$(stat -c %u /var/lib/manta-server/homes/${name}); ps -u "$id" -o pid= | wc -l`));
const loginFile = (name) => srv(`test -f /run/manta-login/${name}.json && echo yes || echo no`);
const only = (name) => srv(`cat /var/lib/manta-server/homes/${name}/project/only.txt`);
const modelLog = () => srv("cat /root/model.log").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const direct = () => Number(srv("test -f /root/direct.log && wc -l < /root/direct.log || echo 0"));
const onBranch = (task) => {
  const branches = git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter((b) => b !== "main" && b.endsWith(task.id));
  return branches.length === 1 && git(repo, "log", branches[0], "--format=%s").split("\n").filter((s) => s === "made").length === 1;
};
/** 30 connections to the workspace's held port, from a program of the server that is no part of any task. */
const knock = (name) => {
  const port = srv(`sed -n 's/^ListenStream=127.0.0.1://p' /etc/systemd/system/manta-ws@${name}.socket.d/port.conf`);
  return srv(`n=0; for i in $(seq 30); do if runuser -u nobody -- bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}; sleep 0.1' 2>/dev/null; then n=$((n+1)); fi; done; sleep 3; echo $n`);
};
const COMMIT = "RUN: echo work > made.txt && git add made.txt && git commit -qm made && echo LOCAL-ONLY > only.txt";

say("== prepare (until the project is ready there, a task goes to the box)");
let ready = false;
for (let i = 0; i < 60 && !ready; i++, await sleep(15_000)) ready = (await startTask("TAG-warm", "say ok")).place?.on === "machine";
check("the project is prepared on the server and a task runs there", ready);
check("that task ends", Boolean(await until(async () => (await records()).filter((j) => j.title === "TAG-warm").every((j) => j.status === "done"), 180)));

say("== a task that ends and rests");
const resting = await start("TAG-rest", "say ok");
check("it reaches the lead once, done", await until(async () => (await cards("DONE TAG-rest")).length === 1, 120));
check("its workspace rests", await until(() => state_(resting.name) === "resting", 90), state_(resting.name));

let seen = 0;

async function running(task) {
  if (!(await until(() => srv("test -f /root/replying && echo y") === "y", 150))) say("the slow reply never started");
  check(`${task.tag}: running, a commit delivered and a file only in its workspace`, unitState(task.name) === "active" && only(task.name) === "LOCAL-ONLY" && Boolean(await until(() => onBranch(task), 60)));
}
let rebootAt = 0; // the last reboot (the server's clock is the machine's)
let firstRebootAt = 0;
async function reboot(beforeIt = () => {}) {
  beforeIt();
  say("reboot");
  rebootAt = Date.now();
  firstRebootAt ||= rebootAt;
  sh("docker restart -t 30 srv >/dev/null");
  if (!(await until(() => ["running", "degraded"].includes(srv("systemctl is-system-running")), 120))) say("the server is not fully up:", srv("systemctl is-system-running"));
}
/** One continuation on the same workspace, with both files of the first round, and one result. */
async function continuedOnce(task, workspaces) {
  const two = await until(async () => (await rounds(task.id)).find((j) => j.continues === task.id && j.status === "done"), 420);
  const all = await rounds(task.id);
  check(`${task.tag}: continued once, on the server`, Boolean(two) && all.length === 2 && two.place?.on === "machine", all.map((j) => `${j.status}:${j.place?.key?.split(":")[1] ?? "box"}`).join(" "));
  await until(async () => (await cards(task.tag)).length > 0, 90);
  await sleep(20_000);
  const got = await cards(task.tag);
  check(`${task.tag}: one result reported`, got.length === 1, `${got.length} messages`);
  check(`${task.tag}: it read the file only the workspace has, and the delivered commit`, got[0]?.includes("SEEN LOCAL-ONLY COMMITS 1"), /(CONTINUED|cut off)[^"\\]*/.exec(got[0] ?? "")?.[0] ?? "no text");
  check(`${task.tag}: in the same workspace, with no new one`, only(task.name) === "LOCAL-ONLY" && homes().size === workspaces, `${homes().size} of ${workspaces} workspaces`);
  check(`${task.tag}: the commit is on the box's branch once`, onBranch(task));
}
/** systemd's own journal of the worker's service since `since`: what systemd said (PID 1), and what the worker's processes said. */
const journal = (name, since) =>
  srv(`journalctl -u manta-ws@${name}.service --since @${Math.floor(since / 1000)} --no-pager -o json`)
    .split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .map((e) => ({ at: Number(e.__REALTIME_TIMESTAMP) / 1000, systemd: e._PID === "1", message: String(e.MESSAGE) }));
const loginAt = async (name) => 1000 * Number(await until(() => srv(`stat -c %.6Y /run/manta-login/${name}.json 2>/dev/null`), 200));
/** Check 1: the worker's starts between the boot and the moment the login file was written. */
function startsFromJournal(name, login) {
  const lines = journal(name, rebootAt);
  const started = lines.filter((e) => e.systemd && /^Started /.test(e.message));
  const before = started.filter((e) => e.at < login).length;
  const stamp = (at) => `+${((at - rebootAt) / 1000).toFixed(3)} s`;
  console.log(`---- systemd's journal of manta-ws@${name}.service since the reboot; login file written at ${stamp(login)}`);
  for (const e of lines.filter((e) => e.systemd || e.at < login).slice(0, 40)) console.log(`  ${stamp(e.at)} ${e.systemd ? "systemd" : "worker "} ${e.message.slice(0, 200)}`);
  console.log("----");
  return { before, after: started.length - before, processLines: lines.filter((e) => !e.systemd && e.at < login).length };
}
/** Check 4: what the scripted model recorded of every call since `since`. */
function loginOnCalls(label, since) {
  const calls = modelLog().filter((c) => c.t >= since);
  const without = calls.filter((c) => !c.login).length;
  check(`${label}: every model call carries the login`, calls.length > 0 && without === 0, `${calls.length} calls, ${calls.filter((c) => c.turn).length} of them turns, ${without} without it`);
}
async function finish() {
  say(failed ? `${failed} FAILED` : "all passed");
  if (failed) {
    mkdirSync("/work/out", { recursive: true });
    writeFileSync("/work/out/server.log", serverLog.join(""));
    console.log("---- box server log (tail)\n" + serverLog.join("").split("\n").filter((l) => !l.startsWith("[latency]") && /delegate|recovery|workers|error|warn/i.test(l)).slice(-60).join("\n"));
    console.log("---- records\n" + (existsSync(state("delegate-jobs.json")) ? JSON.stringify(JSON.parse(readFileSync(state("delegate-jobs.json"), "utf8")).map?.((j) => [j.title, j.status, j.error, j.completionDelivery, j.place?.key]) ?? "?") : "none"));
  }
  await killServer();
  await sandbox.stop();
  await mock.close();
  execFileSync("tmux", ["kill-server"], { env: { ...process.env, TMUX_TMPDIR: dir } });
  process.exit(failed ? 1 : 0);
}

const restingStayed = () => check("the resting task stayed stopped", state_(resting.name) === "resting" && processes(resting.name) === 0, `${state_(resting.name)}, ${processes(resting.name)} processes`);

say("== (a)(b) the server reboots under a running task; local programs connect before its login is back");
srv("rm -f /root/replying");
const active = await start("TAG-reboot", `SLOWREPLY ${COMMIT}`);
await running(active);
let workspaces = homes().size;
await reboot();
await until(() => srv("test -f /run/manta-login/walls-ok && echo y") === "y", 60);
say("walls proven; login file", loginFile(active.name), "service", unitState(active.name), "socket", socketState(active.name));
const connected = knock(active.name);
const after = [unitState(active.name), processes(active.name), loginFile(active.name), socketState(active.name)];
check("(a) connections after the proof and before the login don't start the worker", after[0] !== "active" && after[1] === 0 && after[2] === "no", `${connected}/30 connected; service ${after[0]}, ${after[1]} processes, login file ${after[2]}`);
check("(a) and the port stays held", after[3] === "active", `socket ${after[3]} ${srv(`systemctl show -p Result --value manta-ws@${active.name}.socket`)}`);
const bootedAt = Date.now();
const login = await loginAt(active.name);
check("(a) it starts once the box gives the login", Boolean(await until(() => unitState(active.name) === "active" && loginFile(active.name) === "yes", 150)), `${((Date.now() - bootedAt) / 1000).toFixed(0)} s later`);
const starts = startsFromJournal(active.name, login);
check("check 1: the journal records the start that followed the login", starts.after >= 1, `${starts.after} after the login`);
check("check 1: no start of the worker between the boot and the login", login > 0 && starts.before === 0, `${starts.before} starts, ${starts.processLines} lines from its processes before the login`);
if (process.env.CONTROL) await finish();
await continuedOnce(active, workspaces);
loginOnCalls("check 4 (first reboot)", rebootAt);
restingStayed();

say("== (c) a reboot while the repeat check says ask");
srv("rm -f /root/replying");
const asking = await start("TAG-ask", `SLOWREPLY ${COMMIT} && echo ASKME`);
await running(asking);
await reboot();
check("(c) it is reported, once, as cut off", await until(async () => (await cards("TAG-ask")).length === 1, 420));
await sleep(90_000); // longer than a sweep of the box
const askRounds = await rounds(asking.id);
check("(c) the check was asked and led to no continuation", checks.includes("some") && askRounds.length === 1 && askRounds[0].status === "failed" && (await cards("TAG-ask")).length === 1, `${askRounds.length} rounds, checks ${checks.join(" ")}`);
check("(c) the work is kept, stopped", only(asking.name) === "LOCAL-ONLY" && state_(asking.name) === "resting" && processes(asking.name) === 0, state_(asking.name));
restingStayed();

say("== (e) the box and the server restart together");
srv("rm -f /root/replying");
const both = await start("TAG-both", `SLOWREPLY ${COMMIT}`);
await running(both);
workspaces = homes().size;
await killServer();
await reboot();
await startServer();
await continuedOnce(both, workspaces);
restingStayed();

// ---- check 2: part 3b of own-servers-2026-12-25/join-update-remove.sh, on a task's worker that runs with its (planted) login ----
say("== 3b: the port is attacked while the logged-in worker is killed 15 times");
srv("rm -f /root/replying");
const attacked = await start("TAG-attack", `SLOWREPLY ${COMMIT}`);
await running(attacked);
const unit = `manta-ws@${attacked.name}`;
const port = srv(`sed -n 's/^ListenStream=127.0.0.1://p' /etc/systemd/system/${unit}.socket.d/port.conf`);
// the attacker itself: the program committed in part 3b, unchanged but for the port
writeFileSync(join(dir, "att.mjs"), /cat > \/tmp\/att\.mjs <<'JS'\n([\s\S]*?)\nJS\n/.exec(readFileSync("/work/docs/reviews/evidence/own-servers-2026-12-25/join-update-remove.sh", "utf8"))[1]);
sh(`docker cp ${join(dir, "att.mjs")} srv:/root/att.mjs`);
srv(`id attacker >/dev/null 2>&1 || useradd -m attacker
cp "$(find /opt -type f -name node -perm -u+x | head -1)" /tmp/node; chmod 755 /tmp/node
sed "s/8800/${port}/g" /root/att.mjs > /tmp/att.mjs; chmod 644 /tmp/att.mjs`);
const attack = (file, ms) => `setpriv --reuid=attacker --regid=attacker --clear-groups /tmp/node /tmp/att.mjs ${ms} > ${file} 2>&1`;
const attackedAt = Date.now();
srv(`nohup ${attack("/tmp/att.log", 75000)} < /dev/null & disown`);
await sleep(2000);
const worker = () => srv(`p=$(systemctl show -p MainPID --value ${unit}.service); [ "$p" != 0 ] && [ "$(stat -c %U /proc/$p)" = mw-${attacked.name} ] && tr '\\0' ' ' < /proc/$p/cmdline | grep -q 'worker run' && echo $p`);
const killed = [];
for (let i = 1; i <= 15; i++) {
  const pid = await until(() => { const p = worker(); return p && !killed.includes(p) && p; }, 30);
  if (!pid) break;
  await sleep(1000);
  const now_ = [worker() === pid, unitState(attacked.name), loginFile(attacked.name), socketState(attacked.name)];
  if (!now_[0]) continue;
  srv(`kill -9 ${pid}`);
  killed.push(pid);
  console.log(`  kill ${i} at +${((Date.now() - attackedAt) / 1000).toFixed(1)} s: pid ${pid} (mw-${attacked.name}, worker run), service ${now_[1]}, login file ${now_[2]}, socket ${now_[3]}`);
}
check("check 2: the logged-in worker was running at each of 15 kills", killed.length === 15, `${killed.length} kills of ${new Set(killed).size} different processes`);
const back = await until(() => { const p = worker(); return p && !killed.includes(p) && p; }, 60);
check("check 2: the worker comes back", Boolean(back) && unitState(attacked.name) === "active", `pid ${back}, service ${unitState(attacked.name)}, ${srv(`systemctl show -p NRestarts --value ${unit}.service`)} restarts`);
await until(() => /port not taken|TAKEN/.test(srv("cat /tmp/att.log")), 90);
const attackLog = srv("cat /tmp/att.log");
check("check 2: the port was never taken", /port not taken: [1-9]\d* connections/.test(attackLog) && !/TAKEN|STOLEN/.test(attackLog), attackLog.replace(/\n/g, " | "));
// the attacker does take a port that is freed: a plain listener of root's, ended under it
srv(`sed "s/8800/8899/g" /root/att.mjs > /tmp/att.mjs
/tmp/node -e 'require("net").createServer(c=>c.on("error",()=>{})).listen(8899,"127.0.0.1"); setTimeout(()=>process.exit(), 3000)' < /dev/null > /dev/null 2>&1 &
sleep 0.5; timeout 8 ${attack("/tmp/att-control.log", 6000)}`);
const controlLog = srv("cat /tmp/att-control.log");
check("check 2: the same attacker takes a port that is freed", /PORT 8899 TAKEN/.test(controlLog), controlLog.replace(/\n/g, " | "));
check("check 2: the task goes on to its result, once", Boolean(await until(async () => (await cards("DONE TAG-attack")).length === 1, 240)), (await rounds(attacked.id)).map((j) => j.status).join(" "));

say("== the server reboots and the wall proof fails");
srv("rm -f /root/replying");
const walled = await start("TAG-walled", `SLOWREPLY ${COMMIT}`);
await running(walled);
await reboot(() => {
  srv("printf '[Service]\\nIPAddressDeny=\\n' > /etc/systemd/system/manta-ws@.service.d/zz-nowall.conf");
  seen = modelLog().length;
});
await sleep(20_000);
knock(walled.name);
let ran = false;
for (let i = 0; i < 90; i++, await sleep(1000)) ran ||= unitState(walled.name) === "active";
check("a failed proof starts nothing, also when a program connects", !ran && processes(walled.name) === 0 && srv("test -f /run/manta-login/walls-ok && echo y") !== "y", ran ? "its service ran" : "never active");
check("and no model call since the boot", modelLog().slice(seen).length === 0, `${modelLog().slice(seen).length} calls`);
check("its work is kept", only(walled.name) === "LOCAL-ONLY", state_(walled.name));
restingStayed();

// ---- check 3: past the 10 minutes after which the box declares a silent server's task lost ----
say("== check 3: wait past 10 minutes for the failed safety check's report");
const reported = await until(async () => (await cards("TAG-walled")).length > 0, 900);
const reportedAfter = (Date.now() - rebootAt) / 1000;
await sleep(Math.max(150_000, rebootAt + 13 * 60_000 - Date.now()));
const report = await cards("TAG-walled");
const walledRounds = await rounds(walled.id);
const waited = ((Date.now() - rebootAt) / 60_000).toFixed(1);
check("check 3: exactly one report to the lead", Boolean(reported) && report.length === 1, `${report.length} messages ${waited} min after the reboot, the first after ${reportedAfter.toFixed(0)} s`);
check("check 3: no continuation", walledRounds.length === 1 && !(await records()).some((j) => j.continues === walled.id), walledRounds.map((j) => `${j.status} ${j.error ?? ""}`).join(" | "));
check("check 3: the work is kept on the server, stopped", only(walled.name) === "LOCAL-ONLY" && processes(walled.name) === 0, `only.txt ${only(walled.name)}, workspace ${state_(walled.name)}, ${processes(walled.name)} processes, commit on the box's branch ${onBranch(walled)}`);
for (const text of report) console.log("---- the report to the lead (the whole message)\n" + text + "\n----");
console.log("---- the server's link and the box, on the failed check");
console.log(srv(`journalctl -u manta-link --since @${Math.floor(rebootAt / 1000)} --no-pager -o short-iso | grep -i 'wall' | head -8`));
console.log(serverLog.join("").split("\n").filter((l) => /silent for 10|wall/i.test(l) && !l.startsWith("[latency]")).slice(-8).join("\n"));
restingStayed();

loginOnCalls("check 4 (every call since the first reboot)", firstRebootAt);
check("no call left directly, over the whole run", direct() === 0, `${direct()} to 127.0.0.1:443`);
check("no login on the server's disk", srv(`grep -rl ${TOKEN.slice(0, 20)} /etc /var /home /opt /root /srv 2>/dev/null | head -5`) === "");
await finish();
