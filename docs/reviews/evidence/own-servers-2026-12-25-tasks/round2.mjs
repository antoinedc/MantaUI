// #486 PR 2, round 2: (a) a login refused once, then accepted; (b) the server reboots under a running task, then reboots with a wall
// proof that fails, with a resting task beside them. The server is a systemd container (`srv`), the box is this process, the model is a
// script inside the server behind its login proxy, and 127.0.0.1:443 there (where api.anthropic.com points) counts direct calls.
// Every login is a planted worthless one. Run by round2.sh. It prints PASS / FAIL per check and goes on after a FAIL.
import { exec, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createOwnServers } from "/work/src/server/ownServers.mjs";
import { startCoordinator } from "/work/src/coordinator/link/client.mjs";
import { describeBuild } from "/work/src/cli/manta.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sh = (command) => execFileSync("bash", ["-c", command], { encoding: "utf8" }).trim();
// not `sh` for what calls back into this process
const later = (command) => new Promise((r) => exec(command, { shell: "/bin/bash", maxBuffer: 1e7 }, (e, out, err) => r(`${out}${err}\nexit ${e?.code ?? 0}`)));
/** A shell line run in the server; "" when the server can't be asked. */
const srv = (script) => {
  try {
    return execFileSync("docker", ["exec", "-i", "srv", "bash", "-s"], { input: script, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
  } catch (e) {
    return String(e.stdout ?? "").trim();
  }
};
const URL_ = "http://100.64.0.1:8787";
const TOKEN = "PLANTED-model-token-7f3a";
mkdirSync("/root/boxstate", { recursive: true });

// ---- the model, inside the server: "RUN: <command>" runs it then says done, else 20 parts; "SLOW" in the task makes them 5 s apart ----
const MODEL = `
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, rmSync } from "node:fs";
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
  const answered = Array.isArray(last?.content) && last.content.some((c) => c.type === "tool_result");
  if (existsSync("/root/refuse-once")) {
    rmSync("/root/refuse-once");
    note({ login, turn: names.length > 0, status: 401 });
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "refused once" } }));
  }
  note({ login, turn: names.length > 0, status: 200, answered });
  const command = names.length && !answered ? /RUN: ([^"\\\\]+)/.exec(all)?.[1] : null;
  const send = (type, data) => res.write("event: " + type + "\\ndata: " + JSON.stringify({ type, ...data }) + "\\n\\n");
  const usage = { input_tokens: 10, output_tokens: 1 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { id: "msg_" + Date.now(), type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  if (command) {
    send("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_" + Date.now(), name: names.find((n) => /shell|bash/i.test(n)), input: {} } });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "check" }) } });
  } else {
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    const slow = names.length && all.includes("SLOW");
    if (slow) appendFileSync("/root/replying", "x");
    for (let i = 0; i < 20; i++) {
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "p" + i + " " } });
      if (slow) await new Promise((r) => setTimeout(r, 5000));
    }
  }
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 20 } });
  send("message_stop", {});
  res.end();
}).listen(9999, "127.0.0.1");
`;

// ---- the box ----
writeFileSync("/work/RELEASE.json", JSON.stringify({ git_sha: "r1" }));
const own = createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: "/root/boxstate/own.json", cacheDir: "/root/boxstate/rel", log: (l) => say("[own]", l) });
let link;
const results = new Map();
const server = createServer((q, s) => own.handle(q, s, q.url.split("?")[0]) || (link ? link.pipeHttp(q, s) : s.writeHead(503).end()));
server.on("upgrade", (q, socket, head) => link.pipeUpgrade(q, socket, head));
await new Promise((r) => server.listen(8787, "0.0.0.0", r));

srv("mkdir -p /etc/systemd/system/manta-login.service.d && printf '[Service]\\nEnvironment=MANTA_LOGIN_UPSTREAM=http://127.0.0.1:9999\\n' > /etc/systemd/system/manta-login.service.d/test.conf");
const { command } = await own.mintCommand(URL_);
say("join", (await later(`docker exec srv bash -c "$(printf %s ${Buffer.from(command.replace("sudo ", "")).toString("base64")} | base64 -d)" 2>&1 | tail -3`)).trim());
for (let i = 0; i < 180 && !own.list()[0]?.readings; i++) await sleep(1000);
const [{ id }] = own.list();

writeFileSync("/root/boxstate/model.mjs", MODEL);
sh("docker cp /root/boxstate/model.mjs srv:/root/model.mjs");
srv(`node=$(find /opt -type f -name node -perm -u+x | head -1)
printf '[Service]\\nExecStart=%s /root/model.mjs\\nRestart=always\\n[Install]\\nWantedBy=multi-user.target\\n' "$node" > /etc/systemd/system/model.service
systemctl daemon-reload && systemctl enable --quiet --now model.service`);

const repo = "/root/proj";
mkdirSync(repo, { recursive: true });
writeFileSync(`${repo}/a`, "a\n");
sh(`cd ${repo} && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm c`);
const version = (await describeBuild("/work")).version;
link = startCoordinator({
  config: {
    api: "http://127.0.0.1:9", dbPath: "/root/boxstate/coordinator.sqlite", logDir: "/root/boxstate/logs", tmpDir: "/root/boxstate/tmp", filesDir: "/root/boxstate/files",
    accept: { min: "0.0.0", max: version }, desired: { build: version, sha256: "0".repeat(64), url: URL_ }, plugin: "/work/src/coordinator/runs/ownPlugin.mjs",
    machines: { url: URL_, box: "box-1", keyFile: "/root/boxstate/no-key", stateFile: "/root/boxstate/machines.json", releaseRoot: "/work", settings: { projects: {} }, own: { servers: [{ id, address: URL_ }], lostMs: 120_000 } },
  },
  handlers: { result: async (key, r) => (results.set(key, r), say("result", key.slice(-4), r.outcome, r.endCode, r.endReason ?? "")) },
  boxSession: async () => false,
  serverCommand: ({ serverId, argv, stdin, file, timeoutMs }) => (["login", "rest", "start", "wake"].includes(argv[0]) && say("->", argv[0], argv[1]), own.send(serverId, argv, stdin, { file, timeoutMs })),
  log: (level, message) => level !== "info" && say(level, message.slice(0, 200)),
});
await link.ready();
const where = { id, address: URL_ };
let ready = false;
for (let i = 0; i < 300 && !ready; i++) {
  ready = (await link.prepare({ projectId: "proj", repoDir: repo, server: where })).ready;
  if (!ready) await sleep(1000);
}
check("joined and prepared", ready);

const homes = () => new Set(srv("ls /var/lib/manta-server/homes").split("\n").filter((h) => h.startsWith("t-")));
let n = 0;
async function start(text) {
  const job = `j${String(++n).padStart(25, "0")}`;
  const before = homes();
  const answer = await link.submit({
    jobId: job,
    attempt: 1,
    params: {
      kind: "job", convId: `job-${job}`, projectId: "proj", credMode: "edge",
      workdir: { source: "bundle", localPath: repo, branch: `task-${job}`, baseSha: sh(`git -C ${repo} rev-parse HEAD`), setup: "true", author: { name: "t", email: "t@t" } },
      session: { id: `ses_${job}`, agent: "build", model: "anthropic/claude-haiku-4-5", ruleset: [{ action: "*", resource: "*", effect: "allow" }], prompt: { messageId: `msg_${job}`, text } },
      limits: { ceilingMs: 900_000, stallMs: 600_000 },
    },
    login: { token: TOKEN },
    server: where,
  });
  if (!answer.ok) say("submit refused", JSON.stringify(answer));
  let name;
  for (let i = 0; i < 60 && !name; i++) {
    name = [...homes()].find((h) => !before.has(h));
    if (!name) await sleep(1000);
  }
  return { job, key: `${job}:1`, branch: `task-${job}`, name };
}
const until = async (what, seconds) => {
  for (let i = 0; i < seconds; i++) {
    if (await what()) return true;
    await sleep(1000);
  }
  return false;
};
const ended = async (key, seconds = 240) => (await until(() => results.has(key), seconds), results.get(key));
const modelLog = () => srv("cat /root/model.log").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const direct = () => Number(srv("test -f /root/direct.log && wc -l < /root/direct.log || echo 0"));
const unitState = (name) => srv(`systemctl is-active manta-ws@${name}.service`);
const state = (name) => /"state":"([a-z]+)"/.exec(srv(`grep -ho '"name":"${name}","state":"[a-z]*"' /var/lib/manta-server/workspaces/*.json`))?.[1];
const processes = (name) => Number(srv(`id=$(grep -l '"name":"${name}"' /var/lib/manta-server/workspaces/*.json >/dev/null && stat -c %u /var/lib/manta-server/homes/${name}); ps -u "$id" -o pid= | wc -l`));
const work = (name) => srv(`find /var/lib/manta-server/homes/${name} -name made.txt | head -1`);
const COMMIT = "RUN: echo work > made.txt && git add made.txt && git commit -qm made";
const onBranch = (task) => sh(`git -C ${repo} log ${task.branch} --format=%s 2>/dev/null || true`).split("\n").includes("made");

say("== a task that ends and rests");
const resting = await start("say the parts");
check("it ends", (await ended(resting.key))?.outcome === "done");
check("its workspace rests", await until(() => state(resting.name) === "resting", 90), state(resting.name));

say("== (a) the model refuses the login once, then accepts");
srv("touch /root/refuse-once");
let seen = modelLog().length;
const refused = await start(COMMIT);
const first = await ended(refused.key);
let calls = modelLog().slice(seen);
say("model calls:", calls.map((c) => `${c.turn ? "turn" : "title"}:${c.status}:${c.login ? "login" : "NO-LOGIN"}`).join(" "));
check("the first call is refused, once", calls[0]?.status === 401 && calls.filter((c) => c.status === 401).length === 1);
check("accepted after it: the task ends done with its commit on the box", first?.outcome === "done" && onBranch(refused), `${first?.outcome} ${first?.endCode}`);
check("every later call came through the proxy with the login", calls.filter((c, i) => i && c.turn && c.login).length === 2, "the tool call and the reply after it");
check("no call left directly", direct() === 0, `${direct()} to 127.0.0.1:443`);

/** `task` was started after /root/replying was removed. */
async function reboot(task, beforeIt = () => {}) {
  if (!(await until(() => srv("test -f /root/replying && echo y") === "y", 120))) say("the slow reply never started");
  check("running, with work in its workspace", unitState(task.name) === "active" && Boolean(work(task.name)));
  beforeIt();
  say("reboot");
  sh("docker restart -t 30 srv >/dev/null");
  if (!(await until(() => ["running", "degraded"].includes(srv("systemctl is-system-running")), 120))) say("the server is not fully up:", srv("systemctl is-system-running"));
}

say("== (b) the server reboots under a running task");
srv("rm -f /root/replying");
const active = await start(`SLOW ${COMMIT}`);
seen = 0;
await reboot(active);
const bootedAt = Date.now();
say("just after boot: service", unitState(active.name), "walls proven", srv("test -f /run/manta-login/walls-ok && echo yes || echo no"), "login file", srv(`test -f /run/manta-login/${active.name}.json && echo yes || echo no`));
check("just after boot the task has no login and is not running", unitState(active.name) !== "active" && processes(active.name) === 0, `${unitState(active.name)}, ${processes(active.name)} processes`);
seen = modelLog().length;
const back = await until(() => unitState(active.name) === "active", 150);
check("the box gives the login again and the task starts, with no token change", back, `${((Date.now() - bootedAt) / 1000).toFixed(0)} s after boot`);
if (back) {
  const times = srv(`date -d "$(systemctl show -p ActiveEnterTimestamp --value manta-ws@${active.name}.service)" +%s; stat -c %Y /run/manta-login/walls-ok`).split("\n").map(Number);
  check("it started after this boot's walls were proven", times[0] >= times[1], `service ${times[0]}, proof ${times[1]}`);
}
const second = await ended(active.key, 420);
calls = modelLog().slice(seen);
say("model calls after the boot:", calls.map((c) => `${c.turn ? "turn" : "title"}:${c.status}:${c.login ? "login" : "NO-LOGIN"}`).join(" ") || "none");
say("the interrupted task:", second ? `${second.outcome} ${second.endCode ?? ""} ${second.endReason ?? ""}` : "no result");
check("its calls after the boot come through the proxy with the login", calls.every((c) => c.login) && direct() === 0, `${calls.length} calls, ${direct()} direct`);
check("its workspace and work are kept", Boolean(work(active.name)), `${work(active.name) || "gone"}; commit on the box's branch: ${onBranch(active) ? "yes" : "no"}`);
check("the task has an outcome", Boolean(second));
check("the resting task stayed stopped", state(resting.name) === "resting" && processes(resting.name) === 0, `${state(resting.name)}, ${processes(resting.name)} processes`);
check("no login on the server's disk", srv(`grep -rl ${TOKEN.slice(0, 20)} /etc /var /home /opt /root /srv 2>/dev/null | head -5`) === "");

say("== (b) the server reboots and the wall proof fails");
srv("rm -f /root/replying");
const walled = await start(`SLOW ${COMMIT}`);
await reboot(walled, () => {
  srv("printf '[Service]\\nIPAddressDeny=\\n' > /etc/systemd/system/manta-ws@.service.d/zz-nowall.conf");
  seen = modelLog().length;
});
let ran = false;
const third = await until(() => ((ran ||= unitState(walled.name) === "active"), results.has(walled.key)), 300);
check("a failed proof starts nothing", !ran && processes(walled.name) === 0 && srv("test -f /run/manta-login/walls-ok && echo y") !== "y", ran ? "its service ran" : "never active");
check("no model call since the boot", modelLog().slice(seen).length === 0, `${modelLog().slice(seen).length} calls`);
check("its workspace and work are kept", Boolean(work(walled.name)), state(walled.name));
check("the task ends with a cause", third && results.get(walled.key)?.outcome !== "done", third ? `${results.get(walled.key).outcome} ${results.get(walled.key).endCode}` : "no result in 300 s");
check("the resting task stayed stopped", state(resting.name) === "resting" && processes(resting.name) === 0);

say(failed ? `${failed} FAILED` : "all passed");
await link.close();
process.exit(failed ? 1 : 0);
