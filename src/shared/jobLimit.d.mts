export const DEFAULT_MAX_RUNNING_JOBS: number;
export const MIN_MAX_RUNNING_JOBS: number;
export function resolveMaxRunningJobs(value: unknown): { limit: number; invalid: boolean };
export function takesBoxSlot(job: unknown): boolean;
