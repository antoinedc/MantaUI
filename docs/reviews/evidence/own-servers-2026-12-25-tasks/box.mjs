// #486 PR 2 on a throwaway machine that is both the box and the user's server: the real routes, the real coordinator process with the
// own-server plugin, a real join, and tasks. The model is not real: a planted token is refused by the provider, which ends each run.
// It CHANGES the machine. Run by run.sh.
import { exec, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createOwnServers } from "/work/src/server/ownServers.mjs";
import { startCoordinator } from "/work/src/coordinator/link/client.mjs";
import { describeBuild } from "/work/src/cli/manta.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const sh = (command) => execFileSync("bash", ["-c", command], { encoding: "utf8" }).trim();
const URL_ = "http://100.64.0.1:8787";
const TOKEN = "PLANTED-model-token-7f3a";
mkdirSync("/root/boxstate", { recursive: true });

const own = createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: "/root/boxstate/own.json", cacheDir: "/root/boxstate/rel", log: (l) => say("[own]", l) });
let link;
const results = new Map();
const runs = new Set();
const server = createServer((q, s) => own.handle(q, s, q.url.split("?")[0]) || (link ? link.pipeHttp(q, s) : s.writeHead(503).end()));
server.on("upgrade", (q, socket, head) => link.pipeUpgrade(q, socket, head));
await new Promise((r) => server.listen(8787, "0.0.0.0", r));

say("join");
const { command } = await own.mintCommand(URL_);
// not `sh`: the join calls back to this process
console.log(await new Promise((r) => exec(`{ ${command}\n} 2>&1 | tail -15`, { maxBuffer: 1e7, shell: "/bin/bash" }, (e, out) => r(out))));
for (let i = 0; i < 120 && !own.list()[0]?.readings; i++) await sleep(1000);
const [{ id }] = own.list();
say("joined", JSON.stringify(own.list()[0].readings));

const project = (name, files) => {
  const dir = `/root/${name}`;
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(`${dir}/${file}`, text);
  sh(`cd ${dir} && git init -q -b main && ${files["package.json"].includes("pnpm@") ? "COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npx -y pnpm@9 install --lockfile-only >/dev/null &&" : "npm install --package-lock-only --ignore-scripts >/dev/null &&"} git add -A && git -c user.name=t -c user.email=t@t commit -qm c`);
  return dir;
};
const pkg = (name, extra) => JSON.stringify({ name, version: "1.0.0", ...extra });
const repos = {
  pnpm: project("pnpmp", { "package.json": pkg("pnpmp", { packageManager: "pnpm@9.15.0", scripts: { postinstall: "id -u > who.txt" }, dependencies: { "is-odd": "3.0.1" } }) }),
  broken: project("broken", { "package.json": pkg("broken", { scripts: { postinstall: "id -u > who.txt; exit 1" } }) }),
  slow: project("slow", { "package.json": pkg("slow", { scripts: { postinstall: "sleep 450" } }) }),
};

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
    machines: { url: URL_, box: "box-1", stateFile: "/root/boxstate/machines.json", releaseRoot: "/work", settings: { projects: {} }, own: { servers: [{ id, address: URL_ }], lostMs: 60_000 } },
  },
  handlers: { result: async (key, r) => (results.set(key, { ...r, at: Date.now() }), say("result", key, r.outcome, r.endCode, r.endReason, r.note ?? "")), run: ({ key, status }) => (runs.add(`${key}:${status}`), say("run", key, status)) },
  boxSession: async () => false,
  serverCommand: async ({ serverId, argv, stdin, file, timeoutMs }) => {
    say("->", argv.join(" "));
    const answer = await own.send(serverId, argv, stdin, { file, timeoutMs });
    if (!answer.ok) say("<-", argv[0], answer.error);
    return answer;
  },
  log: (level, message) => say(level, message),
});
await link.ready();
const where = { id, address: URL_ };

async function prepared(name) {
  for (let i = 0; i < 900; i++) {
    if ((await link.prepare({ projectId: name, repoDir: repos[name], server: where })).ready) return;
    await sleep(1000);
  }
  throw new Error(`${name} was never prepared`);
}
const submit = async (job, name, text = "say ok") => {
  const started = Date.now();
  const answer = await link.submit({
    jobId: job,
    attempt: 1,
    params: {
      kind: "job", convId: `job-${job}`, projectId: name, credMode: "edge",
      workdir: { source: "bundle", localPath: repos[name], branch: `task-${job}`, baseSha: sh(`git -C ${repos[name]} rev-parse HEAD`), setup: "true", author: { name: "t", email: "t@t" } },
      session: { id: `ses_${job}`, agent: "build", model: "anthropic/claude-haiku-4-5", ruleset: [], prompt: { messageId: `msg_${job}`, text } },
      limits: { ceilingMs: 600_000, stallMs: 600_000 },
    },
    login: { token: TOKEN },
    server: where,
  });
  say("submit", job, JSON.stringify(answer), `${((Date.now() - started) / 1000).toFixed(1)} s`);
  return answer;
};
const ended = async (key, seconds = 300) => {
  for (let i = 0; i < seconds && !results.has(key); i++) await sleep(1000);
  if (!results.has(key)) say("NO RESULT for", key);
  return results.get(key);
};

say("== prepare: a pnpm project, and a failing install");
await Promise.all([prepared("pnpm"), prepared("broken")]);
say("images", sh("cat /var/lib/manta-server/images/*.json"));
say("installed as uid", sh("cat /var/lib/manta-server/images/*/project/who.txt | tr '\\n' ' '"), "; node_modules:", sh("ls -d /var/lib/manta-server/images/*/project/node_modules/is-odd 2>/dev/null | wc -l"));

say("== readings while an install runs");
const slow = prepared("slow");
await sleep(20_000);

say("== two launches at once");
await Promise.all([submit("aaaaaaaaaaaaaaaaaaaaaaaaa1", "pnpm"), submit("aaaaaaaaaaaaaaaaaaaaaaaaa2", "broken")]);
await Promise.all([ended("aaaaaaaaaaaaaaaaaaaaaaaaa1:1"), ended("aaaaaaaaaaaaaaaaaaaaaaaaa2:1")]);
say("workspaces", sh("cat /var/lib/manta-server/workspaces/*.json | head -c 1500"));
const beat = own.list()[0];
say("during the install: heard", `${((Date.now() - Date.parse(beat.heardAt)) / 1000 || (Date.now() - beat.heardAt) / 1000).toFixed(0)} s ago`, "reachable", own.reachable(id));

say("== the server goes silent under a task, before its worker took it");
await slow;
await submit("aaaaaaaaaaaaaaaaaaaaaaaaa3", "slow", "run `sleep 300` in the shell, then say ok");
sh("systemctl stop manta-link; for u in $(systemctl list-units --plain --no-legend 'manta-ws@*.service' | awk '{print $1}'); do systemctl kill -s STOP $u; done");
const silent = Date.now();
const lost = await ended("aaaaaaaaaaaaaaaaaaaaaaaaa3:1", 240);
say("lost after", `${((Date.now() - silent) / 1000).toFixed(0)} s`, lost?.endCode);
sh("for u in $(systemctl list-units --plain --no-legend 'manta-ws@*.service' | awk '{print $1}'); do systemctl kill -s CONT $u; done; systemctl start manta-link");
await sleep(20_000);
say("after it is heard again: homes kept", sh("ls /var/lib/manta-server/homes | tr '\\n' ' '"), "active:", sh("systemctl list-units --plain --no-legend 'manta-ws@*.service' | awk '{print $1, $3}' | tr '\\n' ' '"));
say("worker log tail", sh("journalctl -u 'manta-ws@*' -o cat --no-pager | grep -i 'refus\\|revok' | tail -3 || true"));

say("== the server goes silent under a running task");
await submit("aaaaaaaaaaaaaaaaaaaaaaaaa4", "pnpm");
for (let i = 0; i < 300 && !runs.has("aaaaaaaaaaaaaaaaaaaaaaaaa4:1:running"); i++) await sleep(20);
const units = () => sh("systemctl list-units --plain --no-legend 'manta-ws@t-*.service' | awk '{print $1}'").split("\n").filter(Boolean);
sh("systemctl stop manta-link");
for (const u of units()) sh(`systemctl kill -s STOP ${u}`);
const second = await ended("aaaaaaaaaaaaaaaaaaaaaaaaa4:1", 240);
say("running case ended", second?.endCode, second?.note ?? "");
for (const u of units()) sh(`systemctl kill -s CONT ${u}`);
sh("systemctl start manta-link");

say("== the planted token");
console.log(sh(`grep -rIl "${TOKEN}" /root/boxstate /var/lib/manta-server /var/log /etc/systemd /tmp /run 2>/dev/null | head; journalctl --no-pager | grep -c "${TOKEN}" || true`));

await link.close();
server.close();
say("done", existsSync("/var/lib/manta-server"));
process.exit(0);
