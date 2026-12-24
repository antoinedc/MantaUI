// Each source of workers loads its own part (M3-N): the local worker alone needs no public address, key or machines' plugin.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { _setWorkerTestOverrides, createWorkers } from "./workers.mjs";

test("local alone: the coordinator starts without machines; off: nothing starts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-workers-"));
  t.after(() => (_setWorkerTestOverrides(), rmSync(dir, { recursive: true, force: true })));
  const settingsFile = join(dir, "workers.json");
  const started = [];
  const link = { localWorkerState: async () => ({ state: "online" }), addLocalWorker: async () => ({ workerId: "local-1", code: "c" }), engine: () => null, close: async () => {} };
  _setWorkerTestOverrides({ local: { service: { supported: () => true, install: async () => {}, start: async () => {}, restart: async () => {}, stop: async () => {} }, stateFile: join(dir, "local.json"), profile: join(dir, "profile") } });
  const workers = () =>
    createWorkers({
      oc: { setSessionHost: () => {} }, engine: () => ({}), records: async () => [], git: async () => ({ stdout: "" }), copiesDir: dir, registry: () => null, seats: () => null,
      onAccounts: () => () => {}, publicUrl: () => null, boxId: () => "b", api: "http://127.0.0.1:1", releaseRoot: undefined, onEvent: () => {}, resync: async () => {}, hasForm: async () => false,
      settingsFile, log: () => {}, start: (o) => (started.push(o.config), link),
    });

  const off = await workers();
  off.start();
  assert.deepEqual([off.local(), off.remote(), started.length], [undefined, undefined, 0]);

  writeFileSync(settingsFile, JSON.stringify({ local: { enabled: true, projects: ["p"], agents: ["dev"] } }));
  const on = await workers();
  t.after(() => on.close());
  on.start();
  await on.local().sweep();
  assert.equal(on.remote(), undefined);
  assert.equal(started.length, 1);
  assert.deepEqual([started[0].machines, started[0].plugin], [undefined, undefined]);
});
