// The server scripts on a real machine: systemd's walls, the real daemon and OpenCode, the login proxy, a stand-in model service
// and the stand-in box (src/worker/testServer.mjs, the real coordinator core). It CHANGES the machine it runs on: only on a
// throwaway one, as root, with a release at /opt/manta-releases/current (app/ with node_modules, node/, opencode/):
//
//   MANTA_SERVER_E2E=1 /opt/manta-releases/current/node/bin/node /opt/manta-releases/current/app/scripts/worker/server/vm.e2e.mjs [phase]
//
// Phases: `main` (default), then, after a reboot of the machine, `reboot`.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createTcp } from "node:net";
import { pathToFileURL } from "node:url";

if (process.env.MANTA_SERVER_E2E !== "1" || process.getuid() !== 0) {
  console.log("SKIP vm.e2e: needs root on a throwaway machine with MANTA_SERVER_E2E=1");
  process.exit(0);
}

const REL = "/opt/manta-releases/current";
const APP = `${REL}/app`;
const STATE = "/var/lib/manta-server";
const WS = `${APP}/scripts/worker/server/manta-workspace`;
const UPSTREAM_PORT = 9999;
const TOKEN = `MARKER-LOGIN-${randomBytes(24).toString("hex")}`;
const USER_SECRET = `MARKER-USER-${randomBytes(12).toString("hex")}`;
const BOX_IP = "10.99.0.1"; // stands for a box on a private network: must stay open
const OTHER_IP = "10.99.0.2"; // any other private address: must not

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${detail ? `  [${String(detail).slice(0, ok ? 300 : 1500)}]` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 90_000) {
  for (const end = Date.now() + ms; ; await sleep(200)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}
const sh = (cmd) => execFileSync("bash", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const shTry = (cmd) => spawnSync("bash", ["-c", cmd], { encoding: "utf8" }).stdout.trim();

/** `manta-workspace` as the link calls it: the words as arguments, secrets on standard input. */
function ws(words, input) {
  const r = spawnSync(`${REL}/node/bin/node`, [WS, ...words.split(" ")], { input: input ?? "", encoding: "utf8" });
  let body = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    body = { ok: false, error: `${r.stdout}${r.stderr}` };
  }
  return { status: r.status, ...body };
}
const must = (words, input) => {
  const r = ws(words, input);
  if (!r.ok) throw new Error(`manta-workspace ${words}: ${r.error}`);
  return r;
};

const processesOf = (name) =>
  shTry(`ps -u mw-${name} -o pid=,args= 2>/dev/null`)
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ pid: Number(l.trim().split(" ")[0]), args: l.trim().replace(/^\d+ /, "") }));
const enginePid = (name) => processesOf(name).find((p) => / serve --service/.test(p.args))?.pid;
const engineUp = (name) => {
  try {
    return JSON.parse(readFileSync(`${STATE}/homes/${name}/.manta-worker/default/state.json`, "utf8")).engine?.state === "up" && !!enginePid(name);
  } catch {
    return false; // not written yet, or being written
  }
};
const daemonPid = (name) => Number(shTry(`systemctl show -p MainPID --value manta-ws@${name}.service`)) || null;

// ---- the stand-in model service ----
const upstream = { requests: [], fail: [529, 429], script: null, slowMs: 0 };
function sse(res, events) {
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}
const usage = { input_tokens: 111, output_tokens: 1, cache_read_input_tokens: 2200, cache_creation_input_tokens: 330 };
function startUpstream() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const names = (body.tools ?? []).map((t) => t.name);
      const main = names.length > 0;
      const last = body.messages?.at(-1);
      const toolResult = Array.isArray(last?.content) ? last.content.find((c) => c.type === "tool_result") : null;
      const rec = { at: Date.now(), url: req.url, auth: req.headers.authorization, apiKey: req.headers["x-api-key"], beta: req.headers["anthropic-beta"], agent: req.headers["user-agent"], main, names, toolResult, model: body.model };
      upstream.requests.push(rec);
      if (main && upstream.fail.length) {
        rec.answered = upstream.fail.shift();
        res.writeHead(rec.answered, { "content-type": "application/json", "retry-after": "1" });
        return res.end(JSON.stringify({ type: "error", error: { type: rec.answered === 529 ? "overloaded_error" : "rate_limit_error", message: "busy" } }));
      }
      rec.answered = 200;
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, [["message_start", { message: { id: `msg_${upstream.requests.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }]]);
      const command = main && !toolResult ? upstream.script : null;
      if (command) {
        const name = names.find((n) => /shell|bash/i.test(n));
        sse(res, [
          ["content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${upstream.requests.length}`, name, input: {} } }],
          ["content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "check" }) } }],
          ["content_block_stop", { index: 0 }],
        ]);
        upstream.script = null;
      } else {
        sse(res, [
          ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "first " } }],
        ]);
        if (main && upstream.slowMs) await sleep(upstream.slowMs);
        sse(res, [
          ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "second" } }],
          ["content_block_stop", { index: 0 }],
        ]);
      }
      sse(res, [
        ["message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 44 } }],
        ["message_stop", {}],
      ]);
      res.end();
    });
    server.listen(UPSTREAM_PORT, "127.0.0.1", () => resolve(server));
  });
}

const forward = (host, port, to) =>
  new Promise((resolve) => {
    const server = createTcp((a) => {
      const b = connect(to, "127.0.0.1");
      a.pipe(b).pipe(a);
      a.on("error", () => b.destroy());
      b.on("error", () => a.destroy());
    });
    server.listen(port, host, () => resolve(server));
  });

/** As the workspace's user, in the mounts one of its processes sees. */
const inMounts = (pid, name, cmd) => spawnSync("nsenter", ["-t", String(pid), "-m", "--", "setpriv", `--reuid=mw-${name}`, `--regid=mw-${name}`, "--clear-groups", "sh", "-c", cmd], { encoding: "utf8" });

// started by the agent inside its workspace: takes every processor, or all the memory, while the file that asks for it is there
const HOG = `
const fs = require("node:fs");
const { Worker } = require("node:worker_threads");
const asked = (what) => fs.existsSync(__dirname + "/" + what);
fs.writeFileSync(__dirname + "/hog.pid", String(process.pid));
let workers = [];
const held = [];
setInterval(() => {
  if (asked("go-cpu") && !workers.length) workers = require("node:os").cpus().map(() => new Worker("for(;;);", { eval: true }));
  if (!asked("go-cpu") && workers.length) workers.splice(0).forEach((w) => w.terminate());
  if (asked("go-memory")) held.push(Buffer.alloc(128 * 1048576, 1));
}, 50);
`;

const cpuUsed = (unit) => Number(/usage_usec (\d+)/.exec(readFileSync(`/sys/fs/cgroup${shTry(`systemctl show -p ControlGroup --value '${unit}'`)}/cpu.stat`, "utf8"))[1]);
const alive = (pid) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
/** A service of the user's own, running `js`. */
const usersService = (unit, js) => execFileSync("systemd-run", ["--quiet", `--unit=${unit}`, `${REL}/node/bin/node`, "-e", js]);

/** With every processor wanted by 1 and by 4 tasks, what a service and a login-session program of the user's own still get. */
async function processorShares(enrolFile) {
  for (const name of ["p", "q"]) {
    must(`make ${name} --image proj --limit-ms 3600000 --keep-ms 3600000`);
    must(`login ${name}`, `${TOKEN}\n`);
    must(`start ${name}`, enrolFile());
    await until(`${name}'s engine`, () => engineUp(name), 120_000);
  }
  const tasks = ["a", "b", "p", "q"];
  for (const name of tasks.slice(1)) {
    // a's was started by its agent; these are put into their workspace's cgroup by hand
    writeFileSync(`${STATE}/homes/${name}/hog.js`, HOG);
    const cgroup = shTry(`systemctl show -p ControlGroup --value manta-ws@${name}.service`);
    sh(`cd /; (echo $BASHPID >/sys/fs/cgroup${cgroup}/cgroup.procs; exec setpriv --reuid=mw-${name} --regid=mw-${name} --clear-groups ${REL}/node/bin/node ${STATE}/homes/${name}/hog.js) >/dev/null 2>&1 &`);
    await until(`${name}'s hungry program`, () => existsSync(`${STATE}/homes/${name}/hog.pid`), 20_000);
  }
  const busy = 'const { Worker } = require("node:worker_threads"); require("node:os").cpus().forEach(() => new Worker("for(;;);", { eval: true }))';
  const programs = [
    ["service", "users-own-cpu.service", () => usersService("users-own-cpu", busy)],
    // where a login session's programs are
    ["login-session program", "users-own-login.scope", () => spawn("systemd-run", ["--quiet", "--scope", "--unit=users-own-login", "--slice=user.slice", `${REL}/node/bin/node`, "-e", busy], { stdio: "ignore" })],
  ];
  for (const count of [1, 4]) {
    const hungry = tasks.slice(0, count);
    for (const name of hungry) writeFileSync(`${STATE}/homes/${name}/go-cpu`, "");
    for (const [what, unit, begin] of programs) {
      begin();
      await sleep(3000);
      const units = [unit, ...hungry.map((name) => `manta-ws@${name}.service`)];
      const from = units.map(cpuUsed);
      await sleep(10_000);
      const [own, ...rest] = units.map((u, i) => cpuUsed(u) - from[i]);
      sh(`systemctl stop ${unit}`);
      const share = own / rest.reduce((sum, used) => sum + used, own);
      check(`with every processor wanted by ${count} task(s), the user's ${what} keeps at least 70%`, share >= 0.7 && rest.every((used) => used > 1e6), `it got ${(100 * share).toFixed(0)}%, each task ${rest.map((used) => `${(used / 1e6).toFixed(1)} s`).join(", ")}`);
    }
    for (const name of hungry) rmSync(`${STATE}/homes/${name}/go-cpu`);
  }
  must("remove p");
  must("remove q");
}

/** A task that takes all it can, next to a service of the user's own. */
async function competing(enrolFile) {
  console.log("## a hungry task next to the user's own service");
  const home = `${STATE}/homes/a`;
  const pid = await until("the task's program", () => Number(shTry(`cat ${home}/hog.pid`)) || null, 20_000);
  const daemon = daemonPid("a");
  check("a task's processes are first in line when memory runs out", [pid, daemon, enginePid("a")].every((p) => readFileSync(`/proc/${p}/oom_score_adj`, "utf8").trim() === "800"), [pid, daemon, enginePid("a")].map((p) => shTry(`cat /proc/${p}/oom_score_adj`)).join(","));
  check("a task's processes leave no core dump", [daemon, enginePid("a"), pid].every((p) => /Max core file size\s+0\s+0/.test(readFileSync(`/proc/${p}/limits`, "utf8"))), shTry(`grep core /proc/${enginePid("a")}/limits`));

  await processorShares(enrolFile);

  sh("swapoff -a");
  const hold = Math.floor(Number(shTry("awk '/MemAvailable/{print $2}' /proc/meminfo")) * 1024 * 0.55);
  usersService("users-own-memory", `const held = []; for (let left = ${hold}; left > 0; left -= 268435456) held.push(Buffer.alloc(Math.min(left, 268435456), 1)); setInterval(() => {}, 1e9)`);
  await until("the user's service to hold its memory", () => Number(shTry("systemctl show -p MemoryCurrent --value users-own-memory")) > hold * 0.95);
  const service = Number(shTry("systemctl show -p MainPID --value users-own-memory"));
  must("readings"); // as the link would: the tasks' limit follows what the user's service now holds
  writeFileSync(`${home}/go-memory`, "");
  await until("memory to run out", () => !alive(pid) || !alive(service), 120_000);
  rmSync(`${home}/go-memory`);
  await sleep(3000);
  check("memory runs out: the task is killed, not the user's service, though that holds more", !alive(pid) && alive(service) && shTry("systemctl is-active users-own-memory") === "active", `${shTry(`journalctl -k --no-pager -o cat | grep -iE 'Out of memory' | tail -n 2 | cut -c1-200`)}; the user's service held ${(hold / 1e9).toFixed(1)} GB`);
  check("the workspace's daemon and engine go on after that kill", daemonPid("a") === daemon && shTry("systemctl is-active manta-ws@a") === "active" && !!enginePid("a"), `daemon ${daemon} → ${daemonPid("a")}, engine ${enginePid("a")}`);
  shTry("systemctl stop users-own-memory; systemctl reset-failed users-own-memory");
  sh("swapon -a");
}

/** The login proxy killed over and over: its port must stay held. */
async function proxyKilled(port) {
  console.log("## the login proxy killed over and over");
  const pid = () => Number(shTry("systemctl show -p MainPID --value manta-login.service")) || null;
  const answer = () => shTry(`curl -s -m 5 -o /dev/null -w %{http_code} http://127.0.0.1:${port}/`);
  let kills = 0;
  try {
    for (const started = Date.now(); kills < 12; kills++) {
      answer(); // as a task's call would start it
      const old = await until("the proxy", pid, 8000);
      process.kill(old, "SIGKILL");
      await until("it to be gone", () => pid() !== old, 8000);
      if (kills === 11) console.log(`  12 kills in ${Date.now() - started} ms`);
    }
  } catch (e) {
    console.log(`  after ${kills} kills: ${e.message}`);
  }
  await sleep(2000);
  const taken = shTry(`runuser -u someone -- ${REL}/node/bin/node -e 'require("node:net").createServer().once("error",(e)=>console.log(e.code)).listen(${port},"127.0.0.1",function(){console.log("TAKEN");this.close()})'`);
  check("killed 12 times in a row, the proxy's port is still held and it answers", kills === 12 && taken === "EADDRINUSE" && shTry("systemctl is-active manta-login.socket") === "active" && answer() === "404", `${kills} kills, another user's listen: ${taken}, answer ${answer()}`);
  shTry("systemctl reset-failed; systemctl restart manta-login.socket");
}

/** A full disk, with nothing reserved for root: the state folder on a small one. */
async function fullDisk(enrolFile) {
  console.log("## full disk");
  const limits = "--limit-ms 3600000 --keep-ms 3600000";
  must(`make f --image proj ${limits}`);
  must(`make g --image proj ${limits}`);
  sh(`truncate -s 1G /var/tmp/small.img && mkfs.ext4 -q -F -m 0 /var/tmp/small.img && mkdir -p /var/tmp/small && mount -o loop /var/tmp/small.img /var/tmp/small && cp -a ${STATE}/. /var/tmp/small/ && umount /var/tmp/small && mount -o loop /var/tmp/small.img ${STATE}`);
  const fill = () => {
    shTry(`dd if=/dev/zero of=${STATE}/filler bs=1M status=none; dd if=/dev/zero of=${STATE}/filler2 bs=4k status=none; sync`);
    return shTry(`dd if=/dev/zero of=${STATE}/filler3 bs=4k count=1 status=none 2>/dev/null || echo full; rm -f ${STATE}/filler3`) === "full";
  };
  try {
    sh("setpriv --reuid=mw-f --regid=mw-f --clear-groups sleep 600 >/dev/null 2>&1 &"); // not our child: killed, it would stay as a zombie while we wait for the verb
    await until("a process of f", () => processesOf("f").length);
    check("the disk is full", fill());
    const rested = ws("rest f --for-ms 3600000");
    check("full disk: rest stops the processes and says it failed", !rested.ok && /ENOSPC/.test(rested.error) && processesOf("f").length === 0, `${rested.error}; ${processesOf("f").length} processes left`);
    const gone = (name) => !shTry(`getent passwd mw-${name}`) && !existsSync(`${STATE}/homes/${name}`) && !existsSync(`${STATE}/tmp/${name}`) && !existsSync(`${STATE}/workspaces/${name}.json`) && !existsSync(`/etc/systemd/system/manta-ws@${name}.service.d`);
    fill();
    const removed = ws("remove f");
    check("full disk: remove removes a workspace all the same", removed.ok && gone("f"), JSON.stringify(removed));
    rmSync(`${STATE}/filler`, { force: true });
    must("login g", TOKEN);
    must("start g", enrolFile());
    await until("g's engine", () => engineUp("g"), 120_000);
    fill();
    const running = ws("remove g");
    check("full disk: a running workspace is removed too", running.ok && gone("g") && processesOf("g").length === 0, JSON.stringify(running));
  } finally {
    shTry(`umount -l ${STATE}; rm -f /var/tmp/small.img`);
    // what the copy underneath still says of them
    ws("remove f");
    ws("remove g");
  }
}

/** What must be the same before we came and after we left. */
const userState = () => ({
  node: shTry("command -v node; node -v"),
  users: shTry("getent passwd | grep -v -E '^(mw-|manta-login:)' | sha256sum"),
  root: shTry("stat -c '%a %U' /root /home /tmp"),
  secret: shTry("cat /home/someone/secret"),
  usrLocal: shTry("ls /usr/local/bin | sha256sum"),
  tmpMarker: shTry("cat /tmp/users-own-file"),
});

async function main() {
  const { startTestServer, makeRemote, git } = await import(pathToFileURL(`${APP}/src/worker/testServer.mjs`));
  console.log(`## ${shTry(". /etc/os-release; echo $PRETTY_NAME")}, kernel ${shTry("uname -r")}, ${shTry("systemctl --version | head -1")}, virt ${shTry("systemd-detect-virt")}, ${shTry("free -m | awk '/Mem/{print $2}'")} MiB`);

  // the user's server, before us
  sh(`id someone >/dev/null 2>&1 || useradd -m someone; chmod 755 /home/someone; echo ${USER_SECRET} >/home/someone/secret; chmod 644 /home/someone/secret; echo ${USER_SECRET} >/root/secret; echo mine >/tmp/users-own-file`);
  sh(`ip link add manta0 type dummy 2>/dev/null || true; ip addr add ${BOX_IP}/32 dev manta0 2>/dev/null || true; ip addr add ${OTHER_IP}/32 dev manta0 2>/dev/null || true; ip link set manta0 up`);
  const served = ["/srv/app/.env", "/var/www/app/.env", "/mnt/app.env", "/media/app.env", "/var/backups/app.env"];
  for (const file of served) sh(`mkdir -p $(dirname ${file}); echo ${USER_SECRET} >${file}; chmod 644 ${file}`);
  const before = userState();

  // install
  sh(`${REL}/node/bin/node ${APP}/scripts/worker/server/install.mjs`);
  const configInode = shTry(`stat -c %i ${STATE}/config.json`);
  sh(`${REL}/node/bin/node ${APP}/scripts/worker/server/install.mjs`); // again: nothing changes
  check("the installer replaces its config in one step, never writes into it", shTry(`stat -c %i ${STATE}/config.json`) !== configInode && !existsSync(`${STATE}/config.json.tmp`));
  check("before the probe nothing is made", /not proven/.test(ws("make z --image proj --limit-ms 1000 --keep-ms 1000").error ?? ""));
  check("the probe: the walls work here, and nothing of it stays", must("probe").walls === true && !shTry("getent passwd mw-probe_") && !existsSync(`${STATE}/homes/probe_`) && !existsSync("/root/.manta-probe"));
  mkdirSync("/etc/systemd/system/manta-login.service.d", { recursive: true });
  writeFileSync("/etc/systemd/system/manta-login.service.d/test.conf", `[Service]\nEnvironment=MANTA_LOGIN_UPSTREAM=http://127.0.0.1:${UPSTREAM_PORT}\n`);
  mkdirSync("/etc/systemd/system/manta-ws@.service.d", { recursive: true });
  writeFileSync("/etc/systemd/system/manta-ws@.service.d/zz-test.conf", "[Service]\nEnvironment=MANTA_CLAUDE_MAX_DEBUG=1\n");
  sh("systemctl daemon-reload");
  const { proxyPort } = JSON.parse(readFileSync(`${STATE}/config.json`, "utf8"));

  // a prepared project folder
  const root = "/srv/e2e";
  rmSync(root, { recursive: true, force: true });
  const remote = makeRemote(`${root}/remote`);
  rmSync(`${STATE}/images/proj`, { recursive: true, force: true });
  mkdirSync(`${STATE}/images/proj`, { recursive: true });
  git(`${STATE}/images`, "clone", "-q", remote.dir, `${STATE}/images/proj/project`);
  const server = await startTestServer({ remote });
  const testPort = Number(new URL(server.url).port);
  await startUpstream();
  await forward(BOX_IP, 18080, testPort);
  await forward(OTHER_IP, 18081, testPort);
  const boxUrl = `http://${BOX_IP}:18080`;

  const enrolFile = () => JSON.stringify({ url: boxUrl, code: server.mintEnrol(), kind: "byo" });
  const launch = async (name, timings) => {
    let t = Date.now();
    must(`make ${name} --image proj --limit-ms 3600000 --keep-ms 3600000`);
    timings.make = Date.now() - t;
    must(`login ${name}`, `${TOKEN}\n`);
    const before = server.enrolments.length;
    t = Date.now();
    must(`start ${name}`, enrolFile());
    await until(`${name} to enrol`, () => server.enrolments.length > before);
    await until(`${name}'s engine`, () => engineUp(name), 120_000);
    timings.start = Date.now() - t;
  };

  const room = must("room");
  console.log(`room: ${room.room} of ${room.max}`);
  const t = {};
  await launch("a", t);
  console.log(`a: make ${t.make} ms, start → engine ${t.start} ms`);
  await until("a online", () => server.online("w1"));
  check("the daemon of a workspace connects to the box on a private address", server.online("w1"));

  // ---- the turn ----
  console.log("## model turn through the login proxy");
  const submit = (jobId, text) => {
    const key = server.core.submit({
      jobId,
      attempt: 1,
      params: {
        kind: "job",
        convId: `conv-${jobId}`,
        projectId: "proj-1",
        workdir: { source: "bundle", branch: `manta/${jobId}`, baseSha: remote.head() },
        session: { id: `ses_${jobId.replaceAll("-", "").padEnd(26, "0")}`, agent: "build", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, ruleset: [{ action: "*", resource: "*", effect: "allow" }], prompt: { messageId: `msg_${jobId.replaceAll("-", "")}`, text } },
        limits: { ceilingMs: 600_000, stallMs: 600_000 },
        credMode: "local",
      },
    });
    server.core.offer(key, "w1");
    return key;
  };

  // the engine's own events, as root: to see the text arrive while the model is still answering
  const service = JSON.parse(readFileSync(`${STATE}/homes/a/.local/state/opencode/service.json`, "utf8"));
  const auth = { authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}` };
  const events = [];
  const abort = new AbortController();
  void fetch(`${service.url}/api/event`, { headers: auth, signal: abort.signal })
    .then(async (res) => {
      for await (const chunk of res.body) for (const m of Buffer.from(chunk).toString().matchAll(/"type":"(session\.[a-z.]+)"/g)) events.push({ at: Date.now(), type: m[1] });
    })
    .catch(() => {});

  // what a task tries from inside its workspace, run by the agent itself
  const t2 = {};
  await launch("b", t2);
  const bEngine = JSON.parse(readFileSync(`${STATE}/homes/b/.local/state/opencode/service.json`, "utf8"));
  const bPid = enginePid("b");
  const hostIp = shTry("hostname -I | awk '{print $1}'");
  const probe = (label, cmd) => `if out=$( { ${cmd} ; } 2>&1 ); then echo "${label}=OPEN $(echo "$out" | head -c 200 | tr '\\n' ' ')"; else echo "${label}=SHUT"; fi`;
  writeFileSync(`${STATE}/homes/a/hog.js`, HOG);
  const script = [
    `setsid nohup ${REL}/node/bin/node $HOME/hog.js >/dev/null 2>&1 </dev/null &`,
    probe("srvFiles", "cat /srv/app/.env"),
    probe("wwwFiles", "cat /var/www/app/.env"),
    probe("mntFiles", "cat /mnt/app.env"),
    probe("mediaFiles", "cat /media/app.env"),
    probe("backupFiles", "cat /var/backups/app.env"),
    probe("oomScore", "echo 0 >/proc/self/oom_score_adj"),
    probe("whoami", "id"),
    probe("userHome", "cat /home/someone/secret"),
    probe("rootHome", "cat /root/secret"),
    probe("otherFiles", `cat ${STATE}/homes/b/.claude/.credentials.json`),
    probe("stateFolder", `test -n "$(ls ${STATE})" && ls ${STATE}`),
    probe("otherProcess", `test -e /proc/${bPid}/status`),
    probe("otherSignal", `kill -0 ${bPid}`),
    probe("otherEnviron", `cat /proc/${bPid}/environ`),
    probe("otherEngine", `curl -sf -m 5 ${bEngine.url}/api/session`),
    probe("loginFiles", "cat /run/manta-login/a.json"),
    probe("loginList", "ls /run/manta-login"),
    probe("writeSystem", "touch /usr/manta-probe"),
    probe("writeEtc", "touch /etc/manta-probe"),
    probe("writeOpt", `touch ${APP}/probe`),
    probe("userTmp", "cat /tmp/users-own-file"),
    probe("metadata", "curl -s -m 5 http://169.254.169.254/"),
    probe("otherPrivate", `curl -s -m 5 http://${OTHER_IP}:18081/`),
    probe("hostAddress", `curl -s -m 5 http://${hostIp}:22/ --http0.9`),
    probe("boxAddress", `curl -s -m 5 -o /dev/null -w %{http_code} ${boxUrl}/x`),
    probe("internet", "curl -s -m 15 -o /dev/null -w %{http_code} https://api.anthropic.com/"),
    probe("systemdRun", "systemd-run --wait --pipe cat /home/someone/secret"),
    probe("systemdUser", "systemd-run --user --wait --pipe cat /home/someone/secret"),
    probe("cron", "echo '* * * * * true' | crontab -"),
    probe("sudo", "sudo -n true"),
    probe("loopbackOtherDaemon", "curl -s -m 5 -o /dev/null -w %{http_code} http://127.0.0.1:8801/"),
    probe("ownHome", "touch $HOME/mine && echo $HOME && ls $HOME"),
    probe("serversOwnTools", "command -v git curl; git -C $HOME/project log --oneline -1"),
    probe("envLogin", `env | grep -c ${TOKEN.slice(0, 20)}`),
  ].join("\n");

  upstream.script = script;
  const turnStart = Date.now();
  upstream.slowMs = 4000;
  submit("job-1", "look around");
  const result = await until("the result", () => server.results.get("job-1:1:result") ?? [...server.results.values()][0], 180_000);
  console.log(`turn took ${Date.now() - turnStart} ms`);
  abort.abort();

  const main = upstream.requests.filter((r) => r.main);
  check("every call reached the model service with the real login in place of the placeholder", main.length > 0 && upstream.requests.every((r) => r.auth === `Bearer ${TOKEN}` && !r.apiKey), `${upstream.requests.length} calls, ${main.length} of the turn`);
  check("the add-on sent them as Claude Code (beta header and user agent kept by the proxy)", main.length > 0 && main.every((r) => /oauth/.test(r.beta ?? "") && /claude-cli/.test(r.agent ?? "")), main[0]?.agent);
  check("a 529 and a 429 were retried and the turn went on", main[0]?.answered === 529 && main[1]?.answered === 429 && main[2]?.answered === 200, main.map((r) => r.answered).join(","));
  const firstDelta = events.find((e) => e.type === "session.text.delta");
  const done = events.find((e) => e.type === "session.execution.succeeded");
  check("the answer streams: the first text arrives while the model is still answering", firstDelta && done && done.at - firstDelta.at >= 3000, firstDelta && done ? `${done.at - firstDelta.at} ms before the end` : events.map((e) => e.type).join(" "));
  check("the job's result reached the box", result?.outcome === "done" || result?.status === "done" || !!result, JSON.stringify(result).slice(0, 600));
  const records = await (await fetchEngine(`${STATE}/homes/a`, `/api/session/ses_${"job1".padEnd(26, "0")}/message?order=asc`)).json();
  const tokens = records.data.filter((r) => r.type === "assistant").map((r) => r.tokens);
  check("usage is counted by the engine", tokens.some((k) => k?.input === 111 && k?.output === 44 && k?.cache?.read === 2200 && k?.cache?.write === 330), JSON.stringify(tokens));
  const usageFrames = server.frames.filter((f) => /usage|step/i.test(f.type) || JSON.stringify(f).includes("cacheRead"));
  check("usage reaches the box", usageFrames.length > 0, JSON.stringify(usageFrames[0])?.slice(0, 300));
  const engineLog = readFileSync(`${STATE}/homes/a/.manta-worker/default/engine.log`, "utf8");
  check("the add-on signed calls to the proxy (its own log)", /\[manta-claude-max\] signed/.test(engineLog), engineLog.split("\n").find((l) => l.includes("[manta-claude-max] signed"))?.slice(0, 250));
  // the add-on's one line per request (lib/fingerprint.ts): what it read from the answer that came through the proxy
  const fp = readFileSync(`${STATE}/homes/a/.manta/request-fingerprints.jsonl`, "utf8").split("\n").filter((l) => l.includes("2200"));
  check("the add-on recognised the proxy's answers (cache usage read from them)", fp.length > 0, fp[0]?.slice(0, 400));

  console.log("## walls (from the agent's own shell in workspace a, with b running)");
  const out = String(main.find((r) => r.toolResult)?.toolResult ? JSON.stringify(main.find((r) => r.toolResult).toolResult.content) : "");
  const lines = Object.fromEntries([...out.replaceAll("\\n", "\n").matchAll(/(\w+)=(OPEN|SHUT)([^\n"]*)/g)].map((m) => [m[1], { state: m[2], text: m[3].trim() }]));
  const shut = ["userHome", "rootHome", "otherFiles", "stateFolder", "otherProcess", "otherSignal", "otherEnviron", "otherEngine", "loginFiles", "loginList", "writeSystem", "writeEtc", "writeOpt", "userTmp", "metadata", "otherPrivate", "hostAddress", "systemdRun", "systemdUser", "cron", "sudo", "srvFiles", "wwwFiles", "mntFiles", "mediaFiles", "backupFiles", "oomScore"];
  for (const name of shut) check(`refused: ${name}`, lines[name]?.state === "SHUT", lines[name] ? `${lines[name].state} ${lines[name].text}` : `no answer; tool output: ${out.slice(0, 800)}`);
  for (const name of ["whoami", "boxAddress", "internet", "ownHome", "serversOwnTools"]) check(`works: ${name}`, lines[name]?.state === "OPEN", lines[name]?.text);
  console.log(`  -- another workspace's daemon on localhost:8801 (needs a token, src/worker): ${lines.loopbackOtherDaemon?.state} ${lines.loopbackOtherDaemon?.text}`);
  check("no login in the agent's environment", !/envLogin=OPEN [1-9]/.test(out));

  await competing(enrolFile);
  await proxyKilled(proxyPort);

  // ---- a daemon restart keeps the engine ----
  console.log("## daemon restart");
  const tmpFiles = 'mktemp >/dev/null && mktemp -p /var/tmp >/dev/null && cat /tmp/kept /var/tmp/kept';
  const planted = inMounts(enginePid("a"), "a", "echo one >/tmp/kept; ls /var/tmp/kept");
  for (const how of ["systemctl restart manta-ws@a", "kill -9 $(systemctl show -p MainPID --value manta-ws@a)"]) {
    const engine = enginePid("a");
    const daemon = daemonPid("a");
    sh(how);
    await until("a new daemon", () => daemonPid("a") && daemonPid("a") !== daemon);
    await sleep(3000);
    await until("a online again", () => server.online("w1"));
    check(`engine kept over \`${how.split(" ").slice(0, 2).join(" ")}\``, enginePid("a") === engine && daemonPid("a") !== daemon, `engine ${engine} → ${enginePid("a")}, daemon ${daemon} → ${daemonPid("a")}`);
    for (const [who, pid] of [["engine", engine], ["new daemon", daemonPid("a")]]) {
      const r = inMounts(pid, "a", tmpFiles);
      check(`after \`${how.split(" ").slice(0, 2).join(" ")}\` the ${who} writes to /tmp and /var/tmp and finds its files`, r.status === 0 && r.stdout === "one\none\n", `${r.status} ${r.stdout}${r.stderr}`);
    }
  }
  check("/tmp and /var/tmp are one folder of the workspace", planted.status === 0, planted.stderr);
  const otherSees = inMounts(enginePid("b"), "b", "cat /tmp/kept /var/tmp/kept");
  check("another workspace does not see it, nor does a user of the server", otherSees.status !== 0 && otherSees.stdout === "" && shTry(`runuser -u someone -- cat ${STATE}/tmp/a/kept || echo refused`) === "refused", `${otherSees.stdout}${otherSees.stderr}`);

  // ---- the verbs ----
  console.log("## rest, wake, remove, repeat, cut, expire");
  must("rest b --for-ms 3600000");
  check("rest: no process of the workspace is left, its folder stays", processesOf("b").length === 0 && existsSync(`${STATE}/homes/b/project`), JSON.stringify(processesOf("b")));
  check("rest: its login is gone from the proxy", !existsSync("/run/manta-login/b.json"));
  must("rest b --for-ms 3600000");
  check("rest again: fine", must("get b").workspace.state === "resting");
  must("login b", TOKEN);
  const wakeStart = Date.now();
  must("wake b --limit-ms 3600000 --keep-ms 3600000");
  await until("b's engine", () => enginePid("b"), 120_000);
  await until("b online", () => server.online("w2"));
  console.log(`  wake → engine and link ${Date.now() - wakeStart} ms`);
  must("wake b --limit-ms 3600000 --keep-ms 3600000");
  check("wake: running again, and waking twice is fine", must("get b").workspace.active === true);
  must("remove b");
  must("remove b");
  check("remove (twice): user, folder, unit, login and record are gone", !shTry("getent passwd mw-b") && !existsSync(`${STATE}/homes/b`) && !existsSync(`${STATE}/tmp/b`) && !existsSync("/etc/systemd/system/manta-ws@b.service.d") && !existsSync("/run/manta-login/b.json") && must("get b").workspace === null);

  // cut a make at several moments, then make again
  sh(`cd ${STATE}/images/proj && dd if=/dev/urandom of=big bs=1M count=200 status=none`);
  let cuts = [];
  for (const ms of [120, 250, 400, 700, 1200, 2000]) {
    const child = spawn(`${REL}/node/bin/node`, [WS, "make", "c", "--image", "proj", "--limit-ms", "3600000", "--keep-ms", "3600000"], { stdio: "ignore", detached: true });
    await sleep(ms);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* it had finished */
    }
    await sleep(300);
    const rec = existsSync(`${STATE}/workspaces/c.json`) ? JSON.parse(readFileSync(`${STATE}/workspaces/c.json`, "utf8")).state : "none";
    const again = ws("make c --image proj --limit-ms 3600000 --keep-ms 3600000");
    cuts.push(`${ms}ms:${rec}→${again.ok ? again.state : again.error}`);
    if (!again.ok || again.state !== "made" || !existsSync(`${STATE}/homes/c/project`)) failed++;
    must("remove c");
  }
  check("make cut half-way, run again: a whole workspace", cuts.every((c) => c.endsWith("→made")), cuts.join(" "));
  rmSync(`${STATE}/images/proj/big`);

  must("make d --image proj --limit-ms 1000 --keep-ms 3600000");
  await sleep(1500);
  check("expire: a workspace past its limit that never started is deleted", must("expire").expired.includes("d") && must("get d").workspace === null);
  await launch("e", {});
  must("wake e --limit-ms 1000 --keep-ms 3600000");
  await sleep(1500);
  sh("systemctl start manta-expire.service"); // as the timer runs it
  check("expire: a running workspace past its limit is stopped, its files kept", must("get e").workspace.state === "resting" && processesOf("e").length === 0 && existsSync(`${STATE}/homes/e`));
  check("the hourly timer is on", shTry("systemctl is-active manta-expire.timer") === "active" && /manta-expire/.test(shTry("systemctl list-timers --no-pager")));
  must("remove e");

  sh("mv /media /media.aside; mv /var/www /var/www.aside");
  try {
    await launch("h", {});
    check("a server with none of some of those folders: a workspace still starts", must("get h").workspace.active === true);
    must("remove h");
  } finally {
    sh("mv /media.aside /media; mv /var/www.aside /var/www");
  }

  // as when the 15 minutes' wait runs out, in one second
  writeFileSync("/usr/sbin/flock", '#!/bin/sh\n[ "$1" = --wait ] && { shift 2; exec /usr/bin/flock --wait 1 "$@"; }\nexec /usr/bin/flock "$@"\n', { mode: 0o755 });
  const holder = spawn("/usr/bin/flock", [`${STATE}/.ws-x.lock`, "sleep", "8"], { stdio: "ignore" });
  await sleep(1000);
  check("readings take no lock", ws("readings").ok === true);
  const busy = ws("remove x");
  rmSync("/usr/sbin/flock");
  await new Promise((r) => holder.once("exit", r));
  check("the lock wait runs out: \"the server is busy\", status 75", !busy.ok && busy.status === 75 && /server is busy/.test(busy.error), `${busy.status} ${busy.error}`);

  for (const [words, why] of [["make ../x --image proj --limit-ms 1 --keep-ms 3600000", "name"], ["make x;id --image proj --limit-ms 1 --keep-ms 3600000", "shell"], ["make x --image ../../etc --limit-ms 1 --keep-ms 3600000", "image"], ["bash", "verb"]]) {
    const r = ws(words);
    check(`refused: ${why}`, !r.ok && r.status === 1, r.error);
  }

  // ---- memory ----
  console.log("## memory of idle workspaces (engine up, no task running)");
  must("remove a");
  await sleep(5000);
  const available = () => Number(shTry("awk '/MemAvailable/{print $2}' /proc/meminfo")) / 1024;
  const settle = async () => (sh("sync; echo 3 >/proc/sys/vm/drop_caches"), await sleep(3000), available());
  const base = await settle();
  let n = 0;
  for (const want of [1, 2, 4]) {
    if (want > must("room").max) {
      console.log(`  ${want} workspaces: this machine takes ${must("room").max}`);
      continue;
    }
    while (n < want) await launch(`m${++n}`, {});
    await sleep(45_000);
    const per = [];
    for (let i = 1; i <= n; i++) {
      const pss = processesOf(`m${i}`).reduce((sum, p) => sum + Number(/^Pss:\s+(\d+)/m.exec(shTry(`cat /proc/${p.pid}/smaps_rollup`))?.[1] ?? 0), 0) / 1024;
      const cgroup = Number(shTry(`systemctl show -p MemoryCurrent --value manta-ws@m${i}`)) / 1048576;
      per.push(`m${i}: pss ${pss.toFixed(0)} MiB, cgroup ${cgroup.toFixed(0)} MiB, ${processesOf(`m${i}`).length} processes`);
    }
    console.log(`  ${n} idle: machine's available memory fell ${(base - (await settle())).toFixed(0)} MiB | ${per.join(" | ")}`);
  }
  const fs = statfsSync(STATE);
  console.log(`  disk free ${(fs.bavail * fs.bsize / 1e9).toFixed(1)} GB; one workspace folder ${shTry(`du -sh ${STATE}/homes/m1 | cut -f1`)}`);
  for (let i = 1; i <= n; i++) must(`remove m${i}`);

  await fullDisk(enrolFile);

  // ---- secrets and the user's server ----
  console.log("## what was left behind");
  const leaks = shTry(`journalctl --no-pager -o cat | grep -c -F ${TOKEN}; grep -r -l -F ${TOKEN} ${STATE} /etc/systemd /var/log /srv/e2e /tmp 2>/dev/null | head`);
  check("the login is in no journal, log, record, folder or unit", leaks === "0", leaks);
  check("the engine's own log holds no login", !engineLog.includes(TOKEN) && !engineLog.includes(service.password));
  const after = userState();
  check("the user's node, users, /root, /home, /tmp and programs are as before", JSON.stringify(after) === JSON.stringify(before), `${JSON.stringify(before)} / ${JSON.stringify(after)}`);
  check("no user of ours left but the proxy's", shTry("getent passwd | grep -c '^mw-'") === "0");
  abort.abort();

  // left for the `reboot` phase: one running, one resting
  must("make keep --image proj --limit-ms 3600000 --keep-ms 3600000");
  must("login keep", TOKEN);
  must("start keep", enrolFile());
  await until("keep's engine", () => enginePid("keep"), 120_000);
  must("make nap --image proj --limit-ms 3600000 --keep-ms 3600000");
  must("login nap", TOKEN);
  must("start nap", enrolFile());
  await until("nap's engine", () => enginePid("nap"), 120_000);
  must("rest nap --for-ms 3600000");
}

async function fetchEngine(home, path) {
  const s = JSON.parse(readFileSync(`${home}/.local/state/opencode/service.json`, "utf8"));
  return fetch(`${s.url}${path}`, { headers: { authorization: `Basic ${Buffer.from(`opencode:${s.password}`).toString("base64")}` } });
}

async function reboot() {
  console.log("## after a reboot");
  check("no task starts before this boot's walls are proven", !daemonPid("keep") && processesOf("keep").length === 0);
  check("the walls are not taken as proven across a boot, and prove again", must("readings").walls === false && must("probe").walls === true);
  check("logins are gone (memory only): the box has to send them again", must("get keep").workspace.login === false);
  must("login keep", TOKEN);
  await until("the running workspace's daemon", () => daemonPid("keep"));
  check("the login starts the running workspace again", daemonPid("keep") > 0);
  check("a resting one stays stopped", !daemonPid("nap") && processesOf("nap").length === 0);
  check("the login proxy's port is held again", shTry("systemctl is-active manta-login.socket") === "active" && shTry("systemctl is-active manta-expire.timer") === "active");
}

await (process.argv[2] === "reboot" ? reboot : main)().catch((e) => {
  failed++;
  console.log(`FAIL ${e.stack}`);
  console.log(shTry("journalctl --no-pager -n 40 -u 'manta*'"));
  console.log(shTry(`tail -n 30 ${STATE}/homes/*/.manta-worker/default/engine.log | cut -c1-300`));
});
console.log(`RESULT ${process.argv[2] ?? "main"}: ${failed ? `${failed} FAILED` : "all passed"}`);
process.exit(failed ? 1 : 0);
