// engine.mjs against a stand-in server: what the real engine does only for a moment (runner.e2e.mjs drives the real one).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEngine } from "./engine.mjs";

test("a session is made only once the engine knows its agent: a definition that just arrived is read a moment later", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-engine-"));
  const asked = [];
  let lists = 0;
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/api/agent") asked.push(`agent ${decodeURIComponent(req.url)}`), lists++;
    if (path === "/api/session") asked.push("session");
    res.end(JSON.stringify(path === "/api/agent" ? { data: lists < 3 ? [] : [{ id: "agent-dev" }] } : {}));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close(), rmSync(dir, { recursive: true, force: true })));
  const binary = join(dir, "opencode");
  writeFileSync(binary, "#!/bin/sh\necho 1.0.0\n");
  chmodSync(binary, 0o755);
  mkdirSync(join(dir, ".local", "state", "opencode"), { recursive: true });
  writeFileSync(join(dir, ".local", "state", "opencode", "service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, password: "p" }));
  const engine = createEngine({ binary, env: { HOME: dir }, cwd: dir, logFile: join(dir, "log") });
  assert.equal(await engine.attach(), true);
  await engine.createSession({ id: "ses_1", directory: "/work", agent: "agent-dev" });
  assert.deepEqual(asked, [...Array(3).fill("agent /api/agent?location[directory]=/work"), "session"]);
});

test("a session of another provider's model waits until the engine lists it; Claude's asks nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-engine-"));
  const asked = [];
  let lists = 0;
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/api/model") asked.push("model"), lists++;
    if (path === "/api/session") asked.push("session");
    const session = { data: { model: path === "/api/session/ses_1" ? { providerID: "acme", id: "m/1", variant: "high" } : { providerID: "anthropic", id: "claude-x" } } };
    res.end(JSON.stringify(path === "/api/model" ? { data: lists < 3 ? [] : [{ providerID: "acme", id: "m/1" }] } : session));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close(), rmSync(dir, { recursive: true, force: true })));
  const binary = join(dir, "opencode");
  writeFileSync(binary, "#!/bin/sh\necho 1.0.0\n");
  chmodSync(binary, 0o755);
  mkdirSync(join(dir, ".local", "state", "opencode"), { recursive: true });
  writeFileSync(join(dir, ".local", "state", "opencode", "service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, password: "p" }));
  const engine = createEngine({ binary, env: { HOME: dir }, cwd: dir, logFile: join(dir, "log") });
  assert.equal(await engine.attach(), true);
  await engine.createSession({ id: "ses_1", directory: "/work", model: "acme/m/1#high" });
  assert.deepEqual(asked.splice(0), ["model", "model", "model", "session"]);
  await engine.createSession({ id: "ses_2", directory: "/work", model: "anthropic/claude-x" });
  assert.deepEqual(asked, ["session"]);
});

test("only a ChatGPT plan's model gets the placeholder login, once; another route removes it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-engine-"));
  let baseURL = "https://chatgpt.com/backend-api/codex";
  let apiKey;
  let creds = [];
  const changes = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const path = req.url.split("?")[0];
      if (req.method === "POST" && path === "/api/credential") changes.push(JSON.parse(body)), (creds = [{ id: "cred_1", integrationID: "openai", label: JSON.parse(body).label }]);
      if (req.method === "DELETE") changes.push(path), (creds = []);
      res.end(JSON.stringify(path === "/api/model" ? { data: [{ providerID: "openai", id: "g", settings: { baseURL, apiKey } }] } : path === "/api/credential" ? { data: creds } : { data: { model: { providerID: "openai", id: "g" } } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close(), rmSync(dir, { recursive: true, force: true })));
  const binary = join(dir, "opencode");
  writeFileSync(binary, "#!/bin/sh\necho 1.0.0\n");
  chmodSync(binary, 0o755);
  mkdirSync(join(dir, ".local", "state", "opencode"), { recursive: true });
  writeFileSync(join(dir, ".local", "state", "opencode", "service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, password: "p" }));
  const engine = createEngine({ binary, env: { HOME: dir }, cwd: dir, logFile: join(dir, "log") });
  await engine.attach();
  const start = (id) => engine.createSession({ id, directory: "/work", model: "openai/g" });
  await start("ses_1");
  await start("ses_1");
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0].integrationID, changes[0].value.type, changes[0].value.access, changes[0].value.metadata], ["openai", "oauth", "placeholder-replaced-at-the-edge", { accountID: "placeholder-replaced-at-the-edge" }]);
  baseURL = "https://api.openai.com/v1";
  await start("ses_2");
  assert.deepEqual(changes.slice(1), ["/api/credential/cred_1"]);
  // on a server of the user's own: the login proxy stands for ChatGPT, and knows the workspace by its own placeholder
  [baseURL, apiKey] = ["http://127.0.0.1:8790/backend-api/codex", "manta-placeholder-of-this-workspace"];
  await start("ses_3");
  assert.equal(changes.at(-1).value?.access, "manta-placeholder-of-this-workspace");
  baseURL = "http://127.0.0.1:8790/v1";
  await start("ses_4");
  assert.equal(changes.at(-1), "/api/credential/cred_1");
});

/** An engine that leaves a session it already has as it is, model included, as the real one does. → the calls that switch it. */
async function sessionOn(t, model, { refuse } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-engine-"));
  const switches = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const path = req.url.split("?")[0];
      if (path === "/api/session/ses_1/model") {
        switches.push(JSON.parse(body));
        if (refuse) return res.writeHead(400).end(refuse);
        return res.writeHead(204).end();
      }
      const models = ["a", "b"].flatMap((providerID) => ["m", "n"].map((id) => ({ providerID, id })));
      res.end(JSON.stringify(path === "/api/model" ? { data: models } : path === "/api/session/ses_1" ? { data: { id: "ses_1", model } } : {}));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close(), rmSync(dir, { recursive: true, force: true })));
  const binary = join(dir, "opencode");
  writeFileSync(binary, "#!/bin/sh\necho 1.0.0\n");
  chmodSync(binary, 0o755);
  mkdirSync(join(dir, ".local", "state", "opencode"), { recursive: true });
  writeFileSync(join(dir, ".local", "state", "opencode", "service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, password: "p" }));
  const engine = createEngine({ binary, env: { HOME: dir }, cwd: dir, logFile: join(dir, "log") });
  assert.equal(await engine.attach(), true);
  return { start: (asked) => engine.createSession({ id: "ses_1", directory: "/work", model: asked }), switches };
}

for (const [what, had, asked, switched] of [
  ["another provider", { providerID: "a", id: "m" }, "b/n", { providerID: "b", id: "n" }],
  ["another model of the same provider", { providerID: "a", id: "m" }, "a/n", { providerID: "a", id: "n" }],
  ["only another variant", { providerID: "a", id: "m", variant: "low" }, "a/m#high", { providerID: "a", id: "m", variant: "high" }],
  ["no variant where it had one", { providerID: "a", id: "m", variant: "high" }, "a/m", { providerID: "a", id: "m" }],
]) {
  test(`a session that is there is switched to the model asked for: ${what}`, async (t) => {
    const { start, switches } = await sessionOn(t, had);
    await start(asked);
    assert.deepEqual(switches, [{ model: switched }]);
  });
}

test("a session already on the model asked for is not switched", async (t) => {
  const { start, switches } = await sessionOn(t, { providerID: "a", id: "m", variant: "default" });
  await start("a/m");
  await start({ providerID: "a", modelID: "m" });
  await start(undefined);
  assert.deepEqual(switches, []);
});

test("a switch the engine refuses fails the launch with its error", async (t) => {
  const { start } = await sessionOn(t, { providerID: "a", id: "m" }, { refuse: "no such model here" });
  await assert.rejects(start("b/n"), /POST \/api\/session\/ses_1\/model → 400 no such model here/);
});

test("an engine that stops answering is still there until its process group is ended", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-engine-"));
  let silent = false;
  const server = createServer((req, res) => (silent ? req.socket.destroy() : res.end("{}")));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  // stands for a wedged engine: its own process group, deaf to a polite request to stop
  const wedged = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise((r) => wedged.on("exit", (code, signal) => r(signal)));
  t.after(() => (wedged.kill("SIGKILL"), server.closeAllConnections(), server.close(), rmSync(dir, { recursive: true, force: true })));
  await new Promise((r) => wedged.stdout.once("data", r));
  const binary = join(dir, "opencode");
  writeFileSync(binary, "#!/bin/sh\necho 1.0.0\n");
  chmodSync(binary, 0o755);
  mkdirSync(join(dir, ".local", "state", "opencode"), { recursive: true });
  writeFileSync(join(dir, ".local", "state", "opencode", "service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: wedged.pid, password: "p" }));
  const engine = createEngine({ binary, env: { HOME: dir }, cwd: dir, logFile: join(dir, "log") });
  assert.equal(await engine.attach(), true);

  silent = true;
  assert.equal(await engine.alive(), false);
  assert.equal(engine.running(), true);

  await engine.kill();
  assert.throws(() => process.kill(wedged.pid, 0), { code: "ESRCH" }); // gone when it returns, not merely asked to go
  assert.equal(await exited, "SIGKILL");
  assert.equal(engine.running(), false);
});
