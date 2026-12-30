// Whether the account takes a task, and what a changed key does: the machines' plugin over two fake Freestyle accounts, with the key
// in files as `workers.mjs` sets them up. The core, store and gateway are stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keyHash } from "./account.mjs";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";
import { checkKey, freestyleFromConfig } from "./freestyle.mjs";
import { createPlugin } from "./plugin.mjs";

const LOGIN = { token: "MARKER-model-token" };
const [A, A2, B, B2] = ["MARKER-key-A", "MARKER-key-A2", "MARKER-key-B", "MARKER-key-B2"];
const CLEAN = { branch: "b", baseSha: "a".repeat(40), headSha: "a".repeat(40), delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } };
const LEFT = { ...CLEAN, uncommitted: { count: 1, paths: ["src/a.js"] } };
const MINUTE = 60_000;
const UNAUTHORIZED = { status: 401, code: "UNAUTHORIZED" };
const FULL = { status: 429, code: "LIMIT_EXCEEDED" };
const said = (fields) => () => {
  throw Object.assign(new Error("the account said no"), fields);
};

function repository(dir) {
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  mkdirSync(dir);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a"), "a");
  git("add", "a");
  git("commit", "-qm", "c");
  return dir;
}

/** `own`: Manta's own copy of the key; without it the key file is one written by hand. */
function world(t, { own = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-account-"));
  const repo = repository(join(dir, "project"));
  const release = join(dir, "release");
  mkdirSync(join(release, "src"), { recursive: true });
  writeFileSync(join(release, "RELEASE.json"), JSON.stringify({ git_sha: "abc" }));
  const w = { t: Date.now(), runs: {}, logs: [], dir, stateFile: join(dir, "coordinator-machines.json"), keyFile: join(dir, "freestyle-key"), usedFile: join(dir, "freestyle-key.used"), accounts: {} };
  const account = () => {
    const f = createFakeFreestyle();
    f.hooks.exec = (_vm, _command, o) => void (o?.stdin && setImmediate(() => w.plugin.worker("online", JSON.parse(o.stdin).workerId)));
    return f;
  };
  w.a = w.accounts[A] = w.accounts[A2] = account();
  w.b = w.accounts[B] = w.accounts[B2] = account();
  for (let i = 0; i < 100; i++) void w.b.api.createVm({ slug: `spent-${i}` }); // ids differ between accounts, as Freestyle's do
  w.b.vms.clear();
  const clientOf = (key) =>
    Object.fromEntries(Object.keys(w.a.client).map((op) => [op, async (...args) => {
      const now = key ? key() : readFileSync(w.keyFile, "utf8").trim();
      const found = w.accounts[now] ?? { client: { [op]: said(UNAUTHORIZED) } };
      return found.client[op](...args);
    }]));
  const config = { machines: { url: "https://box.example", box: "box-1", stateFile: w.stateFile, keyFile: w.keyFile, ...(own ? { usedKeyFile: w.usedFile } : {}), releaseRoot: release, settings: { maxMachines: 5, dailyUsd: 30, projects: "all" } } };
  const store = {
    undelivered: () => [],
    getRun: (key) => w.runs[key] && { run: { status: w.runs[key].live ? "running" : "terminal" }, params: { projectId: "proj", workdir: { localPath: repo }, limits: { ceilingMs: 3_600_000 } } },
    getResult: (key) => (w.runs[key]?.git ? { git: w.runs[key].git } : null),
    liveRuns: () => Object.entries(w.runs).filter(([, r]) => r.live).map(([key]) => ({ run: { jobId: key.split(":")[0] } })),
  };
  w.set = (key) => {
    if (key === null) return rmSync(w.keyFile, { force: true });
    writeFileSync(`${w.keyFile}.new`, `${key}\n`, { mode: 0o600 });
    renameSync(`${w.keyFile}.new`, w.keyFile);
  };
  /** The coordinator's process starts, on the files that are there. */
  w.boot = () => {
    const log = (level, msg) => w.logs.push(`${level} ${msg}`);
    const provider = freestyleFromConfig(config.machines, { client: clientOf(own ? () => w.plugin.account.key() : undefined), log });
    const listWith = (key) => freestyleFromConfig(config.machines, { client: clientOf(() => key), log }).list();
    w.plugin = createPlugin({ core: { addWorker: () => {}, worker: () => {} }, store, gateway: { mintEnrol: () => ({ code: "MARKER-enrol" }) }, config, provider, listWith, now: () => w.t, log });
    w.plugin.stop(); // no timers: the tests sweep themselves
  };
  w.sweep = () => w.plugin.machines.sweep();
  w.blocked = () => w.plugin.account.blocked();
  w.start = async (key) => {
    w.runs[key] = { live: true };
    await w.plugin.submitted(key, LOGIN);
  };
  w.finish = async (key, git = CLEAN) => {
    w.runs[key] = { live: false, git };
    await w.plugin.result({ key, git });
  };
  w.saved = (hash) => JSON.parse(readFileSync(hash ? join(dir, `coordinator-machines.${hash}.json`) : w.stateFile, "utf8"));
  w.records = (hash) => Object.fromEntries(Object.entries(w.saved(hash).machines).map(([key, r]) => [key, `${r.state}${r.keep ? " unsaved" : ""}`]));
  w.machines = (f) => [...f.vms.values()].filter((v) => v.slug.includes("-task-")).map((v) => `${v.spec.metadata.run} ${v.state}`).sort();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  w.set(A);
  w.boot();
  return w;
}

/** `j1` rests with unsaved work, on account A. */
async function keptOnA(t, how) {
  const w = world(t, how);
  await w.start("j1:1");
  await w.finish("j1:1", LEFT);
  return w;
}

test("a new key of the same account is used at once, and every record stays", async (t) => {
  const w = await keptOnA(t);
  w.set(A2);
  await w.plugin.account.settle();
  assert.equal(w.plugin.account.key(), A2);
  assert.equal(w.blocked(), null);
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
  assert.equal(w.saved().keyHash, keyHash(A2));
  assert.equal(readFileSync(w.usedFile, "utf8"), A2);
  assert.equal(statSync(w.usedFile).mode & 0o777, 0o600);
});

test("another account with a kept machine: its records are put aside, a sweep forgets and deletes nothing, and they come back with the key", async (t) => {
  const w = await keptOnA(t);
  w.set(B);
  await w.sweep();
  assert.equal(w.blocked(), null);
  assert.deepEqual(w.records(), {});
  assert.deepEqual(w.records(keyHash(A)), { "j1:1": "paused unsaved" });
  await w.start("j2:1");
  await w.finish("j2:1", LEFT);
  assert.deepEqual(w.machines(w.a), ["j1:1 paused"]);
  assert.deepEqual(w.machines(w.b), ["j2:1 paused"]);

  w.set(A);
  await w.sweep();
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
  assert.deepEqual(w.records(keyHash(B)), { "j2:1": "paused unsaved" });
  assert.deepEqual(w.machines(w.a), ["j1:1 paused"]);
  assert.deepEqual(w.machines(w.b), ["j2:1 paused"]);
  assert.equal(existsSync(join(w.dir, `coordinator-machines.${keyHash(A)}.json`)), false);
});

test("an account left and then given another key finds its file by its machines, so none is deleted as unknown", async (t) => {
  const w = await keptOnA(t);
  w.set(B);
  await w.sweep();
  await w.start("j2:1");
  await w.finish("j2:1", LEFT);
  w.set(A2);
  await w.sweep();
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
  assert.deepEqual(w.machines(w.a), ["j1:1 paused"]);
});

for (const restart of [false, true]) {
  test(`another account while a task runs: the old key stays until its machine rests${restart ? ", also over a restart" : ""}`, async (t) => {
    const w = world(t);
    await w.start("j1:1");
    w.set(B);
    await w.sweep();
    if (restart) w.boot();
    await w.sweep();
    assert.equal(w.blocked(), "switching");
    assert.equal(w.plugin.account.key(), A);
    assert.deepEqual(w.records(), { "j1:1": "running" });
    await w.finish("j1:1", LEFT);
    if (restart) w.boot();
    await w.sweep();
    assert.equal(w.blocked(), null);
    assert.equal(w.plugin.account.key(), B);
    assert.deepEqual(w.records(keyHash(A)), { "j1:1": "paused unsaved" });
    assert.deepEqual(w.machines(w.a), ["j1:1 paused"]);
  });
}

test("a refused old key doesn't hold the new one back: the running task's record is put aside", async (t) => {
  const w = world(t);
  await w.start("j1:1");
  w.a.hooks.listVms = said(UNAUTHORIZED);
  w.accounts[A] = undefined;
  w.set(B);
  await w.plugin.account.settle();
  assert.equal(w.blocked(), null);
  assert.deepEqual(w.records(), {});
  assert.deepEqual(w.records(keyHash(A)), { "j1:1": "running" });
});

test("a new key that can't be asked leaves the old one in use", async (t) => {
  const w = await keptOnA(t);
  w.set("MARKER-key-nobody");
  await w.plugin.account.settle();
  assert.equal(w.blocked(), null);
  assert.equal(w.plugin.account.key(), A);
  await w.sweep();
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
});

// every saved state of the change of account: cut after the old file was put aside, and after the new one was written
test("a change of account cut at any saved state ends with the same records and machines", async (t) => {
  for (const cut of ["before it", "old file put aside", "new file written"]) {
    const w = await keptOnA(t);
    w.set(B);
    await w.sweep();
    await w.start("j2:1");
    await w.finish("j2:1", LEFT);
    const before = readFileSync(w.stateFile, "utf8"); // B in use, A aside
    const asideA = join(w.dir, `coordinator-machines.${keyHash(A)}.json`);
    const contentA = readFileSync(asideA, "utf8");
    w.set(A);
    if (cut === "old file put aside") writeFileSync(join(w.dir, `coordinator-machines.${keyHash(B)}.json`), before);
    if (cut === "new file written") {
      await w.sweep();
      writeFileSync(asideA, contentA);
      writeFileSync(w.usedFile, B);
    }
    w.boot();
    await w.sweep();
    assert.deepEqual(w.records(), { "j1:1": "paused unsaved" }, cut);
    assert.deepEqual(w.records(keyHash(B)), { "j2:1": "paused unsaved" }, cut);
    assert.deepEqual([...w.machines(w.a), ...w.machines(w.b)], ["j1:1 paused", "j2:1 paused"], cut);
  }
});

test("no key: nothing is asked, records and machines stay, and the same key later goes on with them", async (t) => {
  const w = await keptOnA(t);
  w.set(null);
  assert.equal(w.blocked(), "no-key");
  assert.equal(existsSync(w.usedFile), false);
  await assert.rejects(w.sweep(), /no key/);
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
  w.boot();
  assert.equal(w.blocked(), "no-key");
  w.set(A);
  await w.sweep();
  assert.equal(w.blocked(), null);
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
});

test("a key written by hand that is swapped for another account's: no sweep forgets a record, also after new machines there", async (t) => {
  const w = await keptOnA(t, { own: false });
  w.set(B);
  await w.sweep();
  await w.sweep();
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
  assert.match(w.logs.join("\n"), /error 1 recorded machines are not on the account/);
  await w.start("j2:1");
  w.boot();
  await w.sweep();
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved", "j2:1": "running" });
  w.set(A);
  await w.finish("j2:1");
  await w.sweep();
  assert.equal(w.records()["j1:1"], "paused unsaved");
  assert.deepEqual(w.machines(w.a), ["j1:1 paused"]);
});

test("a key written by hand that is renewed: what is really gone is forgotten as before", async (t) => {
  const w = await keptOnA(t, { own: false });
  await w.start("j2:1");
  await w.finish("j2:1");
  for (const vm of w.a.vms.values()) if (vm.spec.metadata.run === "j2:1") w.a.vms.delete(vm.id);
  w.set(A2);
  await w.sweep();
  assert.deepEqual(w.records(), { "j1:1": "paused unsaved" });
});

test("machines recorded under a key written by hand are not forgotten when Manta's own copy takes over with another account's", async (t) => {
  const w = await keptOnA(t, { own: false });
  await w.sweep();
  const state = w.saved();
  w.set(B);
  const own = world(t);
  writeFileSync(own.stateFile, JSON.stringify(state));
  own.set(B);
  own.boot();
  await own.sweep();
  assert.deepEqual(own.records(keyHash(A)), { "j1:1": "paused unsaved" });
});

for (const [name, answer, why, pause] of [["refused", UNAUTHORIZED, "refused", 60 * MINUTE], ["full", FULL, "full", 10 * MINUTE], ["unknown", { status: 500 }, null, 0]]) {
  test(`${name} at the machine: none is left, and the account is asked again after its pause`, async (t) => {
    const w = world(t);
    await w.start("j0:1"); // the image is there
    await w.finish("j0:1", LEFT);
    w.a.hooks.createVm = said(answer);
    await assert.rejects(w.start("j1:1"));
    assert.deepEqual(w.machines(w.a), ["j0:1 paused"]);
    assert.deepEqual(Object.keys(w.records()), ["j0:1"]);
    assert.equal(w.blocked(), why);
    if (!why) return;
    w.t += pause - 1000;
    assert.equal(w.blocked(), why);
    w.t += 2000;
    assert.equal(w.blocked(), null);
  });

  test(`${name} at the image build: no machine is left, and it is built again only after its wait`, async (t) => {
    const w = world(t);
    let tried = 0;
    w.a.hooks.createVm = () => (tried++, said(answer)());
    const source = { repoDir: join(w.dir, "project") };
    const failed = (n) => () => w.logs.filter((l) => l.includes("its snapshot is not built")).length === n;
    /** `done`: what the build ends in; without it none is expected, and one gets 300 ms to show itself. */
    const prepare = async (done) => {
      w.plugin.prepare("proj", source);
      const end = Date.now() + (done ? 20_000 : 300);
      while (Date.now() < end && !done?.()) await new Promise((r) => setTimeout(r, 20));
    };
    await prepare(failed(1));
    assert.equal(tried, 1);
    assert.equal(w.a.vms.size, 0);
    assert.equal(w.blocked(), why);
    // full: the source is open after 10 minutes, the build only after an hour; anything else keeps today's 10 minutes
    w.t += 9 * MINUTE;
    await prepare();
    assert.equal(tried, 1);
    w.t += 2 * MINUTE;
    await prepare(name === "unknown" ? failed(2) : undefined);
    assert.equal(tried, name === "unknown" ? 2 : 1);
    w.t += 50 * MINUTE;
    delete w.a.hooks.createVm;
    await prepare(() => w.plugin.prepare("proj", source).ready);
    assert.ok(w.plugin.prepare("proj", source).ready);
    assert.equal(w.blocked(), null);
  });
}

for (const own of [true, false]) {
  test(`a new key ends the pause of a refused one${own ? "" : ", a key written by hand too"}`, async (t) => {
    const w = world(t, { own });
    w.a.hooks.createVm = said(UNAUTHORIZED);
    await assert.rejects(w.start("j1:1"));
    assert.equal(w.blocked(), "refused");
    w.set(A2);
    await w.plugin.account.settle();
    assert.equal(w.blocked(), null);
  });
}

test("a key is in no state file, log or error", async (t) => {
  const w = await keptOnA(t);
  w.set(B);
  await w.sweep();
  w.set("MARKER-key-nobody");
  await w.plugin.account.settle();
  w.b.hooks.createVm = said(UNAUTHORIZED);
  const failed = await w.start("j2:1").catch((e) => `${e.message}\n${e.stack}`);
  const states = readdirSync(w.dir).filter((f) => f.startsWith("coordinator-"));
  assert.ok(states.length >= 2);
  assert.doesNotMatch(failed + w.logs.join("\n") + states.map((f) => readFileSync(join(w.dir, f), "utf8")).join(""), /MARKER-key/);
});

test("checkKey: ok, refused or unknown, from one read call", async () => {
  const answers = [[async () => {}, "ok"], [said(UNAUTHORIZED), "refused"], [said({ status: 503 }), "unknown"], [said({}), "unknown"]];
  for (const [check, answer] of answers) assert.equal(await checkKey("MARKER-key", { client: { check } }), answer);
});
