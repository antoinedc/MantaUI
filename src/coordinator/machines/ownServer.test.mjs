// The own-server provider against `manta-workspace`'s own verbs, with a stand-in for the system's programs.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createWorkspaces } from "../../../scripts/worker/server/workspace.mjs";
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
  const state = { silent: false, next: null, files: new Map() };
  const run = async (command, args) => {
    if (command === "getent") return { status: users.has(args[1]) ? 0 : 2 };
    if (command === "useradd") users.add(args.at(-1));
    if (command === "userdel") users.delete(args[0]);
    if (command === "cp") cpSync(args[2], args[3], { recursive: true });
    if (command === "pgrep") return { status: 1 };
    if (command === "du") return { status: 0, stdout: `1000\t${args[1]}\n` };
    return { status: 0, stdout: "0\n" };
  };
  const ws = createWorkspaces({
    paths,
    run,
    now: () => NOW,
    memory: () => ({ total: 64e9, available: 60e9 }),
    freeDisk: () => 500e9,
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
    answers: { refused: [answer("the server was removed from Manta")], full: [answer("this server has no room for another workspace")], other: [answer("disk broke")] },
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

test("a prepared copy says whether its install failed; an older server says nothing, which is not a failure", async () => {
  for (const [said, failed] of [[{ failed: true }, true], [{ failed: false }, false], [{}, false]]) {
    const provider = createOwnServerProvider({ call: async () => ({ ok: true, images: [{ name: "web", setup: "true", ...said }] }), box: "box-1" });
    assert.deepEqual(await provider.prepared("web"), { setup: "true", failed });
  }
});

const route = {
  domain: "models.example.com",
  path: "/api/v1/chat/completions",
  headers: { authorization: "Bearer MARKER-KEY-1234567890" },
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
