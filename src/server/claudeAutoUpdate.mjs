// The box updates Claude Code by itself (Manta runs it for Claude sign-in and renewal, and claims its
// version to Anthropic), so its update row stays out of the update bar: at most one attempt a day, only when
// a newer version exists, at low priority, never two at once and not during a server update. A binary the box
// can't upgrade (Homebrew) is left to the user, as before. After FAILED_DAYS_SHOWN failed days the ordinary
// update row shows again. A `claude` that was there and is now missing or broken is a failed day too, and
// failures are only forgotten once a working, current version is seen.

import { dirname, join } from "node:path";
import { CLI_CATALOG } from "../shared/cliCatalog.mjs";
import { statePath } from "../shared/paths.mjs";
import { isUpdateAvailable } from "../shared/versionCompare.mjs";
import { createClaudeSpare } from "./claudeSpare.mjs";
import { acquirePidFile, claudeUpgradeLockPath, pidFileHeld, serverUpdatePidPath } from "./claudeUpgradeLock.mjs";
import { runUpgrade, upgradeCli } from "./cliUpdates.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

export const FAILED_DAYS_SHOWN = 3;
const ATTEMPT_EVERY_MS = 24 * 60 * 60 * 1000;
export const CLAUDE_AUTO_UPDATE_TICK_MS = 60 * 60 * 1000;

const lowPriorityUpgrade = (argv, opts) => runUpgrade(["nice", "-n", "19", ...argv], opts);

/** The row for a `claude` that has disappeared: there is nothing to upgrade, so it links to the install page. */
function missingRow() {
  const { id, label, manualUrl, disruption } = CLI_CATALOG.find((c) => c.id === "claude");
  return { id, label, manualUrl, disruption, current: null, latest: null, available: false, ok: true, manual: true, upgrade: null };
}

/**
 * @param {object} deps
 * @param {{ detect(): Promise<object[]>, invalidate?(): void }} deps.detector - the CLI detector, unfiltered
 * @param {(version:unknown) => unknown} deps.record - refreshes the claude-cli-version file
 */
export function createClaudeAutoUpdate({
  detector,
  record,
  statePath: stateFile = statePath("claude-auto-update.json"),
  lockPath = claudeUpgradeLockPath(),
  serverUpdatePidPath: updatePidFile = serverUpdatePidPath(),
  now = Date.now,
  upgradeDeps = {},
  spare = createClaudeSpare(join(dirname(stateFile), "claude-previous")),
  limits = {},
  warn = (m) => console.warn(m),
}) {
  const state = { lastAttemptAt: 0, failedDays: 0, ...readJsonSync(stateFile, {}) };
  let running = null;

  const save = (patch) => {
    Object.assign(state, patch);
    return writeJsonAtomic(stateFile, JSON.stringify(state));
  };

  /** Why an upgrade can't start right now, or its release function. */
  function claim() {
    if (pidFileHeld(updatePidFile)) return { busy: "A server update is running. Try again when it has finished." };
    const release = acquirePidFile(lockPath);
    return release ? { release } : { busy: "A Claude Code update is already running." };
  }

  function start(release, latest) {
    running = (async () => {
      const run = (argv, opts) =>
        spare.around(() => lowPriorityUpgrade(argv, { ...opts, ...limits, onSpawn: release.handOver }), {
          ...opts,
          access: upgradeDeps.access,
        });
      const result = await upgradeCli("claude", { detect: detector.detect, run, ...upgradeDeps });
      await record(result.after);
      detector.invalidate?.();
      // A command that exits 0 and leaves the old version behind did not update anything.
      const current = result.ok && !!result.after && !!latest && !isUpdateAvailable(result.after, latest);
      // A newer version that is still behind the latest (a slower release channel) is progress, not a failure.
      const updated = current || (result.ok && !!result.after && result.changed);
      return { result, updated, current };
    })().finally(() => {
      running = null;
      release();
    });
    return running;
  }

  /** Put `claude` back after an upgrade whose starter died before it could. */
  async function repair() {
    if (running || !spare.unsettled()) return;
    const { release } = claim();
    if (!release) return; // the updater is still running
    try {
      await spare.settle({ spawn: upgradeDeps.spawn });
      detector.invalidate?.();
    } finally {
      release();
    }
  }

  /** The background check. Throws only when the box can't be probed or its state can't be written. */
  async function tick() {
    if (running) return;
    await repair();
    const claude = (await detector.detect()).find((t) => t.id === "claude");
    if (claude?.manual) return; // left to the user
    if (!claude && !state.seen) return; // never installed
    if (!state.seen) await save({ seen: true });
    const working = !!claude?.current;
    if (working && !claude.ok) return; // the latest version is unknown: nothing to confirm
    if (working && !claude.available) {
      if (state.failedDays) await save({ failedDays: 0 });
      return;
    }
    if (now() - state.lastAttemptAt < ATTEMPT_EVERY_MS || running) return;
    const { release } = claim();
    if (!release) return; // try again next hour: today's attempt is not used up
    if (!working) {
      release();
      warn("[claude-auto-update] claude is missing or does not report its version");
      await save({ lastAttemptAt: now(), failedDays: state.failedDays + 1 });
      return;
    }
    try {
      await save({ lastAttemptAt: now() });
    } catch (e) {
      release();
      throw e;
    }
    const { result, updated, current } = await start(release, claude.latest);
    if (!updated) warn(`[claude-auto-update] not updated: ${result.error ?? `still ${result.after}`}`);
    if (current) await save({ failedDays: 0 });
    else if (!updated) await save({ failedDays: state.failedDays + 1 });
  }

  /** A press on the Claude Code update row. Joins the background run when one is going. */
  async function update() {
    if (running) return (await running).result;
    const { release, busy } = claim();
    if (!release) return { ok: false, error: busy };
    const { result, current } = await start(release, (await detector.detect()).find((t) => t.id === "claude")?.latest);
    if (current) await save({ failedDays: 0 });
    return result;
  }

  /** The detector's targets as clients see them: no update to press while the box handles it. */
  function present(targets) {
    const show = state.failedDays >= FAILED_DAYS_SHOWN;
    if (show && state.seen && !targets.some((t) => t.id === "claude")) return [...targets, missingRow()];
    return targets.map((t) => {
      if (t.id !== "claude" || t.manual) return t;
      if (show) return t.current ? t : { ...t, available: true, ok: true };
      return t.available ? { ...t, available: false, auto: true } : t;
    });
  }

  return { tick, update, present };
}
