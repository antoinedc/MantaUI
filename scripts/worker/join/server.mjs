// The join's stand-in for the server (unit F), about as much of it as one task needs: it starts the coordinator through
// link/client.mjs, sends one task, prints what comes back, takes results and usage, answers a few of the allowlisted tools and pipes
// /worker/v1 through. Killed and started again with the same job file, it sends nothing twice.
//
//   JOIN_MODEL_TOKEN=… node server.mjs <job.json>
// job.json: { release, dir, publicPort, apiPort, config, forge, task, mock? } (run.mjs writes it). The model token comes only from the
// environment (a token, or a route as JSON) and goes only into the task's login.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const job = JSON.parse(readFileSync(process.argv[2]));
const token = process.env.JOIN_MODEL_TOKEN ?? "placeholder-no-real-model";
delete process.env.JOIN_MODEL_TOKEN; // the coordinator's process gets it with the run, not in its environment
const note = (type, data = {}) => {
  const line = JSON.stringify({ at: Date.now(), type, ...data });
  appendFileSync(job.task.events, `${line}\n`);
  console.log(line.slice(0, 400));
};
const { startCoordinator } = await import(pathToFileURL(join(job.release, "src/coordinator/link/client.mjs")).href);
process.env.NODE_OPTIONS = `--import=${pathToFileURL(join(job.release, "scripts/worker/join/stall.mjs")).href}`;
process.env.JOIN_STALL_FILE = join(job.dir, "stall.log");

const coordinator = startCoordinator({
  config: { ...job.config, api: `http://127.0.0.1:${job.apiPort}` },
  handlers: {
    result: (key, result) => note("result", { key, result }),
    usage: (usage) => note("usage", { usage }),
    run: ({ key, status }) => note("run", { key, status }),
    progress: ({ key, progress }) => note("progress", { key, label: progress.label }),
    conv: (e) => note("conv", e.kind === "status" ? { status: e.status } : { kind: e.kind }),
    question: ({ ask }) => note("question", { kind: ask.kind }),
    waiting: (w) => note("waiting", w),
  },
  fetchForge: async () => ({ repo: job.forge, branch: "main" }),
  log: (level, message) => note("log", { level, message }),
});

const TOOLS = { "/api/progress": { ok: true }, "/api/tracker/read": { ok: true, items: [] }, "/api/optimizer/prices": { prices: {} } };
const reply = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

// the server's own side, loopback only: its API for the process's token, and the harness's controls
createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  if (path === "/control/remove") return reply(res, 200, await coordinator.remove(new URL(req.url, "http://x").searchParams.get("key")));
  if (path === "/control/pid") return reply(res, 200, { pid: coordinator.child()?.pid });
  if (!coordinator.authorizes(req)) {
    note("api-refused", { path, status: 401 });
    return reply(res, 401, { error: "unauthorized" });
  }
  const answer = TOOLS[path];
  note("api", { path, status: answer ? 200 : 404 });
  reply(res, answer ? 200 : 404, answer ?? { error: "the stand-in does not answer this" });
}).listen(job.apiPort, "127.0.0.1");

// what a machine can reach (through the relay): the worker endpoint, and in the dry run the scripted model
const outside = createServer((req, res) => {
  if (req.url.startsWith("/worker/")) return coordinator.pipeHttp(req, res);
  if (job.mock && req.url.startsWith("/mock/")) {
    const to = request({ host: "127.0.0.1", port: job.mock, method: req.method, path: req.url, headers: req.headers }, (a) => (res.writeHead(a.statusCode, a.headers), a.pipe(res)));
    to.on("error", () => res.destroy());
    return void req.pipe(to);
  }
  reply(res, 404, { error: "not found" });
});
outside.on("upgrade", (req, socket, head) => (req.url.startsWith("/worker/") ? coordinator.pipeUpgrade(req, socket, head) : socket.destroy()));
outside.listen(job.publicPort, "127.0.0.1");

// frames stored per second: a worker's applied sequence, read from the store; refusals: the tool calls' own record (kept 10 min)
const applied = new Map();
const calls = new Set();
let peak = 0;
setInterval(() => {
  if (!existsSync(job.config.dbPath)) return;
  const db = new DatabaseSync(job.config.dbPath, { readOnly: true });
  try {
    const now = Date.now();
    for (const row of db.prepare("SELECT id, data FROM worker").all()) {
      const seq = JSON.parse(row.data).applied;
      const last = applied.get(row.id);
      applied.set(row.id, { seq, at: now });
      const rate = last ? ((seq - last.seq) * 1000) / (now - last.at) : 0;
      if (rate > peak) note("frames-peak", { perSecond: Math.round((peak = rate)) });
    }
    for (const row of db.prepare("SELECT id, data FROM call").all()) {
      const call = JSON.parse(row.data);
      if (calls.has(row.id) || !call.response) continue;
      calls.add(row.id);
      note("call", { what: call.what.split("?")[0], status: call.response.status ?? call.response.error });
    }
  } finally {
    db.close();
  }
}, 1000);

await coordinator.ready();
note("ready", { pid: coordinator.child().pid });
if (!existsSync(job.task.submitted)) {
  writeFileSync(job.task.submitted, "");
  note("submit", {});
  const answer = await coordinator.submit({ jobId: job.task.jobId, attempt: 1, params: job.task.params, login: token.startsWith("{") ? JSON.parse(token) : { token } }).catch((e) => ({ ok: false, error: e.message }));
  note("submitted", answer);
}
