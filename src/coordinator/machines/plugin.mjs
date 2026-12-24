// Part D's machines inside the coordinator's process (`main.mjs` loads this as its `plugin`): a submitted run gets its project's snapshot
// and a machine, a result pauses it, and the endpoint's news about a worker reaches the machines.
//
// `config.machines`: { url (where a machine reaches the server), box, prefix, stateFile, keyFile (the Freestyle key's file), releaseRoot,
// settings: { projects: { <id>: { setup, system?, cpu?, memoryGiB? } }, maxMachines, dailyUsd }, provider?, snapshotTtlSeconds? }.
//
// `system`: a shell script run as root from /root while the project's image is built (build time only, never on a task's machine
// start), before the project is cloned: packages, a throwaway database, browser libraries. What it writes to /etc/manta-worker.env
// is in the environment of `setup`, the worker and its tasks: plain unquoted NAME=value lines, never a real secret, because the
// file stays in the image. The worker keeps `MANTA_WORKER_*` and `MANTA_BOX_TOKEN` from its tasks.
import { clearImmediate, setImmediate } from "node:timers";
import { workLeftOn } from "../../shared/workerProtocol/runReducer.mjs";
import { createFreestyleClient } from "./client.mjs";
import { HOSTS, OPENCODE_GO } from "./edge.mjs";
import { createMachines } from "./machines.mjs";
import { createSnapshots } from "./snapshot.mjs";
import { openState } from "./state.mjs";

/** The result is not held back for longer than this by a slow pause; the pause goes on, and the sweep comes back to what failed. */
const PAUSE_WAIT_MS = 20_000;
/** A snapshot build that failed is not tried again sooner than this. */
const BUILD_RETRY_MS = 600_000;
const PROVIDERS = { anthropic: HOSTS, "opencode-go": OPENCODE_GO };

export function createPlugin({ core, store, gateway, config, client, now = Date.now, log = (level, msg) => process.stderr.write(`${level} ${msg}\n`) }) {
  const m = config.machines;
  const hosts = PROVIDERS[m.provider ?? "anthropic"];
  if (!hosts) throw new Error(`unknown model provider ${m.provider}`);
  let settings = m.settings;
  const api = client ?? createFreestyleClient({ keyFile: () => m.keyFile });
  const state = openState(m.stateFile);
  const snapshots = createSnapshots({ client: api, state, box: m.box, prefix: m.prefix, releaseRoot: () => m.releaseRoot, settings: () => settings, ttlSeconds: m.snapshotTtlSeconds, log });
  const machines = createMachines({
    client: api,
    core,
    state,
    box: m.box,
    prefix: m.prefix,
    hosts,
    settings: () => settings,
    enrol: async ({ workerId }) => ({ url: m.url, code: gateway.mintEnrol({ workerId }).code }),
    lookup: async (runKey) => {
      const row = store.getRun(runKey);
      return row ? { live: row.run.status !== "terminal", git: store.getResult(runKey)?.git ?? null } : null;
    },
    snapshots,
    log,
  });
  // after `core.restore()`, which runs as soon as this plugin is returned
  const first = setImmediate(() => void machines.start());

  const building = new Set();
  const failedAt = new Map(); // projectId → when its last build failed

  /**
   * Is a snapshot of the project ready? → `{ ready }`, at once. Either way it is built, or rebuilt when out of date, in the background;
   * no task machine is started.
   */
  function prepare(projectId, { repoDir }) {
    const ready = Boolean(snapshots.ready(projectId));
    if (!building.has(projectId) && !(now() - failedAt.get(projectId) < BUILD_RETRY_MS)) {
      building.add(projectId);
      snapshots
        .ensure(projectId, { repoDir, ref: "HEAD" })
        .then(
          () => failedAt.delete(projectId),
          (e) => {
            failedAt.set(projectId, now());
            log("error", `project ${projectId}: its snapshot is not built: ${e.message}`);
          },
        )
        .finally(() => building.delete(projectId));
    }
    return { ready };
  }

  return {
    prepare,
    async submitted(runKey, login) {
      const { params } = store.getRun(runKey);
      const { projectId } = params;
      const source = { repoDir: params.workdir.localPath };
      // one that is only out of date (every release makes it so) still starts the machine: a rebuild takes longer than a launch may
      if (!prepare(projectId, source).ready) await snapshots.ensure(projectId, { ...source, ref: "HEAD" });
      await machines.acquire({ runKey, projectId, login, limitMs: params.limits.ceilingMs });
    },
    /** → `{ note }` when the machine is kept for work that is nowhere else, `{}` otherwise. Never throws: the result must go on. */
    async result({ key, git }) {
      if (!state.data.machines[key]) return {};
      let timer;
      const paused = machines.pause(key, { keep: workLeftOn(git), git }).then(
        ({ note }) => (note ? { note } : {}),
        (e) => (log("error", `run ${key}: its machine is not paused: ${e.message}`), {}),
      );
      return Promise.race([paused, new Promise((resolve) => (timer = setTimeout(resolve, PAUSE_WAIT_MS, {})))]).finally(() => clearTimeout(timer));
    },
    /** → false when there is no running machine for that run. */
    login: ({ key, token }) => machines.login(key, { token }),
    /** The branch was merged or dropped. */
    remove: (runKey) => machines.remove(runKey),
    settings: (next) => void (settings = next),
    worker: (name, workerId) => machines.onWorker(name, workerId),
    machines,
    stop() {
      clearImmediate(first);
      machines.stop();
    },
  };
}
