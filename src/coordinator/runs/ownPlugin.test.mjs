// The chooser over one set of machines per server: the 10-minute loss rule. The sets themselves are `plugin.mjs`'s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin, LOST_NOTE } from "./ownPlugin.mjs";

const MINUTE = 60_000;

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = { time: 1_000_000, link: "unreachable", status: "running", up: true, gone: [], results: [] };
  const create = ({ provider }) => ({
    records: () => (provider ? { "job:1": { runKey: "job:1", workerId: "w1", state: "running" } } : {}),
    holds: (job) => Boolean(provider) && job === "job",
    result: async (row) => (w.results.push([provider ? "server" : "freestyle", row.key]), {}),
    worker: () => {},
    stop: () => {},
  });
  w.boot = () => {
    const plugin = createPlugin({
      core: { linkState: () => w.link, giveUp: (key, id, reason) => void w.gone.push([key, id, reason]) },
      store: { getRun: () => ({ run: { status: w.status } }) },
      events: {},
      config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } },
      create,
      now: () => w.time,
      reachable: async () => w.up,
      log: () => {},
    });
    t.after(() => plugin.stop());
    return plugin;
  };
  w.after = async (plugin, minutes) => {
    w.time += minutes * MINUTE;
    await plugin.checkLost();
  };
  return w;
}

test("silent 9 minutes: nothing happens; 11: the run ends and its worker is revoked, once", async (t) => {
  const w = world(t);
  const plugin = w.boot();
  await plugin.checkLost();
  await w.after(plugin, 9);
  assert.deepEqual(w.gone, []);
  await w.after(plugin, 2);
  assert.deepEqual(w.gone, [["job:1", "w1", "silent for 10 minutes"]]);
  w.status = "terminal";
  await w.after(plugin, 20);
  assert.equal(w.gone.length, 1);
});

test("heard again, the clock starts again", async (t) => {
  const w = world(t);
  const plugin = w.boot();
  await plugin.checkLost();
  w.link = "online";
  await w.after(plugin, 9);
  w.link = "unreachable";
  await w.after(plugin, 9);
  assert.deepEqual(w.gone, []);
});

test("a restart of the box starts the clock again: 20 minutes off moves nothing", async (t) => {
  const w = world(t);
  await w.boot().checkLost();
  w.time += 20 * MINUTE;
  const plugin = w.boot();
  await plugin.checkLost();
  await w.after(plugin, 9);
  assert.deepEqual(w.gone, []);
});

test("this box's own address does not answer: the outage is its own, and nothing is moved", async (t) => {
  const w = world(t);
  const plugin = w.boot();
  w.up = false;
  await plugin.checkLost();
  await w.after(plugin, 11);
  w.up = true;
  await w.after(plugin, 9);
  assert.deepEqual(w.gone, []);
  await w.after(plugin, 2);
  assert.equal(w.gone.length, 1);
});

test("a lost run's result says it may still run there, and nothing is asked of the silent server", async (t) => {
  const w = world(t);
  const plugin = w.boot();
  assert.deepEqual(await plugin.result({ key: "job:1", endCode: "machine-lost" }), { note: LOST_NOTE });
  assert.deepEqual(w.results, []);
  await plugin.result({ key: "job:1", endCode: "done" });
  await plugin.result({ key: "other:1", endCode: "done" });
  assert.deepEqual(w.results, [["server", "job:1"], ["freestyle", "other:1"]]);
});

test("a server's changed address is what its next task is given", async (t) => {
  const w = world(t);
  const sets = [];
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = createPlugin({
    core: {},
    store: {},
    events: {},
    config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } },
    create: ({ provider, config }) => (provider && sets.push(config.machines), { holds: () => false, admit: () => null, records: () => ({}), stop() {} }),
    log: () => {},
  });
  t.after(() => plugin.stop());
  plugin.admit({ jobId: "j2", server: { id: "s1", address: "https://moved.example" } });
  assert.deepEqual(sets.map((m) => m.url), ["https://moved.example"]);
});

test("a follow-up stays where its task's machine is, on either kind", (t) => {
  const given = [];
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = createPlugin({
    core: {},
    store: {},
    events: {},
    config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } },
    create: ({ provider }) => {
      const kind = provider ? "server" : "freestyle";
      return { holds: (job) => job === `on-${kind}`, admit: (s) => void given.push([s.jobId, kind]), records: () => ({}), stop() {} };
    },
    log: () => {},
  });
  t.after(() => plugin.stop());
  const server = { id: "s1", address: "https://box.example" };
  plugin.admit({ jobId: "on-freestyle", attempt: 2, server }); // the box names the server whenever one is reachable
  plugin.admit({ jobId: "on-server", attempt: 2 }); // ... and none when it isn't
  plugin.admit({ jobId: "new", attempt: 1, server });
  assert.deepEqual(given, [["on-freestyle", "freestyle"], ["on-server", "server"], ["new", "server"]]);
});

test("a task whose service is down on a server that is back gets the current login again, and only then", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  const w = { link: "online", up: true, state: "running", active: true };
  const plugin = createPlugin({
    core: { linkState: () => w.link, giveUp: () => {} },
    store: { getRun: () => ({ run: { status: "running" } }) },
    events: {
      serverCommand: async ({ argv }) => {
        if (!w.up) throw new Error("the server can't be reached");
        assert.deepEqual(argv, ["get", "t-1"]);
        await w.during?.();
        return { ok: true, workspace: { name: "t-1", image: "p", state: w.state, active: w.active } };
      },
    },
    config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } },
    create: ({ provider }) => ({
      records: () => (provider ? { "job:1": { runKey: "job:1", workerId: "w1", vmId: "t-1", state: "running" } } : {}),
      holds: () => Boolean(provider),
      login: async (next) => (sent.push(next), (w.active = true)),
      stop: () => {},
    }),
    log: () => {},
  });
  t.after(() => plugin.stop());
  await plugin.login({ key: "job:1", token: "old" });
  await plugin.login({ key: "job:1", token: "current" });
  sent.length = 0;
  w.link = "unreachable";
  await plugin.checkLost();
  assert.deepEqual(sent, [], "its service runs: only the line to the box is down");
  Object.assign(w, { up: false, active: false });
  await plugin.checkLost(); // the server is restarting
  w.up = true;
  await plugin.checkLost();
  await plugin.checkLost();
  assert.deepEqual(sent, [{ key: "job:1", token: "current" }]);
  // the login is renewed while the server is being asked about the service: the older one must not be written over it
  w.active = false;
  w.during = async () => {
    w.during = null;
    await plugin.login({ key: "job:1", token: "renewed" });
    w.active = false; // (still down when the answer is read)
  };
  sent.length = 0;
  await plugin.checkLost();
  assert.deepEqual(sent.map((s) => s.token), ["renewed", "renewed"]);
  sent.splice(0, 2, { key: "job:1", token: "renewed" });
  Object.assign(w, { state: "resting", active: false });
  await plugin.checkLost();
  w.link = "online";
  w.state = "running";
  await plugin.checkLost();
  assert.equal(sent.length, 1, "nothing for a resting one, nor for one whose worker is connected");
});
