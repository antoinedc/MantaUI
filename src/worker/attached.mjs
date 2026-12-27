// A worker attached to an OpenCode that already runs as a service beside it, and that others use too: `createEngine`'s interface over
// it. It never starts, stops or signals that engine, makes or deletes no session, and ends nothing it didn't list for its own task.
// This says nothing of where Manta is: that, and where a task's code comes from, is the daemon's business.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { OPENCODE_PLIST_LABEL, readOpencodeMainPid, readOpencodePassword } from "../server/upgradeV2Service.mjs";
import { createEngine } from "./engine.mjs";

const SERVICE_URL = "http://127.0.0.1:4096"; // where Manta's OpenCode service listens
/** A call may wait out a frozen engine: a slow answer is not a dead engine, and ends nothing. */
const CALL_MS = 120_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const supervisorHere = (platform = process.platform) => (platform === "linux" ? "systemd" : platform === "darwin" ? "launchd" : null);

/** The address, password and process of the running engine, or null while there is none. */
export async function findServiceEngine({ url = SERVICE_URL, supervisor = supervisorHere(), readPid = readOpencodeMainPid, password = readOpencodePassword } = {}) {
  if (!supervisor) throw new Error(`no service manager on this system runs OpenCode (${OPENCODE_PLIST_LABEL}): a worker can't attach here`);
  const pid = await readPid({ supervisor });
  return pid ? { url, pid, password: await password() } : null;
}

/** The version the running program says it is; "" when it can't be asked. Only used to say what this worker runs on. */
function versionOf(pid, env) {
  const binary = process.platform === "linux" ? `/proc/${pid}/exe` : (env.MANTA_OPENCODE_BIN ?? "opencode");
  const r = spawnSync(binary, ["--version"], { env, encoding: "utf8", timeout: 20_000 });
  return /\d+\.\d+\.\d+[\w.-]*/.exec(r.stdout ?? "")?.[0] ?? "";
}

const exists = (pid) => {
  try {
    process.kill(pid, 0); // signal 0 only asks
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

export function createAttachedEngine({ env = process.env, find = findServiceEngine, version = versionOf, startTimeoutMs = 60_000, pageSize, log = () => {} }) {
  const base = createEngine({ env, pageSize, callTimeoutMs: CALL_MS, log });
  let pid = null;

  async function connect() {
    const found = await find();
    if (!found) return false;
    base.use(found);
    await base.ping();
    pid = found.pid;
    const v = version(found.pid, env);
    if (v) base.info.version = v;
    return true;
  }

  /** Waits for the service's engine; never spawns one. */
  async function start() {
    pid = null;
    let why = "its service has no process";
    for (const end = Date.now() + startTimeoutMs; Date.now() < end; await sleep(500)) {
      try {
        if (await connect()) return { pid };
      } catch (e) {
        why = e.message;
      }
    }
    throw new Error(`the running OpenCode did not answer in ${startTimeoutMs} ms: ${why}`);
  }

  /** The engine an earlier daemon used, if it is still that process. */
  async function attach(saved) {
    const found = await find();
    if (!found || found.pid !== saved?.pid) return false;
    base.use(found);
    pid = found.pid;
    const v = version(found.pid, env);
    if (v) base.info.version = v;
    return true;
  }

  // judged by its process alone: it is never "there but not answering", so it is never ours to end
  const running = () => pid !== null && exists(pid);
  const alive = async () => running();

  /** The server made the session; this only checks that it is there, in the folder the task works in. */
  async function createSession({ id, directory }, { signal } = {}) {
    const found = await base.session(id, { signal });
    if (!found.directory || resolve(found.directory) !== resolve(directory)) throw new Error(`engine: session ${id} works in ${found.directory}, not in ${directory}`);
    return id;
  }

  return {
    ...base,
    start,
    attach,
    alive,
    running,
    stop: () => {},
    kill: async () => {},
    createSession,
    // a command that outlived an engine we don't own may be anyone's: it is left to run
    reapOrphans: async () => 0,
  };
}
