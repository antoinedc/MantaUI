// ledgerLatestCache.mjs — the compaction poller's view of "the newest ledger row of each candidate session", remembered for a few minutes.
//
// The poller wakes every minute and asks about every chat window the box has. A session it would compact has been idle for far longer
// than this cache lives (COMPACT_IDLE_MS), so a row a few minutes old decides exactly what a fresh one would — and a session that is
// busy again is caught by the busy check, not by this row. Each minute therefore reads only the sessions NOT asked about recently
// (all of them at the first tick and then once per TTL), never the whole set per tick. A session the ledger has no row for is
// remembered too (as `null`): asking again would not change the answer sooner.

/**
 * @param {{ ttlMs?: number, now?: () => number, fetchRows: (ids: string[], ctx?: any) => Promise<Map<string, object>> }} deps
 *   fetchRows — the real read (the db worker), given the `ctx` of the `get` call (the db handle); a failure propagates and nothing is
 *   remembered for that call.
 */
export function createLedgerLatestCache({ ttlMs = 5 * 60_000, now = Date.now, fetchRows } = {}) {
  if (typeof fetchRows !== "function") throw new TypeError("createLedgerLatestCache needs fetchRows");
  const entries = new Map(); // session id -> { at, row | null }
  return {
    /** Map<session id, row> for the ids that have a row; asks `fetchRows` only for ids with no entry or an expired one. */
    async get(ids, ctx) {
      const t = now();
      const want = [...new Set(ids)];
      const stale = want.filter((id) => {
        const e = entries.get(id);
        return !e || t - e.at >= ttlMs;
      });
      if (stale.length > 0) {
        const fetched = await fetchRows(stale, ctx);
        for (const id of stale) entries.set(id, { at: t, row: fetched.get(id) ?? null });
      }
      // sessions no longer asked about are forgotten, so the cache is never bigger than the candidate set
      const keep = new Set(want);
      for (const id of entries.keys()) if (!keep.has(id)) entries.delete(id);
      const out = new Map();
      for (const id of want) {
        const row = entries.get(id)?.row;
        if (row) out.set(id, row);
      }
      return out;
    },
  };
}
