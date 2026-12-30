// Part D's machines inside the coordinator's process (`main.mjs` loads this as its `plugin`): a submitted run gets its project's image
// and a machine, a result pauses it, and the endpoint's news about a worker reaches the machines.
//
// `config.machines`: { url (where a machine reaches the server), box, prefix, stateFile, keyFile (the Freestyle key's file), usedKeyFile? (set when `keyFile` is
// Manta's own copy: where the key in use is kept, `account.mjs`), releaseRoot,
// settings: { projects: { <id>: { setup, system?, cpu?, memoryGiB? } }, maxMachines, dailyUsd }, provider?, snapshotTtlSeconds? }.
//
// `system`: a shell script run as root from /root while the project's image is built (build time only, never on a task's machine
// start), before the project is cloned: packages, a throwaway database, browser libraries. What it writes to /etc/manta-worker.env
// is in the environment of `setup`, the worker and its tasks: plain unquoted NAME=value lines, never a real secret, because the
// file stays in the image. The worker keeps `MANTA_WORKER_*` and `MANTA_BOX_TOKEN` from its tasks.
import { clearImmediate, setImmediate } from "node:timers";
import { workLeftOn } from "../../shared/workerProtocol/runReducer.mjs";
import { createAccount } from "./account.mjs";
import { boxCommands, boxRights, createImages } from "./images.mjs";
import { createMachines } from "./machines.mjs";
import { createFetcher } from "./rescue.mjs";
import { openState } from "./state.mjs";
import { beginUsage } from "./usage.mjs";

/** The result is not held back for longer than this by a slow pause; the pause goes on, and the sweep comes back to what failed. */
const PAUSE_WAIT_MS = 20_000;
/** A snapshot build that failed is not tried again sooner than this. */
const BUILD_RETRY_MS = 600_000;

export function createPlugin({ core, store, gateway, config, provider, listWith, onRefused, skills, machine, now = Date.now, log = (level, msg) => process.stderr.write(`${level} ${msg}\n`) }) {
  const m = config.machines;
  let settings = m.settings;
  const state = openState(m.stateFile);
  // the provider's usage ledger begins with the first start that has it; a user's own server has none
  if (provider.usageId && beginUsage(state.data, provider.usageId, now())) state.save();
  /** A call to the provider got an answer, or got none: since when it doesn't answer is kept for the Servers page. */
  function contact(answered) {
    const id = provider.usageId;
    if (!id || answered === (state.data.silent?.[id] === undefined)) return;
    state.data.silent ??= {};
    if (answered) delete state.data.silent[id];
    else state.data.silent[id] = now();
    state.save();
  }
  const refused = (e) => account.refused(e);
  const building = new Set();
  const failedAt = new Map(); // projectId → when its last build failed
  /** Builds or rebuilds the project's image in the background, if it is out of date. */
  function rebuild(projectId, repoDir) {
    if (account.blocked() || building.has(projectId) || now() - failedAt.get(projectId) < BUILD_RETRY_MS) return;
    building.add(projectId);
    images
      .ensure(projectId, { repoDir, ref: "HEAD" })
      .then(
        () => failedAt.delete(projectId),
        (e) => {
          // no room just now is no failed build: `images` asks for it again once a workspace is free
          if (provider.refusal(e) !== "busy") failedAt.set(projectId, now());
          log("error", `project ${projectId}: its snapshot is not built: ${e.message}`);
        },
      )
      .finally(() => building.delete(projectId));
  }
  const images = createImages({ provider, state, releaseRoot: () => m.releaseRoot, settings: () => ({ ...settings, home: m.home }), now, log, refused, ...(m.home ? { commands: boxCommands(m.home, machine), rights: m.rights ?? boxRights } : {}), ...(skills ? { skills } : {}), rebuild });
  const account = createAccount({ keyFile: m.keyFile, usedFile: m.usedKeyFile, state, refusal: provider.refusal, listWith, idle: () => machines.idle() && images.idle(), changed: images.forget, onRefused, now, log });
  const machines = createMachines({
    provider,
    core,
    state,
    settings: () => settings,
    enrol: async ({ workerId }) => ({ url: m.url, code: gateway.mintEnrol({ workerId }).code }),
    lookup: async (runKey) => {
      const row = store.getRun(runKey);
      return row ? { live: row.run.status !== "terminal", git: store.getResult(runKey)?.git ?? null, delivered: !store.undelivered().some((r) => r.key === runKey) } : null;
    },
    // (a server of the user's own can't: nothing is read to find out)
    fetchLeft: provider.canFetch() ? createFetcher({ provider, store, tmpRoot: config.tmpDir, log }) : null,
    blocked: () => account.blocked(),
    images,
    acquireMs: m.acquireMs,
    log,
    refused,
    freed: () => images.freed(),
    stamp: account.stamp,
    settle: account.settle,
    jobLive: (jobId) => Boolean(store.liveRuns?.().some((r) => r.run.jobId === jobId)),
  });
  // after `core.restore()`, which runs as soon as this plugin is returned
  const first = setImmediate(() => void machines.start());

  return {
    /**
     * Is a snapshot of the project ready? → `{ ready }`, at once. Either way it is built, or rebuilt when out of date, in the background;
     * no task machine is started.
     */
    prepare(projectId, { repoDir }) {
      const ready = Boolean(images.ready(projectId));
      rebuild(projectId, repoDir);
      return { ready };
    },
    async submitted(runKey, login) {
      const { params } = store.getRun(runKey);
      await images.ensure(params.projectId, { repoDir: params.workdir.localPath, ref: "HEAD" });
      await machines.acquire({ runKey, projectId: params.projectId, login, limitMs: params.limits.ceilingMs });
    },
    /** What a fetch found that the server hasn't taken yet. */
    news: () => Object.values(state.data.news ?? {}),
    told(key) {
      if (!state.data.news?.[key]) return;
      delete state.data.news[key];
      state.save();
    },
    /** → `{ note, keptUntil, retry }` when the machine is kept for work that is nowhere else, `{}` otherwise. Never throws: the result must go on. */
    async result({ key, git }) {
      if (!state.data.machines[key]) return {};
      machines.worked(key);
      let timer;
      // a half-restored folder is never usable again and holds only part of what the box has: the next round gets a fresh one
      const paused = git?.halfRestored
        ? machines.remove(key, { whateverIsOnIt: true }).then(
            () => ({}),
            (e) => (log("error", `run ${key}: its half-restored machine is not deleted yet: ${e.message}`), {}),
          )
        : machines.pause(key, { keep: workLeftOn(git), git }).then(
            ({ note, deleteAt, retry }) => (note ? { note, keptUntil: deleteAt, ...(retry ? { retry } : {}) } : {}),
            (e) => (log("error", `run ${key}: its machine is not paused: ${e.message}`), {}),
          );
      return Promise.race([paused, new Promise((resolve) => (timer = setTimeout(resolve, PAUSE_WAIT_MS, {})))]).finally(() => clearTimeout(timer));
    },
    /** → false when there is no running machine for that run. */
    login: ({ key, ...login }) => machines.login(key, login),
    /** The branch was merged or dropped. */
    remove: (runKey) => machines.remove(runKey),
    settings: (next) => void (settings = next),
    worker: (name, workerId) => machines.onWorker(name, workerId),
    machines,
    account,
    contact,
    stop() {
      clearImmediate(first);
      machines.stop();
    },
  };
}
