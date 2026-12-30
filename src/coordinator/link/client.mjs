// The server's half of the link, and the only file the server imports from the coordinator. `startCoordinator` starts the process, keeps
// it alive with back-off, hears its events and carries the server's requests. Importing this does nothing: no process, port or file
// exists until it is called (which is only when workers are on).
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createSecretScanner } from "../../server/knowledge/secretScan.mjs";
import { buildPack } from "../workers/packs.mjs";
import { createMachineValues } from "../workers/publicText.mjs";
import { routeOf } from "../workers/tools.mjs";
import { LINK_HEADER, readJson } from "./common.mjs";

const MAIN = fileURLToPath(new URL("../main.mjs", import.meta.url));
const BACKOFF = [250, 1000, 2000, 5000, 15000, 30000];

/**
 * `config`: { api, dbPath, logDir, tmpDir, accept, desired, kinds, plugin, limits } (api: the server's own loopback address; limits:
 * over GATEWAY_LIMITS, for measurements).
 * `handlers`: result(key, result), usage(row), rescued(key, news) — taken when they resolve, sent again until then — and, live only: run, progress, conv,
 * question, waiting; and connected({ reconnect }) each time the event stream opens. `fetchForge(directory)` → { repo, branch }: the server's own fetch of the forge.
 * `boxSession(sessionId)` → is it a session of this box's own engine (rejects when it can't say).
 * `runSecrets({ runKey, sessionId, projectId, name })` → the secret files that run's machine gets (rejects when it may not).
 */
export function startCoordinator({ config, handlers = {}, fetchForge, boxSession, serverCommand, runSecrets, machine = createMachineValues(), scanner = createSecretScanner({ secretValues: machine.values }), log = (l, m) => console[l === "info" ? "log" : l](`[coordinator] ${m}`), spawnProcess = spawn }) {
  const toolToken = randomBytes(32).toString("base64url"); // for the allowlisted routes of the server's API, nothing else
  let child = null;
  let link = null; // { port, secret }
  let stopped = false;
  let failures = 0;
  let after = 0;
  let opened = false; // the event stream has been open before
  let waiters = [];
  const up = () => (link ? Promise.resolve(link) : new Promise((resolve, reject) => waiters.push({ resolve, reject })));

  /** The data volume's scratch folder, when there is one and it can be written to. A volume that isn't mounted must not stop the server. */
  function usableScratch() {
    if (!config.scratchDir) return null;
    try {
      mkdirSync(config.scratchDir, { recursive: true, mode: 0o700 });
      accessSync(config.scratchDir, constants.W_OK | constants.X_OK);
      return config.scratchDir;
    } catch (e) {
      log("error", `${config.scratchDir} can't be used, so the usual temporary folders are: ${e?.message ?? e}`);
      return null;
    }
  }

  function start() {
    const secret = randomBytes(32).toString("base64url");
    // (its `tmpdir()`, and that of what it runs, is the scratch folder)
    const scratch = usableScratch();
    const env = scratch ? { ...process.env, TMPDIR: scratch } : process.env;
    child = spawnProcess(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN], { stdio: ["pipe", "pipe", "pipe"], env });
    const startedAt = Date.now();
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ ...config, ...(scratch ? { tmpDir: scratch } : {}), secret, toolToken })}\n`);
    createInterface({ input: child.stderr }).on("line", (line) => log(/^(error|warn|info) /.test(line) ? line.split(" ")[0] : "error", line.replace(/^(error|warn|info) /, "")));
    createInterface({ input: child.stdout }).once("line", (line) => {
      link = { port: JSON.parse(line).port, secret };
      listen(link);
      for (const w of waiters.splice(0)) w.resolve(link);
    });
    child.on("exit", (code, signal) => {
      link = null;
      if (stopped) return;
      failures = Date.now() - startedAt > 60_000 ? 0 : failures + 1;
      const wait = BACKOFF[Math.min(failures, BACKOFF.length - 1)];
      log("error", `the coordinator process ended (${signal ?? code}); again in ${wait} ms`);
      setTimeout(() => !stopped && start(), wait);
    });
  }

  async function call(method, path, body) {
    const { port, secret } = await up();
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { [LINK_HEADER]: secret, ...(body ? { "content-type": "application/json" } : {}) } }, async (res) => {
        try {
          const json = await readJson(res, 64 * 1048576);
          res.statusCode === 200 ? resolve(json) : reject(new Error(json.error ?? `coordinator ${res.statusCode}`));
        } catch (e) {
          reject(e);
        }
      });
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
  }

  async function take(event) {
    after = event.seq;
    const { type, id } = event;
    if (type === "forge-fetch" || type === "session-check" || type === "server" || type === "secrets") {
      const asked = { "forge-fetch": () => fetchForge(event.directory), "session-check": async () => ({ box: await boxSession(event.sessionId) }), server: async () => ({ answer: await serverCommand(event) }), secrets: async () => ({ files: await runSecrets(event) }) };
      const answer = await Promise.resolve()
        .then(asked[type])
        .then((r) => ({ id, ok: true, ...r }), (e) => ({ id, ok: false, error: String(e?.message ?? e).slice(0, 300) }));
      return void (await call("POST", "/answered", answer));
    }
    if (type === "result") await handlers.result?.(event.key, event.result);
    else if (type === "usage") await handlers.usage?.(event.usage);
    else if (type === "rescued") await handlers.rescued?.(event.key, event.news);
    else return void (await handlers[type]?.(event));
    await call("POST", "/events/ack", { ids: [id] });
  }

  const busy = new Set(); // a result being handled is not handled twice at once
  function listen({ port, secret }) {
    const req = request({ host: "127.0.0.1", port, path: `/events?after=${after}`, headers: { [LINK_HEADER]: secret } }, (res) => {
      if (res.statusCode === 200) {
        const reconnect = opened;
        opened = true;
        (async () => handlers.connected?.({ reconnect }))().catch((e) => log("error", `connected not taken: ${e?.message ?? e}`));
      }
      const lines = createInterface({ input: res });
      lines.on("error", () => {}); // the process died mid-stream: `close` below opens it again
      lines.on("line", (line) => {
        const event = JSON.parse(line);
        const key = event.id ?? `seq:${event.seq}`;
        if (busy.has(key)) return;
        busy.add(key);
        take(event)
          .catch((e) => log("error", `${event.type} not taken: ${e?.message ?? e}`)) // not acked: it comes again
          .finally(() => busy.delete(key));
      });
      res.on("error", () => {});
      res.on("close", () => !stopped && link?.port === port && setTimeout(() => link?.port === port && listen(link), 250));
    });
    req.on("error", () => {});
    req.end();
  }

  const checked = new Map(); // the files of earlier packs
  /** `packSources`: { home, agent, seat } — scanned here, where the secrets are; the files go along with the run. */
  async function submit({ jobId, attempt, params, login, packSources, server }) {
    const blobs = {};
    let pack;
    let skipped;
    if (packSources) {
      const collect = { tx: (fn) => fn(), putBlob: (sha, data) => (blobs[sha] = data.toString("base64")) };
      await machine.ready();
      ({ pack, skipped } = await buildPack({ ...packSources, store: collect, scanner, checked, log, secretValues: machine.values }));
    }
    return call("POST", "/runs", { jobId, attempt, params: pack ? { ...params, pack } : params, blobs, login, ...(skipped?.length ? { skipped } : {}), ...(server ? { server } : {}) });
  }

  /** `/worker/v1…` from outside, passed through unread; the caller's address is added for the rate limits. */
  const forwarded = (req, secret) => ({ ...req.headers, [LINK_HEADER]: secret, "x-forwarded-for": [req.headers["x-forwarded-for"], req.socket.remoteAddress].filter(Boolean).join(", ") });
  function pipeHttp(req, res) {
    if (!link) return void res.writeHead(503).end();
    const out = request({ host: "127.0.0.1", port: link.port, method: req.method, path: req.url, headers: forwarded(req, link.secret) }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    out.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(503).end()));
    res.on("close", () => out.destroy());
    req.pipe(out);
  }
  function pipeUpgrade(req, socket, head) {
    socket.on("error", () => socket.destroy());
    if (!link) return void socket.destroy();
    const to = connect(link.port, "127.0.0.1", () => {
      const headers = Object.entries(forwarded(req, link.secret)).map(([k, v]) => `${k}: ${v}`);
      to.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
      if (head.length) to.write(head);
      socket.pipe(to).pipe(socket);
    });
    to.on("error", () => socket.destroy());
    to.on("close", () => socket.destroy());
    socket.on("close", () => to.destroy());
  }

  /** May this request of the server's API through without the box token? Only the process's token, only the allowlisted routes. */
  function authorizes(req) {
    const given = Buffer.from(req.headers.authorization ?? "");
    const want = Buffer.from(`Bearer ${toolToken}`);
    const path = req.url.split("?")[0];
    return given.length === want.length && timingSafeEqual(given, want) && routeOf(path, req.method) !== null;
  }

  start();
  return {
    ready: () => up().then(() => {}),
    /** `key` = `<jobId>:<attempt>` in every call below. → { ready }: at once; not ready means a build is on its way. */
    prepare: (source) => call("POST", "/prepare", source),
    /** → { machines: running or being made, spentUsd: what today can come to, with one more machine: the project's, or the cheapest }. */
    capacity: (projectId, server) => {
      const query = new URLSearchParams({ ...(projectId ? { projectId } : {}), ...(server ? { server: server.id, address: server.address, ...(server.route ? { route: "1" } : {}) } : {}) }).toString();
      return call("GET", query ? `/capacity?${query}` : "/capacity");
    },
    /** Who has a workspace of the job → "freestyle", a server's id, or null. */
    holder: async (jobId) => (await call("GET", `/holder?jobId=${encodeURIComponent(jobId)}`)).holder,
    /** With servers of the user's own: → { <serverId>: { running, unsaved, copies, lostAt } } (`ownPlugin.mjs`). */
    ownServers: async () => (await call("GET", "/own-servers")).servers,
    /** Every server the box lists now: what the coordinator keeps of any other is dropped. */
    ownListed: (ids) => call("POST", "/own-servers/listed", { ids }),
    /** → { ok, key, fresh } or { ok: false, code, error }. Again with the same key: the same answer. */
    submit,
    stop: (key) => call("POST", `/runs/${encodeURIComponent(key)}/stop`),
    pause: (key) => call("POST", `/runs/${encodeURIComponent(key)}/pause`),
    /** The task runs on the box instead: stopped, no result, session no longer answered, machine deleted. Any key, any time, again. */
    abandon: (key) => call("POST", `/runs/${encodeURIComponent(key)}/abandon`),
    /** The run's branch was merged or dropped: → { ok, note? } (a note: its machine is kept all the same). */
    remove: (key) => call("POST", `/runs/${encodeURIComponent(key)}/remove`),
    /** A new worker beside the server → { workerId, code }, the code it enrols with. */
    addLocalWorker: () => call("POST", "/workers/local"),
    /** That worker is switched off for good: its credential ends. */
    localWorkerGone: (workerId) => call("POST", `/workers/${encodeURIComponent(workerId)}/gone`),
    /** → { state }: "online", "idle", "unreachable", "revoked"…, null: no such worker. */
    localWorkerState: (workerId) => call("GET", `/workers/${encodeURIComponent(workerId)}`),
    /** Takes back a run no worker has yet → { withdrawn }. */
    withdraw: (key) => call("POST", `/runs/${encodeURIComponent(key)}/withdraw`),
    limits: (key, limits) => call("POST", `/runs/${encodeURIComponent(key)}/limits`, limits),
    settings: (settings) => call("POST", "/settings", settings),
    login: (login) => call("POST", "/login", login),
    /** `/engine/*` (unit E): → { port, headers } to send the request to. */
    engine: () => link && { port: link.port, headers: { [LINK_HEADER]: link.secret } },
    pipeHttp,
    pipeUpgrade,
    authorizes,
    /** Ends the process; nothing it holds is lost. */
    async close() {
      stopped = true;
      for (const w of waiters.splice(0)) w.reject(new Error("the coordinator is closed"));
      if (!child || child.exitCode !== null || child.signalCode) return;
      const gone = new Promise((r) => child.once("exit", r));
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
      await gone;
      clearTimeout(kill);
    },
    /** Tests: the running process. */
    child: () => child,
    link: () => link,
  };
}
