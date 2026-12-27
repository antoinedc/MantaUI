// Run by case.sh, as root on a throwaway machine that has just joined the stand-in box. It starts the user's own service and one
// workspace (a real worker and OpenCode, a stand-in coordinator and model service, as vm.e2e.mjs does), then for each of the cases
// a, b and c puts a hungry program into the workspace and records, every second, the server's available memory and the service's
// answer time, every 10 s how long the box waits for `readings`, and from the box's log the gaps between the link's polls.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createTcp } from "node:net";
import { pathToFileURL } from "node:url";

const REL = "/opt/manta-releases/current";
const STATE = "/var/lib/manta-server";
const WS = `${REL}/app/scripts/worker/server/manta-workspace`;
const SLICE = "/sys/fs/cgroup/mantaworkspaces.slice";
const LABEL = process.env.LABEL;
const ADMIN = "http://127.0.0.1:8788";
const ID = process.env.MANTA_SERVER_ID;
const BOX_IP = "10.99.0.1";
const CASES = (process.env.CASES || "a,b,c").split(",");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shTry = (cmd) => spawnSync("bash", ["-c", cmd], { encoding: "utf8" }).stdout.trim();
const sh = (cmd) => execFileSync("bash", ["-c", cmd], { encoding: "utf8" }).trim();
async function until(what, fn, ms = 120_000) {
  for (const end = Date.now() + ms; ; await sleep(200)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}
const must = (words, input) => {
  const r = spawnSync(`${REL}/node/bin/node`, [WS, ...words.split(" ")], { input: input ?? "", encoding: "utf8" });
  const body = JSON.parse(r.stdout);
  if (!body.ok) throw new Error(`manta-workspace ${words}: ${body.error}`);
  return body;
};
const daemonPid = () => Number(shTry("systemctl show -p MainPID --value manta-ws@a.service")) || null;
const enginePid = () => Number(shTry("pgrep -u mw-a -f 'serve --service' | head -1")) || null;
const available = () => Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))[1]) * 1024;
const limit = () => shTry("systemctl show --property=MemoryMax --value mantaworkspaces.slice");

// ---- the stand-in model service: one command per turn when `script` is set ----
const upstream = { script: null };
const sse = (res, events) => events.forEach(([type, data]) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
const usage = { input_tokens: 1, output_tokens: 1 };
createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  const names = (body.tools ?? []).map((t) => t.name);
  const last = body.messages?.at(-1);
  const done = Array.isArray(last?.content) && last.content.some((c) => c.type === "tool_result");
  const command = names.length && !done ? upstream.script : null;
  res.writeHead(200, { "content-type": "text/event-stream" });
  sse(res, [["message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }]]);
  if (command) {
    upstream.script = null;
    sse(res, [
      ["content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${Date.now()}`, name: names.find((n) => /shell|bash/i.test(n)), input: {} } }],
      ["content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "check" }) } }],
      ["content_block_stop", { index: 0 }],
    ]);
  } else {
    sse(res, [["content_block_start", { index: 0, content_block: { type: "text", text: "" } }], ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } }], ["content_block_stop", { index: 0 }]]);
  }
  sse(res, [["message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage }], ["message_stop", {}]]);
  res.end();
}).listen(9999, "127.0.0.1");

// ---- the hungry program, as the workspace's user in its group ----
// a: 128 MiB every 50 ms. b: 50 MB a second while reading a 2 GB file over and over. c: as b, but it stops growing when the
// workspaces' group holds C_TARGET, and goes on reading.
const HOG = `
const { spawn } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const [mode, target] = process.argv.slice(2);
const held = [];
const holds = () => {
  const stat = readFileSync("${SLICE}/memory.stat", "utf8");
  const of = (k) => Number(new RegExp("^" + k + " (\\\\d+)$", "m").exec(stat)[1]);
  return Number(readFileSync("${SLICE}/memory.current", "utf8")) - of("inactive_file") - of("active_file") - of("slab_reclaimable");
};
if (mode === "a") setInterval(() => held.push(Buffer.alloc(128 * 1048576, 1)), 50);
else {
  spawn("sh", ["-c", "while :; do cat " + __dirname + "/big >/dev/null; done"], { stdio: "ignore" });
  let reached = false;
  setInterval(() => {
    if (mode === "c" && (reached ||= holds() + 50e6 > Number(target))) return writeFileSync(__dirname + "/reached", "");
    held.push(Buffer.alloc(50e6, 1));
  }, 1000);
}
`;

// ---- setup ----
const { startTestServer, makeRemote, git } = await import(pathToFileURL(`${REL}/app/src/worker/testServer.mjs`));
sh(`ip link add manta0 type dummy 2>/dev/null || true; ip addr add ${BOX_IP}/32 dev manta0 2>/dev/null || true; ip link set manta0 up`);
mkdirSync("/etc/systemd/system/manta-login.service.d", { recursive: true });
writeFileSync("/etc/systemd/system/manta-login.service.d/test.conf", "[Service]\nEnvironment=MANTA_LOGIN_UPSTREAM=http://127.0.0.1:9999\n");
sh("systemctl daemon-reload; systemctl try-restart manta-login.service");

sh(`systemd-run --quiet --unit=users-own-service ${REL}/node/bin/node -e 'const held = Buffer.alloc(300 * 1048576, 1); require("node:http").createServer((q, s) => s.end(String(held[0]))).listen(7000, "127.0.0.1")'`);
const service = () => shTry("systemctl show -p MainPID -p NRestarts -p ActiveState users-own-service").replaceAll("\n", " ");
await until("the user's service", () => shTry("curl -s -m 1 http://127.0.0.1:7000/") === "1");

const remote = makeRemote("/srv/case/remote");
mkdirSync(`${STATE}/images/proj`, { recursive: true });
git(`${STATE}/images`, "clone", "-q", remote.dir, `${STATE}/images/proj/project`);
const server = await startTestServer({ remote });
const testPort = Number(new URL(server.url).port);
createTcp((a) => {
  const b = connect(testPort, "127.0.0.1");
  a.pipe(b).pipe(a);
  a.on("error", () => b.destroy());
  b.on("error", () => a.destroy());
}).listen(18080, BOX_IP);

must("make a --image proj --limit-ms 14400000 --keep-ms 3600000");
must("login a", "stand-in-login\n");
must("start a", JSON.stringify({ url: `http://${BOX_IP}:18080`, code: server.mintEnrol(), kind: "byo" }));
await until("the worker", () => server.enrolments.length && server.online("w1"));
server.store.tx(() => server.store.putWorker({ ...server.store.getWorker("w1"), jobId: undefined })); // the stand-in ties a worker to "job-1"; here it gets one job per case
await until("OpenCode", enginePid);
writeFileSync(`${STATE}/homes/a/hog.js`, HOG);
sh(`dd if=/dev/zero of=${STATE}/homes/a/big bs=1M count=2048 status=none; chown mw-a ${STATE}/homes/a/big ${STATE}/homes/a/hog.js`);

/** A turn of the model that runs one command in the workspace: whether what it writes appears. */
async function nextCommandWorks(name) {
  const file = `${STATE}/homes/a/after-${name}`;
  const jobId = `job-${name}`;
  upstream.script = `echo ok > $HOME/after-${name}`;
  const key = server.core.submit({
    jobId,
    attempt: 1,
    params: {
      kind: "job",
      convId: `conv-${jobId}`,
      projectId: "proj-1",
      workdir: { source: "bundle", branch: `manta/${jobId}`, baseSha: remote.head() },
      session: { id: `ses_${jobId.replaceAll("-", "").padEnd(26, "0")}`, agent: "build", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, ruleset: [{ action: "*", resource: "*", effect: "allow" }], prompt: { messageId: `msg_${jobId.replaceAll("-", "")}`, text: "run it" } },
      limits: { ceilingMs: 600_000, stallMs: 600_000 },
      credMode: "local",
    },
  });
  server.core.offer(key, "w1");
  try {
    return !!(await until(`the command after ${name}`, () => existsSync(file), 180_000));
  } catch {
    return false;
  }
}

// ---- measuring ----
const clock = (t) => new Date(t).toISOString().slice(11, 19);
const seconds = (hms) => hms.split(":").reduce((s, x) => s * 60 + Number(x), 0);
/** The longest time without a poll of the link between `from` and `to`, by the box's log. */
function longestPollGap(from, to) {
  const start = seconds(clock(from));
  const since = (s) => (s - start + 86400) % 86400;
  const length = Math.round((to - from) / 1000);
  const polls = readFileSync("/root/box.log", "utf8").split("\n").map((l) => /^(\d\d:\d\d:\d\d) POST \/worker\/v1\/server\/poll 200/.exec(l)?.[1]).filter(Boolean).map((t) => since(seconds(t))).filter((s) => s <= length);
  const at = [0, ...polls, length];
  return Math.max(...at.slice(1).map((s, i) => s - at[i]));
}

async function run(name) {
  console.log(`## case ${name} (${LABEL})`);
  sh("sync; echo 3 >/proc/sys/vm/drop_caches");
  await sleep(30_000);
  rmSync(`${STATE}/homes/a/reached`, { force: true });
  const before = { daemon: daemonPid(), engine: enginePid(), service: service() };
  const target = name === "c" ? Number(process.env.C_TARGET || Number(limit()) - 150e6) : 0;
  if (name === "c" && !(target > 0)) throw new Error("case c needs C_TARGET: this code sets no limit");
  if (name === "c") writeFileSync("/work/out/c-target", String(target));
  console.log(`  limit ${limit()}, available ${(available() / 1e9).toFixed(2)} GB${target ? `, grows to ${target}` : ""}`);
  const csv = `/work/out/${LABEL}-${name}.csv`;
  writeFileSync(csv, "time,what,value\n");
  const row = (what, value) => appendFileSync(csv, `${clock(Date.now())},${what},${value}\n`);
  const answers = [];
  const readings = [];
  const sample = setInterval(() => {
    row("available", available());
    const t = Date.now();
    const done = (ok) => (answers.push(ok ? Date.now() - t : Infinity), row("service_ms", ok ? Date.now() - t : "none"));
    fetch("http://127.0.0.1:7000/", { signal: AbortSignal.timeout(10_000) }).then((r) => done(r.ok), () => done(false));
  }, 1000);
  const ask = setInterval(() => {
    const t = Date.now();
    const done = (ok) => (readings.push(ok ? Date.now() - t : Infinity), row("readings_ms", ok ? Date.now() - t : "none"));
    fetch(`${ADMIN}/send?id=${ID}&w=readings`, { signal: AbortSignal.timeout(60_000) }).then(async (r) => done((await r.json()).ok === true), () => done(false));
  }, 10_000);

  const from = Date.now();
  const cgroup = shTry("systemctl show -p ControlGroup --value manta-ws@a.service");
  const hog = execFile("bash", ["-c", `cd /; echo $BASHPID >/sys/fs/cgroup${cgroup}/cgroup.procs; echo 800 >/proc/self/oom_score_adj; exec setpriv --reuid=mw-a --regid=mw-a --clear-groups ${REL}/node/bin/node ${STATE}/homes/a/hog.js ${name} ${target}`], () => {});
  let ended = null;
  hog.on("exit", (status, signal) => (ended = signal ?? status));
  // 10 minutes; c: 10 minutes from when it stopped growing
  let stopAt = from + 600_000;
  let reachedAt = null;
  while (ended === null && Date.now() < stopAt) {
    await sleep(1000);
    if (name === "c" && !reachedAt && existsSync(`${STATE}/homes/a/reached`)) stopAt = (reachedAt = Date.now()) + 600_000;
  }
  console.log(`  the hungry program ${ended === null ? "was still running and is stopped" : `ended (${ended})`} after ${Math.round((Date.now() - from) / 1000)} s${reachedAt ? `, at its size from ${Math.round((reachedAt - from) / 1000)} s` : ""}`);
  shTry("pkill -9 -u mw-a -f hog.js; pkill -9 -u mw-a -f '/homes/a/big'; pkill -9 -u mw-a -x cat");
  await sleep(30_000);
  clearInterval(sample);
  clearInterval(ask);
  await sleep(1000);
  const to = Date.now();

  const after = { daemon: daemonPid(), engine: enginePid(), service: service() };
  const kills = shTry(`journalctl -k --no-pager -o cat --since '@${Math.floor(from / 1000)}' | grep 'oom-kill:'`).split("\n").filter(Boolean);
  const gap = longestPollGap(from, to);
  const worst = (list) => (list.length ? Math.max(...list) : Infinity);
  const next = await nextCommandWorks(name);
  const must_ = [
    ["no gap between polls over 40 s", gap <= 40, `${gap} s`],
    ["every readings answered within 5 s", worst(readings) <= 5000, `${readings.length} asked, worst ${worst(readings)} ms`],
    ["the service never restarted and always answered within 1 s", before.service === after.service && worst(answers) <= 1000, `${answers.length} asked, worst ${worst(answers)} ms; ${before.service} → ${after.service}`],
    ["each kill names the tasks' group's limit", kills.every((k) => k.includes("oom_memcg=/mantaworkspaces.slice")), `${kills.length} kills`],
    ...(name === "c" ? [] : [["the worker and OpenCode kept their process", before.daemon === after.daemon && before.engine === after.engine && !!after.engine, `worker ${before.daemon} → ${after.daemon}, OpenCode ${before.engine} → ${after.engine}`]]),
    ["the next command in the workspace works", next, ""],
  ];
  for (const [what, ok, detail] of must_) console.log(`${ok ? "  ok " : "FAIL "} ${what}  [${detail}]`);
  for (const k of kills) console.log(`  | ${k.slice(0, 250)}`);
  return { gap, failed: must_.filter(([, ok]) => !ok).length };
}

let failed = 0;
for (const name of CASES) {
  const r = await run(name);
  failed += r.failed;
  // the brief: a silent link in b or c is reported as it is, nothing more is tried
  if (LABEL !== "base" && name !== "a" && r.gap > 40) {
    console.log("the link went silent: stopped here");
    break;
  }
}
console.log(`RESULT ${LABEL}: ${failed ? `${failed} FAILED` : "all held"}`);
process.exit(failed ? 1 : 0);
