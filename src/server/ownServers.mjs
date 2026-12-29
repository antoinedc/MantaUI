// The box's side of the servers the user adds (#486): a server calls the box, never the other way round, so it needs no open port.
//
//   GET  /worker/v1/server/join.sh   the script the Add command runs
//   POST /worker/v1/server/join      a code that works once, for 15 minutes → the server's own credential and what to install
//   POST /worker/v1/server/poll      held up to 25 s: the server's release and readings in, commands `{ id, argv, stdin? }` out
//   POST /worker/v1/server/result    a command's answer
//   GET  /worker/v1/server/release   this box's release, as a tar
//   POST /worker/v1/server/leave     a join that failed on the server: its row goes
//   GET  /worker/v1/server/project/… the file a waiting command names (a project to prepare), for that command's server only
//
// Removal is stored (`removing`): the server's own calls drive it, so it goes on after a restart of the box. Once no task runs or
// starts there the server is told to clean itself; then its row goes.
//
// Only a call from a server proves anything about it. A join is a note on its row, `{ addId, at, first }`, until the server polls with
// the new credential: a `first` one (never called) is not listed, and a note older than JOIN_MS ends.
//
// A command is sent again until its result arrives (the verbs are safe to repeat) and is kept in memory only: it may carry a login.
// Only hashes of codes and credentials are stored. With no server added, nothing here makes a file or a timer. A server whose
// release isn't the box's is told to update.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, readFileSync, rmSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { addressOf } from "../coordinator/workers/gateway.mjs";
import { perMinute } from "../coordinator/workers/limits.mjs";
import { packRelease, releaseId } from "../coordinator/machines/images.mjs";
import { limitError } from "../shared/limits.mjs";
import { statePath } from "../shared/paths.mjs";
import { writeJsonAtomic } from "./jsonStore.mjs";
import { respondSafe500 } from "./safeApiError.mjs";

export const PREFIX = "/worker/v1/server/";
export const CODE_TTL_MS = 15 * 60_000;
/** How long the box waits for a server to finish its setup: a slow download of the release fits. */
const JOIN_MS = 30 * 60_000;
/** After a restart, how long a server may still be on its way back (up to 40 s in a call that hangs, then up to 30 s of waiting). */
const RECONNECT_MS = 90_000;
const HOLD_MS = 25_000;
/** A server heard from within this is reachable. */
const HEARD_MS = 40_000;
const COMMAND_MS = 15 * 60_000;
/** A failed update is tried again, not at once: it downloads and installs. */
const UPDATE_AGAIN_MS = 10 * 60_000;
export const CLEANUP_COMMAND = "sudo /opt/manta-releases/current/node/bin/node /opt/manta-releases/current/app/scripts/worker/server/manta-workspace uninstall";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("base64url");

/** HTTPS, or plain HTTP inside a tailnet (which encrypts): the link carries the model login's access token. */
export function serverAddressOk(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  // (it is pasted into a shell command inside single quotes)
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" || !/^[a-z0-9.:[\]-]+$/i.test(url.host)) return false;
  if (url.protocol === "https:") return true;
  const host = url.hostname;
  const [a, b, ...rest] = host.split(".");
  const tailscaleIp = /^\d+\.\d+\.\d+\.\d+$/.test(host) && rest.length === 2 && a === "100" && Number(b) >= 64 && Number(b) <= 127;
  return url.protocol === "http:" && (host.endsWith(".ts.net") || tailscaleIp);
}

/** Node's published checksum of the Linux x64 archive of `version`. */
async function publishedNodeSum(version, fetchImpl = fetch) {
  const res = await fetchImpl(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`nodejs.org answered ${res.status} for the checksums of ${version}`);
  const line = (await res.text()).split("\n").find((l) => l.endsWith(` node-v${version}-linux-x64.tar.xz`));
  if (!line) throw new Error(`no checksum of node ${version} for linux x64`);
  return line.split(" ")[0];
}

export function createOwnServers({
  releaseRoot,
  boxId,
  file = statePath("own-servers.json"),
  cacheDir = statePath("own-servers-release"),
  nodeVersion = process.versions.node,
  nodeSum = publishedNodeSum,
  release = () => releaseId(releaseRoot),
  pack = packRelease,
  holdMs = HOLD_MS,
  now = Date.now,
  /** Does a task run, or start, on that server? A throw: unknown, and the removal waits for its next call. */
  busy = async () => false,
  /** A call, a join or a removal: what the app shows of a server may have changed. */
  changed = () => {},
  /** A row went: whoever keeps things of that server forgets them. */
  removed = () => {},
  after = (ms, fn) => {
    const timer = setTimeout(fn, ms).unref();
    return () => clearTimeout(timer);
  },
  log = (line) => console.warn(`[own-servers] ${line}`),
}) {
  let data = null;
  const live = new Map(); // serverId → { heardAt, release, readings, wake, updateFailedAt, updating, wallsFailedSince, cleaning }
  const commands = new Map(); // id → { id, serverId, argv, stdin, resolve }
  const failures = perMinute({ max: 5, now });
  let packing = null;
  let startedAt = now(); // when the box listens: `start`
  let unsaved = false; // a call's change could not be stored: the next call saves it

  /** The store, without the notes that have run out. (Not written for that: each read finds the same, and the next save keeps it.) */
  function load() {
    if (!data) {
      try {
        data = JSON.parse(readFileSync(file, "utf8"));
      } catch (e) {
        if (e.code !== "ENOENT") throw new Error(`the list of own servers can't be read (${e.code ?? "not JSON"})`);
        data = { codes: [], servers: [], removed: [] };
      }
    }
    for (const server of data.servers.filter((s) => s.join && now() - s.join.at >= JOIN_MS)) {
      if (server.join.first) drop(server);
      else delete server.join; // a repair: the row and the earlier credential stay
    }
    return data;
  }
  const save = () => writeJsonAtomic(file, JSON.stringify(data), { mode: 0o600 });
  const of = (id) => {
    if (!live.has(id)) live.set(id, {});
    return live.get(id);
  };

  /** → `{ command, expiresAt, addId }`. `address`: where the server reaches this box. */
  async function mintCommand(address) {
    if (!serverAddressOk(address)) throw new Error("a server can reach this box over https, or over plain http only inside a tailnet");
    const base = new URL(address).origin;
    const code = secret();
    const expiresAt = now() + CODE_TTL_MS;
    const addId = randomBytes(8).toString("hex");
    const d = load();
    d.codes = [...d.codes.filter((c) => c.expiresAt > now()), { hash: hash(code), expiresAt, addId, address: base }];
    await save();
    return { command: `curl -fsSL '${base}${PREFIX}join.sh' | sudo bash -s -- '${base}' '${code}'`, expiresAt, addId };
  }

  /** The release's tar and its checksum, packed once per release; earlier ones are deleted. */
  async function packed() {
    const id = await release();
    if (packing?.id !== id) {
      const work = async () => {
        await mkdir(cacheDir, { recursive: true });
        const target = join(cacheDir, `${id}.tgz`);
        await pack(releaseRoot, `${target}.tmp`);
        await rename(`${target}.tmp`, target);
        for (const name of await readdir(cacheDir)) if (name !== `${id}.tgz`) await rm(join(cacheDir, name), { force: true });
        const digest = createHash("sha256");
        for await (const chunk of createReadStream(target)) digest.update(chunk);
        return { id, sha256: digest.digest("hex"), file: target };
      };
      const promise = work();
      packing = { id, promise };
      promise.catch(() => packing?.promise === promise && (packing = null));
    }
    return packing.promise;
  }
  let nodeAsked = null;
  async function install() {
    nodeAsked ??= nodeSum(nodeVersion).catch((e) => {
      nodeAsked = null;
      throw e;
    });
    const [{ id, sha256 }, sum] = await Promise.all([packed(), nodeAsked]);
    // flat: join.sh reads it without a JSON parser
    return { releaseId: id, releaseSha256: sha256, nodeVersion, nodeSha256: sum };
  }

  /**
   * `argv` for `manta-workspace` on that server → its answer (`{ ok, … }`). Rejects when none comes. `file`: a file the server
   * fetches for this command; its standard input (a JSON object) then also says where (`download`) and its `sha256`.
   */
  async function send(serverId, argv, stdin, { timeoutMs = COMMAND_MS, file } = {}) {
    if (!load().servers.some((s) => s.id === serverId)) throw new Error("there is no such server");
    const id = secret();
    if (file) {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(file)) digest.update(chunk);
      stdin = JSON.stringify({ ...JSON.parse(stdin), download: id, sha256: digest.digest("hex") });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        commands.delete(id);
        reject(new Error(`the server did not answer ${argv[0]} in time`));
      }, timeoutMs);
      timer.unref();
      commands.set(id, { id, serverId, argv, file, ...(stdin === undefined ? {} : { stdin }), done: (body) => (clearTimeout(timer), commands.delete(id), resolve(body)), cancel: () => (clearTimeout(timer), commands.delete(id), reject(new Error("the server was removed"))) });
      of(serverId).wake?.();
    });
  }

  /** The row and its access go. */
  function drop(server) {
    data.servers = data.servers.filter((s) => s.id !== server.id);
    // told "removed", not just "unknown", when it calls again
    data.removed.push(server.credentialHash, ...(server.earlierHash ? [server.earlierHash] : []));
    for (const c of [...commands.values()]) if (c.serverId === server.id) c.cancel();
    of(server.id).cancelQuiet?.();
    of(server.id).wake?.();
    live.delete(server.id);
    queueMicrotask(() => (removed(), changed())); // (after the row's going is stored by whoever dropped it)
    if (!data.servers.length) {
      packing = null;
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }
  async function revoke(server) {
    load();
    drop(server);
    await save();
  }

  /** `heard`; `reconnecting`: the box just restarted and the server may still be on its way; or `silent`. */
  function contact(server) {
    const { heardAt } = of(server.id);
    if (heardAt !== undefined) return now() - heardAt <= HEARD_MS ? "heard" : "silent";
    // (one that was silent before, or never called at all, has nothing to come back from)
    return !server.silentSince && !server.join?.first && now() - startedAt < RECONNECT_MS ? "reconnecting" : "silent";
  }
  const silentSince = (server) => server.silentSince ?? of(server.id).heardAt ?? startedAt;

  /** Stores when `server` went silent, unless it calls within `ms` (which cancels this): a restart must not forget it. */
  function watch(server, ms) {
    const state = of(server.id);
    state.cancelQuiet?.();
    state.cancelQuiet = after(ms, () => {
      if (server.silentSince) return;
      server.silentSince = silentSince(server);
      save().catch((e) => log(`${server.id} went silent, and that could not be stored: ${e.message}`));
    });
  }
  function alive(server) {
    of(server.id).heardAt = now();
    watch(server, HEARD_MS + 1);
  }

  /** A real call from `server`, with the credential `held`. Only the newest one finishes a join and ends the one before it. */
  async function called(server, held) {
    alive(server);
    let changed = server.silentSince !== undefined;
    delete server.silentSince;
    if (server.credentialHash === held) {
      changed ||= !!(server.join || server.earlierHash);
      if (server.join) {
        server.addId = server.join.addId;
        server.address = server.join.address;
      }
      delete server.join;
      delete server.earlierHash;
    } else if (server.join?.first) {
      server.join.first = false; // it has called after all
      changed = true;
    }
    if (!changed && !unsaved) return;
    unsaved = false;
    await save().catch((e) => {
      unsaved = true;
      throw e;
    });
  }

  /**
   * In contact: `removing` is stored and that is answered at once; the server is cleaned once nothing runs there (`clean`). Silent:
   * its access ends at once → `cleanupCommand`, which cleans it by hand without this box.
   */
  async function remove(serverId) {
    const server = load().servers.find((s) => s.id === serverId);
    if (!server) return { ok: false, code: "not_found", message: "There is no such server." };
    const state = contact(server);
    if (state === "reconnecting") return { ok: false, code: "reconnecting", message: "Your box just restarted and is waiting for this server. Try again in a minute." };
    if (state === "silent") {
      await revoke(server);
      return { ok: true, cleanupCommand: CLEANUP_COMMAND };
    }
    server.removing = true;
    delete server.cleanFailed;
    await save();
    changed();
    return { ok: true };
  }

  /** The user's number of tasks at once for a server, kept on its row (so it goes with it). */
  async function setMaxTasks(serverId, value) {
    const invalid = limitError("serverTasks", value);
    if (invalid) return { ok: false, code: "invalid", message: invalid };
    const server = load().servers.find((s) => s.id === serverId);
    if (!server) return { ok: false, code: "not_found", message: "There is no such server." };
    const before = server.maxTasks;
    server.maxTasks = value;
    try {
      await save();
    } catch (e) {
      server.maxTasks = before;
      throw e;
    }
    changed();
    return { ok: true };
  }

  /** A server being removed has called: told to clean itself when it has nothing to do, then dropped. A failure is kept for the app. */
  async function clean(server) {
    const state = of(server.id);
    if (state.cleaning) return;
    state.cleaning = true;
    try {
      if (await busy(server.id)) return;
      if (!server.removing || !load().servers.includes(server)) return;
      const answer = await send(server.id, ["uninstall"]).catch((e) => ({ ok: false, error: e.message }));
      if (!load().servers.includes(server)) return; // removed meanwhile, as a silent one
      if (answer.ok) return void (await revoke(server));
      log(`removing ${server.id}: ${answer.error}`);
      delete server.removing;
      server.cleanFailed = true;
      await save();
      changed();
    } finally {
      state.cleaning = false;
    }
  }

  /** Tells `server` to install the box's release `id`. Not waited for: preparing it can fail or be slow, and the poll goes on. */
  function update(server, state, id) {
    if (state.updating || now() - (state.updateFailedAt ?? -Infinity) < UPDATE_AGAIN_MS) return;
    state.updating = true;
    const failed = (why) => {
      state.updateFailedAt = now();
      log(`server ${server.hostname} (${server.id}): the update to ${id} failed: ${why}`);
    };
    install()
      .then((wanted) => send(server.id, ["release"], JSON.stringify(wanted)))
      .then((answer) => (answer.ok ? (state.updateFailedAt = undefined) : failed(answer.error)), (e) => failed(e.message))
      .finally(() => (state.updating = false));
  }

  const reply = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  async function read(req, max) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) return null;
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return body && typeof body === "object" ? body : null;
    } catch {
      return null;
    }
  }

  async function joinServer(req, res) {
    const from = addressOf(req);
    if (failures.full(from)) return reply(res, 429, { error: "Too many failed attempts. Wait a minute." });
    const body = await read(req, 4096);
    const expired = () => {
      failures.add(from);
      reply(res, 403, { error: "This command has expired. Copy a new one from Manta." });
    };
    const codeHash = typeof body?.code === "string" ? hash(body.code) : null;
    const valid = () => load().codes.find((c) => c.hash === codeHash && c.expiresAt > now());
    if (!valid()) return expired();
    // what can fail comes first: the code is still good for another try
    const wanted = await install();
    // the server gave up meanwhile: no row for nobody, and the command still works
    if (res.destroyed) return;
    const d = load();
    const used = valid();
    if (!used) return expired();
    const { address } = used;
    d.codes = d.codes.filter((c) => c.hash !== codeHash);
    // run again on a server of this box: the same row
    // (a repair that failed on the server still holds the earlier credential, which keeps working until the new one is used)
    const held = typeof body.credential === "string" && body.credential ? hash(body.credential) : null;
    const known = held ? d.servers.find((s) => s.credentialHash === held || s.earlierHash === held) : null;
    if (known) known.earlierHash = held;
    const credential = secret();
    const server = known ?? { id: `srv-${randomBytes(8).toString("hex")}`, addedAt: now() };
    // where this server reaches the box: its tasks' workers dial the same. A repair's address is in its note until it is proven
    server.address ??= address;
    Object.assign(server, { hostname: String(body.hostname ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 64) || "server", credentialHash: hash(credential) });
    server.join = { addId: used.addId, address, at: now(), first: known ? !!known.join?.first : true };
    if (!known) d.servers.push(server);
    await save();
    changed();
    reply(res, 200, { serverId: server.id, credential, boxId: boxId(), ...wanted });
  }

  /** → `{ server, held }`: whose credential this request carries, and its hash, or null with the refusal answered. */
  async function authenticate(req, res) {
    const from = addressOf(req);
    if (failures.full(from)) return void reply(res, 429, { error: "too many failed attempts" });
    const token = /^Server ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    const d = load();
    const held = token ? hash(token) : null;
    const server = held ? d.servers.find((s) => s.credentialHash === held || s.earlierHash === held) : null;
    if (server) return { server, held };
    if (held && d.removed.includes(held)) return void reply(res, 410, { error: "removed" });
    failures.add(from);
    reply(res, 401, { error: "not allowed" });
    return null;
  }

  async function poll(req, res, server, held) {
    const body = await read(req, 16_384);
    if (!body || typeof body.release !== "string") return reply(res, 400, { error: "not a poll" });
    const state = of(server.id);
    if (body.check) return reply(res, 200, { commands: [] }); // a setup or a new release proving it can reach the box
    await called(server, held);
    Object.assign(state, { release: body.release, readings: body.readings ?? null });
    if (body.readings?.walls !== false) delete state.wallsFailedSince;
    else state.wallsFailedSince ??= now();
    // (packing and nodejs.org are asked only when this server has to update)
    const wanted = await release();
    if (body.release !== wanted) update(server, state, wanted);
    else delete state.updateFailedAt; // (a repair brought it up to date)
    changed();
    if (server.removing) clean(server).catch((e) => log(`removing ${server.id}: not yet (${e.message})`));
    const running = new Set(Array.isArray(body.running) ? body.running : []);
    const due = () => [...commands.values()].filter((c) => c.serverId === server.id && !running.has(c.id)).map(({ id, argv, stdin }) => ({ id, argv, ...(stdin === undefined ? {} : { stdin }) }));
    if (!due().length) {
      state.wake?.(); // an older poll of this server is over
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          res.off("close", finish);
          if (state.wake === finish) state.wake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, holdMs);
        state.wake = finish;
        res.once("close", finish);
      });
      if (res.destroyed) return;
      if (!load().servers.includes(server)) return reply(res, 410, { error: "removed" });
      alive(server);
    }
    reply(res, 200, { commands: due() });
  }

  async function result(req, res, server) {
    const body = await read(req, 1048576);
    if (!body || typeof body.id !== "string" || typeof body.body !== "object") return reply(res, 400, { error: "not a result" });
    const command = commands.get(body.id);
    if (command?.serverId === server.id) command.done(body.body ?? { ok: false, error: "no answer" });
    reply(res, 200, { ok: true }); // a result nobody waits for any more is taken all the same, or it would come for ever
  }

  async function route(req, res, name) {
    if (name === "join.sh" && req.method === "GET") {
      const script = readFileSync(join(releaseRoot, "scripts/worker/server/join.sh"), "utf8").replaceAll("@BOX_ID@", boxId());
      res.writeHead(200, { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" });
      return res.end(script);
    }
    if (name === "join" && req.method === "POST") return joinServer(req, res);
    const caller = await authenticate(req, res);
    if (!caller) return;
    const { server, held } = caller;
    if (name === "poll" && req.method === "POST") return poll(req, res, server, held);
    if (name === "result" && req.method === "POST") return result(req, res, server);
    // a join that failed on the server, after it was given its row
    if (name === "leave" && req.method === "POST") return revoke(server).then(() => reply(res, 200, { ok: true }));
    const project = /^project\/([A-Za-z0-9_-]{43})$/.exec(name)?.[1];
    if (project && req.method === "GET") {
      const command = commands.get(project);
      if (command?.serverId !== server.id || !command.file) return reply(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": (await stat(command.file)).size, "cache-control": "no-store" });
      const stream = createReadStream(command.file);
      stream.on("error", () => res.destroy());
      return stream.pipe(res);
    }
    if (name === "release" && req.method === "GET") {
      const { file: tar } = await packed();
      res.writeHead(200, { "content-type": "application/gzip", "content-length": (await stat(tar)).size, "cache-control": "no-store" });
      const stream = createReadStream(tar);
      stream.on("error", () => res.destroy());
      return stream.pipe(res);
    }
    reply(res, 404, { error: "not found" });
  }

  return {
    /** → false: not ours. Every route has its own check (a code, or the server's credential). */
    handle(req, res, path) {
      if (!path.startsWith(PREFIX)) return false;
      route(req, res, path.slice(PREFIX.length)).catch((e) => {
        if (res.headersSent) return res.destroy();
        respondSafe500(res, "own-servers", "Manta could not do this. Try again.", e);
      });
      return true;
    },
    /** The box listens: the servers it knows have RECONNECT_MS to come back. With none, nothing is made and no timer runs. */
    start() {
      startedAt = now();
      try {
        for (const server of load().servers) if (!server.join?.first && !server.silentSince) watch(server, RECONNECT_MS);
      } catch (e) {
        log(e.message); // every later read says it again, to whoever asks
      }
    },
    mintCommand,
    send,
    /** The server is one heard from just now. */
    reachable: (serverId) => now() - (live.get(serverId)?.heardAt ?? -Infinity) <= HEARD_MS,
    remove,
    setMaxTasks,
    /** Ends the held polls (a restart must not wait for them). */
    wakeAll: () => live.forEach((state) => state.wake?.()),
    /** Every row's id, those that never called among them. Throws when the list can't be read: that is not "all removed". */
    ids: () => load().servers.map((s) => s.id),
    /** The servers that have called. `addId`: of the last join that finished. `silentSince` is for showing only. */
    list: () =>
      load()
        .servers.filter((s) => !s.join?.first)
        .map((s) => {
          const state = contact(s);
          return { id: s.id, hostname: s.hostname, addedAt: s.addedAt, address: s.address ?? null, addId: s.addId ?? null, contact: state, silentSince: state === "silent" ? silentSince(s) : null, removing: !!s.removing, cleanFailed: !!s.cleanFailed, maxTasks: s.maxTasks ?? null, ...pick(live.get(s.id)) };
        }),
    /** The joins under way: the server has not yet called with what this join gave it. */
    adding: () => load().servers.filter((s) => s.join).map((s) => ({ addId: s.join.addId, name: s.hostname, again: !s.join.first })),
  };
}

const pick = (state) => ({ heardAt: state?.heardAt ?? null, release: state?.release ?? null, readings: state?.readings ?? null, updating: !!state?.updating, updateFailed: state?.updateFailedAt !== undefined, wallsFailedSince: state?.wallsFailedSince });
