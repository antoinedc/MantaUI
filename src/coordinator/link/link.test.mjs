import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createSqliteStore } from "../store/sqliteStore.mjs";
import { startCoordinator } from "./client.mjs";
import { coordinatorProcess } from "./process.fixture.mjs";
import { createLinkServer } from "./serve.mjs";
import { machine, sleep, startStack, until } from "./load.mjs";

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const config = (dir) => ({ dbPath: join(dir, "c.sqlite"), api: "http://127.0.0.1:9", accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" } });

for (const victim of ["the coordinator process", "the server"]) {
  test(`kill -9 ${victim} while machines send: nothing acknowledged is lost, nothing twice, one result each`, { timeout: 90_000 }, async (t) => {
    const dir = temp(t);
    const stack = await startStack(dir);
    const machines = [await machine(stack, dir, 1), await machine(stack, dir, 2), await machine(stack, dir, 3)];
    t.after(() => (machines.forEach((m) => m.close()), stack.child.kill("SIGKILL")));
    let sending = true;
    const pumps = machines.map(async (m) => {
      while (sending) {
        await m.send();
        await sleep(3);
      }
    });
    for (let round = 0; round < 2; round++) {
      await sleep(400);
      const acked = machines.map((m) => m.journal.ackedSeq());
      const first = await stack.coordinatorPid();
      if (victim === "the server") {
        stack.child.kill("SIGKILL");
        await until(() => { try { process.kill(first, 0); return false; } catch { return true; } }); // its child ends with it
        await stack.start();
      } else {
        process.kill(first, "SIGKILL");
      }
      await until(() => machines.every((m, i) => m.journal.ackedSeq() > acked[i] + 5));
    }
    sending = false;
    await Promise.all(pumps);
    for (const m of machines) await m.finish();
    await until(() => new Set(stack.notes().filter((n) => n.type === "result").map((n) => n.key)).size === 3);
    await until(() => machines.every((m) => m.journal.pending().length === 0));
    // the server notes a result before the coordinator has stored that it was taken
    const live = new DatabaseSync(stack.dbPath, { readOnly: true });
    await until(() => live.prepare("SELECT count(*) AS n FROM result WHERE delivered = 0").get().n === 0);
    live.close();
    stack.child.kill("SIGKILL");
    await sleep(500);
    const store = createSqliteStore(stack.dbPath);
    for (const m of machines) {
      const parts = store.parts(`conv-${m.jobId}`);
      assert.deepEqual(parts.map((p) => p.messageSeq), Array.from({ length: m.sent() }, (_, i) => i + 1), `${m.jobId}: every part, once`);
      assert.equal(store.getRun(`${m.jobId}:1`).run.outcome, "done");
    }
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM result").get().n, 3);
    assert.equal(store.undelivered().length, 0);
    t.diagnostic(`${machines.reduce((n, m) => n + m.sent(), 0)} parts through two kills`);
    store.close();
  });
}

test("through the server: the worker routes, the forge fetch, a tool call with the minted token, and results and usage until taken", { timeout: 60_000 }, async (t) => {
  const dir = temp(t);
  const repo = join(dir, "project");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  execFileSync("git", ["init", "--quiet", "-b", "main", repo]);
  git("commit", "--quiet", "--allow-empty", "-m", "one");
  const baseSha = git("rev-parse", "HEAD");
  const stack = await startStack(dir, { forge: { repo, branch: "main" }, failFirst: true });
  const m = await machine(stack, dir, 1, { workdir: { baseSha, localPath: repo } });
  t.after(() => (m.close(), stack.child.kill("SIGKILL")));

  const bundle = await new Promise((resolve) => request({ port: stack.port, path: "/worker/v1/runs/j1/1/latest.bundle", headers: { authorization: `Worker ${m.credential}` } }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c)).on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("latin1") }));
  }).end());
  assert.equal(bundle.status, 200, bundle.text);
  assert.ok(bundle.text.includes(`${baseSha} refs/heads/main`));
  assert.deepEqual(stack.notes().filter((n) => n.type === "forge").map((n) => n.directory), [repo]);

  await m.send(); // the call is checked against what is stored
  m.core.health({ jobId: "j1", attempt: 1, epoch: 1, health: { v: 1, at: 7 } });
  await until(() => stack.notes().some((n) => n.type === "health"), 10_000);
  assert.deepEqual(stack.notes().filter((n) => n.type === "health"), [{ type: "health", key: "j1:1", health: { v: 1, at: 7 } }]);
  const answer = await m.core.toolCall({ callId: "c1", convId: "conv-j1", method: "POST", path: "/api/progress", payload: { sessionID: "lie", label: "l" } });
  assert.deepEqual(answer, { status: 200, body: { ok: true } });
  assert.deepEqual(stack.notes().filter((n) => n.type === "api"), [{ type: "api", url: "/api/progress", body: { label: "l", sessionID: "ses_j1" }, elsewhere: [false, false, false, false] }]);

  // a subagent's session is checked against the box's own, over the link
  for (const [sessionId, status] of [["ses_boxchat", undefined], ["ses_sub", 200]]) {
    const convId = await m.core.child("conv-j1", { sessionId });
    const r = await m.core.toolCall({ callId: `c-${sessionId}`, convId, method: "POST", path: "/api/progress", payload: { label: "l" } });
    assert.equal(r.status, status, JSON.stringify(r));
  }
  assert.deepEqual(stack.notes().filter((n) => n.type === "box-session").map((n) => n.sessionId), ["ses_boxchat", "ses_sub"]);

  await m.core.emit("job.usage", { jobId: "j1", attempt: 1, epoch: 1, usageSeq: 1, model: "m", tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 } });
  await m.finish();
  const of = (type) => stack.notes().filter((n) => n.type === type).length;
  await until(() => of("result") === 1 && of("usage") === 1, 20_000);
  assert.equal(of("refused-result"), 1);
  assert.equal(of("refused-usage"), 1);
  await sleep(6000); // past the next resend
  assert.deepEqual([of("result"), of("usage")], [1, 1], "taken once, never sent again");
});

test("every link route needs the secret; only the tool token passes the server's allowlisted routes; closing leaves no process", async (t) => {
  const dir = temp(t);
  const coordinator = startCoordinator({ config: config(dir), log: () => {} });
  t.after(() => coordinator.close());
  await coordinator.ready();
  const { port, secret } = coordinator.link();
  const get = (path, headers = {}, method = "GET") => new Promise((resolve) => request({ port, path, method, headers }, (res) => (res.resume(), resolve(res.statusCode))).end());
  for (const [method, path] of [["GET", "/events"], ["POST", "/runs"], ["POST", "/runs/j:1/stop"], ["POST", "/settings"], ["POST", "/login"], ["POST", "/events/ack"], ["POST", "/answered"], ["GET", "/engine/x"], ["POST", "/worker/v1/enroll"]]) {
    assert.equal(await get(path, {}, method), 401, path);
    assert.equal(await get(path, { "x-manta-link": "x".repeat(secret.length) }, method), 401, path);
  }
  assert.equal(await get("/nothing", { "x-manta-link": secret }), 404);
  assert.equal(coordinator.authorizes({ method: "POST", url: "/api/progress", headers: { authorization: `Bearer ${"x".repeat(43)}` } }), false);
  const refused = await coordinator.submit({ jobId: "j", attempt: 1, params: {} });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /offer/);
  // with nothing here to apply a login, the server's call must fail
  await assert.rejects(coordinator.login({ key: "j:1", token: "MARKER-t" }), /nothing here takes a login/);
  const pid = coordinator.child().pid;
  await coordinator.close();
  assert.throws(() => process.kill(pid, 0));
});

test("with servers of the user's own, the server can ask who holds a job and what each server does, and name the ones it lists", { timeout: 30_000 }, async (t) => {
  const dir = temp(t);
  const plugin = fileURLToPath(new URL("../runs/ownPlugin.mjs", import.meta.url));
  const machines = { url: "https://box.example", box: "b", stateFile: join(dir, "m.json"), releaseRoot: dir, settings: { projects: {} }, own: { servers: [{ id: "s1", address: "https://box.example" }] } };
  const link = startCoordinator({ config: { ...config(dir), plugin, machines }, log: () => {} });
  t.after(() => link.close());
  assert.equal(await link.holder("j1"), null);
  assert.deepEqual(await link.ownServers(), { s1: { running: 0, unsaved: [], copies: 0, lostAt: null } });
  await link.ownListed([]);
  assert.deepEqual(await link.ownServers(), {}, "a server the box lists no more is forgotten");
  assert.equal(existsSync(join(dir, "coordinator-own-servers.json")), false);
});

test("a question about a server's room says when it is for a model route", { timeout: 30_000 }, async (t) => {
  const plugin = fileURLToPath(new URL("./testPlugin.fixture.mjs", import.meta.url));
  const link = startCoordinator({ config: { ...config(temp(t)), plugin }, log: () => {} });
  t.after(() => link.close());
  const server = { id: "s1", address: "https://box.example" };
  assert.deepEqual(await link.capacity("p", { ...server, route: true }), { projectId: "p", server: { ...server, route: true } });
  assert.deepEqual(await link.capacity("p", server), { projectId: "p", server });
});

test("a login is answered ok only when something applied it", async (t) => {
  let applied = true;
  const got = [];
  const { server } = createLinkServer({ secret: "s", store: { usageOwed: () => [] }, core: () => ({}), gateway: () => ({ handleHttp: async () => false }), plugin: () => ({ login: async (l) => (got.push(l), applied) }), log: () => {} });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const post = async () => (await fetch(`http://127.0.0.1:${server.address().port}/login`, { method: "POST", headers: { "x-manta-link": "s" }, body: JSON.stringify({ key: "j:1", token: "tok" }) })).status;
  assert.equal(await post(), 200);
  applied = false;
  assert.equal(await post(), 404);
  assert.deepEqual(got[0], { key: "j:1", token: "tok" });
});

test("a text with the Unicode line and paragraph separators reaches the server whole", { timeout: 30_000 }, async (t) => {
  const got = [];
  let connected = false;
  const { coordinator } = coordinatorProcess(t, { plugin: fileURLToPath(new URL("./testPlugin.fixture.mjs", import.meta.url)), handlers: { connected: () => (connected = true), conv: (e) => got.push(e.text) } });
  await coordinator.ready();
  await until(() => connected);
  const { port, headers } = coordinator.engine();
  const say = "one\u2028two\u2029three";
  const res = await fetch(`http://127.0.0.1:${port}/engine/say`, { method: "POST", headers, body: JSON.stringify({ say }) });
  assert.equal(await res.json(), true);
  await until(() => got.length > 0, 5000);
  assert.deepEqual(got, [say]);
});

test("off: importing the link starts no process and writes nothing", async (t) => {
  const dir = temp(t);
  const before = process.getActiveResourcesInfo().filter((r) => /Process|TCPServer/.test(r)).length;
  await import("./client.mjs");
  assert.equal(process.getActiveResourcesInfo().filter((r) => /Process|TCPServer/.test(r)).length, before);
  assert.deepEqual(readdirSync(dir), []);
});
