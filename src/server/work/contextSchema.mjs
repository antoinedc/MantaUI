// The context-text table (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §2.8, §5): one row per artifact or question, written once
// by the context engine (contextText.mjs). Additive and idempotent like artifactSchema.mjs: `CREATE ... IF NOT EXISTS`, run on every open.
//
// Beyond the spec's columns, two small additions the engine needs (both nullable, so the table is still the spec's table to a reader of it):
//  - `item_id`: the item whose events the text was written from; the staleness check reads `item_event_item (item_id, seq)` with it.
//  - `settled_at`: the question was answered / the artifact seen or dismissed. A settled row is never shown, never rewritten, pruned after 30 days.
// `context_due` is partial (unsettled rows only): the pass reads `state` + `next_at` and nothing else, so it never walks the settled history.

export const CONTEXT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS context_text (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  text TEXT,
  sources TEXT NOT NULL DEFAULT '[]',
  from_seq INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
  written_at INTEGER, model TEXT, tokens_in INTEGER, tokens_out INTEGER,
  item_id TEXT, settled_at INTEGER);
CREATE INDEX IF NOT EXISTS context_due ON context_text(state, next_at) WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS context_settled ON context_text(settled_at) WHERE settled_at IS NOT NULL;
`;

/** Create the context table and its indexes on an open `DatabaseSync`. */
export function ensureContextSchema(d) {
  d.exec(CONTEXT_SCHEMA_SQL);
}
