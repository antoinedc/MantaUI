export interface UsageWindowState {
  kind?: string;
  pct?: number;
  startedAt?: number;
  resetsAt?: number;
  stale?: boolean;
  active?: boolean;
  scope?: { model?: string } | null;
}
export interface AccountState {
  kind: "subscription" | "credit";
  windows?: UsageWindowState[];
  balance?: number;
  overagePrice?: number;
  exhausted?: boolean;
}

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

export function applicableLiveWindows(account: AccountState | null | undefined, candidate: { modelID?: string; id?: string } | null | undefined): UsageWindowState[];
export function accountExhausted(account: AccountState | null | undefined, candidate: { modelID?: string; id?: string }): boolean;
export function accountsFromSnapshots(snapshots: unknown): Record<string, AccountState>;
export function healthFor(providerIDs: string[], providerHealthState: ((providerID: string) => string) | null | undefined): Record<string, string>;
export function endpointHealthFor(endpoints: unknown[], endpointHealthSnapshot: (() => Record<string, string>) | null | undefined): Record<string, string>;
