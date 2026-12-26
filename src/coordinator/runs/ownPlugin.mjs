// The user's own servers beside Freestyle (`main.mjs` loads this as its `plugin` when there is one): one set of task machines per
// server, each `plugin.mjs` with its own state file over `machines/ownServer.mjs`, and a small chooser above. Freestyle keeps its
// own set, file, limits and spend; a server has none of those. A server that is silent for 10 minutes loses its running tasks.
//
// `config.machines.own`: { servers: [{ id, address }], lostMs?, acquireMs? }. The way to a server is the server process's (`events.serverCommand`).
import { dirname, join } from "node:path";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { gitRun } from "../../server/gitExec.mjs";
import { workLeftOn } from "../../shared/workerProtocol/runReducer.mjs";
import { createOwnServerProvider } from "../machines/ownServer.mjs";
import { createPlugin as createSet } from "./plugin.mjs";

export const LOST_SILENT_MS = 10 * 60_000;
/** How long making or waking a workspace on a server may take: a large project's copy takes far longer than a Freestyle machine. */
const ACQUIRE_MS = 120_000;
const CHECK_MS = 15_000;
const LIVE = ["online", "idle"];
export const LOST_NOTE = "Its server was silent for 10 minutes. The task may still run there until the server hears from this box: what it does outside could happen twice.";
export const UNSAFE_NOTE = "Its server's safety check failed and the task was stopped there.";
/** The reason a run is given up with; the core keeps it as the run's `endReason`, so it outlives a restart of this process. */
const UNSAFE_REASON = "stopped: its server's safety check failed";
const installFailedText = (install) => `Note from Manta: this project's packages did not install when its copy for this server was prepared, so they may be missing. If your work needs them, run \`${install}\` first and read its error. If they still can't be installed, say so in your report and name the checks you could not run.`;
const INSTALL_FAILED_NOTE = "The project's packages did not install on the server, so checks that need them may not have run.";
// (npm 12 runs no install script without the flag)
const BUN = 'command -v bun >/dev/null || npm install -g --no-audit --no-fund --allow-scripts=bun --prefix "$HOME/.local" bun; bun install --frozen-lockfile';
/** The install that belongs to a lock file; this order decides when the history does not. */
const INSTALLS = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["bun.lock", BUN],
  ["bun.lockb", BUN],
  ["package-lock.json", "npm ci"],
  ["npm-shrinkwrap.json", "npm ci"],
];
const jobOf = (key) => key.slice(0, key.lastIndexOf(":"));

export async function installOf(repoDir, git = gitRun) {
  const run = async (...args) => (await git(["-C", repoDir, ...args], { timeoutMs: 60_000 })).stdout.split("\n").filter(Boolean);
  const listed = await run("ls-tree", "--name-only", "HEAD", "--", ...INSTALLS.map(([f]) => f));
  // several: the one the project last committed is the one it uses
  const last = listed.length > 1 ? await run("log", "-1", "--no-merges", "--relative", "--format=", "--name-only", "HEAD", "--", ...listed) : [];
  const used = last.length === 1 ? last : listed;
  return INSTALLS.find(([file]) => used.includes(file))?.[1] ?? "true";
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
    const machines = { url: address, box: base.box, releaseRoot: base.releaseRoot, stateFile: join(dirname(base.stateFile), `coordinator-machines-own-${id}.json`), settings, acquireMs: own.acquireMs ?? ACQUIRE_MS };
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
  /** A server that restarted has lost its logins and started nothing: the task's is given again, which starts it. */
  async function restore(set, runKey, vmId) {
    if (!logins.get(jobOf(runKey))) return;
    try {
      // (only its service being down calls for it: a server on its way down takes a login that the restart then loses)
      const w = await set.provider.get(vmId);
      // (read now: the login may have been renewed while the server was asked)
      if (w?.state === "running" && !w.active) await set.plugin.login({ key: runKey, token: logins.get(jobOf(runKey)).token });
    } catch (e) {
      log("warn", `run ${runKey}: its login is not back on its server yet: ${e.message}`);
    }
  }
  async function checkLost() {
    const lostMs = own.lostMs ?? LOST_SILENT_MS;
    const seen = new Set();
    for (const set of sets.values()) {
      for (const { runKey, workerId, vmId, state } of Object.values(set.plugin.records())) {
        if (state !== "running" || store.getRun(runKey)?.run.status === "terminal" || LIVE.includes(core.linkState(workerId))) continue;
        seen.add(workerId);
        await restore(set, runKey, vmId);
        if (!silentSince.has(workerId)) silentSince.set(workerId, now());
        if (now() - silentSince.get(workerId) < lostMs) continue;
        // the outage may be ours: then nothing is moved
        if (!(await reachable(set.address))) {
          silentSince.set(workerId, now());
          log("warn", `run ${runKey}: this box's own address does not answer, so its silent server is waited for`);
          continue;
        }
        // a server whose safety check fails stops its tasks but still answers: that is the cause then, not silence
        const unsafe = await set.provider.readings().then((r) => r.walls === false, (e) => (log("warn", `run ${runKey}: its server's readings can't be asked: ${e.message}`), false));
        if (LIVE.includes(core.linkState(workerId)) || store.getRun(runKey)?.run.status === "terminal") continue;
        const reason = unsafe ? UNSAFE_REASON : "silent for 10 minutes";
        log("warn", `run ${runKey}: ${unsafe ? "its server's safety check failed" : "its server was silent for 10 minutes"}: the task is taken off it`);
        core.giveUp(runKey, workerId, reason); // ends the run and revokes the worker, in one step
      }
    }
    for (const workerId of silentSince.keys()) if (!seen.has(workerId)) silentSince.delete(workerId);
  }
  const timer = setInterval(() => void checkLost().catch((e) => log("error", `silent servers not checked: ${e.message}`)), CHECK_MS);
  timer.unref();

  const all = () => [main, ...[...sets.values()].map((s) => s.plugin)];

  return {
    ...main,
    checkLost,
    /** Has Freestyle a machine of the job? Its follow-up then stays there (`admit`). */
    freestyleHolds: (job) => main.holds(job),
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
      if (server?.walls === false) {
        // a follow-up of a task on a server: that server takes none (a run already stored is left as it is)
        if (holder(job) && !store.getRun(`${job}:${rest.attempt}`)) return { code: "unsafe", error: "its server's safety check failed" };
        chosen.delete(job);
      } else if (server) {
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
      const { setup, failed } = await set.provider.prepared(set.plugin.image(projectId));
      // (asked before the run gets a workspace: a kept one is a follow-up's, whose agent may have installed them)
      const missing = failed && !set.plugin.holds(jobOf(key));
      store.tx(() => {
        const current = store.getRun(key);
        const params = { ...current.params, workdir: { ...workdir, setup: setup ?? "true" } };
        if (missing && !current.installFailed) {
          const text = `${params.session.prompt.text}\n\n${installFailedText(set.settings.projects[projectId].setup)}`;
          params.session = { ...params.session, prompt: { ...params.session.prompt, text } };
        }
        store.putRun({ ...current, params, ...(missing ? { installFailed: true } : {}) });
      });
      return set.plugin.submitted(key, login);
    },
    async result(row) {
      const set = ownOf(row.key);
      if (!set) return main.result(row);
      // nothing to pause on a server that is silent: the sweep stops the workspace, its files kept, once it is heard again
      const note = row.endReason === `worker ${UNSAFE_REASON}` ? UNSAFE_NOTE : LOST_NOTE;
      const out = row.endCode === "machine-lost" && set.plugin.records()[row.key] ? { note } : await set.plugin.result(row);
      if (!store.getRun(row.key)?.installFailed) return out;
      // any note replaces the box's own warning about unsaved files, so none is started here when there are some
      if (!out.note && workLeftOn(row.git)) return out;
      return { ...out, note: [out.note, INSTALL_FAILED_NOTE].filter(Boolean).join(" ") };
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
