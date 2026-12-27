// The attached engine against a stand-in for OpenCode: what it reads, and what it never does (M3-N). The real engine: attached.e2e.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { createAttachedEngine } from "./attached.mjs";

const asked = []; // "METHOD path" of every request
let records = [];
let hang = false;
let server;
let url;
let service; // the process that stands for a running OpenCode

before(async () => {
  server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    if (hang) return;
    const u = new URL(req.url, "http://x");
    const send = (body) => res.end(JSON.stringify(body));
    if (u.pathname === "/api/session/ses_a") return send({ data: { id: "ses_a", location: { directory: "/work/a" } } });
    if (u.pathname === "/api/session/ses_a/message") {
      // as the engine: the cursor carries the order; the limit is the request's own
      const [order, from] = (u.searchParams.get("cursor") ?? `${u.searchParams.get("order")}:0`).split(":");
      const all = order === "desc" ? records.toReversed() : records;
      const end = Number(from) + Number(u.searchParams.get("limit"));
      return send({ data: all.slice(Number(from), end), cursor: end < all.length ? { next: `${order}:${end}` } : {} });
    }
    send({ data: [] });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
  service = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
});
after(() => {
  service.kill("SIGKILL");
  server.closeAllConnections();
  server.close();
});

const attached = (options = {}) => createAttachedEngine({ find: async () => ({ url, pid: service.pid, password: "p" }), version: () => "2.6.7", pageSize: 3, ...options });

test("start waits for the service's process and never spawns one", async () => {
  let looked = 0;
  const engine = attached({ find: async () => (++looked < 3 ? null : { url, pid: service.pid, password: "p" }) });
  assert.deepEqual(await engine.start(), { pid: service.pid });
  assert.equal(engine.info.version, "2.6.7");
  await assert.rejects(attached({ find: async () => null, startTimeoutMs: 300 }).start(), /did not answer/);
});

test("attach takes the same process only; alive asks the process, not the engine; stop, kill and reap leave it alone", async () => {
  const engine = attached();
  assert.equal(await engine.attach({ pid: service.pid + 1 }), false);
  assert.equal(await engine.attach({ pid: service.pid }), true);
  hang = true;
  const before = asked.length;
  assert.equal(await engine.alive(), true);
  assert.equal(asked.length, before, "a slow engine is not asked whether it lives");
  hang = false;
  engine.stop();
  await engine.kill();
  assert.equal(await engine.reapOrphans(["ses_a"]), 0);
  await new Promise((r) => setTimeout(r, 200)); // a signal would have ended it by now
  assert.equal(service.exitCode ?? service.signalCode, null); // still there
});

test("createSession only checks that the session is there, in the task's folder", async () => {
  const engine = attached();
  await engine.start();
  const from = asked.length;
  assert.equal(await engine.createSession({ id: "ses_a", directory: "/work/a" }), "ses_a");
  await assert.rejects(engine.createSession({ id: "ses_a", directory: "/work/b" }), /works in \/work\/a/);
  assert.ok(asked.slice(from).every((r) => r.startsWith("GET ")), asked.slice(from).join(", "));
});

test("with the last record known, only what is newer is read", async () => {
  const engine = attached();
  await engine.start();
  records = Array.from({ length: 30 }, (_, i) => ({ id: `msg_${i}`, type: "user" }));
  let from = asked.length;
  const newer = await engine.records("ses_a", { after: 27, afterId: "msg_27" });
  assert.deepEqual(newer.map((r) => [r.seq, r.record.id]), [[28, "msg_28"], [29, "msg_29"]]);
  assert.deepEqual(asked.slice(from), ["GET /api/session/ses_a/message?limit=3&order=desc"]);
  // further back than one page
  from = asked.length;
  assert.deepEqual((await engine.records("ses_a", { after: 25, afterId: "msg_25" })).map((r) => r.seq), [26, 27, 28, 29]);
  assert.equal(asked.length - from, 2);
  // the record is gone: the whole conversation, by place
  assert.deepEqual((await engine.records("ses_a", { after: 27, afterId: "gone" })).map((r) => r.seq), [28, 29]);
});
