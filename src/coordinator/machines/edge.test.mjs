import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { checkRules, edgeRules, loginCheck, HOSTS, OPENCODE_GO, rotate } from "./edge.mjs";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";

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
  await checkRules(f.client, vm.id);
  f.rules.clear();
  await assert.rejects(checkRules(f.client, vm.id), /no login rule for api\.anthropic\.com/);
});

test("a rule read back without the path limit or the header is refused", async () => {
  for (const damage of [(r) => delete r.match, (r) => (r.transform = [{ headers: { "x-other": "v" } }]), (r) => (r.match.path.exact = "/v1")]) {
    const f = createFakeFreestyle();
    const vm = await machine(f);
    damage([...f.rules.values()][0]);
    await assert.rejects(checkRules(f.client, vm.id), /not the one asked for/);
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
async function runCheck(url) {
  const command = loginCheck(HOSTS).replace("https://api.anthropic.com", url);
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

test("only calls to Claude are checked", () => {
  assert.equal(loginCheck(OPENCODE_GO), null);
});
