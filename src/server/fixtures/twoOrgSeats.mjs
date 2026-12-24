// Four seats of two account organisations, and a real seat assigner over them with its own in-memory "disk".
import { createSeatAssigner } from "../seatAssignment.mjs";

/** Seats 1–2 belong to org-a, seats 3–4 to org-b. */
export const seat = (n) => ({
  seatId: `seat-${n}`,
  accountId: n < 3 ? "acct-a" : "acct-b",
  orgId: n < 3 ? "org-a" : "org-b",
  live: false,
  usable: true,
  file: `/d/${n}/credentials.json`,
  credential: {},
});

/**
 * @param {{ seats: object, pct: Record<string, number>, t: number, disk: string|null }} b read on every call, so a test changes it in place;
 *   `pct` is each seat's 5h load, for both providers
 */
export function assignerOver(b) {
  return createSeatAssigner({
    accounts: { seatStates: async () => structuredClone(b.seats) },
    listSeatSnapshots: () => ["claude", "codex"].flatMap((provider) => Object.entries(b.pct).map(([seatId, pct]) => ({ provider, seatId, windows: [{ kind: "session", pct }] }))),
    refreshSeatCredentials: async () => ({ ok: true }),
    load: () => (b.disk ? JSON.parse(b.disk) : null),
    save: async (d) => void (b.disk = JSON.stringify(d)),
    now: () => b.t,
    notePluginSeen: () => {},
    attribution: { record() {} },
    log: { warn() {}, log() {} },
  });
}
