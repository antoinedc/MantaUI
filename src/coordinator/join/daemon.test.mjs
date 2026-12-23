// The join, step 2: part A's daemon against part C's real endpoint and SQLite store (engine and runner still A's stand-ins).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startWorker } from "../../worker/index.mjs";
import { fakeEngine, fakeRunner } from "../../worker/testRunner.mjs";
import { git, until } from "../workers/rig.mjs";
import { createJoinRig } from "./rig.mjs";

const CHILD = fileURLToPath(new URL("../../worker/testDaemon.mjs", import.meta.url));

/** The network between the two: `cut(ms)` breaks the link (the socket; the HTTPS addresses beside it stay) and lets none open for that long. */
async function network(t, port) {
  const links = new Set();
  let blockedUntil = 0;
  const server = createServer((from) => {
    const to = connect(port, "127.0.0.1");
    for (const s of [from, to]) (s.on("error", () => {}), s.on("close", () => (links.delete(from), from.destroy(), to.destroy())));
    from.once("data", (first) => {
      if (first.toString("latin1").startsWith("GET /worker/v1 HTTP")) {
        if (Date.now() < blockedUntil) return void from.destroy();
        links.add(from);
      }
      to.write(first);
      from.pipe(to);
    });
    to.pipe(from);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    cut(ms) {
      assert.ok(links.size, "there is a link to cut");
      blockedUntil = Date.now() + ms;
      for (const s of links) s.destroy();
    },
  };
}

async function world(t) {
  const { rig, forge, served } = await createJoinRig(t);
  // the server's copy of the forge: main one commit behind the task's base
  git(forge, "reset", "--quiet", "--hard", `${rig.baseSha}~1`);
  const net = await network(t, rig.port);
  const home = join(rig.dir, "machine");
  const dir = join(home, ".manta-worker", "default");
  const engine = join(rig.dir, "engine.json");

  function enrol() {
    rig.core.addWorker({ id: "w1", kind: "freestyle-task", jobId: "j1" });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "enroll.json"), JSON.stringify({ url: net.url, code: rig.gateway.mintEnrol({ workerId: "w1" }).code, kind: "freestyle-task" }));
  }
  async function submit() {
    await until(() => rig.core.linkState("w1") === "online", 20000);
    const key = rig.core.submit({
      jobId: "j1",
      attempt: 1,
      params: {
        kind: "job", convId: "conv-j1", projectId: "proj-1", credMode: "edge",
        workdir: { source: "bundle", branch: "task/j1", baseSha: rig.baseSha, localPath: rig.repo, author: { name: "Owner", email: "owner@example.com" } },
        session: { id: "ses_1", agent: "dev", model: "m", ruleset: "job", title: "j1", prompt: { messageId: "msg_1", text: "do it" } },
        limits: { ceilingMs: 600000, stallMs: 600000 },
      },
    });
    assert.ok(rig.core.offer(key, "w1"));
    return key;
  }
  function start({ like = {}, ...opts } = {}) {
    const made = [];
    const create = fakeEngine(engine);
    const worker = startWorker({ dir, home, loopbackPort: 0, pollMs: 200, log: () => {}, createEngine: (o) => (made.push(o), Object.assign(create(o), like.engine)), createRunner: (o) => Object.assign(fakeRunner(opts)(o), like.runner) });
    t.after(() => worker.stop());
    return Object.assign(worker, { loopback: () => made[0].env.MANTA_SERVER_URL });
  }
  async function finished(ms = 30000) {
    await until(() => rig.results.length, ms);
    await new Promise((r) => setTimeout(r, 1500)); // a second result would have come by now
    const [r] = rig.results;
    assert.equal(rig.results.length, 1);
    assert.deepEqual([r.outcome, r.endCode, r.git.commits, r.git.delivered], ["done", "completed", 1, true]);
    assert.equal(git(rig.repo, "rev-parse", "task/j1"), r.git.headSha);
    assert.equal(git(rig.repo, "show", "task/j1:work.txt"), "the agent's work");
    assert.equal(git(rig.repo, "rev-parse", "main"), rig.baseSha, "the box's own branch is untouched");
    assert.deepEqual(rig.fatals, []);
    return r;
  }
  return { rig, forge, served, net, home, dir, engine, enrol, submit, start, finished };
}

test("enrol, one task, code in and commits out; git_fetch follows main to a commit the machine has; a tool call", async (t) => {
  const w = await world(t);
  const fetched = [];
  const worker = w.start({
    script: async ({ path }) => {
      const call = async (route, body) => (await fetch(`${worker.loopback()}${route}`, { method: "POST", body: JSON.stringify({ sessionID: "ses_1", ...body }) })).json();
      const mainOfCopy = (a) => git(a.copyPath, "rev-parse", "main");
      const first = await call("/api/agent/fetch");
      fetched.push(mainOfCopy(first));
      git(w.forge, "reset", "--quiet", "--hard", w.rig.baseSha);
      const second = await call("/api/agent/fetch");
      fetched.push(mainOfCopy(second), second.updated);
      fetched.push(await call("/api/progress", { label: "half way" }));
      assert.equal(git(path, "rev-parse", "HEAD"), w.rig.baseSha);
      // committed with the clone's own identity, as an agent would
      writeFileSync(join(path, "work.txt"), "the agent's work\n");
      execFileSync("git", ["-C", path, "add", "work.txt"]);
      execFileSync("git", ["-C", path, "commit", "-qm", "work"], { env: { PATH: process.env.PATH, HOME: w.home } });
    },
  });
  w.enrol();
  await w.submit();
  await w.finished();
  assert.deepEqual(fetched, [git(w.rig.repo, "rev-parse", `${w.rig.baseSha}~1`), w.rig.baseSha, ["refs/heads/main"], { ok: true }]);
  assert.equal(git(w.rig.repo, "log", "-1", "--format=%an <%ae>", "task/j1"), "Owner <owner@example.com>", "made as the project's author");
  assert.deepEqual(w.served.map((c) => [c.path, c.payload.sessionID]), [["/api/progress", "ses_1"]]);
  assert.deepEqual(w.rig.store.parts("conv-j1").map((p) => p.part.text).filter(Boolean), ["do it", "done"]);
});

test("where part B's engine and runner differ from the stand-ins: what it says about itself, and a session it does not know", async (t) => {
  const w = await world(t);
  let status;
  const worker = w.start({
    // as B has them: the version and record format are `engine.info`, and an unknown session is an error, not null
    like: {
      engine: { info: { version: "2.0.30", records: "opencode-join" } },
      runner: { conversationOf: async (id) => Promise.reject(new Error(`session ${id} belongs to no conversation here`)) },
    },
    script: async () => {
      status = (await fetch(`${worker.loopback()}/api/progress`, { method: "POST", body: JSON.stringify({ sessionID: "ses_nobody" }) })).status;
    },
  });
  w.enrol();
  await w.submit();
  await until(() => w.rig.results.length, 20000);
  assert.equal(w.rig.store.getWorker("w1").records, "opencode-join");
  assert.equal(status, 409);
});

test("the link cut for 60 s: the task goes on and its one result arrives after", { timeout: 180000 }, async (t) => {
  const w = await world(t);
  let release;
  let running;
  const started = new Promise((r) => (running = r));
  w.start({ script: () => (running(), new Promise((r) => (release = r))) });
  w.enrol();
  await w.submit();
  await started;
  const cutAt = Date.now();
  w.net.cut(60000);
  release();
  await w.finished(120000);
  assert.ok(Date.now() - cutAt >= 60000);
});

test("the daemon killed while its task runs (engine kept): the next one finishes it, once", { timeout: 90000 }, async (t) => {
  const w = await world(t);
  const exits = [];
  let child;
  const start = () => {
    child = spawn(process.execPath, [CHILD], { env: { ...process.env, DIR: w.dir, HOME_DIR: w.home, ENGINE: w.engine, KILL_AT: "running" }, stdio: "ignore" });
    child.on("exit", (code, signal) => (exits.push(signal ?? code), signal === "SIGKILL" && exits.length === 1 && start()));
  };
  t.after(() => child.kill("SIGKILL"));
  w.enrol();
  start();
  await w.submit();
  await w.finished(60000);
  assert.equal(exits[0], "SIGKILL", "it did die there");
  assert.equal(JSON.parse(readFileSync(w.engine, "utf8")).starts, 1, "the engine was kept");
});
