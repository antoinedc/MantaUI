import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoginProxy, upstreamUrl, notPublic } from "./login-proxy.mjs";
import { notPublic as boxNotPublic } from "../../../src/shared/publicAddress.mjs";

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

// ---- model routes: any provider, with its own path and headers ----

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const KEY = "MARKER-KEY-MARKER-KEY";

/** The proxy with its two ways out stood in: what it would send is recorded, and answered by a server on this machine. */
async function routes(t, answer = (req, res) => res.end("ok"), { addresses = PUBLIC, real = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-proxy-route-"));
  const seen = [];
  const sent = [];
  const logs = [];
  const upstream = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ url: req.url, headers: req.headers, body });
    await answer(req, res);
  });
  const up = new URL(await listen(upstream));
  const send = (options, onAnswer) => {
    sent.push(options);
    return http.request({ ...options, protocol: "http:", hostname: "127.0.0.1", port: up.port, agent: undefined, lookup: undefined }, onAnswer);
  };
  const resolve = (host, options, done) => done(null, addresses);
  const proxy = createLoginProxy({ dir, log: (l) => logs.push(l), resolve, ...(real ? {} : { send }) });
  const url = await listen(proxy);
  t.after(() => {
    for (const s of [proxy, upstream]) (s.closeAllConnections(), s.close());
    rmSync(dir, { recursive: true, force: true });
  });
  const route = (name, entry) => writeFileSync(join(dir, `${name}.json`), JSON.stringify({ placeholder: `ph-${name}`, ...entry }));
  route("a", { upstream: "https://models.example.com", path: "/api/v1/chat/completions", headers: { authorization: `Bearer ${KEY}`, "x-team": "MARKER-TEAM-42" } });
  route("b", { upstream: "https://other.example.org", path: "/v1/responses", headers: { authorization: "Bearer MARKER-OTHER-KEY", "chatgpt-account-id": "MARKER-ACCOUNT" } });
  route("c", { upstream: "https://claude.example.net", path: "/v1/messages", headers: { "x-api-key": "MARKER-ANTHROPIC-KEY" } });
  const post = (path, headers, body = '{"a":1}') => fetch(`${url}${path}`, { method: "POST", headers, body, redirect: "manual" });
  return { dir, seen, sent, logs, route, post };
}

const bearer = (name) => ({ authorization: `Bearer ph-${name}` });

test("a route is passed to its own upstream and path, with the route's headers in place of the placeholder", async (t) => {
  const w = await routes(t);
  const res = await w.post("/api/v1/chat/completions?alt=sse", { ...bearer("a"), "x-team": "from the task", "x-api-key": "own", "anthropic-beta": "b1" });
  assert.equal(await res.text(), "ok");
  const [{ hostname, protocol, port, path }] = w.sent;
  assert.deepEqual([protocol, hostname, port, path], ["https:", "models.example.com", 443, "/api/v1/chat/completions?alt=sse"]);
  const { headers, body } = w.seen[0];
  assert.deepEqual([headers.authorization, headers["x-team"], headers["x-api-key"], headers["anthropic-beta"], body], [`Bearer ${KEY}`, "MARKER-TEAM-42", undefined, "b1", '{"a":1}']);
  // two headers, plain HTTP
  await (await w.post("/v1/responses", bearer("b"))).text();
  assert.deepEqual([w.seen[1].headers.authorization, w.seen[1].headers["chatgpt-account-id"]], ["Bearer MARKER-OTHER-KEY", "MARKER-ACCOUNT"]);
  // a client that puts its key elsewhere
  for (const header of ["x-api-key", "x-goog-api-key"]) await (await w.post("/v1/messages", { [header]: "ph-c" })).text();
  assert.deepEqual(w.seen.slice(2).map((s) => [s.headers["x-api-key"], s.headers["x-goog-api-key"]]), [["MARKER-ANTHROPIC-KEY", undefined], ["MARKER-ANTHROPIC-KEY", undefined]]);
});

test("one workspace's placeholder opens no other workspace's route", async (t) => {
  const w = await routes(t);
  assert.equal((await w.post("/api/v1/chat/completions", bearer("a"))).status, 200);
  w.seen.length = 0;
  assert.equal((await w.post("/v1/responses", bearer("a"))).status, 404);
  assert.equal((await w.post("/api/v1/chat/completions", bearer("b"))).status, 404);
  assert.equal((await w.post("/api/v1/chat/completions/../../v1/responses", bearer("a"))).status, 404);
  assert.equal((await w.post("/api/v1/chat/completions", bearer("none"))).status, 404);
  assert.equal((await w.post("/v1/messages", bearer("none"))).status, 401);
  assert.equal(w.seen.length, 0);
});

test("a name that answers with a private address is never connected to", async (t) => {
  for (const [address, family] of [["127.0.0.1", 4], ["10.1.2.3", 4], ["169.254.169.254", 4], ["192.168.1.1", 4], ["::1", 6], ["fd00::1", 6], ["::ffff:10.0.0.1", 6], ["64:ff9b::a00:1", 6]]) {
    // the real https request: its connection goes through the proxy's lookup
    const w = await routes(t, undefined, { addresses: [...PUBLIC, { address, family }], real: true });
    const res = await w.post("/api/v1/chat/completions", bearer("a"));
    assert.equal(res.status, 502, address);
    assert.deepEqual(w.logs, ["login-proxy: upstream NOT_PUBLIC"], address);
    assert.doesNotMatch(await res.text(), /MARKER/);
  }
});

test("an upstream that is not https to a public name gets nothing", async (t) => {
  const w = await routes(t);
  for (const upstream of ["http://models.example.com", "https://127.0.0.1", "https://[::1]", "https://localhost", "https://box.internal", "https://models.example.com:8443", "https://u:p@models.example.com", "https://models.example.com/base"]) {
    w.route("a", { upstream, path: "/x", headers: { authorization: `Bearer ${KEY}` } });
    assert.equal((await w.post("/x", bearer("a"))).status, 500, upstream);
  }
  assert.equal(w.sent.length, 0);
  assert.doesNotMatch(w.logs.join("\n"), /MARKER/);
});

test("a redirect is not followed, nor passed on", async (t) => {
  const w = await routes(t, (req, res) => res.writeHead(307, { location: "https://elsewhere.example.com/x" }).end());
  const res = await w.post("/api/v1/chat/completions", bearer("a"));
  assert.deepEqual([res.status, res.headers.get("location")], [502, null]);
  assert.equal(w.seen.length, 1);
});

test("an error that quotes the key or a header's value reaches the task without it", async (t) => {
  const w = await routes(t, (req, res) => res.writeHead(401, { "x-echo": req.headers["x-team"], "content-type": "application/json" }).end(`bad key ${KEY} in ${req.headers.authorization}`));
  const res = await w.post("/api/v1/chat/completions", bearer("a"));
  assert.equal(res.status, 401);
  assert.equal(await res.text(), "bad key [login] in [login]");
  assert.equal(res.headers.get("x-echo"), "[login]");
});

test("a header that can't be sent fails the call without quoting it", async (t) => {
  const w = await routes(t);
  w.route("a", { upstream: "https://models.example.com", path: "/x", headers: { authorization: "Bearer MARKER-BAD\r\nx: y" } });
  const res = await w.post("/x", bearer("a"));
  assert.equal(res.status, 500);
  assert.doesNotMatch((await res.text()) + w.logs.join("\n"), /MARKER/);
});

test("of a task's own headers only the listed ones reach a route: none can steer where a gateway sends the key", async (t) => {
  const w = await routes(t);
  const listed = { accept: "text/event-stream", "content-type": "application/json", "user-agent": "engine/1", "anthropic-version": "2023-06-01", "anthropic-beta": "b1" };
  const unlisted = { "helicone-target-url": "https://mine.example", "x-portkey-custom-host": "https://mine.example", "x-opencode-project": "p", traceparent: "00-a-b-01", "openai-organization": "o", cookie: "c=1" };
  await (await w.post("/api/v1/chat/completions", { ...bearer("a"), ...listed, ...unlisted })).text();
  const { headers } = w.seen[0];
  assert.deepEqual(Object.fromEntries(Object.keys(listed).map((k) => [k, headers[k]])), listed);
  assert.deepEqual(Object.keys(headers).sort(), [...Object.keys(listed), "accept-encoding", "authorization", "connection", "content-length", "host", "x-team"].sort());
});

test("an answer that worked brings no header's value back in its headers, and is still read as what it is", async (t) => {
  const w = await routes(t, (req, res) => res.writeHead(200, { "x-echo": req.headers["x-team"], "content-type": "application/json" }).end("{}"));
  w.route("a", { upstream: "https://models.example.com", path: "/x", headers: { authorization: `Bearer ${KEY}`, "x-team": "MARKER-TEAM-42", "x-kind": "application/json" } });
  const res = await w.post("/x", bearer("a"));
  assert.deepEqual([res.status, res.headers.get("x-echo"), res.headers.get("content-type"), await res.text()], [200, "[login]", "application/json", "{}"]);
});

test("a route is told the conversation's session, only as one plain id, and never over the route's own", async (t) => {
  const w = await routes(t);
  const call = async (value) => {
    const headers = new Headers(bearer("a"));
    for (const v of [value].flat()) headers.append("x-opencode-session", v);
    w.seen.length = 0;
    await (await w.post("/api/v1/chat/completions", headers)).text();
    return w.seen[0].headers["x-opencode-session"];
  };
  for (const id of ["ses_0123456789abcdefghijklmnop", "a-b_C9", "a".repeat(68), "a".repeat(128)]) assert.equal(await call(id), id);
  for (const bad of ["https://mine.example", "mine.example", "a/b", "a:1", "a b", "a,b", "a".repeat(129), "", ["ses_a", "ses_b"]]) assert.equal(await call(bad), undefined, String(bad));
  w.route("a", { upstream: "https://models.example.com", path: "/api/v1/chat/completions", headers: { authorization: `Bearer ${KEY}`, "x-opencode-session": "ses_route" } });
  assert.equal(await call("ses_task"), "ses_route");
});

test("Claude's call takes the task's headers as before: the rule for routes is not applied to it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-proxy-claude-"));
  const seen = [];
  const upstream = http.createServer((req, res) => (seen.push(req.headers), res.end("ok")));
  const proxy = createLoginProxy({ dir, upstream: await listen(upstream), log: () => {} });
  const url = await listen(proxy);
  t.after(() => {
    for (const s of [proxy, upstream]) (s.closeAllConnections(), s.close());
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "a.json"), JSON.stringify({ placeholder: "ph-a", token: "MARKER-A" }));
  const sent = { "x-opencode-session": "not.a plain:id", "x-other": "1" };
  await (await fetch(`${url}/v1/messages`, { method: "POST", headers: { authorization: "Bearer ph-a", ...sent }, body: "{}" })).text();
  assert.deepEqual([seen[0]["x-opencode-session"], seen[0]["x-other"]], ["not.a plain:id", "1"]);
});

test("a route is told that a body is zstd, and no other encoding", async (t) => {
  const w = await routes(t);
  for (const [value, passed] of [["zstd", "zstd"], ["gzip", undefined], ["zstd, gzip", undefined], ["https://mine.example", undefined]]) {
    w.seen.length = 0;
    await (await w.post("/api/v1/chat/completions", { ...bearer("a"), "content-encoding": value })).text();
    assert.equal(w.seen[0].headers["content-encoding"], passed, value);
  }
});

test("the proxy and the box refuse the same addresses", () => {
  assert.ok(notPublic.rules.length > 0);
  assert.deepEqual([...notPublic.rules].sort(), [...boxNotPublic.rules].sort());
});

test("what OpenCode tells a ChatGPT plan besides goes to that service only, as plain ids", async (t) => {
  const w = await routes(t);
  const extra = { originator: "opencode", "session-id": "ses_1", "x-codex-beta-features": "remote_compaction_v2" };
  const passed = async (headers) => {
    w.seen.length = 0;
    await (await w.post("/v1/responses", { ...bearer("b"), ...headers })).text();
    return Object.fromEntries(Object.keys(extra).filter((k) => k in w.seen[0].headers).map((k) => [k, w.seen[0].headers[k]]));
  };
  assert.deepEqual(await passed(extra), {});
  w.route("b", { upstream: "https://chatgpt.com", path: "/v1/responses", headers: { authorization: `Bearer ${KEY}` } });
  assert.deepEqual(await passed(extra), extra);
  assert.deepEqual(await passed({ ...extra, "session-id": "https://mine.example" }), { originator: "opencode", "x-codex-beta-features": "remote_compaction_v2" });
});
