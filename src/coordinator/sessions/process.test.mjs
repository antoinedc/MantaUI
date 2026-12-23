// The coordinator's process answers `/engine/*` for sessions, with the machines plugin loaded beside it.
import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { coordinatorProcess } from "../link/process.fixture.mjs";

test("the process answers the engine's API and the two lists, with a plugin loaded beside them", { timeout: 30000 }, async (t) => {
  const { coordinator } = coordinatorProcess(t, { plugin: fileURLToPath(new URL("./plugin.fixture.mjs", import.meta.url)) });
  await coordinator.ready();
  const { port, headers } = coordinator.engine();
  const call = (method, path) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, async (res) => {
        const chunks = [];
        for await (const c of res) chunks.push(c);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
      });
      req.on("error", reject);
      req.end();
    });
  assert.deepEqual(await call("GET", "/engine/_remote/sessions"), { status: 200, body: { sessions: [] } });
  assert.deepEqual(await call("GET", "/engine/_remote/pending"), { status: 200, body: { questions: [], permissions: [], commands: [] } });
  assert.equal((await call("GET", "/engine/api/session/ses_nothing")).body._tag, "SessionNotFoundError");
});
