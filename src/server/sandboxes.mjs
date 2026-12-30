// The sandbox providers as Settings → Servers reads them (`servers:list`'s `sandboxes`; types: `src/shared/servers.ts`). Counts,
// codes and task titles only: never a sentence, a key, a sandbox's id or an error's text. It never throws and never waits long for
// the coordinator: the servers' list must not depend on it.
import { readFileSync } from "node:fs";
import { DEFAULT_SIZE } from "../coordinator/machines/images.mjs";
import { sizesOf } from "../coordinator/machines/freestyle.mjs";
import { isUp } from "../coordinator/machines/machines.mjs";
import { listed } from "../coordinator/machines/rescue.mjs";
import { hourlyUsd, spentOn } from "../coordinator/machines/spend.mjs";
import { openState } from "../coordinator/machines/state.mjs";
import { usageNow } from "../coordinator/machines/usage.mjs";
import { OWN_ACCOUNT } from "../coordinator/runs/settings.mjs";
import { within } from "../coordinator/runs/remoteJobs.mjs";
import { FREESTYLE_SECRET } from "./ownFreestyleKey.mjs";

const ID = "freestyle";
const WAIT_MS = 3000;
const SHOWN = 5;
const BLOCKED = { "no-key": "off", switching: "switching", refused: "key_refused" };

const hasKey = (file) => {
  try {
    return readFileSync(file, "utf8").trim() !== "";
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
};

/** A sandbox started now gets the size of the image built last, or without one the default size. */
function sizeNow(data) {
  const [newest] = Object.values(data?.snapshots ?? {}).flatMap((s) => s.current ?? []).sort((a, b) => b.at - a.at);
  const size = newest ?? sizesOf(DEFAULT_SIZE);
  return { cores: size.cpu, memoryGb: size.memoryGiB, hourUsd: hourlyUsd(size) };
}

/**
 * `settings()`: the machines' settings in force, or null. `keyCopy`: Manta's copy of the saved key. `stateFile`: the machines'.
 * `live()`: the coordinator's `capacity()`. `taskOf(runKey)` → `{ title, project, paused }`. `limits()`: whether the user can set the two
 * limits (`freestyleLimits.mjs`'s `state()`).
 */
export async function readFreestyleSandbox({ settings, settingsFileThere, keyCopy, publicUrl, stateFile, live, taskOf, limits = () => undefined, now = Date.now, waitMs = WAIT_MS, log = (line) => console.warn(`[servers] ${line}`) }) {
  const entry = {
    id: ID, name: "Freestyle", secret: FREESTYLE_SECRET, state: "unknown",
    running: 0, maxRunning: OWN_ACCOUNT.maxMachines, todayUsd: 0, dailyUsd: OWN_ACCOUNT.dailyUsd,
    each: sizeNow(null), usage: null, unsaved: { count: 0, first: [] },
  };
  try {
    const s = settings();
    entry.maxRunning = s?.maxMachines ?? entry.maxRunning;
    entry.dailyUsd = s?.dailyUsd ?? entry.dailyUsd;
    const editable = limits();
    if (editable) entry.limits = editable;

    let data = null;
    try {
      data = openState(stateFile).data;
      const at = now();
      entry.each = sizeNow(data);
      entry.usage = usageNow(data, ID, at);
      entry.running = Object.values(data.machines).filter(isUp).length;
      entry.todayUsd = spentOn(data.days, [...Object.values(data.machines), ...Object.values(data.builds)].map((r) => r.billing).filter(Boolean), at);
      // listed only once Manta couldn't save it by itself (`rescue.mjs`), and only of an ended task
      const kept = Object.entries(data.machines)
        .filter(([, r]) => r.state === "paused" && r.keep && r.deleteAt > at && listed(r, at))
        .sort(([, a], [, b]) => a.deleteAt - b.deleteAt);
      const tasks = await Promise.all(
        kept.map(async ([runKey, r]) => {
          const task = await taskOf(runKey).catch((e) => void log(`a task's name can't be read: ${e?.message ?? e}`));
          return task?.paused ? null : { title: task?.title ?? "a task", project: task?.project ?? "", deleteAt: r.deleteAt };
        }),
      );
      const unsaved = tasks.filter(Boolean);
      entry.unsaved.count = unsaved.length;
      entry.unsaved.first = unsaved.slice(0, SHOWN);
    } catch (e) {
      log(`the sandboxes' records can't be read: ${e?.message ?? e}`);
    }

    if (s?.enabled !== true) return { ...entry, state: "off", ...(settingsFileThere() ? { why: "settings" } : {}) };
    if (!hasKey(s.keyFile ?? keyCopy)) return { ...entry, state: "off" };
    if (!publicUrl()) return { ...entry, state: "no_address" };
    let facts;
    try {
      facts = await within(live(), waitMs);
    } catch (e) {
      log(`the coordinator can't say what the sandboxes are doing: ${e?.message ?? e}`);
      return entry;
    }
    const as = (state, more) => ({ ...entry, state, ...more });
    if (BLOCKED[facts.blocked]) return as(BLOCKED[facts.blocked], facts.blocked === "refused" && s.keyFile ? { keyFile: true } : {});
    const since = data?.silent?.[ID];
    if (since !== undefined) return as("unreachable", { since });
    if (facts.blocked === "full") return as("account_full", { until: facts.until });
    if (entry.running >= entry.maxRunning) return as("full");
    // the same sum as placement: what running sandboxes could still cost, plus the next one
    if (!(facts.spentUsd < entry.dailyUsd)) return as("daily_limit");
    return as("ready");
  } catch (e) {
    log(`what the sandboxes are doing can't be read: ${e?.message ?? e}`);
    return { ...entry, state: "unknown", usage: null };
  }
}
