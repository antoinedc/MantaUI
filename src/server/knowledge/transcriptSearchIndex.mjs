// transcriptSearchIndex.mjs — the Manta-owned SQLite FTS5 search index over
// opencode's read-only source: the engine behind the knowledge transcript search
// (transcriptIndex.mjs runs it on worker threads). Safe index lifecycle + bounded
// refresh + FIRST-PAGE search only, as a factory module API (a `cursor` argument
// is explicitly rejected).
//
// Invariants:
//   • READ-ONLY SOURCE. Evidence is read through the shared `opencodeDb.mjs`
//     handle; the index never writes to the source.
//   • ONE OWNED CONNECTION. Each instance owns exactly ONE SQLite connection
//     to its index file, reused across every operation, with an explicit
//     `close()` (ops after close fail `index_closed`). The connection
//     factory is injectable (tests count opens/closes).
//   • DISPOSABLE, NEVER DESTRUCTIVE. The index lives at
//     `statePath("knowledge", "search-index.sqlite")` by default (injectable path)
//     so the `MANTA_STATE_HOME` sandbox covers it. Open failures classify as
//     retryable `index_busy` or explicit `index_corrupt` (quick_check /
//     foreign schema version) and the file is RETAINED — this module never
//     unlinks or rewrites it; recovery is a deliberate later step.
//   • BOUNDED CYCLIC REFRESH (eventual, not a snapshot). NO watermark CDC:
//     each `sync()` with history re-reads one bounded batch per stream (sessions,
//     messages, parts) at a cycling position persisted in the index, so
//     EVERY source row — including content edited without moving
//     `time_updated` and late rows with old timestamps — is re-read every
//     cycle and re-indexed when changed (parts hash-gated, mirrors plain
//     upserts). `coverage.eventual` says so; index absence is NOT
//     authoritative absence (P1a direct reads remain the fallback).
//     DELETION verification uses the same rotating per-table keyset (rowid)
//     cursor, so every indexed row — not just the first N — is existence-
//     checked once per cycle; absence is eventual within documented cycles.
//   • OWNERSHIP BEFORE ANY WRITE. The canonical index path (realpath,
//     symlinks resolved) must differ from the source DB, and an EXISTING
//     file at the path is validated READ-ONLY first: no Manta marker
//     (`PRAGMA application_id` + schema_version) → `unowned_index`, the
//     foreign/source database preserved byte- and row-identical. Only a
//     fresh file (or a file carrying our marker) is initialized, markers
//     written atomically inside one transaction.
//   • SINGLEFLIGHT INITIALIZATION. Concurrent operations share ONE opening
//     promise (exactly one handle); `close()` during a pending open settles
//     it by closing the handle exactly once and every in-flight operation
//     reports `index_closed` instead of a late success.
//   • INCOMPLETENESS IS METADATA, NEVER SILENT. Extraction bounds and byte
//     caps persist per document (`indexed_parts.incomplete`/`.truncated`);
//     `search`/`status`/`sync` report the index-wide `incompleteParts`
//     coverage even when a query has zero hits. Numeric counters are always
//     initialized (a zero-change batch reports 0s, never undefined/NaN).
//   • EVIDENCE, BOUNDED AND HONEST. Extraction walks the part JSON with
//     explicit scalar/node/depth bounds and REPORTS every omission (incl.
//     depth caps) instead of silently dropping the 33rd scalar. Eligible
//     classes mirror the P1a-reviewed contract (boxReadContext
//     `partCandidates`): text parts contribute `$.text` only
//     (synthetic/ignored excluded); tool parts contribute tool name /
//     `state.input` / `state.output` scalars. Reasoning and metadata are
//     never evidence. Byte caps (per-field, per-part) are UTF-8-safe.
//   • PROVENANCE FROM THE AUTHORITATIVE REGISTRY. Internal-ephemeral
//     exclusion is resolved at BOTH sync and search time from the injected
//     `provenanceFilter` (default: the established `internalSessions`
//     registry — session IDs, never titles), independent of mirror
//     progress: a part indexed before its session mirror row exists is
//     still excluded. An inaccessible registry fails the operation CLOSED
//     (`provenance_unavailable`; no partial answers). Recorded values are
//     `internal` / `unclassified` only — never inferred.
//   • FIRST-PAGE SEARCH. `search()` returns at most `limit` ranked hits
//     (server-side clamp) from a bounded scan window, with `truncated` and
//     `omittedCount` when more existed — never a cursor that rank/index
//     churn would invalidate. A `cursor` argument is `invalid_input`.
//   • HONEST STATUSES. `unsupported` (no node:sqlite — lazy import, Node 20
//     degrades, never a static import), `source_unavailable`,
//     `provenance_unavailable`, `index_corrupt` (retained on disk),
//     `index_busy` (retryable lock), `index_error`, `index_closed`,
//     `invalid_input` are distinct. Empty results over a healthy index are
//     `ok` WITH coverage counts — never a fabricated "nothing happened".
//
//   • RECENT-FIRST, THEN EVERYTHING (shared-knowledge §7.2). The cyclic sweep
//     walks every stream NEWEST first, so a fresh index answers about recent work
//     long before the whole history is read. A separate head pass reads, in order
//     and without gaps, whatever is newer than the newest row already seen, so new
//     activity is indexed on the next sync rather than a whole cycle later.
//   • PACED HISTORY. New rows are read on every `sync()`; the cycle batch (the re-read of history) only with
//     `history` (the default). A reply still being written is passed by the new-row read before its final text
//     exists, so such replies are listed in `index_meta` and re-read by id until complete, or 24 h old.
//   • BOUNDED SIZE. The index is capped (default 1 GiB, `maxBytes`). Over the
//     cap, `sync()` evicts the OLDEST sessions down to ~90 % of it in one round
//     and records an eviction floor: the sweep never re-reads anything at or
//     below the floor, so evicted history is not indexed again and evicted again.
//     The cap is on LIVE bytes (pages in use); FTS5 deletes only free space after
//     a compaction, so an eviction that does not get under the cap also runs an
//     FTS5 `optimize` — a full rewrite of the index (seconds per 100 MB on the
//     calling thread), paid once per round, i.e. once per ~10 % of the cap indexed.
//
// Query policy: the user's query is LITERAL text — see ftsQuery.mjs. `search()`
// takes `anyTerms: true` for a ranked OR of the terms (otherwise every term must
// match) and `directories: [...]` to restrict hits to a SET of session
// directories (an empty set matches nothing).

import { existsSync, mkdirSync, realpathSync } from "node:fs";
// `join` is used by canonicalPath's symlinked-parent fallback. It was never
// imported, so that fallback threw a ReferenceError instead of resolving the
// path — and because the throw sat inside a nested `catch`, it was swallowed
// into the outer `return p`, silently degrading canonicalisation to the raw
// path for every not-yet-existing file.
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";
import { getDb, getDbOpenFailure, resolveDbPath, PART_SQL, MESSAGE_SQL, CONTENT_MESSAGE_TYPES, partExists } from "../opencodeDb.mjs";
import { runOnHandle } from "../dbOffload.mjs";
import { mapProjects, openStoreReader, storeFile } from "../../coordinator/store/readers.mjs";

// Wall-clock budget of one sync batch's windowed source reads (db worker, off the event loop).
const SYNC_READ_BUDGET_MS = 30_000;
import { internalSessionIds } from "../internalSessions.mjs";
import { ftsMatchExpression, ftsAnyTermExpression } from "../ftsQuery.mjs";

export const TRANSCRIPT_SEARCH_INDEX_LIMITS = Object.freeze({
  // One sync re-reads AT MOST `limit` rows PER STREAM (clamped server-side).
  syncBatchDefault: 200,
  syncBatchMax: 500,
  // Spec §4.2 search defaults, enforced server-side.
  searchHitsDefault: 20,
  searchHitsMax: 50,
  // Bounded scan window for one search call (raw rows fetched before filtering).
  searchScanWindow: 200,
  // Spec §4.2: 24 KiB returned text per call, measured on the serialized response.
  responseBudgetBytes: 24 * 1024,
  // The same for a search that asks for message text (`withText`): its most hits, each a whole stored field and its snippet (8 KiB each
  // at most, a snippet of unbroken text being all of it; 6 bytes a byte once escaped) and what is said about it.
  textResponseBudgetBytes: 50 * (2 * 6 * 8 * 1024 + 4 * 1024),
  // Extraction bounds — explicit; omissions are REPORTED, never silent drops.
  maxScalars: 64,
  maxNodes: 512,
  maxDepth: 6,
  // Bytes-first evidence caps (UTF-8), applied at index time.
  fieldEvidenceMaxBytes: 8 * 1024,
  partEvidenceMaxBytes: 16 * 1024,
  sessionTitleMaxBytes: 512,
  // Bounded deletion reconciliation per sync call.
  deleteReconcileMax: 160,
  sessionVerifyMax: 16,
  // FTS5 snippet bounds (tokens) — per-hit text bounded by construction.
  snippetTokens: 24,
  // Size cap of the index file (live bytes) and where one eviction round stops.
  maxIndexBytes: 1024 * 1024 * 1024,
  evictTargetRatio: 0.9,
  // Most directories one search may filter on.
  searchDirectoriesMax: 20_000,
  // Rows mapped per sync call by the one-time evidence_rows backfill of an older index file.
  evidenceRowsBackfillBatch: 50_000,
  // Replies still being written: how many are re-read by id (the oldest are dropped), and for how long.
  unfinishedMax: 500,
  unfinishedMaxAgeMs: 24 * 60 * 60_000,
});

const SCHEMA_VERSION = "2";
// Beyond any epoch ms: the top of the newest-first walk.
const MAX_T = Number.MAX_SAFE_INTEGER;
const MAX_EVICT_ROUNDS = 4;
// Ownership marker in the file header ("MANT"): an existing database at the
// index path without it is foreign and is never written.
const APPLICATION_ID = 0x4d414e54;
const INDEX_FILENAME = "search-index.sqlite";

const ENC = new TextEncoder();
const DEC = new TextDecoder();
const byteLen = (s) => ENC.encode(s).length;

const DDL = `
  CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS indexed_sessions (
    id TEXT PRIMARY KEY, parent_id TEXT, project_id TEXT, workspace_id TEXT,
    directory TEXT, title TEXT, archived INTEGER, provenance TEXT,
    time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
  CREATE TABLE IF NOT EXISTS indexed_messages (
    id TEXT PRIMARY KEY, session_id TEXT, role TEXT, source_time INTEGER);
  CREATE TABLE IF NOT EXISTS indexed_parts (
    part_id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT,
    source_time INTEGER, field_count INTEGER, truncated INTEGER,
    incomplete INTEGER, data_hash TEXT);
  CREATE INDEX IF NOT EXISTS indexed_parts_session ON indexed_parts(session_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS indexed_evidence USING fts5(
    text, field UNINDEXED, part_id UNINDEXED);
  -- part_id is UNINDEXED in the FTS table, so WHERE part_id = ? there is a scan of the whole
  -- table. This side table maps every FTS rowid to its part, indexed on part_id, so a part's
  -- evidence is deleted by rowid (deleteEvidence).
  CREATE TABLE IF NOT EXISTS evidence_rows (rid INTEGER PRIMARY KEY, part_id TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS evidence_rows_part ON evidence_rows(part_id);
`;
// index_meta key of the one-time evidence_rows backfill: "done", or {"cursor": <last FTS rowid mapped>}.
// Absent on an index file written before evidence_rows existed (= pending); set to "done" at creation.
const BACKFILL_KEY = "evidence_rows_backfill";
// index_meta key: the streams whose walk has reached the end of history at least once.
const CYCLED_KEY = "cycled_streams";

// One message by id (by its session too: the store's message table has no index on the id alone).
const REPLY_STATE_SQL = `SELECT id, session_id, type, time_updated,
    CASE WHEN type = 'assistant' AND json_valid(data) THEN json_extract(data, '$.time.completed') END AS completed
  FROM session_message WHERE session_id = ? AND id = ?`;
const REPLY_PARTS_SQL = `SELECT id, session_id, message_id, time_created AS t, time_updated, data
  FROM ${PART_SQL} p WHERE p.session_id = ? AND p.message_id = ?`;
// OpenCode saves a reply when its first output arrives but dates it from the start of the request, so it can appear behind the
// newest row already read. Recent messages (ids only, by the time index; the archive holds none) are compared with the index.
const RECENT_KEYS_MS = 60 * 60_000;
const RECENT_KEYS_SQL = `SELECT id, session_id, time_created AS t FROM main.session_message
  WHERE time_created > ? AND type IN (${CONTENT_MESSAGE_TYPES.map((t) => `'${t}'`).join(",")})`;
// The store's rows are stamped with their machine's time, so one that arrives late can be older than the newest already read.
// What was written since the last pass (`time_updated`, this box's clock) is read by id too.
const STORE_WRITTEN_SQL = `SELECT id, session_id, time_created AS t, time_updated AS u
  FROM session_message WHERE time_created > ? AND time_updated >= ? ORDER BY time_updated ASC LIMIT ?`;

const SNIPPET_SQL = `snippet(indexed_evidence, 0, '', '', '…', ${TRANSCRIPT_SEARCH_INDEX_LIMITS.snippetTokens}) AS snip`;

// The ranked first page. `indexed_evidence.part_id` is unindexed text inside the FTS table: reading it (or `field`, or a snippet)
// reads a match's whole row, and doing that for every match before the sort took tens of seconds for common words on a 1 GB index.
// `mapped` (the evidence_rows backfill is done): rank by row id first, CROSS JOIN fixing that order, then read the text of the rows
// kept, and who wrote their messages (a join here is looked up for every match too). Before that an older file's rows have no mapping and would vanish, so the text is read while ranking.
function rankSql(where, mapped, body = "") {
  const from = mapped
    ? `indexed_evidence
          CROSS JOIN evidence_rows ON evidence_rows.rid = indexed_evidence.rowid
          CROSS JOIN indexed_parts ON indexed_parts.part_id = evidence_rows.part_id`
    : `indexed_evidence
          JOIN indexed_parts ON indexed_parts.part_id = indexed_evidence.part_id`;
  const text = mapped
    ? "evidence_rows.rid AS rid, evidence_rows.part_id AS part_id, rank AS score"
    : `indexed_evidence.part_id AS part_id, indexed_evidence.field AS field, ${SNIPPET_SQL}${body}, indexed_messages.role AS role`;
  return `
          SELECT ${text},
                 indexed_parts.session_id AS session_id, indexed_parts.message_id AS message_id,
                 indexed_parts.source_time AS source_time,
                 indexed_sessions.provenance AS mirror_provenance,
                 indexed_sessions.directory AS directory
          FROM ${from}
          ${mapped ? "" : "LEFT JOIN indexed_messages ON indexed_messages.id = indexed_parts.message_id"}
          LEFT JOIN indexed_sessions ON indexed_sessions.id = indexed_parts.session_id
          WHERE ${where.join(" AND ")}
          ORDER BY rank ASC, ${mapped ? "evidence_rows.part_id ASC" : "indexed_evidence.part_id ASC, indexed_evidence.field ASC"}
          LIMIT ?`;
}

const rowTextSql = (body = "") => `SELECT indexed_evidence.rowid AS rid, indexed_evidence.field AS field, ${SNIPPET_SQL}${body}
  FROM indexed_evidence WHERE indexed_evidence MATCH ? AND indexed_evidence.rowid IN (SELECT value FROM json_each(?))`;

const ROW_TEXT_SQL = rowTextSql();

// A message's text as it is stored, never cut here: its reader has to check it for secrets first, and half a secret would get past that.
const bodyColumn = (withText) => (withText ? ", CASE WHEN indexed_evidence.field = 'text' THEN indexed_evidence.text END AS body" : "");

const ROW_ROLE_SQL = "SELECT id, role FROM indexed_messages WHERE id IN (SELECT value FROM json_each(?))";

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The rows of one search, best first, each with its `field` and `snip`. `params[0]` is the MATCH expression. */
function rankedRows(db, where, params, window, withText) {
  // one snapshot for both statements: a sync between them could give a row id to another part
  db.exec("SAVEPOINT ranked_search");
  try {
    const mapped = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(BACKFILL_KEY)?.value === "done";
    const rows = db.prepare(rankSql(where, mapped, bodyColumn(withText))).all(...params, window);
    if (!mapped) return rows;
    const text = new Map(db.prepare(withText ? rowTextSql(bodyColumn(true)) : ROW_TEXT_SQL).all(params[0], JSON.stringify(rows.map((r) => r.rid))).map((r) => [r.rid, r]));
    const roles = new Map(db.prepare(ROW_ROLE_SQL).all(JSON.stringify(rows.map((r) => r.message_id))).map((m) => [m.id, m.role]));
    return rows
      .map((r) => ({ ...r, field: text.get(r.rid).field, snip: text.get(r.rid).snip, body: text.get(r.rid).body, role: roles.get(r.message_id) ?? null }))
      .sort((a, b) => a.score - b.score || byText(a.part_id, b.part_id) || byText(a.field, b.field));
  } finally {
    db.exec("RELEASE ranked_search");
  }
}

/** The ranking and text statements of a mapped search, for the query-plan test. */
export const _searchSql = () => ({ rank: rankSql(["indexed_evidence MATCH ?"], true), text: ROW_TEXT_SQL });
// The two evidence deletes, as SQL the tests EXPLAIN: both must resolve to FTS rowid lookups.
const DELETE_PART_EVIDENCE_SQL = "DELETE FROM indexed_evidence WHERE rowid IN (SELECT rid FROM evidence_rows WHERE part_id = ?)";
const DELETE_EVICTED_EVIDENCE_SQL = "DELETE FROM indexed_evidence WHERE rowid IN (SELECT rid FROM evidence_rows WHERE part_id IN (SELECT part_id FROM temp.evict_parts))";
export const _evidenceDeleteSql = Object.freeze({ part: DELETE_PART_EVIDENCE_SQL, evicted: DELETE_EVICTED_EVIDENCE_SQL });

function defaultIndexPath() {
  return statePath("knowledge", INDEX_FILENAME);
}

// Test-only: the resolved default path (asserts sandbox coverage).
export function _defaultSearchIndexPath() {
  return defaultIndexPath();
}

async function defaultLoadSqlite() {
  try {
    return await import("node:sqlite");
  } catch (e) {
    console.warn("[transcriptSearchIndex] node:sqlite unavailable:", e?.message ?? e);
    return null;
  }
}

function clampLimit(value, dflt, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(Math.floor(n), max);
}

// UTF-8-safe cut to `maxBytes` without splitting a code point.
function cutUtf8(text, maxBytes) {
  if (byteLen(text) <= maxBytes) return { text, truncated: false };
  const bytes = ENC.encode(text);
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0b11000000) === 0b10000000) end--;
  return { text: DEC.decode(bytes.subarray(0, end)), truncated: true };
}

function sha256(s) {
  return createHash("sha256").update(s ?? "").digest("hex");
}

// ---------------------------------------------------------------------------
// Bounded evidence extraction — mirrors the P1a eligibility contract
// (boxReadContext ELIGIBLE_PATH_CLASSES) with EXPLICIT, REPORTED bounds.
// ---------------------------------------------------------------------------

// text → $.text only; tool → $.tool + $.state.input + $.state.output
// scalars. A scalar is a string (verbatim) or any non-null primitive
// (String()-ed) — objects/arrays are walked, never serialized wholesale.
function extractEvidence(part, limits) {
  const out = { candidates: [], omittedScalars: 0, omittedNodes: 0, depthCapped: false };
  if (!part || typeof part !== "object") return out;
  const budget = { scalars: limits.maxScalars, nodes: limits.maxNodes };

  const push = (field, value) => {
    if (budget.scalars <= 0) {
      out.omittedScalars++;
      return;
    }
    if (typeof value === "string") {
      if (value !== "") {
        out.candidates.push({ field, text: value });
        budget.scalars--;
      }
      return;
    }
    if (value != null && typeof value !== "object") {
      out.candidates.push({ field, text: String(value) });
      budget.scalars--;
    }
  };
  const walk = (value, field, depth) => {
    if (budget.nodes <= 0) {
      out.omittedNodes++;
      return;
    }
    budget.nodes--;
    if (depth > limits.maxDepth) {
      out.depthCapped = true;
      return;
    }
    if (value != null && typeof value === "object") {
      for (const v of Array.isArray(value) ? value : Object.values(value)) walk(v, field, depth + 1);
      return;
    }
    push(field, value);
  };

  if (part.type === "text") {
    if (!part.synthetic && !part.ignored && typeof part.text === "string" && part.text !== "") {
      out.candidates.push({ field: "text", text: part.text });
    }
    return out;
  }
  if (part.type === "tool") {
    if (typeof part.tool === "string" && part.tool !== "") out.candidates.push({ field: "tool_name", text: part.tool });
    const state = part.state && typeof part.state === "object" ? part.state : null;
    walk(state?.input, "input", 0);
    walk(state?.output, "output", 0);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The index instance — ONE owned connection, explicit lifecycle
// ---------------------------------------------------------------------------

/**
 * Create one search-index instance.
 *
 * @param {object} [deps]
 * @param {string} [deps.path]  index file path (default
 *   `statePath("knowledge", "search-index.sqlite")`).
 * @param {() => Promise<string[] | Set<string>>} [deps.provenanceFilter]
 *   resolves internal-ephemeral session IDs (established provenance, never
 *   titles); defaults to the existing `internalSessions` registry. A thrown
 *   error fails sync AND search closed (`provenance_unavailable`).
 * @param {() => number} [deps.now]
 * @param {{ DatabaseSync: Function } | null} [deps.sqliteModule]  injectable
 *   node:sqlite module (tests count connections; `null` → `unsupported`).
 *   Default: lazy `import("node:sqlite")` on first use.
 * @param {number} [deps.maxBytes]  size cap of the index (live bytes); default 1 GiB.
 * @param {boolean} [deps.readOnly]  a SEARCH-ONLY instance over an index another instance (usually in
 *   another thread) writes: it opens the existing, Manta-marked file read-only, never initializes,
 *   never writes, and `sync()` refuses. An index that does not exist yet answers `index_error`.
 * @param {boolean} [deps.wal]  put the index in WAL mode on open (writer side), so a reader never
 *   waits for a writer — a long FTS5 `optimize` included. Default off (rollback journal, as before).
 * @param {number} [deps.busyTimeoutMs]  SQLite busy timeout on the owned connection (0 = none).
 */
export function createTranscriptSearchIndex(deps = {}) {
  const {
    path = defaultIndexPath(),
    provenanceFilter = internalSessionIds,
    now = Date.now,
    sqliteModule,
    maxBytes = TRANSCRIPT_SEARCH_INDEX_LIMITS.maxIndexBytes,
    readOnly = false,
    wal = false,
    busyTimeoutMs = 0,
    backfillBatch = TRANSCRIPT_SEARCH_INDEX_LIMITS.evidenceRowsBackfillBatch,
  } = deps;

  let db = null;
  let closed = false;
  let cachedModule = sqliteModule === undefined ? null : sqliteModule; // null = unresolved

  function baseEnvelope() {
    return { supported: true, status: "ok", observedAt: new Date().toISOString() };
  }
  // Honest coverage whenever a result is NOT a successful read/sync.
  const uncovered = () => ({ mode: "fts-index", indexedParts: null, eventual: true });
  // `supported:false` means THIS BOX cannot perform the operation at all
  // (no node:sqlite, no source database, or a closed instance) — the same
  // contract boxReadContext uses. Explicit failure statuses (corrupt/busy/
  // error/unowned) leave supported:true: the runtime is capable, the
  // operation failed for the stated reason.
  const operationSupported = (status) => status !== "unsupported" && status !== "source_unavailable" && status !== "index_closed";

  function closedEnvelope(op) {
    return { ...baseEnvelope(), supported: false, status: "index_closed", detail: `index instance is closed (${op}); create a new instance` };
  }

  // Locks are retryable; corruption is explicit and the file is NEVER unlinked.
  function classifyError(e) {
    const code = e?.errcode ?? e?.code;
    const msg = String(e?.message ?? e);
    if (code === 5 || /busy|locked/i.test(msg)) return "index_busy";
    if (code === 11 || code === 26 || /corrupt|not a database|malformed/i.test(msg)) return "index_corrupt";
    return "index_error";
  }

  async function loadModule() {
    if (sqliteModule !== undefined) {
      if (typeof sqliteModule === "function") return await sqliteModule();
      return sqliteModule;
    }
    if (cachedModule !== null) return cachedModule;
    cachedModule = await defaultLoadSqlite();
    return cachedModule;
  }

  // Canonical form with symlinks resolved; a not-yet-existing path falls
  // back to its real parent + basename (still detects a symlinked parent).
  function canonicalPath(p) {
    try {
      return realpathSync(p);
    } catch {
      try {
        return join(realpathSync(dirname(p)), p === dirname(p) ? "." : (p.split("/").pop() || p));
      } catch {
        return p;
      }
    }
  }

  // Open (or reuse) the ONE owned connection — SINGLEFLIGHT: concurrent
  // operations share one opening promise, so N concurrent ops open exactly
  // one handle. Never destructive on failure; an EXISTING file at the path
  // is validated READ-ONLY before any writable open/DDL:
  //   • canonical path === source DB path        → unowned_index (no open)
  //   • foreign database (no Manta marker)       → unowned_index, untouched
  //   • not a database / our marker + bad version→ index_corrupt, retained
  //   • locks                                    → retryable index_busy
  // A fresh file is initialized atomically (application_id + DDL + schema
  // marker in ONE transaction) inside the owned namespace.
  let initPromise = null;
  async function doOpen() {
    const mod = await loadModule();
    if (!mod || typeof mod.DatabaseSync !== "function") return { unsupported: true };
    const srcPath = resolveDbPath();
    if (srcPath && canonicalPath(path) === canonicalPath(srcPath)) {
      return { status: "unowned_index", detail: "index path resolves to the read-only source database; refusing to open writable" };
    }
    if (existsSync(path)) {
      // Read-only ownership probe FIRST — a foreign/source file is never touched.
      let ro = null;
      try {
        ro = new mod.DatabaseSync(path, { readOnly: true });
        // A search-only instance trusts the writer's own check (a quick_check reads the whole file).
        if (!readOnly) {
          const check = ro.prepare("PRAGMA quick_check").get();
          if (!check || check.quick_check !== "ok") {
            return { status: "index_corrupt", detail: `index failed quick_check (${check?.quick_check ?? "unknown"}); file retained — explicit recovery required` };
          }
        }
        const appId = ro.prepare("PRAGMA application_id").get();
        if (!appId || appId.application_id !== APPLICATION_ID) {
          return { status: "unowned_index", detail: "existing database at the index path carries no Manta search-index marker; preserved untouched" };
        }
        const ver = ro.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get();
        if (ver == null || ver.value !== SCHEMA_VERSION) {
          return { status: "index_corrupt", detail: `index schema version ${ver?.value ?? "missing"} != ${SCHEMA_VERSION}; file retained — explicit recovery required` };
        }
      } catch (e) {
        const status = classifyError(e);
        const detail = status === "index_corrupt"
          ? `index probe failed: ${e?.message ?? e}; file retained — explicit recovery required`
          : `index probe failed: ${e?.message ?? e}`;
        return { status, detail };
      } finally {
        if (ro) {
          try {
            ro.close();
          } catch {
            /* best effort */
          }
        }
      }
    } else if (readOnly) {
      return { status: "index_error", detail: "the search index has not been built yet" };
    } else {
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch (e) {
        return { status: "index_error", detail: `cannot create index directory: ${e?.message ?? e}` };
      }
    }
    let d;
    try {
      d = readOnly ? new mod.DatabaseSync(path, { readOnly: true }) : new mod.DatabaseSync(path);
    } catch (e) {
      return { status: classifyError(e), detail: `cannot open index: ${e?.message ?? e}` };
    }
    if (busyTimeoutMs > 0) {
      try {
        d.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
      } catch {
        /* non-fatal */
      }
    }
    if (readOnly) return { db: d };
    try {
      // A brand-new file: let freed pages be handed back to the OS after an eviction.
      // (auto_vacuum must be chosen BEFORE the journal mode or any table exists.)
      if (d.prepare("PRAGMA page_count").get().page_count === 0) d.exec("PRAGMA auto_vacuum = INCREMENTAL");
      if (wal) {
        d.exec("PRAGMA journal_mode = WAL");
        // An eviction's optimize rewrites the whole index through the WAL: hand the file back afterwards.
        d.exec("PRAGMA journal_size_limit = 67108864");
      }
      d.exec("BEGIN IMMEDIATE");
      d.exec(DDL);
      const ver = d.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get();
      if (ver == null) {
        d.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
        d.prepare("INSERT INTO index_meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
        // Nothing indexed yet, so there is nothing to map.
        d.prepare("INSERT INTO index_meta (key, value) VALUES (?, 'done')").run(BACKFILL_KEY);
      }
      d.exec("COMMIT");
      return { db: d };
    } catch (e) {
      try {
        d.exec("ROLLBACK");
      } catch {
        /* best effort */
      }
      try {
        d.close();
      } catch {
        /* best effort */
      }
      const status = classifyError(e);
      const detail = status === "index_corrupt"
        ? `index open failed: ${e?.message ?? e}; file retained — explicit recovery required`
        : `index open failed: ${e?.message ?? e}`;
      return { status, detail };
    }
  }

  function openIndex() {
    if (db) return Promise.resolve({ db });
    if (closed) return Promise.resolve({ status: "index_closed", detail: "index instance is closed" });
    if (!initPromise) {
      initPromise = doOpen();
      // Settled ONCE: on success the owned handle is adopted; if close()
      // happened during the await, the handle is closed exactly here and
      // never handed out; a failure clears the flight so a later op may retry.
      initPromise.then(
        (result) => {
          if (closed) {
            if (result.db) {
              try {
                result.db.close();
              } catch {
                /* best effort */
              }
            }
            initPromise = null;
            return;
          }
          if (result.db) db = result.db;
          else initPromise = null;
        },
        () => {
          initPromise = null;
        },
      );
    }
    return initPromise;
  }

  // Sweep state, one JSON value: `cycle` = where the NEWEST-FIRST walk of each
  // stream resumes (descending keyset), `head` = the newest row already seen per
  // stream (null until the first read), read upward gap-free by the head pass.
  // `floor` (separate key) is the eviction floor. A state written by an older
  // layout (no `v: 2`) is ignored: the walk simply starts again from the top.
  const SWEEP_START = { t: MAX_T, i: "" };
  const freshSweep = () => ({
    cycle: { session: { ...SWEEP_START }, message: { ...SWEEP_START }, part: { ...SWEEP_START } },
    head: { session: null, message: null, part: null },
  });
  // `key`: each source (OpenCode's database, the coordinator's store) keeps its own positions.
  function sweepPosition(db, key = "sweep") {
    const row = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(key);
    const out = freshSweep();
    if (row) {
      try {
        const parsed = JSON.parse(row.value);
        if (parsed?.v === 2) {
          for (const name of ["session", "message", "part"]) {
            if (parsed.cycle?.[name]) out.cycle[name] = parsed.cycle[name];
            if (parsed.head?.[name]) out.head[name] = parsed.head[name];
          }
        }
      } catch {
        /* defaults */
      }
    }
    return out;
  }
  function evictionFloor(db) {
    const row = db.prepare("SELECT value FROM index_meta WHERE key = 'evict_floor'").get();
    const n = Number(row?.value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  const setMeta = (db, key, value) =>
    db.prepare("INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);

  // Cycling keyset sweeps, NEWEST FIRST — re-reads EVERY row each cycle: same-timestamp edits
  // and late rows are reflected eventually (bounded, no watermark CDC). Column lists are
  // code-owned constants; `session_v2` has no `data` column (verified V2 schema).
  //   • session: keyed (COALESCE(time_updated,0), id) — a few thousand rows, one query.
  //   • message / part: keyed (time_created, id). They read the V2 projections
  //     (MESSAGE_SQL / PART_SQL), whose rows have NO index on time_updated: a
  //     time_updated keyset forced a full scan + sort of the multi-GB message table per
  //     batch (>150 s on the real history). time_created IS indexed, so these streams
  //     walk it in WINDOWS (dbTasks.scanWindows) off the main thread. A part's
  //     time_updated is still its message's, so an edited message is re-indexed the
  //     next time the cycle passes its time_created.
  // The head pass is the same query mirrored (ascending, strictly after the head).
  const SESSION_T = "COALESCE(time_updated, 0)";
  const SESSION_COLS = "id, parent_id, project_id, workspace_id, directory, title, time_created, time_updated, time_archived";
  const SESSION_CYCLE_SQL = `SELECT ${SESSION_COLS}, ${SESSION_T} AS t
            FROM session_v2
            WHERE ((${SESSION_T} < ?) OR (${SESSION_T} = ? AND id < ?)) AND ${SESSION_T} > ?
            ORDER BY ${SESSION_T} DESC, id DESC
            LIMIT ?`;
  const SESSION_HEAD_SQL = `SELECT ${SESSION_COLS}, ${SESSION_T} AS t
            FROM session_v2
            WHERE (${SESSION_T} > ?) OR (${SESSION_T} = ? AND id > ?)
            ORDER BY ${SESSION_T} ASC, id ASC
            LIMIT ?`;
  const timeSweepSql = (table, cols, withData, dir) =>
    `SELECT id, ${cols} time_created AS t, time_updated${withData ? ", data" : ""}
            FROM ${table} p
            WHERE ${dir === "desc" ? "(p.time_created < ? OR (p.time_created = ? AND p.id < ?))" : "(p.time_created > ? OR (p.time_created = ? AND p.id > ?))"} /*RANGE*/
            ORDER BY p.time_created ${dir === "desc" ? "DESC" : "ASC"}, p.id ${dir === "desc" ? "DESC" : "ASC"}`;
  const STREAMS = {
    session: { cycleSql: SESSION_CYCLE_SQL, headSql: SESSION_HEAD_SQL },
    message: {
      windowed: true,
      cycleSql: timeSweepSql(MESSAGE_SQL, "session_id, role,", false, "desc"),
      headSql: timeSweepSql(MESSAGE_SQL, "session_id, role,", false, "asc"),
    },
    part: {
      windowed: true,
      cycleSql: timeSweepSql(PART_SQL, "session_id, message_id,", true, "desc"),
      headSql: timeSweepSql(PART_SQL, "session_id, message_id,", true, "asc"),
    },
  };

  // One stream's two reads: the head pass (rows after the head, oldest first) and the
  // newest-first cycle batch (below the cycle position, above the eviction floor).
  async function readStream(src, name, pos, floor, batch, history, budgetMs = SYNC_READ_BUDGET_MS) {
    const stream = STREAMS[name];
    const cycle = pos.cycle[name];
    const head = pos.head[name];
    // `more`: the new-row read did not get to the newest row. A stream with no head yet has only the walk to find new rows with.
    const out = { head: [], cycle: [], cycleAtEnd: false, more: false };
    const walk = history || !head;
    if (stream.windowed) {
      const scan = (args) => runOnHandle(src, "windowedRows", { col: "p.time_created", limit: batch, windowMessages: 200, budgetMs, ...args });
      if (head) {
        const h = await scan({ sql: stream.headSql, params: [head.t, head.t, head.i], dir: "asc", from: Math.max(0, head.t) });
        out.head = h.rows;
        out.more = !h.complete;
      }
      if (!walk) return out;
      // `atEnd`: the walk reached the floor — the cycle is complete. A scan that hit its
      // budget (neither complete nor full) just resumes from the last row next batch.
      const r = await scan({ sql: stream.cycleSql, params: [cycle.t, cycle.t, cycle.i], dir: "desc", from: cycle.t, ...(floor > 0 ? { to: floor + 1 } : {}) });
      out.cycle = r.rows;
      out.cycleAtEnd = r.complete;
    } else {
      if (head) out.head = src.prepare(stream.headSql).all(head.t, head.t, head.i, batch);
      out.more = out.head.length >= batch;
      if (!walk) return out;
      out.cycle = src.prepare(stream.cycleSql).all(cycle.t, cycle.t, cycle.i, floor, batch);
      out.cycleAtEnd = out.cycle.length < batch;
    }
    return out;
  }

  function advanceOrCycle(pos, rows, atEnd) {
    if (atEnd) return { ...SWEEP_START }; // cycle complete
    if (rows.length === 0) return pos; // budget ran out before any row: try again from here
    const last = rows[rows.length - 1];
    return { t: last.t, i: last.id };
  }

  // The head only ever moves up: to the newest row of an ascending head read, or — on the
  // very first read — to the newest row of a cycle batch that started at the top.
  function advanceHead(pos, name, read) {
    if (read.head.length > 0) {
      const last = read.head[read.head.length - 1];
      return { t: last.t, i: last.id };
    }
    const atTop = pos.cycle[name].t === MAX_T;
    if (pos.head[name] == null && atTop && read.cycle.length > 0) return { t: read.cycle[0].t, i: read.cycle[0].id };
    return pos.head[name];
  }

  function upsertSession(row, excluded) {
    const title = row.title == null ? null : cutUtf8(row.title, TRANSCRIPT_SEARCH_INDEX_LIMITS.sessionTitleMaxBytes).text;
    const provenance = excluded.has(row.id) ? "internal" : "unclassified";
    db.prepare(
      `INSERT INTO indexed_sessions (id, parent_id, project_id, workspace_id, directory, title, archived,
         provenance, time_created, time_updated, time_archived)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, project_id=excluded.project_id,
         workspace_id=excluded.workspace_id, directory=excluded.directory, title=excluded.title,
         archived=excluded.archived, provenance=excluded.provenance, time_created=excluded.time_created,
         time_updated=excluded.time_updated, time_archived=excluded.time_archived`,
    ).run(
      row.id, row.parent_id ?? null, row.project_id ?? null, row.workspace_id ?? null, row.directory ?? null,
      title, row.time_archived != null ? 1 : 0, provenance, row.time_created ?? null, row.time_updated ?? null,
      row.time_archived ?? null,
    );
  }

  function upsertMessage(row) {
    // V2: the role is derived from the message type by MESSAGE_SQL (user | assistant).
    const role = typeof row.role === "string" ? row.role : null;
    db.prepare(
      `INSERT INTO indexed_messages (id, session_id, role, source_time) VALUES (?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, role=excluded.role,
         source_time=excluded.source_time`,
    ).run(row.id, row.session_id, role, row.time_updated ?? 0);
  }

  // Remove every evidence row of one part BY ROWID (via evidence_rows). Deleting with
  // `WHERE part_id = ?` on the FTS table would scan the whole table. Only valid once the
  // backfill of an older index has finished — sync() does not touch parts before that.
  function deleteEvidence(d, partId) {
    d.prepare(DELETE_PART_EVIDENCE_SQL).run(partId);
    d.prepare("DELETE FROM evidence_rows WHERE part_id = ?").run(partId);
  }

  // One-time, resumable upgrade of an index file written before evidence_rows existed: map
  // the existing FTS rows (rowid order, `backfillBatch` per call, own transaction, cursor in
  // index_meta) without re-reading the source. Search keeps working throughout (it does not
  // use the table); sync() does no other index work until it reports done, because a part
  // whose rows are not yet mapped could not be replaced correctly. Returns { done, mapped }.
  let backfillDone = false;
  function backfillEvidenceRows(d) {
    if (backfillDone) return { done: true, mapped: 0 };
    const row = d.prepare("SELECT value FROM index_meta WHERE key = ?").get(BACKFILL_KEY);
    if (row?.value === "done") {
      backfillDone = true;
      return { done: true, mapped: 0 };
    }
    let cursor = 0;
    if (row) {
      cursor = Number(JSON.parse(row.value)?.cursor);
      if (!Number.isFinite(cursor) || cursor < 0) throw new Error(`index_meta ${BACKFILL_KEY} is unreadable: ${row.value}`);
    }
    d.exec("BEGIN IMMEDIATE");
    try {
      const rows = d.prepare("SELECT rowid AS rid, part_id FROM indexed_evidence WHERE rowid > ? ORDER BY rowid ASC LIMIT ?").all(cursor, backfillBatch);
      const map = d.prepare("INSERT OR IGNORE INTO evidence_rows (rid, part_id) VALUES (?,?)");
      for (const r of rows) map.run(r.rid, r.part_id);
      const done = rows.length < backfillBatch;
      setMeta(d, BACKFILL_KEY, done ? "done" : JSON.stringify({ cursor: rows[rows.length - 1].rid }));
      d.exec("COMMIT");
      backfillDone = done;
      return { done, mapped: rows.length };
    } catch (e) {
      try {
        d.exec("ROLLBACK");
      } catch {
        /* the owned connection stays; the next sync retries */
      }
      throw e;
    }
  }

  // Hash-gated replace: unchanged rows skip FTS churn; changed rows REPLACE
  // their terms (stale term disappears); ineligible parts remove prior rows.
  function upsertPart(row) {
    const hash = sha256(row.data ?? "");
    const existing = db.prepare("SELECT data_hash FROM indexed_parts WHERE part_id = ?").get(row.id);
    if (existing && existing.data_hash === hash) return { changed: false, indexed: false, omitted: 0, truncated: false };
    let part = null;
    try {
      part = row.data == null ? null : JSON.parse(row.data);
    } catch {
      part = null;
    }
    const extraction = extractEvidence(part, TRANSCRIPT_SEARCH_INDEX_LIMITS);
    // Depth caps are invisible in the candidate list — persist them.
    const omitted = extraction.omittedScalars + extraction.omittedNodes + (extraction.depthCapped ? 1 : 0);
    let budget = TRANSCRIPT_SEARCH_INDEX_LIMITS.partEvidenceMaxBytes;
    let truncated = false;
    const evRows = [];
    for (const c of extraction.candidates) {
      if (budget <= 0) {
        truncated = true;
        break;
      }
      const cap = Math.min(TRANSCRIPT_SEARCH_INDEX_LIMITS.fieldEvidenceMaxBytes, budget);
      const cut = cutUtf8(c.text, cap);
      if (cut.truncated || byteLen(c.text) > cap) truncated = true;
      budget -= byteLen(cut.text);
      evRows.push([cut.text, c.field, row.id]);
    }
    deleteEvidence(db, row.id);
    if (!evRows.length) {
      db.prepare("DELETE FROM indexed_parts WHERE part_id = ?").run(row.id);
      return { changed: true, omitted, truncated: false, indexed: false };
    }
    const incomplete = omitted > 0 || truncated ? 1 : 0;
    db.prepare(
      `INSERT INTO indexed_parts (part_id, session_id, message_id, source_time, field_count, truncated, incomplete, data_hash)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(part_id) DO UPDATE SET session_id=excluded.session_id, message_id=excluded.message_id,
         source_time=excluded.source_time, field_count=excluded.field_count, truncated=excluded.truncated,
         incomplete=excluded.incomplete, data_hash=excluded.data_hash`,
    ).run(row.id, row.session_id, row.message_id, row.time_updated ?? 0, evRows.length, truncated ? 1 : 0, incomplete, hash);
    const ins = db.prepare("INSERT INTO indexed_evidence (text, field, part_id) VALUES (?,?,?)");
    const map = db.prepare("INSERT INTO evidence_rows (rid, part_id) VALUES (?,?)");
    for (const r of evRows) map.run(ins.run(...r).lastInsertRowid, row.id);
    return { changed: true, omitted, truncated, indexed: true };
  }

  function metaJson(db, key, fallback) {
    const value = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(key)?.value;
    if (value == null) return fallback;
    try {
      return JSON.parse(value);
    } catch (e) {
      console.warn(`[transcriptSearchIndex] index_meta ${key} is unreadable, starting it again:`, e?.message ?? e);
      return fallback;
    }
  }

  // The replies of one source to read by id: those listed as unfinished, and every message this pass's reads (or, for the store,
  // its writes since the last pass; for OpenCode, the recent messages not indexed yet) brought that is young enough to be one. Each one's state is read BEFORE its parts, so a reply
  // that completes in between stays listed. `open`: [message id, session id, created], oldest first.
  function readReplies(src, key, read, floor, written = []) {
    const since = now() - TRANSCRIPT_SEARCH_INDEX_LIMITS.unfinishedMaxAgeMs;
    const wanted = new Map();
    const want = (id, session, t) => {
      if (t >= since && t > floor) wanted.set(id, [id, session, t]);
    };
    for (const [id, session, t] of metaJson(db, key, [])) want(id, session, t);
    for (const row of [...read.message.cycle, ...read.message.head]) want(row.id, row.session_id, row.t);
    for (const row of [...read.part.cycle, ...read.part.head]) want(row.message_id, row.session_id, row.t);
    for (const row of written) want(row.id, row.session_id, row.t);
    const state = src.prepare(REPLY_STATE_SQL);
    const parts = src.prepare(REPLY_PARTS_SQL);
    const out = { messages: [], parts: [], open: [] };
    for (const [id, session, t] of wanted.values()) {
      const m = state.get(session, id);
      if (!m || !CONTENT_MESSAGE_TYPES.includes(m.type)) continue; // gone, or not conversation content
      out.messages.push({ ...m, role: m.type === "user" ? "user" : "assistant" });
      out.parts.push(...parts.all(session, id));
      if (m.type === "assistant" && m.completed == null) out.open.push([id, session, t]);
    }
    out.open = out.open.sort((a, b) => a[2] - b[2]).slice(-TRANSCRIPT_SEARCH_INDEX_LIMITS.unfinishedMax);
    return out;
  }

  // Bounded deletion reconcile with a ROTATING per-table keyset cursor
  // (rowid): every indexed row — not just the first N — is existence-checked
  // once per cycle (batch wraps to the start when the table tail is reached),
  // so deletion of part N+65 is also eventual. The sweep reads SOURCE rows
  // and cannot see deletions; this pass is what bounds them.
  function verifyPosition() {
    const row = db.prepare("SELECT value FROM index_meta WHERE key = 'verify'").get();
    const start = { part: 0, session: 0 };
    if (!row) return start;
    try {
      const parsed = JSON.parse(row.value);
      return { part: parsed?.part ?? 0, session: parsed?.session ?? 0 };
    } catch {
      return start;
    }
  }

  /**
   * Tasks on machines: the coordinator's store, its streams read from their own positions, each on a quarter of a read's budget (in all
   * under half of what OpenCode's reads may take). null: no store. `failed`: there is one that can't be read; its positions stay and nothing is taken for deleted.
   */
  async function readMachines(engine, batch, history) {
    const path = storeFile();
    if (!path) return null;
    let src;
    try {
      src = openStoreReader(path);
      mapProjects(src, engine);
      const sweep = sweepPosition(db, "sweep_store");
      const floor = evictionFloor(db);
      const read = {};
      for (const name of Object.keys(STREAMS)) read[name] = await readStream(src, name, sweep, floor, batch, history, SYNC_READ_BUDGET_MS / 4);
      const from = metaJson(db, "store_written", 0);
      const written = src.prepare(STORE_WRITTEN_SQL).all(now() - TRANSCRIPT_SEARCH_INDEX_LIMITS.unfinishedMaxAgeMs, from, batch);
      const replies = readReplies(src, "unfinished_store", read, floor, written);
      return { src, sweep, read, replies, written: written.at(-1)?.u ?? from, more: written.length >= batch };
    } catch (e) {
      src?.close();
      console.warn("[transcriptSearchIndex] tasks on machines can't be read:", e?.message ?? e);
      return { failed: true };
    }
  }

  // `unsure`: a source could not be read, so "not found" proves nothing.
  function reconcileDeletions(src, machines, unsure) {
    let removed = 0;
    const verify = verifyPosition();
    const next = {};
    
    const pRows = db
      .prepare("SELECT part_id, rowid AS rid FROM indexed_parts WHERE rowid > ? ORDER BY rowid ASC LIMIT ?")
      .all(verify.part, TRANSCRIPT_SEARCH_INDEX_LIMITS.deleteReconcileMax);
    for (const p of pRows) {
      if (!unsure && !partExists(src, p.part_id) && !(machines && partExists(machines, p.part_id))) {
        deleteEvidence(db, p.part_id);
        db.prepare("DELETE FROM indexed_parts WHERE part_id = ?").run(p.part_id);
        removed++;
      }
    }
    // Full cycle reached (fewer rows than the batch) → wrap to the start.
    next.part = pRows.length < TRANSCRIPT_SEARCH_INDEX_LIMITS.deleteReconcileMax ? 0 : pRows[pRows.length - 1].rid;
    const liveSession = src.prepare("SELECT 1 AS x FROM session_v2 WHERE id = ?");
    const sRows = db
      .prepare("SELECT id, rowid AS rid FROM indexed_sessions WHERE rowid > ? ORDER BY rowid ASC LIMIT ?")
      .all(verify.session, TRANSCRIPT_SEARCH_INDEX_LIMITS.sessionVerifyMax);
    for (const s of sRows) {
      if (!unsure && liveSession.get(s.id) == null && !machines?.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(s.id)) {
        db.prepare("DELETE FROM indexed_sessions WHERE id = ?").run(s.id);
      }
    }
    next.session = sRows.length < TRANSCRIPT_SEARCH_INDEX_LIMITS.sessionVerifyMax ? 0 : sRows[sRows.length - 1].rid;
    db.prepare("INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      "verify",
      JSON.stringify(next),
    );
    return { removed, verified: pRows.length + sRows.length, verify: next };
  }

  // Live size of the index: pages in use (freed pages are reused, so the file does not
  // grow past the cap by more than one batch).
  function liveBytes(d) {
    const pages = d.prepare("PRAGMA page_count").get().page_count;
    const free = d.prepare("PRAGMA freelist_count").get().freelist_count;
    const size = d.prepare("PRAGMA page_size").get().page_size;
    return (pages - free) * size;
  }

  // Over the cap → one eviction round: drop the OLDEST sessions (by last update) and
  // everything indexed under them until about `evictTargetRatio` of the cap is left, then
  // raise the eviction floor to the newest evicted session so the sweep never re-reads it.
  // The amount to drop is estimated as a share of the indexed parts; the deletes are set
  // based (one pass over the evidence table per round, not one per part). Parts whose
  // session row was never indexed are swept up when they are not newer than the newest
  // victim, or — with no session rows left at all — oldest first. Own transaction; a failure
  // rolls back and leaves the index over the cap for the next sync to retry.
  function enforceSizeCap(d) {
    const total = { sessions: 0, parts: 0 };
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return total;
    // The share is estimated from the page count, which includes fixed overhead, so a
    // round can fall short on a small index: repeat (bounded) until under the cap.
    for (let round = 0; round < MAX_EVICT_ROUNDS && liveBytes(d) > maxBytes; round++) {
      const r = evictRound(d);
      total.sessions += r.sessions;
      total.parts += r.parts;
      if (r.parts === 0) break;
    }
    return total;
  }

  function evictRound(d) {
    const none = { sessions: 0, parts: 0 };
    const live = liveBytes(d);
    try {
      d.exec("BEGIN IMMEDIATE");
      d.exec("CREATE TEMP TABLE IF NOT EXISTS evict_sessions (id TEXT PRIMARY KEY)");
      d.exec("CREATE TEMP TABLE IF NOT EXISTS evict_parts (part_id TEXT PRIMARY KEY)");
      d.exec("DELETE FROM temp.evict_sessions");
      d.exec("DELETE FROM temp.evict_parts");
      const totalParts = d.prepare("SELECT count(*) AS n FROM indexed_parts").get().n;
      const share = Math.min(1, (live - maxBytes * TRANSCRIPT_SEARCH_INDEX_LIMITS.evictTargetRatio) / live);
      const wantParts = Math.max(1, Math.ceil(totalParts * share));
      let newest = 0;
      let gathered = 0;
      const sessions = d.prepare("SELECT id, COALESCE(time_updated, time_created, 0) AS t FROM indexed_sessions ORDER BY t ASC, id ASC").all();
      const addSession = d.prepare("INSERT OR IGNORE INTO temp.evict_sessions (id) VALUES (?)");
      const addParts = d.prepare("INSERT OR IGNORE INTO temp.evict_parts (part_id) SELECT part_id FROM indexed_parts WHERE session_id = ?");
      for (const v of sessions) {
        if (gathered >= wantParts) break;
        addSession.run(v.id);
        gathered += Number(addParts.run(v.id).changes ?? 0);
        newest = Math.max(newest, v.t);
      }
      if (newest > 0) {
        d.prepare(
          `INSERT OR IGNORE INTO temp.evict_parts (part_id)
           SELECT part_id FROM indexed_parts
           WHERE source_time <= ? AND session_id NOT IN (SELECT id FROM indexed_sessions)`,
        ).run(newest);
      }
      if (gathered < wantParts) {
        // No session rows left to evict (or too few): fall back to the oldest parts.
        d.prepare(
          `INSERT OR IGNORE INTO temp.evict_parts (part_id)
           SELECT part_id FROM indexed_parts ORDER BY source_time ASC, part_id ASC LIMIT ?`,
        ).run(wantParts - gathered);
      }
      const parts = Number(d.prepare("SELECT count(*) AS n FROM temp.evict_parts").get().n);
      const sessionCount = Number(d.prepare("SELECT count(*) AS n FROM temp.evict_sessions").get().n);
      d.exec(DELETE_EVICTED_EVIDENCE_SQL);
      d.exec("DELETE FROM evidence_rows WHERE part_id IN (SELECT part_id FROM temp.evict_parts)");
      d.exec("DELETE FROM indexed_parts WHERE part_id IN (SELECT part_id FROM temp.evict_parts)");
      d.exec("DELETE FROM indexed_messages WHERE session_id IN (SELECT id FROM temp.evict_sessions)");
      d.exec("DELETE FROM indexed_sessions WHERE id IN (SELECT id FROM temp.evict_sessions)");
      if (newest > evictionFloor(d)) setMeta(d, "evict_floor", String(newest));
      d.exec("DELETE FROM temp.evict_sessions");
      d.exec("DELETE FROM temp.evict_parts");
      d.exec("COMMIT");
      // FTS5 deletes leave the old postings in place until segments are merged, so the rows
      // going away free the content table but not the index: compact it, and hand the freed
      // pages back to the file (fresh index files are created with incremental auto-vacuum).
      // Only when the delete alone did not get under the cap — a full rewrite is the cost.
      if (liveBytes(d) > maxBytes) {
        d.exec("INSERT INTO indexed_evidence(indexed_evidence) VALUES('optimize')");
        d.exec("PRAGMA incremental_vacuum");
      }
      return { sessions: sessionCount, parts };
    } catch (e) {
      try {
        d.exec("ROLLBACK");
      } catch {
        /* the owned connection stays; the next sync retries */
      }
      console.error("[transcriptSearchIndex] size-cap eviction failed (nothing committed):", e?.message ?? e);
      return none;
    }
  }

  function failEnvelope(status, detail) {
    return { ...baseEnvelope(), supported: operationSupported(status), status, detail, coverage: uncovered() };
  }

  function zeroCounts() {
    return {
      sessions: { scanned: 0, upserted: 0 },
      messages: { scanned: 0, upserted: 0 },
      parts: { scanned: 0, indexed: 0, unchanged: 0, removed: 0, extractionOmitted: 0, byteTruncated: 0 },
      verifiedParts: 0,
    };
  }

  return {
    /** Drop the owned connection (idempotent). Operations afterwards fail closed. */
    close() {
      closed = true;
      if (db) {
        try {
          db.close();
        } catch {
          /* already closed */
        }
        db = null;
      }
    },

    /**
     * One bounded refresh batch: read the new rows and, with `history`, re-read
     * up to `limit` rows per stream at the cycling sweep position (changes
     * re-indexed; parts hash-gated), then
     * boundedly reconcile deletions. ONE transaction — nothing partial.
     */
    async sync({ limit, provenanceFilter: provenanceOverride, history = true } = {}) {
      if (closed) return closedEnvelope("sync");
      const base = baseEnvelope();
      if (readOnly) return { ...failEnvelope("invalid_input", "this index instance is read-only; sync on the writer"), scanned: zeroCounts(), sweep: null };
      const batch = clampLimit(limit, TRANSCRIPT_SEARCH_INDEX_LIMITS.syncBatchDefault, TRANSCRIPT_SEARCH_INDEX_LIMITS.syncBatchMax);
      const resolveProvenance = provenanceOverride ?? provenanceFilter;

      let excluded;
      try {
        excluded = new Set(await resolveProvenance());
      } catch (e) {
        return { ...failEnvelope("provenance_unavailable", `provenance registry failed: ${e?.message ?? e}`), scanned: zeroCounts(), sweep: null };
      }
      const src = await getDb();
      if (!src) {
        const cause = getDbOpenFailure();
        const status = cause?.reason === "unsupported" ? "unsupported" : "source_unavailable";
        return { ...failEnvelope(status, cause?.detail ?? "no opencode source database is available on this box"), scanned: zeroCounts(), sweep: null };
      }
      const opened = await openIndex();
      if (closed) return closedEnvelope("sync"); // close() during the open await wins
      if (opened.unsupported) return { ...failEnvelope("unsupported", "node:sqlite unavailable on this runtime"), scanned: zeroCounts(), sweep: null };
      if (!opened.db) return { ...failEnvelope(opened.status, opened.detail), scanned: zeroCounts(), sweep: null };
      const indexDb = opened.db;

      const counts = zeroCounts();
      let machines = null;
      try {
        const backfill = backfillEvidenceRows(indexDb);
        if (!backfill.done) {
          const totals = indexDb.prepare("SELECT count(*) AS total, sum(incomplete = 1 OR truncated = 1) AS incomplete FROM indexed_parts").get();
          return {
            ...base,
            status: "ok",
            coverage: { mode: "fts-index", indexedParts: totals.total, incompleteParts: totals.incomplete ?? 0, eventual: true },
            sweep: sweepPosition(indexDb),
            scanned: counts,
            size: { liveBytes: liveBytes(indexDb), maxBytes, evictionFloor: evictionFloor(indexDb), evicted: { sessions: 0, parts: 0 } },
            backfill: { done: false, mapped: backfill.mapped },
          };
        }
        // Source reads FIRST (the windowed ones run in the db worker and are awaited);
        // the index write transaction then opens and closes synchronously.
        const sweep = sweepPosition(indexDb);
        const floor = evictionFloor(indexDb);
        const read = {};
        for (const name of Object.keys(STREAMS)) read[name] = await readStream(src, name, sweep, floor, batch, history);
        const known = indexDb.prepare("SELECT 1 FROM indexed_messages WHERE id = ?");
        const unread = src.prepare(RECENT_KEYS_SQL).all(now() - RECENT_KEYS_MS).filter((r) => !known.get(r.id));
        const replies = readReplies(src, "unfinished", read, floor, unread);
        machines = await readMachines(src, batch, history);
        indexDb.exec("BEGIN IMMEDIATE");
        // One source's rows into the index; → where its sweep goes on.
        const indexPart = (row) => {
          if (_syncFault) _syncFault({ stream: "part", row });
          const r = upsertPart(row);
          counts.parts.indexed += r.indexed ? 1 : 0;
          counts.parts.unchanged += r.changed ? 0 : 1;
          counts.parts.extractionOmitted += r.omitted;
          counts.parts.byteTruncated += r.truncated ? 1 : 0;
        };
        const apply = (sweep, read, replies) => {
          const next = { v: 2, cycle: {}, head: {} };
          for (const name of Object.keys(STREAMS)) {
            const countsKey = name === "session" ? "sessions" : name === "message" ? "messages" : "parts";
            const { head, cycle, cycleAtEnd } = read[name];
            // Newest-first cycle rows first, then the head rows (older duplicates are hash-gated / idempotent).
            const rows = [...cycle, ...head];
            for (const row of rows) {
              if (name === "session") upsertSession(row, excluded);
              else if (name === "message") upsertMessage(row);
              else indexPart(row);
            }
            counts[countsKey].scanned += rows.length;
            if (name !== "part") counts[countsKey].upserted += rows.length;
            next.cycle[name] = advanceOrCycle(sweep.cycle[name], cycle, cycleAtEnd);
            next.head[name] = advanceHead(sweep, name, read[name]);
          }
          // read after the streams, so applied after them: the newest state wins
          for (const row of replies.messages) upsertMessage(row);
          for (const row of replies.parts) indexPart(row);
          return next;
        };
        // the store first: a conversation both hold ends up as OpenCode has it
        const nextStore = machines?.read ? apply(machines.sweep, machines.read, machines.replies) : null;
        const next = apply(sweep, read, replies);
        if (nextStore) {
          setMeta(indexDb, "sweep_store", JSON.stringify(nextStore));
          setMeta(indexDb, "unfinished_store", JSON.stringify(machines.replies.open));
          setMeta(indexDb, "store_written", JSON.stringify(machines.written));
        }
        setMeta(indexDb, "unfinished", JSON.stringify(replies.open));
        const cycled = new Set(metaJson(indexDb, CYCLED_KEY, []));
        for (const name of Object.keys(STREAMS)) if (read[name].cycleAtEnd) cycled.add(name);
        setMeta(indexDb, CYCLED_KEY, JSON.stringify([...cycled]));
        const rec = reconcileDeletions(src, machines?.src, machines?.failed === true);
        counts.parts.removed = rec.removed;
        counts.verifiedParts = rec.verified;
        setMeta(indexDb, "sweep", JSON.stringify(next));
        setMeta(indexDb, "synced_at", JSON.stringify(new Date(now()).toISOString()));
        indexDb.exec("COMMIT");
        const evicted = enforceSizeCap(indexDb);
        const totals = indexDb
          .prepare("SELECT count(*) AS total, sum(incomplete = 1 OR truncated = 1) AS incomplete FROM indexed_parts")
          .get();
        return {
          ...base,
          status: "ok",
          coverage: { mode: "fts-index", indexedParts: totals.total, incompleteParts: totals.incomplete ?? 0, eventual: true },
          sweep: next,
          scanned: counts,
          size: { liveBytes: liveBytes(indexDb), maxBytes, evictionFloor: evictionFloor(indexDb), evicted },
          // all of history has been read once (or only what fits under the size cap is kept)
          caughtUp: evictionFloor(indexDb) > 0 || Object.keys(STREAMS).every((name) => cycled.has(name)),
          newFull: machines?.more === true || [read, machines?.read].some((r) => r != null && Object.values(r).some((s) => s.more)),
        };
      } catch (e) {
        try {
          indexDb.exec("ROLLBACK");
        } catch {
          /* the owned connection stays; the next call retries cleanly */
        }
        const status = classifyError(e);
        console.error(`[transcriptSearchIndex] sync batch failed (${status}, nothing committed):`, e?.message ?? e);
        return { ...base, status, detail: `sync batch failed: ${e?.message ?? e}`, coverage: uncovered(), scanned: zeroCounts(), sweep: null };
      } finally {
        machines?.src?.close();
      }
    },

    /**
     * FIRST-PAGE ranked search over the index only. `anyTerms: true` ranks rows
     * matching ANY term (bm25), default requires every term; `directories` limits
     * hits to sessions in that set of directories ([] → no hits). Each hit also
     * carries `directory` and `at` (the source update time, ms). No pagination (a
     * `cursor` is rejected); `truncated`/`omittedCount` say when more
     * existed. Internal sessions are excluded from the authoritative
     * registry, independent of mirror progress. `withText`: only message text
     * rows of the ranked ones, each also carrying its stored `text` whole
     * (at most 8 KiB), in a larger response budget.
     */
    async search({ query, sessionId, projectId, directory, directories, anyTerms = false, includeInternal = false, limit, cursor, provenanceFilter: provenanceOverride, withText = false } = {}) {
      if (closed) return closedEnvelope("search");
      const base = baseEnvelope();
      const resolveProvenance = provenanceOverride ?? provenanceFilter;
      if (cursor != null) {
        return { ...base, status: "invalid_input", detail: "pagination is not supported by this PR (bounded first page only); cursor rejected", coverage: uncovered(), hits: [], truncated: false, omittedCount: 0 };
      }
      const parsed = anyTerms === true ? ftsAnyTermExpression(query) : ftsMatchExpression(query);
      if (!parsed.ok) {
        return { ...base, status: "invalid_input", detail: parsed.reason, coverage: uncovered(), hits: [], truncated: false, omittedCount: 0 };
      }
      // A SET of directories: only hits from sessions in one of them. An empty set
      // matches nothing (a caller that resolved "no allowed projects" must see no hits).
      let dirSet = null;
      if (directories != null) {
        if (!Array.isArray(directories) || directories.length > TRANSCRIPT_SEARCH_INDEX_LIMITS.searchDirectoriesMax) {
          return { ...base, status: "invalid_input", detail: `directories must be an array of at most ${TRANSCRIPT_SEARCH_INDEX_LIMITS.searchDirectoriesMax} paths`, coverage: uncovered(), hits: [], truncated: false, omittedCount: 0 };
        }
        dirSet = [...new Set(directories.filter((d) => typeof d === "string" && d !== ""))];
      }
      const cap = clampLimit(limit, TRANSCRIPT_SEARCH_INDEX_LIMITS.searchHitsDefault, TRANSCRIPT_SEARCH_INDEX_LIMITS.searchHitsMax);

      // The registry is resolved ALWAYS (authoritative labels + uniform
      // fail-closed), and used to FILTER unless the caller opts in.
      let registryInternal;
      try {
        registryInternal = new Set(await resolveProvenance());
      } catch (e) {
        return { ...base, status: "provenance_unavailable", detail: `provenance registry failed: ${e?.message ?? e}`, coverage: uncovered(), hits: [], truncated: false, omittedCount: 0 };
      }
      const filterInternal = includeInternal === false;

      const opened = await openIndex();
      if (closed) return closedEnvelope("search"); // close() during the open await wins
      if (opened.unsupported) return failEnvelope("unsupported", "node:sqlite unavailable on this runtime");
      if (!opened.db) return failEnvelope(opened.status, opened.detail);
      const indexDb = opened.db;

      if (dirSet !== null && dirSet.length === 0) {
        return { ...base, status: "ok", coverage: { mode: "fts-index", indexedParts: null, eventual: true, retrieval: "bounded-first-page" }, hits: [], truncated: false, omittedCount: 0 };
      }
      try {
        const filters = [
          [sessionId != null, "indexed_parts.session_id = ?", sessionId],
          [projectId != null, "indexed_sessions.project_id = ?", projectId],
          [directory != null, "indexed_sessions.directory = ?", directory],
          [dirSet !== null, "indexed_sessions.directory IN (SELECT value FROM json_each(?))", dirSet === null ? null : JSON.stringify(dirSet)],
        ].filter(([has]) => has);
        const where = ["indexed_evidence MATCH ?", ...filters.map(([, f]) => f)];
        const params = [parsed.expr, ...filters.map(([, , v]) => v)];
        const window = TRANSCRIPT_SEARCH_INDEX_LIMITS.searchScanWindow;
        const raw = rankedRows(indexDb, where, params, window, withText);
        const totals = indexDb
          .prepare("SELECT count(*) AS total, sum(incomplete = 1 OR truncated = 1) AS incomplete FROM indexed_parts")
          .get();
        const coverage = { mode: "fts-index", indexedParts: totals.total, incompleteParts: totals.incomplete ?? 0, eventual: true, retrieval: "bounded-first-page" };

        // AUTHORITATIVE registry exclusion — irrespective of mirror progress
        // (a part indexed before its session mirror row is still filtered).
        let hits = [];
        let filteredInternal = 0;
        for (const row of raw) {
          const isInternal = registryInternal.has(row.session_id) || row.mirror_provenance === "internal";
          if (isInternal && filterInternal) {
            filteredInternal++;
            continue;
          }
          if (withText && row.field !== "text") continue;
          hits.push({
            sessionId: row.session_id,
            messageId: row.message_id,
            partId: row.part_id,
            field: row.field,
            kind: row.field === "text" ? "text" : "tool",
            role: row.role ?? null,
            provenance: isInternal ? "internal" : row.mirror_provenance ?? "unclassified",
            timeUpdated: row.source_time ?? null,
            at: row.source_time ?? null,
            directory: row.directory ?? null,
            snippet: row.snip ?? "",
            ...(withText ? { text: row.body ?? "" } : {}),
          });
          if (hits.length >= cap) break;
        }

        // ONE authoritative budget on the SERIALIZED response (spec §4.2):
        // overflow drops TAIL hits. `omittedCount` counts EVERY matching row
        // not returned; `truncated` is honest; no cursor is fabricated.
        let omittedCount = Math.max(0, raw.length - filteredInternal - hits.length);
        let truncated = omittedCount > 0 || raw.length >= window;
        const serialized = () => byteLen(JSON.stringify({ hits }));
        const budget = withText ? TRANSCRIPT_SEARCH_INDEX_LIMITS.textResponseBudgetBytes : TRANSCRIPT_SEARCH_INDEX_LIMITS.responseBudgetBytes;
        while (hits.length > 0 && serialized() > budget) {
          hits.pop();
          omittedCount++;
          truncated = true;
        }
        return { ...base, status: "ok", coverage, hits, truncated, omittedCount };
      } catch (e) {
        const status = classifyError(e);
        console.error(`[transcriptSearchIndex] search failed (${status}):`, e?.message ?? e);
        return { ...base, status, detail: `search failed: ${e?.message ?? e}`, coverage: uncovered(), hits: [], truncated: false, omittedCount: 0 };
      }
    },

    /** Honest diagnostics: counts + sweep positions (used by tests/wiring). */
    async status() {
      if (closed) return closedEnvelope("status");
      const base = baseEnvelope();
      const opened = await openIndex();
      if (closed) return closedEnvelope("status"); // close() during the open await wins
      if (opened.unsupported) return failEnvelope("unsupported", "node:sqlite unavailable on this runtime");
      if (!opened.db) return failEnvelope(opened.status, opened.detail);
      const indexDb = opened.db;
      try {
        const count = (table) => indexDb.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
        const incomplete = indexDb.prepare("SELECT count(*) AS n FROM indexed_parts WHERE incomplete = 1 OR truncated = 1").get().n;
        return {
          ...base,
          status: "ok",
          counts: { sessions: count("indexed_sessions"), messages: count("indexed_messages"), parts: count("indexed_parts"), evidence: count("indexed_evidence"), incompleteParts: incomplete },
          sweep: sweepPosition(indexDb),
          size: { liveBytes: liveBytes(indexDb), maxBytes, evictionFloor: evictionFloor(indexDb) },
        };
      } catch (e) {
        return { ...base, status: "index_error", detail: `status failed: ${e?.message ?? e}` };
      }
    },
  };
}

// Test-only fault injection inside the sync transaction (throws roll
// everything back — pins "failed batch commits nothing").
let _syncFault = null;
export function _setSyncFault(fn) {
  _syncFault = fn;
}
