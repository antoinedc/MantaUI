// workers.mjs beside the end-to-end run (workers.e2e.mjs): what a real start can't easily show, with the coordinator's link faked.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { statePath } from "../shared/paths.mjs";
import { isPrivateServerUrl } from "../shared/transport.mjs";
import { publicBaseUrl } from "./gatewayRegister.mjs";
import { gitRun } from "./gitExec.mjs";
import { createOwnFreestyleKey } from "./ownFreestyleKey.mjs";
import { createOwnServers } from "./ownServers.mjs";
import { createKnowledgeEngine } from "./knowledge/engine.mjs";
import { makeRepo } from "./knowledge/testHelpers.mjs";
import { _setWorkerTestOverrides, agentDefinition, createForgeFetch, createWorkers } from "./workers.mjs";

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-workers-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function world(t, { settings, jobs = [], forms = [], readSession, refused, publicUrl = () => "", ...more } = {}) {
  const dir = temp(t);
  const settingsFile = join(dir, "workers.json");
  if (settings) writeFileSync(settingsFile, JSON.stringify(settings));
  const seen = { starts: [], abandoned: [], removed: [], usage: [], host: null, events: [], resynced: [] };
  const link = {
    engine: () => null,
    abandon: async (key) => (seen.abandoned.push(key), { ok: true }),
    remove: async (key) => (seen.removed.push(key), { ok: true }),
    prepare: async () => ({ ready: false }),
    capacity: async () => ({ machines: 0, spentUsd: 0 }),
    settings: async () => {},
    close: async () => {},
    authorizes: () => true,
    pipeHttp: () => {},
  };
  _setWorkerTestOverrides({ publicUrl: "https://box.example" });
  t.after(() => _setWorkerTestOverrides(null));
  const workers = await createWorkers({
    oc: { readSession, setSessionHost: (h) => (seen.host = h), listQuestionForms: async (sid) => forms.filter((f) => f.sessionID === sid), listPermissions: async () => [] },
    engine: () => ({ remoteUsage: async (key, row) => void seen.usage.push([key, row.id]) }),
    records: async () => jobs,
    git: async (args) => ({ stdout: execFileSync("git", args, { encoding: "utf8" }) }),
    copiesDir: join(dir, "copies"),
    registry: async () => ({ lookup: async () => ({ slug: "proj" }) }),
    seats: () => ({}),
    onAccounts: () => () => {},
    publicUrl,
    boxId: () => "box-1",
    api: "http://127.0.0.1:1",
    releaseRoot: join(import.meta.dirname, "..", ".."),
    onEvent: (e) => seen.events.push(e),
    resync: async (ids) => void seen.resynced.push(ids),
    hasForm: async () => false,
    onAccountRefused: refused,
    settingsFile,
    log: () => {},
    start: (opts) => (seen.starts.push(opts), link),
    ...more,
  });
  t.after(() => workers.close());
  return { workers, seen, settingsFile, dir };
}

const ON = { enabled: true, agents: ["dev"], maxMachines: 3, dailyUsd: 30, projects: { proj: { setup: "true" } } };
const onMachine = (id, key, more = {}) => ({ id, status: "done", childSessionID: `ses_${id}`, place: { on: "machine", key, tried: 1, ...more } });

test("off: no coordinator, no remote, every gate and list as today", async (t) => {
  const { workers, seen } = await world(t);
  workers.start();
  assert.equal(workers.remote(), undefined);
  assert.equal(seen.starts.length, 0);
  assert.equal(seen.host, null);
  assert.equal(workers.pipeHttp({}, {}, "/worker/v1/enroll"), false);
  assert.equal(workers.authorizes({ socket: { remoteAddress: "127.0.0.1" }, headers: {} }), false);
  assert.deepEqual(workers.localSessions(["a"]), ["a"]);
});

test("set up for sandboxes: the box's own list of projects, or every project for a saved key", async (t) => {
  const listed = await world(t, { settings: ON });
  assert.equal(listed.workers.setUpForSandboxes("proj"), true);
  assert.equal(listed.workers.setUpForSandboxes("another"), false);
  const none = await world(t);
  assert.equal(none.workers.setUpForSandboxes("proj"), false);
  savedKey(t, none.workers);
  assert.equal(none.workers.setUpForSandboxes("another"), true);
});

/** Manta's copy of a saved key, as `ownFreestyleKey.mjs` writes it (the state folder here is the test's sandbox). */
function savedKey(t, workers) {
  mkdirSync(dirname(workers.keyCopy), { recursive: true });
  writeFileSync(workers.keyCopy, "MARKER-key");
  t.after(() => rmSync(workers.keyCopy, { force: true }));
}

test("a saved key and no workers.json: every project and agent, 5 machines and $5 a day, with Manta's copy of the key", async (t) => {
  const said = [];
  const { workers, seen } = await world(t, { refused: (why) => said.push(why) });
  savedKey(t, workers);
  assert.deepEqual(workers.settings(), { enabled: true, projects: "all", agents: "all", maxMachines: 5, dailyUsd: 5 });
  assert.ok(workers.remote());
  await workers.remote().free();
  const { machines } = seen.starts[0].config;
  assert.deepEqual([machines.keyFile, machines.usedKeyFile, machines.settings], [workers.keyCopy, `${workers.keyCopy}.used`, { projects: "all", maxMachines: 5, dailyUsd: 5 }]);
  await seen.starts[0].handlers.account({ why: "full" });
  assert.deepEqual(said, ["full"]);
  rmSync(workers.keyCopy);
  assert.equal(workers.settings(), null);
  assert.equal(await workers.remote().free(), false);
});

test("a workers.json written by hand wins over a saved key, also one that can't be read", async (t) => {
  const { workers, settingsFile } = await world(t, { settings: ON });
  savedKey(t, workers);
  assert.deepEqual(workers.settings(), ON);
  writeFileSync(settingsFile, "{ not json");
  assert.equal(workers.settings(), null);
});

test("turned on in the file while the server runs: there is a remote at the next use", async (t) => {
  const { workers, settingsFile } = await world(t);
  assert.equal(workers.remote(), undefined);
  writeFileSync(settingsFile, JSON.stringify(ON));
  assert.ok(workers.remote());
});

test("turned off with a task still on a machine: it is started again after a restart, to finish", async (t) => {
  const { workers, seen } = await world(t, { jobs: [{ ...onMachine("j1", "j1:1"), status: "running" }] });
  workers.start();
  assert.equal(seen.starts.length, 1);
});

test("a usage row of an attempt no record names lands on the task's newest round, once", async (t) => {
  const jobs = [onMachine("j1", "j1:2"), onMachine("j2", "j1:3"), onMachine("k", "k:1", { usageRows: [9] })];
  const { workers, seen } = await world(t, { settings: ON, jobs });
  workers.start();
  const { handlers } = seen.starts[0];
  await handlers.usage({ id: 1, jobId: "j1", attempt: 1 });
  await handlers.usage({ id: 2, jobId: "j1", attempt: 2 });
  await handlers.usage({ id: 9, jobId: "k", attempt: 1 });
  assert.deepEqual(seen.usage, [["j1:3", 1], ["j1:2", 2]]);
});

test("the local worker's run number is not a newer round: a forgotten attempt's usage still lands on the newest machine round", async (t) => {
  const jobs = [onMachine("j1", "j1:1000000", { local: true }), onMachine("j2", "j1:3")];
  const { workers, seen } = await world(t, { settings: ON, jobs });
  workers.start();
  await seen.starts[0].handlers.usage({ id: 1, jobId: "j1", attempt: 2 });
  assert.deepEqual(seen.usage, [["j1:3", 1]]);
});

test("a refused launch leaves the session to this box, whatever the coordinator says of it", async (t) => {
  const { workers, seen, dir } = await world(t, { settings: ON });
  workers.start();
  seen.starts[0].handlers.conv({ kind: "status", status: { id: "ses_a", state: "busy" } });
  seen.starts[0].handlers.conv({ kind: "status", status: { id: "ses_b", state: "busy" } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(workers.localSessions(["ses_a", "ses_b"]), []);
  const job = { id: "a", childSessionID: "ses_a", parentDirectory: dir, agent: "agent-dev", isolation: "worktree", place: { on: "machine", key: "a:1" } };
  const res = await workers.remote().launch(job, { model: { providerID: "anthropic", modelID: "m" }, baseCommit: "0".repeat(40) });
  assert.equal(res.accepted, false);
  assert.equal(seen.host.owns("ses_a"), false);
  assert.deepEqual(seen.host.running(), ["ses_b"]);
  assert.deepEqual(workers.localSessions(["ses_a", "ses_b"]), ["ses_a"]);
  // and its late events never reach the server
  seen.starts[0].handlers.conv({ kind: "event", event: { event: { type: "x", data: { sessionID: "ses_a" } } } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen.events, []);
});

test("removing a running task's machine (it goes on the box) gives the run up for good; an ended one only removes", async (t) => {
  const { workers, seen } = await world(t, { settings: ON });
  workers.start();
  const remote = workers.remote();
  await remote.remove({ ...onMachine("a", "a:1"), status: "running" });
  await remote.remove(onMachine("b", "b:1"));
  assert.deepEqual([seen.abandoned, seen.removed], [["a:1"], ["b:1"]]);
  assert.equal(seen.host.owns("ses_a"), false);
});

test("tasks on machines don't count as running on this box", async (t) => {
  const { workers } = await world(t);
  assert.deepEqual([...workers.boxTasks(new Set(["a", "b"]), [onMachine("a", "a:1"), { id: "b" }])], ["b"]);
});

test("the forge fetch answers with a copy holding the remote's default branch", async (t) => {
  const dir = temp(t);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const [origin, repo] = [join(dir, "origin.git"), join(dir, "repo")];
  git("init", "--quiet", "--bare", "-b", "trunk", origin);
  git("clone", "--quiet", origin, repo);
  git("-C", repo, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "--allow-empty", "-m", "one");
  git("-C", repo, "push", "--quiet", "origin", "HEAD:trunk");
  const sha = git("-C", repo, "rev-parse", "HEAD");
  const fetch = createForgeFetch({ git: gitRun, copiesDir: join(dir, "copies"), storePath: join(dir, "forge.json"), allowLocalRemotes: true });
  const res = await fetch(repo);
  assert.equal(res.branch, "trunk");
  assert.equal(git("--git-dir", res.repo, "rev-parse", "refs/heads/trunk"), sha);
  // without the test's switch a folder is never a remote
  await assert.rejects(createForgeFetch({ git: gitRun, copiesDir: join(dir, "c2"), storePath: join(dir, "f2.json") })(repo), /no remote/);
});

test("after a cut only the named sessions are read again, and a question heard twice reaches the server once", async (t) => {
  const form = (id, sessionID) => ({ id, sessionID, mode: "form", metadata: { kind: "question" }, fields: [] });
  const { workers, seen } = await world(t, { settings: ON, forms: [form("frm_a", "ses_a"), form("frm_b", "ses_b")] });
  workers.start();
  const { handlers } = seen.starts[0];
  await handlers.conv({ kind: "resync", sessions: ["ses_a"] });
  await handlers.question({ ask: { askId: "frm_a", kind: "question", body: form("frm_a", "ses_a") } });
  assert.deepEqual(seen.resynced, [["ses_a"]]);
  assert.deepEqual(seen.events.map((e) => [e.type, e.data.form.id]), [["form.created", "frm_a"]]);
});

test("an agent's definition is the box's block with its compiled prompt; missing either is an error", async (t) => {
  const file = join(temp(t), ".compiled.md");
  writeFileSync(file, "You are Dev.\n");
  const block = { mode: "all", description: "Dev", prompt: `{file:${file}}`, model: "anthropic/x", permission: { edit: { "/a/**": "deny" } } };
  const readConfig = async () => ({ agent: { "agent-dev": block, "agent-gone": { ...block, prompt: `{file:${file}.not}` } } });
  assert.deepEqual(await agentDefinition("agent-dev", { readConfig }), { description: "Dev", mode: "all", permission: block.permission, prompt: "You are Dev.\n" });
  await assert.rejects(agentDefinition("agent-ops", { readConfig }), /no definition of "agent-ops"/);
  await assert.rejects(agentDefinition("agent-gone", { readConfig }), /compiled prompt of "agent-gone"/);
  // the engine's own agent needs none; one this box gives a prompt still travels
  assert.equal(await agentDefinition("build", { readConfig }), null);
  assert.equal((await agentDefinition("build", { readConfig: async () => ({ agent: { build: { prompt: "Mine." } } }) })).prompt, "Mine.");
});

test("a question or permission request from a machine reaches the server once, from the stored event and not from the live one", async (t) => {
  const { workers, seen } = await world(t, { settings: ON });
  workers.start();
  const { handlers } = seen.starts[0];
  await handlers.conv({ kind: "status", status: { id: "ses_a", state: "busy" } });
  await handlers.conv({ kind: "status", status: { id: "ses_sub", parentID: "ses_a", state: "busy" } });
  const live = async (type, data) => {
    await handlers.conv({ kind: "event", event: { event: { type, data } } });
    await new Promise((r) => setImmediate(r));
  };
  const form = (id, sessionID) => ({ id, sessionID, mode: "form", metadata: { kind: "question" }, fields: [] });
  const asks = [
    ["form.created", { form: form("frm_a", "ses_a") }, { askId: "frm_a", kind: "question", body: form("frm_a", "ses_a") }],
    ["permission.asked", { id: "per_a", sessionID: "ses_a" }, { askId: "per_a", kind: "permission", body: { id: "per_a", sessionID: "ses_a" } }],
    ["form.created", { form: form("frm_sub", "ses_sub") }, { askId: "frm_sub", kind: "question", body: form("frm_sub", "ses_sub") }],
  ];
  for (const [type, data, ask] of asks) {
    seen.events.length = 0;
    await live(type, data);
    assert.deepEqual(seen.events, [], `${ask.askId}: the live event alone`);
    await handlers.question({ ask });
    assert.deepEqual(seen.events, [{ type, data }], `${ask.askId}: the stored one`);
  }
});

test("a machine's uploaded copy is taken only from the coordinator's own call on this machine", async (t) => {
  const { workers } = await world(t, { settings: ON });
  const req = (remoteAddress, headers = { "x-manta-file": encodeURIComponent("/box/a b.csv") }) => ({ socket: { remoteAddress }, headers });
  assert.equal(workers.fileOf(req("127.0.0.1")), undefined, "nothing is started");
  workers.start();
  assert.equal(workers.fileOf(req("127.0.0.1")), "/box/a b.csv");
  assert.equal(workers.fileOf(req("10.0.0.9")), undefined);
  assert.equal(workers.fileOf(req("127.0.0.1", {})), undefined);
});

test("a machine's call covers only the pages of the sessions the coordinator names; a call of the box's own, all", async (t) => {
  const { workers } = await world(t, { settings: ON });
  const req = (remoteAddress, headers = { "x-manta-sessions": "ses_a,ses_b" }) => ({ socket: { remoteAddress }, headers });
  assert.equal(workers.pageOwners(req("127.0.0.1")), undefined, "nothing is started");
  workers.start();
  assert.deepEqual(workers.pageOwners(req("127.0.0.1")), new Set(["ses_a", "ses_b"]));
  assert.deepEqual(workers.pageOwners(req("127.0.0.1", {})), new Set(), "the coordinator named none: none");
  assert.equal(workers.pageOwners(req("10.0.0.9")), undefined);
});

test("whether a session is the box's is asked of the box's own engine, past the machines' sessions", async (t) => {
  const answers = { ses_box: "found", ses_sub: "missing", ses_dunno: "unknown" };
  const routed = [];
  const { workers, seen } = await world(t, {
    settings: ON,
    readSession: async (id) => {
      await null;
      routed.push(seen.host.owns(id));
      return { state: answers[id] };
    },
  });
  workers.start();
  // a machine's event named the box's session before: it would be sent to the coordinator
  seen.starts[0].handlers.conv({ kind: "status", status: { id: "ses_box", state: "busy" } });
  await new Promise((r) => setImmediate(r));
  const { boxSession } = seen.starts[0];
  assert.equal(await boxSession("ses_box"), true);
  assert.equal(await boxSession("ses_sub"), false);
  await assert.rejects(boxSession("ses_dunno"), /ses_dunno/);
  assert.deepEqual(routed, [false, false, false]);
  assert.equal(seen.host.owns("ses_box"), true, "as before outside the question");
});

// index.mjs can't be imported (it boots the server): its `machineAddress` is read out of it and run, and both users of it are checked
test("a server on Tailscale or macOS has no address for machines: Manta says so and no coordinator starts", async (t) => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const nodes = [];
  const walk = (node) => (nodes.push(node), ts.forEachChild(node, walk));
  walk(ts.createSourceFile("index.mjs", index, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
  const passed = (factory) => {
    const call = nodes.find((n) => ts.isCallExpression(n) && n.expression.getText() === factory);
    return call.arguments[0].properties.find((p) => p.name.getText() === "publicUrl").getText();
  };
  assert.deepEqual([passed("createWorkers"), passed("createOwnFreestyleKey")], ["publicUrl: machineAddress", "publicUrl: machineAddress"]);
  const source = nodes.find((n) => ts.isFunctionDeclaration(n) && n.name.text === "machineAddress").getText();

  const box = temp(t);
  const ingress = (value) => writeFileSync(join(box, "ingress.json"), JSON.stringify(value));
  writeFileSync(join(box, "auth.json"), JSON.stringify({ gateway_host: "box.example" }));
  const on = (platform) => new Function("process", "publicBaseUrl", "isPrivateServerUrl", `return ${source}`)({ platform }, () => publicBaseUrl(join(box, "auth.json")), isPrivateServerUrl);
  ingress({ mode: "public" });
  assert.equal(on("linux")(), "https://box.example");
  assert.equal(on("darwin")(), "");

  ingress({ mode: "tailscale", serverUrl: "http://box.tail1234.ts.net:8787" });
  const { workers, seen } = await world(t, { settings: ON, publicUrl: on("linux") });
  _setWorkerTestOverrides(null);
  const posts = [];
  const own = createOwnFreestyleKey({
    loadSecrets: () => [{ key: "MANTA_FREESTYLE_KEY", value: "MARKER-key", scope: "shared" }],
    keyFile: join(box, "key"),
    stateFile: join(box, "notices.json"),
    machinesFile: join(box, "machines.json"),
    settings: () => ({ enabled: true }),
    publicUrl: on("linux"),
    checkKey: async () => "ok",
    records: async () => [],
    post: async (text) => (posts.push(text), true),
    setTimer: () => ({}),
  });
  await own.sync();
  assert.match(posts.join(), /machines can't reach this server, so tasks still run here/);
  assert.equal(await workers.remote().room({ id: "j1" }), "full");
  assert.equal(seen.starts.length, 0);
});

const oneServer = { list: () => [{ id: "srv1", address: "https://box.example", contact: "heard" }], ids: () => ["srv1"] };
/** The coordinator, as far as servers go. */
const serverLink = (over = {}) => ({ engine: () => null, abandon: async () => ({ ok: true }), close: async () => {}, capacity: async () => ({ room: 1 }), ownServers: async () => ({}), ownListed: async () => {}, ...over });

test("tasks on the user's own server: on when a server is listed, also with no settings file; with none, nothing starts", async (t) => {
  const none = await world(t, { ownServers: { list: () => [], ids: () => [] } });
  assert.equal(none.workers.remote(), undefined);
  none.workers.start();
  assert.equal(none.seen.starts.length, 0);
  assert.deepEqual(await none.workers.servers(), []);
  assert.equal(none.seen.starts.length, 0, "reading the list of none starts nothing");
  const on = await world(t, { ownServers: oneServer });
  assert.ok(on.workers.remote());
  on.workers.start();
  const [{ config }] = on.seen.starts;
  assert.match(config.plugin, /ownPlugin\.mjs$/);
  assert.deepEqual(config.machines.own, { servers: [{ id: "srv1", address: "https://box.example" }], listed: ["srv1"] });
});

test("a joined server that never called gets no task; after its first call it can, without a box restart", async (t) => {
  const dir = temp(t);
  const box = createOwnServers({ releaseRoot: dir, boxId: () => "box-1", file: join(dir, "servers.json"), cacheDir: join(dir, "cache"), release: async () => "r1", pack: async (_root, out) => writeFileSync(out, "tar"), nodeSum: async () => "sum", holdMs: 10, log: () => {} });
  const http = createHttp((req, res) => box.handle(req, res, req.url));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => (box.wakeAll(), http.closeAllConnections(), http.close()));
  const post = async (name, body, credential) => (await fetch(`http://127.0.0.1:${http.address().port}/worker/v1/server/${name}`, { method: "POST", headers: credential ? { authorization: `Server ${credential}` } : {}, body: JSON.stringify(body) })).json();
  const { workers, seen } = await world(t, { ownServers: box });
  workers.start();
  const { command } = await box.mintCommand("https://box.example");
  const { credential, serverId } = await post("join", { code: command.split("'").at(-2), hostname: "h" });
  assert.equal(workers.remote(), undefined);
  await post("poll", { release: "r1" }, credential);
  assert.ok(workers.remote());
  await workers.remote().free();
  assert.deepEqual(seen.starts.at(-1).config.machines.own.servers, [{ id: serverId, address: "https://box.example" }]);
});

test("what a server's latest readings say of its safety check reaches the placement", async (t) => {
  for (const [readings, free] of [[{ walls: false }, false], [{ walls: true }, true], [null, true]]) {
    const ownServers = { ...oneServer, list: () => [{ ...oneServer.list()[0], readings }] };
    const { workers } = await world(t, { ownServers, start: () => serverLink() });
    workers.start();
    assert.equal(await workers.remote().free(), free, JSON.stringify(readings));
  }
});

test("the app's list and placement get the same state, with what runs there and the titles of the work only there", async (t) => {
  const jobs = [{ id: "j1", title: "Fix the login", status: "done", place: { on: "machine", key: "j1:2" } }];
  const link = serverLink({ ownServers: async () => ({ srv1: { running: 3, unsaved: ["j1", "gone"], copies: 0, lostAt: null } }) });
  const ownServers = { ...oneServer, list: () => [{ ...oneServer.list()[0], readings: { walls: true, running: 2, max: 2 } }] };
  const { workers } = await world(t, { ownServers, jobs, start: () => link });
  const [row] = await workers.servers();
  assert.deepEqual([row.state, row.running, row.unsaved], ["full", 3, ["Fix the login", "a task"]]);
  workers.start();
  assert.equal(await workers.remote().free(), false, "a full server takes nothing");
});

test("a coordinator that doesn't answer leaves the work only there unknown, not none", async (t) => {
  const link = serverLink({ ownServers: async () => Promise.reject(new Error("gone")) });
  const { workers } = await world(t, { ownServers: oneServer, start: () => link });
  assert.equal((await workers.servers())[0].unsaved, null);
});

test("a server is busy while the coordinator has a task on it, and unknown is not idle", async (t) => {
  let facts = { srv1: { running: 1 } };
  const link = serverLink({ ownServers: async () => facts });
  const { workers } = await world(t, { ownServers: oneServer, start: () => link });
  assert.equal(await workers.serverBusy("srv1"), true);
  facts = { srv1: { running: 0 } };
  assert.equal(await workers.serverBusy("srv1"), false);
  link.ownServers = async () => Promise.reject(new Error("gone"));
  await assert.rejects(workers.serverBusy("srv1"), /gone/);
});

test("a server is busy while a launch is on its way to it, before the coordinator counts the task", async (t) => {
  const dir = temp(t);
  const credentialFile = join(dir, "login.json");
  writeFileSync(credentialFile, JSON.stringify({ claudeAiOauth: { accessToken: "MARKER-login" } }));
  process.env.MANTA_OPENCODE_CONFIG = join(dir, "opencode.json");
  t.after(() => delete process.env.MANTA_OPENCODE_CONFIG);
  writeFileSync(process.env.MANTA_OPENCODE_CONFIG, JSON.stringify({ agent: { "agent-dev": { prompt: "Build it." } } }));
  const submitted = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const link = serverLink({
    ownServers: async () => ({ srv1: { running: 0 } }),
    prepare: async () => ({ ready: true }),
    holder: async () => null,
    submit: async () => (submitted.resolve(), answer.promise),
  });
  const { workers } = await world(t, {
    ownServers: oneServer,
    start: () => link,
    git: async () => ({ stdout: "x" }),
    seats: () => ({ resolve: async () => ({ live: false, credentialFile }) }),
  });
  workers.start();
  const job = { id: "a", childSessionID: "ses_a", parentDirectory: dir, agent: "agent-dev", isolation: "worktree", place: { on: "machine", key: "a:1" } };
  const launch = workers.remote().launch(job, { model: { providerID: "anthropic", modelID: "m" }, prompt: "fix", baseCommit: "0".repeat(40) });
  // (a launch that ends before it is sent fails here instead of hanging)
  await Promise.race([submitted.promise, launch.then((r) => assert.fail(`not sent: ${r.why}`))]);
  const busy = await workers.serverBusy("srv1");
  // answered before anything is asserted: a launch left on its way holds the run open for its two minutes
  answer.resolve({ ok: true });
  assert.equal((await launch).accepted, true);
  assert.equal(busy, true);
  assert.equal(await workers.serverBusy("srv1"), false);
});

test("a removed server is named to the coordinator; a list that can't be read names nothing", async (t) => {
  const told = [];
  let ids = () => ["srv1"];
  const ownServers = { ...oneServer, ids: () => ids() };
  const { workers } = await world(t, { ownServers, start: () => serverLink({ ownListed: async (x) => told.push(x) }) });
  workers.start();
  ids = () => [];
  await workers.serversRemoved();
  ids = () => {
    throw new Error("the list of own servers can't be read (not JSON)");
  };
  await workers.serversRemoved();
  assert.deepEqual(told, [[]]);
});

test("a server list that can't be read does not stop the box's start, and nothing is forgotten", async (t) => {
  const logged = [];
  const broken = {
    list: () => {
      throw new Error("the list of own servers can't be read (not JSON)");
    },
    ids: () => broken.list(),
  };
  const index = statePath("coordinator-own-servers.json");
  mkdirSync(dirname(index), { recursive: true });
  writeFileSync(index, JSON.stringify({ srv1: "https://box.example" }));
  t.after(() => rmSync(index, { force: true }));
  const { workers, seen } = await world(t, { settings: ON, ownServers: broken, log: (l) => logged.push(l) });
  workers.start();
  assert.ok(workers.remote());
  assert.equal(seen.starts[0].config.machines.own.listed, null);
  await assert.rejects(workers.servers(), /can't be read/, "the app is told, not shown an empty list");
});

test("a question whose id another task holds is ignored", async (t) => {
  const { workers, seen } = await world(t, { settings: ON, askHolder: (_kind, id) => (id === "per_a" ? "ses_a" : undefined) });
  workers.start();
  const { handlers } = seen.starts[0];
  await handlers.question({ ask: { askId: "per_a", kind: "permission", body: { id: "per_a", sessionID: "ses_other" } } });
  assert.deepEqual(seen.events, []);
  await handlers.question({ ask: { askId: "per_a", kind: "permission", body: { id: "per_a", sessionID: "ses_a" } } });
  assert.equal(seen.events.length, 1);
});

test("the pilot's variable is ignored: set to anything, a server takes tasks as with it unset", async (t) => {
  const before = process.env.MANTA_OWN_SERVER_TASKS;
  t.after(() => (before === undefined ? delete process.env.MANTA_OWN_SERVER_TASKS : (process.env.MANTA_OWN_SERVER_TASKS = before)));
  for (const value of [undefined, "1", "os486-", "nonsense !"]) {
    if (value === undefined) delete process.env.MANTA_OWN_SERVER_TASKS;
    else process.env.MANTA_OWN_SERVER_TASKS = value;
    const asked = [];
    const logged = [];
    const link = serverLink({ prepare: async (p) => (asked.push(p.server?.id), { ready: false }), capacity: async () => ({ room: 1, machines: 0, spentUsd: 0 }) });
    const { workers } = await world(t, { ownServers: oneServer, log: (l) => logged.push(l), start: () => link });
    workers.start();
    await workers.remote().room({ name: "fix", isolation: "worktree", parentDirectory: "/repo", launch: { model: { providerID: "anthropic" } } });
    assert.deepEqual([await workers.remote().free(), asked, logged.filter((l) => /OWN_SERVER/.test(l))], [true, ["srv1"], []], String(value));
  }
});

test("sandboxes: one Freestyle entry; an unsaved task has its title and project", async (t) => {
  const file = statePath("coordinator-machines.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ machines: { "job-1:1": { state: "paused", keep: true, rescue: { tries: 2, done: "failed" }, deleteAt: Date.now() + 3600000, billing: null } }, builds: {} }));
  t.after(() => rmSync(file, { force: true }));
  const jobs = [onMachine("j1", "job-1:1", {})];
  Object.assign(jobs[0], { title: "Retry payments", parentDirectory: "/x/web-shop" });
  const { workers, seen } = await world(t, { jobs });
  savedKey(t, workers);
  const [entry] = await workers.sandboxes();
  assert.equal(entry.state, "ready");
  assert.deepEqual(entry.unsaved.first.map((u) => [u.title, u.project]), [["Retry payments", "web-shop"]]);
  assert.equal(seen.starts.length, 1);
});

test("a limit set on the page is saved, in force at once and told to the coordinator; what runs is left alone", async (t) => {
  const told = [];
  const link = { capacity: async () => ({ machines: 3, spentUsd: 0 }), settings: async (s) => void told.push(s), prepare: async () => ({ ready: false }), close: async () => {}, abandon: async () => assert.fail("nothing is stopped"), remove: async () => assert.fail("nothing is stopped") };
  const { workers, settingsFile } = await world(t, { settings: ON, start: () => link });
  workers.start();
  savedKey(t, workers);
  assert.equal((await workers.sandboxes())[0].limits, "editable");
  assert.deepEqual(await workers.setFreestyleLimit("maxMachines", 1), { ok: true });
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")), { ...ON, maxMachines: 1 });
  assert.equal(workers.settings().maxMachines, 1);
  assert.deepEqual(told, [{ projects: ON.projects, maxMachines: 1, dailyUsd: 30 }]);
  const [entry] = await workers.sandboxes();
  assert.equal(entry.maxRunning, 1);
});

/** A coordinator that takes settings only while `up`. */
function settingsLink() {
  const state = { up: true, hang: false, told: [] };
  const link = {
    engine: () => null,
    capacity: async () => ({ machines: 0, spentUsd: 0 }),
    prepare: async () => ({ ready: false }),
    close: async () => {},
    settings: (s) => {
      if (state.hang) return new Promise(() => {});
      if (!state.up) return Promise.reject(new Error("connect ECONNREFUSED"));
      state.told.push(s);
      return Promise.resolve({ ok: true });
    },
  };
  return { link, state };
}

test("a limit the coordinator doesn't accept is saved and said to be not in use yet, and sent again when it is back", async (t) => {
  const { link, state } = settingsLink();
  const { workers, seen, settingsFile } = await world(t, { settings: ON, start: (opts) => (seen.starts.push(opts), link) });
  workers.start();
  _setWorkerTestOverrides({ publicUrl: "https://box.example", settingsWaitMs: 30 });
  for (const [how, value] of [[{ up: false }, 1], [{ hang: true }, 2]]) {
    Object.assign(state, { up: true, hang: false }, how);
    assert.deepEqual(await workers.setFreestyleLimit("maxMachines", value), { ok: true, notInUse: true });
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).maxMachines, value);
  }
  Object.assign(state, { up: true, hang: false });
  // the coordinator process started again, with the limits it was first given: the saved ones are sent to it
  void seen.starts[0].handlers.connected({ reconnect: true });
  assert.deepEqual(state.told.at(-1), { projects: ON.projects, maxMachines: 2, dailyUsd: 30 });
  assert.deepEqual(await workers.setFreestyleLimit("maxMachines", 3), { ok: true });
});

test("with no coordinator running, or Freestyle turned off, a saved limit is a plain success", async (t) => {
  const idle = await world(t, { settings: ON });
  assert.deepEqual(await idle.workers.setFreestyleLimit("dailyUsd", 9), { ok: true });
  assert.equal(idle.seen.starts.length, 0);
  const { link, state } = settingsLink();
  const off = await world(t, { settings: ON, start: () => link });
  off.workers.start();
  writeFileSync(off.settingsFile, JSON.stringify({ ...ON, enabled: false }));
  state.up = false;
  assert.deepEqual(await off.workers.setFreestyleLimit("dailyUsd", 9), { ok: true });
});

// Shared knowledge takes a session's project as the boundary of what may leave the box, so a folder a machine writes must not set it.
test("a folder a machine names in an event moves no session to another project: main session and subagent, mapped or not", async (t) => {
  const own = await makeRepo({ remote: "https://github.com/acme/own.git" });
  const other = await makeRepo({ remote: "https://github.com/acme/other.git" });
  const { workers, seen } = await world(t, { settings: ON });
  workers.start();
  await workers.remote().free();
  let cfg = {};
  const engine = createKnowledgeEngine({
    dir: temp(t),
    config: { get: async () => cfg, update: async (p) => (cfg = { ...cfg, ...p }) },
    getSession: async () => ({ directory: own }), // the coordinator's record: the task's folder
    listSessionsPage: async () => [],
    loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }),
    secretValues: () => [],
    searchTranscripts: async () => ({ hits: [], truncated: false }),
    readMessages: async () => [{ id: "msg_1", role: "user", text: "private zebra", at: 1 }],
    maintenanceMs: 3_600_000,
    log: () => {},
  });
  t.after(() => engine.stop());
  await engine.start();
  await engine.pinSession({ sessionID: "ses_other", directory: other, force: true });
  const otherSlug = engine.sessionMap.get("ses_other").slug;
  await engine.store.commit({ path: `projects/${otherSlug}/runbooks/b.md`, content: "---\ntitle: B only\n---\nzebra of the other project\n", message: "b" });
  await engine.refreshDerived();

  const ids = { main: "ses_main", sub: "ses_sub" };
  await engine.pinSession({ sessionID: "ses_main", directory: own, force: true });
  const ownSlug = engine.sessionMap.get("ses_main").slug;
  let n = 0;
  for (const [sessionID, mapped] of [[ids.main, true], ["ses_main_new", false], [ids.sub, true], ["ses_sub_new", false]]) {
    if (sessionID === ids.sub) await engine.sessionMap.inheritFromParent(sessionID, ids.main);
    for (const data of [
      { sessionID, location: { directory: other } },
      { sessionID, directory: other },
      { sessionID, info: { id: sessionID, directory: other, location: { directory: other } } },
    ]) {
      seen.events.length = 0;
      seen.starts[0].handlers.conv({ kind: "event", event: { event: { type: "session.execution.started", location: { directory: other }, data: { ...data } } } });
      assert.equal(seen.events.length, 1);
      await engine.observeRaw(seen.events[0]);
    }
    const why = `${sessionID}, ${mapped ? "mapped" : "not mapped"} before (${++n})`;
    assert.equal(engine.sessionMap.get(sessionID)?.slug, ownSlug, why);
    assert.equal((await engine.chatOrigin(sessionID)).slug, ownSlug, why);
    const found = await engine.search({ sessionID, query: "zebra", offBox: true });
    assert.deepEqual(found.hits, [], why);
    await assert.rejects(engine.readPage({ sessionID, ref: `page:projects/${otherSlug}/runbooks/b.md`, offBox: true }), { code: "not-shared" }, why);
    await assert.rejects(engine.readPage({ sessionID, ref: "msg:ses_other/msg_1", offBox: true }), { code: "not-shared" }, why);
    const notes = await engine.briefing({ sessionID, directory: own, offBox: true });
    assert.ok(!notes.text.includes("B only"), why);
  }
});

test("a task of another provider is given the route of what OpenCode uses for it, not a Claude seat", async (t) => {
  const dir = temp(t);
  process.env.MANTA_OPENCODE_CONFIG = join(dir, "opencode.json");
  t.after(() => delete process.env.MANTA_OPENCODE_CONFIG);
  writeFileSync(process.env.MANTA_OPENCODE_CONFIG, JSON.stringify({ agent: { "agent-dev": { prompt: "Build it." } } }));
  const sent = [];
  const folders = [];
  const link = serverLink({ prepare: async () => ({ ready: true }), holder: async () => null, submit: async (s) => (sent.push(s), { ok: true }) });
  const { workers } = await world(t, { settings: ON, start: () => link, git: async () => ({ stdout: "x" }) });
  _setWorkerTestOverrides({
    publicUrl: "https://box.example",
    listModels: async ({ directory }) => (folders.push(directory), [{ id: "m1", providerID: "acme", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://api.example.com/v1" } }]),
    route: {
      apiKey: async () => "key-secret-1",
      oauthToken: async () => "",
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    },
  });
  workers.start();
  const job = { id: "a", childSessionID: "ses_a", parentDirectory: dir, agent: "agent-dev", isolation: "worktree", launch: { model: { providerID: "acme", modelID: "m1" } }, permission: [], place: { on: "machine", key: "a:1" } };
  assert.equal(await workers.remote().holds("j1"), false); // (what a box task's follow-up asks before it moves)
  const answer = await workers.remote().nextRound(job, { text: "again" });
  assert.equal(answer.accepted, true, answer.why);
  assert.deepEqual(folders.slice(0, 2).sort(), [dir, homedir()].sort(), "the task's folder, and no project's");
  assert.deepEqual([sent[0].login.path, sent[0].login.headers], ["/v1/chat/completions", { authorization: "Bearer key-secret-1" }]);
  assert.doesNotMatch(JSON.stringify([sent[0].params, sent[0].packSources.config]), /key-secret-1/);
});

test("a ChatGPT task's route carries the login of the seat serving it, and a renewed live login is read again", async (t) => {
  const dir = temp(t);
  process.env.MANTA_OPENCODE_CONFIG = join(dir, "opencode.json");
  t.after(() => delete process.env.MANTA_OPENCODE_CONFIG);
  writeFileSync(process.env.MANTA_OPENCODE_CONFIG, JSON.stringify({ agent: { "agent-dev": { prompt: "Build it." } } }));
  const sent = [];
  const link = serverLink({ prepare: async () => ({ ready: true }), holder: async () => null, submit: async (s) => (sent.push(s), { ok: true }) });
  const asked = [];
  const { workers } = await world(t, { settings: ON, start: () => link, git: async () => ({ stdout: "x" }), seats: () => ({ resolve: async (...a) => (asked.push(a[0]), { live: true }) }) });
  let access = "live-token-1";
  _setWorkerTestOverrides({
    publicUrl: "https://box.example",
    liveCodex: async () => ({ access, accountId: "acct-1" }),
    listModels: async () => [{ id: "m1", providerID: "openai", package: "@opencode/ai/providers/openai/responses", settings: {} }],
    route: { apiKey: async () => "", oauthToken: async () => access },
  });
  workers.start();
  const job = { id: "a", childSessionID: "ses_a", parentDirectory: dir, agent: "agent-dev", isolation: "worktree", launch: { model: { providerID: "openai", modelID: "m1" } }, permission: [], place: { on: "machine", key: "a:1" } };
  assert.equal((await workers.remote().nextRound(job, { text: "go" })).accepted, true);
  access = "live-token-2";
  assert.equal((await workers.remote().nextRound({ ...job, place: { on: "machine", key: "a:2" } }, { text: "go" })).accepted, true);
  assert.deepEqual(sent.map((s) => [s.login.headers.authorization, s.login.headers["chatgpt-account-id"]]), [["Bearer live-token-1", "acct-1"], ["Bearer live-token-2", "acct-1"]]);
  assert.ok(asked.length && asked.every((p) => p === "codex"));
  assert.doesNotMatch(JSON.stringify(sent.map((s) => [s.params, s.packSources?.config])), /live-token|acct-1/);
});

test("with MANTA_WORKTREE_ROOT set, the coordinator prepares machine tasks in the data volume's scratch folder", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "manta-data-"));
  process.env.MANTA_WORKTREE_ROOT = root;
  t.after(() => (delete process.env.MANTA_WORKTREE_ROOT, rmSync(root, { recursive: true, force: true })));
  const { workers, seen } = await world(t);
  savedKey(t, workers);
  await workers.remote().free();
  const { tmpDir, scratchDir } = seen.starts[0].config;
  // (the coordinator prepares in `scratchDir` when it can, else in `tmpDir`: coordinator/link/scratch.test.mjs)
  assert.deepEqual([tmpDir, scratchDir], [statePath("coordinator-tmp"), join(root, ".manta-tmp")]);
});
