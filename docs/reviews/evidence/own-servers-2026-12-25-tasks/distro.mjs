// #486 PR 2, the independent case: the server is another distribution (Debian 12, systemd in a container), the project a pnpm
// workspace of two packages that nothing was built against. Run by distro.sh.
import { exec, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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


const own = createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: "/root/boxstate/own.json", cacheDir: "/root/boxstate/rel", log: (l) => say("[own]", l) });
let link;
const results = new Map();
const server = createServer((q, s) => own.handle(q, s, q.url.split("?")[0]) || (link ? link.pipeHttp(q, s) : s.writeHead(503).end()));
server.on("upgrade", (q, socket, head) => link.pipeUpgrade(q, socket, head));
await new Promise((r) => server.listen(8787, "0.0.0.0", r));
const inside = (cmd) => `docker exec deb bash -c ${JSON.stringify(cmd).replaceAll("$", "\\$")}`;

const { command } = await own.mintCommand(URL_);
say("join", (await later(`docker exec deb bash -c "$(printf %s ${Buffer.from(command.replace("sudo ", "")).toString("base64")} | base64 -d)" 2>&1 | tail -4`)).trim());
for (let i = 0; i < 180 && !own.list()[0]?.readings; i++) await sleep(1000);
const [{ id }] = own.list();
say("joined", JSON.stringify(own.list()[0].readings));

const repo = "/root/mono";
for (const dir of ["packages/greet", "packages/app"]) mkdirSync(`${repo}/${dir}`, { recursive: true });
writeFileSync(`${repo}/package.json`, JSON.stringify({ name: "mono", private: true, packageManager: "pnpm@10.4.1", scripts: { prepare: "id -u > .who" } }));
writeFileSync(`${repo}/pnpm-workspace.yaml`, "packages:\n  - packages/*\n");
writeFileSync(`${repo}/.gitignore`, "node_modules/\n.who\n");
writeFileSync(`${repo}/packages/greet/package.json`, JSON.stringify({ name: "greet", version: "1.0.0", dependencies: { ms: "2.1.3" } }));
writeFileSync(`${repo}/packages/app/package.json`, JSON.stringify({ name: "app", version: "1.0.0", dependencies: { greet: "workspace:*" } }));
say("lock", (await later(`cd ${repo} && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npx -y pnpm@10.4.1 install --lockfile-only 2>&1 | tail -2 && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm c && git ls-files | tr '\n' ' '`)).trim());

const version = (await describeBuild("/work")).version;
link = startCoordinator({
  config: {
    api: "http://127.0.0.1:9", dbPath: "/root/boxstate/coordinator.sqlite", logDir: "/root/boxstate/logs", tmpDir: "/root/boxstate/tmp", filesDir: "/root/boxstate/files",
    accept: { min: "0.0.0", max: version }, desired: { build: version, sha256: "0".repeat(64), url: URL_ }, plugin: "/work/src/coordinator/runs/ownPlugin.mjs",
    machines: { url: URL_, box: "box-1", keyFile: "/root/boxstate/no-key", stateFile: "/root/boxstate/machines.json", releaseRoot: "/work", settings: { projects: {} }, own: { servers: [{ id, address: URL_ }] } },
  },
  handlers: { result: async (key, r) => void results.set(key, r), run: ({ key, status }) => say("run", status) },
  boxSession: async () => false,
  serverCommand: ({ serverId, argv, stdin, file, timeoutMs }) => own.send(serverId, argv, stdin, { file, timeoutMs }),
  log: (level, message) => level === "error" && say(level, message.slice(0, 300)),
});
await link.ready();
const where = { id, address: URL_ };
let ready = false;
for (let i = 0; i < 400 && !ready; i++) {
  ready = (await link.prepare({ projectId: "mono", repoDir: repo, server: where })).ready;
  await sleep(1000);
}
say("prepared", ready);
say("image", (await later(inside("cat /var/lib/manta-server/images/*.json; echo; cat /var/lib/manta-server/images/*/project/.who; ls /var/lib/manta-server/images/*/project/packages/app/node_modules /var/lib/manta-server/images/*/project/packages/greet/node_modules"))).trim());
const job = "m".padEnd(26, "0");
const started = Date.now();
const answer = await link.submit({
  jobId: job, attempt: 1,
  params: {
    kind: "job", convId: `job-${job}`, projectId: "mono", credMode: "edge",
    workdir: { source: "bundle", localPath: repo, branch: "task-mono", baseSha: sh(`git -C ${repo} rev-parse HEAD`), setup: "true", author: { name: "t", email: "t@t" } },
    session: { id: `ses_${job}`, agent: "build", model: "anthropic/claude-haiku-4-5", ruleset: [], prompt: { messageId: `msg_${job}`, text: "say ok" } },
    limits: { ceilingMs: 600_000, stallMs: 600_000 },
  },
  login: { token: "PLANTED-model-token-7f3a" },
  server: where,
});
say("submit", JSON.stringify(answer), `${((Date.now() - started) / 1000).toFixed(1)} s`);
for (let i = 0; i < 300 && !results.size; i++) await sleep(1000);
const [r] = results.values();
say("result", r?.outcome, r?.endCode, r?.endReason, JSON.stringify(r?.git));
await link.close();
process.exit(0);
