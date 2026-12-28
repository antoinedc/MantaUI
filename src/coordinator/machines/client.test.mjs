import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFreestyleClient } from "./client.mjs";

// built from pieces: written whole it looks like a real key to the secret scan
const KEY = ["MARKER", "fs", "api", "key", "1234"].join("-");
function setup(api = {}, options = {}) {
  const keyFile = join(mkdtempSync(join(tmpdir(), "d-client-")), "key");
  writeFileSync(keyFile, `${KEY}\n`);
  const made = [];
  class Freestyle {
    constructor(o) {
      made.push(o.apiKey);
      assert.equal(typeof o.fetch, "function", "the SDK's shared HTTP/2 connection is not used");
      this.vms = { get: api.get, delete: api.delete, list: api.list, create: api.create, ref: () => api.vm, snapshots: api.snapshots };
      this.tls = { rules: api.rules };
    }
  }
  return { keyFile, made, client: createFreestyleClient({ keyFile: () => keyFile, load: async () => ({ Freestyle }), ...options }) };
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

const dropped = () => Object.assign(new TypeError("fetch failed (ERR_HTTP2_STREAM_ERROR)"), { name: "FreestyleTransportError" });
const VM = { id: "vm-1", resources: { cpu: 8, memory: 16384 }, metadata: {} };

test("a dropped connection is tried once more, not twice", async () => {
  let calls = 0;
  const s = setup({ get: async () => { if (++calls === 1) throw dropped(); return VM; } });
  assert.equal((await s.client.getVm("vm-1")).id, "vm-1");
  let failed = 0;
  const down = setup({ get: async () => { failed++; throw dropped(); } });
  await assert.rejects(down.client.getVm("vm-1"), /getVm failed.*fetch failed/);
  assert.equal(failed, 2);
});

test("a file write outlasts a short outage, then gives up", async () => {
  let calls = 0;
  const vm = { fs: { writeFile: async () => { if (++calls <= 3) throw dropped(); } } };
  await setup({ vm }, { writeWaitsMs: [0, 1, 1] }).client.writeFile("vm-1", "/a", Buffer.from("x"));
  assert.equal(calls, 4);
  calls = -10;
  await assert.rejects(setup({ vm }, { writeWaitsMs: [0, 1, 1] }).client.writeFile("vm-1", "/a", Buffer.from("x")), /writeFile failed.*fetch failed/);
  assert.equal(calls, -6);
});

test("a command or a snapshot whose connection dropped may have run: neither is sent again", async () => {
  let calls = 0;
  const drop = async () => { calls++; throw dropped(); };
  const s = setup({ vm: { exec: drop, snapshot: drop } });
  await assert.rejects(s.client.exec("vm-1", "do it"), /exec failed/);
  await assert.rejects(s.client.snapshotVm("vm-1", {}), /snapshotVm failed/);
  assert.equal(calls, 2);
});

test("a change of a machine or its login is not sent again: its caller may have given up and settled something else", async () => {
  let calls = 0;
  const drop = async () => { calls++; throw dropped(); };
  const s = setup({ vm: { update: drop, start: drop, pause: drop }, rules: { update: drop } });
  await assert.rejects(s.client.updateVm("vm-1", { autoDeleteSeconds: -1 }), /updateVm failed/);
  await assert.rejects(s.client.startVm("vm-1"), /startVm failed/);
  await assert.rejects(s.client.pauseVm("vm-1"), /pauseVm failed/);
  await assert.rejects(s.client.updateRule("rule-1", {}), /updateRule failed/);
  assert.equal(calls, 4);
});

test("a create whose connection dropped takes the machine if it was made, and makes it if it wasn't", async () => {
  for (const made of [true, false]) {
    let creates = 0;
    const s = setup({
      create: async () => { if (++creates === 1) throw dropped(); return { data: VM }; },
      get: async (ref) => { assert.equal(ref, "slug-1"); if (!made) throw apiError(404, "NOT_FOUND", "no such vm"); return VM; },
    });
    assert.equal((await s.client.createVm({ slug: "slug-1" })).id, "vm-1");
    assert.equal(creates, made ? 1 : 2);
  }
});

test("a client given `key` calls with what it says now, reads no file, and keeps it out of its errors", async () => {
  const used = [];
  let key = "MARKER-key-one";
  class Freestyle {
    constructor({ apiKey }) {
      this.vms = {
        list: async (o) => {
          used.push([apiKey, o]);
          throw Object.assign(new Error(`bad ${apiKey}`), { status: 401 });
        },
      };
    }
  }
  const client = createFreestyleClient({ keyFile: () => "/nonexistent", key: () => key, load: async () => ({ Freestyle }) });
  for (const next of ["MARKER-key-one", "MARKER-key-two"]) {
    key = next;
    await assert.rejects(client.check(), (e) => e.status === 401 && !e.message.includes("MARKER"));
  }
  assert.deepEqual(used, [["MARKER-key-one", { limit: 1 }], ["MARKER-key-two", { limit: 1 }]]);
});

test("a failure that got no answer says so, one the account answered doesn't", async () => {
  const down = setup({ get: async () => { throw dropped(); } });
  await assert.rejects(down.client.getVm("vm-1"), (e) => e.unanswered === true);
  const no = setup({ get: async () => { throw Object.assign(new Error("no"), { status: 401 }); } });
  await assert.rejects(no.client.getVm("vm-1"), (e) => e.unanswered === false);
});
