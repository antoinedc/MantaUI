// The user's own servers beside Freestyle (`main.mjs` loads this as its `plugin` when there is one): one set of task machines per
// server, each `plugin.mjs` with its own state file over `machines/ownServer.mjs`, and a small chooser above. Freestyle keeps its
// own set, file, limits and spend; a server has none of those. A server that is silent for 10 minutes loses its running tasks.
//
// `config.machines.own`: { servers: [{ id, address }], lostMs? }. The way to a server is the server process's (`events.serverCommand`).
import { dirname, join } from "node:path";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { gitRun } from "../../server/gitExec.mjs";
import { createOwnServerProvider } from "../machines/ownServer.mjs";
import { createPlugin as createSet } from "./plugin.mjs";

export const LOST_SILENT_MS = 10 * 60_000;
const CHECK_MS = 15_000;
const LIVE = ["online", "idle"];
export const LOST_NOTE = "Its server was silent for 10 minutes. The task may still run there until the server hears from this box: what it does outside could happen twice.";
/** The install that belongs to a lock file, in this order. */
const INSTALLS = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["bun.lock", "bun install --frozen-lockfile"],
  ["bun.lockb", "bun install --frozen-lockfile"],
  ["package-lock.json", "npm ci"],
  ["npm-shrinkwrap.json", "npm ci"],
];
const jobOf = (key) => key.slice(0, key.lastIndexOf(":"));

export async function installOf(repoDir, git = gitRun) {
  const listed = (await git(["-C", repoDir, "ls-tree", "--name-only", "HEAD", "--", ...INSTALLS.map(([f]) => f)], { timeoutMs: 60_000 })).stdout.split("\n");
  return INSTALLS.find(([file]) => listed.includes(file))?.[1] ?? "true";
}

/** Is this box's own address answering? Any answer counts. */
const answers = (url) => fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);

export function createPlugin(args) {
  const { core, store, events, config, now = Date.now, reachable = answers, create = createSet, log = (level, msg) => process.stderr.write(`${level} ${msg}\n`) } = args;
  const { own, ...base } = config.machines;
  const main = create({ ...args, config: { ...config, machines: base } });

  // the servers seen, also those removed since: what was made on one is still this file's to account for
  const index = join(dirname(base.stateFile), "coordinator-own-servers.json");
  let known = {};
  try {
    known = JSON.parse(readFileSync(index, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const sets = new Map(); // serverId → { plugin, provider, settings }

  function setOf({ id, address }) {
    if (known[id] !== address) {
      known = { ...known, [id]: address };
      writeFileSync(`${index}.tmp`, JSON.stringify(known), { mode: 0o600 });
      renameSync(`${index}.tmp`, index);
    }
    let set = sets.get(id);
    if (set) {
      // (a repair may have moved where the server reaches this box: read at its next enrolment)
      set.machines.url = set.address = address;
      return set;
    }
    const call = (argv, stdin, options = {}) => events.serverCommand({ serverId: id, argv, stdin, ...options });
    const provider = createOwnServerProvider({ call, box: base.box, log });
    const settings = { projects: {}, maxMachines: Infinity, dailyUsd: Infinity };
    const machines = { url: address, box: base.box, releaseRoot: base.releaseRoot, stateFile: join(dirname(base.stateFile), `coordinator-machines-own-${id}.json`), settings };
    set = { id, address, machines, provider, settings, plugin: create({ ...args, provider, config: { ...config, machines } }) };
    sets.set(id, set);
    return set;
  }
  for (const [id, address] of Object.entries(known)) setOf({ id, address });
  for (const server of own.servers) setOf(server);

  /** What a launch chose, until the run has a machine. */
  const chosen = new Map(); // jobId → serverId
  const holder = (job) => [...sets.values()].find((s) => s.plugin.holds(job));
  const ownOf = (key) => holder(jobOf(key)) ?? sets.get(chosen.get(jobOf(key)));
  const pluginFor = (key) => (ownOf(key) ?? { plugin: main }).plugin;

  async function recipe(set, projectId, repoDir) {
    set.settings.projects[projectId] = { setup: await installOf(repoDir) };
  }

  const silentSince = new Map(); // workerId → when this process first saw it silent: a restart of the box starts the clock again
  /** jobId → the login last sent for it. Memory only; after a restart of the box the server process sends each running task's again. */
  const logins = new Map();
  /** The workers that are gone and whose server has taken the login since. */
  const restored = new Set();
  /** A server that restarted has lost its logins and started nothing: the task's is given again, which starts it. */
  async function restore(set, runKey, workerId) {
    const login = logins.get(jobOf(runKey));
    if (!login || restored.has(workerId)) return;
    restored.add(workerId);
    try {
      await set.plugin.login({ key: runKey, token: login.token });
    } catch (e) {
      restored.delete(workerId); // asked again at the next check
      log("warn", `run ${runKey}: its login is not back on its server yet: ${e.message}`);
    }
  }
  async function checkLost() {
    const lostMs = own.lostMs ?? LOST_SILENT_MS;
    const seen = new Set();
    for (const set of sets.values()) {
      for (const { runKey, workerId, state } of Object.values(set.plugin.records())) {
        if (state !== "running" || store.getRun(runKey)?.run.status === "terminal" || LIVE.includes(core.linkState(workerId))) continue;
        seen.add(workerId);
        await restore(set, runKey, workerId);
        if (!silentSince.has(workerId)) silentSince.set(workerId, now());
        if (now() - silentSince.get(workerId) < lostMs) continue;
        // the outage may be ours: then nothing is moved
        if (!(await reachable(set.address))) {
          silentSince.set(workerId, now());
          log("warn", `run ${runKey}: this box's own address does not answer, so its silent server is waited for`);
          continue;
        }
        if (LIVE.includes(core.linkState(workerId))) continue;
        log("warn", `run ${runKey}: its server was silent for 10 minutes: the task is taken off it`);
        core.giveUp(runKey, workerId, "silent for 10 minutes"); // ends the run and revokes the worker, in one step
      }
    }
    for (const workerId of silentSince.keys()) if (!seen.has(workerId)) silentSince.delete(workerId);
    for (const workerId of restored) if (!seen.has(workerId)) restored.delete(workerId);
  }
  const timer = setInterval(() => void checkLost().catch((e) => log("error", `silent servers not checked: ${e.message}`)), CHECK_MS);
  timer.unref();

  const all = () => [main, ...[...sets.values()].map((s) => s.plugin)];

  return {
    ...main,
    checkLost,
    async prepare({ projectId, repoDir, server }) {
      if (!server) return main.prepare({ projectId, repoDir });
      const set = setOf(server);
      await recipe(set, projectId, repoDir);
      return set.plugin.prepare({ projectId, repoDir });
    },
    /** A server's: → also `room`, how many more it takes now. Throws when it is silent. */
    async capacity(projectId, server) {
      if (!server) return main.capacity(projectId);
      const set = setOf(server);
      const { machines } = await set.plugin.capacity(projectId);
      return { machines, spentUsd: 0, room: (await set.provider.room()).more };
    },
    admit(submission) {
      const { server, ...rest } = submission;
      const job = rest.jobId;
      // a follow-up stays where its task's machine is, also one of Freestyle's
      if (main.holds(job)) {
        chosen.delete(job);
        return main.admit(rest);
      }
      if (server) {
        setOf(server);
        chosen.set(job, server.id);
      } else chosen.delete(job);
      return (holder(job) ?? sets.get(chosen.get(job)) ?? { plugin: main }).plugin.admit(rest);
    },
    async submitted(key, login) {
      const set = ownOf(key);
      if (!set) return main.submitted(key, login);
      if (login) logins.set(jobOf(key), login);
      const row = store.getRun(key);
      const { projectId, workdir } = row.params;
      await recipe(set, projectId, workdir.localPath);
      // the task runs the very setup its server's copy was prepared with: nothing is installed twice, and a failed install isn't retried as fatal
      const setup = await set.provider.prepared(set.plugin.image(projectId));
      store.tx(() => store.putRun({ ...store.getRun(key), params: { ...row.params, workdir: { ...workdir, setup: setup ?? "true" } } }));
      return set.plugin.submitted(key, login);
    },
    async result(row) {
      const set = ownOf(row.key);
      if (!set) return main.result(row);
      // nothing to pause on a server that is silent: the sweep stops the workspace, its files kept, once it is heard again
      if (row.endCode === "machine-lost" && set.plugin.records()[row.key]) return { note: LOST_NOTE };
      return set.plugin.result(row);
    },
    remove: (key) => pluginFor(key).remove(key),
    limits: (key, next) => pluginFor(key).limits(key, next),
    login: (next) => {
      if (ownOf(next.key)) logins.set(jobOf(next.key), { token: next.token });
      return pluginFor(next.key).login(next);
    },
    abandon: (key) => pluginFor(key).abandon(key),
    worker: (name, workerId) => all().forEach((p) => p.worker(name, workerId)),
    stop() {
      clearInterval(timer);
      for (const p of all()) p.stop();
    },
  };
}
