// The chooser over one set of machines per server: the 10-minute loss rule. The sets themselves are `plugin.mjs`'s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPlugin, installOf, LOST_NOTE, REMOVED_NOTE, UNSAFE_NOTE } from "./ownPlugin.mjs";
import { createPlugin as createFreestyleSet } from "./plugin.mjs";
import { createRemoteJobs } from "./remoteJobs.mjs";
import { createOwnServerProvider } from "../machines/ownServer.mjs";

const MINUTE = 60_000;

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = { time: 1_000_000, link: "unreachable", status: "running", up: true, gone: [], results: [], readings: null, asked: [] };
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
      events: {
        serverCommand: async ({ argv }) => {
          w.asked.push(argv);
          if (!w.readings) throw new Error("the server can't be reached");
          return { ok: true, ...w.readings };
        },
      },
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

test("lost on a server that answers its safety check failed: reported once with that cause, also after a restart", async (t) => {
  const w = world(t);
  w.readings = { walls: false };
  const plugin = w.boot();
  await plugin.checkLost();
  await w.after(plugin, 9);
  assert.deepEqual(w.asked, [], "asked only when the task is about to be taken off");
  await w.after(plugin, 2);
  const [[key, workerId, reason]] = w.gone;
  assert.deepEqual([key, workerId, w.gone.length], ["job:1", "w1", 1]);
  assert.match(reason, /safety check failed/);
  assert.doesNotMatch(reason, /silent/);
  w.status = "terminal";
  await w.after(plugin, 20);
  assert.equal(w.gone.length, 1);
  // what the core stores as the run's end, read by a coordinator started since
  const row = { key: "job:1", endCode: "machine-lost", endReason: `worker ${reason}` };
  assert.deepEqual(await w.boot().result(row), { note: UNSAFE_NOTE });
  assert.match(UNSAFE_NOTE, /safety check failed.*stopped there/);
});

test("a server that answers its walls are proven, or says nothing of them, keeps today's words", async (t) => {
  for (const readings of [{ walls: true }, {}, null]) {
    const w = world(t);
    w.readings = readings;
    const plugin = w.boot();
    await plugin.checkLost();
    await w.after(plugin, 11);
    assert.deepEqual(w.gone, [["job:1", "w1", "silent for 10 minutes"]]);
    assert.deepEqual(await plugin.result({ key: "job:1", endCode: "machine-lost", endReason: "worker silent for 10 minutes" }), { note: LOST_NOTE });
  }
});

test("a follow-up is not admitted on the server whose safety check failed; Freestyle's and known runs are as before", (t) => {
  const given = [];
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = createPlugin({
    core: {},
    store: { getRun: (key) => (key === "on-server:1" ? {} : null) },
    events: {},
    config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } },
    create: ({ provider }) => {
      const kind = provider ? "server" : "freestyle";
      return { holds: (job) => job === `on-${kind}`, admit: (s) => void given.push([s.jobId, kind]), records: () => ({}), stop() {} };
    },
    log: () => {},
  });
  t.after(() => plugin.stop());
  const server = { id: "s1", address: "https://box.example", refuse: "the server's safety check failed" };
  assert.match(plugin.admit({ jobId: "on-server", attempt: 2, server }).error, /safety check failed/);
  plugin.admit({ jobId: "on-server", attempt: 1, server });
  plugin.admit({ jobId: "on-freestyle", attempt: 2, server });
  plugin.admit({ jobId: "gone", attempt: 2, server }); // its machine is no more: not made on that server
  assert.deepEqual(given, [["on-server", "server"], ["on-freestyle", "freestyle"], ["gone", "freestyle"]]);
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

const BUN = 'command -v bun >/dev/null || npm install -g --no-audit --no-fund --allow-scripts=bun --prefix "$HOME/.local" bun; bun install --frozen-lockfile';

/** A repo with one commit for each list of files; `sub`: the project is that folder of it. → the project's folder */
function project(t, commits, sub = "") {
  const root = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
  git("init", "--quiet", "-b", "main");
  mkdirSync(join(root, sub), { recursive: true });
  commits.forEach((files, n) => {
    for (const file of files) writeFileSync(join(root, sub, file), `${n}`);
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", `${n}`);
  });
  return join(root, sub);
}

test("the install is that of the lock file committed last", async (t) => {
  const of = async (commits, sub) => installOf(project(t, commits, sub));
  assert.equal(await of([["bun.lock"], ["package-lock.json"], ["readme"]]), "npm ci");
  assert.equal(await of([["package-lock.json"], ["bun.lock"]]), BUN);
  assert.equal(await of([["package-lock.json"], ["bun.lockb"]]), BUN);
  assert.equal(await of([["package-lock.json"], ["pnpm-lock.yaml"]]), "pnpm install --frozen-lockfile");
  assert.equal(await of([["package-lock.json", "bun.lock"]]), BUN, "both in one commit: the usual order");
  assert.equal(await of([["yarn.lock", "package-lock.json"], ["readme"]]), "yarn install --frozen-lockfile");
  assert.equal(await of([["bun.lock"], ["package-lock.json"]], "app/web"), "npm ci", "a project in a folder of its repo");
});

test("with one lock file, or none, git is not asked which was committed last", async (t) => {
  const calls = [];
  const git = (args) => (calls.push(args[2]), Promise.resolve({ stdout: execFileSync("git", args, { encoding: "utf8" }) }));
  assert.equal(await installOf(project(t, [["package-lock.json"]]), git), "npm ci");
  assert.equal(await installOf(project(t, [["readme"]]), git), "true");
  assert.deepEqual(calls, ["ls-tree", "ls-tree"]);
});

const AGENT_NOTE = "Note from Manta: this project's packages did not install (`npm ci`) when its copy for this server was prepared, so they may be missing.";
const RESULT_NOTE = "The project's packages did not install on the server, so checks that need them may not have run.";
const CLEAN_GIT = { commits: 0, delivered: true, uncommitted: { count: 0, paths: [] } };

/** One server whose copy of the project answers `copy`; `w.note` is what the machines say of a run's end. */
function submissions(t, copy) {
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = project(t, [["package-lock.json"]]);
  const rows = new Map();
  const w = { held: false, refuse: false, note: undefined };
  w.row = (key) => rows.get(key);
  w.add = (key) => rows.set(key, { key, run: { status: "queued" }, params: { projectId: "p", workdir: { localPath: repo }, session: { prompt: { messageId: "m", text: "go" } } } });
  w.plugin = createPlugin({
    core: {},
    store: { getRun: (key) => structuredClone(rows.get(key)), putRun: (row) => void rows.set(row.key, structuredClone(row)), tx: (work) => work() },
    events: { serverCommand: async () => ({ ok: true, images: [{ name: "copy", setup: "true", ...copy }] }) },
    config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } },
    create: ({ provider }) => ({
      holds: () => Boolean(provider) && w.held,
      image: () => "copy",
      admit: () => null,
      submitted: async () => {
        if (w.refuse) throw new Error("the server has no room");
        w.held = true;
        return { fresh: true };
      },
      records: () => (provider && w.held ? { "job:1": {} } : {}),
      result: async () => (w.note ? { note: w.note } : {}),
      stop: () => {},
    }),
    log: () => {},
  });
  t.after(() => w.plugin.stop());
  w.submit = (key) => {
    if (!rows.has(key)) w.add(key);
    w.plugin.admit({ jobId: "job", server: { id: "s1", address: "https://box.example" } });
    return w.plugin.submitted(key);
  };
  w.text = (key) => w.row(key).params.session.prompt.text;
  return w;
}

test("a copy whose install failed: a new task is told once, also when submitted again", async (t) => {
  const w = submissions(t, { failed: true });
  w.refuse = true;
  await assert.rejects(w.submit("job:1"), /no room/);
  w.refuse = false;
  await w.submit("job:1");
  await w.submit("job:1");
  assert.equal(w.text("job:1"), `go\n\n${AGENT_NOTE}`);
  assert.equal(w.row("job:1").params.workdir.setup, "true");
});

test("a follow-up in its kept workspace is told nothing, and its result neither", async (t) => {
  const w = submissions(t, { failed: true });
  w.held = true;
  await w.submit("job:2");
  assert.equal(w.text("job:2"), "go");
  assert.deepEqual(await w.plugin.result({ key: "job:2", git: CLEAN_GIT }), {});
});

test("a good copy changes nothing", async (t) => {
  for (const copy of [{ failed: false }, {}]) {
    const w = submissions(t, copy);
    await w.submit("job:1");
    assert.equal(w.text("job:1"), "go");
    assert.deepEqual(await w.plugin.result({ key: "job:1", git: CLEAN_GIT }), {});
  }
});

test("the result of a task whose packages did not install says so, after any other note", async (t) => {
  const w = submissions(t, { failed: true });
  await w.submit("job:1");
  assert.deepEqual(await w.plugin.result({ key: "job:1", git: CLEAN_GIT }), { note: RESULT_NOTE, also: RESULT_NOTE });
  w.note = "2 files are in no commit.";
  const unsaved = { ...CLEAN_GIT, uncommitted: { count: 2, paths: ["a", "b"] } };
  assert.deepEqual(await w.plugin.result({ key: "job:1", git: unsaved }), { note: `2 files are in no commit. ${RESULT_NOTE}`, also: RESULT_NOTE });
  assert.deepEqual(await w.plugin.result({ key: "job:1", endCode: "machine-lost", git: null }), { note: `${LOST_NOTE} ${RESULT_NOTE}`, also: RESULT_NOTE });
  // the box writes its own warning about unsaved files only when there is no note
  w.note = undefined;
  assert.deepEqual(await w.plugin.result({ key: "job:1", git: unsaved }), {});
});

// ---- a removed server is forgotten ----

/** One server, "s1", with a running task whose machine file is on disk; `w.listed` is what the box says it lists at its next start. */
function removal(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const index = join(dir, "coordinator-own-servers.json");
  const file = join(dir, "coordinator-machines-own-s1.json");
  writeFileSync(file, "{}");
  const w = { gone: [], undelivered: [], status: "running", records: { "job:1": { runKey: "job:1", workerId: "w1", vmId: "t-1", state: "running" } }, listed: undefined, dir, index, file };
  w.boot = () => {
    const plugin = createPlugin({
      core: { linkState: () => w.link ?? "online", giveUp: (key, id, reason) => void (w.gone.push([key, id, reason]), (w.status = "terminal")) },
      store: { getRun: () => ({ run: { status: w.status } }), undelivered: () => w.undelivered },
      events: {},
      config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [], listed: w.listed === undefined ? ["s1"] : w.listed } } },
      now: () => 1000,
      create: ({ provider }) => ({ records: () => (provider ? w.records : {}), holds: (job) => Boolean(provider) && job === "job", copies: () => 0, result: async () => ({ note: "asked" }), stop: () => {} }),
      log: () => {},
    });
    t.after(() => plugin.stop());
    return plugin;
  };
  // the index a plugin of an earlier time wrote
  writeFileSync(index, JSON.stringify({ s1: "https://box.example" }));
  w.started = () => new Promise((resolve) => setImmediate(resolve));
  return w;
}

test("a removed server's running task is given up at once, and its files go only when the result is delivered", async (t) => {
  const w = removal(t);
  const plugin = w.boot();
  await w.started();
  assert.deepEqual(w.gone, []);
  plugin.listed([]);
  assert.deepEqual(w.gone.map(([key, , reason]) => [key, reason]), [["job:1", "stopped: its server was removed"]]);
  // the core holds the result until the box has taken it
  w.undelivered = [{ key: "job:1" }];
  await plugin.checkLost();
  assert.equal(existsSync(w.file), true);
  assert.equal(plugin.holder("job"), "s1");
  assert.deepEqual(await plugin.result({ key: "job:1", endCode: "machine-lost", endReason: "worker stopped: its server was removed" }), { note: REMOVED_NOTE });
  w.undelivered = [];
  await plugin.checkLost();
  assert.deepEqual([existsSync(w.file), existsSync(w.index)], [false, false]);
  assert.equal(plugin.holder("job"), null);
  assert.equal(w.gone.length, 1, "given up once");
});

test("a server removed while the coordinator was off is forgotten at its next start", async (t) => {
  const w = removal(t);
  w.listed = [];
  w.records = {};
  w.boot();
  await w.started();
  assert.deepEqual([existsSync(w.file), existsSync(w.index)], [false, false]);
});

test("a list of servers that can't be read at start forgets nothing", async (t) => {
  const w = removal(t);
  w.listed = null;
  w.records = {};
  const plugin = w.boot();
  await w.started();
  assert.deepEqual([existsSync(w.file), JSON.parse(readFileSync(w.index, "utf8"))], [true, { s1: "https://box.example" }]);
  assert.deepEqual(Object.keys(plugin.servers()), ["s1"]);
});

test("what each server does is told: what runs, what is only there, and when its silent tasks move", async (t) => {
  const w = removal(t);
  w.records = { "job:1": { runKey: "job:1", workerId: "w1", vmId: "t-1", state: "running" }, "old:2": { runKey: "old:2", workerId: "w2", state: "paused", keep: true } };
  const plugin = w.boot();
  await w.started();
  assert.deepEqual(plugin.servers(), { s1: { running: 1, unsaved: ["old"], copies: 0, lostAt: null } });
  w.link = "unreachable";
  await plugin.checkLost();
  assert.equal(plugin.servers().s1.lostAt, 1000 + 10 * MINUTE);
});

test("a server without room fails a submission as full, not as a failed start", async (t) => {
  const w = submissions(t, { failed: false });
  w.refuse = true;
  await assert.rejects(w.submit("job:1"), (e) => e.code === "full" && /no room/.test(e.message));
});

// ---- how long making or waking may take: the real machines over a fake server, in mocked time ----

/** A server with a ready copy of project "p" whose `make` and `wake` answer when the test says. `plain`: one set of machines with no
 *  limit of its own, as Freestyle's is. */
async function slowServer(t, { plain = false, quick = false, extra = {}, home, agent } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = project(t, [["package-lock.json"]]);
  const rows = new Map();
  const workspaces = new Map();
  const held = {}; // verb → answers it
  const w = { asked: [], workspaces, room: 1, dir };
  let plugin;
  const workerIds = [];
  const serverCommand = async ({ argv: [verb, name, ...rest] }) => {
    w.asked.push(verb);
    if (verb === "make" && w.refusal) return { ok: false, error: w.refusal };
    if (verb === "make" || verb === "wake") {
      if (!quick) await new Promise((resolve) => (held[verb] = resolve));
      workspaces.set(name, { name, image: verb === "make" ? rest[1] : workspaces.get(name).image, state: "made" });
    }
    if (verb === "prepare") w.image = rest[1];
    if (verb === "start" || verb === "wake") for (const id of workerIds) plugin.worker("online", id); // its worker says hello
    if (verb === "rest") workspaces.get(name).state = "resting";
    if (verb === "remove") workspaces.delete(name);
    return { ok: true, knows: w.knows, room: w.room, ...(w.short ? { noDiskFor: [w.image] } : {}), images: w.image ? [{ name: w.image, setup: "true" }] : [], workspaces: [...workspaces.values()], workspace: workspaces.get(name) ?? null };
  };
  const server = { id: "s1", address: "https://box.example" };
  const machines = { url: server.address, box: "box-1", releaseRoot: repo, stateFile: join(dir, "machines.json"), settings: { projects: { p: { setup: "true" } }, maxMachines: 3, dailyUsd: 30 } };
  const args = {
    core: { linkState: () => "online", addWorker: (x) => void workerIds.push(x.id), worker: () => {}, command: () => {} },
    store: { getRun: (key) => structuredClone(rows.get(key)), putRun: (row) => void rows.set(row.key, structuredClone(row)), getResult: () => null, getWorker: () => ({ knows: [] }), liveRuns: () => [], runBrief: () => null, tx: (work) => work() },
    gateway: { mintEnrol: () => ({ code: "code" }) },
    events: { serverCommand, emit: () => {} },
    log: () => {},
    ...extra,
  };
  if (home) machines.home = home;
  plugin = plain
    ? createFreestyleSet({ ...args, provider: createOwnServerProvider({ call: (argv) => serverCommand({ argv }), box: "box-1" }), config: { machines } })
    : createPlugin({ ...args, config: { machines: { ...machines, own: { servers: [server] } } } });
  t.after(() => plugin.stop());
  const real = setImmediate;
  const tick = () => new Promise((resolve) => real(resolve));
  w.until = async (done) => {
    while (!done()) await tick();
  };
  // (the copy is prepared with git, in real time)
  const prepare = () => plugin.prepare({ projectId: "p", repoDir: repo, ...(plain ? {} : { server }) });
  while (!(await prepare()).ready) await new Promise((resolve) => setTimeout(resolve, 20));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

  w.submit = (key) => {
    rows.set(key, { key, run: { status: "queued" }, params: { projectId: "p", limits: { ceilingMs: 3_600_000 }, workdir: { localPath: repo }, session: { agent, prompt: { messageId: "m", text: "go" } } } });
    if (!plain) plugin.admit({ jobId: "job", server });
    const run = { done: false };
    plugin.submitted(key, { token: "login" }).then(
      () => (run.done = true),
      (e) => Object.assign(run, { done: true, error: e.message }),
    );
    return run;
  };
  /** `verb` is answered after `ms`; → how the submission ended */
  w.answer = async (run, verb, ms) => {
    await w.until(() => held[verb]);
    t.mock.timers.tick(ms);
    for (let i = 0; i < 20; i++) await tick();
    const early = run.error;
    held[verb]();
    delete held[verb];
    await w.until(() => run.done);
    return early;
  };
  /** A launch as the box sends it: `maxTasks` is the user's number for the server, null when never edited. */
  w.start = async (key, maxTasks) => {
    const [jobId, attempt = "1"] = key.split(":");
    rows.set(`${jobId}:${attempt}`, { key: `${jobId}:${attempt}`, run: { status: "queued" }, params: { projectId: "p", limits: { ceilingMs: 3_600_000 }, workdir: { localPath: repo }, session: { prompt: { messageId: "m", text: "go" } } } });
    plugin.admit({ jobId, attempt: Number(attempt), server: { ...server, maxTasks } });
    await plugin.submitted(`${jobId}:${attempt}`, { token: "login" });
  };
  w.plugin = plugin;
  w.pause = (key, git = CLEAN_GIT) => plugin.result({ key, git });
  w.count = (verb) => w.asked.filter((v) => v === verb).length;
  return w;
}

test("a project's image is built with the box's skills and public-text check", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "manta-own-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bundled = [];
  let checked = 0;
  const skills = {
    current: async () => ({ commit: "c1", root: "r1", left: [] }),
    bundle: async (commit, have, file) => {
      bundled.push([commit, have]);
      writeFileSync(file, "a bundle");
      return true;
    },
  };
  const machine = { values: () => [], ready: async () => void checked++ };
  await slowServer(t, { plain: true, home, extra: { skills, machine } });
  assert.deepEqual(bundled, [["c1", null]]);
  assert.ok(checked > 0, "the commands are checked with the box's public text");
});

test("a server whose make takes longer than Freestyle's 90 s gets the task, once", async (t) => {
  const w = await slowServer(t);
  assert.equal(await w.answer(w.submit("job:1"), "make", 119_000), undefined);
  assert.deepEqual([w.count("make"), w.count("start"), w.workspaces.size], [1, 1, 1]);
});

test("a make that takes longer than the server's 2 minutes fails once, and its workspace is removed", async (t) => {
  const w = await slowServer(t);
  const run = w.submit("job:1");
  await w.answer(run, "make", 120_000);
  assert.equal(run.error, "no machine within 120 s (making it)");
  await w.until(() => w.count("remove") === 1);
  assert.deepEqual([w.count("make"), w.count("start"), w.workspaces.size], [1, 0, 0]);
});

test("without a server's own limit a make is given up after 90 s", async (t) => {
  const w = await slowServer(t, { plain: true });
  const run = w.submit("job:1");
  await w.answer(run, "make", 90_000);
  assert.equal(run.error, "no machine within 90 s (making it)");
});

test("a follow-up that wakes its workspace has 2 minutes too", async (t) => {
  const w = await slowServer(t);
  await w.answer(w.submit("job:1"), "make", 0);
  await w.pause("job:1");
  assert.equal(await w.answer(w.submit("job:2"), "wake", 119_000), undefined);
  assert.deepEqual([w.count("make"), w.count("wake"), w.count("start"), w.workspaces.size], [1, 1, 1, 1]);
});

test("a server whose worker can't run the task turns the launch down, and not as a full one", async (t) => {
  const w = await slowServer(t, { quick: true, agent: "agent-architect" });
  const run = w.submit("job:1");
  await w.until(() => run.done);
  assert.match(run.error, /version of Manta can't run/);
});

const full = (e) => e.code === "full" && /limit of \d/.test(e.message);

test("a server set to 2 takes no third task; lowering the number stops no running task", async (t) => {
  const w = await slowServer(t, { quick: true });
  await w.start("a", 2);
  await w.start("b", 2);
  await assert.rejects(w.start("c", 2), full);
  await w.pause("a:1");
  await w.start("c", 2); // a place is free again
  const stopped = w.count("rest") + w.count("remove");
  await assert.rejects(w.start("d", 1), full);
  assert.equal(w.count("rest") + w.count("remove"), stopped);
  assert.equal(w.plugin.servers().s1.running, 2);
});

test("the number is for new tasks: one with its work on the server resumes above it, memory permitting", async (t) => {
  const w = await slowServer(t, { quick: true });
  const unsaved = { commits: 1, delivered: false, uncommitted: { count: 0, paths: [] } };
  await w.start("a", 2);
  await w.start("b", 2);
  await w.pause("a:1", unsaved);
  await w.start("a:2", 1);
  assert.equal(w.plugin.servers().s1.running, 2);
  await assert.rejects(w.start("c", 1), full);
  await w.pause("a:2", unsaved);
  w.room = 0; // short of memory
  await assert.rejects(w.start("a:3", 1), /has no room/);
});

test("an own server follows the same rule: a task saved whole is kept the short time, any other 7 days", async (t) => {
  const w = await slowServer(t, { quick: true });
  const unsaved = { ...CLEAN_GIT, headSha: "a".repeat(40), uncommitted: { count: 1, paths: ["x"] } };
  const saved = { ...unsaved, kept: { sha: "c".repeat(40) } };
  const part = { ...saved, kept: { ...saved.kept, left: { count: 1, files: [{ path: "x", bytes: 1 }] } } };
  for (const [job, git] of [["whole", saved], ["part", part], ["none", unsaved], ["nogit", null], ["hidden", { ...saved, uncommitted: { count: 0, paths: [] }, left: part.kept.left }], ["hiddenunsent", { ...unsaved, uncommitted: { count: 0, paths: [] }, left: part.kept.left }], ["nobranch", { ...unsaved, branch: "task/j", headSha: null, delivered: false, uncommitted: { count: 0, paths: [] } }], ["fresh", { branch: null, headSha: null, delivered: false, commits: 0, uncommitted: { count: 0, paths: [] } }]]) {
    await w.start(job, null);
    await w.pause(`${job}:1`, git);
  }
  const file = join(w.dir, "coordinator-machines-own-s1.json");
  const recs = JSON.parse(readFileSync(file, "utf8")).machines;
  assert.deepEqual(Object.values(recs).map((r) => [r.runKey, r.keep, Math.round((r.deleteAt - Date.now()) / 3_600_000)]), [["whole:1", false, 4], ["part:1", true, 168], ["none:1", true, 168], ["nogit:1", true, 168], ["hidden:1", true, 168], ["hiddenunsent:1", true, 168], ["nobranch:1", true, 168], ["fresh:1", false, 4]]);
});

test("capacity says which runs hold a place there", async (t) => {
  const w = await slowServer(t, { quick: true });
  await w.start("a", 2);
  await w.start("b", 2);
  await w.pause("a:1");
  assert.deepEqual((await w.plugin.capacity("p", { id: "s1", address: "https://box.example" })).taken, ["b:1"]);
});

test("a server the user never edited has no limit of the box's own", async (t) => {
  const w = await slowServer(t, { quick: true });
  for (const job of ["a", "b", "c", "d"]) await w.start(job, null);
  assert.equal(w.plugin.servers().s1.running, 4);
});

const ROUTE = { domain: "models.example.com", path: "/v1/responses", headers: { authorization: "Bearer MARKER-KEY" }, config: { providers: {} } };

test("a server of an older release turns a model route down, without failing there; Claude goes as before", async (t) => {
  const w = submissions(t, {});
  w.add("job:1");
  w.plugin.admit({ jobId: "job", server: { id: "s1", address: "https://box.example" } });
  await assert.rejects(w.plugin.submitted("job:1", ROUTE), (e) => e.code === "unavailable" && /takes Claude only until it updates itself/.test(e.message));
  assert.equal(w.text("job:1"), "go");
  await w.plugin.submitted("job:1", { token: "login" });
});

test("a model route is given again whole to a task whose service is down, and a renewed one replaces it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-ownc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  const plugin = createPlugin({
    core: { linkState: () => "unreachable", giveUp: () => {} },
    store: { getRun: () => ({ run: { status: "running" } }) },
    events: { serverCommand: async () => ({ ok: true, workspace: { name: "t-1", image: "p", state: "running", active: false } }) },
    config: { machines: { box: "box-1", stateFile: join(dir, "machines.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } },
    create: ({ provider }) => ({
      records: () => (provider ? { "job:1": { runKey: "job:1", workerId: "w1", vmId: "t-1", state: "running" } } : {}),
      holds: () => Boolean(provider),
      login: async (next) => void sent.push(next),
      stop: () => {},
    }),
    log: () => {},
  });
  t.after(() => plugin.stop());
  const renewed = { ...ROUTE, headers: { authorization: "Bearer MARKER-NEW" } };
  await plugin.login({ key: "job:1", ...ROUTE });
  await plugin.login({ key: "job:1", ...renewed });
  sent.length = 0;
  await plugin.checkLost();
  assert.deepEqual(sent, [{ key: "job:1", ...renewed }]);
});

test("capacity asks a server about routes only when a route is to go there", async (t) => {
  for (const [knows, routes] of [[["commands", "routes"], true], [["commands"], false], [undefined, false]]) {
    const w = await slowServer(t, { quick: true });
    t.mock.timers.reset();
    w.knows = knows;
    const server = { id: "s1", address: "https://box.example" };
    assert.equal((await w.plugin.capacity("p", { ...server, route: true })).routes, routes);
    w.asked.length = 0;
    assert.equal("routes" in (await w.plugin.capacity("p", server)), false);
    assert.deepEqual(w.asked, ["room"]);
  }
});

// ---- a server short of disk for the project's copy: the whole way of a launch ----

/** A launch over `slowServer`'s server and a Freestyle that takes anything while it is on. → where it went, and what counted */
async function launched(t, { freestyle, ...server }) {
  const w = await slowServer(t, { quick: true });
  t.mock.timers.reset();
  Object.assign(w, server);
  const went = [];
  const counted = [];
  const lines = [];
  const remote = createRemoteJobs({
    link: {
      prepare: async ({ server }) => (server ? { ready: true } : { ready: freestyle }),
      capacity: async (slug, server) => (server ? w.plugin.capacity(slug, server) : { machines: 0, spentUsd: 0 }),
      holder: async () => null,
      abandon: async () => ({ ok: true }),
      // (as the coordinator's POST /runs answers: a refusal with a code is an answer, anything else fails the call)
      submit: async ({ server }) => {
        if (server) {
          const refused = await w.start("job:1", null).then(() => null, (e) => e);
          if (refused?.code) return { ok: false, code: refused.code, error: refused.message };
          if (refused) throw refused;
        }
        went.push(server?.id ?? "freestyle");
        return { ok: true, fresh: true };
      },
    },
    engine: () => ({}),
    settings: () => (freestyle ? { enabled: true, projects: { p: { setup: "true" } }, agents: "all", maxMachines: 3, dailyUsd: 30 } : null),
    home: "/home/me",
    projectOf: async () => "p",
    author: async () => ({ name: "n", email: "e@x" }),
    git: async () => "",
    loginFor: async () => ({ token: "login" }),
    packFor: async () => undefined,
    servers: async () => [{ id: "s1", address: "https://box.example", addedAt: 1, state: "ready", readings: { running: 0, max: 10, memoryAvailable: 8e9, memoryTotal: 16e9, load: 0, cores: 8 } }],
    started: (id, ok) => counted.push([id, ok]),
    onLoginChange: () => {},
    liveRuns: async () => [],
    log: (l) => lines.push(l),
  });
  const model = { providerID: "anthropic", modelID: "claude-x" };
  const job = { id: "job", name: "fix", isolation: "worktree", parentDirectory: "/repo", childSessionID: "ses_1", launch: { messageId: "msg_1", model }, place: { on: "machine", key: "job:1", tried: 1 } };
  const answer = await remote.launch(job, { model, agent: "agent-dev", prompt: "go", baseCommit: "abc", permission: [] });
  return { accepted: answer.accepted, went, counted, makes: w.count("make"), why: answer.why };
}
const NO_DISK = "this server has not enough free disk for another copy of the project (10 GB stay free)";

test("a server with a place but too little disk for the project's copy: Freestyle takes the task, or the box when it is off", async (t) => {
  for (const [freestyle, went] of [[true, ["freestyle"]], [false, []]]) {
    const got = await launched(t, { freestyle, refusal: NO_DISK, short: true });
    assert.deepEqual([got.accepted, got.went, got.makes, got.counted], [freestyle, went, 0, []]);
  }
});

test("a copy refused for disk at the last moment is a full server, not a start that failed there", async (t) => {
  const got = await launched(t, { freestyle: false, refusal: NO_DISK });
  assert.deepEqual([got.accepted, got.makes, got.counted], [false, 1, []]);
  assert.match(got.why, /^full: .*not enough free disk/);
});

test("a server of an older release, which names no project it is short of disk for, takes a task as before", async (t) => {
  const got = await launched(t, { freestyle: true });
  assert.deepEqual([got.accepted, got.went, got.counted], [true, ["s1"], [["s1", true]]]);
});
