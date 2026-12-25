// boxReadContext.mjs — passive read-only historical context over opencode's own
// SQLite store: the three source-read operations — session discovery, bounded
// text/tool-evidence search, and the message neighborhood — behind box_read's
// `context_projects` / `context_search` / `context_around` verbs (boxRead.mjs).
//
// Invariants this module owns:
//   • TWO SOURCES. Tasks that ran on a machine are in the coordinator's store: when its file exists every read covers it
//     too (dbTasks `runOverFiles`), and `coverage.unreadable` names a source that couldn't be read.
//   • READ-ONLY. The only I/O is read-only handles: opencodeDb.mjs's and the db worker's
//     (`DatabaseSync(path, {readOnly:true})`, both sources). No table, index
//     or row is ever created/written in the source DB; no FTS index exists yet
//     (P1b) — every answer is a bounded direct source read, and `coverage`
//     says so honestly.
//   • OBSERVED IDENTITIES ONLY. Filters and outputs carry opencode's own
//     `project_id` / `workspace_id` verbatim as observed values, each marked
//     `projectMapping:"unmapped"` — the Manta-workspace mapping is explicitly
//     unresolved and id semantics are UNVERIFIED;
//     a DB projectID is NEVER surfaced
//     under a name like `workspaceId`, and no checkout/repo/worktree
//     semantics are inferred from it.
//   • NO SIDE EFFECTS. No prompt sends, no tmux/window/job creation, no
//     fetches — a passive read must never wake an agent (spec U04).
//   • HONEST DEGRADATION. `unsupported` (no node:sqlite on this runtime),
//     `source_unavailable` (no DB path / unreadable source — distinct from
//     unsupported, cause preserved through the accessor),
//     `reference_expired` (a stale/unknown session/message/part reference)
//     and `invalid_input` (bad caller arguments, including the forbidden
//     workspace-key filter) are distinct statuses. An empty result over a
//     healthy source is `status:"ok"` WITH coverage/observedAt — never a
//     fabricated "nothing happened" (spec U27).
//   • ONE AUTHORITATIVE BUDGET. The completed response's SERIALIZED size is
//     the only measure — no per-field parallel accounting, no slack guesses.
//     After each item is added, if the whole response exceeds 24 KiB the
//     item's designated text fields are bounded (serialized-aware, measured
//     on the completed response) and only if that cannot suffice is the item
//     omitted and counted — the walk then CONTINUES and the cursor rules
//     keep every older source row reachable. Stable IDs are never cut.
//   • SERIALIZER-INDEPENDENT MATCHING. Search candidates are selected on the
//     DECODED JSON fields (SQLite json_extract), never on raw stored JSON —
//     the stored form is serializer-dependent (`café` vs `caf\u00e9`, `\/`,
//     surrogate escapes); JS matching stays authoritative.
//   • BOUNDED. Server-side limits are enforced independently of caller
//     arguments: hit/message/part limits, keyset cursors that cannot repeat
//     rows and never end the walk while the scan window was full.

import { getDb, getDbOpenFailure, PART_SQL } from "./opencodeDb.mjs";
import { runDbTask } from "./dbOffload.mjs";
import { CONTEXT_LIMITS, byteLen, compactToBudget, envelope, markUnreadable, serializedBytes } from "./boxReadAnswer.mjs";
import { storeFile } from "../coordinator/store/readers.mjs";

export { CONTEXT_LIMITS };

// Wall-clock budget of one contextSearch scan or contextProjects read (both run in the db worker, off the event loop).
export const CONTEXT_SEARCH_BUDGET_MS = 20_000;

function invalidInput(detail) {
  return envelope("invalid_input", { detail, hits: [], sessions: [], messages: [], nextCursor: null, truncated: false, omittedCount: 0 });
}

// Honest degradation with the cause preserved: the accessor reports WHY the
// handle is null — a runtime without node:sqlite is `unsupported`, a missing
// or unreadable source is `source_unavailable`. Never collapsed.
function sourceUnavailable() {
  const cause = getDbOpenFailure();
  if (cause?.reason === "unsupported") {
    return envelope("unsupported", { detail: `node:sqlite unavailable on this runtime: ${cause.detail ?? "unknown"}`, hits: [], sessions: [], messages: [], nextCursor: null, truncated: false, omittedCount: 0 });
  }
  return envelope("source_unavailable", { detail: cause?.detail ?? "no opencode source database is available on this box", hits: [], sessions: [], messages: [], nextCursor: null, truncated: false, omittedCount: 0 });
}

// Clamp a caller limit into [1, max]; a non-number/<=0 argument falls back to
// the default (server-side limits are enforced regardless of caller args).
function clampLimit(value, dflt, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(Math.floor(n), max);
}

// Like clampLimit but ZERO is a valid explicit ask (e.g. `around` with
// before:0 after:0 = the anchor only). Negative/non-numeric → default.
function clampCount(value, dflt, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return dflt;
  return Math.min(Math.floor(n), max);
}

// Opaque keyset cursor: {v, t, i} (t = numeric time, i = id tiebreak),
// base64url-encoded. Order is always (time DESC, id DESC) — a strict keyset,
// so pages can never repeat a row.
function encodeCursor(t, i) {
  return Buffer.from(JSON.stringify({ v: 1, t, i }), "utf8").toString("base64url");
}

// Returns {ok, t, i} or {ok:false} — never throws on caller garbage.
function decodeCursor(raw) {
  if (typeof raw !== "string" || raw === "") return { ok: false };
  try {
    const obj = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (obj?.v !== 1 || typeof obj.t !== "number" || typeof obj.i !== "string") return { ok: false };
    return { ok: true, t: obj.t, i: obj.i };
  } catch {
    return { ok: false };
  }
}

// Pure: the forbidden-input guard. Project identity mapping is unresolved;
// callers pass OBSERVED source values (projectId/directory/sessionId). A
// `workspaceId` (or `workspaceID`) key — the exact conflation the map §4
// corrected — is rejected explicitly instead of being silently reinterpreted.
function hasForbiddenWorkspaceKey(input) {
  return input != null && typeof input === "object" && (input.workspaceId != null || input.workspaceID != null);
}

// The session columns every read returns, verbatim from the source.
const SESSION_COLS = "id, parent_id, project_id, workspace_id, directory, title, time_created, time_updated, time_archived";

// Pure: an observed source row → the session record. Identity fields keep the
// DB's own names/meaning (`projectId` ← project_id, semantics UNVERIFIED per
// the revised map); `projectMapping` is always the explicit "unmapped" marker
// (never a Manta workspace id, no checkout/repo inference).
function sessionRecord(row) {
  return {
    id: row.id,
    parentSessionId: row.parent_id ?? null,
    projectId: row.project_id ?? null,
    workspaceId: row.workspace_id ?? null,
    directory: row.directory ?? null,
    title: typeof row.title === "string" ? row.title : null,
    archived: row.time_archived != null,
    timeCreated: row.time_created ?? null,
    timeUpdated: row.time_updated ?? null,
    timeArchived: row.time_archived ?? null,
    projectMapping: "unmapped",
  };
}

function queryFailed(e) {
  console.error("[boxReadContext] source read failed:", e?.message ?? e);
  return envelope("source_unavailable", { detail: `source read failed: ${e?.message ?? e}`, hits: [], sessions: [], messages: [], nextCursor: null, truncated: false, omittedCount: 0 });
}

// Cursor rules shared by the two paginated ops: an output-cap early break
// leaves unconsumed candidates — the cursor stays at the last EMITTED item so
// they remain reachable. Items omitted by the budget compaction must stay
// reachable too: the cursor then also points at the last EMITTED item, so the
// next page retries them with a fresh budget (or, with nothing emitted,
// advances past the last consumed row — never a false end). A FULL scan
// window with nothing omitted advances the cursor past the last CONSUMED row
// — even a fully-discarded page continues the walk. A smaller window with
// nothing omitted means the source is exhausted — the walk ends here.
function finishPage(result, { earlyBreak, rows, emitted, timeKey, idKey, emittedTimeKey, emittedIdKey }) {
  const windowFull = rows.length === CONTEXT_LIMITS.scanLimit;
  const anyOmitted = emitted.length < rows.length;
  const lastEmitted = emitted[emitted.length - 1];
  const lastConsumed = rows[rows.length - 1];
  result.truncated = result.truncated || earlyBreak || windowFull || anyOmitted;
  result.omittedCount = Math.max(0, rows.length - emitted.length);
  const lastEmittedCursor = lastEmitted ? encodeCursor(lastEmitted[emittedTimeKey] ?? 0, lastEmitted[emittedIdKey]) : null;
  const lastConsumedCursor = lastConsumed ? encodeCursor(lastConsumed[timeKey] ?? 0, lastConsumed[idKey]) : null;
  result.nextCursor = earlyBreak
    ? lastEmittedCursor
    : anyOmitted
      ? (lastEmittedCursor ?? lastConsumedCursor)
      : windowFull
        ? lastConsumedCursor
        : null;
  return result;
}

// A source stopped before its end: the page says so and, unless it already has a cursor, goes on from there.
function continueFrom(result, after) {
  if (!after) return;
  result.truncated = true;
  result.nextCursor ??= encodeCursor(after.t, after.i);
}

// ---------------------------------------------------------------------------
// 1. listSessions — discover ALL historical sessions (incl. closed/archived
//    and child sessions; there is no live-window requirement — the source DB
//    is the only thing consulted).
// ---------------------------------------------------------------------------

export async function contextProjects({
  projectId,
  directory,
  includeArchived = true,
  limit,
  cursor,
  ...rest
} = {}) {
  if (hasForbiddenWorkspaceKey(rest)) {
    return invalidInput("project identity mapping is unresolved; pass observed projectId/directory, never a Manta workspace key");
  }
  const cap = clampLimit(limit, CONTEXT_LIMITS.sessionsDefault, CONTEXT_LIMITS.sessionsMax);
  let cur = null;
  if (cursor != null) {
    const d = decodeCursor(cursor);
    if (!d.ok) return invalidInput("cursor is not a valid context cursor");
    cur = d;
  }

  if (!(await getDb()) && !storeFile()) return sourceUnavailable();

  try {
    const where = [];
    const params = [];
    if (projectId != null) {
      where.push("project_id = ?");
      params.push(projectId);
    }
    if (directory != null) {
      where.push("directory = ?");
      params.push(directory);
    }
    if (includeArchived === false) where.push("time_archived IS NULL");
    if (cur) {
      where.push("((time_updated < ?) OR (time_updated = ? AND id < ?))");
      params.push(cur.t, cur.t, cur.i);
    }
    const sql = `SELECT ${SESSION_COLS} FROM session_v2 ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY time_updated DESC, id DESC LIMIT ?`;
    // no index serves this order, so the whole table is read: in the db worker, never on the event loop
    const { rows, after, unreadable } = await runDbTask("historySessions", { sql, params, limit: CONTEXT_LIMITS.scanLimit, budgetMs: CONTEXT_SEARCH_BUDGET_MS }, { store: true });

    const result = markUnreadable({ ...envelope("ok"), sessions: [], truncated: false, omittedCount: 0, nextCursor: null }, unreadable);
    let earlyBreak = false;
    for (const row of rows) {
      if (result.sessions.length >= cap) {
        earlyBreak = true;
        break;
      }
      result.sessions.push(sessionRecord(row));
    }
    // ONE authoritative compaction, iterated until the WHOLE completed
    // response — cursor included — fits: bound escape-heavy titles and
    // directories first (measured on the completed response); drop tail
    // sessions only when no bound suffices. Each omission is counted and
    // stays retry-reachable via the cursor rules.
    const page = { earlyBreak, rows, emitted: result.sessions, timeKey: "time_updated", idKey: "id", emittedTimeKey: "timeUpdated", emittedIdKey: "id" };
    let guard = 16;
    while (guard-- > 0) {
      compactToBudget(
        result,
        result.sessions.slice().reverse().map((rec) => ({
          fields: [
            { obj: rec, field: "title" },
            { obj: rec, field: "directory" },
          ],
          item: rec,
          pop: () => result.sessions.pop(),
        })),
      );
      finishPage(result, page);
      if (serializedBytes(result) <= CONTEXT_LIMITS.textBudgetBytes) break;
    }
    continueFrom(result, after);
    return result;
  } catch (e) {
    if (e?.code === "no_db") return sourceUnavailable();
    return queryFailed(e);
  }
}

// ---------------------------------------------------------------------------
// 2. search — bounded text + tool-evidence search over the source parts.
//    Text parts contribute the classic pre/match/post snippet; tool parts
//    contribute evidence (tool name / input / output) with the field that
//    matched. One hit per part. Ordering is (time_created DESC, id DESC) with
//    a strict keyset cursor — pages never repeat a hit.
//
//    Candidate selection is SERIALIZER-INDEPENDENT: the DECODED JSON fields
//    are matched in SQL (json_extract + instr, case-folded like LIKE's ASCII
//    semantics), never the raw stored JSON — whose escape form depends on the
//    writer (`café` vs `caf\u00e9`, `\/`, surrogate pairs). JS matching stays
//    authoritative. Parameterized only; no FTS, no index changes.
// ---------------------------------------------------------------------------

// The decoded-field candidate predicate. json_valid guards malformed rows;
// COALESCE keeps NULL extracts out of the OR chain.
// Candidate selection matches the DECODED JSON atoms (json_tree), never the
// raw stored bytes and never a re-serialization of structured values — the
// stored escape form is writer-dependent (`café` vs `caf\u00e9`, `\/`,
// surrogate pairs), and json_extract on a nested object returns that object's
// JSON text, not its decoded inner strings. json_tree yields every scalar
// atom decoded, whatever serializer wrote the row. ASCII-case-folded, like
// the previous LIKE semantics; parameterized; no FTS, no index changes.
// The SINGLE eligibility rule, shared by row-candidacy and first-pick and
// mirrored by matchedFieldOf: an atom is eligible iff its fullkey belongs to
// an explicit allowed path class FOR THE PART'S TYPE. For tool parts the
// completed-evidence contract is state.output; state.metadata.output — the
// streaming transient — is intentionally excluded from that contract (it
// may still appear in some stored rows, so it is simply not an eligible
// evidence class). Text parts contribute exactly $.text (never reasoning or
// metadata); tool parts contribute exactly $.tool, or $.state.input /
// $.state.output as a scalar or a descendant (exact prefix plus a '.'/'
// [' boundary — a bare startswith would wrongly admit $.state.inputSummary).
const ELIGIBLE_PATH_CLASSES = Object.freeze([
  Object.freeze({ partType: "text", fullkey: "$.text", field: "text" }),
  Object.freeze({ partType: "tool", fullkey: "$.tool", field: "tool_name" }),
  Object.freeze({ partType: "tool", fullkey: "$.state.input", descendants: true, field: "input" }),
  Object.freeze({ partType: "tool", fullkey: "$.state.output", descendants: true, field: "output" }),
]);

// Pure (aligned with the SQL below): the field of an eligible fullkey, or
// null for any path outside the explicit classes — the caller rejects it.
// A descendant requires the CASE-SENSITIVE exact prefix AND a boundary
// separator right after it ('.' or '[') — checking the boundary character
// alone accepts same-offset decoys like $.metadata.xy.note.
function matchedFieldOf(fullkey) {
  if (typeof fullkey !== "string") return null;
  for (const c of ELIGIBLE_PATH_CLASSES) {
    if (fullkey === c.fullkey) return c.field;
    if (!c.descendants) continue;
    if (!fullkey.startsWith(c.fullkey)) continue;
    const boundary = fullkey[c.fullkey.length];
    if (boundary === "." || boundary === "[") return c.field;
  }
  return null;
}

// The eligibility predicate over one json_tree atom alias, emitted from the
// same class list the JS helper mirrors.
function eligibleAtomSql(atomAlias) {
  const byType = new Map();
  for (const c of ELIGIBLE_PATH_CLASSES) {
    if (!byType.has(c.partType)) byType.set(c.partType, []);
    // Exact prefix AND following boundary ('.' or '[') — the prefix check is
    // a substr equality against the literal class constant (code-owned, so
    // the inline literal is parameter-safe), never a startswith.
    const len = c.fullkey.length;
    let clause = `${atomAlias}.fullkey = '${c.fullkey}'`;
    if (c.descendants) {
      clause = `(${clause} OR (substr(${atomAlias}.fullkey, 1, ${len}) = '${c.fullkey}' AND substr(${atomAlias}.fullkey, ${len + 1}, 1) IN ('.', '[')))`;
    }
    byType.get(c.partType).push(clause);
  }
  const whens = [...byType.entries()].map(([type, clauses]) => `WHEN '${type}' THEN ${clauses.join(" OR ")}`);
  return `(CASE json_extract(p.data, '$.type') ${whens.join(" ")} ELSE 0 END)`;
}

// Row candidacy: a decoded atom that matches AND is eligible.
const DECODED_MATCH_SQL = `(
  json_valid(p.data) AND EXISTS (
    SELECT 1 FROM json_tree(p.data) jt
    WHERE jt.type NOT IN ('object', 'array')
      AND instr(lower(COALESCE(jt.value, '')), lower(?)) > 0
      AND ${eligibleAtomSql("jt")}
  )
)`;
// The FIRST matching ELIGIBLE decoded atom (document order) — its fullkey
// names the field (part+field provenance) and json_extract decodes the
// value. Eligibility is applied BEFORE picking, so a metadata/reasoning
// atom can never shadow the true output. The candidate handed to JS is this
// bound matched atom itself — not a capped client-side traversal.
const MATCHED_ATOM_SQL = `(
  SELECT a.fullkey FROM json_tree(p.data) a
  WHERE a.type NOT IN ('object', 'array')
    AND instr(lower(COALESCE(a.value, '')), lower(?)) > 0
    AND ${eligibleAtomSql("a")}
  ORDER BY a.id LIMIT 1
)`;

// Pure: build one hit from a source row + its parsed part/message. The
// snippet is assembled unbounded here; the authoritative completed-response
// budget bounds it after the push.
function buildHit(row, part, msg, q, query) {
  let role = "assistant";
  if (msg && typeof msg === "object" && msg.role === "user") role = "user";

  // The candidate is the BOUND MATCHED atom derived from SQL json_tree —
  // tied to its part and field, aligned across serializer escape forms and
  // nested structures, bounded by the SQL LIMIT (never a huge JS tree walk).
  // Part-shape filters (synthetic/ignored text) still apply — they are
  // properties of the part, not of query matching.
  if (part.type === "text" && (part.synthetic || part.ignored)) return null;
  const matched = row.match_value == null ? "" : String(row.match_value);
  const idx = matched.toLowerCase().indexOf(q);
  if (matched === "" || idx < 0) return null;
  const field = matchedFieldOf(row.match_fullkey);
  if (field == null) return null; // unknown path class — rejected, never guessed

  const hit = {
    sessionId: row.session_id,
    messageId: row.message_id,
    partId: row.part_id,
    role,
    kind: part.type === "tool" ? "tool" : "text",
    timeCreated: row.time_created ?? null,
    projectMapping: "unmapped",
  };
  if (part.type === "tool") {
    hit.tool = { name: typeof part.tool === "string" ? part.tool : null, status: part.state?.status ?? null, matchedField: field };
  }

  const start = Math.max(0, idx - 60);
  const clean = (s) => s.replace(/\s+/g, " ");
  hit.snippet = {
    pre: clean((start > 0 ? "…" : "") + matched.slice(start, idx)),
    match: clean(matched.slice(idx, idx + query.length)),
    post: clean(matched.slice(idx + query.length, idx + query.length + 200)),
  };
  return { hit, fieldBytes: byteLen(matched) };
}

export async function contextSearch({ query, projectId, directory, sessionId, limit, cursor, budgetMs, ...rest } = {}) {
  if (hasForbiddenWorkspaceKey(rest)) {
    return invalidInput("project identity mapping is unresolved; pass observed projectId/directory/sessionId, never a Manta workspace key");
  }
  const q = typeof query === "string" ? query : "";
  if (q.trim() === "") return invalidInput("query must be a non-empty string");
  const cap = clampLimit(limit, CONTEXT_LIMITS.searchHitsDefault, CONTEXT_LIMITS.searchHitsMax);
  let cur = null;
  if (cursor != null) {
    const d = decodeCursor(cursor);
    if (!d.ok) return invalidInput("cursor is not a valid context cursor");
    cur = d;
  }

  if (!(await getDb()) && !storeFile()) return sourceUnavailable();

  try {
    // Placeholder order: the two MATCHED_ATOM_SQL subqueries in the SELECT
    // list bind first, then the WHERE's EXISTS, then the filter placeholders.
    const where = [DECODED_MATCH_SQL];
    const params = [q, q, q];
    if (projectId != null) {
      where.push("s.project_id = ?");
      params.push(projectId);
    }
    if (directory != null) {
      where.push("s.directory = ?");
      params.push(directory);
    }
    if (sessionId != null) {
      where.push("p.session_id = ?");
      params.push(sessionId);
    }
    if (cur) {
      where.push("((p.time_created < ?) OR (p.time_created = ? AND p.id < ?))");
      params.push(cur.t, cur.t, cur.i);
    }
    const sql = `
      SELECT p.id AS part_id, p.session_id, p.message_id, p.time_created,
             p.data AS part_data, json_object('role', p.role) AS msg_data,
             json_extract(p.data, ${MATCHED_ATOM_SQL}) AS match_value,
             ${MATCHED_ATOM_SQL} AS match_fullkey
      FROM ${PART_SQL} p
      LEFT JOIN session_v2 s ON s.id = p.session_id
      WHERE ${where.join(" AND ")} /*RANGE*/
      ORDER BY p.time_created DESC, p.id DESC`;
    // The decoded-atom match walks json_tree of every candidate part — it cannot be
    // answered from an index, so over a multi-GB history it is a multi-minute scan.
    // It runs in the db worker, newest time-window first, under a hard budget; a
    // scan that runs out of budget returns what it found with `truncated:true` and a
    // cursor that resumes below the last window it read.
    const scan = await runDbTask("windowedRows", {
      sql,
      params,
      limit: CONTEXT_LIMITS.scanLimit,
      from: cur?.t, // a next page starts its windows where the last one stopped
      sessionId: sessionId ?? undefined,
      windowMessages: 50,
      // A caller may only SHORTEN the budget, never extend it.
      budgetMs: Math.min(Number.isFinite(budgetMs) ? budgetMs : CONTEXT_SEARCH_BUDGET_MS, CONTEXT_SEARCH_BUDGET_MS),
    }, { store: true });
    const rows = scan.rows;

    const result = markUnreadable({ ...envelope("ok"), hits: [], truncated: false, omittedCount: 0, nextCursor: null }, scan.unreadable);
    let earlyBreak = false;
    for (const row of rows) {
      if (result.hits.length >= cap) {
        earlyBreak = true;
        break;
      }
      let part;
      let msg;
      try {
        part = JSON.parse(row.part_data);
        msg = JSON.parse(row.msg_data);
      } catch {
        continue;
      }
      const built = buildHit(row, part, msg, q.toLowerCase(), q);
      if (!built) continue;
      result.hits.push(built.hit);
      // Non-enumerable: the full matched-field size for the omitted-size
      // metadata if the budget bounds this hit's snippet.
      Object.defineProperty(built.hit, "_fieldBytes", { value: built.fieldBytes, enumerable: false });
    }
    // ONE authoritative compaction, iterated until the WHOLE completed
    // response — cursor included — fits: bound snippet `match` segments first
    // (metadata names the FULL matched field); drop tail hits only when no
    // bound suffices. Each omission is counted and stays retry-reachable via
    // the cursor rules.
    const page = { earlyBreak, rows, emitted: result.hits, timeKey: "time_created", idKey: "part_id", emittedTimeKey: "timeCreated", emittedIdKey: "partId" };
    let guard = 16;
    while (guard-- > 0) {
      compactToBudget(
        result,
        result.hits.slice().reverse().map((hit) => ({
          fields: [{ obj: hit.snippet, field: "match", sourceBytes: hit._fieldBytes, markerObj: hit, prefix: "match" }],
          item: hit,
          pop: () => result.hits.pop(),
        })),
      );
      finishPage(result, page);
      if (serializedBytes(result) <= CONTEXT_LIMITS.textBudgetBytes) break;
    }
    // Budget exhausted before the history was: say so, and make the rest reachable. Over both sources the merge says where (`after`).
    continueFrom(result, scan.after ?? (!scan.complete && !scan.limited ? { t: (scan.resumeAt ?? 0) + 1, i: "" } : null));
    return result;
  } catch (e) {
    if (e?.code === "no_db") return sourceUnavailable();
    return queryFailed(e);
  }
}

// ---------------------------------------------------------------------------
// 3. around — the chronological text/tool-evidence neighborhood of one
//    message, with stable source IDs. before/after are message-granular,
//    ZERO is a valid explicit ask (anchor only), and the 40-message cap
//    INCLUDES the anchor (39 neighbors max). Part reads are bounded per
//    message; `partId` anchors the anchor message's part window on that exact
//    part — the contract a search hit uses to fetch its evidence even when
//    the part lies beyond the first bounded read.
// ---------------------------------------------------------------------------

export async function contextAround({ sessionId, messageId, partId, before, after } = {}) {
  if (typeof sessionId !== "string" || sessionId === "" || typeof messageId !== "string" || messageId === "") {
    return invalidInput("sessionId and messageId are required source references");
  }
  if (partId != null && (typeof partId !== "string" || partId === "")) {
    return invalidInput("partId must be a source part id when provided");
  }
  // Server-side clamp: before/after default to 5 each, ZERO is a valid
  // explicit ask (anchor only), and the 40-message cap INCLUDES the anchor —
  // at most 39 neighbors per request (spec §4.2). `after` absorbs whatever
  // slack `before` could not use, so an over-ask fills the cap when the
  // source allows it.
  const maxNeighbors = CONTEXT_LIMITS.aroundMessagesMax - 1;
  const useBefore = Math.min(clampCount(before ?? CONTEXT_LIMITS.aroundBeforeDefault, CONTEXT_LIMITS.aroundBeforeDefault, maxNeighbors), maxNeighbors);

  if (!(await getDb()) && !storeFile()) return sourceUnavailable();

  try {
    // Read AND built in the db worker: a window can hold many MB of tool output, and parsing and trimming it
    // here would stall every client. Only the finished answer, within the budget, comes back.
    const { answer } = await runDbTask(
      "messagesAround",
      {
        columns: SESSION_COLS,
        sessionId,
        messageId,
        partId,
        before: useBefore,
        after: Math.min(clampCount(after ?? CONTEXT_LIMITS.aroundAfterDefault, CONTEXT_LIMITS.aroundAfterDefault, maxNeighbors), maxNeighbors),
        maxNeighbors,
        partsPerMessage: CONTEXT_LIMITS.partsPerMessageMax,
      },
      { store: true, lane: "user" },
    );
    return answer;
  } catch (e) {
    if (e?.code === "no_db") return sourceUnavailable();
    return queryFailed(e);
  }
}
