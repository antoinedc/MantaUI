// Test harness, used by runner.test.mjs (fake engine) and runner.e2e.mjs (real OpenCode): the real coordinator core and worker core, a
// journal on a memory disk, real git on throwaway repositories, and a daemon that can be killed and started again. Not part of the worker.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCoordinatorCore, createJournal, createWorkerCore, decode, encode, memFs, memStore } from "../shared/workerProtocol/index.mjs";
import { createRunner } from "./runner.mjs";
import { createGit } from "./git.mjs";

const g = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** A repository with one commit and a lock file, and the bare one that stands for the coordinator's copy. */
export function makeRepos(root) {
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  mkdirSync(source, { recursive: true });
  g(source, "init", "-q", "-b", "main");
  g(source, "config", "user.email", "t@example.invalid");
  g(source, "config", "user.name", "t");
  writeFileSync(join(source, "package-lock.json"), "{}\n");
  g(source, "add", "-A");
  g(source, "commit", "-qm", "base");
  execFileSync("git", ["clone", "-q", "--bare", source, origin]);
  return { source, origin, baseSha: g(source, "rev-parse", "HEAD") };
}

/** Stands for unit A's `git.mjs`: a clone per task, delivery by push into the bare repository. */
export function makeGit(root, repos) {
  const git = {
    failures: 0,
    deliveries: [],
    async checkout({ jobId, attempt, workdir }) {
      const path = join(root, "work", `${jobId}.${attempt}`);
      try {
        execFileSync("git", ["-C", path, "rev-parse", "--git-dir"], { stdio: "ignore" });
      } catch {
        execFileSync("git", ["clone", "-q", repos.origin, path]);
        g(path, "config", "user.email", "agent@example.invalid");
        g(path, "config", "user.name", "agent");
      }
      g(path, "checkout", "-q", "-B", workdir.branch, workdir.baseSha);
      return { path, baseSha: workdir.baseSha };
    },
    async deliver({ path, branch, baseSha }) {
      if (git.failures > 0) {
        git.failures--;
        throw new Error("upload failed");
      }
      g(path, "push", "-q", "origin", `${branch}:refs/heads/${branch}`);
      const headSha = g(path, "rev-parse", `refs/heads/${branch}`);
      git.deliveries.push(headSha);
      return { headSha, commits: Number(g(path, "rev-list", "--count", `${baseSha}..refs/heads/${branch}`)), delivered: true };
    },
    stranded: (args) => createGit({ repo: args.path }).stranded(args), // the real one
    hasCode: async () => false,
    keep: async () => ({ kept: null }), // a test that looks at saving gives its own
    head: (branch) => g(repos.origin, "rev-parse", `refs/heads/${branch}`),
  };
  return git;
}

/** Calls of a killed daemon go nowhere: what it was doing stops where it is. */
const mortal = (target, dead) =>
  new Proxy(target, {
    get: (t, name) => {
      const v = t[name];
      if (typeof v !== "function" || name === "facts") return v;
      return (...args) => (dead() ? new Promise(() => {}) : v.apply(t, args));
    },
  });

export function createStack({ engine, git, repos, root, subscribe = (fn) => engine.events(fn), runnerOptions = {}, log = () => {} }) {
  let offset = 0;
  const now = () => Date.now() + offset;
  const store = memStore();
  const results = new Map(); // job id → the result delivered to the parent
  const deliveries = []; // every time a result was handed over
  const statuses = [];
  const events = [];
  const asks = [];
  const progress = [];
  const healths = [];
  const fs = memFs();
  const timers = new Set();
  const retention = new Map(); // "<job>:<attempt>" → what forgets that attempt's record, an hour after its end
  const timer = () => {
    const map = new Map();
    return {
      setTimer(k, ms, fn) {
        clearTimeout(map.get(k));
        const t = setTimeout(fn, ms);
        if (k.endsWith("/gc")) retention.set(k.split("/")[1].split(":").slice(0, 2).join(":"), fn);
        timers.add(t);
        map.set(k, t);
      },
      clearTimer: (k) => clearTimeout(map.get(k)),
    };
  };
  let daemon = null;
  let conn = null; // the coordinator's handle on the daemon's present connection
  let generation = 0;
  let silent = false; // the link says nothing either way, and neither side has noticed
  const hooks = { onStep: null };

  let down = Promise.resolve();
  let up = Promise.resolve();
  const C = createCoordinatorCore({
    store,
    now,
    ...timer(),
    accept: { min: "1.0.0", max: "9.0.0" },
    desired: { build: "1.4.0", sha256: "0".repeat(64), url: "https://example.invalid/w" },
    kinds: ["local"],
    transmit: (_w, frame) => {
      const d = daemon;
      const text = encode(frame);
      if (silent) return;
      down = down.then(() => d === daemon && !d.dead && d.core.onFrame(decode(text, { requireAck: true }).frame)).catch((e) => log(`down: ${e.message}`));
    },
    // as a real link does: the coordinator drops a worker it hasn't heard from (the moved clock makes that happen), and it dials again
    close: (_w, code, reason) => {
      log(`closed ${code} ${reason}`);
      const d = daemon;
      setImmediate(() => {
        if (d !== daemon || d.dead) return;
        d.core.offline();
        C.disconnected(conn);
        void connect(d);
      });
    },
    log: (level, msg) => level === "error" && log(`coordinator: ${msg}`),
    host: {
      pick: () => store.liveRuns().filter((r) => r.run.status === "queued").map((r) => r.key),
      onResult: async ({ key, ...r }) => {
        const jobId = key.split(":")[0];
        deliveries.push(jobId);
        results.set(jobId, r);
      },
      onStatus: (b) => statuses.push(b),
      onEvent: (b) => events.push(b),
      onAsk: (b) => asks.push(b),
      onProgress: (_key, b) => progress.push(b),
      onHealth: (_key, b) => healths.push(b),
      callTool: () => ({ status: 404, body: {} }),
    },
  });
  C.addWorker({ id: "w1", kind: "local" });
  const clockTick = setInterval(() => {
    C.tick();
    if (daemon && !daemon.dead) daemon.core.claim();
  }, 1000);

  async function startDaemon({ engineState = "alive" } = {}) {
    const d = { dead: false, number: ++generation };
    fs.restart();
    d.journal = createJournal({ fs, dir: "/journal" });
    await d.journal.load();
    const own = timer();
    let runner;
    d.core = createWorkerCore({
      journal: d.journal,
      slots: 4,
      now,
      ...own,
      identity: { protocol: 1, build: "1.4.0", workerId: "w1", kind: "local", credMode: "local", os: "linux", arch: "x64", opencode: engine.info },
      transmit: (frame) => {
        if (d !== daemon || d.dead || silent) return;
        const text = encode(frame);
        up = up.then(() => d === daemon && C.onFrame(conn, decode(text).frame)).catch((e) => log(`up: ${e.message}`));
      },
      perform: (a) => {
        hooks.onStep?.(a);
        if (d.dead) return new Promise(() => {});
        return runner.perform(a);
      },
      fatal: (e) => log(`fatal: ${e.message}`),
    });
    const dead = () => d.dead;
    runner = createRunner({
      core: mortal(d.core, dead),
      engine: mortal(engine, dead),
      git: mortal(git, dead),
      dir: join(root, "runner"),
      now,
      log: (m) => log(`daemon ${d.number}: ${m}`),
      tickMs: 500,
      settleMs: 200,
      quietMs: 200,
      progressMs: 1000,
      ...runnerOptions,
    });
    d.runner = runner;
    d.core.jobs = d.core.jobs.bind(d.core);
    d.events = subscribe((e) => !d.dead && runner.onEvent(e));
    await d.events?.ready;
    daemon = d;
    await d.core.recover({ engine: engineState });
    await connect(d);
    return d;
  }

  function connect(d) {
    conn = C.connected("w1");
    up = up.then(() => d === daemon && C.onFrame(conn, decode(encode(d.core.hello())).frame));
    return up;
  }

  /** Notices the dead link and dials again, as `link.mjs` does. */
  function redial() {
    daemon.core.offline();
    C.disconnected(conn);
    return connect(daemon);
  }

  function killDaemon() {
    const d = daemon;
    d.dead = true;
    fs.crash();
    d.runner.close();
    d.events?.stop();
    d.core.offline();
    C.disconnected(conn);
  }

  function submit(jobId, text, { attempt = 1, limits = {}, setup, attachments, workdir, ruleset = [{ action: "*", resource: "*", effect: "allow" }] } = {}) {
    C.submit({
      jobId,
      attempt,
      params: {
        kind: "job",
        convId: `conv-${jobId}`,
        projectId: "p",
        workdir: workdir ?? { source: "bundle", branch: `task/${jobId}`, baseSha: repos.baseSha, ...(setup ? { setup } : {}) },
        session: { id: `ses_${jobId.padEnd(26, "0")}`, agent: "build", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, ruleset, title: jobId, prompt: { messageId: `msg_first_${jobId}${attempt > 1 ? `_${attempt}` : ""}`, text, ...(attachments ? { attachments } : {}) } },
        limits: { ceilingMs: 4 * 3_600_000, stallMs: 900_000, ...limits },
        credMode: "local",
      },
    });
    daemon.core.claim();
  }
  /** The hour a finished attempt's record is kept has passed. false: the record is not waiting for that yet. */
  const forget = (jobId, attempt = 1) => {
    const run = retention.get(`${jobId}:${attempt}`);
    run?.();
    return Boolean(run);
  };

  async function until(test, ms = 60_000, what = "the condition") {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      const v = await test();
      if (v) return v;
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  return {
    store,
    results,
    deliveries,
    statuses,
    events,
    asks,
    progress,
    healths,
    hooks,
    now,
    advance: (ms) => (offset += ms),
    coordinator: C,
    daemon: () => daemon,
    startDaemon,
    killDaemon,
    silence: (on) => (silent = on),
    redial,
    submit,
    forget,
    until,
    result: (jobId, ms) => until(() => results.get(jobId), ms, `the result of ${jobId}`),
    jobState: (jobId) => Object.values(daemon.core.jobs()).find((j) => j.jobId === jobId)?.status,
    close() {
      clearInterval(clockTick);
      for (const t of timers) clearTimeout(t);
      if (daemon && !daemon.dead) {
        daemon.runner.close();
        daemon.events?.stop();
      }
    },
  };
}
