// How many tasks this box runs at once: 10, or `maxRunningJobs` in the box's config.json. Read by the server (the engine enforces it) and
// by the app (its Delegate button says when the box is full).
import { offBox } from "./jobPlace.mjs";

export const DEFAULT_MAX_RUNNING_JOBS = 10;
/** Below 3 the tracker's share (the limit minus 2) would be nothing. */
export const MIN_MAX_RUNNING_JOBS = 3;

/** → `{ limit, invalid }`. Absent is the default; anything but a whole number of at least 3 is the default too, and `invalid`. */
export function resolveMaxRunningJobs(value) {
  if (value === undefined) return { limit: DEFAULT_MAX_RUNNING_JOBS, invalid: false };
  const ok = Number.isInteger(value) && value >= MIN_MAX_RUNNING_JOBS;
  return { limit: ok ? value : DEFAULT_MAX_RUNNING_JOBS, invalid: !ok };
}

/** Does this job use one of the box's slots? A task on another computer, one only watched, and one waiting for a machine don't. */
export function takesBoxSlot(job) {
  return job?.status === "running" && job.origin !== "observed" && !offBox(job) && !job.noSlot;
}
