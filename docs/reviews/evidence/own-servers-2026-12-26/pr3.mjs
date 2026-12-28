// #486 PR 3 end to end: Add, list and remove through the box's own calls (/rpc), on a real manta-server start and a real server (a
// systemd container, `srv`), with scripted models. Setup taken from own-servers-2026-12-25-tasks/round2.mjs. Run by pr3.sh, only on
// a throwaway machine. Every login is a planted worthless one. PASS / FAIL per check; it goes on after a FAIL.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  note({ login, turn: names.length > 0, status: 200, tag, resumed, told: all.split("packages did not install when this task started").length - 1, out: result ? JSON.stringify(result.content).slice(0, 600) : null });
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
const PACKAGES = () => {
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", dependencies: { ms: "2.1.3" } }));
  sh(`cd ${repo} && npm install --package-lock-only --ignore-scripts >/dev/null 2>&1`);
};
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
writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
PACKAGES();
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

writeFileSync(state("ingress.json"), JSON.stringify({ mode: "tailscale", serverUrl: URL_ }));
let serverChild, callId = 0;
const calls = new Map();
const serverLog = [];
async function startServer() {
  const env = {
    PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, MANTA_STATE_HOME: home, TMUX_TMPDIR: dir,
    MANTA_MOBILE_PORT: String(PORT), MANTA_MOBILE_HOST: "0.0.0.0", MANTA_OPENCODE_PASSWORD: sandbox.password, MANTA_GATEWAY_BASE: "off", MANTA_OWN_SERVER_TASKS: "nonsense !",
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

await startServer();
const lead = (await box("/api/session", { method: "POST", body: JSON.stringify({ location: { directory: repo } }) })).data.id;
await server("slug", { directory: repo });
const records = () => server("records");
const rounds = async (id) => (await records()).filter((j) => j.rootJobId === id);
/** The messages the box put in the lead's chat that name `tag` (what the lead's model then says is not one). */
const cards = async (tag) => (await box(`/api/session/${lead}/message`)).data.filter((m) => m.type !== "assistant" && JSON.stringify(m).includes(tag)).map((m) => JSON.stringify(m));

async function startTask(tag, text, more = {}) {
  const res = await server("start", { prompt: `${tag} ${text}`, agent: "agent-dev", isolation: "worktree", model: MODEL_ID, parentSessionID: lead, parentDirectory: repo, title: tag, ...more });
  if (!res.ok) throw new Error(`no task: ${JSON.stringify(res)}`);
  await until(async () => (await records()).find((j) => j.id === res.job.id)?.launchState !== "placing", 90);
  return (await records()).find((j) => j.id === res.job.id);
}
const homes = () => new Set(srv("ls /var/lib/manta-server/homes").split("\n").filter((h) => h.startsWith("t-")));
/** A task on the server, with the name of its workspace there. */
async function start(tag, text, more) {
  const before = homes();
  const job = await startTask(tag, text, more);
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


async function running(task) {
  if (!(await until(() => srv("test -f /root/replying && echo y") === "y", 150))) say("the slow reply never started");
  check(`${task.tag}: running, a commit delivered and a file only in its workspace`, unitState(task.name) === "active" && only(task.name) === "LOCAL-ONLY" && Boolean(await until(() => onBranch(task), 60)));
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
const token = () => JSON.parse(readFileSync(state("auth.json"), "utf8")).box_token;
async function rpc(channel, ...args) {
  const res = await fetch(`http://127.0.0.1:${PORT}/rpc/${channel}`, { method: "POST", headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" }, body: JSON.stringify({ args }) });
  const body = await res.json();
  return body.result ?? body;
}
const list = () => rpc("servers:list");
const row = async () => (await list()).servers?.[0];
const brief = (r) => r && [r.state, r.reason, `running ${r.running}`, r.unsaved?.length ? `unsaved ${r.unsaved}` : ""].filter(Boolean).join(" ");
const kept = () => readdirSync(state()).filter((f) => /^coordinator-(own-servers|machines-own)/.test(f));
// (the override is this test's own, see MODEL_UNIT)
const manta = () => srv("rm -rf /etc/systemd/system/manta-login.service.d; ls -d /var/lib/manta-server /opt/manta-releases /run/manta-login 2>/dev/null; ls /etc/systemd/system | grep -i manta; getent passwd | grep -E '^(mw-|manta-login)'");
const MODEL_UNIT = `mkdir -p /etc/systemd/system/manta-login.service.d && printf '[Service]\\nEnvironment=MANTA_LOGIN_UPSTREAM=http://127.0.0.1:9999\\n' > /etc/systemd/system/manta-login.service.d/test.conf`;
/** The Add command of the app's own call, run on the server as a person would. */
async function add() {
  const { command, addId, tailnetOnly } = await rpc("servers:addCommand");
  const out = await new Promise((resolve) => {
    const p = spawn("bash", ["-c", `docker exec srv bash -c "$(printf %s ${Buffer.from(command.replace("sudo ", "")).toString("base64")} | base64 -d)" 2>&1 | tail -4`]);
    let text = "";
    p.stdout.on("data", (d) => (text += d));
    p.on("close", () => resolve(text.trim().replace(/\n/g, " | ")));
  });
  return { out, addId, tailnetOnly };
}
async function joined(label) {
  srv(MODEL_UNIT);
  const { out, addId, tailnetOnly } = await add();
  say("add:", out);
  const r = await until(async () => ((await row())?.addId === addId ? row() : null), 90);
  check(`${label}: the row appears with the command's id`, Boolean(r) && tailnetOnly === true, JSON.stringify(r));
  srv(`systemctl daemon-reload; systemctl restart manta-login.service 2>/dev/null; systemctl is-active model.service >/dev/null || systemctl start model.service`);
  return r;
}
let warm = 0;
async function prepared(label) {
  let on = false;
  let first;
  for (let i = 0; i < 40 && !on; i++) {
    const job = await startTask(`TAG-warm${"abcdefgh"[warm]}`, "say ok");
    on = job.place?.on === "machine";
    first ??= on;
    if (!on) await sleep(10_000);
  }
  warm++;
  check(`${label}: a task runs on the box until the project is copied, then on the server`, on && !first, `first task on ${first ? "the server" : "the box"}`);
  await until(async () => (await records()).filter((j) => j.title.startsWith("TAG-warm")).every((j) => j.status === "done"), 180);
}
const told = (tag) => Math.max(0, ...modelLog().filter((c) => c.tag === tag && c.turn).map((c) => c.told));
const doneOnce = async (tag, seconds = 300) => {
  await until(async () => (await cards(tag)).length > 0, seconds);
  await sleep(20_000);
  return (await cards(tag)).length;
};
const watchStates = () => {
  const seen = [];
  const timer = setInterval(async () => {
    const s = brief(await row().catch(() => null));
    if (s && s !== seen.at(-1)) seen.push(s);
  }, 1000);
  return () => (clearInterval(timer), seen);
};

say("== with no server");
{
  const l = await list();
  check("an empty list, it can add, and nothing of the feature on disk", l.canAdd === true && l.servers.length === 0 && kept().length === 0 && !existsSync(state("own-servers.json")), JSON.stringify(l));
}
say("== add");
const added = await joined("add");
writeFileSync(join(dir, "model.mjs"), MODEL);
sh(`docker cp ${join(dir, "model.mjs")} srv:/root/model.mjs; docker cp $(node -p process.execPath) srv:/root/node`);
srv(`printf '[Service]\\nExecStart=/root/node /root/model.mjs\\nRestart=always\\n[Install]\\nWantedBy=multi-user.target\\n' > /etc/systemd/system/model.service
systemctl daemon-reload && systemctl enable --quiet --now model.service`);
check("ready, with its readings", added?.state === "ready" && added.places >= 1 && added.diskFreeGb > 0, JSON.stringify(added));
say("npm on the server's own PATH:", srv("command -v npm pnpm yarn node || echo none"));
// ONLY_SILENT=1: only the last part
if (!process.env.ONLY_SILENT) {
await prepared("npm project");

say("== line 9: an install at a task's start");
const branch = (name, write) => {
  git(repo, "checkout", "-q", "-B", name, "main");
  write();
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", name);
  git(repo, "push", "-q", "origin", name);
  git(repo, "checkout", "-q", "main");
};
branch("good-npm", () => {
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", dependencies: { ms: "2.1.3", "is-odd": "3.0.1" } }));
  sh(`cd ${repo} && npm install --package-lock-only --ignore-scripts >/dev/null 2>&1`);
});
branch("bad-npm", () => {
  const lock = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8"));
  lock.packages["node_modules/ms"].integrity = "sha512-" + Buffer.alloc(64, 1).toString("base64");
  writeFileSync(join(repo, "package-lock.json"), JSON.stringify(lock));
});
for (const [tag, base, want] of [["TAG-good", "good-npm", 0], ["TAG-bad", "bad-npm", 1]]) {
  const task = await start(tag, "RUN: ls node_modules; command -v npm; command -v pnpm", { base });
  const n = await doneOnce(tag, 240);
  check(`${tag}: one result, and the agent is told of a failed install ${want ? "once" : "never"}`, n === 1 && told(tag) === want, `${n} results, told ${told(tag)} time(s); the agent's shell saw ${modelLog().filter((c) => c.tag === tag && c.out).at(-1)?.out}`);
  say("install log:", srv(`tail -3 /var/lib/manta-server/homes/${task.name}/.manta-worker/default/*/setup-*.log 2>/dev/null || find /var/lib/manta-server/homes/${task.name} -name 'setup-*.log' -not -path '*/node_modules/*' | head -2 | xargs -r tail -3`).replace(/\n/g, " | "));
}

say("== line 2: a repair that the safety check refuses, then a good one");
{
  const holds = await start("TAG-held", "say ok");
  await doneOnce("TAG-held", 120);
  srv("printf '[Service]\\nIPAddressDeny=\\n' > /etc/systemd/system/manta-ws@.service.d/zz-nowall.conf; systemctl daemon-reload");
  let stop = watchStates();
  say("repair:", (await add()).out);
  await until(async () => (await row())?.reason === "not_isolated", 150);
  const states = stop();
  check("a refused repair ends as not_isolated", (await row())?.reason === "not_isolated", states.join(" → "));
  const other = await startTask("TAG-unsafe", "say ok");
  check("a new task runs on the box meanwhile", other.place?.on !== "machine");
  const round = await server("send", { id: holds.id, input: { prompt: "TAG-follow go on", sessionID: lead } });
  await until(async () => (await records()).find((j) => j.id === round.job?.id)?.launchState !== "placing", 90);
  const follow = (await records()).find((j) => j.id === round.job?.id);
  check("a follow-up of a task it holds runs on the box too", round.ok && follow?.place?.on !== "machine", JSON.stringify([round.ok, round.error, follow?.place]));
  srv("rm -f /etc/systemd/system/manta-ws@.service.d/zz-nowall.conf; systemctl daemon-reload");
  stop = watchStates();
  say("repair:", (await add()).out);
  const ready = await until(async () => (await row())?.state === "ready", 150);
  await sleep(5000);
  const after = stop();
  check("a good repair ends ready", Boolean(ready), after.join(" → "));
}
{
  const stop = watchStates();
  say("a good repair of a safe server:", (await add()).out);
  await sleep(40_000);
  const states = stop();
  check("a good repair of a safe server never shows not_isolated", !states.some((s) => s.includes("not_isolated")) && (await row()).state === "ready", states.join(" → "));
}

say("== line 5: removed with a running task, the box restarts in between");
srv("rm -f /root/replying");
const active = await start("TAG-remove", `SLOWREPLY ${COMMIT}`);
await running(active);
{
  const answer = await rpc("servers:remove", { id: added.id });
  check("Remove answers at once, with no clean-up command", answer.ok === true && !answer.cleanupCommand, JSON.stringify(answer));
  check("the row says removing, with its task", (await row())?.state === "removing" && (await row())?.running === 1, brief(await row()));
  const other = await startTask("TAG-later", "say ok");
  check("a new task runs on the box", other.place?.on !== "machine");
  await killServer();
  await startServer();
  const states = [brief(await row())];
  await sleep(35_000);
  states.push(brief(await row()));
  check("after a box restart it is still being removed and its task still runs", (await row())?.state === "removing" && unitState(active.name) === "active", states.join(" → "));
  const n = await doneOnce("DONE TAG-remove", 240);
  const all = await rounds(active.id);
  check("the task ended there: one result, one round, its commit on the box once", n === 1 && all.length === 1 && all[0].status === "done" && onBranch(active), `${n} results, ${all.map((j) => j.status)}`);
  const gone = await until(async () => (await list()).servers.length === 0, 180);
  check("then the row goes", Boolean(gone), brief(await row()));
  await sleep(20_000);
  check("nothing of Manta is left on the server", manta() === "", manta().replace(/\n/g, " "));
  check("the coordinator's files of it are gone", kept().length === 0, kept().join(" "));
}

say("== removed while a launch is on its way; the clean-up fails, then works");
{
  const again = await joined("added again");
  await prepared("again");
  // a process of the login proxy's user makes the removal of that user fail
  srv("nohup setpriv --reuid=manta-login --regid=manta-login --clear-groups sleep 100000 >/dev/null 2>&1 & disown");
  const launching = startTask("TAG-race", `RUN: ${COMMIT.slice(5)}`);
  await sleep(300);
  const answer = await rpc("servers:remove", { id: again.id });
  const job = await launching;
  say("the launch went to", job.place?.on === "machine" ? "the server" : "the box", JSON.stringify(answer));
  await until(async () => (await row())?.reason === "clean_failed", 240);
  check("a clean-up that failed is said", (await row())?.reason === "clean_failed", brief(await row()));
  const n = await doneOnce("TAG-race", 240);
  const all = await rounds(job.id);
  check("the task launched meanwhile gave one result", n === 1, `${n} results, ${all.map((j) => `${j.status}:${j.place?.on ?? "box"}`)}`);
  srv("pkill -u manta-login sleep");
  const second = await rpc("servers:remove", { id: again.id });
  const gone = await until(async () => (await list()).servers.length === 0, 180);
  await sleep(20_000);
  check("Remove again cleans it", second.ok && Boolean(gone) && manta() === "" && kept().length === 0, `${brief(await row()) ?? "no row"}; ${manta().replace(/\n/g, " ")}; ${kept()}`);
}

}
say("== removed while silent, with a running task");
{
  const third = await joined("added a third time");
  await prepared("third");
  srv("rm -f /root/replying");
  const lost = await start("TAG-silent", `SLOWREPLY ${COMMIT}`);
  await running(lost);
  sh("docker pause srv");
  const r = await until(async () => ((await row())?.state === "unreachable" ? row() : null), 90);
  await sleep(20_000);
  check("unreachable, since when, and when its task moves", Boolean(r?.since) && Boolean((await row())?.until), JSON.stringify(await row()));
  const at = Date.now();
  const answer = await rpc("servers:remove", { id: third.id });
  check("Remove gives the clean-up command", Boolean(answer.cleanupCommand), JSON.stringify(answer));
  const n = await doneOnce("TAG-silent", 300);
  const all = await rounds(lost.id);
  check("the chat is told once, and nothing is repeated by itself: part of its record never reached the box", n === 1 && all.length === 1 && all[0].status === "failed", `${n} messages, ${all.map((j) => `${j.status}:${j.place?.on ?? "box"}`)}, after ${((Date.now() - at) / 1000).toFixed(0)} s`);
  const round = await server("send", { id: lost.id, input: { prompt: "go on", sessionID: lead } });
  const next = await until(async () => (await rounds(lost.id)).find((j) => j.id === round.job?.id && j.status === "done"), 120);
  const branches = git(repo, "for-each-ref", "--format=%(refname:short) %(objectname:short)", "refs/heads");
  const made = next?.branch ? git(repo, "log", next.branch, "--format=%h %s").split("\n") : [];
  check("continued from the chat, it goes on once on the box, its delivered commit on its branch", Boolean(next) && next.place?.on !== "machine" && (await rounds(lost.id)).length === 2 && made.filter((l) => l.endsWith(" made")).length === 1, `${round.ok} place ${JSON.stringify(next?.place ?? null)} rounds ${(await rounds(lost.id)).length} log ${made.join(", ")}`);
  say("its prompt on the box:", (next?.launch?.text ?? "").slice(0, 900).replace(/\n/g, " | "), "; base", next?.baseSha, "worktree", next?.worktree, "branches", branches.replace(/\n/g, ", "));
  for (const c of await cards("TAG-silent")) console.log("---- message\n" + c.slice(0, 1500));
  await sleep(20_000);
  check("the row and the coordinator's files are gone", (await list()).servers.length === 0 && kept().length === 0, kept().join(" "));
  sh("docker unpause srv");
  await sleep(60_000);
  check("heard again, its tasks are stopped there", processes(lost.name) === 0, `${processes(lost.name)} processes`);
  srv(answer.cleanupCommand.replace("sudo ", ""));
  check("the clean-up command leaves nothing", manta() === "", manta().replace(/\n/g, " "));
}
check("no model call without the login, none direct", modelLog().filter((c) => !c.login).length === 0 && direct() === 0);
await finish();
