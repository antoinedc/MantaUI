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

const SQL_WORDS = new Set(["WHERE", "ON", "LEFT", "INNER", "CROSS", "JOIN", "GROUP", "ORDER", "LIMIT", "USING", "UNION", "SET", "AND", "OR", "INDEXED", "NOT"]);

/** The names `table` goes by in `sql`: its own and each alias (`FROM item_event e`, `JOIN item_event AS e`). */
function namesOf(sql, table) {
  const names = new Set();
  for (const m of sql.matchAll(new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\b(?:\\s+(?:AS\\s+)?(\\w+))?`, "gi"))) {
    if (m[1] && !SQL_WORDS.has(m[1].toUpperCase())) names.add(m[1]); else names.add(table);
  }
  return names;
}

/**
 * Lookups by one parent key that ignore the key's index. A table that holds every child of a parent (`item_event`, by `item_id`) is read per parent by many
 * statements; one that the planner answers from another index (`item_event_kind`) walks every row of that index for each parent: quadratic in the history, on
 * the main thread. For each statement that filters `table` by `column=` this reports every step that reads the table through an index, or a whole scan, whose
 * constraints do not start with `column=`. It goes by the table and the column, so a statement added later is held to it with no exception listed.
 * `db` is as for `planOf`; `statements` is `{ name: sql }`.
 */
export function unkeyedLookups(db, statements, { table, column }) {
  const problems = [];
  for (const [name, sql] of Object.entries(statements)) {
    const names = namesOf(sql, table);
    const filtered = (alias) => new RegExp(alias === table ? `(?<![\\w.])${column}\\s*=` : `\\b${alias}\\.${column}\\s*=`, "i").test(sql);
    for (const step of planOf(db, sql)) {
      const m = /^(?:SEARCH|SCAN) (\S+)(?: EXISTS)?(?: USING (?:COVERING )?INDEX \S+(?: \((.*)\))?)?$/.exec(step); // (a rowid lookup, `USING INTEGER PRIMARY KEY`, is not one of these)
      if (!m || !names.has(m[1]) || !filtered(m[1])) continue;
      if (!new RegExp(`^${column}=`).test(m[2] ?? "")) problems.push(`${name}: ${step}`);
    }
  }
  return problems;
}
