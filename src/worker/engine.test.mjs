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
    res.end(JSON.stringify(path === "/api/model" ? { data: lists < 3 ? [] : [{ providerID: "acme", id: "m/1" }] } : {}));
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
