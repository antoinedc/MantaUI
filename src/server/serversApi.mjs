// The app's calls about the user's own servers (#486): `servers:list`, `servers:addCommand`, `servers:remove`, `servers:setLimit`, the
// sandbox time report's `servers:time` and `servers:timeSteps` (sandboxTime/api.mjs) and the `servers.changed` hint. Types:
// `src/shared/servers.ts`.
import { statfs as fsStatfs } from "node:fs/promises";
import nodeOs, { homedir } from "node:os";
import { isPrivateServerUrl } from "../shared/transport.mjs";
import { worktreeRootFromEnv } from "./local.mjs";
import { serverAddressOk } from "./ownServers.mjs";

const CANT_ADD = {
  macos: "A Mac box can't add servers yet.",
  no_address: "This box has no address a server can reach. Set up an address for it first.",
};
const GB = 1e9;

const percent = (share) => Math.min(100, Math.max(0, Math.round(share * 100)));

/** A row as the app reads it, of `workers.servers()`'s view. With no contact the last readings are stale: unknown. */
function rowOf({ id, hostname, addedAt, addId, state, reason, since, until, running, unsaved, contact, readings, maxTasks = null }) {
  const r = contact === "heard" ? readings : null;
  const known = (value, of) => (r && Number.isFinite(value) ? of(value) : null);
  const memoryPlaces = known(r?.max, (n) => n);
  return {
    id,
    name: hostname,
    addedAt,
    addId,
    state,
    ...(reason ? { reason } : {}),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    running,
    places: memoryPlaces === null ? null : Math.min(memoryPlaces, maxTasks ?? memoryPlaces),
    memoryPlaces,
    maxTasks,
    cpuPct: known(r?.load / r?.cores, percent),
    memUsedPct: known(1 - r?.memoryAvailable / r?.memoryTotal, percent),
    diskFreeGb: known(r?.diskFree, (n) => Math.floor(n / GB)),
    unsaved,
  };
}

/** What a change of is worth telling: not the readings. */
const signature = ({ servers, adding }) => JSON.stringify([servers.map((s) => [s.id, s.name, s.addId, s.state, s.reason]), adding]);

/** Where the tasks' folders are: the worktree root when one is set, else beside the projects, in the home folder. */
const tasksFolder = () => worktreeRootFromEnv(process.env) ?? homedir();

/**
 * The box itself, as the list shows it: read at each call, never stored. `runningTasks()`: the tasks counted against the box's own
 * limit, `places`; `limits()`: whether the user can set it. A reading of the machine that fails is null.
 */
export async function readBox({ runningTasks, places, limits, platform = process.platform, os = nodeOs, statfs = fsStatfs, folder = tasksFolder, log = (line) => console.warn(`[servers] ${line}`) }) {
  const reading = async (what, read) => {
    try {
      const value = await read();
      return Number.isFinite(value) ? value : null;
    } catch (e) {
      log(`the box's ${what} can't be read: ${e?.message ?? e}`);
      return null;
    }
  };
  return {
    name: os.hostname(),
    running: await runningTasks(),
    places,
    ...(limits ? { limits: limits() } : {}),
    cpuPct: await reading("processor load", () => percent(os.loadavg()[0] / os.availableParallelism())),
    // (a Mac's free memory leaves out its file cache: the number would mislead)
    memUsedPct: platform === "darwin" ? null : await reading("memory", () => percent(1 - os.freemem() / os.totalmem())),
    diskFreeGb: await reading("free disk space", async () => {
      const { bavail, bsize } = await statfs(folder());
      return Math.floor((bavail * bsize) / GB);
    }),
  };
}

/**
 * `views()`: `workers.servers()`. `box()`: `readBox`. `address()`: where a server would reach this box, "" without one. `publish()`: sends
 * `servers.changed`. `setFreestyleLimit(key, value)`: `workers.setFreestyleLimit`. `setTaskLimit(value)`: `local.setTaskLimit`.
 * `sandboxTime`: `createSandboxTime()`.
 */
export function createServersApi({ ownServers, views, box, sandboxes, setFreestyleLimit, setTaskLimit, sandboxTime, address, publish, platform = process.platform, log = (line) => console.warn(`[servers] ${line}`) }) {
  let told;
  let checking = false;
  let again = false;

  function whyNot() {
    if (platform === "darwin") return "macos";
    const url = address();
    return url && serverAddressOk(url) ? null : "no_address";
  }

  async function read() {
    const why = whyNot();
    const servers = (await views()).map(rowOf).sort((a, b) => a.addedAt - b.addedAt);
    return { canAdd: !why, ...(why ? { whyNot: why } : {}), servers, adding: ownServers.adding() };
  }

  function tell(list) {
    const now = signature(list);
    if (now === told) return;
    // (the first look of a box with nothing listed or joining says nothing new)
    const quiet = told === undefined && !list.servers.length && !list.adding.length;
    told = now;
    if (!quiet) publish();
  }

  /** The class-1 answer of a call that threw: a safe sentence, the cause in the log. */
  const failed = (call, message) => (e) => {
    log(`${call}: ${e?.stack ?? e}`);
    return { ok: false, code: "failed", message };
  };

  /** Beside the list, never able to break it: a failure leaves the section without panels. */
  async function sandboxEntries() {
    if (!sandboxes) return undefined;
    try {
      return await sandboxes();
    } catch (e) {
      log(`the sandboxes can't be read: ${e?.stack ?? e}`);
      return [];
    }
  }

  return {
    // (the box is read here only: not for `changed`, whose numbers alone tell nothing)
    list: () =>
      Promise.all([read(), sandboxEntries()])
        .then(async ([list, entries]) => (tell(list), { ...list, box: await box(), ...(entries ? { sandboxes: entries } : {}) }))
        .catch(failed("list", "Manta could not read your servers. Try again.")),
    async addCommand() {
      try {
        const why = whyNot();
        if (why) return { ok: false, code: "no_address", message: CANT_ADD[why] };
        const url = address();
        return { ...(await ownServers.mintCommand(url)), tailnetOnly: isPrivateServerUrl(url) };
      } catch (e) {
        return failed("addCommand", "Manta could not make the command. Try again.")(e);
      }
    },
    remove: async ({ id } = {}) => {
      try {
        return await ownServers.remove(id);
      } catch (e) {
        return failed("remove", "Manta could not remove the server. Try again.")(e);
      }
    },
    /** A limit the user set on the page. The app's call only: no tool, and no task on a machine, reaches it. */
    setLimit: async ({ key, value, id } = {}) => {
      try {
        if (key === "serverTasks") return await ownServers.setMaxTasks(id, value);
        return await (key === "maxRunningJobs" ? setTaskLimit(value) : setFreestyleLimit(key, value));
      } catch (e) {
        return failed("setLimit", "Manta could not save this limit. Try again.")(e);
      }
    },
    time: () => sandboxTime.time(),
    timeSteps: (input) => sandboxTime.timeSteps(input),
    /** Something of a server may have changed: `servers.changed` goes out if the list did. Never throws. */
    async changed() {
      if (checking) return void (again = true);
      checking = true;
      try {
        do {
          again = false;
          tell(await read());
        } while (again);
      } catch (e) {
        log(`whether the list changed can't be seen: ${e?.message ?? e}`);
      } finally {
        checking = false;
      }
    },
  };
}
