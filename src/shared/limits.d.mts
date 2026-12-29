export type LimitKey = "maxRunningJobs" | "serverTasks" | "maxMachines" | "dailyUsd";
export const LIMITS: Readonly<Record<LimitKey, { min: number; max: number; whole: boolean }>>;
export function limitError(key: string, value: unknown): string | null;
