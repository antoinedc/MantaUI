import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { createDrain, WS_CLOSE_RESTART, DRAIN_DEADLINE_MS, WS_CLOSE_GRACE_MS } from "./drain.mjs";
import { SHUTDOWN_FLUSH_CAP_MS } from "./shutdownFlush.mjs";

const DRAIN_URL = new URL("./drain.mjs", import.meta.url).href;
const FLUSH_URL = new URL("./shutdownFlush.mjs", import.meta.url).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A real http server whose "send" route takes `workMs`, wired through a drain exactly like index.mjs wires it. */
async function startServer({ workMs = 300, deadlineMs = 5_000 } = {}) {
  const wss = new WebSocketServer({ noServer: true });
  const drain = createDrain({ wsClients: () => wss.clients, deadlineMs, wsGraceMs: 500, log: () => {} });
  let releaseHang = () => {};
  const hang = new Promise((r) => (releaseHang = r));
  const handler = async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const path = req.url.split("?")[0];
    if (path === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("retry: 2000\n\n");
      return;
    }
    if (path === "/send") {
      await sleep(workMs);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === "/hang") {
      await hang;
      res.end("late");
      return;
    }
    res.writeHead(200).end("ok");
  };
  const server = drain.attach(http.createServer(drain.wrap(handler)));
  server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { drain, server, wss, port, releaseHang, stop: () => { releaseHang(); server.closeAllConnections(); } };
}

function request(port, { path = "/send", method = "POST", agent } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, agent }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

test("a request in flight when the drain starts finishes with its real answer, and the drain waits for it", async () => {
  const s = await startServer({ workMs: 300 });
  try {
    const send = request(s.port);
    await sleep(50);
    assert.equal(s.drain.inFlightCount(), 1);
    const startedAt = Date.now();
    const drained = s.drain.drain();
    const res = await send;
    assert.equal(res.status, 200);
    assert.equal(res.body, JSON.stringify({ ok: true }));
    const result = await drained;
    assert.equal(result.cut, 0);
    assert.ok(Date.now() - startedAt >= 200, "the drain waited for the request instead of returning at once");
  } finally {
    s.stop();
  }
});

test("a request that arrives during the drain gets 503 + Retry-After + CORS headers (readable, retryable), not a refused connection", async () => {
  const s = await startServer({ workMs: 300 });
  try {
    const send = request(s.port);
    await sleep(50);
    const drained = s.drain.drain();
    const late = await request(s.port, { path: "/send", agent: false });
    assert.equal(late.status, 503);
    assert.equal(late.headers["access-control-allow-origin"], "*");
    assert.equal(late.headers["retry-after"], "2");
    assert.equal(JSON.parse(late.body).restarting, true);
    assert.equal(s.drain.inFlightCount(), 1, "the refused request is not counted as work in flight");
    // the browser's preflight for the retry is answered with the CORS headers too (a CORS-less answer is what the app sees as "Failed to fetch")
    const preflight = await request(s.port, { path: "/rpc/x", method: "OPTIONS", agent: false });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers["access-control-allow-origin"], "*");
    assert.equal((await send).status, 200);
    await drained;
  } finally {
    s.stop();
  }
});

test("when the drain is over the listener is closed", async () => {
  const s = await startServer({ workMs: 50 });
  try {
    await s.drain.drain();
    await assert.rejects(() => request(s.port, { path: "/other", method: "GET", agent: false }), { code: "ECONNREFUSED" });
  } finally {
    s.stop();
  }
});

test("a request that never finishes is cut at the deadline, and the drain still ends", async () => {
  const s = await startServer({ deadlineMs: 150 });
  try {
    const hung = request(s.port, { path: "/hang" }).catch((e) => e);
    await sleep(50);
    const startedAt = Date.now();
    const result = await s.drain.drain();
    assert.equal(result.cut, 1);
    assert.ok(Date.now() - startedAt < 2_000);
    s.stop();
    await hung;
  } finally {
    s.stop();
  }
});

test("with nothing in flight the drain returns at once: it never sits out its deadline", async () => {
  const s = await startServer({ deadlineMs: 60_000 });
  try {
    const startedAt = Date.now();
    const result = await s.drain.drain();
    assert.equal(result.startedWith, 0);
    assert.ok(Date.now() - startedAt < 1_000, `took ${Date.now() - startedAt} ms`);
  } finally {
    s.stop();
  }
});

test("the /events stream is not 'in flight' (it would hold the drain to its deadline) and is ended by the drain", async () => {
  const s = await startServer({ deadlineMs: 60_000 });
  try {
    const ended = new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: s.port, path: "/events?kinds=a", agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve("ended"));
        res.on("error", reject);
      }).on("error", reject);
    });
    await sleep(50);
    assert.equal(s.drain.inFlightCount(), 0);
    const startedAt = Date.now();
    await s.drain.drain();
    assert.equal(await ended, "ended");
    assert.ok(Date.now() - startedAt < 1_000);
  } finally {
    s.stop();
  }
});

test("WebSockets are closed with 1012 (Service Restart): the reconnect hint", async () => {
  const s = await startServer({ deadlineMs: 60_000 });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/events`);
    await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    const closed = new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    await s.drain.drain();
    const { code, reason } = await closed;
    assert.equal(code, WS_CLOSE_RESTART);
    assert.equal(code, 1012);
    assert.match(reason, /restart/);
  } finally {
    s.stop();
  }
});

test("the drain runs once however often it is asked", async () => {
  const s = await startServer({ workMs: 100 });
  try {
    const send = request(s.port);
    await sleep(30);
    const a = s.drain.drain();
    const b = s.drain.drain();
    assert.equal(a, b);
    await send;
    await a;
  } finally {
    s.stop();
  }
});

test("it installs no process handler: a crash or SIGKILL never goes through it", () => {
  const events = ["SIGTERM", "SIGINT", "uncaughtException", "unhandledRejection", "exit", "beforeExit"];
  const before = events.map((e) => process.listenerCount(e));
  createDrain();
  assert.deepEqual(events.map((e) => process.listenerCount(e)), before);
});

// ---- a real process: SIGTERM mid-send, and a crash ------------------------------------------------------------------------

const CHILD = `
import http from "node:http";
import { createDrain } from ${JSON.stringify(DRAIN_URL)};
import { installShutdownFlush } from ${JSON.stringify(FLUSH_URL)};
const drain = createDrain();
installShutdownFlush({ drain: () => drain.drain(), flush: async () => { console.log("flushed"); } });
const handler = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/crash") { setImmediate(() => { throw new Error("boom"); }); res.end("crashing"); return; }
  if (req.url === "/send") {
    console.log("received");
    await new Promise((r) => setTimeout(r, 700));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, delivered: true }));
    return;
  }
  res.writeHead(200).end("ok");
};
const server = drain.attach(http.createServer(drain.wrap(handler)));
server.listen(0, "127.0.0.1", () => console.log("port " + server.address().port));
`;

function startChild() {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  const waiters = [];
  child.stdout.on("data", (c) => {
    out += c;
    for (const w of [...waiters]) w();
  });
  const until = (re, ms = 10_000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out waiting for ${re}; saw: ${out}`)), ms);
    const check = () => {
      const m = out.match(re);
      if (m) { clearTimeout(t); waiters.splice(waiters.indexOf(check), 1); resolve(m); }
    };
    waiters.push(check);
    check();
  });
  const exit = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  // Bounded: a process that does not exit fails the test instead of hanging the run.
  const exited = Promise.race([exit, sleep(15_000).then(() => { throw new Error(`the process did not exit; output: ${out}`); })]);
  return { child, until, exited, output: () => out };
}

test("e2e: a send in flight when SIGTERM arrives is answered 200 (not 'Failed to fetch'), the late request gets a 503, then the process flushes and ends", async () => {
  const c = startChild();
  try {
    const port = Number((await c.until(/port (\d+)/))[1]);
    const send = request(port, { agent: false });
    await c.until(/received/);
    c.child.kill("SIGTERM");
    await sleep(100);
    const late = await request(port, { path: "/send", agent: false });
    assert.equal(late.status, 503);
    assert.equal(late.headers["access-control-allow-origin"], "*");
    const res = await send;
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true, delivered: true });
    const { signal } = await c.exited;
    assert.equal(signal, "SIGKILL"); // shutdownFlush.mjs: not process.exit(), which can deadlock
    assert.match(c.output(), /flushed/);
  } finally {
    c.child.kill("SIGKILL");
  }
});

test("e2e: a crash exits at once: the drain is not on that path", async () => {
  const c = startChild();
  try {
    const port = Number((await c.until(/port (\d+)/))[1]);
    const startedAt = Date.now();
    await request(port, { path: "/crash", method: "GET", agent: false }).catch(() => {});
    const { code } = await c.exited;
    assert.notEqual(code, 0);
    assert.notEqual(code, 143);
    assert.ok(Date.now() - startedAt < 3_000, `a crash took ${Date.now() - startedAt} ms to exit`);
    assert.doesNotMatch(c.output(), /flushed/);
  } finally {
    c.child.kill("SIGKILL");
  }
});

// ---- the wiring in index.mjs (booting the whole server in a test is not practical) -------------------------------------------

test("index.mjs routes every listener through the drain and drains before the flush", () => {
  const src = readFileSync(fileURLToPath(new URL("./index.mjs", import.meta.url)), "utf8");
  assert.equal((src.match(/httpDrain\.attach\(createServer\(httpDrain\.wrap\(handleRequest\)\)\)/g) ?? []).length, 2, "main and tailnet listener");
  assert.doesNotMatch(src, /createServer\(handleRequest\)/);
  assert.match(src, /installShutdownFlush\(\{\s*(?:\/\/[^\n]*\n\s*)*drain: \(\) => push\.drainAfterNews\(\(\) => httpDrain\?\.drain\(\)\)/);
  assert.match(src, /settleJsonWrites\(\)/);
});

test("the whole stop (drain deadline + socket grace + flush cap) fits systemd's existing 10 s TimeoutStopSec, so an unpatched unit still flushes before the SIGKILL", () => {
  assert.equal(DRAIN_DEADLINE_MS, 6_000);
  assert.ok(DRAIN_DEADLINE_MS + WS_CLOSE_GRACE_MS + SHUTDOWN_FLUSH_CAP_MS <= 10_000, `${DRAIN_DEADLINE_MS} + ${WS_CLOSE_GRACE_MS} + ${SHUTDOWN_FLUSH_CAP_MS}`);
});
