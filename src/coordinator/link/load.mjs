// Test support: the server stand-in as its own process, and machines that stream parts through it with the worker's real core and journal.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { HTTP, createJournal, createUlid, createWorkerCore, decode, encode, jobKey, nodeFs } from "../../shared/workerProtocol/index.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(check, ms = 30_000) {
  for (const end = Date.now() + ms; !(await check()); await sleep(20)) if (Date.now() > end) throw new Error(`timed out: ${check}`);
}
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

export async function startStack(dir, more = {}) {
  const port = await freePort();
  const out = join(dir, "server.log");
  const dbPath = join(dir, "coordinator.sqlite");
  writeFileSync(out, "");
  writeFileSync(join(dir, "server.json"), JSON.stringify({ ...more, port, out, config: { dbPath, logDir: join(dir, "logs"), tmpDir: join(dir, "tmp"), api: `http://127.0.0.1:${port}`, accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, plugin: more.pluginPath ?? fileURLToPath(new URL("./testPlugin.fixture.mjs", import.meta.url)), limits: more.limits } }));
  const notes = () => readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const stack = { port, dbPath, notes, child: null, coordinatorPid: () => stack.post("/pid", {}) };
  stack.start = async () => {
    const before = notes().filter((n) => n.type === "ready").length;
    stack.child = spawn(process.execPath, [fileURLToPath(new URL("./testServer.fixture.mjs", import.meta.url)), join(dir, "server.json")], { stdio: "inherit" });
    await until(() => notes().filter((n) => n.type === "ready").length > before);
  };
  stack.post = (path, body) =>
    new Promise((resolve, reject) => {
      const req = request({ port, method: "POST", path }, async (res) => {
        const chunks = [];
        for await (const c of res) chunks.push(c);
        resolve(JSON.parse(Buffer.concat(chunks)));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  await stack.start();
  return stack;
}

/** A machine trades its one-time code for its credential, on the server at `port`. */
export const enrol = (port, code) =>
  new Promise((resolve, reject) => {
    const req = request({ port, method: "POST", path: HTTP.enroll }, async (res) => {
      const chunks = [];
      for await (const c of res) chunks.push(c);
      resolve(JSON.parse(Buffer.concat(chunks)).credential);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ code }));
  });

/** The worker's real core on `journal`, with no timers; `transmit` and `perform` are the machine's. */
export const machineCore = ({ journal, workerId, transmit, perform, knows }) =>
  createWorkerCore({
    journal, slots: 1, ulid: createUlid(),
    identity: { protocol: 1, build: "1.0.0", ...(knows ? { knows } : {}), workerId, kind: "freestyle-task", credMode: "edge", os: "linux", arch: "x64", opencode: { version: "2", records: "opencode-2.0" } },
    setTimer: () => {}, clearTimer: () => {}, fatal: (e) => { throw e; },
    transmit, perform,
  });

/** One link of `core` to the server at `port`; `retry` is called `ms` after it closed. → the socket */
export function openLink({ port, credential, core, retry, ms }) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${HTTP.link}`, ["manta-worker.1"], { headers: { authorization: `Worker ${credential}` }, perMessageDeflate: false });
  socket.on("open", () => socket.send(encode(core.hello())));
  socket.on("message", (d) => void core.onFrame(decode(d.toString(), { requireAck: true }).frame));
  socket.on("error", () => {});
  socket.on("close", () => (core.offline(), setTimeout(retry, ms)));
  return socket;
}

/** One machine with one task: it reconnects for ever, and `send()` adds one part. */
export async function machine(stack, dir, n, { textBytes = 500, workdir = {}, fs = nodeFs() } = {}) {
  const id = `w${n}`;
  const jobId = `j${n}`;
  const { code } = await stack.post("/enrol", { workerId: id, jobId });
  const credential = await enrol(stack.port, code);
  await stack.post("/submit", { jobId, attempt: 1, params: { kind: "job", convId: `conv-${jobId}`, projectId: "p", workdir: { source: "bundle", branch: `task/${jobId}`, baseSha: "a".repeat(40), ...workdir }, credMode: "edge", session: { id: `ses_${jobId}`, agent: "dev", model: "m", ruleset: "job", prompt: { messageId: `msg_${jobId}`, text: "go" } }, limits: { ceilingMs: 3_600_000, stallMs: 600_000 } } });

  const journal = createJournal({ fs, dir: join(dir, `journal-${n}`) });
  await journal.load();
  let ws = null;
  let closed = false;
  const steps = new Set();
  const core = machineCore({
    journal, workerId: id,
    transmit: (f) => ws?.readyState === 1 && ws.send(encode(f)),
    perform: (a) => {
      if (a.step) steps.add(a.step);
      return new Promise((done) => (a.signal ? a.signal.addEventListener("abort", done) : done()));
    },
  });
  await core.recover({ engine: "alive" });
  (function connect() {
    if (closed) return;
    ws = openLink({ port: stack.port, credential, core, retry: connect, ms: 200 });
  })();
  const key = jobKey({ jobId, attempt: 1, epoch: 1 });
  await until(() => steps.has("prepare"));
  await core.job(key, "prepared");
  await until(() => steps.has("launch"));
  await core.job(key, "launched");
  let seq = 0;
  return {
    jobId, journal, core, credential,
    sent: () => seq,
    send() {
      seq += 1;
      return core.emit("conv.part", { convId: `conv-${jobId}`, sessionId: `ses_${jobId}`, messageId: `m${seq}`, messageSeq: seq, partId: `m${seq}:0`, ordinal: 0, rev: 1, final: true, part: { id: `m${seq}`, type: "user", text: "x".repeat(textBytes) } });
    },
    async finish() {
      await core.job(key, "outcome", { outcome: "done", resultText: "ok", version: core.messageVersion(`conv-${jobId}`) });
      await until(() => steps.has("finish"));
      await core.job(key, "finished", { git: { branch: `task/${jobId}`, baseSha: "a".repeat(40), headSha: "a".repeat(40), delivered: true, commits: 0 }, complete: true });
    },
    close() {
      closed = true;
      ws?.terminate();
    },
  };
}

/** A server that only passes `/worker/v1` on to `coordinator`. → { server, url } */
export async function pipeServer(coordinator) {
  const server = createHttpServer((req, res) => coordinator.pipeHttp(req, res));
  server.on("upgrade", (req, socket, head) => coordinator.pipeUpgrade(req, socket, head));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
