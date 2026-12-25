// The local worker from the server's side (M3-N), through the real coordinator process and the real daemon with a scripted engine;
// only the service manager is a stand-in that runs the daemon here.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCoordinator } from "../coordinator/link/client.mjs";
import { pipeServer } from "../coordinator/link/load.mjs";
import { startWorker } from "../worker/index.mjs";
import { fakeEngine, fakeRunner, makeTaskRepo } from "../worker/testRunner.mjs";
import { createLocalWorker, systemdService } from "./localWorker.mjs";

test("off does nothing; on, a task is handed over; a dead service is taken back and the run can't start", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-localsrv-"));
  const repo = join(dir, "task");
  const git = makeTaskRepo(repo);

  const steps = [];
  const results = [];
  let local = null;
  const coordinator = startCoordinator({
    config: { api: "http://127.0.0.1:9", dbPath: join(dir, "c.sqlite"), accept: { min: "0.0.0", max: "999.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" } },
    handlers: { result: (key, r) => void results.push([key, r.outcome]), run: ({ key, status }) => local?.ran(key, status) },
    fetchForge: async () => assert.fail("nothing is fetched"),
    scanner: { snapshot: () => ({}) },
    log: () => {},
  });
  const { server, url } = await pipeServer(coordinator);

  const profile = join(dir, "profile");
  let daemon = null;
  let broken = false;
  const run = () => {
    if (!broken) daemon ??= startWorker({ dir: profile, home: dir, log: () => {}, pollMs: 100, createEngine: () => assert.fail("an engine of its own"), createAttached: fakeEngine(join(dir, "engine.json")), createRunner: fakeRunner() });
  };
  const stopDaemon = async () => (await daemon?.stop(), (daemon = null));
  const service = { supported: () => true, install: async () => void steps.push("install"), start: async () => run(), restart: async () => (steps.push("restart"), await stopDaemon(), run()), stop: async () => (steps.push("stop"), await stopDaemon()) };
  let settings;
  const job = (id) => ({ id, agent: "agent-dev", origin: "delegate", isolation: "worktree", worktree: repo, executionDirectory: repo, parentDirectory: "/project", branch: "task-a", baseSha: git("rev-parse", "HEAD"), childSessionID: `ses_${id}`, launch: { messageId: `msg_${id}`, text: "go", model: { providerID: "anthropic", modelID: "m" } } });
  const stateFile = join(dir, "local-worker.json");
  local = createLocalWorker({
    settings: () => settings, link: () => coordinator, engine: () => ({ releaseLocal: async () => void steps.push("release") }),
    records: async () => [], projectOf: async () => "p", syncControls: async () => {}, url, version: "1", service, stateFile, profile, log: () => {},
  });
  t.after(async () => {
    await stopDaemon();
    server.closeAllConnections();
    server.close();
    await coordinator.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(local.wanted(), false);
  assert.equal(await local.claim(job("off")), null);
  await local.sweep();
  assert.deepEqual([steps, existsSync(stateFile), existsSync(profile)], [[], false, false]);

  settings = { enabled: true, projects: ["p"], agents: ["dev"] };
  assert.equal(await local.claim({ ...job("tracked"), tracker: {} }), null);
  assert.equal(await local.claim({ ...job("agent"), agent: "agent-other" }), null);
  const first = job("j1");
  first.place = await local.claim(first);
  assert.deepEqual(first.place, { on: "machine", local: true, key: "j1:1000000", session: "ses_j1" });
  assert.equal(await local.hand(first), true);
  for (let i = 0; i < 200 && !results.length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(results, [["j1:1000000", "done"]]);
  // a run that is over takes no new limit, and that is said
  await assert.rejects(local.limits(first, { ceilingMs: 3_600_000 }), /run is over/);

  // the service stops working: the next task is not taken and is sent from the server
  broken = true;
  await stopDaemon();
  const second = job("j2");
  second.place = await local.claim(second);
  assert.equal(await local.hand(second), false);

  settings = undefined;
  steps.length = 0;
  await local.sweep();
  assert.deepEqual(steps, ["stop", "release"]);
  assert.equal(existsSync(stateFile), false);
  assert.equal(local.wanted(), false);
  assert.ok(readdirSync(profile).some((f) => f.startsWith("journal-")), "cleared at the next switch-on, not now");
});

test("switched off while a task is being handed over: the run is withdrawn, and the next switch-on finds nothing to pick up", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-localoff-"));
  const repo = join(dir, "task");
  const git = makeTaskRepo(repo);
  const statuses = [];
  let local = null;
  const coordinator = startCoordinator({
    config: { api: "http://127.0.0.1:9", dbPath: join(dir, "c.sqlite"), accept: { min: "0.0.0", max: "999.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" } },
    handlers: { result: () => {}, run: ({ key, status }) => (statuses.push([key, status]), local?.ran(key, status)) },
    fetchForge: async () => assert.fail("nothing is fetched"),
    scanner: { snapshot: () => ({}) },
    log: () => {},
  });
  const { server, url } = await pipeServer(coordinator);
  const profile = join(dir, "profile");
  let daemon = null;
  const stopDaemon = async () => (await daemon?.stop(), (daemon = null));
  const run = () => void (daemon ??= startWorker({ dir: profile, home: dir, log: () => {}, pollMs: 100, createEngine: () => assert.fail("an engine of its own"), createAttached: fakeEngine(join(dir, "engine.json")), createRunner: fakeRunner() }));
  const service = { supported: () => true, install: async () => {}, start: async () => run(), restart: async () => (await stopDaemon(), run()), stop: stopDaemon };
  let settings = { enabled: true, projects: ["p"], agents: ["dev"] };
  let switchOff = true;
  const job = (id) => ({ id, agent: "agent-dev", origin: "delegate", isolation: "worktree", worktree: repo, executionDirectory: repo, parentDirectory: "/project", branch: "task-a", baseSha: git("rev-parse", "HEAD"), childSessionID: `ses_${id}`, launch: { messageId: `msg_${id}`, text: "go", model: { providerID: "anthropic", modelID: "m" } } });
  local = createLocalWorker({
    settings: () => settings, link: () => coordinator, engine: () => ({ releaseLocal: async () => {} }),
    records: async () => [], projectOf: async () => "p", url, version: "1", service, stateFile: join(dir, "local-worker.json"), profile, log: () => {},
    // the switch goes off, and the settle pass sees it, between the claim and the submit
    syncControls: async () => {
      if (!switchOff) return;
      switchOff = false;
      settings = undefined;
      await local.sweep();
    },
  });
  t.after(async () => {
    await stopDaemon();
    server.closeAllConnections();
    server.close();
    await coordinator.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const first = job("j1");
  first.place = await local.claim(first);
  assert.equal(await local.hand(first), false);
  assert.equal(existsSync(join(dir, "local-worker.json")), false);

  settings = { enabled: true, projects: ["p"], agents: ["dev"] };
  const second = job("j2");
  second.place = await local.claim(second);
  assert.equal(await local.hand(second), true);
  for (let i = 0; i < 100 && !statuses.some(([key, s]) => key === "j2:1000000" && s === "terminal"); i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(statuses.filter(([key, s]) => key === "j1:1000000" && ["offered", "assigned", "running"].includes(s)), [], "the new worker takes nothing of the old launch");
});

test("the service is written from the shared template, private, with nothing of this server's environment but PATH", async (t) => {
  const unitDir = mkdtempSync(join(tmpdir(), "manta-unit-"));
  t.after(() => rmSync(unitDir, { recursive: true, force: true }));
  const calls = [];
  process.env.MANTA_UNIT_MARKER = "MARKER-7c1f-SECRET";
  t.after(() => delete process.env.MANTA_UNIT_MARKER);
  const service = systemdService({ releaseRoot: "/opt/manta", unitDir, exec: async (cmd, args) => void calls.push(args.join(" ")) });
  assert.equal(await service.stop(), null, "nothing to stop where none was written");
  await service.install();
  const file = join(unitDir, "manta-worker.service");
  const text = readFileSync(file, "utf8");
  assert.match(text, /ExecStart=.* \/opt\/manta\/src\/cli\/manta\.mjs worker run/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!text.includes("MARKER"));
  assert.deepEqual(calls, ["--user daemon-reload", "--user enable manta-worker.service"]);
});
