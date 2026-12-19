export const STATES: readonly ["needs-you", "failed", "blocked", "on-track", "quiet"];
export function statusOf(c: { needs: number; failed: number; running: number; queued: number; waiting: number; limits: number; launchable: number }): {
  state: (typeof STATES)[number];
  rule: Array<{ state: (typeof STATES)[number]; matched: boolean; counts: Record<string, number> }>;
};
