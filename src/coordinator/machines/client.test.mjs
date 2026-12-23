import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFreestyleClient } from "./client.mjs";

// built from pieces: written whole it looks like a real key to the secret scan
const KEY = ["MARKER", "fs", "api", "key", "1234"].join("-");
function setup(api = {}) {
  const keyFile = join(mkdtempSync(join(tmpdir(), "d-client-")), "key");
  writeFileSync(keyFile, `${KEY}\n`);
  const made = [];
  class Freestyle {
    constructor(o) {
      made.push(o.apiKey);
      this.vms = { get: api.get, delete: api.delete, list: api.list, create: api.create, ref: () => api.vm, snapshots: api.snapshots };
      this.tls = { rules: api.rules };
    }
  }
  return { keyFile, made, client: createFreestyleClient({ keyFile: () => keyFile, load: async () => ({ Freestyle }) }) };
}
const apiError = (status, code, message) => Object.assign(new Error(message), { status, code });

test("the key is read from its file at each call, so a new key is used without a restart", async () => {
  const s = setup({ get: async () => ({ id: "vm-1", resources: { cpu: 8, memory: 16384 }, metadata: {} }) });
  await s.client.getVm("vm-1");
  await s.client.getVm("vm-1");
  writeFileSync(s.keyFile, "second-key");
  await s.client.getVm("vm-1");
  assert.deepEqual(s.made, [KEY, "second-key"]);
});

test("an error never carries the key, a planted secret of the request, or the SDK's own error object", async () => {
  const s = setup({ create: async () => { throw apiError(400, "BAD_REQUEST", `bad header Bearer MARKER-token with ${KEY}`); } });
  const rule = { transform: [{ headers: { authorization: "Bearer MARKER-token" } }] };
  const e = await s.client.createVm({ tls: { rules: [rule] } }).then(() => null, (x) => x);
  assert.match(e.message, /createVm.*400 BAD_REQUEST/);
  assert.equal(e.status, 400);
  assert.doesNotMatch(`${e.message}${e.stack}${JSON.stringify(e)}`, /MARKER/);
  assert.equal(e.cause, undefined);
});

test("a machine that isn't there reads as null, and deleting it is not an error", async () => {
  const gone = async () => { throw apiError(404, "NOT_FOUND", "no such vm"); };
  const s = setup({ get: gone, delete: gone });
  assert.equal(await s.client.getVm("x"), null);
  await s.client.deleteVm("x");
});

test("any other failure to read is an error, never 'not there'", async () => {
  const s = setup({ get: async () => { throw apiError(500, "INTERNAL", "boom"); } });
  await assert.rejects(s.client.getVm("x"), /getVm.*500/);
});

test("a command that fails says so; a command fed through stdin keeps its output out of the error", async () => {
  const seen = [];
  const s = setup({ vm: { exec: async (o) => (seen.push(o), { statusCode: 3, stdout: "echo MARKER-code", stderr: "MARKER-code" }) } });
  await assert.rejects(s.client.exec("vm-1", "do it"), /exec failed with status 3.*MARKER-code/s);
  const e = await s.client.exec("vm-1", "cat > f", { stdin: "MARKER-code" }).then(() => null, (x) => x);
  assert.doesNotMatch(e.message, /MARKER/);
  assert.equal(Buffer.from(seen[1].stdin, "base64").toString(), "MARKER-code");
  assert.ok(!seen[1].command.includes("MARKER"));
});

test("listing walks every page and counts what is running or starting", async () => {
  const vms = Array.from({ length: 150 }, (_, i) => ({ id: `vm-${i}`, resources: { cpu: 1, memory: 1024 }, metadata: {} }));
  const s = setup({ list: async ({ limit, offset }) => ({ vms: vms.slice(offset, offset + limit), totalCount: 150, runningCount: 7, startingCount: 2, pausingCount: 1 }) });
  const r = await s.client.listVms();
  assert.equal(r.vms.length, 150);
  assert.equal(r.busy, 10);
});

test("no key file: a plain error naming the file, not a request", async () => {
  const s = setup({});
  const client = createFreestyleClient({ keyFile: () => `${s.keyFile}-missing`, load: async () => assert.fail("loaded without a key") });
  await assert.rejects(client.listVms(), /API key file .*-missing/);
});
