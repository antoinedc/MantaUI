// Test support: the coordinator's real process with `plugin.fixture.mjs`, the server's half of the link in this process, and the machines
// played here with the worker's real core and journal, reaching the process through the server's pipe as real ones do.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJournal, encode, jobKey, nodeFs } from "../../shared/workerProtocol/index.mjs";
import { startCoordinator } from "../link/client.mjs";
import { enrol, machineCore, openLink, until } from "../link/load.mjs";
import { commit } from "../workers/rig.mjs";

export { until };
export const LOGIN = { token: "MARKER-model-token" };

/** `server`: the handlers of a server under test, read at each event (it fills them once it has its link). */
/** `play`: what stands for a machine that was enrolled, in place of the daemon below: its line of `machines.log` and the box's address. */
export async function createBox(t, { settings = {}, server = {}, machines = {}, accept = { min: "1.0.0", max: "1.0.0" }, play } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-runs-"));
  const repo = join(dir, "project");
  execFileSync("git", ["init", "--quiet", "-b", "main", repo]);
  const baseSha = commit(repo, "a.txt");
  const release = join(dir, "release");
  mkdirSync(join(release, "src"), { recursive: true });
  writeFileSync(join(release, "RELEASE.json"), JSON.stringify({ git_sha: "abc" }));
  const results = [];
  const rescued = [];
  const events = [];
  const logs = [];
  const workers = new Map(); // vmId → the machine's daemon
  let coordinator;

  const front = createServer((req, res) => coordinator.pipeHttp(req, res));
  front.on("upgrade", (req, socket, head) => coordinator.pipeUpgrade(req, socket, head));
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const port = front.address().port;

  const note = (type) => (e) => void events.push({ type, ...e });
  coordinator = startCoordinator({
    config: {
      dir,
      dbPath: join(dir, "c.sqlite"),
      api: "http://127.0.0.1:9",
      accept,
      desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" },
      plugin: fileURLToPath(new URL("./plugin.fixture.mjs", import.meta.url)),
      logDir: join(dir, "logs"),
      tmpDir: join(dir, "tmp"),
      machines: { url: "https://box.example", box: "box-1", prefix: "dev-mantaui-runs-", stateFile: join(dir, "machines.json"), releaseRoot: release, settings: { maxMachines: 3, dailyUsd: 30, projects: { "proj-1": { setup: "true" }, "proj-2": { setup: "true" } }, ...settings } , ...machines },
    },
    handlers: {
      result: async (key, r) => {
        results.push({ key, ...r });
        if (box.refusing) throw new Error("the server could not store it");
        await server.result?.(key, r);
      },
      run: (e) => (note("run")(e), server.run?.(e)), progress: note("progress"), conv: note("conv"),
      waiting: note("waiting"), account: note("account"),
      rescued: async (key, news) => {
        rescued.push({ key, ...news });
        await server.rescued?.(key, news);
      },
    },
    scanner: { snapshot: () => ({ scan: async () => ({ clean: true }) }) },
    log: (level, msg) => logs.push(`${level} ${msg}`),
  });
  await coordinator.ready();

  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  const machineLog = () => read("machines.log").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  let done = 0;
  const follow = setInterval(() => {
    const lines = machineLog();
    for (const line of lines.slice(done)) {
      if (line.op === "enrol") workers.set(line.vmId, play ? play(line, `http://127.0.0.1:${port}`) : daemon(line));
      if (line.op === "stop" || line.op === "delete") workers.get(line.vmId)?.down();
      if (line.op === "start") workers.get(line.vmId)?.up();
    }
    done = lines.length;
  }, 10);

  /** The worker on one machine: does every step at once, and ends a turn when the test says so. */
  function daemon({ code, workerId }) {
    let ws = null;
    let off = false;
    let closed = false;
    let core;
    const tasks = new Map(); // jobKey → the step that last asked
    let git = null;
    const later = (key, cmd, args) => setImmediate(() => void core.job(key, cmd, args).catch(() => {}));
    const self = {
      workerId,
      tasks,
      /** One part of a task's conversation, as the worker reports it. */
      part: (body) => core.emit("conv.part", body),
      /** Every change of limits it was given. */
      limits: [],
      /** The turn of the running task ends; `left`: files that are in no commit. */
      async end(jobId, attempt, { left = [] } = {}) {
        await until(() => [...tasks.values()].some((a) => a.jobId === jobId && a.attempt === attempt && a.step === "launch"));
        const [key] = [...tasks].find(([, a]) => a.jobId === jobId && a.attempt === attempt);
        git = { branch: `task/${jobId}`, baseSha, headSha: baseSha, delivered: true, commits: 0, uncommitted: { count: left.length, paths: left } };
        await core.job(key, "outcome", { outcome: "done", resultText: "ok", version: core.messageVersion(`conv-${jobId}`) });
      },
      down() {
        off = true;
        ws?.terminate();
      },
      up() {
        off = false;
      },
      close() {
        closed = true;
        ws?.terminate();
      },
    };
    void (async () => {
      const credential = await enrol(port, code);
      const journal = createJournal({ fs: nodeFs(), dir: join(dir, `journal-${workerId}`) });
      await journal.load();
      core = machineCore({
        journal, workerId, knows: box.knows,
        transmit: (f) => ws?.readyState === 1 && ws.send(encode(f)),
        perform: (a) => {
          if (a.step === "setLimits") self.limits.push(a.limits);
          else if (a.step) {
            const key = jobKey(a);
            tasks.set(key, a);
            if (a.step === "prepare") box.prepareFails ? later(key, "outcome", { outcome: "failed", endCode: "prepare-failed", endReason: box.prepareFails }) : later(key, "prepared");
            if (a.step === "launch") later(key, "launched");
            if (a.step === "abort") later(key, "aborted");
            if (a.step === "finish") later(key, "finished", { git: { ...(git ?? { branch: `task/${a.jobId}`, baseSha, headSha: baseSha, delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } }), ...box.finishGit }, complete: true });
          }
          return Promise.resolve();
        },
      });
      await core.recover({ engine: "alive" });
      (function connect() {
        if (closed) return;
        if (off) return void setTimeout(connect, 20);
        ws = openLink({ port, credential, core, retry: connect, ms: 50 });
      })();
    })();
    return self;
  }

  t.after(async () => {
    clearInterval(follow);
    for (const w of workers.values()) w.close();
    await coordinator.close();
    front.closeAllConnections();
    front.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const box = {
    link: coordinator,
    url: `http://127.0.0.1:${port}`,
    dir,
    repo,
    baseSha,
    results,
    rescued,
    events,
    logs,
    machineLog,
    /** Set: the server takes no result. */
    refusing: false,
    /** Set: why a machine can't be prepared. */
    prepareFails: null,
    /** What the workers say in `hello` that they know beyond the first protocol; none, unless set before a machine is made. */
    knows: null,
    /** Set: fields the workers add to the `git` of their result. */
    finishGit: null,
    /** A read of the coordinator's store. */
    sql(query, ...args) {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(join(dir, "c.sqlite"), { readOnly: true });
      try {
        return db.prepare(query).all(...args).map((r) => ({ ...r }));
      } finally {
        db.close();
      }
    },
    control: (o) => writeFileSync(join(dir, "control.json"), JSON.stringify(o)),
    /** One sweep of the machines now, rather than in 10 minutes. `control` stays as it was. */
    async sweep() {
      const n = machineLog().filter((l) => l.op === "swept").length + 1;
      writeFileSync(join(dir, "sweep"), String(n));
      await until(() => machineLog().filter((l) => l.op === "swept").length >= n);
    },
    account: () => JSON.parse(read("account.json") || '{"vms":[],"creates":[]}'),
    /** The task machines Freestyle has now. */
    vms: () => box.account().vms.filter((v) => v.slug.includes("-task-")),
    /** The daemon of the only task machine, or of the machine given. */
    async worker(vmId) {
      await until(() => workers.has(vmId ?? box.vms()[0]?.id));
      return workers.get(vmId ?? box.vms()[0].id);
    },
    async ready(projectId = "proj-1") {
      await until(async () => (await coordinator.prepare({ projectId, repoDir: repo })).ready);
    },
    params: (jobId, attempt = 1, { projectId = "proj-1" } = {}) => ({
      kind: "job", convId: `conv-${jobId}`, projectId, credMode: "edge",
      workdir: { source: "bundle", branch: `task/${jobId}`, baseSha, localPath: repo },
      session: { id: `ses_${jobId}`, agent: "dev", model: "m", ruleset: "job", title: jobId, prompt: { messageId: `msg_${jobId}_${attempt}`, text: "go" } },
      limits: { ceilingMs: 3_600_000, stallMs: 600_000 },
    }),
    submit: (jobId = "j1", attempt = 1, more) => coordinator.submit({ jobId, attempt, params: box.params(jobId, attempt, more), login: LOGIN }),
    /** The coordinator's process dies and the server starts it again. */
    async kill() {
      const old = coordinator.child().pid;
      process.kill(old, "SIGKILL");
      await until(() => coordinator.child().pid !== old && coordinator.link());
    },
    /** What the engine's API answers for `path`, as the server asks it. */
    async engine(path) {
      const { port: to, headers } = coordinator.engine();
      const res = await fetch(`http://127.0.0.1:${to}/engine${path}`, { headers });
      return { status: res.status, body: await res.json() };
    },
  };
  return box;
}
