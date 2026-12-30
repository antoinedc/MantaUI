// The own-server provider against `manta-workspace`'s own verbs, with a stand-in for the system's programs.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createWorkspaces } from "../../../scripts/worker/server/workspace.mjs";
import { createLoginProxy } from "../../../scripts/worker/server/login-proxy.mjs";
import { resolveRoute } from "../../server/modelRoute.mjs";
import { createOwnServerProvider } from "./ownServer.mjs";
import { providerContract } from "./providerContract.mjs";

const NOW = 1_000_000;
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function server() {
  const root = mkdtempSync(join(tmpdir(), "manta-ownp-"));
  made.push(root);
  const paths = Object.fromEntries(["state", "releases", "units", "run", "runtime"].map((n) => [n, join(root, n)]));
  for (const d of [join(paths.state, "workspaces"), join(paths.state, "homes"), join(paths.state, "images"), join(paths.releases, "r1"), paths.units, paths.run]) mkdirSync(d, { recursive: true });
  symlinkSync(join(paths.releases, "r1"), join(paths.releases, "current"));
  writeFileSync(join(paths.state, "config.json"), '{"proxyPort":8790}');
  paths.rootHome = join(root, "root-home");
  mkdirSync(paths.rootHome);
  writeFileSync(join(paths.run, "walls-ok"), "ok");
  writeFileSync(join(root, "resolv.conf"), "nameserver 192.0.2.53\n");
  const users = new Set();
  const state = { free: 500e9, silent: false, next: null, files: new Map() };
  const run = async (command, args) => {
    if (command === "getent") return { status: users.has(args[1]) ? 0 : 2 };
    if (command === "useradd") users.add(args.at(-1));
    if (command === "userdel") users.delete(args[0]);
    if (command === "cp") cpSync(args[2], args[3], { recursive: true });
    if (command === "pgrep") return { status: 1 };
    if (command === "du") return { status: 0, stdout: `${state.bytes ?? 1000}\t${args[1]}\n` };
    return { status: 0, stdout: "0\n" };
  };
  const ws = createWorkspaces({
    paths,
    run,
    now: () => NOW,
    memory: () => ({ total: 64e9, available: 60e9 }),
    freeDisk: () => state.free,
    resolveHost: async () => [{ address: "203.0.113.7" }],
    resolvConf: join(root, "resolv.conf"),
    download: async (name, file) => cpSync(state.files.get(name), file),
  });
  const call = async (argv, stdin, { file } = {}) => {
    if (state.silent) throw new Error("the server did not answer in time");
    const next = argv[0] === "make" ? state.next : null;
    if (next) {
      state.next = null;
      return next();
    }
    if (file) {
      state.files.set("d1", file);
      stdin = JSON.stringify({ ...JSON.parse(stdin), download: "d1", sha256: "a".repeat(64) });
    }
    try {
      return { ok: true, ...(await ws.call(argv, async () => stdin)) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };
  const image = (name) => {
    mkdirSync(join(paths.state, "images", name, "project"), { recursive: true });
    writeFileSync(join(paths.state, "images", `${name}.json`), JSON.stringify({ setup: "true", usedAt: NOW }));
    return name;
  };
  return { paths, state, call, ws, image };
}

const harness = () => {
  const s = server();
  const logs = [];
  const provider = createOwnServerProvider({ call: s.call, box: "box-1", log: (...a) => logs.push(a.join(" ")) });
  const record = (id) => JSON.parse(readFileSync(join(s.paths.state, "workspaces", `${id}.json`), "utf8"));
  const answer = (error) => () => (s.state.next = async () => ({ ok: false, error }));
  return {
    provider,
    logs,
    files: { "setup.sh": Buffer.from("npm ci") },
    async stranger(name) {
      await s.ws.call(["make", name, "--image", s.image("other"), "--limit-ms", "1000", "--keep-ms", "1000"], async () => "");
      return name;
    },
    async strangerImage() {
      return { id: s.image("elses"), slug: "elses" };
    },
    fullIs: "busy",
    answers: { refused: [answer("the server was removed from Manta")], full: [answer("this server has no room for another workspace"), answer("this server has not enough free disk for another copy of the project (10 GB stay free)")], other: [answer("disk broke")] },
    timers(id) {
      const r = record(id);
      const left = r.expiresAt - NOW;
      return r.state === "resting" ? { stopsAfterMs: 0, goneAfterMs: left } : { stopsAfterMs: left, goneAfterMs: left + r.keepMs };
    },
  };
};

providerContract("own server", harness);

test("a silent server makes get and list throw: never \"none\"", async () => {
  const s = server();
  const provider = createOwnServerProvider({ call: s.call, box: "box-1" });
  s.state.silent = true;
  await assert.rejects(provider.get("t-abc"), /did not answer/);
  await assert.rejects(provider.list(), /did not answer/);
});

test("a server short of disk for a project's copy has no room for that project only, and its refusal reads as busy", async () => {
  const s = server();
  const provider = createOwnServerProvider({ call: s.call, box: "box-1" });
  const project = async (name) => {
    const image = provider.imageName(name, name.repeat(8), "abc123");
    const prepared = await s.call(["prepare", `b-${name}`, "--image", image], JSON.stringify({ ref: "refs/heads/main", install: "" }), { file: fileURLToPath(import.meta.url) });
    assert.equal(prepared.ok, true, prepared.error);
    return image;
  };
  s.state.bytes = 25e9;
  const image = await project("a");
  const more = async (asked) => (await provider.room(asked)).more;
  s.state.free = 34e9;
  assert.deepEqual([await more({ image }), await more({ image: "another" }), await more()], [0, 10, 10]);
  const refused = await provider.make({ name: "t-1", image, limitMs: 1000, login: { token: "t" }, made: () => {} }).then(() => assert.fail("made"), (e) => e);
  assert.match(refused.message, /not enough free disk/);
  assert.equal(provider.refusal(refused), "busy");
  s.state.free = 35e9;
  assert.equal(await more({ image }), 10);
});

test("a prepared copy says whether its install failed; an older server says nothing, which is not a failure", async () => {
  for (const [said, failed] of [[{ failed: true }, true], [{ failed: false }, false], [{}, false]]) {
    const provider = createOwnServerProvider({ call: async () => ({ ok: true, images: [{ name: "web", setup: "true", ...said }] }), box: "box-1" });
    assert.deepEqual(await provider.prepared("web"), { setup: "true", failed });
  }
});

const route = {
  domain: "models.example.com",
  path: "/api/v1/chat/completions",
  headers: { authorization: "Bearer MARKER-KEY-MARKER-KEY" },
  config: { providers: { acme: { package: "p", settings: { baseURL: "https://models.example.com/api/v1", apiKey: "placeholder" }, models: {} } } },
};

test("a model route reaches a server that knows routes: in the proxy's file, under the workspace's placeholder", async () => {
  const s = server();
  const provider = createOwnServerProvider({ call: s.call, box: "box-1" });
  const image = provider.imageName("proj", "0".repeat(64), "abc123");
  s.image(image);
  const { id } = await provider.make({ name: "t-route", image, limitMs: 60_000, login: route, made: () => {} });
  const file = () => JSON.parse(readFileSync(join(s.paths.run, `${id}.json`), "utf8"));
  assert.deepEqual([file().upstream, file().path, file().headers], ["https://models.example.com", route.path, route.headers]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.paths.state, "workspaces", `${id}.json`), "utf8")).engine, { provider: "acme", base: "/api/v1" });
  // Claude again, as before
  await provider.login(id, { token: "MARKER-token" });
  assert.equal(file().token, "MARKER-token");
});

test("a server of an older release is never given a route, and still takes Claude", async () => {
  const asked = [];
  const call = async (argv, stdin) => (asked.push([argv[0], stdin]), { ok: true, knows: ["commands"], workspaces: [], images: [] });
  const provider = createOwnServerProvider({ call, box: "box-1" });
  const make = (login) => provider.make({ name: "t", image: "i", limitMs: 1000, login, made: () => {} });
  for (const refused of [() => make(route), () => provider.login("t", route)]) {
    await assert.rejects(refused(), (e) => /takes Claude only until it updates itself/.test(e.message) && !e.message.includes("MARKER"));
  }
  assert.deepEqual(asked.map(([verb]) => verb), ["list", "list"], "nothing made, no login sent");
  await make({ token: "MARKER-token" });
  assert.deepEqual(asked.slice(2), [["make", undefined], ["login", "MARKER-token\n"]]);
});

test("a route that can't be used is refused without quoting it", () => {
  const provider = createOwnServerProvider({ call: async () => ({ ok: true }), box: "box-1" });
  provider.checkLogin(route);
  for (const bad of [{ ...route, config: undefined }, { ...route, headers: {} }, { ...route, headers: { authorization: "Bearer MARKER\n" } }, { headers: route.headers }]) {
    assert.throws(() => provider.checkLogin(bad), (e) => e.message === "no usable model login for this task");
  }
});

test("a route the server would refuse is turned down before a workspace is made, and does not count against the server", async () => {
  const asked = [];
  const call = async (argv) => (asked.push(argv[0]), { ok: true, knows: ["commands", "routes"] });
  const provider = createOwnServerProvider({ call, box: "box-1" });
  const spaced = { providers: { "my provider": route.config.providers.acme } };
  const bad = [{ ...route, config: spaced }, { ...route, domain: "models.example.com." }, { ...route, headers: { authorization: "k".repeat(20_000) } }];
  for (const login of bad) {
    const error = await provider.make({ name: "t", image: "i", limitMs: 1000, login, made: () => {} }).then(() => assert.fail("made"), (e) => e);
    assert.deepEqual([error.message, provider.refusal(error)], ["no usable model login for this task", "busy"]);
  }
  assert.deepEqual(asked, []);
  assert.throws(() => provider.checkLogin({ token: "with a space" }), (e) => provider.refusal(e) === null);
});

test("a renewal for another address leaves a running workspace its login, said once; a start with it fails", async () => {
  const lines = [];
  const answers = { login: false };
  const provider = createOwnServerProvider({ call: async () => ({ ok: true, knows: ["routes"], ...answers }), box: "box-1", log: (...a) => lines.push(a.join(" ")) });
  await provider.login("t-1", route);
  await provider.login("t-1", route);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /MARKER/);
  await assert.rejects(provider.wake("t-1", { limitMs: 1000, login: route, ready: () => {} }), /another model's login/);
});

test("end to end: each provider's call leaves the server for its own host and path with its own login, and a follow-up on another provider replaces it", async (t) => {
  const s = server();
  const seen = [];
  const upstream = http.createServer((req, res) => (seen.push(req.headers), res.end("ok")));
  const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  const port = await listen(upstream);
  const lines = [];
  const send = (o, cb) => (lines.push(`to ${o.protocol}//${o.hostname}${o.path}`), http.request({ ...o, protocol: "http:", hostname: "127.0.0.1", port, agent: undefined, lookup: undefined }, cb));
  const proxy = createLoginProxy({ dir: s.paths.run, send, log: (l) => lines.push(l) });
  const at = `http://127.0.0.1:${await listen(proxy)}`;
  t.after(() => [proxy, upstream].forEach((x) => (x.closeAllConnections(), x.close())));

  // the box's side: OpenCode's own list and its stored logins
  const pkg = (name) => `@opencode/ai/providers/${name}`;
  const models = async () => [
    { providerID: "acme", id: "m", package: pkg("openai-compatible"), settings: { baseURL: "https://models.example.com/api/v1", apiKey: "MARKER-ACME-KEY" }, headers: { "X-Team": "MARKER-TEAM-MARKER-TEAM" } },
    { providerID: "openai", id: "g", package: pkg("openai"), settings: { baseURL: "https://chatgpt.com/backend-api/codex" } },
    { providerID: "claudish", id: "c", package: pkg("anthropic-compatible"), settings: { baseURL: "https://claudish.example.org/v1", apiKey: "MARKER-CLAUDISH-KEY" } },
  ];
  const deps = { models, outsideModels: models, apiKey: async () => "", oauthToken: async (id) => (id === "openai" ? "signed-in" : ""), chatgpt: async () => ({ access: "MARKER-CHATGPT", accountId: "MARKER-ACCOUNT" }), lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
  const loginOf = (providerID, modelID) => resolveRoute({ providerID, modelID }, deps);

  const provider = createOwnServerProvider({ call: s.call, box: "box-1", log: (...a) => lines.push(a.join(" ")) });
  const image = s.image(provider.imageName("proj", "0".repeat(64), "abc123"));
  const text = (file) => readFileSync(file, "utf8");
  const unit = () => text(join(s.paths.units, "manta-ws@t-1.service.d/workspace.conf"));
  /** The model call as the workspace's engine makes it: from its unit's own config, with its placeholder. */
  const call = async (path, header) => {
    const line = unit().split("\n").find((l) => l.includes("OPENCODE_CONFIG_CONTENT="));
    const [{ settings }] = Object.values(JSON.parse(JSON.parse(line.slice("Environment=".length).replaceAll("%%", "%")).slice("OPENCODE_CONFIG_CONTENT=".length)).providers);
    const { placeholder } = JSON.parse(text(join(s.paths.run, "t-1.json")));
    const base = settings.baseURL.replace("http://127.0.0.1:8790", at);
    seen.length = 0;
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { [header]: header === "authorization" ? `Bearer ${placeholder}` : placeholder }, body: "{}" });
    return res.status;
  };

  await provider.make({ name: "t-1", image, limitMs: 60_000, login: await loginOf("acme", "m"), made: () => {} });
  await provider.start("t-1", { url: "https://box.example", code: "c", workerId: "w1" });
  assert.equal(await call("/chat/completions", "authorization"), 200);
  assert.equal(lines.at(-1), "to https://models.example.com/api/v1/chat/completions");
  assert.deepEqual([seen[0].authorization, seen[0]["x-team"]], ["Bearer MARKER-ACME-KEY", "MARKER-TEAM-MARKER-TEAM"]);

  for (const [id, model, path, header, to, want] of [
    ["openai", "g", "/responses", "authorization", "https://chatgpt.com/backend-api/codex/responses", { authorization: "Bearer MARKER-CHATGPT", "chatgpt-account-id": "MARKER-ACCOUNT" }],
    ["claudish", "c", "/messages", "x-api-key", "https://claudish.example.org/v1/messages", { "x-api-key": "MARKER-CLAUDISH-KEY" }],
  ]) {
    await provider.rest("t-1", { forMs: 60_000, expiring: () => {} });
    await provider.wake("t-1", { limitMs: 60_000, login: await loginOf(id, model), ready: () => {} });
    assert.equal(await call(path, header), 200);
    assert.equal(lines.at(-1), `to ${to}`);
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, seen[0][k]])), want);
    assert.doesNotMatch(JSON.stringify(seen[0]), /MARKER-(ACME|TEAM)/);
  }
  assert.doesNotMatch([...lines, unit(), text(join(s.paths.state, "workspaces/t-1.json"))].join("\n"), /MARKER/);
});

const MIB = 1024 ** 2;
const RESERVE = 3 * 1024 ** 3;

/** A repository with 1 MiB of Git objects that don't compress, and an empty temp folder of its own for the preparation. */
function preparing(t, free) {
  const root = mkdtempSync(join(tmpdir(), "manta-room-"));
  made.push(root);
  const repoDir = join(root, "repo");
  const temp = join(root, "temp");
  for (const d of [repoDir, temp]) mkdirSync(d);
  const git = (...args) => execFileSync("git", ["-C", repoDir, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repoDir, "data"), randomBytes(MIB));
  git("add", "data");
  git("commit", "-qm", "data");
  // a folder's time changes when anything is made in it, also something removed again
  utimesSync(temp, new Date(0), new Date(0));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  t.after(() => (before === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = before)));

  const asked = [];
  const made_ = [];
  const call = async (argv) => (asked.push(argv[0]), { ok: true, knows: ["commands"] });
  const statfs = async () => ({ bavail: free, bsize: 1 });
  const provider = createOwnServerProvider({ call, box: "box-1", statfs });
  const build = (files, programs) => provider.buildImage({ name: "b-1", image: "i-1", project: { repoDir, ref: "refs/heads/main" }, files, programs, made: (id) => made_.push(id) });
  return { root, temp, asked, made: made_, provider, build, untouched: () => statSync(temp).mtimeMs === 0 && !readdirSync(temp).length };
}

test("too little room for the project's copy: nothing is written, the error states the sizes, and it counts as a failed build", async (t) => {
  // room for the bundle once, not for the bundle and the tar that holds it again
  const p = preparing(t, RESERVE + 1.5 * MIB);
  const error = await p.build({ "commands.sh": Buffer.from("true") }).then(() => assert.fail("built"), (e) => e);
  assert.match(error.message, /not enough room.*3\.0 GB free.*3\.0 GB is needed.*[12] MB of Git data.*written twice.*3\.0 GB kept free/);
  assert.equal(p.provider.refusal(error), null);
  assert.equal(p.untouched(), true);
  assert.deepEqual([p.asked, p.made], [["list"], []]);
});

test("the programs sent along count towards the room too", async (t) => {
  const p = preparing(t, RESERVE + 2.5 * MIB);
  const real = join(p.root, "tool");
  writeFileSync(real, randomBytes(MIB));
  const program = { name: "tool", real, sha256: createHash("sha256").update(readFileSync(real)).digest("hex"), bytes: MIB };
  await assert.rejects(p.build({ "commands.sh": Buffer.from("true") }, [program]), /not enough room/);
  assert.equal(p.untouched(), true);
});

test("enough room: the copy is prepared, once over for a bundle alone and twice for a tar", async (t) => {
  for (const [free, files] of [[RESERVE + 1.5 * MIB, {}], [RESERVE + 2.5 * MIB, { "commands.sh": Buffer.from("true") }]]) {
    const p = preparing(t, free);
    assert.equal(await p.build(files), "i-1");
    assert.equal(p.asked.at(-1), "prepare");
    assert.deepEqual(readdirSync(p.temp), []);
  }
});
