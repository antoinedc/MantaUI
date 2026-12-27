// What a provider was used for, per UTC day: cost (`usd`) and agent hours (`hours`), for the Servers page. Pure. The ledger is
// `data.usage[<providerId>] = { from, days }` in the machines' state file, apart from `data.days`, which the daily limit reads: it
// stays when the account changes (`state.switchTo` swaps the other parts). An open run is in no day until it is closed; `usageNow`
// adds it on the way out.
import { dayOf, hourlyUsd } from "./spend.mjs";

export const USAGE_DAYS = 30;
const DAY = 86_400_000;
const HOUR = 3_600_000;

const firstKept = (now) => dayOf(now - (USAGE_DAYS - 1) * DAY);

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** The provider's ledger; undefined without one, null when it is damaged: then nothing reads or writes it. */
export function ledgerOf(data, id) {
  if (data.usage === undefined) return undefined;
  if (!isRecord(data.usage)) return null;
  const ledger = data.usage[id];
  if (ledger === undefined) return undefined;
  const sound = isRecord(ledger) && Number.isFinite(ledger.from) && isRecord(ledger.days) && Object.values(ledger.days).every((d) => Number.isFinite(d?.usd) && Number.isFinite(d?.hours));
  return sound ? ledger : null;
}

/** `add(day, ms)` for each UTC day from `from` to `to`. */
function byDay(from, to, add) {
  for (let t = from; t < to; ) {
    const end = Math.min(to, Date.parse(`${dayOf(t)}T00:00:00Z`) + DAY);
    add(dayOf(t), end - t);
    t = end;
  }
}

/** Books `[from, to]` into the ledger, not before it began, and forgets the days past the 30th. */
function add(ledger, from, to, now, field, perHour) {
  byDay(Math.max(from, ledger.from), to, (day, ms) => {
    ledger.days[day] ??= { usd: 0, hours: 0 };
    ledger.days[day][field] += (perHour * ms) / HOUR;
  });
  for (const day of Object.keys(ledger.days)) if (day < firstKept(now)) delete ledger.days[day];
}

/** Without a ledger (a user's own server, or a damaged one) both do nothing. */
export function addCost(ledger, run, now) {
  if (ledger) add(ledger, run.since, Math.min(now, run.since + run.maxRunSeconds * 1000), now, "usd", hourlyUsd(run));
}
export function addHours(ledger, since, end, now) {
  if (ledger) add(ledger, since, end, now, "hours", 1);
}

/** Where the hours of a task on `rec`'s machine end as of `now`: not past the machine's time limit. */
export const workEnd = (rec, now) => Math.min(now, rec.billing.since + rec.billing.maxRunSeconds * 1000);

/** The provider's ledger, begun now if there is none; a machine already at work counts from now. → whether it was begun. */
export function beginUsage(data, id, now) {
  if (ledgerOf(data, id) !== undefined) return false;
  data.usage ??= {};
  data.usage[id] = { from: now, days: {} };
  for (const rec of Object.values(data.machines)) if (rec.state === "running") rec.agentSince = now;
  return true;
}

/** The ledger as of now, open runs included → `{ from, days: [{ day, usd, hours }] }`, oldest first; null when it can't be read. Changes nothing. */
export function usageNow(data, id, now) {
  const ledger = ledgerOf(data, id);
  if (ledger === null) return null;
  if (!ledger) return { from: now, days: [] };
  const copy = structuredClone(ledger);
  for (const rec of [...Object.values(data.machines), ...Object.values(data.builds)]) {
    if (rec.billing) addCost(copy, rec.billing, now);
    if (rec.agentSince !== undefined) addHours(copy, rec.agentSince, workEnd(rec, now), now);
  }
  const first = firstKept(now);
  return {
    from: copy.from,
    days: Object.entries(copy.days)
      .filter(([day]) => day >= first)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([day, d]) => ({ day, usd: d.usd, hours: d.hours })),
  };
}
