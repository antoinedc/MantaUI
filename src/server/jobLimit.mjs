// The box's own task limit: `maxRunningJobs` in its config.json, set in Settings → Servers or by hand. The ONE place it is read, and read at each question, so a
// change applies without a restart. What a valid value is: shared/jobLimit.mjs.
import { readFileSync } from "node:fs";
import { statePath } from "../shared/paths.mjs";
import { DEFAULT_MAX_RUNNING_JOBS, resolveMaxRunningJobs } from "../shared/jobLimit.mjs";

const CONFIG_PATH = statePath("config.json");
let seen; // the file's text the answers below are from
let limit = DEFAULT_MAX_RUNNING_JOBS;
let raw; // the value as written, undefined when the file has none

function refresh(log) {
  let text = "{}";
  try {
    text = readFileSync(CONFIG_PATH, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") return void log(`[jobs] config.json can't be read (${e.code}): the box still runs ${limit} tasks at once`);
  }
  if (text === seen) return;
  seen = text;
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    // (caught half way through an edit, or broken: the last good value stands)
    return void log(`[jobs] config.json is not valid JSON: the box still runs ${limit} tasks at once`);
  }
  const before = raw;
  raw = config?.maxRunningJobs;
  const next = resolveMaxRunningJobs(raw);
  limit = next.limit;
  if (next.invalid && JSON.stringify(raw) !== JSON.stringify(before)) {
    log(`[jobs] config.json maxRunningJobs ${JSON.stringify(raw)} is not a whole number of at least 3: the box runs ${limit} tasks at once`);
  }
}

/** How many tasks this box runs at once. */
export function maxRunningJobs(log = console.warn) {
  refresh(log);
  return limit;
}

/** The tracker's share: two places always stay for work a person asks for. */
export const trackerMaxRunning = () => maxRunningJobs() - 2;

/** `config` with the file's own `maxRunningJobs`: a hand edit is neither hidden by a cached copy nor written over by one. */
export function withHandSetLimit(config, log = console.warn) {
  refresh(log);
  if (raw === undefined) delete config.maxRunningJobs;
  else config.maxRunningJobs = raw;
  return config;
}
