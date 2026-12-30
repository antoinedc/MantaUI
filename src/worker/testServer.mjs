// Test support, not API: a stand-in server for the worker daemon. The protocol side is the real coordinator core on `memStore`;
// enrolment, the link and the bundle and pack addresses are served over real HTTP and WebSocket on 127.0.0.1.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { BRANCH_DIFFERS_HEADER, createCoordinatorCore, decode, encode, formatRefs, HEAD_HEADER, HTTP, MAX_FRAME_BYTES, memStore, REFS_HEADER, SUBPROTOCOL } from "../shared/workerProtocol/index.mjs";

const IDENTITY = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always"];
export const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...IDENTITY, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function commit(cwd, name, content) {
  writeFileSync(join(cwd, name), content);
  git(cwd, "add", name);
  git(cwd, "commit", "-qm", name);
  return git(cwd, "rev-parse", "HEAD");
}

/** The repository the server holds. */
export function makeRemote(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  commit(dir, "README.md", "one\n");
  return { dir, head: () => git(dir, "rev-parse", "main"), commit: (name, content) => commit(dir, name, content) };
}

/** `HTTP.base` and `HTTP.work` over a repository, as a function of `(path, init) → Response`. */
export function serveGit(remote) {
  const served = {
    baseRequests: [],
    latestRequests: [],
    latestRuns: [], // `job:attempt` of each
    refsHeader: null, // what `latest` says instead of the branches' positions; "" = no header
    branchDiffers: false, // what `latest` says of the asked branch
    uploads: [],
    uploadAttempts: 0,
    failUploads: 0,
    async api(path, init = {}) {
      const url = new URL(path, "http://x");
      const latest = url.pathname.endsWith("/latest.bundle");
      if (latest || url.pathname.endsWith("/base.bundle")) {
        const have = (url.searchParams.get("have") ?? "").split(",").filter(Boolean);
        const asked = url.searchParams.get("branch");
        served[latest ? "latestRequests" : "baseRequests"].push({ have, ...(asked === null ? {} : { asked }) });
        if (latest) served.latestRuns.push(url.pathname.split("/").slice(4, 6).join(":"));
        const known = have.filter((sha) => {
          try {
            git(remote.dir, "cat-file", "-e", `${sha}^{commit}`);
            return true;
          } catch {
            return false;
          }
        });
        // `latest`: the default branch as it is now, and the run's branch once it has one. `base`: what reaches the run's base.
        const branch = `refs/heads/manta/${url.pathname.split("/")[4]}`;
        const has = (ref) => git(remote.dir, "for-each-ref", ref) !== "";
        if (!latest) git(remote.dir, "update-ref", "refs/manta/base", "main");
        if (asked !== null && !has(`refs/heads/${asked}`)) return Response.json({ error: `There is no branch "${asked}".` }, { status: 404 });
        const refs = latest ? ["refs/heads/main", ...(has(branch) ? [branch] : []), ...(asked === null ? [] : [`refs/heads/${asked}`])] : ["refs/manta/base"];
        const said = served.refsHeader ?? formatRefs(refs.map((ref) => ({ sha: git(remote.dir, "rev-parse", ref), ref: ref.startsWith("refs/") ? ref : `refs/heads/${ref}` })));
        const headers = latest && said ? { [REFS_HEADER]: said, ...(asked !== null && served.branchDiffers ? { [BRANCH_DIFFERS_HEADER]: "1" } : {}) } : {};
        const file = join(remote.dir, ".git", `base-${randomBytes(4).toString("hex")}.bundle`);
        try {
          git(remote.dir, "bundle", "create", file, ...refs, ...known.map((s) => `^${s}`));
        } catch (e) {
          if (/empty bundle/.test(String(e.stderr))) return new Response(null, { status: 204, headers });
          throw e;
        }
        const body = readFileSync(file);
        rmSync(file);
        return new Response(body, { headers });
      }
      if (url.pathname.endsWith("/work.bundle") && init.method === "PUT") {
        served.uploadAttempts += 1;
        const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
        if (served.failUploads) return new Response("no", { status: served.failUploads });
        const head = init.headers[HEAD_HEADER];
        const file = join(remote.dir, ".git", `work-${randomBytes(4).toString("hex")}.bundle`);
        writeFileSync(file, bytes);
        git(remote.dir, "bundle", "unbundle", file);
        rmSync(file);
        const branch = `refs/heads/manta/${url.pathname.split("/")[4]}`;
        const says = (...args) => {
          try {
            git(remote.dir, ...args);
            return true;
          } catch (e) {
            if (e.status === 1) return false;
            throw e;
          }
        };
        // the box's rule: history shared with the base, and nobody else's commits on the branch
        if (!says("merge-base", "main", head)) return Response.json({ error: "These commits share no history with the commit the task started from." }, { status: 409 });
        const tip = git(remote.dir, "for-each-ref", "--format=%(objectname)", branch);
        if (tip && tip !== served.uploads.findLast((u) => u.branch === branch)?.head && !says("merge-base", "--is-ancestor", tip, head))
          return Response.json({ error: "The task's branch has commits these don't contain." }, { status: 409 });
        git(remote.dir, "update-ref", branch, head);
        served.uploads.push({ head, branch });
        return new Response("{}");
      }
      return new Response("not found", { status: 404 });
    },
  };
  return served;
}

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/**
 * @param {{ remote: ReturnType<typeof makeRemote>, offerDir?: string }} opts
 */
export async function startTestServer({ remote }) {
  const served = serveGit(remote);
  const store = memStore();
  const sockets = new Map();
  const credentials = new Map(); // credential → workerId
  const codes = new Set();
  const packs = new Map(); // sha256 → bytes, of pack files and attachments
  const logs = [];
  const timers = new Map();
  const results = new Map();
  const toolCalls = [];
  const upgrades = [];
  const enrolments = [];
  const frames = [];
  const errors = [];
  let blockedUntil = 0;
  let httpsBlockedUntil = 0;
  let loseAnswerFor = 0; // ms of cut that follows the next accepted upload, whose answer is lost with it
  let workers = 0;

  const setTimer = (k, ms, fn) => {
    clearTimeout(timers.get(k));
    timers.set(k, setTimeout(fn, ms));
  };
  const server = {
    store,
    served,
    results,
    toolCalls,
    logs,
    upgrades,
    enrolments,
    frames,
    errors,
    codes,
    /** (call) → may delay the answer, or give its own `{ status, body }`. */
    onTool: null,
    /** Every time a result was handed on. */
    deliveries: [],
    /** HTTPS requests a cut destroyed. */
    dropped: 0,
  };
  const C = createCoordinatorCore({
    store,
    transmit: (w, f) => sockets.get(w)?.send(encode(f)),
    close: (w, code, reason) => sockets.get(w)?.close(code, reason),
    host: {
      pick: () => store.liveRuns().filter((r) => r.run.status === "queued").map((r) => r.key),
      onResult: async ({ key, ...r }) => void (results.set(key, r), server.deliveries.push(key)),
      callTool: async (call) => {
        toolCalls.push(call);
        return (await server.onTool?.(call)) ?? { status: 200, body: { ran: call.path, payload: call.payload ?? null } };
      },
    },
    accept: { min: "0.0.0", max: "99.0.0" },
    desired: { build: "1.5.0", sha256: "0".repeat(64), url: "https://example.invalid/worker" },
    kinds: ["freestyle-task", "byo", "local"],
    setTimer,
    clearTimer: (k) => clearTimeout(timers.get(k)),
    log: (level, msg) => level === "error" && errors.push(msg),
  });

  const workerOf = (req) => credentials.get(/^Worker (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
  const http = createServer(async (req, res) => {
    if (Date.now() < httpsBlockedUntil) return void (server.dropped++, req.socket.destroy());
    const reply = (status, body, type = "application/json", headers = {}) => {
      res.writeHead(status, { ...headers, ...(body === undefined ? {} : { "content-type": type }) });
      res.end(body);
    };
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.url === HTTP.enroll) {
      const { code } = JSON.parse(body);
      enrolments.push(code);
      if (!codes.delete(code)) return reply(403, "{}");
      const workerId = `w${++workers}`;
      const credential = `MARKER-CREDENTIAL-${randomBytes(24).toString("hex")}`;
      credentials.set(credential, workerId);
      C.addWorker({ id: workerId, kind: "freestyle-task", jobId: "job-1" });
      return reply(200, JSON.stringify({ workerId, credential }));
    }
    if (!workerOf(req)) return reply(401, "{}");
    const file = /\/(?:pack|attachments)\/([0-9a-f]{64})$/.exec(req.url);
    if (file) return packs.has(file[1]) ? reply(200, packs.get(file[1]), "application/octet-stream") : reply(404, "{}");
    if (req.url.endsWith("/engine.log.gz") && req.method === "PUT") {
      logs.push({ path: req.url, body });
      return reply(200, "{}");
    }
    const r = await served.api(req.url, { method: req.method, headers: req.headers, ...(req.method === "PUT" ? { body } : {}) });
    if (loseAnswerFor && req.url.endsWith("/work.bundle")) {
      server.cut(loseAnswerFor, { https: true });
      loseAnswerFor = 0;
      return void req.socket.destroy();
    }
    reply(r.status, r.status === 204 ? undefined : Buffer.from(await r.arrayBuffer()), "application/octet-stream", Object.fromEntries(r.headers));
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, handleProtocols: () => SUBPROTOCOL });
  http.on("upgrade", (req, socket, head) => {
    if (Date.now() < blockedUntil) return socket.destroy();
    const workerId = workerOf(req);
    upgrades.push({ at: Date.now(), ok: !!workerId, extensions: req.headers["sec-websocket-extensions"] ?? "" });
    if (!workerId) return socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.get(workerId)?.terminate();
      sockets.set(workerId, ws);
      const conn = C.connected(workerId);
      ws.on("message", (m) => {
        const d = decode(String(m));
        if (!d.ok) return errors.push(d.error), C.bad(conn, d.error);
        frames.push(d.frame);
        C.onFrame(conn, d.frame); // an unknown type too: the core counts it
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        if (sockets.get(workerId) !== ws) return;
        sockets.delete(workerId);
        C.disconnected(conn);
      });
    });
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const tick = setInterval(() => C.tick(), 1000);

  return Object.assign(server, {
    url: `http://127.0.0.1:${http.address().port}`,
    core: C,
    online: (workerId = "w1") => C.linkState(workerId) === "online",
    mintEnrol() {
      const code = `CODE-${randomBytes(8).toString("hex")}`;
      codes.add(code);
      return code;
    },
    addPack(path, content) {
      packs.set(sha256(content), Buffer.from(content));
      return { path, sha256: sha256(content), bytes: Buffer.byteLength(content) };
    },
    submit({ jobId = "job-1", attempt = 1, pack, agent = "build", ceilingMs = 600000 } = {}) {
      const key = C.submit({
        jobId,
        attempt,
        params: {
          kind: "job",
          convId: `conv-${jobId}`,
          projectId: "proj-1",
          workdir: { source: "bundle", branch: `manta/${jobId}`, baseSha: remote.head() },
          session: { id: `ses-${jobId}`, agent, model: "scripted", ruleset: [], prompt: { messageId: `first-${jobId}`, text: "do it" } },
          limits: { ceilingMs, stallMs: 600000 },
          credMode: "edge",
          ...(pack ? { pack } : {}),
        },
      });
      for (const w of store.workers()) if (w.link.status === "online") C.offer(key, w.id);
      return key;
    },
    /** Cut every link and refuse new ones for `ms`. `https`: the addresses beside it are cut too, else they stay reachable. */
    cut(ms, { https = false } = {}) {
      blockedUntil = Date.now() + ms;
      if (https) httpsBlockedUntil = blockedUntil;
      for (const ws of sockets.values()) ws.terminate();
    },
    loseNextUploadAnswer(cutMs) {
      loseAnswerFor = cutMs;
    },
    revoke(workerId = "w1") {
      for (const [c, w] of credentials) if (w === workerId) credentials.delete(c);
      C.worker(workerId, "revoke", { reason: "revoked" });
    },
    dropCredential(workerId = "w1") {
      for (const [c, w] of credentials) if (w === workerId) credentials.delete(c);
    },
    credentialsIssued: () => [...credentials.keys()],
    async close() {
      clearInterval(tick);
      for (const t of timers.values()) clearTimeout(t);
      for (const ws of sockets.values()) ws.terminate();
      http.closeAllConnections();
      await new Promise((r) => http.close(r));
    },
  });
}

/** The file a provider drops on a new machine. */
export function writeEnroll(dir, server, code = server.mintEnrol()) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "enroll.json"), JSON.stringify({ url: server.url, code, kind: "freestyle-task", vmId: "vm-1", workerId: "ignored" }));
  return code;
}
