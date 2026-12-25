// #486 PR 2, the cases that need a turn that works: the same stand-in box as box.mjs, with a scripted model behind the server's login
// proxy. Link cuts at the end of a turn, the worker killed mid-reply, and walls that fail during an update and a repair.
// It CHANGES the machine. Run by cases.sh.
import { exec, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createOwnServers } from "/work/src/server/ownServers.mjs";
import { startCoordinator } from "/work/src/coordinator/link/client.mjs";
import { describeBuild } from "/work/src/cli/manta.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const sh = (command) => execFileSync("bash", ["-c", command], { encoding: "utf8" }).trim();
// not `sh` for what calls back into this process
const later = (command) => new Promise((r) => exec(command, { shell: "/bin/bash", maxBuffer: 1e7 }, (e, out, err) => r(`${out}${err}\nexit ${e?.code ?? 0}`)));
const URL_ = "http://100.64.0.1:8787";
mkdirSync("/root/boxstate", { recursive: true });

// ---- the model: "RUN: <command>" runs it then says done; anything else is a slow reply of 20 parts ----
const REPLY = [...Array(20)].map((_, i) => `p${i} `).join("") + "END";
let cutAtTurnEnd = 0;
let cutUntil = 0;
let onFirstPart = null;
let replyGapMs = 200;
const upgraded = new Set();
const cut = (ms) => {
  cutUntil = Date.now() + ms;
  for (const s of upgraded) s.destroy();
};
createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw || "{}");
  const names = (body.tools ?? []).map((t) => t.name);
  const last = body.messages?.at(-1);
  const answered = Array.isArray(last?.content) && last.content.some((c) => c.type === "tool_result");
  const command = names.length && !answered ? /RUN: ([^"\\]+)/.exec(JSON.stringify(body.messages))?.[1] : null;
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 10, output_tokens: 1 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  if (command) {
    send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${Date.now()}`, name: names.find((n) => /shell|bash/i.test(n)), input: {} } });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "check" }) } });
  } else {
    if (answered && cutAtTurnEnd) {
      cut(cutAtTurnEnd);
      say("link cut for", cutAtTurnEnd / 1000, "s");
      cutAtTurnEnd = 0;
    }
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    const parts = names.length ? REPLY.split(/(?<= )/) : ["title"];
    for (const [i, text] of parts.entries()) {
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      if (i === 2 && names.length) onFirstPart?.();
      if (names.length) await sleep(replyGapMs);
    }
  }
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 20 } });
  send("message_stop", {});
  res.end();
}).listen(9999, "127.0.0.1");

// ---- the box ----
let release = "r1";
writeFileSync("/work/RELEASE.json", JSON.stringify({ git_sha: release }));
const own = createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: "/root/boxstate/own.json", cacheDir: "/root/boxstate/rel", release: async () => release, log: (l) => say("[own]", l) });
let link;
const results = new Map();
const down = () => Date.now() < cutUntil;
const server = createServer((q, s) => {
  if (down()) return q.socket.destroy();
  if (!own.handle(q, s, q.url.split("?")[0])) link ? link.pipeHttp(q, s) : s.writeHead(503).end();
});
server.on("upgrade", (q, socket, head) => {
  if (down()) return socket.destroy();
  upgraded.add(socket);
  socket.on("close", () => upgraded.delete(socket));
  link.pipeUpgrade(q, socket, head);
});
await new Promise((r) => server.listen(8787, "0.0.0.0", r));

mkdirSync("/etc/systemd/system/manta-login.service.d", { recursive: true });
writeFileSync("/etc/systemd/system/manta-login.service.d/test.conf", "[Service]\nEnvironment=MANTA_LOGIN_UPSTREAM=http://127.0.0.1:9999\n");
const { command } = await own.mintCommand(URL_);
say("join", (await later(`{ ${command}\n} 2>&1 | tail -3`)).trim());
for (let i = 0; i < 120 && !own.list()[0]?.readings; i++) await sleep(1000);
const [{ id }] = own.list();

const repo = "/root/proj";
mkdirSync(repo, { recursive: true });
writeFileSync(`${repo}/a`, "a\n");
sh(`cd ${repo} && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm c`);
const version = (await describeBuild("/work")).version;
link = startCoordinator({
  config: {
    api: "http://127.0.0.1:9",
    dbPath: "/root/boxstate/coordinator.sqlite",
    logDir: "/root/boxstate/logs",
    tmpDir: "/root/boxstate/tmp",
    filesDir: "/root/boxstate/files",
    accept: { min: "0.0.0", max: version },
    desired: { build: version, sha256: "0".repeat(64), url: URL_ },
    plugin: "/work/src/coordinator/runs/ownPlugin.mjs",
    machines: { url: URL_, box: "box-1", keyFile: "/root/boxstate/no-key", stateFile: "/root/boxstate/machines.json", releaseRoot: "/work", settings: { projects: {} }, own: { servers: [{ id, address: URL_ }] } },
  },
  handlers: { result: async (key, r) => void results.set(key, r) },
  boxSession: async () => false,
  serverCommand: ({ serverId, argv, stdin, file, timeoutMs }) => own.send(serverId, argv, stdin, { file, timeoutMs }),
  log: (level, message) => level === "error" && say(level, message.slice(0, 200)),
});
await link.ready();
const where = { id, address: URL_ };
for (let i = 0; i < 300 && !(await link.prepare({ projectId: "proj", repoDir: repo, server: where })).ready; i++) await sleep(1000);
say("prepared");

let n = 0;
async function start(text) {
  const job = `j${String(++n).padStart(25, "0")}`;
  const answer = await link.submit({
    jobId: job,
    attempt: 1,
    params: {
      kind: "job", convId: `job-${job}`, projectId: "proj", credMode: "edge",
      workdir: { source: "bundle", localPath: repo, branch: `task-${job}`, baseSha: sh(`git -C ${repo} rev-parse HEAD`), setup: "true", author: { name: "t", email: "t@t" } },
      session: { id: `ses_${job}`, agent: "build", model: "anthropic/claude-haiku-4-5", ruleset: [{ action: "*", resource: "*", effect: "allow" }], prompt: { messageId: `msg_${job}`, text } },
      limits: { ceilingMs: 900_000, stallMs: 600_000 },
    },
    login: { token: "PLANTED-model-token-7f3a" },
    server: where,
  });
  if (!answer.ok) say("submit refused", JSON.stringify(answer));
  return { job, key: `${job}:1`, branch: `task-${job}` };
}
const ended = async (key, seconds = 240) => {
  for (let i = 0; i < seconds * 5 && !results.has(key); i++) await sleep(200);
  return results.get(key);
};

// WALLS_ONLY=1 runs only what comes after the kills
for (const seconds of process.env.WALLS_ONLY ? [] : [5, 40]) {
  say(`== the link cut for ${seconds} s at the end of a turn`);
  cutAtTurnEnd = seconds * 1000;
  const task = await start("RUN: echo work > made.txt && git add made.txt && git commit -qm made");
  const r = await ended(task.key);
  say("result", r?.outcome, r?.endCode, JSON.stringify(r?.git));
  say("on the box", sh(`git -C ${repo} log --all --oneline --grep made | head -3; git -C ${repo} for-each-ref --contains $(git -C ${repo} log --all --format=%h --grep made -1) --format='%(refname)' 2>&1 | grep ${task.job} || echo "NOT on the task's branch"`));
}

say("== the worker killed mid-reply, 20 times");
const tally = { whole: 0, cause: 0, broken: 0 };
for (let i = 0; i < (process.env.WALLS_ONLY ? 0 : 20); i++) {
  let killed = false;
  const first = new Promise((r) => (onFirstPart = r));
  const before = new Set(sh("ls /var/lib/manta-server/homes").split("\n"));
  const task = await start("say the parts");
  await first;
  onFirstPart = null;
  const name = sh("ls /var/lib/manta-server/homes").split("\n").find((h) => h.startsWith("t-") && !before.has(h));
  if (name) {
    sh(`systemctl kill -s KILL --kill-whom=main manta-ws@${name}.service`);
    killed = true;
  }
  const r = await ended(task.key);
  const whole = r?.resultText?.includes(REPLY);
  const kind = whole ? "whole" : r && r.outcome !== "done" && r.endReason ? "cause" : "broken";
  tally[kind]++;
  say(`kill ${i + 1}: killed=${killed}`, r?.outcome, r?.endCode, kind, kind === "whole" ? "" : JSON.stringify({ reason: r?.endReason, text: r?.resultText?.slice(0, 80) }));
}
say("20 kills:", JSON.stringify(tally));

const running = () => sh("cat /var/lib/manta-server/workspaces/*.json | grep -o '\"name\":\"t-[a-z0-9]*\",\"state\":\"[a-z]*\"' | grep -v resting || true");
const wall = (works) => {
  if (works) sh("rm -f /etc/systemd/system/manta-ws@.service.d/zz-nowall.conf; systemctl daemon-reload");
  else sh("printf '[Service]\\nIPAddressDeny=\\n' > /etc/systemd/system/manta-ws@.service.d/zz-nowall.conf; systemctl daemon-reload");
};
for (const how of ["update", "repair"]) {
  say(`== the walls fail during ${how === "update" ? "an update" : "a repair"}`);
  replyGapMs = 30_000;
  const first = new Promise((r) => (onFirstPart = r));
  await start("say the parts");
  await first;
  onFirstPart = null;
  say("running before:", running(), "service:", sh("systemctl list-units --plain --no-legend 'manta-ws@t-*.service' | awk '{print $1, $3}'"));
  const homes = sh("ls /var/lib/manta-server/homes");
  wall(false);
  if (how === "update") {
    release = "r2";
    writeFileSync("/work/RELEASE.json", JSON.stringify({ git_sha: release }));
  } else {
    const again = await own.mintCommand(URL_);
    say((await later(`{ ${again.command}\n} 2>&1 | tail -4`)).trim());
  }
  for (let i = 0; i < 240 && running(); i++) await sleep(1000);
  await sleep(5000);
  say("running after:", JSON.stringify(running()), "services:", JSON.stringify(sh("systemctl list-units --plain --no-legend --state=active 'manta-ws@t-*.service' | awk '{print $1}'")));
  say("files kept:", sh("ls /var/lib/manta-server/homes") === homes, "releases:", sh("ls /opt/manta-releases"));
  wall(true);
  release = "r1";
  writeFileSync("/work/RELEASE.json", JSON.stringify({ git_sha: release }));
  // a failed check leaves the server closed until it is run again (or the server restarts)
  say("probe again", sh("/opt/manta-releases/current/node/bin/node /opt/manta-releases/current/app/scripts/worker/server/manta-workspace probe"));
  replyGapMs = 200;
  await sleep(10_000);
}

say("== the planted login, code and credential");
const credential = JSON.parse(readFileSync("/var/lib/manta-server/link.json", "utf8")).credential;
const code = command.split("'").at(-2);
for (const [what, value] of [["login", "PLANTED-model-token-7f3a"], ["code", code], ["credential", credential]]) {
  say(what, "in:", sh(`grep -rIlF -- '${value}' /root/boxstate /var/lib/manta-server /var/log /etc/systemd /tmp /run ${repo} 2>/dev/null | head -8 | tr '\\n' ' '; echo "| journal lines: $(journalctl --no-pager | grep -cF -- '${value}')"`));
}
await link.close();
process.exit(0);
