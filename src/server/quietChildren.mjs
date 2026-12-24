// quietChildren.mjs — the tasks made before the OpenCode 2.6.7 upgrade get the "quiet child" mark (opencode.mjs createSession puts it on new
// ones). Without it a task that is resumed or continued after the upgrade would post its reply into its chat a second time and wake it.
// One pass over the job store per server start, tried again until it gets through (OpenCode may still be starting after an update).

import { startPoller } from "./startPoller.mjs";

export function startQuietChildren({ loadJobs, quiet, intervalMs = 30_000, log = console.log }) {
  const done = new Set();
  let poller;
  poller = startPoller(
    async () => {
      let marked = 0;
      for (const job of await loadJobs()) {
        const id = job.childSessionID;
        if (!id || !job.parentSessionID || job.place?.on === "machine" || done.has(id)) continue; // a task on a machine is newer than the upgrade
        if ((await quiet(id)) === "marked") marked++;
        done.add(id);
      }
      poller.stop();
      if (marked > 0) log(`[quiet-children] marked ${marked} existing task session(s)`);
    },
    { intervalMs, label: "quiet-children" },
  );
  return poller;
}
