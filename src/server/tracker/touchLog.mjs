// Which projects a write touched, found by the database itself (work-modes spec §9.3: "the writers name the projects they touched").
//
// The tracker has about forty places that write, and a pass (the dispatcher, the settle pass, the sweep) writes through helpers that don't know a project.
// Naming the project at each site would leave a missed one serving a stale status for ever, so the connection records it instead: TEMP triggers on the tables
// the work-modes reads depend on (items, their events, labels and links, the dispatch rows, the waits and the plan limits) put the project of every row that really
// changed into a TEMP table, and the change hook takes that list after the write. A pass that changed nothing leaves the list empty, so it announces nothing.
//
// Only columns the reads show count: a pass that re-saves a row with the same state, kind or reason touches nothing. TEMP objects belong to the connection
// and die with it, so a connection that was replaced is noticed (the table is gone) and answered conservatively: "unknown", which the hook reads as every project.

const OF_ITEM = (ref) => `COALESCE((SELECT project_slug FROM main.item WHERE id=${ref}),'')`;
const OF_DISPATCH = (ref) => `COALESCE((SELECT i.project_slug FROM main.dispatch d JOIN main.item i ON i.id=d.item_id WHERE d.id=${ref}),'')`;
const put = (expr) => `INSERT INTO work_touch(project) VALUES (${expr});`;

/** [name, event, table, WHEN (or null), project expression] */
const TRIGGERS = [
  ["item_i", "INSERT", "item", null, "COALESCE(NEW.project_slug,'')"],
  ["item_u", "UPDATE", "item", "OLD.state_category IS NOT NEW.state_category OR OLD.held IS NOT NEW.held OR OLD.priority IS NOT NEW.priority OR OLD.title IS NOT NEW.title OR OLD.not_before IS NOT NEW.not_before OR OLD.project_slug IS NOT NEW.project_slug OR OLD.merged_into IS NOT NEW.merged_into OR OLD.owner IS NOT NEW.owner", "COALESCE(NEW.project_slug,'')"],
  ["item_d", "DELETE", "item", null, "COALESCE(OLD.project_slug,'')"],
  ["event_i", "INSERT", "item_event", null, OF_ITEM("NEW.item_id")],
  ["label_i", "INSERT", "item_label", null, OF_ITEM("NEW.item_id")],
  ["label_u", "UPDATE", "item_label", "OLD.removed_at IS NOT NEW.removed_at", OF_ITEM("NEW.item_id")],
  ["link_i", "INSERT", "item_link", null, OF_ITEM("NEW.item_id")],
  ["link_d", "DELETE", "item_link", null, OF_ITEM("OLD.item_id")],
  ["dispatch_i", "INSERT", "dispatch", null, OF_ITEM("NEW.item_id")],
  ["dispatch_u", "UPDATE", "dispatch", "OLD.state IS NOT NEW.state OR OLD.handler IS NOT NEW.handler OR OLD.item_id IS NOT NEW.item_id OR OLD.job_id IS NOT NEW.job_id", OF_ITEM("NEW.item_id")],
  ["dispatch_d", "DELETE", "dispatch", null, OF_ITEM("OLD.item_id")],
  ["wait_i", "INSERT", "tracker_wait", null, OF_DISPATCH("NEW.dispatch_id")],
  ["wait_u", "UPDATE", "tracker_wait", "OLD.kind IS NOT NEW.kind OR OLD.reason IS NOT NEW.reason", OF_DISPATCH("NEW.dispatch_id")],
  ["wait_d", "DELETE", "tracker_wait", null, OF_DISPATCH("OLD.dispatch_id")],
  // the project feed (W4) shows runs and requests too: a run's start, end and model, and a request made
  ["run_i", "INSERT", "item_run", null, "COALESCE(NEW.project_slug,'')"],
  ["run_u", "UPDATE", "item_run", "OLD.status IS NOT NEW.status OR OLD.model IS NOT NEW.model OR OLD.started_at IS NOT NEW.started_at OR OLD.ended_at IS NOT NEW.ended_at OR OLD.item_id IS NOT NEW.item_id OR OLD.session_id IS NOT NEW.session_id", "COALESCE(NEW.project_slug,'')"],
  ["request_i", "INSERT", "request", null, "COALESCE(NEW.project_slug,'')"],
  ["limit_i", "INSERT", "tracker_limit", null, "COALESCE(NEW.project_slug,'')"],
  ["limit_u", "UPDATE", "tracker_limit", "OLD.resets_at IS NOT NEW.resets_at OR OLD.provider IS NOT NEW.provider OR OLD.provider_label IS NOT NEW.provider_label OR OLD.project_slug IS NOT NEW.project_slug", "COALESCE(NEW.project_slug,'')"],
  ["limit_d", "DELETE", "tracker_limit", null, "COALESCE(OLD.project_slug,'')"],
];

export const TOUCH_TABLES = Object.freeze([...new Set(TRIGGERS.map((t) => t[2]))]);

const SETUP = [
  "CREATE TEMP TABLE IF NOT EXISTS work_touch (project TEXT NOT NULL)",
  ...TRIGGERS.map(([name, event, table, when, project]) => `CREATE TEMP TRIGGER IF NOT EXISTS work_touch_${name} AFTER ${event} ON main.${table} ${when ? `WHEN ${when}` : ""} BEGIN ${put(project)} END`),
];

/**
 * @param {{ get: Function, all: Function, run: Function }} h the request store's `trackerHandle()` (one connection)
 * @returns {{ take: () => { projects: string[], unknown: boolean } }}
 *   `take()` empties the log and returns the projects of the rows that changed since the last call (`""`, an item of no project, is left out);
 *   `unknown: true` when the log didn't exist (a new connection): the caller must treat every project as changed.
 */
export function createTouchLog(h) {
  const present = () => h.get("SELECT 1 AS x FROM sqlite_temp_master WHERE type='table' AND name='work_touch'") != null;
  const install = () => { for (const sql of SETUP) h.run(sql); };
  if (!present()) install();
  return {
    take() {
      if (!present()) { install(); return { projects: [], unknown: true }; }
      const rows = h.all("SELECT DISTINCT project FROM work_touch");
      if (rows.length) h.run("DELETE FROM work_touch");
      return { projects: rows.map((r) => r.project).filter(Boolean), unknown: false, any: rows.length > 0 };
    },
  };
}
