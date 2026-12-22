// Cross-process "only one Claude Code upgrade at a time": the server's background update (claudeAutoUpdate.mjs)
// and the CLI step of a server update (scripts/upgrade-clis.mjs) take the same pid file. Once the updater is
// spawned the file names the updater, which outlives a server restart or a killed server update.

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";

export const claudeUpgradeLockPath = () => statePath("claude-upgrade.lock");
/** Written by scripts/self-update.sh for as long as it runs. */
export const serverUpdatePidPath = () => statePath("self-update.pid");

// Longer than any upgrade or server update: past it the pid was reused by something else.
const STALE_MS = 60 * 60 * 1000;

/** Is the process named in `path` still running? A missing, dead or old file is not held. */
export function pidFileHeld(path) {
  try {
    if (Date.now() - statSync(path).mtimeMs > STALE_MS) return false;
    const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM"; // alive, owned by someone else
  }
}

/**
 * Take the lock. Returns its release function, or null when another live process holds it.
 * `release.handOver(pid)` names the process that now holds it.
 */
export function acquirePidFile(path) {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
      const release = () => rmSync(path, { force: true });
      release.handOver = (pid) => {
        // Renamed into place: a reader never sees a half-written (so apparently unheld) lock.
        writeFileSync(`${path}.tmp`, `${pid}\n`);
        renameSync(`${path}.tmp`, path);
      };
      return release;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      if (pidFileHeld(path)) return null;
      rmSync(path, { force: true }); // left by a dead process
    }
  }
  return null;
}
