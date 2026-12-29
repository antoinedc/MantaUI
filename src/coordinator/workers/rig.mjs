// Test support: the gateway on a real HTTP server, the real coordinator core on the SQLite store, and a real git repository as the
// project on the box.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { HTTP, createCoordinatorCore, createUlid, draft, encode, stamp } from "../../shared/workerProtocol/index.mjs";
import { createSqliteStore } from "../store/sqliteStore.mjs";
import { createBundles } from "./bundles.mjs";
import { createEngineLogs } from "./engineLogs.mjs";
import { createRunFiles } from "./files.mjs";
import { GATEWAY_LIMITS, createWorkerGateway } from "./gateway.mjs";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
export const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

export function commit(dir, file, text = file) {
  writeFileSync(join(dir, file), `${text}\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", file);
  return git(dir, "rev-parse", "HEAD");
}

export async function createRig(t, { limits = {}, forward, fetchForge, logLimit, accept = { min: "1.0.0", max: "1.0.0" } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-gw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "project");
  execFileSync("git", ["init", "--quiet", "-b", "main", repo], { env: GIT_ENV });
  commit(repo, "a.txt");
  const baseSha = commit(repo, "b.txt");

  const store = createSqliteStore(join(dir, "coordinator.sqlite"));
  const logs = [];
  const log = (level, msg) => logs.push(`${level} ${msg}`);
  const results = [];
  const calls = [];
  const fatals = [];
  const boxSessions = new Set();
  const host = {
    pick: () => [],
    onResult: async (r) => void results.push(r),
    callTool: async (c) => (calls.push(c), forward ? forward(c) : { status: 200, body: { ok: true } }),
    repoDir: () => repo,
    fetchForge,
    boxSession: async (id) => boxSessions.has(id),
    fatal: (e) => fatals.push(e),
  };
  let gateway;
  const timers = new Map();
  const core = createCoordinatorCore({
    store, host, log, accept, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, kinds: ["freestyle-task", "local"],
    transmit: (w, f) => gateway.transmit(w, f), close: (w, c, r) => gateway.close(w, c, r),
    setTimer: (k, ms, fn) => (clearTimeout(timers.get(k)), timers.set(k, setTimeout(fn, ms).unref())), clearTimer: (k) => clearTimeout(timers.get(k)),
  });
  const files = createRunFiles({ dir: join(dir, "files"), maxBytes: limits.fileBytes });
  gateway = createWorkerGateway({ files, core, store, host, log, limits: { ...GATEWAY_LIMITS, ...limits }, bundles: createBundles({ store, repoDir: host.repoDir, fetchForge, tmpRoot: () => join(dir, "tmp"), log, maxBytes: limits.bundleBytes, maxUnpackedBytes: limits.unpackedBytes }), logs: createEngineLogs({ store, dir: () => join(dir, "logs"), maxBytes: logLimit, log }) });
  const server = createServer(async (req, res) => {
    if (!(await gateway.handleHttp(req, res, new URL(req.url, "http://x").pathname))) res.writeHead(418).end();
  });
  server.on("upgrade", (req, socket, head) => {
    if (!gateway.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.terminate();
    gateway.stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    store.close();
  });

  /** One request, with a forwarded address when the test wants to be somebody else. */
  function http(method, path, { credential, body, headers = {}, from, raw } = {}) {
    return new Promise((resolve, reject) => {
      // A connection of its own: a test's synchronous git calls can hold this process past the server's idle timeout, and a reused
      // connection is then closed by the server just as the next request goes out on it (ECONNRESET).
      const req = request(
        { agent: false, port, method, path, headers: { ...(credential ? { authorization: `Worker ${credential}` } : {}), ...(from ? { "x-forwarded-for": from } : {}), ...headers } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const bytes = Buffer.concat(chunks);
            let json = null;
            try {
              json = JSON.parse(bytes.toString("utf8"));
            } catch {
              /* a bundle */
            }
            resolve({ status: res.statusCode, headers: res.headers, bytes, body: json });
          });
        },
      );
      req.on("error", reject);
      if (raw) raw(req);
      else req.end(body);
    });
  }

  async function enrol(workerId, kind = "freestyle-task", jobId = `job-of-${workerId}`) {
    core.addWorker({ id: workerId, kind, jobId });
    const { code } = gateway.mintEnrol({ workerId });
    const r = await http("POST", HTTP.enroll, { body: JSON.stringify({ code }) });
    return { code, ...r.body };
  }

  const ulid = createUlid();
  /** A worker's socket: what it was sent is in `got`; `closed` resolves to the close code. */
  function link(credential) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${HTTP.link}`, ["manta-worker.1"], { headers: { authorization: `Worker ${credential}` }, perMessageDeflate: false });
    sockets.push(ws);
    const got = [];
    ws.on("message", (d) => got.push(JSON.parse(d)));
    ws.on("error", () => {});
    const closed = new Promise((r) => ws.on("close", (code) => r(code)));
    const open = new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("unexpected-response", (_q, res) => reject(Object.assign(new Error(`upgrade refused: ${res.statusCode}`), { status: res.statusCode })));
    });
    let seq = 0;
    const send = (type, body, extra = {}) => ws.send(encode(stamp(draft(type, body), { id: ulid(), ...extra })));
    return {
      ws, got, closed, open, send,
      durable: (type, body, extra) => send(type, body, { seq: ++seq, ...extra }),
      hello: (workerId, more = {}) => send("hello", { protocol: 1, build: "1.0.0", workerId, kind: "freestyle-task", credMode: "edge", os: "linux", arch: "x64", capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "opencode-2.0" }, lastAck: 0, runs: [], convs: [], ptys: [], ...more }),
    };
  }

  /** A task offered to and accepted by an enrolled worker, as the job engine and the daemon would. */
  async function task(workerId, jobId, { branch = `task/${jobId}`, pack, skills, accept = true } = {}) {
    const creds = await enrol(workerId, "freestyle-task", jobId);
    const params = { kind: "job", convId: `conv-${jobId}`, projectId: "proj-1", workdir: { source: "bundle", branch, baseSha, localPath: repo }, credMode: "edge", pack, ...(skills ? { skills } : {}),
      session: { id: `ses_${jobId}`, agent: "dev", model: "m", ruleset: "job", title: jobId, prompt: { messageId: `msg_${jobId}`, text: "go" } }, limits: { ceilingMs: 600000, stallMs: 60000 } };
    const key = core.submit({ jobId, attempt: 1, params });
    const worker = link(creds.credential);
    await worker.open;
    worker.hello(workerId);
    await until(() => worker.got.some((f) => f.type === "welcome"));
    core.offer(key, workerId);
    await until(() => worker.got.some((f) => f.type === "offer"));
    if (accept) {
      worker.durable("accept", { jobId, attempt: 1, epoch: 1 });
      await until(() => store.getRun(key).run.status === "assigned");
    }
    return { ...creds, key, worker, branch, params };
  }

  return { dir, files, repo, baseSha, store, core, gateway, host, port, http, enrol, link, task, logs, results, calls, fatals, boxSessions };
}

export async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${check}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
