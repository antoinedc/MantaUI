// The engine's own log of a task (HTTP.log): one upload per attempt, private under the state folder, its path on the run's row for later
// readers, deleted after 30 days. The bytes are kept as sent (gzip) and never opened here.
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { statePath } from "../../shared/paths.mjs";
import { BundleError, capped } from "./bundles.mjs";

export const MAX_LOG_BYTES = 20 * 1048576;
export const LOG_KEEP_MS = 30 * 86_400_000;

export function createEngineLogs({ store, dir = () => statePath("coordinator-logs"), maxBytes = MAX_LOG_BYTES, now = Date.now, log = () => {} }) {
  const receiving = new Set();

  async function sweep() {
    const folder = dir();
    for (const name of await readdir(folder).catch((e) => (e.code === "ENOENT" ? [] : Promise.reject(e)))) {
      const path = join(folder, name);
      if (now() - (await stat(path)).mtimeMs > LOG_KEEP_MS) await rm(path, { force: true });
    }
  }

  /** → {} ; `count(bytes)` is told what was uploaded, whether or not it was kept. */
  async function receive(runKey, stream, count) {
    if (receiving.has(runKey) || store.getRun(runKey).logPath) throw new BundleError(409, "This attempt's log is already here.");
    receiving.add(runKey);
    const folder = dir();
    const path = join(folder, `${runKey.replace(":", "-")}.log.gz`);
    let bytes = 0;
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await pipeline(stream, capped(maxBytes, (n) => (bytes = n)), createWriteStream(`${path}.part`, { mode: 0o600 }))
        .catch((e) => Promise.reject(e instanceof BundleError ? e : new BundleError(400, "The upload was cut off.")));
      await rename(`${path}.part`, path);
      store.tx(() => store.putRun({ ...store.getRun(runKey), logPath: path }));
      await sweep().catch((e) => log("warn", `old engine logs were not removed: ${e.message}`));
      return {};
    } finally {
      receiving.delete(runKey);
      await rm(`${path}.part`, { force: true });
      count(bytes);
    }
  }

  return { receive, sweep, maxBytes };
}
