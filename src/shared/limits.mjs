// The limits the user sets in Settings → Servers, and what a value may be. Read by the server (which enforces it) and by the page
// (which says so before asking).

import { MIN_MAX_RUNNING_JOBS } from "./jobLimit.mjs";

export const LIMITS = Object.freeze({
  maxRunningJobs: { min: MIN_MAX_RUNNING_JOBS, max: 100, whole: true },
  // one of the user's own servers (`servers:setLimit` with its id); no share is set aside there, so 1 is allowed
  serverTasks: { min: 1, max: 100, whole: true },
  maxMachines: { min: 1, max: 100, whole: true },
  dailyUsd: { min: 1, max: 1000, whole: false },
});

/** → a sentence saying what may be entered, or null when `value` may be saved. */
export function limitError(key, value) {
  if (!Object.hasOwn(LIMITS, key)) return "This setting can’t be changed here.";
  const { min, max, whole } = LIMITS[key];
  const ok = typeof value === "number" && Number.isFinite(value) && value >= min && value <= max && (!whole || Number.isInteger(value));
  return ok ? null : `Enter ${whole ? "a whole number" : "an amount"} from ${min} to ${max}.`;
}
