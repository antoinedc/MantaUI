import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoginProxy, upstreamUrl } from "./login-proxy.mjs";

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));

async function world(t, answer) {
  const dir = mkdtempSync(join(tmpdir(), "manta-proxy-"));
  const seen = [];
  const logs = [];
  const upstream = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ url: req.url, headers: req.headers, body });
    await answer(req, res);
  });
  const up = await listen(upstream);
  const proxy = createLoginProxy({ dir, upstream: up, log: (l) => logs.push(l) });
  const url = await listen(proxy);
  t.after(() => {
    for (const s of [proxy, upstream]) (s.closeAllConnections(), s.close());
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "a.json"), JSON.stringify({ placeholder: "ph-a", token: "MARKER-A" }));
  writeFileSync(join(dir, "b.json"), JSON.stringify({ placeholder: "ph-b", token: "MARKER-B" }));
  const post = (placeholder, path = "/v1/messages?beta=true", method = "POST") =>
    fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${placeholder}`, "x-api-key": "nope", "anthropic-beta": "b1" }, ...(method === "POST" ? { body: '{"a":1}' } : {}) });
  return { dir, seen, logs, post };
}

test("the placeholder is swapped for that workspace's login; the rest of the call is passed on; a renewal is used at once", async (t) => {
  const w = await world(t, (req, res) => res.writeHead(429, { "retry-after": "7" }).end("slow down"));
  const res = await w.post("ph-b");
  assert.deepEqual([res.status, res.headers.get("retry-after"), await res.text()], [429, "7", "slow down"]);
  assert.equal(w.seen[0].url, "/v1/messages?beta=true");
  assert.equal(w.seen[0].headers.authorization, "Bearer MARKER-B");
  assert.equal(w.seen[0].headers["x-api-key"], undefined);
  assert.equal(w.seen[0].headers["anthropic-beta"], "b1");
  assert.equal(w.seen[0].body, '{"a":1}');
  writeFileSync(join(w.dir, "b.json"), JSON.stringify({ placeholder: "ph-b", token: "MARKER-B2" }));
  await (await w.post("ph-b")).text();
  assert.equal(w.seen[1].headers.authorization, "Bearer MARKER-B2");
});

test("an unknown placeholder, another path and another method reach nothing", async (t) => {
  const w = await world(t, (req, res) => res.end("x"));
  assert.equal((await w.post("ph-none")).status, 401);
  assert.equal((await w.post("MARKER-A")).status, 401);
  assert.equal((await w.post("ph-a", "/v1/organizations")).status, 404);
  assert.equal((await w.post("ph-a", "/v1/messages/../oauth/token")).status, 404);
  assert.equal((await w.post("ph-a", "/v1/messages", "GET")).status, 404);
  assert.equal(w.seen.length, 0);
});

test("the answer streams", { timeout: 10_000 }, async (t) => {
  let finish;
  const w = await world(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: one\n\n");
    finish = () => res.end("data: two\n\n");
  });
  const reader = (await w.post("ph-a")).body.getReader();
  const first = await reader.read(); // arrives while the upstream has not ended
  assert.match(Buffer.from(first.value).toString(), /one/);
  finish();
  assert.match(Buffer.from((await reader.read()).value).toString(), /two/);
});

test("a login file that can't be parsed fails the call without quoting it anywhere", async (t) => {
  const w = await world(t, (req, res) => res.end("x"));
  writeFileSync(join(w.dir, "0.json"), '{"token":"MARKER-BROKEN');
  const res = await w.post("ph-a");
  assert.equal(res.status, 500);
  assert.doesNotMatch((await res.text()) + w.logs.join("\n"), /MARKER/);
});

test("the login only ever goes to Anthropic (or a stand-in on this machine)", () => {
  assert.equal(upstreamUrl().origin, "https://api.anthropic.com");
  assert.throws(() => upstreamUrl("https://example.com"));
  assert.throws(() => upstreamUrl("http://api.anthropic.com"));
});

test("started as the service starts it (through the `current` link, on the socket systemd holds), it serves", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-proxy-link-"));
  symlinkSync(fileURLToPath(new URL(".", import.meta.url)), join(dir, "current"));
  const socket = net.createServer();
  const url = await listen(socket);
  const child = spawn(process.execPath, [join(dir, "current", "login-proxy.mjs")], { env: { LISTEN_FDS: "1" }, stdio: ["ignore", "inherit", "inherit", socket._handle] });
  socket.close();
  t.after(() => {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  const res = await fetch(`${url}/x`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 404);
});
