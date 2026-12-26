// The app's calls about the user's own servers (#486): `servers:list`, `servers:addCommand`, `servers:remove` and the
// `servers.changed` hint. Types: `src/shared/servers.ts`.
import { isPrivateServerUrl } from "../shared/transport.mjs";
import { serverAddressOk } from "./ownServers.mjs";

const CANT_ADD = {
  macos: "A Mac box can't add servers yet.",
  no_address: "This box has no address a server can reach. Set up an address for it first.",
};
const GB = 1e9;

const percent = (share) => Math.min(100, Math.max(0, Math.round(share * 100)));

/** A row as the app reads it, of `workers.servers()`'s view. With no contact the last readings are stale: unknown. */
function rowOf({ id, hostname, addedAt, addId, state, reason, since, until, running, unsaved, contact, readings }) {
  const r = contact === "heard" ? readings : null;
  const known = (value, of) => (r && Number.isFinite(value) ? of(value) : null);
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
    places: known(r?.max, (n) => n),
    cpuPct: known(r?.load / r?.cores, percent),
    memUsedPct: known(1 - r?.memoryAvailable / r?.memoryTotal, percent),
    diskFreeGb: known(r?.diskFree, (n) => Math.floor(n / GB)),
    unsaved,
  };
}

/** What a change of is worth telling: not the readings. */
const signature = ({ servers, adding }) => JSON.stringify([servers.map((s) => [s.id, s.name, s.addId, s.state, s.reason]), adding]);

/**
 * `views()`: `workers.servers()`. `address()`: where a server would reach this box, "" without one. `publish()`: sends
 * `servers.changed`.
 */
export function createServersApi({ ownServers, views, address, publish, platform = process.platform, log = (line) => console.warn(`[servers] ${line}`) }) {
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

  return {
    list: () => read().then((list) => (tell(list), list)).catch(failed("list", "Manta could not read your servers. Try again.")),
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
