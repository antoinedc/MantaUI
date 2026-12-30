// The process's half of the link: what the server may ask (runs, settings, logins, the engine answers, the worker endpoint piped through)
// and the one event stream it opens. Results and usage are sent again until the server says it took them; everything else is live only.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { BadInput } from "../../shared/workerProtocol/frames.mjs";
import { createUlid } from "../../shared/workerProtocol/ids.mjs";
import { initialRun } from "../../shared/workerProtocol/runReducer.mjs";
import { LINK_HEADER, MAX_SUBMIT_BYTES, readJson } from "./common.mjs";
import { notSentNote } from "../workers/commands.mjs";

const RESEND_MS = 5000;
const FORGE_WAIT_MS = 90_000;
const SESSION_WAIT_MS = 10_000;
const digest = (s) => createHash("sha256").update(String(s ?? "")).digest();
/** A run for the worker beside the server: it takes a folder that is there, and no machine is ever made for it. */
export const forFolder = (params) => params?.workdir?.source === "local";

export function createLinkServer({ secret, store, core: coreOf, gateway: gatewayOf, plugin: pluginOf = () => ({}), skills = null, pathFirst = null, log }) {
  let stream = null;
  let seq = 0;
  const waiting = new Map(); // result key → { row, resolve }
  const asks = new Map(); // id → { resolve, reject }: what only the server can answer

  /** Its task runs on the box: the server hears nothing more of it. */
  const abandoned = (key) => Boolean(key && pluginOf().abandoned?.(key));
  function emit(type, body) {
    if (!stream || abandoned(body.key)) return false;
    // readline, which reads this on the other end, also ends a line at U+2028 and U+2029; JSON leaves both as they are
    const line = JSON.stringify({ seq: ++seq, type, ...body }).replace(/[\u2028\u2029]/g, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"));
    stream.write(`${line}\n`);
    return true;
  }
  function resend() {
    if (!stream) return;
    for (const [key, w] of waiting) emit("result", { id: `result:${key}`, key, result: w.row });
    for (const u of store.usageOwed()) emit("usage", { id: `usage:${u.id}`, usage: u });
    tellNews();
  }
  /** What a fetch of an ended task's work found, sent again until the server takes it. */
  function tellNews() {
    for (const news of pluginOf().news?.() ?? []) emit("rescued", { id: `rescued:${news.key}`, key: news.key, news });
  }
  let told = 0; // the newest usage row sent on this stream
  function usage() {
    if (!stream) return;
    for (const u of store.usageOwed()) if (u.id > told) emit("usage", { id: `usage:${(told = u.id)}`, usage: u });
  }
  const timer = setInterval(resend, RESEND_MS);
  timer.unref();

  /** → resolves once the server has taken it: the core marks it delivered only then. */
  const result = (row) =>
    new Promise((resolve) => {
      if (abandoned(row.key)) return resolve();
      waiting.set(row.key, { row, resolve });
      emit("result", { id: `result:${row.key}`, key: row.key, result: row });
    });

  const ask = (type, body, waitMs) =>
    new Promise((resolve, reject) => {
      const id = `${type}:${++seq}`;
      const give = setTimeout(() => (asks.delete(id), reject(new Error(`the server didn't answer the ${type}`))), waitMs);
      give.unref();
      asks.set(id, { resolve: (v) => (clearTimeout(give), resolve(v)), reject: (e) => (clearTimeout(give), reject(e)) });
      if (!emit(type, { id, ...body })) asks.get(id).reject(new Error("the server isn't listening"));
    });
  /** Ask the server to fetch the forge with the owner's login. → { repo, branch } */
  const fetchForge = (directory) => ask("forge-fetch", { directory }, FORGE_WAIT_MS);
  /** A command for one of the user's own servers (`ownPlugin.mjs`): the server's process holds the way to it. → the verb's answer */
  const serverCommand = async (body) => (await ask("server", body, body.timeoutMs + 5000)).answer;
  /**
   * The secret files a run's machine gets, from the server at this moment and kept nowhere here: without a `name` the shared
   * ones, with one that secret. → [{ path, value }] (`name`, not `key`: `emit` reads `key` as a run's)
   */
  const runSecrets = async (body) => (await ask("secrets", body, SESSION_WAIT_MS)).files;
  /** Is this a session of the box's own engine? → boolean */
  const boxSession = async (sessionId) => (await ask("session-check", { sessionId }, SESSION_WAIT_MS)).box;

  function ack(ids) {
    for (const id of ids) {
      const [kind, ...rest] = String(id).split(":");
      const name = rest.join(":");
      if (kind === "usage") store.tx(() => store.takeUsage(Number(name)));
      else if (kind === "rescued") pluginOf().told?.(name);
      else if (kind === "result") {
        waiting.get(name)?.resolve();
        waiting.delete(name);
      }
    }
  }

  /** The worker beside the server: a new one at each switch-on, with the code it enrols with. */
  const ulid = createUlid({ now: Date.now });
  function addLocalWorker() {
    const workerId = `local-${ulid()}`;
    coreOf().addWorker({ id: workerId, kind: "local" });
    return { workerId, code: gatewayOf().mintEnrol({ workerId }).code };
  }

  /** A queued run goes to that worker now: it asks by itself only when it connects and when a task of its ends. */
  function offerToFolderWorker(key) {
    const up = store.workers().findLast((w) => w.link.kind === "local" && ["online", "idle"].includes(coreOf().linkState(w.id)));
    if (up) coreOf().offer(key, up.id);
  }

  /**
   * The server takes a run back: only while no worker has it, looked at and ended in one step. A key that never arrived is closed, so
   * it can't start later. → { withdrawn }
   */
  function withdraw(key) {
    const row = store.getRun(key);
    if (!row) {
      const at = key.lastIndexOf(":");
      const run = { ...initialRun({ jobId: key.slice(0, at), attempt: Number(key.slice(at + 1)) }), status: "terminal" };
      store.tx(() => store.putRun({ key, run, params: {}, convId: null, workerId: null, startedAt: null, withdrawn: true }));
      return { withdrawn: true };
    }
    // asked again (the server was cut off before it wrote the answer down): the same answer. A run that was given up is no worker's
    if (!["queued", "waking", "offered"].includes(row.run.status)) return { withdrawn: Boolean(row.withdrawn || row.abandoned) };
    store.tx(() => store.putRun({ ...row, withdrawn: true }));
    coreOf().command(key, "stop");
    return { withdrawn: true };
  }

  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  async function submit(req, res) {
    const { jobId, attempt, params: asked, blobs = {}, login, server, skipped = [] } = await readJson(req, MAX_SUBMIT_BYTES);
    const here = forFolder(asked);
    const refused = here ? null : pluginOf().admit?.({ jobId, attempt, params: asked, server });
    if (refused) return send(res, 200, { ok: false, ...refused });
    let params = asked;
    let left = [];
    if (!here && skills) {
      try {
        const from = Date.now();
        const own = await skills.current();
        log("info", `run ${jobId}:${attempt}: skills ready in ${Date.now() - from} ms`);
        params = { ...asked, skills: own.commit };
        left = own.left;
      } catch (e) {
        log("error", `run ${jobId}:${attempt}: its skills can't be prepared: ${e.message}`);
        return send(res, 200, { ok: false, code: "skills", error: e.message });
      }
    }
    if (!here && pathFirst) params = { ...params, pathFirst };
    const notSent = notSentNote([...skipped, ...left]);
    try {
      store.tx(() => {
        for (const [sha, data] of Object.entries(blobs)) store.putBlob(sha, Buffer.from(data, "base64"));
      });
      const key = coreOf().submit({ jobId, attempt, params });
      // told with the result
      if (notSent) store.tx(() => store.putRun({ ...store.getRun(key), notSent }));
      if (here) offerToFolderWorker(key);
      const more = here ? {} : await pluginOf().submitted?.(key, login);
      send(res, 200, { ok: true, key, ...more });
    } catch (e) {
      if (!(e instanceof BadInput)) throw e;
      send(res, 200, { ok: false, code: e.code, error: e.message });
    }
  }

  /** A route only a plugin can answer. */
  const ofPlugin = (name, answer) => async (req, res) => {
    const plugin = pluginOf();
    if (!plugin[name]) return send(res, 404, { error: `nothing here does ${name}` });
    send(res, 200, await answer(plugin, req));
  };

  const routes = {
    "POST /runs": submit,
    "POST /workers/local": async (req, res) => send(res, 200, addLocalWorker()),
    "POST /prepare": ofPlugin("prepare", async (plugin, req) => plugin.prepare(await readJson(req))),
    "GET /capacity": ofPlugin("capacity", (plugin, req) => {
      const query = new URL(req.url, "http://x").searchParams;
      const server = query.has("server") ? { id: query.get("server"), address: query.get("address"), ...(query.has("route") ? { route: true } : {}) } : undefined;
      return plugin.capacity(query.get("projectId") ?? undefined, server);
    }),
    "GET /holder": ofPlugin("holder", (plugin, req) => ({ holder: plugin.holder(new URL(req.url, "http://x").searchParams.get("jobId")) })),
    "GET /own-servers": ofPlugin("servers", (plugin) => ({ servers: plugin.servers() })),
    "POST /own-servers/listed": ofPlugin("listed", async (plugin, req) => (plugin.listed((await readJson(req)).ids), { ok: true })),
    "POST /settings": async (req, res) => (await pluginOf().settings?.(await readJson(req)), send(res, 200, { ok: true })),
    // a login nobody applied must not look applied: the server's call fails
    "POST /login": async (req, res) => {
      const plugin = pluginOf();
      if (!plugin.login) return send(res, 404, { error: "nothing here takes a login" });
      if ((await plugin.login(await readJson(req))) === false) return send(res, 404, { error: "no running machine for that task" });
      send(res, 200, { ok: true });
    },
    "POST /events/ack": async (req, res) => (ack((await readJson(req)).ids ?? []), send(res, 200, { ok: true })),
    "POST /answered": async (req, res) => {
      const { id, ok, error, ...value } = await readJson(req);
      const w = asks.get(id);
      asks.delete(id);
      if (w) ok ? w.resolve(value) : w.reject(new Error(String(error)));
      send(res, 200, { ok: true });
    },
    "GET /events": (req, res) => {
      stream?.end();
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      stream = res;
      seq = Math.max(seq, Number(new URL(req.url, "http://x").searchParams.get("after")) || 0);
      told = 0;
      res.on("close", () => stream === res && (stream = null));
      for (const [key, w] of waiting) emit("result", { id: `result:${key}`, key, result: w.row });
      usage();
      tellNews();
    },
  };

  const allowed = (req) => timingSafeEqual(digest(req.headers[LINK_HEADER]), digest(secret));

  async function handle(req, res) {
    if (!allowed(req)) return send(res, 401, { error: "unauthorized" });
    delete req.headers[LINK_HEADER];
    const { pathname } = new URL(req.url, "http://x");
    if (await gatewayOf().handleHttp(req, res, pathname)) return;
    const state = /^\/workers\/(local-[0-9A-Z]+)$/i.exec(pathname);
    if (state && req.method === "GET") return send(res, 200, { state: coreOf().linkState(state[1]) ?? null });
    const gone = /^\/workers\/(local-[0-9A-Z]+)\/gone$/i.exec(pathname);
    if (gone && req.method === "POST") {
      if (store.getWorker(gone[1])) coreOf().worker(gone[1], "gone", { reason: "switched off" });
      // its tasks are today's path's now: a run still waiting for a worker must not reach the next one
      for (const r of store.liveRuns()) if (r.run.status === "queued" && forFolder(r.params)) withdraw(r.key);
      return send(res, 200, { ok: true });
    }
    const run = /^\/runs\/([^/]+)\/(stop|pause|limits|remove|abandon|withdraw)$/.exec(pathname);
    if (run && req.method === "POST") {
      const key = decodeURIComponent(run[1]);
      if (run[2] === "withdraw") return send(res, 200, withdraw(key));
      if (run[2] === "abandon") {
        if (!pluginOf().abandon) return send(res, 404, { error: "nothing here does abandon" });
        const done = await pluginOf().abandon(key);
        // a result that was on its way is not sent again
        waiting.get(key)?.resolve();
        waiting.delete(key);
        return send(res, 200, done);
      }
      if (run[2] === "remove" && pluginOf().remove) return send(res, 200, { ok: true, ...(await pluginOf().remove(key)) });
      if (run[2] === "remove") return send(res, 404, { error: "nothing here removes machines" });
      if (run[2] === "limits") {
        const next = await readJson(req);
        const gone = { ok: false, error: "its machine can't be reached, or the run is over" };
        if (!coreOf().takesLimits(key)) return send(res, 200, gone);
        // the machine's own time cap first: the daily limit may refuse it, and then nothing has changed
        try {
          await pluginOf().limits?.(key, next);
        } catch (e) {
          log("warn", `run ${key}: its machine did not take the new limits: ${e.message}`);
          return send(res, 200, { ok: false, error: e.message });
        }
        return send(res, 200, coreOf().limits(key, next) ? { ok: true } : gone);
      }
      coreOf().command(key, run[2]);
      return send(res, 200, { ok: true });
    }
    if (pathname.startsWith("/engine/") && pluginOf().engine) return pluginOf().engine(req, res);
    const route = routes[`${req.method} ${pathname}`];
    if (route) return route(req, res);
    send(res, 404, { error: "not found" });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log("error", `link ${req.method} ${req.url?.split("?")[0]}: ${e?.message ?? e}`);
      if (res.headersSent) res.destroy();
      else send(res, 500, { error: "the coordinator could not do that" });
    });
  });
  server.requestTimeout = 0; // the event stream and a slow upload stay open; the endpoint has its own deadlines
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (!allowed(req)) return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    delete req.headers[LINK_HEADER];
    if (!gatewayOf().handleUpgrade(req, socket, head)) socket.destroy();
  });

  return { server, emit, usage, result, fetchForge, boxSession, serverCommand, runSecrets };
}
