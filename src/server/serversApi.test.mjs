// The app's calls about the user's own servers (#486): the rows, when it can add, and when `servers.changed` goes out.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOwnServers } from "./ownServers.mjs";
import { createServersApi, readBox } from "./serversApi.mjs";

const GB = 1e9;
const view = (over = {}) => ({ id: "s1", hostname: "box-two", addedAt: 5, addId: "a1", contact: "heard", state: "ready", running: 1, unsaved: ["Fix it"], readings: { max: 4, load: 3, cores: 2, memoryAvailable: 3 * GB, memoryTotal: 8 * GB, diskFree: 40.9 * GB }, ...over });

const BOX = { name: "this-box", running: 2, places: 10, cpuPct: 25, memUsedPct: 40, diskFreeGb: 12 };

function api({ views = [view()], adding = [], platform = "linux", address = "https://box.example", box = async () => BOX, setFreestyleLimit, setTaskLimit, sandboxTime, ...own } = {}) {
  const published = [];
  const logged = [];
  const world = { views, adding };
  const servers = createServersApi({
    ownServers: { adding: () => world.adding, ...own },
    views: async () => (typeof world.views === "function" ? world.views() : world.views),
    address: () => address,
    box,
    setFreestyleLimit,
    setTaskLimit,
    sandboxTime,
    publish: () => published.push(true),
    platform,
    log: (l) => logged.push(l),
  });
  return { servers, world, published, logged };
}

test("a row carries what the server says of itself, in the order added; what is unknown is null, never 0", async () => {
  const { servers } = api({ views: [view({ id: "later", addedAt: 9, contact: "silent", state: "unreachable", since: 3, until: 8 }), view()] });
  const { canAdd, servers: rows } = await servers.list();
  assert.equal(canAdd, true);
  assert.deepEqual(rows, [
    { id: "s1", name: "box-two", addedAt: 5, addId: "a1", state: "ready", running: 1, places: 4, memoryPlaces: 4, maxTasks: null, cpuPct: 100, memUsedPct: 63, diskFreeGb: 40, unsaved: ["Fix it"] },
    { id: "later", name: "box-two", addedAt: 9, addId: "a1", state: "unreachable", since: 3, until: 8, running: 1, places: null, memoryPlaces: null, maxTasks: null, cpuPct: null, memUsedPct: null, diskFreeGb: null, unsaved: ["Fix it"] },
  ]);
  const [bare] = (await api({ views: [view({ readings: null })] }).servers.list()).servers;
  assert.deepEqual([bare.places, bare.cpuPct, bare.memUsedPct, bare.diskFreeGb], [null, null, null, null]);
});

test("adding works with the address the box really has, Tailscale included; a Mac can't yet", async () => {
  const minted = [];
  const own = { mintCommand: async (url) => (minted.push(url), { command: "c", expiresAt: 1, addId: "a" }) };
  const tail = api({ address: "http://box.tail1234.ts.net:8787", ...own });
  assert.equal((await tail.servers.list()).canAdd, true);
  assert.deepEqual(await tail.servers.addCommand(), { command: "c", expiresAt: 1, addId: "a", tailnetOnly: true });
  assert.equal((await api(own).servers.addCommand()).tailnetOnly, false);
  for (const [over, whyNot] of [[{ platform: "darwin" }, "macos"], [{ address: "" }, "no_address"], [{ address: "http://box.example" }, "no_address"]]) {
    const no = api({ ...over, ...own });
    const list = await no.servers.list();
    assert.deepEqual([list.canAdd, list.whyNot], [false, whyNot]);
    const answer = await no.servers.addCommand();
    assert.deepEqual([answer.ok, answer.code], [false, "no_address"]);
    assert.ok(answer.message);
  }
  assert.equal(minted.length, 2);
});

test("a call that throws answers a safe sentence, and the cause is in the log", async () => {
  const boom = () => {
    throw new Error("EACCES /home/someone/.manta/own-servers.json");
  };
  const { servers, logged } = api({ views: boom, mintCommand: boom, remove: boom });
  for (const answer of [await servers.list(), await servers.addCommand(), await servers.remove({ id: "s1" })]) {
    assert.equal(answer.ok, false);
    assert.equal(answer.code, "failed");
    assert.doesNotMatch(answer.message, /EACCES|someone/);
  }
  assert.equal(logged.filter((l) => l.includes("EACCES")).length, 3);
});

test("Remove answers what the box's own removal answers", async () => {
  const asked = [];
  const { servers } = api({ remove: async (id) => (asked.push(id), { ok: true, cleanupCommand: "x" }) });
  assert.deepEqual(await servers.remove({ id: "s1" }), { ok: true, cleanupCommand: "x" });
  assert.deepEqual(asked, ["s1"]);
});

test("servers.changed goes out for a join, a repair, a silence and a removal, and never for readings alone", async () => {
  const { servers, world, published } = api({ views: [] });
  const after = async (change) => {
    change?.();
    const before = published.length;
    await servers.changed();
    return published.length - before;
  };
  assert.equal(await after(), 0, "nothing listed, nothing joining");
  assert.equal(await after(() => (world.adding = [{ addId: "a1", name: "h", again: false }])), 1, "a join under way");
  assert.equal(await after(() => ((world.adding = []), (world.views = [view()]))), 1, "joined");
  assert.equal(await after(() => (world.views = [view({ readings: { max: 4, load: 9, cores: 2 }, running: 2 })])), 0, "readings alone");
  assert.equal(await after(() => (world.adding = [{ addId: "a2", name: "box-two", again: true }])), 1, "a repair");
  assert.equal(await after(() => ((world.adding = []), (world.views = [view({ addId: "a2" })]))), 1, "repaired");
  // a silence is noticed at the next read of the list
  world.views = [view({ addId: "a2", state: "unreachable", contact: "silent" })];
  const before = published.length;
  await servers.list();
  assert.equal(published.length - before, 1);
  assert.equal(await after(() => (world.views = [])), 1, "removed");
});

test("changes while a look is under way are seen by one more look, and a failed look is logged", async () => {
  let release;
  const { servers, world, published, logged } = api({ views: [] });
  world.views = () => new Promise((resolve) => (release = resolve));
  const first = servers.changed();
  servers.changed();
  release([]);
  await new Promise((r) => setImmediate(r));
  release([view()]);
  await first;
  assert.equal(published.length, 1);
  world.views = () => Promise.reject(new Error("no"));
  await servers.changed();
  assert.ok(logged.some((l) => l.includes("no")));
});

test("with the box's own list: a join, a repair and a removal are each told, and polls with new readings are not", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-serversapi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const published = [];
  let servers = null;
  const box = createOwnServers({ releaseRoot: dir, boxId: () => "box-1", file: join(dir, "s.json"), cacheDir: join(dir, "cache"), release: async () => "r1", pack: async (_root, out) => writeFileSync(out, "tar"), nodeSum: async () => "sum", holdMs: 10, log: () => {}, changed: () => void servers.changed() });
  servers = createServersApi({ box: async () => BOX, ownServers: box, views: async () => box.list().map((s) => ({ ...s, state: s.removing ? "removing" : "ready", running: 0, unsaved: [] })), address: () => "https://box.example", publish: () => published.push(true), platform: "linux" });
  const http = createServer((req, res) => box.handle(req, res, req.url));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => (box.wakeAll(), http.closeAllConnections(), http.close()));
  const post = async (name, body, credential) => (await fetch(`http://127.0.0.1:${http.address().port}/worker/v1/server/${name}`, { method: "POST", headers: credential ? { authorization: `Server ${credential}` } : {}, body: JSON.stringify(body) })).json();
  const join_ = async (credential) => post("join", { code: (await servers.addCommand()).command.split("'").at(-2), hostname: "h", credential });
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const told = async (act) => {
    const before = published.length;
    const out = await act();
    await settle();
    return [published.length - before, out];
  };
  const [joining, first] = await told(() => join_());
  assert.equal(joining, 1, "a join under way");
  assert.equal((await told(() => post("poll", { release: "r1", readings: { load: 1 } }, first.credential)))[0], 1, "joined");
  assert.equal((await told(() => post("poll", { release: "r1", readings: { load: 2 } }, first.credential)))[0], 0, "readings alone");
  const [repairing, again] = await told(() => join_(first.credential));
  assert.equal(repairing, 1, "a repair under way");
  assert.equal((await told(() => post("poll", { release: "r1" }, again.credential)))[0], 1, "repaired");
  assert.equal((await told(() => servers.remove({ id: first.serverId })))[0], 1, "removing");
});

/** A machine as `os` and `statfs` tell it: 4 cores at load 1, 6 of 16 GiB available, 12.9 GB free. */
const machine = (over = {}) => ({
  runningTasks: async () => 3,
  places: 10,
  platform: "linux",
  os: { hostname: () => "this-box", loadavg: () => [1, 0, 0], availableParallelism: () => 4, totalmem: () => 16 * 2 ** 30, freemem: () => 6 * 2 ** 30 },
  statfs: async (path) => (assert.equal(path, "/tasks"), { bavail: 12_900, bsize: 1_000_000 }),
  folder: () => "/tasks",
  log: () => {},
  ...over,
});

test("the list always has the box itself, with no server added too", async () => {
  const list = await api({ views: [] }).servers.list();
  assert.deepEqual([list.servers, list.box], [[], BOX]);
});

test("the box's readings: its tasks against its limit, processor, memory, and the disk of the tasks' folders", async () => {
  assert.deepEqual(await readBox(machine()), { name: "this-box", running: 3, places: 10, cpuPct: 25, memUsedPct: 63, diskFreeGb: 12 });
  const busy = machine({ os: { ...machine().os, loadavg: () => [40, 0, 0] } });
  assert.equal((await readBox(busy)).cpuPct, 100);
});

test("a reading that fails or means nothing is null, and the rest still come", async () => {
  const fail = () => {
    throw new Error("no");
  };
  const logged = [];
  const broken = await readBox(machine({ os: { ...machine().os, loadavg: fail, totalmem: fail }, statfs: async () => fail(), log: (l) => logged.push(l) }));
  assert.deepEqual(broken, { name: "this-box", running: 3, places: 10, cpuPct: null, memUsedPct: null, diskFreeGb: null });
  assert.equal(logged.length, 3);
  assert.equal((await readBox(machine({ folder: fail }))).diskFreeGb, null);
  // a Mac counts its file cache as used memory: the number would mislead
  const mac = await readBox(machine({ platform: "darwin" }));
  assert.deepEqual([mac.cpuPct, mac.memUsedPct, mac.diskFreeGb], [25, null, 12]);
});

test("the box is read only when the list is asked for, and its numbers alone tell nothing", async () => {
  let reads = 0;
  const { servers, published } = api({ box: async () => ({ ...BOX, running: ++reads }) });
  await servers.changed();
  assert.equal(reads, 0);
  const before = published.length;
  await servers.list();
  await servers.list();
  assert.deepEqual([reads, published.length - before], [2, 0]);
});

test("the list carries the sandboxes; one that can't be read leaves the box and the servers, and without a reader there is no field", async () => {
  const listed = (sandboxes) => createServersApi({ ownServers: { adding: () => [] }, views: async () => [view()], box: async () => BOX, sandboxes, address: () => "https://box.example", publish: () => {}, log: () => {} }).list();
  assert.deepEqual((await listed(async () => ["entry"])).sandboxes, ["entry"]);
  const broken = await listed(async () => { throw new Error("BOOM"); });
  assert.deepEqual([broken.sandboxes, broken.servers.length, broken.box], [[], 1, BOX]);
  assert.equal("sandboxes" in (await listed(undefined)), false);
});

test("a limit the user sets is passed on; a failure that throws is a safe sentence, the cause in the log", async () => {
  const asked = [];
  const passed = api({ setFreestyleLimit: async (key, value) => (asked.push([key, value]), { ok: true }) });
  assert.deepEqual(await passed.servers.setLimit({ key: "dailyUsd", value: 12 }), { ok: true });
  assert.deepEqual(asked, [["dailyUsd", 12]]);
  const broken = api({
    setFreestyleLimit: async () => {
      throw new Error("/secret/path EIO");
    },
  });
  const answer = await broken.servers.setLimit({ key: "dailyUsd", value: 12 });
  assert.deepEqual(answer, { ok: false, code: "failed", message: "Manta could not save this limit. Try again." });
  assert.match(broken.logged.join("\n"), /EIO/);
});

test("the task limit goes to the box's own setting, and the box row says it can be set", async () => {
  const asked = [];
  const { servers } = api({ setTaskLimit: async (value) => (asked.push(value), { ok: true }), setFreestyleLimit: async () => assert.fail("not a Freestyle limit") });
  assert.deepEqual(await servers.setLimit({ key: "maxRunningJobs", value: 7 }), { ok: true });
  assert.deepEqual(asked, [7]);
  const box = await readBox({ runningTasks: async () => 1, places: 5, limits: () => "editable", folder: () => tmpdir() });
  assert.equal(box.limits, "editable");
  assert.ok(!("limits" in (await readBox({ runningTasks: async () => 1, places: 5, folder: () => tmpdir() }))));
});

test("the sandbox time calls are the report's", async () => {
  const asked = [];
  const sandboxTime = { time: async () => "time", timeSteps: async (input) => (asked.push(input), "steps") };
  const { servers } = api({ sandboxTime });
  assert.deepEqual([await servers.time(), await servers.timeSteps({ id: "j1" })], ["time", "steps"]);
  assert.deepEqual(asked, [{ id: "j1" }]);
});

test("a row's places are the user's number, or what its memory allows when that is less", async () => {
  const rows = (await api({ views: [view({ maxTasks: 2 }), view({ id: "s2", addedAt: 6, maxTasks: 9 })] }).servers.list()).servers;
  assert.deepEqual(rows.map((r) => [r.places, r.memoryPlaces, r.maxTasks]), [[2, 4, 2], [4, 4, 9]]);
});

test("a server's number is saved for that server and the list is told; a failed save says so", async () => {
  const asked = [];
  const { servers } = api({ setMaxTasks: async (id, value) => (asked.push([id, value]), { ok: true }), setTaskLimit: async () => assert.fail("not the box's"), setFreestyleLimit: async () => assert.fail("not Freestyle's") });
  assert.deepEqual(await servers.setLimit({ key: "serverTasks", value: 2, id: "s1" }), { ok: true });
  assert.deepEqual(asked, [["s1", 2]]);
  const broken = api({
    setMaxTasks: async () => {
      throw new Error("disk");
    },
  });
  const answer = await broken.servers.setLimit({ key: "serverTasks", value: 2, id: "s1" });
  assert.deepEqual([answer.ok, answer.code], [false, "failed"]);
});
