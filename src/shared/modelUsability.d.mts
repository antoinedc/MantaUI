import type { AccountState } from "./marginalCost.d.mts";

export const HEALTH_EXCLUDED: Record<string, string>;
export const ENDPOINT_HEALTH_EXCLUDED: Record<string, string>;

/** "Is this model usable RIGHT NOW?" — hard exclusions only (health
 *  registers + plan exhaustion for the candidate's own model). `resetsAt` is when
 *  an exhausted/rate-limited account recovers, when known. */
export function modelUsability(
  candidate: { providerID?: string; modelID?: string; id?: string },
  services?: { accounts?: Record<string, AccountState>; health?: Record<string, string>; healthUntil?: Record<string, number>; endpointHealth?: Record<string, string> },
  nowMs?: number,
): { model: string; usable: boolean; reason: string | null; resetsAt: number | null };
