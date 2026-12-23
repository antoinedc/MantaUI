// engine.mjs against a stand-in server: what the real engine does only for a moment (runner.e2e.mjs drives the real one).
import assert from "node:assert/strict";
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
