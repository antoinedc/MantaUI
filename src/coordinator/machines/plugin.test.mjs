// The join, step 4: part D's machines as the coordinator process's plugin, on part C's real core, store and endpoint, with the fake Freestyle.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createRig, until } from "../workers/rig.mjs";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";
import { freestyleFromConfig } from "./freestyle.mjs";
import { createPlugin } from "./plugin.mjs";

const LOGIN = { token: "MARKER-model-token" };
const CLEAN = { branch: "task/j1", baseSha: "a".repeat(40), headSha: "a".repeat(40), delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } };
const LEFT = { ...CLEAN, uncommitted: { count: 1, paths: ["website/og.png"] } };

/** `saved`: what the machines' file holds before the plugin starts. */
async function world(t, extra = {}, deps = {}, saved = null) {
  const rig = await createRig(t);
  const release = join(rig.dir, "release");
  mkdirSync(join(release, "src"), { recursive: true });
  writeFileSync(join(release, "RELEASE.json"), JSON.stringify({ git_sha: "abc" }));
  const fake = createFakeFreestyle();
  let plugin;
  fake.hooks.exec = (_vm, _command, o) => void (o?.stdin && setImmediate(() => plugin.worker("online", JSON.parse(o.stdin).workerId)));
  const stateFile = join(rig.dir, "machines.json");
  if (saved) writeFileSync(stateFile, JSON.stringify(saved));
  const logs = [];
  const config = { machines: { url: "https://relay.example", box: "join-x", prefix: "dev-mantaui-join-", stateFile, releaseRoot: release, settings: { maxMachines: 2, dailyUsd: 30, projects: { "proj-1": { setup: "true" } } }, ...extra } };
  const log = (level, msg) => logs.push(`${level} ${msg}`);
  plugin = createPlugin({
    core: rig.core,
    store: rig.store,
    gateway: rig.gateway,
    provider: freestyleFromConfig(config.machines, { client: fake.client, log }),
    ...deps,
    log,
    config,
  });
  t.after(() => plugin.stop());
  const submit = (jobId = "j1") => rig.core.submit({ jobId, attempt: 1, params: { kind: "job", convId: `conv-${jobId}`, projectId: "proj-1", credMode: "edge", workdir: { source: "bundle", branch: `task/${jobId}`, baseSha: rig.baseSha, localPath: rig.repo }, session: { id: `ses_${jobId}`, agent: "build", model: "m", ruleset: "job", title: jobId, prompt: { messageId: `msg_${jobId}`, text: "go" } }, limits: { ceilingMs: 3600000, stallMs: 60000 } } });
  const task = () => [...fake.vms.values()].find((v) => v.slug.startsWith("dev-mantaui-join-task-"));
  return { rig, fake, plugin, submit, task, stateFile, logs };
}

test("submitted: the project's snapshot is built and a machine taken from it, the login only in its rule", async (t) => {
  const w = await world(t);
  const key = w.submit();
  await w.plugin.submitted(key, LOGIN);
  const vm = w.task();
  assert.equal(vm.spec.snapshotId, [...w.fake.snapshots.values()][0].id);
  assert.equal(vm.spec.maxRunSeconds, 3600 + 900);
  assert.deepEqual(vm.spec.tls.rules.map((r) => r.domain), ["api.anthropic.com"]);
  const enrol = vm.execs.find((e) => e.stdin);
  assert.equal(JSON.parse(enrol.stdin).url, "https://relay.example", "mintEnrol gives a code only: the server's address is added");
  assert.ok(JSON.parse(enrol.stdin).code);
  const elsewhere = [JSON.stringify([...w.fake.vms.values()].map((v) => [v.files, v.execs])), readFileSync(w.stateFile, "utf8"), w.logs.join("\n")].join("\n");
  assert.doesNotMatch(elsewhere, /MARKER/);
});

test("a route is the machine's one rule: its key goes to the rule alone and nothing about the model to the engine's service", async (t) => {
  const w = await world(t);
  await w.plugin.submitted(w.submit(), { domain: "opencode.ai", path: "/inference/go/openai/v1/chat/completions", headers: { authorization: "Bearer MARKER-model-token" } });
  const [rule, ...more] = w.task().spec.tls.rules;
  assert.deepEqual(more, [], "the key goes to no other host");
  assert.deepEqual([rule.domain, rule.match], ["opencode.ai", { method: ["POST"], path: { exact: "/inference/go/openai/v1/chat/completions" } }]);
  assert.deepEqual(rule.transform, [{ headers: { authorization: "Bearer MARKER-model-token" } }]);
  for (const { command, stdin } of w.task().execs) assert.doesNotMatch(`${command} ${stdin ?? ""}`, /MARKER-model-token/);
});

test("a running machine's rule takes new header values, never another address, also when the box doesn't know the old one", async (t) => {
  const w = await world(t);
  const key = w.submit();
  const at = { domain: "api.example.com", path: "/v1/responses" };
  await w.plugin.submitted(key, { ...at, headers: { authorization: "Bearer MARKER-key-1" } });
  const rule = () => [...w.fake.rules.values()].map((r) => [r.domain, r.match.path.exact, r.transform[0].headers.authorization]);
  await w.plugin.login({ key, ...at, headers: { authorization: "Bearer MARKER-key-2" } });
  assert.deepEqual(rule(), [["api.example.com", "/v1/responses", "Bearer MARKER-key-2"]]);
  for (const moved of [{ domain: "api.other.example" }, { path: "/v1/chat/completions" }]) await w.plugin.login({ key, ...at, ...moved, headers: { authorization: "Bearer MARKER-key-3" } });
  await w.plugin.login({ key, token: "MARKER-claude" });
  assert.deepEqual(rule(), [["api.example.com", "/v1/responses", "Bearer MARKER-key-2"]]);
  assert.equal(w.logs.filter((l) => /another address/.test(l)).length, 1);
  assert.doesNotMatch(w.logs.join(" "), /MARKER/);
});

test("a result pauses the machine; work left on it keeps it and says which files", async (t) => {
  const w = await world(t);
  const clean = w.submit("j1");
  await w.plugin.submitted(clean, LOGIN);
  assert.deepEqual(await w.plugin.result({ key: clean, git: CLEAN }), {});
  assert.equal(w.task().state, "paused");
  await w.plugin.remove(clean);
  assert.equal(w.task(), undefined);

  const left = w.submit("j2");
  await w.plugin.submitted(left, LOGIN);
  const { note } = await w.plugin.result({ key: left, git: LEFT });
  assert.match(note, /website\/og\.png/);
  await w.plugin.remove(left);
  assert.equal(w.task().state, "paused", "kept although the task was dropped");
});

test("a refreshed login replaces the rule of that running task only; none for a run without a running machine", async (t) => {
  const w = await world(t);
  const [one, two] = [w.submit("j1"), w.submit("j2")];
  await w.plugin.submitted(one, LOGIN);
  await w.plugin.submitted(two, LOGIN);
  const tokens = () => [...w.fake.rules.values()].map((r) => r.transform[0].headers.authorization);
  assert.equal(await w.plugin.login({ key: two, token: "MARKER-new-token" }), true);
  assert.deepEqual(tokens(), ["Bearer MARKER-model-token", "Bearer MARKER-new-token"]);
  assert.equal(await w.plugin.login({ key: "nobody:1", token: "MARKER-other" }), false);
  await w.plugin.result({ key: two, git: CLEAN });
  assert.equal(await w.plugin.login({ key: two, token: "MARKER-other" }), false, "a paused machine is not running");
  await assert.rejects(w.plugin.login({ key: one, token: "" }), (e) => !e.message.includes("MARKER"));
  assert.deepEqual(tokens(), ["Bearer MARKER-model-token", "Bearer MARKER-new-token"]);
  assert.doesNotMatch(`${readFileSync(w.stateFile, "utf8")}${w.logs.join("\n")}`, /MARKER/);
});

test("a result whose machine can't be paused is logged, not thrown: the sweep comes back to it", async (t) => {
  const w = await world(t);
  const key = w.submit();
  await w.plugin.submitted(key, LOGIN);
  w.fake.hooks.pauseVm = () => { throw new Error("freestyle is down"); };
  assert.deepEqual(await w.plugin.result({ key, git: CLEAN }), {});
  assert.match(w.logs.join("\n"), /freestyle is down/);
  assert.deepEqual(await w.plugin.result({ key: "local:1", git: CLEAN }), {}, "a run with no machine has nothing to pause");
});

const builds = (w) => w.fake.calls.filter(([n, spec]) => n === "createVm" && spec.slug.includes("build-")).length;

test("prepare: answers at once, builds in the background without starting a task machine, one build per project", async (t) => {
  const w = await world(t);
  const source = { repoDir: w.rig.repo };
  assert.deepEqual(w.plugin.prepare("proj-1", source), { ready: false });
  assert.deepEqual(w.plugin.prepare("proj-1", source), { ready: false });
  await until(() => w.plugin.prepare("proj-1", source).ready);
  assert.equal(builds(w), 1);
  assert.equal(w.task(), undefined);
});

test("prepare: a failed build is logged and tried again at a later call, at most every 10 minutes", async (t) => {
  let time = Date.now();
  const w = await world(t, {}, { now: () => time });
  const source = { repoDir: w.rig.repo };
  w.fake.hooks.createVm = () => { throw new Error("no capacity at freestyle"); };
  w.plugin.prepare("proj-1", source);
  await until(() => w.logs.some((l) => /proj-1.*no capacity at freestyle/.test(l)));
  delete w.fake.hooks.createVm;
  time += 9 * 60_000;
  assert.deepEqual(w.plugin.prepare("proj-1", source), { ready: false });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(builds(w), 1, "not yet");
  time += 2 * 60_000;
  w.plugin.prepare("proj-1", source);
  await until(() => w.plugin.prepare("proj-1", source).ready);
  assert.equal(builds(w), 2);
});

test("a damaged usage ledger doesn't hold back a result: the machine is paused and the ledger left as it is", async (t) => {
  const damaged = { freestyle: { from: 0, days: null } };
  const w = await world(t, {}, {}, { usage: damaged });
  const key = w.submit();
  await w.plugin.submitted(key, LOGIN);
  assert.deepEqual(await w.plugin.result({ key, git: CLEAN }), {});
  assert.equal(w.task().state, "paused");
  assert.deepEqual(JSON.parse(readFileSync(w.stateFile, "utf8")).usage, damaged);
});
