// Query-plan checks for the work-modes reads and writes (spec §8 A9.1): a statement that scans a whole busy table blocks the main thread
// for every client, so a test lists every statement a part issues and asserts what SQLite says it will do. Parts reuse this helper.

const placeholders = (sql) => (sql.match(/\?/g) ?? []).length;

/**
 * The plan of one statement, one line per step (`SEARCH item_run USING INDEX item_run_item (item_id=?)`, `SCAN item_event`, …).
 * `db` is a `DatabaseSync` or anything with `all(sql, ...args)` (the request store's `trackerHandle()`).
 */
export function planOf(db, sql) {
  const nulls = Array(placeholders(sql)).fill(null);
  const rows = typeof db.all === "function" ? db.all(`EXPLAIN QUERY PLAN ${sql}`, ...nulls) : db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...nulls);
  return rows.map((r) => String(r.detail));
}

/**
 * The steps of a plan that read a whole table: `SCAN <table>` (with or without an index). `allowScan` names indexes whose every entry is
 * wanted on purpose because they hold only a handful of rows (a partial index of the live runs); a scan of one of those is not reported.
 */
export function wholeTableScans(plan, { allowScan = [] } = {}) {
  return plan.filter((step) => /^SCAN /.test(step) && !allowScan.some((index) => step.includes(`USING INDEX ${index}`) || step.includes(`USING COVERING INDEX ${index}`)));
}

/**
 * Problems found in the plans of `statements` (`{ name: sql }`): a whole-table scan of a table in `forbid`. An empty list means no
 * statement reads a whole table of those.
 */
export function planProblems(db, statements, { forbid = [], allowScan = [] } = {}) {
  const problems = [];
  for (const [name, sql] of Object.entries(statements)) {
    const plan = planOf(db, sql);
    for (const step of wholeTableScans(plan, { allowScan })) {
      const table = /^SCAN (\S+)/.exec(step)?.[1];
      if (forbid.includes(table)) problems.push(`${name}: ${step}`);
    }
  }
  return problems;
}
