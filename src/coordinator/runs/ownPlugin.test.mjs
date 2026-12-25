// The chooser over one set of machines per server: the 10-minute loss rule. The sets themselves are `plugin.mjs`'s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPlugin, installOf, LOST_NOTE } from "./ownPlugin.mjs";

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

const AGENT_NOTE = "Note from Manta: this project's packages did not install when its copy for this server was prepared, so they may be missing. If your work needs them, run `npm ci` first and read its error. If they still can't be installed, say so in your report and name the checks you could not run.";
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
  assert.deepEqual(await w.plugin.result({ key: "job:1", git: CLEAN_GIT }), { note: RESULT_NOTE });
  w.note = "2 files are in no commit.";
  const unsaved = { ...CLEAN_GIT, uncommitted: { count: 2, paths: ["a", "b"] } };
  assert.deepEqual(await w.plugin.result({ key: "job:1", git: unsaved }), { note: `2 files are in no commit. ${RESULT_NOTE}` });
  assert.deepEqual(await w.plugin.result({ key: "job:1", endCode: "machine-lost", git: null }), { note: `${LOST_NOTE} ${RESULT_NOTE}` });
  // the box writes its own warning about unsaved files only when there is no note
  w.note = undefined;
  assert.deepEqual(await w.plugin.result({ key: "job:1", git: unsaved }), {});
});
