// The worker beside the server (M3-N), through the real coordinator process and the real daemon with a scripted engine: its own
// registration, which runs it is offered, and taking a run back.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startWorker } from "../../worker/index.mjs";
import { fakeEngine, fakeRunner } from "../../worker/testRunner.mjs";
import { startCoordinator } from "./client.mjs";
import { sleep, until } from "./load.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

test("a folder run goes to the worker beside the server, and only there; a run nobody took is taken back", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "task");
  execFileSync("git", ["init", "-q", "-b", "task-a", repo]);
  writeFileSync(join(repo, "a"), "a");
  git(repo, "add", "a");
  git(repo, "commit", "-qm", "one");
  const baseSha = git(repo, "rev-parse", "HEAD");
  // a machines' plugin that must hear nothing of a folder run
  const bought = join(dir, "bought");
  const plugin = join(dir, "plugin.mjs");
  writeFileSync(plugin, `import { appendFileSync } from "node:fs";
const note = (what) => appendFileSync(${JSON.stringify(bought)}, what + "\\n");
export const createPlugin = () => ({ admit: ({ jobId }) => void note("admit " + jobId), submitted: (key) => (note("submitted " + key), {}), result: (row) => (note("result " + row.key), {}), worker: (name, id) => note("worker " + id) });
`);

  const results = new Map();
  const coordinator = startCoordinator({
    config: { api: "http://127.0.0.1:9", dbPath: join(dir, "c.sqlite"), accept: { min: "0.0.0", max: "999.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, plugin },
    handlers: { result: (key, r) => void results.set(key, [...(results.get(key) ?? []), r]) },
    fetchForge: async () => assert.fail("nothing is fetched for a folder run"),
    scanner: { snapshot: () => ({}) },
    log: () => {},
  });
  const server = createServer((req, res) => coordinator.pipeHttp(req, res));
  server.on("upgrade", (req, socket, head) => coordinator.pipeUpgrade(req, socket, head));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  await coordinator.ready();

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

  const { workerId, code } = await coordinator.addLocalWorker();
  const home = join(dir, "home");
  const profile = join(home, ".manta-worker", "default");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "enroll.json"), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, code, kind: "local" }));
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
  assert.equal(r.git.headSha, git(repo, "rev-parse", "HEAD"));
  assert.equal(r.git.delivered, true);
  assert.equal(results.get("work:1").length, 1);
  assert.equal(results.get("early:1")[0].endCode, "cancelled-before-start");
  assert.equal(results.has("machine:1"), false);
  assert.deepEqual(readFileSync(bought, "utf8").split("\n").filter((l) => l && !l.includes("machine")), [], "the machines' plugin heard only of the machine's run");

  // switched off: the credential ends and the daemon exits
  await coordinator.localWorkerGone(workerId);
  assert.equal(await worker.done, 1);
});
