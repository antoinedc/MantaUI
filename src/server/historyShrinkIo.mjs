// historyShrinkIo.mjs — the real I/O behind historyShrink.mjs: the rebuild child process, the opencode service, the answer probe, the state
// file, the readers and the request gate. index.mjs adds what only it knows (what is running, how to pause the background pollers).

import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { statfs } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { statePath } from "../shared/paths.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { resolveDbPath, suspendDb, resumeDb } from "./opencodeDb.mjs";
import { closeDbWorkers } from "./dbOffload.mjs";
import { holdOpencodeRequests } from "./opencode.mjs";
import { holdOpencodeRestarts } from "./opencodeAdmin.mjs";
import { createOpencodeService, readOpencodePassword } from "./upgradeV2Service.mjs";
import { createUpgradeV2Calls } from "./opencodeUpgradeCalls.mjs";
import { OPENCODE_V2_URL } from "./upgradeV2.mjs";

const REBUILD_SCRIPT = fileURLToPath(new URL("./historyShrinkRebuild.mjs", import.meta.url));
const OUTPUT_CAP = 64 * 1024;

/**
 * Run the rebuild in a child process and resolve its result line. Rejects when it exits with ok:false, dies, or outlives `timeoutMs`
 * (then it is killed: only a process can be stopped in the middle of a native sqlite call).
 */
export function runRebuildChild({ src, dest, timeoutMs, onPid = () => {}, script = REBUILD_SCRIPT, execPath = process.execPath, spawnFn = spawn }) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(execPath, [script, src, dest], { stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) onPid(child.pid);
    let out = "";
    let err = "";
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(reject, new Error(`the rebuild did not finish within ${Math.round(timeoutMs / 60_000)} minutes and was stopped`));
    }, timeoutMs);
    child.stdout.on("data", (b) => {
      if (out.length < OUTPUT_CAP) out += b;
    });
    child.stderr.on("data", (b) => {
      if (err.length < OUTPUT_CAP) err += b;
    });
    child.on("error", (e) => done(reject, new Error(`could not start the rebuild: ${e.message}`)));
    child.on("close", (code, signal) => {
      const last = out.trim().split("\n").pop() ?? "";
      let result = null;
      try {
        result = JSON.parse(last);
      } catch {
        /* no result line */
      }
      if (result?.ok === true) return done(resolve, result);
      if (result?.ok === false) return done(reject, new Error(String(result.error ?? "the rebuild failed")));
      done(reject, new Error(`the rebuild ended without a result (${signal ?? `exit ${code}`})${err ? `: ${err.trim().slice(-300)}` : ""}`));
    });
  });
}

/** Kill a rebuild child left over from a manta-server that died; only a process that really is the rebuild script. */
export async function killLeftoverRebuild(pid, { exec = execFile, kill = process.kill.bind(process) } = {}) {
  const command = await new Promise((resolve) => exec("ps", ["-o", "command=", "-p", String(pid)], (e, stdout) => resolve(e ? "" : String(stdout))));
  if (command.includes("historyShrinkRebuild.mjs")) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Poll until opencode answers a call, or `timeoutMs` passes. */
export async function waitUntilAnswering({ probe, timeoutMs, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), pollMs = 1000 }) {
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      await probe();
      return true;
    } catch {
      /* not up yet */
    }
    if (now() >= deadline) return false;
    await sleep(pollMs);
  }
}

/** The real deps of createHistoryShrink, except `busy` and `background` (index.mjs). */
export function createHistoryShrinkIo({ log = (l) => console.log(l), home = homedir(), env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const service = createOpencodeService({ home, log });
  const calls = createUpgradeV2Calls({ fetchImpl, opencodeUrl: OPENCODE_V2_URL, password: () => readOpencodePassword({ env }), home });
  const stateFile = statePath("history-shrink.json");
  return {
    log,
    dbPath: () => resolveDbPath(),
    freeDiskBytes: async (dir) => {
      const s = await statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    },
    service,
    readers: {
      close: async () => {
        suspendDb();
        await closeDbWorkers();
      },
      open: () => resumeDb(),
    },
    gate: (message) => {
      holdOpencodeRequests(message);
      holdOpencodeRestarts(message);
    },
    rebuild: runRebuildChild,
    waitAnswering: ({ timeoutMs }) => waitUntilAnswering({ probe: () => calls.migrationStatus(), timeoutMs }),
    killRebuild: (pid) => killLeftoverRebuild(pid),
    loadState: async () => readJsonSync(stateFile, null),
    saveState: (s) => writeJsonAtomic(stateFile, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 }),
  };
}
