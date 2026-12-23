// What the coordinator's process tells its plugin (the machines): each result, before the server gets it, and a removal the server asks for.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { coordinatorProcess } from "../link/process.fixture.mjs";
import { until } from "../workers/rig.mjs";

test("a result reaches the plugin and carries its note to the server; a removal reaches it too", { timeout: 30000 }, async (t) => {
  const results = [];
  const { dir, coordinator } = coordinatorProcess(t, {
    plugin: fileURLToPath(new URL("./plugin.fixture.mjs", import.meta.url)),
    handlers: { result: (key, row) => void results.push({ key, note: row.note, outcome: row.outcome }) },
    config: (d) => ({ notes: join(d, "notes") }),
  });
  const { key } = await coordinator.submit({ jobId: "j1", attempt: 1, params: { kind: "job", convId: "conv-j1", projectId: "p", credMode: "edge", workdir: { source: "bundle", branch: "task/j1", baseSha: "a".repeat(40) }, session: { id: "ses_1", agent: "build", model: "m", ruleset: "job", prompt: { messageId: "msg_1", text: "go" } }, limits: { ceilingMs: 60000, stallMs: 60000 } } });
  await coordinator.stop(key);
  await until(() => results.length, 10000);
  assert.deepEqual(results, [{ key: "j1:1", note: "its machine is kept", outcome: "stopped" }]);
  assert.deepEqual(await coordinator.remove(key), { ok: true, note: "still kept" });
  assert.deepEqual(readFileSync(join(dir, "notes"), "utf8").trim().split("\n").map((l) => JSON.parse(l)), [{ result: "j1:1" }, { remove: "j1:1" }]);
});
