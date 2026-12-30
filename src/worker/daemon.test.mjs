// The daemon against the stand-in server (testServer.mjs: the real coordinator core) with the scripted engine (testRunner.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { startWorker, statusLines } from "./index.mjs";
import { commit, git, makeRemote, startTestServer, writeEnroll } from "./testServer.mjs";
import { fakeEngine, fakeRunner } from "./testRunner.mjs";

const CHILD = fileURLToPath(new URL("./testDaemon.mjs", import.meta.url));

async function until(what, fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function gate() {
  let open;
  const wait = new Promise((r) => (open = r));
  return { wait, open };
}

async function world(t) {
  const root = mkdtempSync(join(tmpdir(), "manta-worker-"));
  const remote = makeRemote(join(root, "remote"));
  const server = await startTestServer({ remote });
  const running = [];
  t.after(async () => {
    for (const r of running) await r();
    await server.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(server.errors, []);
  });
  const machine = (name = "m1") => {
    const home = join(root, name, "home");
    const dir = join(home, ".manta-worker", "default");
    const logs = [];
    const engine = join(root, `${name}-engine.json`);
    const m = {
      home,
      dir,
      logs,
      engine,
      repo: join(home, "manta-work", "repo"),
      start({ env, onRunner, ...opts } = {}) {
        const create = fakeEngine(engine);
        const made = [];
        const worker = startWorker({ dir, home, ...(env ? { env: { ...process.env, ...env } } : {}), loopbackPort: 0, pollMs: 100, log: (l) => logs.push(l), createEngine: (o) => (made.push(o), create(o)), createRunner: (o) => (onRunner?.(o), fakeRunner(opts)(o)) });
        running.push(() => worker.stop());
        return Object.assign(worker, { loopback: () => made[0]?.env.MANTA_SERVER_URL, engineEnv: () => made[0].env });
      },
    };
    return m;
  };
  const result = (key = "job-1:1", ms) => until(`the result of ${key}`, () => server.results.get(key), ms);
  return { root, remote, server, machine, result, running };
}

/** Every file under `dir`, with its content as bytes. */
function files(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

test("enrol, one task, its result: the commit is on the run's branch and the conversation is stored", async (t) => {
  const { remote, server, machine, result } = await world(t);
  const m = machine();
  m.start();
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();

  const r = await result();
  assert.deepEqual([r.outcome, r.endCode, r.git.commits, r.git.delivered], ["done", "completed", 1, true]);
  assert.equal(git(remote.dir, "rev-parse", "refs/heads/manta/job-1"), r.git.headSha);
  assert.equal(git(remote.dir, "show", "manta/job-1:work.txt"), "the agent's work");
  assert.deepEqual(server.store.parts("conv-job-1").map((p) => p.part.text).filter(Boolean), ["do it", "done"]);
  assert.equal(existsSync(join(m.dir, "enroll.json")), false);
  assert.equal(statSync(join(m.dir, "credential.json")).mode & 0o777, 0o600);
  assert.equal(statSync(m.dir).mode & 0o777, 0o700);
  assert.equal(server.upgrades[0].extensions, "", "no per-message compression");
});

test("the credential is in its file and nowhere else: files, output, status, the engine's environment", async (t) => {
  const { root, server, machine, result } = await world(t);
  const m = machine();
  let env;
  const worker = m.start({ script: async ({ engine }) => void (env = engine.options.env) });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await result();
  const [credential] = server.credentialsIssued();
  assert.match(credential, /^MARKER-/);
  const lines = await statusLines(m.dir);
  await worker.stop();

  const holders = files(root).filter((f) => readFileSync(f).includes(credential));
  assert.deepEqual(holders, [join(m.dir, "credential.json")]);
  for (const text of [m.logs.join("\n"), lines.join("\n"), JSON.stringify(env), JSON.stringify(process.env)]) assert.doesNotMatch(text, /MARKER-/);
  assert.equal(env.MANTA_BOX_TOKEN, undefined);
});

test("an enrolment answer that can't be read is not quoted in the log", async (t) => {
  const { machine } = await world(t);
  const answers = createServer((req, res) => res.end("MARKER-CREDENTIAL-not json"));
  await new Promise((r) => answers.listen(0, "127.0.0.1", r));
  t.after(() => answers.close());
  const m = machine();
  const worker = m.start();
  mkdirSync(m.dir, { recursive: true });
  writeFileSync(join(m.dir, "enroll.json"), JSON.stringify({ url: `http://127.0.0.1:${answers.address().port}`, code: "c" }));
  assert.equal(await worker.done, 1);
  assert.match(m.logs.join("\n"), /enrolment/);
  assert.doesNotMatch(m.logs.join("\n"), /MARKER/);
});

test("a worker on a server of the user's own asks its add-ons for a token it keeps across restarts", async (t) => {
  const { server, machine } = await world(t);
  const m = machine();
  const first = m.start();
  writeEnroll(m.dir, server);
  writeFileSync(join(m.dir, "enroll.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(m.dir, "enroll.json"), "utf8")), kind: "byo" }));
  await until("the link", () => server.online());
  const token = first.engineEnv().MANTA_BOX_TOKEN;
  assert.match(token, /^[0-9a-f]{64}$/);
  const ask = async (worker, headers) => (await fetch(`${worker.loopback()}/api/agents/tool-set`, { headers })).status;
  assert.equal(await ask(first), 401);
  assert.equal(await ask(first, { authorization: `Bearer ${token}` }), 200);
  assert.equal(statSync(join(m.dir, "loopback-token")).mode & 0o777, 0o600);
  assert.doesNotMatch(m.logs.join("\n"), new RegExp(token));
  await first.stop();
  // the engine outlived the daemon with its environment: the next daemon must accept the same token
  const second = m.start();
  await until("the link again", () => server.online());
  assert.equal(readFileSync(join(m.dir, "loopback-token"), "utf8"), token);
});

test("a task machine's runner is given the reader of its machine", async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  let read;
  m.start({ onRunner: (o) => (read = o.readMachine) });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await result();
  const reading = await read();
  assert.equal(reading.shared, false);
  assert.ok(reading.size.cpus > 0);
});

test("the daemon listens on the socket systemd holds for it", async (t) => {
  const { server, root } = await world(t);
  const held = createServer();
  await new Promise((r) => held.listen(0, "127.0.0.1", r));
  t.after(() => held.close());
  const port = held.address().port;
  const home = join(root, "held", "home");
  const dir = join(home, ".manta-worker", "default");
  mkdirSync(dir, { recursive: true });
  writeEnroll(dir, server);
  writeFileSync(join(dir, "enroll.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "enroll.json"), "utf8")), kind: "byo" }));
  // as systemd does it: the listening socket is file 3, LISTEN_PID names the process that is meant to take it
  const child = spawn("/bin/sh", ["-c", 'LISTEN_PID=$$ LISTEN_FDS=1 exec "$0" "$1"', process.execPath, CHILD], {
    env: { ...process.env, DIR: dir, HOME_DIR: home, ENGINE: join(root, "held-engine.json"), KILL_AT: "never" },
    stdio: ["ignore", "ignore", "ignore", held._handle],
  });
  t.after(() => child.kill("SIGKILL"));
  held.close(); // only the child accepts from now on
  await until("an answer on the held port", async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/api/agents/tool-set`, { signal: AbortSignal.timeout(500) })).status === 401;
    } catch {
      return false;
    }
  });
  await until("the link", () => server.online());
});

test("status prints states and ages", async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  const turn = gate();
  const worker = m.start({ script: () => turn.wait });
  assert.deepEqual(await statusLines(join(m.dir, "none")), ["daemon: never started"]);
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  const lines = await until("the running task in status", async () => {
    const l = await statusLines(m.dir);
    return l.some((x) => x.startsWith("task job-1:1:1: running")) && l;
  });
  assert.match(lines.join("\n"), /^daemon: running \(\d+ s\)\nworker: w1 \(freestyle-task\)\nlink: online \(\d+ s\)\nengine: up \(\d+ s\)\n/);
  turn.open();
  await result();
  await worker.stop();
  assert.equal((await statusLines(m.dir))[0], "daemon: not running");
});

test("a code works once: a second machine with it is refused, drops it and waits for another", async (t) => {
  const { server, machine } = await world(t);
  const a = machine("a");
  const b = machine("b");
  a.start();
  const code = writeEnroll(a.dir, server);
  await until("a online", () => server.online("w1"));
  b.start();
  writeEnroll(b.dir, server, code);
  await until("b's code dropped", () => !existsSync(join(b.dir, "enroll.json")));
  assert.equal(existsSync(join(b.dir, "credential.json")), false);
  assert.equal(server.credentialsIssued().length, 1);
  writeEnroll(b.dir, server);
  await until("b online with a new code", () => server.online("w2"));
  assert.doesNotMatch(b.logs.join("\n"), /CODE-/, "a code is never logged");
});

test("a revoked credential stops the dialling within one attempt", async (t) => {
  const { server, machine } = await world(t);
  const m = machine();
  m.start();
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.dropCredential("w1"); // the server forgot it: the next dial is answered 401
  server.cut(0);
  await until("the refused attempt", () => server.upgrades.some((u) => !u.ok));
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(server.upgrades.filter((u) => !u.ok).length, 1);
  assert.equal(existsSync(join(m.dir, "credential.json")), false);
});

test("a revoke from the server stops the dialling at once; a new enrolment brings the worker back", async (t) => {
  const { server, machine } = await world(t);
  const m = machine();
  const worker = m.start();
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.revoke("w1");
  await until("refused", () => !existsSync(join(m.dir, "credential.json")));
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(server.upgrades.length, 1);
  writeEnroll(m.dir, server);
  // the server made a new worker of it: its old journal is not this worker's, so the daemon exits to start over
  assert.equal(await worker.done, 1);
  m.start();
  await until("the new worker online", () => server.online("w2"));
});

test("the link cut for 60 s: the task goes on and its one result arrives after", { timeout: 150000 }, async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  const turn = gate();
  const launched = gate();
  m.start({ script: () => (launched.open(), turn.wait) });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await launched.wait;
  const cutAt = Date.now();
  server.cut(60000);
  turn.open();
  const r = await result("job-1:1", 120000);
  assert.ok(Date.now() - cutAt >= 60000);
  assert.deepEqual([r.outcome, r.endCode, r.git.delivered], ["done", "completed", true]);
});

test("a tool call during a 20 s link cut is answered after it and ran once", { timeout: 120000 }, async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  let answer;
  let took;
  const worker = m.start({
    script: async ({ action }) => {
      const started = Date.now();
      server.cut(20000);
      const res = await fetch(`${worker.loopback()}/api/progress`, { method: "POST", body: JSON.stringify({ sessionID: action.params.session.id, label: "x" }) });
      answer = [res.status, await res.json()];
      took = Date.now() - started;
    },
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await result("job-1:1", 90000);
  assert.ok(took >= 20000, `answered after ${took} ms`);
  assert.deepEqual(answer, [200, { ran: "/api/progress", payload: { sessionID: "ses-job-1", label: "x" } }]);
  assert.equal(server.toolCalls.length, 1);
});

test("a tool call whose answer is lost is asked again and ran once; the running call is journalled first", async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  let answer;
  let stored;
  server.onTool = async () => {
    stored = server.store.parts("conv-job-1").length;
    server.cut(1500);
    await new Promise((r) => setTimeout(r, 300));
  };
  const worker = m.start({
    script: async () => {
      const res = await fetch(`${worker.loopback()}/api/progress?sessionID=ses-job-1`);
      answer = res.status;
    },
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await result();
  assert.equal(answer, 200);
  assert.equal(server.toolCalls.length, 1);
  assert.equal(server.toolCalls[0].convId, "conv-job-1");
  assert.equal(server.toolCalls[0].path, "/api/progress?sessionID=ses-job-1");
  assert.equal(stored, 3, "both records (the assistant's as head and block) were stored before the call ran");
});

test("what the add-ons ask before a step is answered on the machine, with the link down", async (t) => {
  const { server, machine } = await world(t);
  const m = machine();
  const worker = m.start();
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.cut(60000);
  const get = async (path) => (await fetch(`${worker.loopback()}${path}`, { signal: AbortSignal.timeout(1000) })).json();
  assert.deepEqual(await get("/api/agents/tool-set?sessionID=ses-1"), { keep: [] });
  assert.deepEqual(await get("/api/agents/lead-brief?sessionID=ses-1"), { text: "" });
  assert.deepEqual(await get("/api/handoff/result-wake?sessionID=ses-1&messageID=m"), { verdict: "run" });
  assert.equal(server.toolCalls.length, 0);
});

test("the Architect's task keeps its own tools on the machine; another agent's doesn't", async (t) => {
  const { server, machine, result } = await world(t);
  const kept = [];
  const m = machine();
  const worker = m.start({
    script: async ({ action }) => void kept.push(await (await fetch(`${worker.loopback()}/api/agents/tool-set?sessionID=${action.params.session.id}`)).json()),
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit({ agent: "agent-dev" });
  await result();
  server.submit({ attempt: 2, agent: "agent-architect" });
  await result("job-1:2");
  assert.deepEqual(kept, [{ keep: [] }, { keep: ["architect"] }]);
});

test("git_fetch is answered on the machine with a local copy", async (t) => {
  const { remote, server, machine, result } = await world(t);
  const m = machine();
  let answer;
  let moved;
  const worker = m.start({
    script: async ({ path, action }) => {
      moved = remote.commit("later.txt", "l\n");
      const res = await fetch(`${worker.loopback()}/api/agent/fetch`, { method: "POST", body: JSON.stringify({ sessionID: action.params.session.id }) });
      answer = await res.json();
      git(path, "fetch", "-q", answer.copyPath, "+refs/heads/*:refs/remotes/origin/*");
      assert.equal(git(path, "rev-parse", "origin/main"), moved);
      git(remote.dir, "branch", "task/other", moved);
      const named = await fetch(`${worker.loopback()}/api/agent/fetch`, { method: "POST", body: JSON.stringify({ sessionID: action.params.session.id, branch: "task/other" }) });
      assert.ok((await named.json()).updated.includes("refs/heads/task/other"));
    },
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await result();
  assert.equal(answer.ok, true);
  assert.ok(answer.updated.includes("refs/heads/main"));
  assert.equal(server.toolCalls.length, 0);
});

test("git_fetch in a follow-up round asks for that round, not the ended one", async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  const worker = m.start({
    script: async ({ action }) => {
      const res = await fetch(`${worker.loopback()}/api/agent/fetch`, { method: "POST", body: JSON.stringify({ sessionID: action.params.session.id }) });
      assert.equal((await res.json()).ok, true);
    },
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  assert.equal((await result()).outcome, "done");
  server.submit({ attempt: 2 });
  assert.equal((await result("job-1:2")).outcome, "done");
  assert.deepEqual(server.served.latestRuns, ["job-1:1", "job-1:2"]);
});

test("the pack is in the agent's home before the task is prepared; a pack path that isn't allowed fails the preparation", async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  const seen = [];
  let atPrepare;
  m.start({ seen, at: (step) => void (step === "prepare" && (atPrepare = existsSync(join(m.home, ".agents/skills/x/SKILL.md")))) });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit({ pack: [server.addPack(".agents/skills/x/SKILL.md", "skill")] });
  assert.equal((await result()).outcome, "done");
  assert.equal(atPrepare, true);
  assert.equal(readFileSync(join(m.home, ".agents/skills/x/SKILL.md"), "utf8"), "skill");

  seen.length = 0;
  server.submit({ attempt: 2, pack: [server.addPack(".ssh/authorized_keys", "evil")] });
  const r = await result("job-1:2");
  assert.deepEqual([r.outcome, r.endCode], ["failed", "prepare-failed"]);
  assert.match(r.endReason, /not allowed/);
  assert.equal(existsSync(join(m.home, ".ssh")), false);
  assert.ok(!seen.includes("prepare"), "the runner never prepared it");
});

test("a dead engine is the runner's to notice: startEngine starts it, saves how to find it and listens anew", async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  const seenBy = {};
  const worker = m.start({
    script: async ({ engine, core, action, startEngine }) => {
      engine.kill();
      await new Promise((r) => setTimeout(r, 500)); // several of the daemon's own beats
      seenBy.before = engine.peek().starts;
      await startEngine();
      seenBy.saved = JSON.parse(readFileSync(join(m.dir, "engine.json"), "utf8"));
      seenBy.subscriptions = engine.subscriptions.map((s) => s.stopped);
      await core.job(`${action.jobId}:${action.attempt}:${action.epoch}`, "opencodeLost");
    },
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  const r = await result();
  assert.equal(seenBy.before, 1, "the daemon starts none by itself");
  assert.deepEqual(seenBy.saved, { id: 2 });
  assert.deepEqual(seenBy.subscriptions, [true, false]);
  assert.deepEqual([r.outcome, r.endCode], ["failed", "engine-lost"]);
  assert.match((await statusLines(m.dir)).join("\n"), /engine: up/);
  await worker.stop();
});

test("a subagent's tool call goes under its own conversation, found by its session id; an unknown session has none", async (t) => {
  const { server, machine, result } = await world(t);
  const m = machine();
  const asked = [];
  const statuses = [];
  const worker = m.start({
    asked,
    script: async ({ engine, action }) => {
      const call = async (sid) => (await fetch(`${worker.loopback()}/api/progress`, { method: "POST", body: JSON.stringify({ sessionID: sid }) })).status;
      engine.subagent("ses-sub", action.params.session.id);
      engine.subagent("ses-sub2", action.params.session.id);
      statuses.push(await call("ses-sub"), await call("ses-sub2"), await call("ses-sub"), await call("ses-nobody"));
      const res = await fetch(`${worker.loopback()}/api/agent/fetch`, { method: "POST", body: JSON.stringify({ sessionID: "ses-sub" }) });
      statuses.push((await res.json()).ok);
    },
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await result();
  assert.deepEqual(statuses, [200, 200, 200, 409, true]);
  assert.deepEqual(server.toolCalls.map((c) => c.convId), ["conv-job-1/ses-sub", "conv-job-1/ses-sub2", "conv-job-1/ses-sub"]);
  assert.deepEqual(asked, ["ses-sub", "ses-sub2", "ses-nobody"], "a session the core knows is not asked about again");
  assert.equal(server.served.latestRequests.length, 1);
});

test("the clone is MANTA_WORKER_CLONE; the runner can fetch an attachment and send the engine's log", async (t) => {
  const { root, server, machine, result } = await world(t);
  const m = machine();
  const clone = join(root, "project");
  const attached = server.addPack("unused", "a picture");
  let got;
  const worker = m.start({
    env: { MANTA_WORKER_CLONE: clone, DATABASE_URL: "postgres://a:p&$x=1@localhost/db" },
    script: async ({ path, action, fetchAttachment, sendLog }) => {
      const run = { jobId: action.jobId, attempt: action.attempt };
      got = { path, attachment: readFileSync(await fetchAttachment({ ...run, sha256: attached.sha256 }), "utf8") };
      writeFileSync(join(m.dir, "engine.log"), "the engine said\n");
      await sendLog({ ...run, file: join(m.dir, "engine.log") });
    },
  });
  writeEnroll(m.dir, server);
  await until("the link", () => server.online());
  server.submit();
  await result();
  assert.deepEqual(got, { path: clone, attachment: "a picture" });
  assert.deepEqual(Object.keys(worker.engineEnv()).filter((k) => k.startsWith("MANTA_WORKER_")), [], "the task doesn't see the daemon's own settings");
  assert.equal(worker.engineEnv().DATABASE_URL, "postgres://a:p&$x=1@localhost/db", "what the service read from the recipe's file is the task's");
  assert.equal(existsSync(m.repo), false);
  assert.equal(gunzipSync(server.logs[0].body).toString(), "the engine said\n");
});

for (const step of ["prepare", "launch", "running", "finish", "delivered"]) {
  test(`the daemon killed at "${step}" (engine kept): the next one finishes the task, once`, { timeout: 90000 }, async (t) => {
    const { remote, server, machine, result, running } = await world(t);
    const m = machine();
    let child;
    const exits = [];
    const start = () => {
      child = spawn(process.execPath, [CHILD], { env: { ...process.env, DIR: m.dir, HOME_DIR: m.home, ENGINE: m.engine, KILL_AT: step }, stdio: ["ignore", "pipe", "pipe"] });
      for (const s of [child.stdout, child.stderr]) s.on("data", (d) => m.logs.push(String(d)));
      child.on("exit", (code, signal) => {
        exits.push(signal ?? code);
        if (signal === "SIGKILL" && exits.length === 1) start();
      });
    };
    running.push(() => child.kill("SIGKILL"));
    start();
    writeEnroll(m.dir, server);
    await until("the link", () => server.online());
    server.submit();
    const r = await result("job-1:1", 60000);
    assert.deepEqual([r.outcome, r.endCode, r.git.commits], ["done", "completed", 1], m.logs.join(""));
    assert.equal(exits[0], "SIGKILL", "it did die there");
    assert.equal(git(remote.dir, "rev-list", "--count", `main..manta/job-1`), "1");
    const state = JSON.parse(readFileSync(m.engine, "utf8"));
    assert.equal(state.starts, 1, "the engine was kept");
    assert.equal(state.sessions["ses-job-1"].records.length, 2, "one session, one message");
  });
}

test("an attached worker beside Manta: its engine is the attached one, and it listens on no port", async (t) => {
  const { server, root } = await world(t);
  const home = join(root, "beside", "home");
  const dir = join(home, ".manta-worker", "default");
  mkdirSync(dir, { recursive: true });
  // the port the daemon would listen on is taken, as Manta's own is on its server
  const taken = createServer();
  await new Promise((r) => taken.listen(0, "127.0.0.1", r));
  const made = [];
  const create = fakeEngine(join(root, "beside-engine.json"));
  const worker = startWorker({
    dir, home, loopbackPort: taken.address().port, log: () => {},
    createEngine: () => assert.fail("an engine of its own"),
    createAttached: (o) => (made.push(o), create(o)),
    createRunner: fakeRunner(),
  });
  t.after(async () => (await worker.stop(), taken.close()));
  writeEnroll(dir, server);
  writeFileSync(join(dir, "enroll.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "enroll.json"), "utf8")), kind: "local" }));
  await until("the link", () => server.online());
  assert.equal(made.length, 1);
  assert.equal(made[0].env.MANTA_SERVER_URL, process.env.MANTA_SERVER_URL);
});
