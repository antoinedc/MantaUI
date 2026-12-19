// "Last looked": when the person last had a project's Overview open (spec §3.3). Stored on the box, so the desktop and the phone agree.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const SQL = Object.freeze({
  markOf: "SELECT last_looked_at FROM project_mark WHERE project_slug=?",
  marks: "SELECT project_slug, last_looked_at FROM project_mark LIMIT 1000",
  // monotonic in one statement: an earlier time changes nothing
  raise: "INSERT INTO project_mark(project_slug,last_looked_at,updated_at) VALUES (?,?,?) ON CONFLICT(project_slug) DO UPDATE SET last_looked_at=excluded.last_looked_at, updated_at=excluded.updated_at WHERE excluded.last_looked_at>project_mark.last_looked_at",
  seedOne: "INSERT OR IGNORE INTO project_mark(project_slug,last_looked_at,updated_at) VALUES (?,?,?)",
  metaOf: "SELECT value FROM work_meta WHERE key=?",
  setMeta: "INSERT OR REPLACE INTO work_meta(key,value,at) VALUES (?,?,?)",
});
/** The topics store's read (boot, once): one row per project chat. */
export const TOPICS_SQL = "SELECT project_slug, last_seen_at FROM project_thread WHERE project_slug IS NOT NULL AND last_seen_at IS NOT NULL";

export const SEED_MARKER = "project_mark_seed";
/** A "last looked" time more than this far ahead of the box's clock is not believed. */
export const FUTURE_SLACK_MS = 60_000;

/**
 * Raises a project's mark to `at`. An earlier time, or one more than 60 s ahead of the box's clock, changes nothing. Returns the mark (null when there is none).
 * `{ moved }` says whether this call raised it.
 */
export function raiseMark(handle, { project, at, now }) {
  const before = handle.get(SQL.markOf, project)?.last_looked_at ?? null;
  if (at > now + FUTURE_SLACK_MS) return { lastLookedAt: before, moved: false };
  handle.run(SQL.raise, project, at, now);
  const after = handle.get(SQL.markOf, project)?.last_looked_at ?? null;
  return { lastLookedAt: after, moved: after !== before };
}

/**
 * Once (marker `work_meta.project_mark_seed`): each project starts from what the topics store last recorded for its chat (`project_thread.last_seen_at`),
 * read-only. A project with no such row starts at null. An existing mark is never overwritten. A topics store that isn't there, or has no such table, has nothing to
 * carry over (the marker is still set); one that exists and can't be read throws, with no marker, so the next boot tries again.
 */
export function seedProjectMarks({ handle, topicsPath, now = Date.now }) {
  if (handle.get(SQL.metaOf, SEED_MARKER)) return { seeded: 0, already: true };
  let rows = [];
  if (existsSync(topicsPath)) {
    const db = new DatabaseSync(topicsPath, { readOnly: true });
    try {
      try { rows = db.prepare(TOPICS_SQL).all(); } catch (e) { if (!/no such table/i.test(String(e?.message))) throw e; }
    } finally { db.close(); }
  }
  const at = now();
  let seeded = 0;
  handle.tx(() => {
    for (const r of rows) if (Number.isFinite(Number(r.last_seen_at)) && Number(r.last_seen_at) > 0) seeded += Number(handle.run(SQL.seedOne, r.project_slug, Number(r.last_seen_at), at).changes);
    handle.run(SQL.setMeta, SEED_MARKER, String(at), at);
  });
  return { seeded, already: false };
}
