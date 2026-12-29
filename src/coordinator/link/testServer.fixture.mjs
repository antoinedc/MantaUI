// Test fixture standing in for the server (unit F): it starts the coordinator, pipes /worker/v1 to it and notes the results it takes.
// Arguments: a JSON file { config, port, out, forge?, failFirst? }.
import { appendFileSync, readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { startCoordinator } from "./client.mjs";

const { config, port, out, forge, failFirst } = JSON.parse(readFileSync(process.argv[2]));
const note = (o) => appendFileSync(out, `${JSON.stringify(o)}\n`);
const lag = monitorEventLoopDelay({ resolution: 1 });
lag.enable();
const seen = new Set();
/** Notes what it takes; with `failFirst` it refuses each thing once, as a server that could not store it. */
const take = (entry, id) => {
  if (failFirst && !seen.has(id)) {
    seen.add(id);
    note({ ...entry, type: `refused-${entry.type}` });
    throw new Error("not stored");
  }
  note(entry);
};
const coordinator = startCoordinator({
  config,
  handlers: {
    result: (key, r) => take({ type: "result", key, outcome: r.outcome }, key),
    health: ({ key, health }) => note({ type: "health", key, health }),
    usage: (u) => take({ type: "usage", usageSeq: u.usageSeq }, `u${u.id}`),
  },
  fetchForge: (directory) => (note({ type: "forge", directory }), forge),
  boxSession: async (sessionId) => (note({ type: "box-session", sessionId }), sessionId === "ses_boxchat"),
  scanner: { snapshot: () => ({}) },
  log: () => {},
});

const server = createServer(async (req, res) => {
  if (req.url.startsWith("/worker/")) return coordinator.pipeHttp(req, res);
  if (req.url === "/lag") {
    // the longest this process's main thread was held since the last ask
    res.end(JSON.stringify({ maxMs: lag.max / 1e6 - 1 }));
    return lag.reset();
  }
  if (req.url.startsWith("/api/")) {
    // the server's own API: the process's token opens the allowlisted routes only
    if (!coordinator.authorizes(req)) return res.writeHead(401).end();
    const call = [];
    for await (const c of req) call.push(c);
    // the same token must open nothing else (saving and deleting a secret stay the user's)
    const elsewhere = [["POST", "/api/secrets"], ["DELETE", "/api/secrets"], ["GET", req.url], ["POST", "/rpc/config:set"]].map(([method, url]) => coordinator.authorizes({ method, url, headers: req.headers }));
    note({ type: "api", url: req.url, body: JSON.parse(Buffer.concat(call)), elsewhere });
    return res.end(JSON.stringify({ ok: true }));
  }
  // control, for the test: enrol a worker (plugin) and submit a run
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks));
  await coordinator.ready();
  if (req.url === "/pid") return res.end(JSON.stringify(coordinator.child().pid));
  if (req.url === "/submit") return res.end(JSON.stringify(await coordinator.submit(body)));
  const to = coordinator.engine();
  request({ host: "127.0.0.1", port: to.port, method: "POST", path: "/engine/enrol", headers: to.headers }, (a) => a.pipe(res)).end(JSON.stringify(body));
});
server.on("upgrade", (req, socket, head) => coordinator.pipeUpgrade(req, socket, head));
server.listen(port, "127.0.0.1", async () => {
  await coordinator.ready();
  note({ type: "ready", pid: coordinator.child().pid });
});
