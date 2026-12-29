import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { checkRules, edgeRules, loginCheck, rotate } from "./edge.mjs";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";

const TOKEN = { token: "tok-1" };
const ROUTE = { domain: "api.example.com", path: "/v1/chat/completions", headers: { "x-tenant": "tenant-secret-1", authorization: "Bearer key-1" } };
const machine = async (f) => f.client.createVm({ slug: "a", tls: { rules: edgeRules({ token: "tok-1" }) } });

test("the login is added to POST /v1/messages on api.anthropic.com and nowhere else", () => {
  assert.deepEqual(edgeRules({ token: "tok-1" }), [
    { action: "allow", domain: "api.anthropic.com", source: {}, destination: { public: true }, match: { method: ["POST"], path: { exact: "/v1/messages" } }, transform: [{ headers: { authorization: "Bearer tok-1" } }] },
  ]);
});

test("a login that is empty or could add a header of its own is refused", () => {
  for (const token of ["", undefined, "a\r\nx-evil: 1"]) assert.throws(() => edgeRules({ token }), /no usable model login/);
});

test("rules are read back by header name, and a machine without its rule fails loudly", async () => {
  const f = createFakeFreestyle();
  const vm = await machine(f);
  await checkRules(f.client, vm.id, TOKEN);
  f.rules.clear();
  await assert.rejects(checkRules(f.client, vm.id, TOKEN), /no login rule for api\.anthropic\.com/);
});

test("a rule read back without the path limit or the header is refused", async () => {
  for (const damage of [(r) => delete r.match, (r) => (r.transform = [{ headers: { "x-other": "v" } }]), (r) => (r.match.path.exact = "/v1")]) {
    const f = createFakeFreestyle();
    const vm = await machine(f);
    damage([...f.rules.values()][0]);
    await assert.rejects(checkRules(f.client, vm.id, TOKEN), /not the one asked for/);
  }
});

test("a refreshed token replaces the machine's rule in place", async () => {
  const f = createFakeFreestyle();
  const vm = await machine(f);
  const before = [...f.rules.keys()];
  await rotate(f.client, vm.id, { token: "tok-2" });
  assert.deepEqual([...f.rules.keys()], before);
  const [rule] = f.rules.values();
  assert.equal(rule.transform[0].headers.authorization, "Bearer tok-2");
  assert.deepEqual(rule.source, { vmId: vm.id });
});

test("rotating on a machine with no rule fails instead of adding one", async () => {
  const f = createFakeFreestyle();
  const vm = await f.client.createVm({ slug: "b" });
  await assert.rejects(rotate(f.client, vm.id, { token: "tok-2" }), /no login rule/);
  assert.equal(f.rules.size, 0);
});

/** The real command, run by a shell, its address swapped for a local stand-in's. */
async function runCheck(url, login = TOKEN) {
  const command = loginCheck(login).replace(login.domain ? `https://${login.domain}` : "https://api.anthropic.com", url);
  assert.ok(command.includes(url));
  const { stdout, stderr } = await promisify(execFile)("sh", ["-c", command]);
  assert.doesNotMatch(stdout + stderr, /placeholder|bearer|authorization|anthropic-/i, "no header is printed");
  return stdout.trim();
}
async function standIn(t, status) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(status).end('{"error":"never printed"}');
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test("the login check sends an empty call with the placeholder, and passes on any answer but 401", async (t) => {
  const at = await standIn(t, 400);
  assert.equal(await runCheck(at.url), "");
  const [call] = at.seen;
  assert.deepEqual([call.method, call.url, call.body], ["POST", "/v1/messages", "{}"]);
  assert.equal(call.headers.authorization, "Bearer placeholder-replaced-at-the-edge");
  assert.equal(call.headers["anthropic-version"], "2023-06-01");
  assert.equal(call.headers["anthropic-beta"], "oauth-2025-04-20");
});

test("the login check fails on a 401, with the status and the address", async (t) => {
  const at = await standIn(t, 401);
  assert.equal(await runCheck(at.url), "HTTP status 401, address 127.0.0.1");
});

test("the login check fails when nothing answers", async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  assert.match(await runCheck(`http://127.0.0.1:${port}`), /^HTTP status 000, address/);
});

test("a route's rule is POST to its exact path with all its headers", () => {
  assert.deepEqual(edgeRules(ROUTE), [
    { action: "allow", domain: "api.example.com", source: {}, destination: { public: true }, match: { method: ["POST"], path: { exact: "/v1/chat/completions" } }, transform: [{ headers: { "x-tenant": "tenant-secret-1", authorization: "Bearer key-1" } }] },
  ]);
});

test("a route that could add a header of its own, or name another host, is refused", () => {
  for (const over of [{ headers: {} }, { headers: { "x-a": "v\r\nx-evil: 1" } }, { headers: { "x a": "v" } }, { domain: "a.com/x" }, { path: "v1" }]) assert.throws(() => edgeRules({ ...ROUTE, ...over }), /no usable model login/);
});

test("another provider replaces the whole rule, and the old key is gone", async () => {
  const f = createFakeFreestyle();
  const vm = await machine(f);
  const before = [...f.rules.keys()];
  await rotate(f.client, vm.id, ROUTE);
  assert.deepEqual([...f.rules.keys()], before);
  const [rule] = f.rules.values();
  assert.deepEqual([rule.domain, rule.match.path.exact, rule.source], ["api.example.com", "/v1/chat/completions", { vmId: vm.id }]);
  assert.doesNotMatch(JSON.stringify(rule), /tok-1/);
  await checkRules(f.client, vm.id, ROUTE);
  await assert.rejects(checkRules(f.client, vm.id, TOKEN), /not the one asked for/);
});

test("a rule read back without one of the route's headers is refused", async () => {
  const f = createFakeFreestyle();
  const vm = await f.client.createVm({ slug: "r", tls: { rules: edgeRules(ROUTE) } });
  delete [...f.rules.values()][0].transform[0].headers["x-tenant"];
  await assert.rejects(checkRules(f.client, vm.id, ROUTE), /not the one asked for/);
});

test("a route's check is an empty call to its path with placeholders and a session, no secret", async (t) => {
  const at = await standIn(t, 400);
  assert.equal(await runCheck(at.url, ROUTE), "");
  const [call] = at.seen;
  assert.deepEqual([call.method, call.url, call.body], ["POST", "/v1/chat/completions", "{}"]);
  assert.equal(call.headers.authorization, "Bearer placeholder-replaced-at-the-edge");
  assert.ok(call.headers["x-opencode-session"]);
  assert.doesNotMatch(loginCheck(ROUTE), /key-1|tenant-secret/);
});

for (const status of [401, 403]) {
  test(`a route's check fails on a ${status}`, async (t) => {
    const at = await standIn(t, status);
    assert.equal(await runCheck(at.url, ROUTE), `HTTP status ${status}, address 127.0.0.1`);
  });
}

test("Google's check sends no key header, so that a call the edge added nothing to is refused", async (t) => {
  const at = await standIn(t, 400);
  await runCheck(at.url, { domain: "g.example.com", path: "/v1beta/interactions", headers: { "x-goog-api-key": "key-1" } });
  assert.equal(at.seen[0].headers["x-goog-api-key"], undefined);
});
