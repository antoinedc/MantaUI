// The server's end of every worker: the only door that faces the internet without the box token.
//
//   POST /worker/v1/enroll          a code that works once, for 10 minutes → the machine's own credential (only hashes are kept)
//   GET  /worker/v1  (WebSocket)    the link: frames are checked, rate limited and handed to the coordinator core one at a time
//   …/runs/:jobId/:attempt/…        base.bundle, work.bundle, kept.bundle, skills.bundle, pack files: only for the run this credential holds now
//
// Nothing here is started by importing it, and nothing is stored before a machine enrols. The unit that wires it gives the core
// `transmit` and `close` from the returned object and calls `core.restore()` and, every second, `core.tick()`.
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished, pipeline } from "node:stream/promises";
import { WebSocketServer } from "ws";
import { loadPages } from "../../server/servePage.mjs";
import { outboxRoot } from "../../shared/paths.mjs";
import { BRANCH_DIFFERS_HEADER, CLOSE, HEAD_HEADER, HTTP, MAX_FRAME_BYTES, REFS_HEADER, SUBPROTOCOL } from "../../shared/workerProtocol/constants.mjs";
import { encode } from "../../shared/workerProtocol/frames.mjs";
import { formatRefs } from "../../shared/workerProtocol/refs.mjs";
import { runKey } from "../../shared/workerProtocol/coordinatorCore.mjs";
import { BundleError, MAX_BUNDLE_BYTES, createBundles } from "./bundles.mjs";
import { createEngineLogs } from "./engineLogs.mjs";
import { FileError, MAX_FILE_BYTES, createRunFiles } from "./files.mjs";
import { guardFrame } from "./frameGuard.mjs";
import { ATTEMPT_BYTES, FRAME_LIMITS, createPump, perMinute } from "./limits.mjs";

export const ENROL_TTL_MS = 10 * 60_000;
export const GATEWAY_LIMITS = Object.freeze({
  ...FRAME_LIMITS,
  failuresPerMinute: 5,
  connectsPerMinute: 30,
  requestsPerMinute: 1200, // a pack is one request per file, up to 500, and a machine may have to start over
  /** Per attempt, kept in the store (tool calls: tools.mjs): frames and uploads, questions, subagents. Over one: revoked. */
  attemptBytes: ATTEMPT_BYTES,
  /** Of them, left for the frames: a saved state that would reach into it is refused (429) before it costs the credential. */
  keptReserveBytes: 16 * 1048576,
  attemptAsks: 64,
  attemptChildren: 200,
  sendBufferBytes: 16 * 1048576,
  heldEvents: 32, // per link: events that name a subagent which has yet to be accepted
  uploadMs: 10 * 60_000,
});

const PREFIX = HTTP.link;
/** An OpenCode session id. It names folders on the box, so a machine's own word is held to it. */
const SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const RUN_PATH = /^\/worker\/v1\/runs\/([A-Za-z0-9_.-]{1,128})\/([1-9][0-9]{0,8})\/(base\.bundle|latest\.bundle|work\.bundle|kept\.bundle|skills\.bundle|engine\.log\.gz|secrets|(pack|attachments|files)\/([0-9a-f]{64}))$/;
const hash = (s) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const reply = (res, status, body, headers = {}) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(body === undefined ? "" : JSON.stringify(body));
};

/** Has the box a mailbox folder or a hosted page under this session id already? The folder counts in any case: some disks ignore it. */
async function hasBoxFiles(sessionId) {
  const folders = await readdir(outboxRoot()).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  return folders.some((name) => name.toLowerCase() === sessionId.toLowerCase()) || loadPages().some((p) => p.sessionID === sessionId);
}

/** The caller's address. Behind the box's own proxy (loopback) it is the last one the proxy appended. */
export function addressOf(req) {
  const socket = req.socket?.remoteAddress ?? "";
  const forwarded = req.headers["x-forwarded-for"];
  const loopback = /^(::1|127\.|::ffff:127\.)/.test(socket);
  return loopback && typeof forwarded === "string" ? forwarded.split(",").at(-1).trim() : socket;
}

const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Loopback, or a tailnet's own range (which encrypts). */
const PRIVATE_HOP = /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+|(::ffff:)?100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|fd7a:115c:a1e0:[0-9a-f:]+)$/i;

/** Did the request travel encrypted? Over HTTPS to the box's proxy, or without leaving this computer and the tailnet. */
export function encrypted(req) {
  if (req.headers["x-forwarded-proto"] === "https" || req.socket?.encrypted) return true;
  const hops = String(req.headers["x-forwarded-for"] ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return [...hops, req.socket?.remoteAddress ?? ""].every((h) => PRIVATE_HOP.test(h));
}

/**
 * `host.repoDir(run)` → the run's repository on the box; `host.fetchForge(dir)` → { repo, branch }: the server's own fetch of the forge
 * into its copy of the project; `host.secrets({ runKey, sessionId, projectId, name })` → the run's secret files, asked of the server
 * each time and kept nowhere; `host.boxSession(sessionId)` → is it a session of the box's own engine (rejects when it can't say); `host.enrolled(workerId)` (optional): that worker has just enrolled; `host.fatal(error)`: the core could not write, the process must end.
 */
export function createWorkerGateway({ core, store, host, limits = GATEWAY_LIMITS, now = Date.now, log = (level, msg) => console[level === "info" ? "log" : level](`[workers] ${msg}`), bundles = createBundles({ store, repoDir: (run) => host.repoDir(run), fetchForge: (dir) => host.fetchForge(dir), log }), logs = createEngineLogs({ store, log, now }), files = createRunFiles() }) {
  const fatal = host.fatal ?? ((e) => queueMicrotask(() => { throw e; }));
  const failures = perMinute({ max: limits.failuresPerMinute, now });
  const connects = perMinute({ max: limits.connectsPerMinute, now });
  const requests = perMinute({ max: limits.requestsPerMinute, now });
  const pump = createPump({ limits, now });
  const links = new Map(); // workerId → the one live link
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false, handleProtocols: (offered) => (offered.has(SUBPROTOCOL) ? SUBPROTOCOL : false) });

  /** → { workerId } or { status } for the refusal. */
  function authenticate(req) {
    const from = addressOf(req);
    if (failures.full(from)) return { status: 429 };
    const token = /^Worker ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    const workerId = token ? store.workerByCredential(hash(token)) : null;
    if (!workerId || core.linkState(workerId) === "revoked") {
      failures.add(from);
      return { status: 401 };
    }
    return { workerId };
  }

  function revoke(workerId, why) {
    log("error", `worker ${workerId}: ${why}; its credential is revoked`);
    core.worker(workerId, "revoke", { reason: why });
  }

  // ---- the link ----
  function closeSocket(link, code, reason) {
    link.source.remove();
    if (link.paused) link.ws.resume(); // a paused socket never reads the closing handshake
    link.ws.close(code, String(reason).slice(0, 100));
    setTimeout(() => link.ws.terminate(), 2000).unref();
  }

  /** The core's `close`. */
  function close(workerId, code, reason) {
    const link = links.get(workerId);
    if (!link) return;
    links.delete(workerId);
    closeSocket(link, code, reason);
  }

  /** The core's `transmit`. */
  function transmit(workerId, frame) {
    const link = links.get(workerId);
    if (!link || link.ws.readyState !== link.ws.OPEN) return;
    let text;
    try {
      text = encode(frame);
    } catch (e) {
      return log("error", `worker ${workerId}: a ${frame.type} could not be sent: ${e.message}`);
    }
    link.ws.send(text);
    if (link.ws.bufferedAmount > limits.sendBufferBytes) {
      log("warn", `worker ${workerId}: it does not read what it is sent; the link is dropped`);
      link.ws.terminate();
    }
  }

  /** Would this frame take its attempt over a quota? → why. `batch`: what the frames before it in this turn add. */
  function overQuota(key, batch, { type, body }, bytes) {
    store.spend(key, bytes);
    batch.quota ??= store.quota(key);
    if ((batch.quota.bytes += bytes) > limits.attemptBytes) return "it sent more than a task can";
    if (type === "conv.ask" && !store.hasAsk(body.convId, body.askId) && ++batch.quota.asks > limits.attemptAsks) return "it asked more questions than a task can";
    if (type === "conv.child" && !store.getConv(body.convId) && ++batch.quota.children > limits.attemptChildren) return "it started more subagents than a task can";
    return null;
  }

  // ---- the sessions a machine may name ----
  const warned = new Set(); // runs already told of in the log
  function dropped(workerId, type, sessionId) {
    // the machine's own value: turning an object into a string can throw
    const shown = typeof sessionId === "string" ? JSON.stringify(sessionId.slice(0, 80)) : sessionId === undefined ? "none" : `not a string (${typeof sessionId})`;
    const run = store.attemptOf(workerId) ?? workerId;
    if (warned.has(run)) return;
    warned.add(run);
    log("warn", `worker ${workerId}: a ${type} naming a session that is not its task's, dropped (logged once per task): ${shown}`);
  }

  /**
   * An event and a question carry session ids of the machine's own writing, and the server takes what they name for the task's: only its
   * conversation and its accepted subagents may be named. → null, or { sessionId, early }: `early`, an event that only points at a
   * subagent nobody has yet — the engine says that before the machine has announced it.
   */
  function stranger(workerId, { type, body }) {
    const row = store.getConv(body.convId);
    if (!row?.conv.holders.includes(workerId)) return null; // unknown, or someone else's: the core answers that
    const d = type === "conv.ask" ? body.body : body.event.data;
    // where this kind of frame says whose it is: it must, since readers further on each look somewhere else when it doesn't
    const kind = type === "conv.event" ? body.event.type : null;
    const carried = kind === "form.created" ? d?.form?.sessionID : typeof kind === "string" && kind.startsWith("shell.") ? d?.info?.metadata?.sessionID : d?.sessionID;
    if (typeof carried !== "string") return { sessionId: carried, early: false };
    // every other place the server reads a session from
    const named = [d?.sessionID, d?.form?.sessionID, d?.info?.metadata?.sessionID, d?.parentID, d?.info?.parentID].filter((id) => id !== undefined && id !== null);
    const subs = type === "conv.event" ? [d?.metadata?.sessionID, d?.metadata?.sessionId].filter((id) => id !== undefined) : []; // a tool's subagent
    const own = row.conv.open.sessionId;
    if ([...named, ...subs].every((id) => id === own)) return null;
    const root = body.convId.split("/")[0];
    const outside = (id) => typeof id !== "string" || !store.convIdsOfSession(id).some((c) => c === root || c.startsWith(`${root}/`));
    const at = named.findIndex(outside);
    if (at >= 0) return { sessionId: named[at], early: false };
    const sub = subs.findIndex(outside);
    if (sub < 0) return null;
    const sessionId = subs[sub];
    return { sessionId, early: typeof sessionId === "string" && SESSION_ID.test(sessionId) && store.convIdsOfSession(sessionId).length === 0 };
  }

  // ---- subagents ----
  /** A new subagent whose session can't be its own: a path, or another conversation's. */
  const notItsOwn = ({ convId, sessionId }) => !SESSION_ID.test(sessionId) || store.convIdsOfSession(sessionId).some((id) => id !== convId);

  /** Is a new subagent's session the box's: known to its engine (only the server knows), or with files here? The link waits for the answer, then goes on with `rest`, the subagent first. */
  function askBox(link, sessionId, rest) {
    link.held = rest;
    link.ws.pause();
    const current = () => links.get(link.workerId) === link;
    host.boxSession(sessionId).then(async (known) => known || hasBoxFiles(sessionId)).then(
      (isBox) => {
        if (!current()) return;
        link.asked = { sessionId, isBox };
        const held = link.held;
        link.held = null;
        handle(link, held);
        if (!link.held && !link.paused) link.ws.resume();
      },
      (e) => {
        log("warn", `worker ${link.workerId}: a subagent's session could not be checked (${e?.message ?? e}); it comes again`);
        if (current()) close(link.workerId, 1011, "try again");
      },
    );
  }

  /** A result says a state is saved only when it is the one this box wrote for that run; any other claim is dropped. */
  function heldAsSaved({ jobId, attempt, git }) {
    if (git.kept && git.kept.sha !== store.getDelivered(`kept:${runKey({ jobId, attempt })}`)) delete git.kept;
  }

  /** A workspace that already held the saved state its run starts with was given nothing to apply: it is there, whatever the worker. */
  function thereAlready({ jobId, attempt, endCode, git }) {
    if (["prepare-failed", "launch-failed", "cancelled-before-start"].includes(endCode)) return;
    if (git.branch && !git.restored && store.getRun(runKey({ jobId, attempt }))?.keptThere) git.restored = "there";
  }

  /**
   * An older worker reports a folder it never opened (no branch) as empty. In a reused workspace (`fresh: false`) it may hold an earlier
   * round's work, so nobody is taken to have looked.
   */
  function unopenedIsUnknown({ jobId, attempt, endCode, git }) {
    if (git.branch || git.halfRestored || endCode === "cancelled-before-start") return;
    if (store.getRun(runKey({ jobId, attempt }))?.fresh === false) delete git.uncommitted;
  }

  /** What a link had queued: the sound frames go to the core together, in their order, to be stored in one transaction. */
  function handle(link, texts) {
    if (link.held) return void link.held.push(...texts);
    const { workerId, conn } = link;
    const key = store.attemptOf(workerId);
    const batch = {};
    let good = [];
    const hand = () => {
      if (good.length) core.onFrames(conn, good);
      good = [];
    };
    try {
      for (const [i, text] of texts.entries()) {
        const g = guardFrame(text);
        const hello = g.frame?.type === "hello";
        const refuse = g.refuse ?? (hello && link.said ? "a second hello" : null);
        if (refuse) {
          hand();
          return core.bad(conn, refuse); // closes the link, or revokes a worker that would send it for ever
        }
        link.said ||= hello;
        let child = g.frame?.type === "conv.child" ? g.frame.body : null;
        if (child) hand(); // what came before it says which sessions are taken
        if (child && store.getConv(child.convId)) child = null; // already taken
        if (child && !notItsOwn(child) && link.asked?.sessionId !== child.sessionId) return askBox(link, child.sessionId, texts.slice(i));
        const over = key && overQuota(key, batch, g.frame, Buffer.byteLength(text));
        if (over) {
          hand();
          return revoke(workerId, over);
        }
        const type = g.frame.type;
        if (type === "job.result") {
          heldAsSaved(g.frame.body);
          unopenedIsUnknown(g.frame.body);
          thereAlready(g.frame.body);
        }
        const foreign = (type === "conv.event" || type === "conv.ask") && stranger(workerId, g.frame);
        if (foreign && type === "conv.event") {
          if (foreign.early) link.early.push({ frame: g.frame, sessionId: foreign.sessionId });
          else dropped(workerId, type, foreign.sessionId);
          if (link.early.length > limits.heldEvents) dropped(workerId, type, link.early.shift().sessionId);
          continue;
        }
        const refused = child && (notItsOwn(child) || link.asked.isBox);
        if (refused) log("error", `worker ${workerId}: a subagent with a session that is not its own, refused: ${JSON.stringify(child.sessionId.slice(0, 80))}`);
        // counted like a frame of an unknown type: acknowledged, never stored
        if (foreign) dropped(workerId, type, foreign.sessionId);
        good.push(refused || foreign ? { ...g.frame, type: `${type}.refused` } : g.frame);
        if (type === "conv.child") {
          hand(); // stored before what names it is looked at again
          const { sessionId } = g.frame.body;
          link.early = link.early.filter((held) => {
            if (held.sessionId !== sessionId) return true; // nothing has changed for it
            const still = stranger(workerId, held.frame);
            if (!still) good.push(held.frame);
            else if (!still.early || (refused && still.sessionId === sessionId)) dropped(workerId, held.frame.type, still.sessionId);
            else {
              held.sessionId = still.sessionId; // it waits for another one now
              return true;
            }
            return false;
          });
        }
        if (g.reply) {
          hand(); // the answer carries the acknowledgement of the question with it, so neither is lost without the other
          core.send(workerId, "conv.answer", g.reply);
        }
      }
      hand();
    } catch (e) {
      fatal(e); // the core's memory is ahead of its disk
    }
  }

  function attach(ws, workerId) {
    const previous = links.get(workerId);
    if (previous) {
      links.delete(workerId);
      closeSocket(previous, 1001, "replaced");
    }
    const link = { ws, workerId, said: false, paused: false, early: [], conn: core.connected(workerId) };
    link.source = pump.add({
      handle: (texts) => links.get(workerId) === link && handle(link, texts),
      pause: () => ((link.paused = true), ws.pause()),
      resume: () => ((link.paused = false), ws.resume()),
    });
    links.set(workerId, link);
    ws.on("message", (data, isBinary) => {
      if (links.get(workerId) !== link) return;
      if (isBinary) return core.bad(link.conn, "text frames only");
      link.source.push(data.toString("utf8"));
    });
    ws.on("error", (e) => log("warn", `worker ${workerId}: link error ${e.code ?? e.message}`));
    ws.on("close", () => {
      link.source.remove();
      core.disconnected(link.conn);
      if (links.get(workerId) === link) links.delete(workerId);
    });
  }

  function handleUpgrade(req, socket, head) {
    if (req.url?.split("?")[0] !== HTTP.link) return false;
    socket.on("error", () => socket.destroy());
    const who = authenticate(req);
    if (who.workerId && connects.full(who.workerId)) who.status = 429;
    if (who.status) {
      socket.end(`HTTP/1.1 ${who.status} ${who.status === 401 ? "Unauthorized" : "Too Many Requests"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return true;
    }
    connects.add(who.workerId);
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, who.workerId));
    return true;
  }

  // ---- enrolment ----
  function mintEnrol({ workerId }) {
    if (!store.getWorker(workerId)) throw new Error("that worker doesn't exist");
    const code = secret();
    const expiresAt = now() + ENROL_TTL_MS;
    store.tx(() => store.putEnrol(workerId, hash(code), expiresAt));
    return { code, expiresAt };
  }

  async function smallBody(req, max, ms) {
    const timer = setTimeout(() => req.destroy(), ms);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > max) return null;
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString("utf8");
    } finally {
      clearTimeout(timer);
    }
  }

  async function enrol(req, res) {
    const from = addressOf(req);
    if (req.method !== "POST") return reply(res, 405, { error: "method not allowed" });
    if (failures.full(from)) return reply(res, 429, { error: "too many failed attempts" });
    let code;
    try {
      code = JSON.parse(await smallBody(req, 1024, 10_000)).code;
    } catch {
      code = null;
    }
    const credential = secret();
    const workerId = store.tx(() => {
      if (failures.full(from)) return null; // others may have failed while this body arrived
      const id = typeof code === "string" ? store.takeEnrol(hash(code), now()) : null;
      if (!id || core.linkState(id) === "revoked") return null;
      store.putCredential(id, hash(credential));
      return id;
    });
    if (!workerId) {
      failures.add(from);
      return reply(res, 403, { error: "that code is not valid" });
    }
    if (links.has(workerId)) core.disconnected(links.get(workerId).conn);
    close(workerId, CLOSE.refused, "enrolled again");
    reply(res, 200, { workerId, credential });
    host.enrolled?.(workerId);
  }

  // ---- bundles and pack files ----
  /** May this worker touch this run now? → { run } | { sentence }. Somebody else's run costs the credential (D6). */
  function standing(workerId, key) {
    const row = store.getRun(key);
    if (!row) return { sentence: "That task is not this machine's." };
    const holders = Object.values(row.run.holders);
    if (!holders.includes(workerId)) {
      revoke(workerId, "it asked for a task it was never given");
      return { sentence: "That task is not this machine's." };
    }
    const holds = row.workerId === workerId && row.run.holders[row.run.epoch] === workerId && ["assigned", "running"].includes(row.run.status);
    return holds ? { run: row } : { sentence: "This machine no longer holds that task." };
  }

  async function sendBundle(res, stream, size) {
    res.writeHead(200, { "content-type": "application/x-git-bundle", "content-length": size, "cache-control": "no-store" });
    const timer = setTimeout(() => res.destroy(), limits.uploadMs);
    try {
      await pipeline(stream, res);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Bytes of the worker's own making, towards what one attempt can send. */
  function count(workerId, key, bytes) {
    store.spend(key, bytes);
    store.flush();
    if (store.quota(key).bytes > limits.attemptBytes) revoke(workerId, "it sent more than a task can");
  }

  /** A file the store holds, if `listed` for this run. */
  function sendBlob(res, listed, sha256) {
    const data = listed ? store.getBlob(sha256) : null;
    if (!data) return reply(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": data.length, "cache-control": "no-store" });
    res.end(data);
  }

  /** What a machine that has `have` lacks of this run's skills; 204 when it lacks nothing. */
  async function sendSkills(req, res, run) {
    const commit = run.params.skills;
    if (!commit || !host.skills) return reply(res, 404, { error: "not found" });
    const dir = await mkdtemp(join(tmpdir(), "manta-skills-"));
    let bundle;
    try {
      const file = join(dir, "skills.bundle");
      try {
        if (!(await host.skills(commit, new URL(req.url, "http://x").searchParams.get("have"), file))) return reply(res, 204);
      } catch (e) {
        if (e.status !== 409) throw e;
        return reply(res, 409, { error: e.message });
      }
      bundle = await open(file, "r"); // stays readable after the folder is gone
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    try {
      const { size } = await bundle.stat();
      log("info", `run ${run.key}: ${size} bytes of skills sent`);
      await sendBundle(res, bundle.createReadStream({ autoClose: false }), size);
    } finally {
      await bundle.close();
    }
  }

  /** The run's secret files. The values pass through: no log line holds a name or a value. */
  async function sendSecrets(req, res, workerId, key, run) {
    if (!encrypted(req)) return reply(res, 403, { error: "Secrets are only sent over an encrypted link." });
    const name = new URL(req.url, "http://x").searchParams.get("key") ?? undefined;
    if (name !== undefined && !SECRET_NAME.test(name)) return reply(res, 400, { error: "That isn't a valid secret name." });
    let files;
    try {
      files = await host.secrets({ runKey: key, sessionId: run.params.session?.id, projectId: run.params.projectId, name });
    } catch {
      log("warn", `run ${key}: its secrets were not given`); // the server's sentence can hold a secret's name
      return reply(res, 502, { error: "The server did not give this task its secrets." });
    }
    // the server took a moment to answer: still this machine's?
    const after = standing(workerId, key);
    if (!after.run) return reply(res, 403, { error: after.sentence });
    log("info", `run ${key}: ${files.length} secret file(s) sent`);
    reply(res, 200, { secrets: files });
  }

  async function runRoute(req, res, workerId, [, jobId, attempt, what, kind, sha256]) {
    const key = runKey({ jobId, attempt: Number(attempt) });
    const { run, sentence } = standing(workerId, key);
    if (!run) return reply(res, 403, { error: sentence });
    const upload = what === "work.bundle" || what === "kept.bundle" || what === "engine.log.gz" || kind === "files";
    if (req.method !== (upload ? "PUT" : "GET")) return reply(res, 405, { error: "method not allowed" });
    if (what === "secrets") return sendSecrets(req, res, workerId, key, run);
    if (what === "skills.bundle") return sendSkills(req, res, run);
    if (kind === "pack") return sendBlob(res, run.params.pack?.some((f) => f.sha256 === sha256), sha256);
    if (kind === "attachments") return sendBlob(res, core.attachments(key).some((f) => f.sha256 === sha256), sha256);
    if (!upload) {
      const positions = (refs, differs) => {
        res.setHeader(REFS_HEADER, formatRefs(refs));
        if (differs) res.setHeader(BRANCH_DIFFERS_HEADER, "1");
      };
      const query = new URL(req.url, "http://x").searchParams;
      const have = query.get("have")?.split(",") ?? [];
      const build = what === "base.bundle" ? bundles.base : bundles.latest;
      if (!(await build(run, have, (stream, size) => sendBundle(res, stream, size), positions, query.get("branch")))) reply(res, 204);
      return;
    }
    const max = what === "engine.log.gz" ? logs.maxBytes : kind === "files" ? MAX_FILE_BYTES : MAX_BUNDLE_BYTES;
    if (Number(req.headers["content-length"] ?? 0) > max) return reply(res, 413, { error: "The upload is over the size limit." }, { connection: "close" });
    // (the attempt's quota is for keeping a machine from filling the box; a saved state must not cost the credential)
    const room = what === "kept.bundle" ? limits.attemptBytes - limits.keptReserveBytes - store.quota(key).bytes : Infinity;
    if (Number(req.headers["content-length"] ?? 0) > room) {
      // read to its end first (at most the size limit above): an answer that cuts the upload is one the machine may never see
      const cut = setTimeout(() => req.destroy(), limits.uploadMs);
      req.resume();
      await finished(req).finally(() => clearTimeout(cut));
      return reply(res, 429, { error: "This task has sent too much to save more." });
    }
    const timer = setTimeout(() => req.destroy(), limits.uploadMs);
    const counted = (bytes) => count(workerId, key, bytes);
    try {
      if (kind === "files") reply(res, 200, await files.receive(key, sha256, req, counted));
      else if (what === "kept.bundle") reply(res, 200, await bundles.keep(run.run.jobId, run, req, req.headers[HEAD_HEADER], () => Boolean(standing(workerId, key).run), counted, room));
      else if (what === "engine.log.gz") reply(res, 200, await logs.receive(run.key, req, counted));
      else reply(res, 200, await bundles.receive(run, req, req.headers[HEAD_HEADER], () => Boolean(standing(workerId, key).run), counted));
    } finally {
      clearTimeout(timer);
    }
  }

  async function handleHttp(req, res, path) {
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return false;
    try {
      if (path === HTTP.enroll) {
        await enrol(req, res);
        return true;
      }
      const who = authenticate(req);
      if (who.status) reply(res, who.status, { error: "not allowed" }, { connection: "close" });
      else if (requests.full(who.workerId)) reply(res, 429, { error: "too many requests" }, { connection: "close" });
      else {
        requests.add(who.workerId);
        const match = RUN_PATH.exec(path);
        if (match) await runRoute(req, res, who.workerId, match);
        else reply(res, 404, { error: "not found" });
      }
    } catch (e) {
      if (e instanceof BundleError || e instanceof FileError) reply(res, e.status, { error: e.message }, { connection: "close" });
      else {
        log("error", `${path}: ${e?.message ?? e}`);
        reply(res, 500, { error: "the server could not do that" }, { connection: "close" });
      }
    }
    return true;
  }

  /** Every link closed (switching workers off, tests). */
  function stop() {
    for (const workerId of [...links.keys()]) {
      core.disconnected(workerId);
      close(workerId, 1001, "stopping");
    }
  }

  return { handleUpgrade, handleHttp, mintEnrol, transmit, close, stop, checkProject: bundles.checkProject, sweepLogs: logs.sweep };
}
