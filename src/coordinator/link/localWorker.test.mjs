// The worker beside the server (M3-N), through the real coordinator process and the real daemon with a scripted engine: its own
// registration, which runs it is offered, and taking a run back.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startWorker } from "../../worker/index.mjs";
import { fakeEngine, fakeRunner, makeTaskRepo } from "../../worker/testRunner.mjs";
import { startCoordinator } from "./client.mjs";
import { pipeServer, sleep, until } from "./load.mjs";

test("a folder run goes to the worker beside the server, and only there; a run nobody took is taken back", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "task");
  const git = makeTaskRepo(repo);
  const baseSha = git("rev-parse", "HEAD");
  // a machines' plugin that must hear nothing of a folder run
  const bought = join(dir, "bought");
  const plugin = join(dir, "plugin.mjs");
  writeFileSync(plugin, `import { appendFileSync } from "node:fs";
const note = (what) => appendFileSync(${JSON.stringify(bought)}, what + "\\n");
export const createPlugin = () => ({ admit: ({ jobId }) => void note("admit " + jobId), submitted: (key) => (note("submitted " + key), {}), result: (row) => (note("result " + row.key), {}), worker: (name, id) => note("worker " + id) });
`);

  // every time the coordinator's process reads a run while asking whether it is a folder's, and which way
  const reads = join(dir, "reads");
  const spy = join(dir, "spy.mjs");
  writeFileSync(spy, `import { appendFileSync } from "node:fs";
const { StatementSync } = process.getBuiltinModule("node:sqlite");
const get = StatementSync.prototype.get;
StatementSync.prototype.get = function (...args) {
  const stack = this.sourceSQL === "SELECT data FROM run WHERE key = ?" ? new Error().stack : "";
  if (stack.includes("folderConv")) appendFileSync(${JSON.stringify(reads)}, (stack.includes("runBrief") ? "summary" : "full") + "\\n");
  return get.apply(this, args);
};
`);
  const nodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${nodeOptions ?? ""} --import ${spy}`;

  const results = new Map();
  const coordinator = startCoordinator({
    config: { api: "http://127.0.0.1:9", dbPath: join(dir, "c.sqlite"), accept: { min: "0.0.0", max: "999.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, plugin },
    handlers: { result: (key, r) => void results.set(key, [...(results.get(key) ?? []), r]) },
    fetchForge: async () => assert.fail("nothing is fetched for a folder run"),
    scanner: { snapshot: () => ({}) },
    log: () => {},
  });
  const { server, url } = await pipeServer(coordinator);
  await coordinator.ready();
  if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = nodeOptions;

  const params = (jobId, source) => ({
    kind: "job", convId: `job-${jobId}`, projectId: "p", credMode: "edge",
    workdir: { source, localPath: repo, branch: "task-a", baseSha },
    session: { id: `ses_${jobId}`, agent: "dev", model: "anthropic/m", ruleset: [], prompt: { messageId: `msg_${jobId}`, text: "go" } },
    limits: { ceilingMs: 3_600_000, stallMs: 600_000 },
  });
  const submit = (jobId, source = "local") => coordinator.submit({ jobId, attempt: 1, params: params(jobId, source) });

  // no worker yet: the run is queued, and is taken back in one step
  await submit("early");
  assert.deepEqual(await coordinator.withdraw("early:1"), { withdrawn: true });
  // a key that never arrived is closed too, so it can't start later
  assert.deepEqual(await coordinator.withdraw("lost:1"), { withdrawn: true });
  await submit("lost");
  // a run for a machine waits for its machine
  await submit("machine", "bundle");
  // still queued when the worker is removed: ended with it, so the next one is not offered it. Taking a run back again says the same
  await submit("left");
  const before = await coordinator.addLocalWorker();
  await coordinator.localWorkerGone(before.workerId);
  assert.deepEqual(await coordinator.withdraw("early:1"), { withdrawn: true });

  const { workerId, code } = await coordinator.addLocalWorker();
  const home = join(dir, "home");
  const profile = join(home, ".manta-worker", "default");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "enroll.json"), JSON.stringify({ url, code, kind: "local" }));
  const seen = [];
  let release;
  const held = new Promise((r) => (release = r));
  const worker = startWorker({ dir: profile, home, log: () => {}, pollMs: 100, createEngine: () => assert.fail("an engine of its own"), createAttached: fakeEngine(join(dir, "engine.json")), createRunner: fakeRunner({ seen, script: () => held }) });
  t.after(async () => {
    await worker.stop();
    server.closeAllConnections();
    server.close();
    await coordinator.close();
  });
  await until(() => existsSync(join(profile, "credential.json")));
  await sleep(1000);
  assert.deepEqual(seen, [], "neither the withdrawn runs nor the machine's was offered");

  // submitted while the worker is connected and idle: it is offered at once
  await submit("work");
  await until(() => seen.includes("launch"));
  assert.deepEqual(await coordinator.withdraw("work:1"), { withdrawn: false });
  release();
  await until(() => results.get("work:1"), 20_000);
  const [r] = results.get("work:1");
  assert.equal(r.outcome, "done");
  assert.equal(r.git.headSha, git("rev-parse", "HEAD"));
  assert.equal(r.git.delivered, true);
  assert.equal(results.get("work:1").length, 1);
  assert.equal(results.get("early:1")[0].endCode, "cancelled-before-start");
  assert.equal(results.has("machine:1"), false);
  assert.equal(results.get("left:1")[0].endCode, "cancelled-before-start");
  assert.deepEqual(readFileSync(bought, "utf8").split("\n").filter((l) => l && !l.includes("machine")), [], "the machines' plugin heard only of the machine's run");

  // a listing and every streamed piece ask whether the run is a folder's: from its summary, never from the whole record
  const to = coordinator.engine();
  assert.equal((await fetch(`http://127.0.0.1:${to.port}/engine/_remote/sessions`, { headers: to.headers })).status, 200);
  const read = readFileSync(reads, "utf8").split("\n").filter(Boolean);
  assert.equal(read.filter((r) => r === "full").length, 0, "no full run read");
  assert.ok(read.includes("summary"), "the watch on the reads saw them");

  // switched off: the credential ends and the daemon exits
  await coordinator.localWorkerGone(workerId);
  assert.equal(await worker.done, 1);
});
