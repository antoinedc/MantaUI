// The box updates Claude Code by itself (Manta runs it for Claude sign-in and renewal, and claims its
// version to Anthropic), so its update row stays out of the update bar: at most one attempt a day, only when
// a newer version exists, at low priority, never two at once and not during a server update. A binary the box
// can't upgrade (Homebrew) is left to the user, as before. After FAILED_DAYS_SHOWN failed days the ordinary
// update row shows again.

import { statePath } from "../shared/paths.mjs";
import { isUpdateAvailable } from "../shared/versionCompare.mjs";
import { acquirePidFile, claudeUpgradeLockPath, pidFileHeld, serverUpdatePidPath } from "./claudeUpgradeLock.mjs";
import { runUpgrade, upgradeCli } from "./cliUpdates.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

export const FAILED_DAYS_SHOWN = 3;
const ATTEMPT_EVERY_MS = 24 * 60 * 60 * 1000;
export const CLAUDE_AUTO_UPDATE_TICK_MS = 60 * 60 * 1000;

const lowPriorityUpgrade = (argv, opts) => runUpgrade(["nice", "-n", "19", ...argv], opts);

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
      const result = await upgradeCli("claude", { detect: detector.detect, run: lowPriorityUpgrade, ...upgradeDeps });
      await record(result.after);
      detector.invalidate?.();
      // A command that exits 0 and leaves the old version behind did not update anything.
      const updated = result.ok && !!result.after && (result.changed || !isUpdateAvailable(result.after, latest));
      return { result, updated };
    })().finally(() => {
      running = null;
      release();
    });
    return running;
  }

  /** The background check. Throws only when the box can't be probed or its state can't be written. */
  async function tick() {
    if (running) return;
    const claude = (await detector.detect()).find((t) => t.id === "claude");
    if (!claude?.ok) return;
    if (!claude.available) {
      if (state.failedDays && !claude.manual) await save({ failedDays: 0 });
      return;
    }
    if (now() - state.lastAttemptAt < ATTEMPT_EVERY_MS || running) return;
    const { release } = claim();
    if (!release) return; // try again next hour: today's attempt is not used up
    try {
      await save({ lastAttemptAt: now() });
    } catch (e) {
      release();
      throw e;
    }
    const { result, updated } = await start(release, claude.latest);
    if (!updated) warn(`[claude-auto-update] not updated: ${result.error ?? `still ${result.after}`}`);
    await save({ failedDays: updated ? 0 : state.failedDays + 1 });
  }

  /** A press on the Claude Code update row. Joins the background run when one is going. */
  async function update() {
    if (running) return (await running).result;
    const { release, busy } = claim();
    if (!release) return { ok: false, error: busy };
    const { result, updated } = await start(release, (await detector.detect()).find((t) => t.id === "claude")?.latest);
    if (updated) await save({ failedDays: 0 });
    return result;
  }

  /** The detector's targets as clients see them: no update to press while the box handles it. */
  function present(targets) {
    return targets.map((t) =>
      t.id === "claude" && t.available && state.failedDays < FAILED_DAYS_SHOWN ? { ...t, available: false, auto: true } : t,
    );
  }

  return { tick, update, present };
}
