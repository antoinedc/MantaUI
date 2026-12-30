// The user's own servers beside Freestyle (`main.mjs` loads this as its `plugin` when there is one): one set of task machines per
// server, each `plugin.mjs` with its own state file over `machines/ownServer.mjs`, and a small chooser above. Freestyle keeps its
// own set, file, limits and spend; a server has no spend, and no limit but the user's number of tasks (`maxTasks`, sent with each
// launch). A server that is silent for 10 minutes loses its running tasks; one that was removed loses them at once, and is
// forgotten, its file and its line here, once their results are delivered.
//
// `config.machines.own`: { servers: [{ id, address }], listed: the ids the box lists now, or null when its list can't be read,
// lostMs?, acquireMs? }. The way to a server is the server process's (`events.serverCommand`).
import { dirname, join } from "node:path";
import { clearImmediate, setImmediate } from "node:timers";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { gitRun } from "../../server/gitExec.mjs";
import { BadInput } from "../../shared/workerProtocol/frames.mjs";
import { workLeftOn } from "../../shared/workerProtocol/runReducer.mjs";
import { createOwnServerProvider } from "../machines/ownServer.mjs";
import { createPlugin as createSet } from "./plugin.mjs";

export const LOST_SILENT_MS = 10 * 60_000;
/** How long making or waking a workspace on a server may take: a large project's copy takes far longer than a Freestyle machine. */
const ACQUIRE_MS = 120_000;
const CHECK_MS = 15_000;
const LIVE = ["online", "idle"];
export const LOST_NOTE = "Its server was silent for 10 minutes. The task may still run there until the server hears from this box: what it does outside could happen twice.";
export const REMOVED_NOTE = "Its server was removed while the box had no contact with it. The task may still run there until the server is cleaned up: what it does outside could happen twice.";
const REMOVED_REASON = "stopped: its server was removed";
export const UNSAFE_NOTE = "Its server's safety check failed and the task was stopped there.";
/** The reason a run is given up with; the core keeps it as the run's `endReason`, so it outlives a restart of this process. */
const UNSAFE_REASON = "stopped: its server's safety check failed";
const installFailedText = (install) => `Note from Manta: this project's packages did not install (\`${install}\`) when its copy for this server was prepared, so they may be missing.`;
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

  const writeKnown = () => {
    if (!Object.keys(known).length) return void rmSync(index, { force: true });
    writeFileSync(`${index}.tmp`, JSON.stringify(known), { mode: 0o600 });
    renameSync(`${index}.tmp`, index);
  };
  function setOf({ id, address, maxTasks }) {
    if (known[id] !== address) {
      known = { ...known, [id]: address };
      writeKnown();
    }
    let set = sets.get(id);
    if (set) {
      // (a repair may have moved where the server reaches this box: read at its next enrolment)
      set.machines.url = set.address = address;
      // (refuses a new machine beyond it, two at once too; a kept one is woken above it)
      if (maxTasks) set.settings.maxNewMachines = maxTasks;
      return set;
    }
    const call = (argv, stdin, options = {}) => events.serverCommand({ serverId: id, argv, stdin, ...options });
    const provider = createOwnServerProvider({ call, box: base.box, log });
    const settings = { projects: {}, maxMachines: Infinity, maxNewMachines: maxTasks || Infinity, dailyUsd: Infinity };
    const machines = { url: address, box: base.box, home: base.home, releaseRoot: base.releaseRoot, stateFile: join(dirname(base.stateFile), `coordinator-machines-own-${id}.json`), settings, acquireMs: own.acquireMs ?? ACQUIRE_MS };
    set = { id, address, machines, provider, settings, plugin: create({ ...args, provider, config: { ...config, machines } }) };
    sets.set(id, set);
    return set;
  }
  for (const [id, address] of Object.entries(known)) setOf({ id, address });
  for (const server of own.servers) setOf(server);

  /** What a launch chose, until the run has a machine. */
  const chosen = new Map(); // jobId → serverId
  const holder = (job) => [...sets.values()].find((s) => s.plugin.holds(job));
  /** Servers the box lists no more: their running tasks are given up, then nothing is kept of them. */
  const removed = new Set();
  function forget() {
    for (const id of removed) {
      const set = sets.get(id);
      const records = Object.values(set.plugin.records());
      const jobs = new Set(records.map((r) => jobOf(r.runKey)));
      let waiting = false;
      for (const { runKey, workerId, state } of records) {
        const run = store.getRun(runKey)?.run;
        if (state === "paused" || !run || run.status === "terminal") continue;
        log("warn", `run ${runKey}: its server was removed: the task is taken off it`);
        core.giveUp(runKey, workerId, REMOVED_REASON);
        waiting = true;
      }
      if (waiting || store.undelivered().some((r) => jobs.has(jobOf(r.key)))) continue;
      set.plugin.stop();
      rmSync(set.machines.stateFile, { force: true });
      sets.delete(id);
      removed.delete(id);
      for (const [job, serverId] of chosen) if (serverId === id) chosen.delete(job);
      delete known[id];
      writeKnown();
    }
  }
  const ownOf = (key) => holder(jobOf(key)) ?? sets.get(chosen.get(jobOf(key)));
  const pluginFor = (key) => (ownOf(key) ?? { plugin: main }).plugin;

  async function recipe(set, projectId, repoDir) {
    set.settings.projects[projectId] = { setup: await installOf(repoDir) };
  }

  const silentSince = new Map(); // workerId → when this process first saw it silent: a restart of the box starts the clock again
  /** jobId → the login last sent for it (`{ token }` or a model route). Memory only; after a restart of the box the server process sends each running task's again. */
  const logins = new Map();
  /** A server that restarted has lost its logins and started nothing: the task's is given again, which starts it. */
  async function restore(set, runKey, vmId) {
    if (!logins.get(jobOf(runKey))) return;
    try {
      // (only its service being down calls for it: a server on its way down takes a login that the restart then loses)
      const w = await set.provider.get(vmId);
      // (read now: the login may have been renewed while the server was asked)
      if (w?.state === "running" && !w.active) await set.plugin.login({ key: runKey, ...logins.get(jobOf(runKey)) });
    } catch (e) {
      log("warn", `run ${runKey}: its login is not back on its server yet: ${e.message}`);
    }
  }
  async function checkLost() {
    forget(); // a result that was still on its way last time
    const lostMs = own.lostMs ?? LOST_SILENT_MS;
    const seen = new Set();
    for (const set of sets.values()) {
      if (removed.has(set.id)) continue;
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
  /** `ids`: every server the box lists now; null: its list can't be read, and nothing may be forgotten for that. */
  function listed(ids) {
    if (!ids) return;
    for (const id of sets.keys()) if (!ids.includes(id)) removed.add(id);
    forget();
  }
  // after `core.restore()`, which runs as soon as this plugin is returned
  const atStart = setImmediate(() => listed(own.listed ?? null));
  const timer = setInterval(() => void checkLost().catch((e) => log("error", `silent servers not checked: ${e.message}`)), CHECK_MS);
  timer.unref();

  const all = () => [main, ...[...sets.values()].map((s) => s.plugin)];

  return {
    ...main,
    checkLost,
    listed,
    /** Who has a workspace of the job: "freestyle", a server's id, or null. A follow-up stays there (`admit`). */
    holder: (job) => (main.holds(job) ? "freestyle" : (holder(job)?.id ?? null)),
    /**
     * For each server: { running: its task workspaces that are up or being made, unsaved: the jobs whose work is only there, copies: project copies being made, lostAt: when its silent tasks move, or null }.
     */
    servers() {
      return Object.fromEntries(
        [...sets].map(([id, set]) => {
          const records = Object.values(set.plugin.records());
          const up = records.filter((r) => r.state !== "paused" && r.state !== "doomed");
          const lost = up.map((r) => silentSince.get(r.workerId)).filter((t) => t !== undefined);
          return [id, {
            running: up.length,
            unsaved: [...new Set(records.filter((r) => r.keep).map((r) => jobOf(r.runKey)))],
            copies: set.plugin.copies(),
            lostAt: lost.length ? Math.min(...lost) + (own.lostMs ?? LOST_SILENT_MS) : null,
          }];
        }),
      );
    },
    async prepare({ projectId, repoDir, server }) {
      if (!server) return main.prepare({ projectId, repoDir });
      const set = setOf(server);
      await recipe(set, projectId, repoDir);
      return set.plugin.prepare({ projectId, repoDir });
    },
    /** A server's: → also `room`, how many more of that project it takes now, `taken`, the runs holding a place there, and, asked with
     * `route` (for a model other than Claude), `routes`: does its release know them. Throws when it is silent. */
    async capacity(projectId, server) {
      if (!server) return main.capacity(projectId);
      const set = setOf(server);
      const { machines } = await set.plugin.capacity(projectId);
      const [{ more: room }, routes] = await Promise.all([set.provider.room({ image: set.plugin.image(projectId) }), server.route ? set.provider.knowsRoutes() : undefined]);
      const taken = Object.values(set.plugin.records()).filter((r) => r.state !== "paused").map((r) => r.runKey);
      return { machines, spentUsd: 0, room, taken, ...(server.route ? { routes } : {}) };
    },
    admit(submission) {
      const { server, ...rest } = submission;
      const job = rest.jobId;
      // a follow-up stays where its task's machine is, also one of Freestyle's
      if (main.holds(job)) {
        chosen.delete(job);
        return main.admit(rest);
      }
      if (server?.refuse) {
        // a follow-up whose server takes none now (a run already stored is left as it is)
        if (holder(job) && !store.getRun(`${job}:${rest.attempt}`)) return { code: "unavailable", error: server.refuse };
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
      // a server without room is not a start that failed: the server's process must be able to tell
      const full = (e) => {
        if (set.provider.refusal(e) === "busy" || /limit of \d+ task machines/.test(e.message)) throw new BadInput("full", e.message);
        throw e;
      };
      // a model route (no Claude token): a server of an older release takes none, and the run is turned down, not failed there
      if (login && !login.token && !(await set.provider.knowsRoutes())) throw new BadInput("unavailable", "the server's release takes Claude only until it updates itself");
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
      return set.plugin.submitted(key, login).catch(full);
    },
    async result(row) {
      const set = ownOf(row.key);
      if (!set) return main.result(row);
      // nothing to pause on a server that is silent: the sweep stops the workspace, its files kept, once it is heard again
      const note = row.endReason === `worker ${UNSAFE_REASON}` ? UNSAFE_NOTE : row.endReason === `worker ${REMOVED_REASON}` ? REMOVED_NOTE : LOST_NOTE;
      // (a removed server is asked nothing: there is no way to it)
      const out = row.endCode === "machine-lost" && set.plugin.records()[row.key] ? { note } : removed.has(set.id) ? {} : await set.plugin.result(row);
      if (!store.getRun(row.key)?.installFailed) return out;
      // any note replaces the box's own warning about unsaved files, so none is started here when there are some
      if (!out.note && workLeftOn(row.git)) return out;
      // (`also`: the part of the note the box still says when it words the one about the files itself)
      return { ...out, note: [out.note, INSTALL_FAILED_NOTE].filter(Boolean).join(" "), also: INSTALL_FAILED_NOTE };
    },
    remove: (key) => pluginFor(key).remove(key),
    limits: (key, next) => pluginFor(key).limits(key, next),
    login: (next) => {
      const { key, ...login } = next;
      if (ownOf(key)) logins.set(jobOf(key), login);
      return pluginFor(next.key).login(next);
    },
    abandon: (key) => pluginFor(key).abandon(key),
    worker: (name, workerId) => all().forEach((p) => p.worker(name, workerId)),
    stop() {
      clearImmediate(atStart);
      clearInterval(timer);
      for (const p of all()) p.stop();
    },
  };
}
