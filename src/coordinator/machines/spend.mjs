// What task machines cost: machine-hours x size x price, per UTC day. Pure; the ledger lives in the machines' state file.
// A "run" is one stretch of a machine running: { cpu, memoryGiB, since, maxRunSeconds }. Freestyle pauses it at its cap by
// itself, so it never counts past that, even when this server was down the whole time. A paused machine is billed for its disk
// and saved memory: a run with no vCPU or memory, only `storageGiB` (whether the saved memory is billed isn't documented: counted).

/** Freestyle list prices, read on freestyle.sh/docs/vms/pricing-and-limits. */
export const PRICES = Object.freeze({ read: "2026-12-23", vcpuHour: 0.04032, gibHour: 0.0129, storageGibHour: 0.000086 });

export const hourlyUsd = ({ cpu, memoryGiB, storageGiB = 0 }) => cpu * PRICES.vcpuHour + memoryGiB * PRICES.gibHour + storageGiB * PRICES.storageGibHour;

export const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const nextDay = (t) => Date.parse(`${dayOf(t)}T00:00:00Z`) + 86400000;
const endOf = (run, now) => Math.min(now, run.since + run.maxRunSeconds * 1000);
const cost = (run, ms) => (hourlyUsd(run) * Math.max(0, ms)) / 3600000;

export const accrued = (run, now) => cost(run, endOf(run, now) - run.since);

/** Add a finished run to the per-day ledger, and forget days older than a week. */
export function book(days, run, now) {
  const end = endOf(run, now);
  for (let t = run.since; t < end; t = Math.min(end, nextDay(t))) days[dayOf(t)] = (days[dayOf(t)] ?? 0) + cost(run, Math.min(end, nextDay(t)) - t);
  for (const day of Object.keys(days)) if (day < dayOf(now - 7 * 86400000)) delete days[day];
}

/** Today's bill so far: closed runs plus what the open ones have cost since midnight. */
export function spentOn(days, open, now) {
  const midnight = Date.parse(`${dayOf(now)}T00:00:00Z`);
  return open.reduce((sum, r) => sum + cost(r, endOf(r, now) - Math.max(r.since, midnight)), days[dayOf(now)] ?? 0);
}

/**
 * The most today can still come to if every open machine runs to its cap. The limit is checked against this, so it holds with the
 * server down. A `daily` run (storage, kept for days) counts up to midnight only: tomorrow's part is tomorrow's bill.
 */
export function worstCase(days, open, now) {
  return open.reduce((sum, r) => {
    const cap = r.since + r.maxRunSeconds * 1000;
    return sum + cost(r, (r.daily ? Math.min(cap, nextDay(now)) : cap) - Math.max(r.since, endOf(r, now)));
  }, spentOn(days, open, now));
}
