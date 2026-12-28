// Request-owned metadata, independent of the job/transcript retention windows.
// No network, model, git or launch I/O takes place in a transaction. The engine
// supplies verified human/call/collector facts; this is NOT a model ingestion API.
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";
import { SLUG_RE } from "../knowledge/identity.mjs";
import { RequestError, refuse, requireObject, requireString } from "./errors.mjs";
import { copyStoreBeforeV3, migrateEvidenceToV3, rebuildJournalV3 } from "./schema3.mjs";
import { migrateToV4 } from "./schema4.mjs";
import { ensureWorkSchema } from "../work/schema.mjs";
import { ensureArtifactSchema } from "../work/artifactSchema.mjs";
import { ensureContextSchema } from "../work/contextSchema.mjs";

export const REQUEST_SCHEMA_VERSION = 4;
/** The only kinds of evidence tracking records: plain facts, none of which unlocks, blocks or closes anything. */
export const EVIDENCE_KINDS = Object.freeze(["code-version", "report", "work-ended", "ended-uncommitted", "legacy"]);
const RUNNING = new Set(["prepared", "launching", "started"]);
// What one attribution question offers, and how far back messages are read (as far as a launch looks, `attachTarget`).
const ATTRIBUTION_OFFER = 20;
const ATTRIBUTION_WINDOW = 50;
const json = JSON.stringify;
const parse = (value) => JSON.parse(value);
const hash = (value) => createHash("sha256").update(canonical(value)).digest("hex");
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${json(k)}:${canonical(value[k])}`).join(",")}}`;
  return json(value);
}
const mint = (prefix) => `${prefix}_${randomUUID()}`;
const refOf = (r) => ({ projectSlug: r.project_slug, requestId: r.id });
function exactSpan(text, span) {
  requireObject(span, ["userMessageId", "start", "end", "quote"]);
  requireString(span.userMessageId, 200);
  if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start || span.end > text.length || text.slice(span.start, span.end) !== span.quote) refuse("SOURCE_AMBIGUOUS", "Call request_context and pass the exact source span", 400);
}

/** Lazy factory: construction never creates a store. Unsupported/corrupt/newer
 * schemas throw on use; they are never replaced with an empty database. */
export function createRequestStore({ path = statePath("requests", "state.sqlite"), now = Date.now, onCommit = () => {}, copyStore = copyStoreBeforeV3 } = {}) {
  let db;
  function open() {
    if (db) return db;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
    const d = new DatabaseSync(path);
    try {
      d.exec("PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON");
      let version = Number(d.prepare("PRAGMA user_version").get().user_version);
      if (version > REQUEST_SCHEMA_VERSION) refuse("unsupported_version", "Request tracking needs a newer box version", 503);
      let created = false;
      if (version === 0) {
        created = true;
        // A pre-existing foreign SQLite file is not a blank tracking store.
        if (d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get()) refuse("tracking_unavailable", "Request tracking couldn't read its store", 503);
        d.exec(`BEGIN IMMEDIATE;
          CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, cursor_key TEXT NOT NULL);
          CREATE TABLE enrollment (id TEXT PRIMARY KEY, root_session TEXT NOT NULL UNIQUE, project_slug TEXT NOT NULL, enabled INTEGER NOT NULL, since_at INTEGER NOT NULL);
          CREATE TABLE session_scope (session_id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollment(id));
          CREATE TABLE source (message_id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollment(id), session_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL, input_hash TEXT NOT NULL, classification TEXT, classification_hash TEXT);
          CREATE INDEX source_enrollment ON source(enrollment_id, created_at, message_id);
          CREATE TABLE request (id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollment(id), project_slug TEXT NOT NULL, revision INTEGER NOT NULL, record_revision INTEGER NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, source_span TEXT NOT NULL, source_session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
          CREATE INDEX request_enrollment ON request(enrollment_id, updated_at DESC, id);
          CREATE TABLE request_revision (request_id TEXT NOT NULL REFERENCES request(id), revision INTEGER NOT NULL, source_span TEXT NOT NULL, source_session TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, PRIMARY KEY(request_id,revision));
          CREATE TABLE operation (id TEXT PRIMARY KEY, producer_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL, enrollment_id TEXT NOT NULL REFERENCES enrollment(id), request_id TEXT REFERENCES request(id), request_revision INTEGER, source_span TEXT NOT NULL, intent TEXT NOT NULL, agent TEXT NOT NULL, status TEXT NOT NULL, attempt_id TEXT, child_session_id TEXT, job_id TEXT, launch_message_id TEXT, result_message_id TEXT);
          CREATE INDEX operation_scope ON operation(enrollment_id,request_id,request_revision,agent,status);
          CREATE TABLE attempt (id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE REFERENCES operation(id), request_id TEXT NOT NULL REFERENCES request(id), request_revision INTEGER NOT NULL, session_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL, inputs TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER);
          CREATE TABLE evidence (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL REFERENCES request(id), request_revision INTEGER NOT NULL, attempt_id TEXT REFERENCES attempt(id), source_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL, kind TEXT NOT NULL, recorded_at INTEGER NOT NULL, data TEXT NOT NULL);
          CREATE INDEX evidence_request ON evidence(request_id,seq);
          CREATE TABLE evidence_ref (evidence_id TEXT NOT NULL REFERENCES evidence(id), referenced_id TEXT NOT NULL REFERENCES evidence(id), PRIMARY KEY(evidence_id,referenced_id));
          PRAGMA user_version=3;
        `);
        d.prepare("INSERT INTO meta VALUES (1,0,?)").run(randomBytes(32).toString("hex"));
        d.exec("COMMIT");
        version = 3; // a new store is created at the last schema 3 shape and then takes the same step to 4 an old one does
      }
      // An older store is rewritten only after a one-time safety copy exists; without one nothing is changed and tracking reports an error.
      // A store older than 3 is copied once, before everything (that copy holds the store as it was); a store at 3 is copied before the
      // step to 4; a store this call just created holds nothing to lose.
      if (version === 1 || version === 2) copyStore(d, path, { now });
      else if (version === 3 && !created) copyStore(d, path, { now, tag: "pre-v4" });
      if (version === 1) {
        // Schema 2 retired the hard-coded workflow stage. Every other column of an existing row is kept; only the stage label goes.
        // One transaction: a failure rolls back (the catch below closes the connection) and the store stays at version 1.
        d.exec(`BEGIN IMMEDIATE;
          DROP INDEX IF EXISTS operation_scope;
          ALTER TABLE operation DROP COLUMN stage;
          ALTER TABLE attempt DROP COLUMN stage;
          CREATE INDEX operation_scope ON operation(enrollment_id,request_id,request_revision,agent,status);
          PRAGMA user_version=2;
          COMMIT;`);
        version = 2;
      }
      if (version === 2) {
        // Schema 3 keeps plain facts only (see schema3.mjs). One transaction: a failure rolls back and the store stays at 2.
        d.exec("BEGIN IMMEDIATE");
        try { migrateEvidenceToV3(d, hash); rebuildJournalV3(d); d.exec("PRAGMA user_version=3; COMMIT"); } catch (e) { d.exec("ROLLBACK"); throw e; }
        version = 3;
      }
      if (version === 3) {
        // Schema 4 adds the tracker's tables and rebuilds `operation` (nullable enrollment and source, a producer kind). Foreign keys are
        // off for the rebuild (SQLite cannot change that inside a transaction) and checked before it commits. One transaction: a failure
        // rolls back and the store stays at 3.
        d.exec("PRAGMA foreign_keys=OFF");
        try {
          d.exec("BEGIN IMMEDIATE");
          try {
            migrateToV4(d);
            if (d.prepare("PRAGMA foreign_key_check").all().length) throw new RequestError("tracking_unavailable", "Request tracking couldn't read its store", 503);
            d.exec("PRAGMA user_version=4; COMMIT");
          } catch (e) { d.exec("ROLLBACK"); throw e; }
        } finally { d.exec("PRAGMA foreign_keys=ON"); }
        version = 4;
      }
      d.prepare("SELECT revision,cursor_key FROM meta WHERE id=1").get();
      // Additive pilot tables: existing v1 checkpoint stores converge on first
      // open. Never touch the OpenCode database or reset an existing journal.
      d.exec(`CREATE TABLE IF NOT EXISTS request_delivery (kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
        CREATE TABLE IF NOT EXISTS request_tracking (enrollment_id TEXT PRIMARY KEY, state TEXT NOT NULL, message TEXT);
        CREATE TABLE IF NOT EXISTS tracker_note (project_slug TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL, told_at INTEGER, PRIMARY KEY(project_slug, key));
        CREATE TABLE IF NOT EXISTS tracker_wait (dispatch_id TEXT PRIMARY KEY, kind TEXT NOT NULL, reason TEXT NOT NULL, since INTEGER NOT NULL, last_at INTEGER NOT NULL, noted_at INTEGER);
        CREATE TABLE IF NOT EXISTS tracker_limit (dispatch_id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, provider TEXT NOT NULL, provider_label TEXT NOT NULL, resets_at INTEGER NOT NULL, told_at INTEGER, parked_at INTEGER);
        CREATE TABLE IF NOT EXISTS tracker_limit_post (project_slug TEXT NOT NULL, provider TEXT NOT NULL, resets_at INTEGER NOT NULL, provider_label TEXT NOT NULL, last_post_at INTEGER, posts INTEGER NOT NULL DEFAULT 0, items TEXT NOT NULL DEFAULT '[]', until_at INTEGER NOT NULL, reset_posted_at INTEGER, PRIMARY KEY(project_slug, provider, resets_at));
        CREATE TABLE IF NOT EXISTS tracker_lead_post (message_id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, kind TEXT NOT NULL, item_id TEXT, text TEXT NOT NULL, at INTEGER NOT NULL, sent_at INTEGER);
        CREATE TABLE IF NOT EXISTS request_checkpoint (session_id TEXT PRIMARY KEY, bookmark TEXT, coverage TEXT NOT NULL DEFAULT 'current');
        CREATE TABLE IF NOT EXISTS request_intake_fact (message_id TEXT PRIMARY KEY, positive_user INTEGER NOT NULL DEFAULT 0, acceptance TEXT NOT NULL DEFAULT 'reserved');
        CREATE TABLE IF NOT EXISTS request_extraction (job_key TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, input TEXT NOT NULL, output TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS request_extraction_due ON request_extraction(done,next_at);
        CREATE INDEX IF NOT EXISTS request_extraction_source ON request_extraction(enrollment_id,kind,source_id);
        CREATE TABLE IF NOT EXISTS request_completed (session_id TEXT NOT NULL, message_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session_id,message_id));
        CREATE TABLE IF NOT EXISTS request_answer_context (session_id TEXT NOT NULL,message_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(session_id,message_id));
        CREATE TABLE IF NOT EXISTS request_clarification (id TEXT PRIMARY KEY,enrollment_id TEXT NOT NULL,message_id TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,quote TEXT NOT NULL,request_id TEXT,request_revision INTEGER,resolver_message_id TEXT,resolver_span TEXT,UNIQUE(message_id,start,end));
        CREATE INDEX IF NOT EXISTS request_clarification_scope ON request_clarification(enrollment_id,request_id);
        CREATE TABLE IF NOT EXISTS request_scope_pending (session_id TEXT PRIMARY KEY, since_at INTEGER NOT NULL, message_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS request_unfinished (session_id TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(session_id,message_id));
        CREATE TABLE IF NOT EXISTS request_segment (session_id TEXT PRIMARY KEY, segment_id TEXT);
        CREATE TABLE IF NOT EXISTS request_message_scope (session_id TEXT NOT NULL,message_id TEXT NOT NULL,segment_id TEXT,type TEXT NOT NULL,tool_calls TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(session_id,message_id));
        CREATE INDEX IF NOT EXISTS request_message_segment ON request_message_scope(session_id,segment_id);
        CREATE TABLE IF NOT EXISTS request_receipt (id TEXT PRIMARY KEY, producer_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL, enrollment_id TEXT NOT NULL, request_id TEXT, request_revision INTEGER, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS request_receipt_scope ON request_receipt(enrollment_id,request_id);
        CREATE TABLE IF NOT EXISTS request_answer (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL, request_revision INTEGER NOT NULL, source_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS request_answer_scope ON request_answer(request_id,seq);
        CREATE TABLE IF NOT EXISTS request_mutation (id TEXT PRIMARY KEY, input_hash TEXT NOT NULL, result TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS request_label (request_id TEXT PRIMARY KEY, implicit INTEGER NOT NULL DEFAULT 0, project TEXT, explicit INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS request_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, type TEXT NOT NULL, item_id TEXT NOT NULL, UNIQUE(type,item_id));
        CREATE TABLE IF NOT EXISTS ask (id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, now_text TEXT, now_at INTEGER, result TEXT, link TEXT, reason TEXT, home_session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER);
        CREATE INDEX IF NOT EXISTS ask_scope ON ask(project_slug,state,updated_at);
        CREATE TABLE IF NOT EXISTS ask_message (message_id TEXT NOT NULL, ask_id TEXT NOT NULL, session_id TEXT NOT NULL, how TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(message_id,ask_id));
        CREATE INDEX IF NOT EXISTS ask_message_ask ON ask_message(ask_id);
        CREATE TABLE IF NOT EXISTS ask_link (kind TEXT NOT NULL, ref TEXT NOT NULL, ask_id TEXT NOT NULL, from_session TEXT NOT NULL, how TEXT NOT NULL, wanted TEXT, now_text TEXT, at INTEGER NOT NULL, PRIMARY KEY(kind,ref));
        CREATE INDEX IF NOT EXISTS ask_link_ask ON ask_link(ask_id);
        CREATE INDEX IF NOT EXISTS ask_link_recent ON ask_link(kind,at);
        CREATE INDEX IF NOT EXISTS ask_link_from ON ask_link(from_session,ask_id);
        CREATE TABLE IF NOT EXISTS ask_event (ask_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS ask_event_ask ON ask_event(ask_id,at);
        CREATE TABLE IF NOT EXISTS ask_reading (message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_slug TEXT NOT NULL, state TEXT NOT NULL, version TEXT, model TEXT, shown TEXT, answer TEXT, decided TEXT, ms INTEGER, tokens TEXT, at INTEGER NOT NULL, ended_at INTEGER);
        CREATE INDEX IF NOT EXISTS ask_reading_state ON ask_reading(state,at);
        CREATE INDEX IF NOT EXISTS operation_child ON operation(child_session_id);`);
      ensureWorkSchema(d); // the work-modes run table (src/server/work): additive, after the tracker tables it points at
      // Older v1 checkpoints already contain immutable uncertain outputs. Add
      // server-issued selectors without rewriting their accepted JSON/hash.
      for (const s of d.prepare("SELECT s.enrollment_id,s.message_id,j.value AS intent FROM source s JOIN json_each(s.classification) j LEFT JOIN request_clarification c ON c.message_id=s.message_id AND c.start=json_extract(j.value,'$.span.start') AND c.end=json_extract(j.value,'$.span.end') WHERE json_extract(j.value,'$.kind')='uncertain' AND c.id IS NULL").all()) {
        const i = parse(s.intent);
        d.prepare("INSERT OR IGNORE INTO request_clarification(id,enrollment_id,message_id,start,end,quote) VALUES (?,?,?,?,?,?)").run(mint("intake"), s.enrollment_id, s.message_id, i.span.start, i.span.end, i.span.quote);
      }
      if (!d.prepare("PRAGMA table_info(tracker_limit)").all().some((c) => c.name === "parked_at")) d.exec("ALTER TABLE tracker_limit ADD COLUMN parked_at INTEGER"); // (a store an earlier build of the plan-limit book made)
      // Side chats (asks Part 2): the columns the ask table gained. A store made before them keeps its rows.
      const askColumns = new Set(d.prepare("PRAGMA table_info(ask)").all().map((c) => c.name));
      for (const [name, type] of [["work_session", "TEXT"], ["opening", "TEXT"], ["merged_into", "TEXT"], ["seen_at", "INTEGER"], ["opened_message", "TEXT"],
        // what an open line waits for or needs from the user, and the tries to get an unexplained one moving
        ["needs_text", "TEXT"], ["wait_text", "TEXT"], ["wait_until", "INTEGER"], ["wait_at", "INTEGER"], ["picks", "INTEGER"], ["picked_at", "INTEGER"], ["gave_up", "INTEGER"],
        ["wait_ref", "TEXT"]]) {
        if (!askColumns.has(name)) d.exec(`ALTER TABLE ask ADD COLUMN ${name} ${type}`);
      }
      d.exec(`CREATE INDEX IF NOT EXISTS ask_recent ON ask(project_slug,updated_at);
        CREATE INDEX IF NOT EXISTS ask_work ON ask(work_session);
        CREATE INDEX IF NOT EXISTS ask_merged ON ask(merged_into);`);
      ensureArtifactSchema(d); // the work-modes artifact record (src/server/work): additive tables and indexes
      ensureContextSchema(d); // the work-modes context text (src/server/work): additive table and indexes
      d.exec("PRAGMA journal_mode=WAL");
      chmodSync(path, 0o600);
      db = d;
      return d;
    } catch (e) {
      d.close();
      throw e;
    }
  }
  const get = (sql, ...args) => open().prepare(sql).get(...args);
  const all = (sql, ...args) => open().prepare(sql).all(...args);
  const run = (sql, ...args) => open().prepare(sql).run(...args);
  const watermark = () => Number(get("SELECT revision FROM meta WHERE id=1").revision);
  function tx(fn) {
    const d = open();
    d.exec("BEGIN IMMEDIATE");
    let result;
    let changed = false;
    try {
      const before = Number(d.prepare("SELECT total_changes() AS n").get().n);
      result = fn();
      changed = Number(d.prepare("SELECT total_changes() AS n").get().n) !== before;
      if (changed) run("UPDATE meta SET revision=revision+1 WHERE id=1");
      d.exec("COMMIT");
    } catch (e) {
      d.exec("ROLLBACK");
      throw e;
    }
    if (changed) onCommit();
    return result;
  }
  function enrollmentOf(sessionId) {
    return get("SELECT e.* FROM enrollment e JOIN session_scope s ON s.enrollment_id=e.id WHERE s.session_id=?", sessionId);
  }
  function selected(ref) {
    requireObject(ref, ["projectSlug", "requestId"]);
    requireString(ref.projectSlug, 63); requireString(ref.requestId, 200);
    const r = get("SELECT * FROM request WHERE id=? AND project_slug=?", ref.requestId, ref.projectSlug);
    if (!r) refuse("not_found", "Request not found", 404);
    return r;
  }
  function enabled(e) {
    if (!e?.enabled) refuse("not_enrolled", "Request tracking is off for this conversation", 403);
  }
  function sourceOf(e, span) {
    if (!span || typeof span.userMessageId !== "string") refuse("REQUEST_REQUIRED", "Call request_context and pass the exact source span");
    const s = get("SELECT * FROM source WHERE message_id=? AND enrollment_id=?", span?.userMessageId, e.id);
    if (!s || s.state === "cancelled" || s.state === "reserved") refuse("SOURCE_AMBIGUOUS", "Call request_context and pass a delivered human source span", 400);
    exactSpan(s.text, span);
    return s;
  }
  function row(r) {
    const source = get("SELECT created_at FROM source WHERE message_id=?", parse(r.source_span).userMessageId);
    return {
      request: refOf(r), requestRevision: r.revision, recordRevision: r.record_revision,
      title: r.title, objective: r.objective,
      source: { sessionId: r.source_session, span: parse(r.source_span), createdAt: source?.created_at ?? r.created_at },
      updatedAt: r.updated_at,
    };
  }
  function operation(o) {
    return {
      operationId: o.id, request: o.request_id ? { projectSlug: get("SELECT project_slug FROM enrollment WHERE id=?", o.enrollment_id).project_slug, requestId: o.request_id } : null,
      requestRevision: o.request_revision, source: parse(o.source_span), status: o.status,
      attemptId: o.attempt_id, childSessionId: o.child_session_id, jobId: o.job_id,
      launchMessageId: o.launch_message_id, resultMessageId: o.result_message_id,
    };
  }
  function resolveSource(e, span) {
    const s = sourceOf(e, span);
    if (!s.classification) return null;
    const matches = resolvedIntents(s).filter((i) => i.kind !== "follow_up" && i.requestId && i.span.start === span.start && i.span.end === span.end);
    if (matches.length !== 1) refuse("SOURCE_AMBIGUOUS", "Call request_context and select one resolved request source", 400);
    const r = get("SELECT * FROM request WHERE id=? AND enrollment_id=?", matches[0].requestId, e.id);
    if (!r || r.revision !== matches[0].requestRevision) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409);
    return r;
  }
  // The project a request is about, independent of its conversation's enrollment project. A label only, never identity or a
  // gate; none means the enrollment's project. An explicit project (a handoff naming one) always wins over inference.
  const projectOf = (requestId) => get("SELECT project FROM request_label WHERE request_id=?", requestId)?.project ?? null;
  function labelProject(requestId, project, { explicit = false } = {}) {
    if (typeof project !== "string" || !SLUG_RE.test(project)) return;
    if (!explicit && get("SELECT explicit FROM request_label WHERE request_id=?", requestId)?.explicit) return;
    run("INSERT INTO request_label(request_id,project,explicit) VALUES (?,?,?) ON CONFLICT(request_id) DO UPDATE SET project=excluded.project,explicit=MAX(explicit,excluded.explicit)", requestId, project, Number(explicit));
  }
  function resolvedIntents(source) {
    return parse(source.classification).map((i) => {
      if (i.kind !== "uncertain") return i;
      const c = get("SELECT * FROM request_clarification WHERE message_id=? AND start=? AND end=?", source.message_id, i.span.start, i.span.end);
      const resolver = c?.resolver_message_id ? get("SELECT classification FROM source WHERE message_id=?", c.resolver_message_id) : null;
      const followUpOnly = resolver?.classification && parse(resolver.classification).some((r) => r.kind === "follow_up" && r.resolvesIntakeId === c.id);
      return { ...i, ...(followUpOnly ? { kind: "follow_up" } : {}), intakeId: c?.id ?? null, requestId: c?.request_id ?? null, requestRevision: c?.request_revision ?? null };
    });
  }
  function requestSpans(requestId, revision, exact = false) {
    const revisions = all(`SELECT source_span FROM request_revision WHERE request_id=? AND revision${exact ? "=" : "<="}? ORDER BY revision DESC LIMIT 20`, requestId, revision).map((r) => parse(r.source_span));
    const originals = all(`SELECT message_id,start,end,quote,resolver_span FROM request_clarification WHERE request_id=? AND request_revision${exact ? "=" : "<="}? ORDER BY rowid DESC LIMIT 20`, requestId, revision).flatMap((r) => [{ userMessageId: r.message_id, start: r.start, end: r.end, quote: r.quote }, ...(r.resolver_span ? [parse(r.resolver_span)] : [])]);
    const seen = new Set();
    return [...revisions, ...originals].filter((s) => { const key = json([s.userMessageId, s.start, s.end]); if (seen.has(key)) return false; seen.add(key); return true; });
  }
  // The delivered human messages attribution still reads. Older ones stay as they are.
  const recentSources = (enrollmentId) => all("SELECT * FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT ?", enrollmentId, ATTRIBUTION_WINDOW);
  function evidenceOf(r, ids) {
    if (!Array.isArray(ids) || ids.length > 50 || new Set(ids).size !== ids.length) refuse("invalid_input", "Invalid evidence selection");
    return ids.map((id) => {
      const ev = get("SELECT * FROM evidence WHERE id=? AND request_id=? AND request_revision=?", id, r.id, r.revision);
      if (!ev) refuse("not_found", "Evidence not found", 404);
      return { ...parse(ev.data), id: ev.id, kind: ev.kind, attemptId: ev.attempt_id };
    });
  }
  function bind(o, r) {
    const intent = parse(o.intent);
    if ((intent.requestId && intent.requestId !== r.id) || (intent.requestRevision && intent.requestRevision !== r.revision)) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409);
    const inputs = evidenceOf(r, intent.inputEvidenceIds ?? []);
    const attemptId = mint("att"), child = mint("ses");
    run("INSERT INTO attempt (id,operation_id,request_id,request_revision,session_id,agent,inputs,status,started_at) VALUES (?,?,?,?,?,?,?,?,?)", attemptId, o.id, r.id, r.revision, child, o.agent, json(intent.inputEvidenceIds ?? []), "prepared", now());
    run("INSERT OR IGNORE INTO request_journal(request_id,type,item_id) VALUES (?,'attempt',?)", r.id, attemptId);
    run("UPDATE operation SET request_id=?,request_revision=?,status='prepared',attempt_id=?,child_session_id=?,job_id=?,launch_message_id=?,result_message_id=? WHERE id=?", r.id, r.revision, attemptId, child, mint("job"), mint("msg"), mint("msg"), o.id);
    return operation(get("SELECT * FROM operation WHERE id=?", o.id));
  }
  function evidenceRead(ev) {
    const r = get("SELECT * FROM request WHERE id=?", ev.request_id);
    const agent = ev.attempt_id ? get("SELECT agent FROM attempt WHERE id=?", ev.attempt_id)?.agent ?? null : null;
    return { ...parse(ev.data), id: ev.id, request: refOf(r), requestRevision: ev.request_revision, attemptId: ev.attempt_id, agent, kind: ev.kind, recordedAt: ev.recorded_at, sequence: ev.seq };
  }
  function attemptRead(a) {
    const r = get("SELECT * FROM request WHERE id=?", a.request_id);
    return { attemptId: a.id, operationId: a.operation_id, request: refOf(r), requestRevision: a.request_revision, agent: a.agent, status: a.status, inputEvidenceIds: parse(a.inputs), sessionId: a.session_id, startedAt: a.started_at ?? null };
  }
  function scoped(sessionId) {
    requireString(sessionId, 200);
    const e = enrollmentOf(sessionId);
    if (e) return { enrollment: e, attempt: null };
    const a = get("SELECT * FROM attempt WHERE session_id=?", sessionId);
    if (!a) refuse("not_found", "Request context not found", 404);
    const r = get("SELECT * FROM request WHERE id=?", a.request_id);
    return { enrollment: get("SELECT * FROM enrollment WHERE id=?", r.enrollment_id), attempt: a };
  }
  function visibleEvidence(e, own, before = Number.MAX_SAFE_INTEGER, limit = 21) {
    return own ? all(`WITH RECURSIVE visible(id) AS (
      SELECT value FROM json_each(?) UNION SELECT id FROM evidence WHERE attempt_id=?
      UNION SELECT er.referenced_id FROM evidence_ref er JOIN visible v ON v.id=er.evidence_id
    ) SELECT ev.* FROM evidence ev JOIN visible v ON v.id=ev.id
      WHERE ev.request_id=? AND ev.request_revision=? AND ev.seq<? ORDER BY ev.seq DESC LIMIT ?`, own.inputs, own.id, own.request_id, own.request_revision, before, limit)
      : all("SELECT ev.* FROM evidence ev JOIN request r ON r.id=ev.request_id WHERE r.enrollment_id=? AND ev.seq<? ORDER BY ev.seq DESC LIMIT ?", e.id, before, limit);
  }
  function signCursor(payload) {
    const body = Buffer.from(json(payload)).toString("base64url");
    return `${body}.${createHmac("sha256", get("SELECT cursor_key FROM meta WHERE id=1").cursor_key).update(body).digest("base64url")}`;
  }
  function pageCursor(cursor, filter, limit) {
    if (cursor == null) return { revision: watermark(), asOf: now(), expiresAt: now() + 5 * 60_000, last: 0 };
    const bad = () => refuse("stale_cursor", "This page changed. Open the request again", 409);
    if (typeof cursor !== "string" || cursor.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor)) return bad();
    const [body, signature] = cursor.split(".");
    const actual = Buffer.from(signature, "base64url");
    const expected = createHmac("sha256", get("SELECT cursor_key FROM meta WHERE id=1").cursor_key).update(body).digest();
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return bad();
    let data;
    try { data = parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return bad(); }
    if (data.v !== 1 || data.filter !== filter || data.limit !== limit || data.revision !== watermark() || data.expiresAt < now() || !Number.isSafeInteger(data.last) || data.last < 0) return bad();
    return data;
  }
  const trackingOf = (e) => !e.enabled ? { state: "off", message: "Tracking off" } : get("SELECT state,message FROM request_tracking WHERE enrollment_id=?", e.id) ?? { state: "current", message: null };
  function answerRead(a) { const data = parse(a.data); return { id: a.id, requestRevision: a.request_revision, ...data, artifacts: data.artifacts.map((r) => {
    const latest = get("SELECT data FROM request_receipt WHERE id=? AND request_id=? AND request_revision=?", r.id, a.request_id, a.request_revision);
    const availability = latest ? parse(latest.data) : r;
    return { ...r, availability: r.expiresAt !== null && r.expiresAt <= now() ? "expired" : availability.availability, checkedAt: availability.checkedAt ?? null };
  }) }; }
  // The plain facts of a request's work, newest first where "latest": counts of running and finished work, the newest code version and
  // the newest report. Derived from stored facts only; nothing here is a state tracking acts on.
  function workOf(r) {
    const attempts = all("SELECT id,agent,status,started_at FROM attempt WHERE request_id=? ORDER BY rowid", r.id);
    const newest = (kind) => get("SELECT * FROM evidence WHERE request_id=? AND kind=? ORDER BY seq DESC LIMIT 1", r.id, kind);
    const version = newest("code-version"), report = newest("report");
    const latestReport = report ? (() => { const d = parse(report.data); return { id: report.id, label: d.payload?.label ?? null, firstLine: d.summary ?? "", agent: d.payload?.agent ?? null, recordedAt: report.recorded_at }; })() : null;
    return {
      running: attempts.filter((a) => RUNNING.has(a.status)).map((a) => ({ attemptId: a.id, agent: a.agent, startedAt: a.started_at ?? null })),
      finishedCount: attempts.filter((a) => a.status === "terminal").length,
      latestCodeVersion: version ? { id: version.id, commitSha: parse(version.data).payload?.commitSha ?? null, attemptId: version.attempt_id, agent: version.attempt_id ? get("SELECT agent FROM attempt WHERE id=?", version.attempt_id)?.agent ?? null : null, recordedAt: version.recorded_at } : null,
      latestReport,
      unknownStart: Boolean(get("SELECT 1 AS x FROM operation WHERE request_id=? AND status='unknown' LIMIT 1", r.id)),
    };
  }
  function wireRow(r) {
    const answer = get("SELECT * FROM request_answer WHERE request_id=? AND request_revision=? ORDER BY seq DESC LIMIT 1", r.id, r.revision);
    const current = all("SELECT * FROM attempt WHERE request_id=? AND request_revision=? ORDER BY rowid DESC LIMIT 20", r.id, r.revision);
    return { ...row(r), state: answer ? (parse(answer.data).coverage === "partial" ? "partial" : "answer_available") : "awaiting_answer",
      currentAnswer: answer ? answerRead(answer) : null, delivery: null, work: workOf(r),
      attempts: { count: Number(get("SELECT COUNT(*) AS n FROM attempt WHERE request_id=?", r.id).n), current: current.map((a) => ({ ...attemptRead(a), jobId: get("SELECT job_id FROM operation WHERE id=?", a.operation_id)?.job_id ?? null, sourceAvailable: true })) },
      sourceAvailable: true };
  }
  // The timeline holds every fact of a request in the order it was recorded: its revisions, its answers and files, its work and the evidence.
  function journalItem(j) {
    if (j.type === "evidence") return evidenceRead(get("SELECT * FROM evidence WHERE id=?", j.item_id));
    if (j.type === "attempt") return attemptRead(get("SELECT * FROM attempt WHERE id=?", j.item_id));
    if (j.type === "answer") { const a = get("SELECT * FROM request_answer WHERE id=?", j.item_id); return answerRead(a); }
    const [requestId, revision] = j.item_id.split("#"), rr = get("SELECT * FROM request_revision WHERE request_id=? AND revision=?", requestId, Number(revision));
    const span = parse(rr.source_span);
    return { requestRevision: rr.revision, title: rr.title, objective: rr.objective, quote: span.quote, createdAt: get("SELECT created_at FROM source WHERE message_id=?", span.userMessageId)?.created_at ?? null };
  }
  function journalPage(r, cursor, limit) {
    const filter = canonical({ channel: "request-journal", request: refOf(r) });
    const p = pageCursor(cursor, filter, limit);
    const rows = all("SELECT * FROM request_journal WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?", r.id, p.last, limit + 1);
    return { v: 1, projectionRevision: p.revision, asOf: p.asOf, items: rows.slice(0, limit).map((j) => ({ type: j.type, sequence: j.seq, item: journalItem(j) })),
      nextCursor: rows.length > limit ? signCursor({ ...p, v: 1, filter, limit, last: rows[limit - 1].seq }) : null };
  }
  return {
    available() { open(); return true; },
    // The tracker's seam (src/server/tracker): its statements and transactions run on the same file and the same connection, so a label,
    // its event and its launch row commit together. Its transactions are not request facts: they do not move the request read watermark
    // (a paged request read must not go stale because an item changed) and the tracker announces its own changes.
    trackerHandle() {
      return {
        get, all, run,
        tx(fn) {
          const d = open();
          d.exec("BEGIN IMMEDIATE");
          try { const result = fn(); d.exec("COMMIT"); return result; } catch (e) { d.exec("ROLLBACK"); throw e; }
        },
      };
    },
    sourceSpans(ref, revision) { return requestSpans(selected(ref).id, revision); },
    /** Moves with every change to what the request reads return. */
    revision: watermark,
    // Only what attribution uses of a conversation's requests: none of Fleet's answers, attempts or work. `asOf(time)` is what a message
    // or answer of that time can be about: the most recently updated requests whose current source message is not newer, so never one
    // made or revised by a later message. Details are read only for the requests selected.
    attributionList(sessionId) {
      const e = enrollmentOf(sessionId);
      const rows = e ? all("SELECT r.*,COALESCE((SELECT created_at FROM source WHERE message_id=json_extract(r.source_span,'$.userMessageId')),r.created_at) AS asked_at FROM request r WHERE enrollment_id=? ORDER BY updated_at DESC,id", e.id) : [];
      const read = new Map();
      const detail = (r) => read.get(r.id) ?? read.set(r.id, { request: refOf(r), requestRevision: r.revision, objective: r.objective, sourceSpans: requestSpans(r.id, r.revision) }).get(r.id);
      return { size: rows.length, asOf: (at) => rows.filter((r) => r.asked_at <= at).slice(0, ATTRIBUTION_OFFER).map(detail) };
    },
    enrollment(sessionId) { const e = enrollmentOf(sessionId); return e ? { ...e, tracking: trackingOf(e) } : null; },
    sessions({ enabledOnly = true } = {}) { return all(`SELECT s.session_id AS sessionId,e.* FROM session_scope s JOIN enrollment e ON e.id=s.enrollment_id ${enabledOnly ? "WHERE e.enabled=1" : ""} ORDER BY s.rowid`); },
    intake(messageId) { const s = get("SELECT * FROM source WHERE message_id=?", messageId); return s ? { ...s, fact: get("SELECT * FROM request_intake_fact WHERE message_id=?", messageId) ?? null } : null; },
    setTracking(sessionId, state, message = null) {
      return tx(() => { const e = enrollmentOf(sessionId); if (!e) return; const old = get("SELECT state,message FROM request_tracking WHERE enrollment_id=?", e.id); if (old?.state === state && old?.message === message) return;
        run("INSERT INTO request_tracking VALUES (?,?,?) ON CONFLICT(enrollment_id) DO UPDATE SET state=excluded.state,message=excluded.message", e.id, state, message); });
    },
    checkpoint(sessionId) { const c = get("SELECT * FROM request_checkpoint WHERE session_id=?", sessionId); return c ? { after: c.bookmark ? parse(c.bookmark) : null, coverage: c.coverage } : { after: null, coverage: "current" }; },
    setCheckpoint(sessionId, after, coverage = "current") { return tx(() => { const before = get("SELECT * FROM request_checkpoint WHERE session_id=?", sessionId); const b = after ? json(after) : null; if (before?.bookmark === b && before?.coverage === coverage) return; run("INSERT INTO request_checkpoint VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET bookmark=excluded.bookmark,coverage=excluded.coverage", sessionId, b, coverage); }); },
    confirmHuman({ sessionId, messageId, acceptance, positive = false }) {
      return tx(() => { const s = get("SELECT * FROM source WHERE message_id=?", messageId), e = enrollmentOf(sessionId); if (!s || !e || s.enrollment_id !== e.id) refuse("not_found", "Source not found", 404);
        run("INSERT INTO request_intake_fact VALUES (?,?,?) ON CONFLICT(message_id) DO UPDATE SET positive_user=MAX(positive_user,excluded.positive_user),acceptance=excluded.acceptance", messageId, Number(positive), acceptance);
        if (acceptance === "cancelled" || acceptance === "refused") run("UPDATE source SET state='cancelled' WHERE message_id=? AND state<>'delivered'", messageId);
        if (s.session_id !== sessionId) run("UPDATE source SET session_id=? WHERE message_id=?", sessionId, messageId);
      });
    },
    confirmDelivered({ sessionId, messageId, text, createdAt, positive }) {
      return tx(() => { const s = get("SELECT * FROM source WHERE message_id=?", messageId), e = enrollmentOf(sessionId); enabled(e);
        if (!s || s.enrollment_id !== e.id || s.state === "cancelled" || s.text !== text || !positive || createdAt < e.since_at) refuse("SOURCE_CONFLICT", "Couldn't verify this delivered human source", 409);
        if (s.state !== "delivered") run("UPDATE source SET state='delivered',session_id=?,created_at=? WHERE message_id=?", sessionId, createdAt, messageId);
      });
    },
    rememberCompleted(sessionId, messageId, data) { return tx(() => { const old = get("SELECT data FROM request_completed WHERE session_id=? AND message_id=?", sessionId, messageId); if (old) { const prior = parse(old.data); if (json({ ...prior, observedAt: 0 }) === json({ ...data, observedAt: 0 })) return; } run("INSERT INTO request_completed VALUES (?,?,?) ON CONFLICT(session_id,message_id) DO UPDATE SET data=excluded.data", sessionId, messageId, json(data)); }); },
    observeCanonical(sessionId, record, positiveHuman) {
      return tx(() => { const prior = get("SELECT * FROM request_message_scope WHERE session_id=? AND message_id=?", sessionId, record.id); if (prior) { if (prior.tool_calls !== json(record.toolCallIds ?? [])) run("UPDATE request_message_scope SET tool_calls=? WHERE session_id=? AND message_id=?", json(record.toolCallIds ?? []), sessionId, record.id); return prior.segment_id; }
        let segment = get("SELECT segment_id FROM request_segment WHERE session_id=?", sessionId)?.segment_id ?? null;
        if (record.type === "user" && positiveHuman && !segment) segment = record.id;
        if (record.type === "idle") segment = null;
        run("INSERT INTO request_segment VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET segment_id=excluded.segment_id", sessionId, segment);
        run("INSERT INTO request_message_scope VALUES (?,?,?,?,?,?)", sessionId, record.id, segment, record.type, json(record.toolCallIds ?? []), record.createdAt);
        return segment;
      });
    },
    unfinished(sessionId) { return all("SELECT message_id FROM request_unfinished WHERE session_id=? ORDER BY rowid LIMIT 100", sessionId).map((r) => r.message_id); },
    noteUnfinished(sessionId, messageId, pending) { return tx(() => pending ? run("INSERT OR IGNORE INTO request_unfinished VALUES (?,?)", sessionId, messageId) : run("DELETE FROM request_unfinished WHERE session_id=? AND message_id=?", sessionId, messageId)); },
    // The saved list wins; `select` runs only when there is none, and a null from it saves nothing.
    answerContext(sessionId, messageId, select) { return tx(() => { const old = get("SELECT data FROM request_answer_context WHERE session_id=? AND message_id=?", sessionId, messageId); if (old) return parse(old.data); const candidates = select(); if (candidates) run("INSERT INTO request_answer_context VALUES (?,?,?)", sessionId, messageId, json(candidates)); return candidates; }); },
    completed(sessionId) { return all("SELECT data FROM request_completed WHERE session_id=? ORDER BY rowid DESC LIMIT 100", sessionId).map((r) => parse(r.data)); },
    // The lead's own reply text immediately before a delivered human message: the nearest earlier completed assistant message of
    // this session that has text, with no other delivered human message in between. Assistant text parts only (captureAssistant
    // keeps nothing else), so no tool input/output ever reaches it. Null when there is none, or when the timeline can't show it.
    precedingAssistantText(sessionId, humanMessageId) {
      const human = get("SELECT created_at FROM request_message_scope WHERE session_id=? AND message_id=? AND type='user'", sessionId, humanMessageId);
      if (!human) return null;
      // Nothing before the enrollment's current boundary: re-enabling tracking moves it forward without clearing earlier rows.
      const e = enrollmentOf(sessionId);
      if (!e) return null;
      const earlier = all("SELECT message_id,type FROM request_message_scope WHERE session_id=? AND created_at>=? AND (created_at<? OR (created_at=? AND message_id<?)) ORDER BY created_at DESC,message_id DESC LIMIT 50", sessionId, e.since_at, human.created_at, human.created_at, humanMessageId);
      for (const m of earlier) {
        if (m.type === "user" && get("SELECT 1 AS x FROM source WHERE message_id=? AND session_id=? AND state='delivered'", m.message_id, sessionId)) return null;
        if (m.type !== "assistant") continue;
        const done = get("SELECT data FROM request_completed WHERE session_id=? AND message_id=?", sessionId, m.message_id);
        const text = done ? parse(done.data).parts.map((p) => p.text).join("\n") : "";
        if (text.trim()) return { messageId: m.message_id, text };
      }
      return null;
    },
    unclassified(sessionId) { const e = enrollmentOf(sessionId); return e ? recentSources(e.id).filter((s) => s.classification === null).reverse() : []; },
    // When the window starts: 0 for a conversation that has no delivered message.
    attributionStart(sessionId) { const e = enrollmentOf(sessionId); return (e && recentSources(e.id).at(-1)?.created_at) ?? 0; },
    // The open clarifications a message of time `at` can resolve: the ones asked most recently by then, oldest first.
    pendingClarifications(sessionId, at = Number.MAX_SAFE_INTEGER) { const e = enrollmentOf(sessionId); return e ? all("SELECT c.*,s.text FROM request_clarification c JOIN source s ON s.message_id=c.message_id WHERE c.enrollment_id=? AND c.request_id IS NULL AND s.created_at<=? ORDER BY s.created_at DESC,c.message_id DESC,c.start DESC LIMIT ?", e.id, at, ATTRIBUTION_OFFER).reverse().map((c) => ({ intakeId: c.id, sourceSpan: { userMessageId: c.message_id, start: c.start, end: c.end, quote: c.quote }, text: c.text })) : []; },
    hasUncertain(sessionId) { const e = enrollmentOf(sessionId); return Boolean(e && get("SELECT 1 FROM request_clarification WHERE enrollment_id=? AND request_id IS NULL LIMIT 1", e.id)); },
    enqueue({ key, sessionId, kind, sourceId, input }) { return tx(() => { const e = enrollmentOf(sessionId); enabled(e); run("INSERT OR IGNORE INTO request_extraction(job_key,enrollment_id,kind,source_id,input) VALUES (?,?,?,?,?)", key, e.id, kind, sourceId, json(input)); return get("SELECT * FROM request_extraction WHERE job_key=?", key); }); },
    extraction(key) { const q = get("SELECT * FROM request_extraction WHERE job_key=?", key); return q ? { ...q, input: parse(q.input), output: q.output ? parse(q.output) : null } : null; },
    extractionForSource({ sessionId, kind, sourceId }) { const e = enrollmentOf(sessionId); return e ? get("SELECT job_key FROM request_extraction WHERE enrollment_id=? AND kind=? AND source_id=? ORDER BY (output IS NOT NULL) DESC,rowid LIMIT 1", e.id, kind, sourceId)?.job_key ?? null : null; },
    // The question of a source not answered yet; its attempts and retry time stay.
    replaceExtractionInput(key, input) { return tx(() => run("UPDATE request_extraction SET input=? WHERE job_key=? AND output IS NULL", json(input), key)); },
    acceptExtraction(key, output) { return tx(() => { const q = get("SELECT * FROM request_extraction WHERE job_key=?", key); if (!q) refuse("not_found", "Extraction not found", 404); if (q.output && q.output !== json(output)) refuse("SOURCE_CONFLICT", "This extraction is already recorded", 409); if (!q.output) run("UPDATE request_extraction SET output=? WHERE job_key=?", json(output), key); }); },
    finishExtraction(key) { return tx(() => run("UPDATE request_extraction SET done=1 WHERE job_key=? AND done=0", key)); },
    failExtraction(key, delay) { return tx(() => run("UPDATE request_extraction SET attempts=attempts+1,next_at=? WHERE job_key=?", now() + delay, key)); },
    // Every unfinished extraction that used more than `attempts` tries goes back to that many, due now.
    retryPending(attempts) { return tx(() => run("UPDATE request_extraction SET attempts=?,next_at=0 WHERE done=0 AND output IS NULL AND attempts>?", attempts, attempts)); },
    resetExtractions(sessionId) { return tx(() => { const e = enrollmentOf(sessionId); if (e) run("UPDATE request_extraction SET attempts=0,next_at=0 WHERE enrollment_id=? AND done=0", e.id); }); },
    mutation(id, input, perform) { const h = hash(input), old = get("SELECT * FROM request_mutation WHERE id=?", id); if (old) { if (old.input_hash !== h) refuse("idempotency_conflict", "This mutation's input changed", 409); return parse(old.result); } const result = perform(); tx(() => run("INSERT INTO request_mutation VALUES (?,?,?)", id, h, json(result))); return result; },
    registerReceipt(receipt) {
      return tx(() => { const e = enrollmentOf(receipt.producer.sessionId); const a = receipt.producer.attemptId ? get("SELECT * FROM attempt WHERE id=? AND session_id=?", receipt.producer.attemptId, receipt.producer.sessionId) : null;
        if (receipt.producer.attemptId && !a) refuse("NOT_BOUND", "Receipt attempt couldn't be verified", 403);
        const owner = a ? get("SELECT e.* FROM enrollment e JOIN request r ON r.enrollment_id=e.id WHERE r.id=?", a.request_id) : e;
        if (!owner) refuse("NOT_BOUND", "Receipt isn't bound to an enrolled source", 403);
        const key = canonical(receipt.producer), h = hash(receipt), old = get("SELECT * FROM request_receipt WHERE producer_key=?", key);
        if (old) { if (old.input_hash !== h) refuse("SOURCE_CONFLICT", "This receipt's source changed", 409); return parse(old.data); }
        const data = { ...receipt, request: a ? { projectSlug: owner.project_slug, requestId: a.request_id } : null, requestRevision: a?.request_revision ?? null };
        run("INSERT INTO request_receipt VALUES (?,?,?,?,?,?,?)", receipt.id, key, h, owner.id, a?.request_id ?? null, a?.request_revision ?? null, json(data)); return data;
      });
    },
    receipts(sessionId, sourceIds, completedAt) {
      const e = enrollmentOf(sessionId); if (!e) return [];
      const segments = sourceIds.map((id) => get("SELECT segment_id FROM request_message_scope WHERE session_id=? AND message_id=?", sessionId, id)?.segment_id).filter(Boolean);
      if (!segments.length) return [];
      const ids = new Map(segments.flatMap((id) => all("SELECT message_id,tool_calls FROM request_message_scope WHERE session_id=? AND segment_id=? AND type='assistant' AND created_at<=? LIMIT 100", sessionId, id, completedAt)).map((r) => [r.message_id, parse(r.tool_calls)]));
      return all("SELECT data FROM request_receipt WHERE enrollment_id=? ORDER BY id LIMIT 200", e.id).map((r) => parse(r.data)).filter((r) => r.producer.sessionId === sessionId && ids.get(r.producer.messageId)?.includes(r.producer.callId));
    },
    receiptForRequest({ request, receiptId, requestRevision, historical = false }) { const r = selected(request); if (!historical && r.revision !== requestRevision) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409); const receipt = get("SELECT data FROM request_receipt WHERE id=? AND request_id=? AND request_revision=?", receiptId, r.id, requestRevision); if (!receipt) refuse("not_found", "Artifact not found", 404); return { ...parse(receipt.data), request: refOf(r), requestRevision }; },
    // Availability is an observation, not a new producer/input identity. Keep
    // the immutable registration hash and source fields unchanged on retries.
    updateReceiptAvailability(id, availability, checkedAt) {
      if (!["available", "missing", "expired", "unreadable", "unchecked"].includes(availability) || !Number.isSafeInteger(checkedAt)) refuse("invalid_input", "Invalid artifact availability");
      return tx(() => {
        const r = get("SELECT * FROM request_receipt WHERE id=?", id);
        if (!r) refuse("not_found", "Artifact not found", 404);
        const data = parse(r.data);
        if (data.availability === availability && data.checkedAt !== null) return;
        run("UPDATE request_receipt SET data=? WHERE id=?", json({ ...data, availability, checkedAt }), id);
        if (r.request_id) run("UPDATE request SET record_revision=record_revision+1,updated_at=? WHERE id=?", now(), r.request_id);
      });
    },
    saveAnswers({ key, sessionId, source, answers }) {
      return tx(() => { const e = enrollmentOf(sessionId); enabled(e);
        for (const [index, a] of answers.entries()) {
          const r = selected(a.request); if (r.enrollment_id !== e.id || r.revision !== a.requestRevision) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409);
          const sk = `${key}:${index}`, prior = get("SELECT id FROM request_answer WHERE source_key=?", sk); if (prior) continue;
          const artifacts = a.receiptIds.map((id) => { const receipt = get("SELECT * FROM request_receipt WHERE id=? AND enrollment_id=?", id, e.id); if (!receipt || (receipt.request_id && (receipt.request_id !== r.id || receipt.request_revision !== r.revision))) refuse("not_found", "Receipt not found", 404);
            run("UPDATE request_receipt SET request_id=?,request_revision=? WHERE id=?", r.id, r.revision, id); const d = parse(receipt.data); return { id: d.id, producer: d.producer, kind: d.kind, label: d.label, mime: d.mime, size: d.size, sha256: d.sha256, expiresAt: d.expiresAt, availability: d.availability ?? "available", checkedAt: d.checkedAt ?? null }; });
          const finding = a.findings.map((f) => f.quote).join("\n\n");
          const data = { finding, sources: a.findings.map((f) => ({ sessionId, messageId: source.messageId, partId: f.partId, start: f.start, end: f.end, sourceCreatedAt: source.createdAt, sourceCompletedAt: source.completedAt })), observedAt: source.observedAt, recordedAt: now(), artifacts, coverage: a.coverage };
          const answerId = mint("ans");
          run("INSERT INTO request_answer(id,request_id,request_revision,source_key,data) VALUES (?,?,?,?,?)", answerId, r.id, r.revision, sk, json(data));
          run("INSERT OR IGNORE INTO request_journal(request_id,type,item_id) VALUES (?,'answer',?)", r.id, answerId);
          run("UPDATE request SET record_revision=record_revision+1,updated_at=? WHERE id=?", now(), r.id);
        }
        run("UPDATE request_extraction SET done=1 WHERE job_key=?", key);
      });
    },
    readList({ projectSlug = null, sessionId = null, cursor = null, limit = 20 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) refuse("invalid_input", "Invalid page size");
      const e = sessionId ? enrollmentOf(sessionId) : null;
      const filter = canonical({ channel: "requests", projectSlug, sessionId }), p = pageCursor(cursor, filter, limit);
      const rows = sessionId && !e ? [] : all(`SELECT * FROM request WHERE (? IS NULL OR project_slug=?) AND (? IS NULL OR enrollment_id=?) ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`, projectSlug, projectSlug, e?.id ?? null, e?.id ?? null, limit + 1, p.last);
      const enrollments = sessionId ? (e ? [e] : []) : all("SELECT * FROM enrollment WHERE (? IS NULL OR project_slug=?)", projectSlug, projectSlug);
      const states = enrollments.map(trackingOf), priorities = ["error", "partial", "catching_up", "current", "off"];
      const tracking = priorities.map((state) => states.find((s) => s.state === state)).find(Boolean) ?? { state: "current", message: null };
      return { v: 1, asOf: p.asOf, projectionRevision: p.revision, tracking, requests: rows.slice(0, limit).map(wireRow), nextCursor: rows.length > limit ? signCursor({ ...p, v: 1, filter, limit, last: p.last + limit }) : null };
    },
    readDetail(ref) { const r = selected(ref), e = get("SELECT * FROM enrollment WHERE id=?", r.enrollment_id), evidence = journalPage(r, null, 20); return { v: 1, asOf: now(), projectionRevision: watermark(), tracking: trackingOf(e), request: { ...wireRow(r), enrollment: { id: e.id, enabled: Boolean(e.enabled), projectSlug: e.project_slug }, objective: r.objective, sourceSpans: requestSpans(r.id, r.revision), priorAnswers: all("SELECT * FROM request_answer WHERE request_id=? AND request_revision<>? ORDER BY seq DESC LIMIT 3", r.id, r.revision).map(answerRead), evidence: evidence.items, nextEvidenceCursor: evidence.nextCursor } }; },
    readEvidence({ request, cursor = null, limit = 20 }) { if (!Number.isInteger(limit) || limit < 1 || limit > 50) refuse("invalid_input", "Invalid page size"); return journalPage(selected(request), cursor, limit); },
    readHistory({ request, cursor = null, limit = 20 }) { if (!Number.isInteger(limit) || limit < 1 || limit > 20) refuse("invalid_input", "Invalid page size"); const r = selected(request), filter = canonical({ channel: "history", request }), p = pageCursor(cursor, filter, limit); const rows = all("SELECT * FROM request_answer WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?", r.id, p.last, limit + 1); return { v: 1, projectionRevision: p.revision, asOf: p.asOf, items: rows.slice(0, limit).map(answerRead), nextCursor: rows.length > limit ? signCursor({ ...p, v: 1, filter, limit, last: rows[limit - 1].seq }) : null }; },
    // Called only after enrollment/registry/chain checks in the engine.
    // A human ask was sent in a conversation whose project wasn't known yet. The EARLIEST such moment is kept; the scope, once resolved,
    // starts there (enroll consumes it), so that ask is recovered from the conversation itself — never guessed, never replayed twice.
    // Plain statements, not tx(): bookkeeping that must not move the read watermark or wake clients.
    notePendingScope(sessionId, sinceAt, messageId) { requireString(sessionId, 200); requireString(messageId, 200); if (!Number.isSafeInteger(sinceAt)) refuse("invalid_input", "Invalid boundary"); run("INSERT OR IGNORE INTO request_scope_pending VALUES (?,?,?)", sessionId, sinceAt, messageId); },
    pendingScopes(limit = 20) { return all("SELECT session_id AS sessionId,since_at AS sinceAt,message_id AS messageId FROM request_scope_pending ORDER BY rowid LIMIT ?", limit); },
    clearPendingScope(sessionId) { run("DELETE FROM request_scope_pending WHERE session_id=?", sessionId); },
    // `sinceAt` (optional) is the boundary: the moment just before the first message this scope tracks.
    enroll({ sessionId, projectSlug, enabled: on, sinceAt = null }) {
      requireString(sessionId, 200);
      if (sinceAt !== null && !Number.isSafeInteger(sinceAt)) refuse("invalid_input", "Invalid enrollment");
      if (typeof projectSlug !== "string" || !SLUG_RE.test(projectSlug) || typeof on !== "boolean") refuse("invalid_input", "Invalid enrollment");
      return tx(() => {
        let e = enrollmentOf(sessionId);
        if (on) {
          const pending = get("SELECT since_at FROM request_scope_pending WHERE session_id=?", sessionId);
          if (pending) { sinceAt = Math.min(pending.since_at, sinceAt ?? pending.since_at); run("DELETE FROM request_scope_pending WHERE session_id=?", sessionId); }
        }
        if (e && e.project_slug !== projectSlug) refuse("REVISION_CONFLICT", "This conversation is enrolled for another project", 409);
        if (!e) {
          e = { id: mint("enr"), root_session: sessionId, project_slug: projectSlug, since_at: sinceAt ?? now(), enabled: Number(on) };
          run("INSERT INTO enrollment VALUES (?,?,?,?,?)", e.id, sessionId, projectSlug, Number(on), e.since_at);
          run("INSERT INTO session_scope VALUES (?,?)", sessionId, e.id);
        } else if (Boolean(e.enabled) !== on) {
          if (on) e.since_at = sinceAt ?? now();
          run("UPDATE enrollment SET enabled=?,since_at=? WHERE id=?", Number(on), e.since_at, e.id);
        }
        if (!on) {
          // Opt-out durably cancels what hasn't started, inside the enrollment transaction.
          run("UPDATE operation SET status='never_started' WHERE enrollment_id=? AND status='pending_binding'", e.id);
          run("UPDATE source SET state='cancelled' WHERE enrollment_id=? AND classification IS NULL AND state<>'cancelled'", e.id);
        }
        return { id: e.id, projectSlug, enabled: on, sinceAt: e.since_at };
      });
    },
    // The successor must be proven by the handoff owner; never infer by directory.
    successor(predecessor, successor) {
      return tx(() => {
        const e = enrollmentOf(predecessor);
        if (!e) refuse("not_enrolled", "Conversation isn't enrolled", 403);
        const existing = enrollmentOf(successor);
        if (existing && existing.id !== e.id) refuse("not_found", "Conversation not found", 404);
        run("INSERT OR IGNORE INTO session_scope VALUES (?,?)", successor, e.id);
      });
    },
    reserveHuman({ sessionId, messageId, text, createdAt }) {
      requireString(messageId, 200); requireString(text, 64 * 1024);
      if (!Number.isSafeInteger(createdAt)) refuse("invalid_input", "Invalid source time");
      return tx(() => {
        const e = enrollmentOf(sessionId); enabled(e);
        if (createdAt < e.since_at) refuse("not_enrolled", "This source predates the current enrollment", 403);
        const inputHash = hash({ sessionId, text, createdAt });
        const old = get("SELECT * FROM source WHERE message_id=?", messageId);
        if (old) {
          if (old.enrollment_id !== e.id || old.input_hash !== inputHash) refuse("idempotency_conflict", "This source changed", 409);
          return { state: old.state };
        }
        run("INSERT INTO source (message_id,enrollment_id,session_id,text,created_at,state,input_hash) VALUES (?,?,?,?,?,?,?)", messageId, e.id, sessionId, text, createdAt, "reserved", inputHash);
        return { state: "reserved" };
      });
    },
    delivered({ sessionId, messageId, origin }) {
      // Positive human origin and canonical delivery are independently proven by
      // the engine. Missing inbox entries never call this method.
      if (origin !== "user") refuse("SOURCE_AMBIGUOUS", "A delivered human source is required");
      return tx(() => {
        const e = enrollmentOf(sessionId); enabled(e);
        const s = get("SELECT * FROM source WHERE message_id=? AND enrollment_id=?", messageId, e.id);
        if (!s || s.state === "cancelled") refuse("not_found", "Source not found", 404);
        run("UPDATE source SET state='delivered' WHERE message_id=? AND state<>'delivered'", messageId);
      });
    },
    // Internal accepted semantic result; exact source and referent checks still
    // happen here, in the same commit that materializes the requests.
    classify({ sessionId, messageId, intents }) {
      return tx(() => {
        const e = enrollmentOf(sessionId); enabled(e);
        const s = get("SELECT * FROM source WHERE message_id=? AND enrollment_id=? AND state='delivered'", messageId, e.id);
        if (!s) refuse("not_found", "Delivered source not found", 404);
        if (s.classification) {
          const previous = parse(s.classification);
          if (s.classification_hash !== hash(intents)) refuse("idempotency_conflict", "Source classification is already recorded", 409);
          return previous;
        }
        if (!Array.isArray(intents) || intents.length > 4) refuse("invalid_input", "Too many request intents");
        let lastEnd = 0, adopted = false;
        const resolved = intents.map((i) => {
          requireObject(i, ["kind", "span", "title", "requestId", "resolvesIntakeId", "project"], ["kind", "span"]);
          requireObject(i.span, ["start", "end", "quote"]);
          exactSpan(s.text, { ...i.span, userMessageId: messageId });
          if (i.span.start < lastEnd || !["new", "revise", "follow_up", "uncertain"].includes(i.kind)) refuse("invalid_input", "Invalid intent spans");
          lastEnd = i.span.end;
          let clarification = null;
          if (i.resolvesIntakeId != null) {
            clarification = get("SELECT c.*,s.created_at FROM request_clarification c JOIN source s ON s.message_id=c.message_id WHERE c.id=? AND c.enrollment_id=?", i.resolvesIntakeId, e.id);
            if (!clarification || clarification.message_id === messageId || clarification.created_at > s.created_at) refuse("not_found", "Unresolved intake not found", 404);
            if (clarification.request_id) refuse("SOURCE_CONFLICT", "This intake was already resolved", 409);
          }
          if (["follow_up", "uncertain"].includes(i.kind)) {
            if (clarification) refuse("SOURCE_AMBIGUOUS", "A clarification must select work");
            let intakeId;
            if (i.kind === "uncertain") { intakeId = mint("intake"); run("INSERT INTO request_clarification(id,enrollment_id,message_id,start,end,quote) VALUES (?,?,?,?,?,?)", intakeId, e.id, messageId, i.span.start, i.span.end, i.span.quote); }
            return { ...i, ...(intakeId ? { intakeId } : {}), requestId: null, requestRevision: null };
          }
          requireString(i.title, 120);
          const span = { ...i.span, userMessageId: messageId };
          let id, revision;
          const objective = clarification ? `${clarification.quote}\n${i.span.quote}` : i.span.quote;
          // A launch that couldn't wait for this classification made an implicit request from this same message: the first new
          // ask adopts it (same ID, so the work already attached to it stays attached) instead of minting a duplicate.
          const implicit = i.kind === "new" && !adopted ? get("SELECT r.* FROM request r JOIN request_label l ON l.request_id=r.id WHERE r.enrollment_id=? AND l.implicit=1 AND json_extract(r.source_span,'$.userMessageId')=? ORDER BY r.created_at LIMIT 1", e.id, messageId) : null;
          if (implicit) {
            if (i.requestId != null) refuse("invalid_input", "New request IDs are server assigned");
            adopted = true; id = implicit.id; revision = implicit.revision;
            run("UPDATE request SET record_revision=record_revision+1,title=?,objective=?,source_span=?,updated_at=? WHERE id=?", i.title, objective, json(span), now(), id);
            run("DELETE FROM request_revision WHERE request_id=? AND revision=?", id, revision);
            run("UPDATE request_label SET implicit=0 WHERE request_id=?", id);
          } else if (i.kind === "new") {
            if (i.requestId != null) refuse("invalid_input", "New request IDs are server assigned");
            id = mint("req"); revision = 1;
            run("INSERT INTO request VALUES (?,?,?,?,?,?,?,?,?,?,?)", id, e.id, e.project_slug, revision, 1, i.title, objective, json(span), s.session_id, s.created_at, now());
          } else {
            const r = get("SELECT * FROM request WHERE id=? AND enrollment_id=?", i.requestId, e.id);
            if (!r) refuse("not_found", "Request not found", 404);
            id = r.id; revision = r.revision + 1;
            run("UPDATE request SET revision=?,record_revision=record_revision+1,title=?,objective=?,source_span=?,source_session=?,updated_at=? WHERE id=?", revision, i.title, objective, json(span), s.session_id, now(), id);
          }
          run("INSERT INTO request_revision VALUES (?,?,?,?,?,?)", id, revision, json(span), s.session_id, i.title, objective);
          run("INSERT OR IGNORE INTO request_journal(request_id,type,item_id) VALUES (?,'revision',?)", id, `${id}#${revision}`);
          labelProject(id, i.project);
          if (clarification) run("UPDATE request_clarification SET request_id=?,request_revision=?,resolver_message_id=?,resolver_span=? WHERE id=? AND request_id IS NULL", id, revision, messageId, json(span), clarification.id);
          return { ...i, requestId: id, requestRevision: revision };
        });
        run("UPDATE source SET classification=?,classification_hash=? WHERE message_id=?", json(resolved), hash(intents), messageId);
        return resolved;
      });
    },
    list({ projectSlug = null, limit = 20 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) refuse("invalid_input", "Invalid page size");
      const rows = projectSlug == null ? all("SELECT * FROM request ORDER BY updated_at DESC,id LIMIT ?", limit + 1) : all("SELECT * FROM request WHERE project_slug=? ORDER BY updated_at DESC,id LIMIT ?", projectSlug, limit + 1);
      return { v: 1, projectionRevision: watermark(), asOf: now(), requests: rows.slice(0, limit).map(row), partial: rows.length > limit };
    },
    detail(ref) { return { v: 1, projectionRevision: watermark(), asOf: now(), request: row(selected(ref)) }; },
    evidence({ request, cursor = null, limit = 20 }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) refuse("invalid_input", "Invalid page size");
      const r = selected(request);
      const filter = canonical({ channel: "evidence", request });
      const page = pageCursor(cursor, filter, limit);
      const rows = all("SELECT * FROM evidence WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?", r.id, page.last, limit + 1);
      const items = rows.slice(0, limit).map((ev) => ({ type: "evidence", item: evidenceRead(ev) }));
      return { v: 1, projectionRevision: page.revision, asOf: page.asOf, items,
        nextCursor: rows.length > limit ? signCursor({ ...page, v: 1, filter, limit, last: rows[limit - 1].seq }) : null };
    },
    // Trusted collector entry point, not exported over RPC/tools. Collectors
    // verify execution/tree/runner facts before writing; models cannot invoke it.
    recordEvidence({ request, requestRevision, attemptId = null, sourceKey, kind, summary, payload, sourceCreatedAt = null, sourceCompletedAt = null, observedAt, availability = "available" }) {
      requireString(sourceKey, 500); requireString(summary, 300);
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || ![sourceCreatedAt, sourceCompletedAt, observedAt].every((t) => t == null || (Number.isSafeInteger(t) && t >= 0)) || !["available", "missing", "expired", "unreadable", "unchecked"].includes(availability)) refuse("invalid_input", "Invalid evidence observation");
      if (!EVIDENCE_KINDS.includes(kind)) refuse("invalid_input", "Invalid evidence kind");
      if (Buffer.byteLength(json(payload)) > 64 * 1024) refuse("invalid_input", "Evidence is too large");
      return tx(() => {
        const r = selected(request);
        if (!get("SELECT 1 FROM request_revision WHERE request_id=? AND revision=?", r.id, requestRevision)) refuse("not_found", "Request revision not found", 404);
        if (attemptId && !get("SELECT 1 FROM attempt WHERE id=? AND request_id=? AND request_revision=?", attemptId, r.id, requestRevision)) refuse("not_found", "Attempt not found", 404);
        const data = { summary, payload, sourceCreatedAt, sourceCompletedAt, observedAt: observedAt ?? now(), availability };
        const h = hash({ request, requestRevision, attemptId, kind, data });
        const old = get("SELECT * FROM evidence WHERE source_key=?", sourceKey);
        if (old) {
          if (old.input_hash !== h) refuse("SOURCE_CONFLICT", "Evidence for this source is already recorded", 409);
          return evidenceRead(old);
        }
        const id = mint("ev");
        // A report may point at a code version and at earlier reports of the same request, whichever revision they were made under.
        const refs = [];
        if (kind === "report") {
          if (payload.codeVersionId != null) {
            if (typeof payload.codeVersionId !== "string" || !get("SELECT 1 FROM evidence WHERE id=? AND request_id=? AND kind='code-version'", payload.codeVersionId, r.id)) refuse("invalid_input", "That code version isn't part of this request");
            refs.push(payload.codeVersionId);
          }
          const refersTo = payload.refersTo ?? [];
          if (!Array.isArray(refersTo) || refersTo.length > 10 || new Set(refersTo).size !== refersTo.length) refuse("invalid_input", "A report can refer to at most 10 different earlier reports");
          for (const id of refersTo) {
            if (typeof id !== "string" || !get("SELECT 1 FROM evidence WHERE id=? AND request_id=? AND kind='report'", id, r.id)) refuse("invalid_input", "That report isn't part of this request");
            refs.push(id);
          }
        }
        if (attemptId) refs.push(...parse(get("SELECT inputs FROM attempt WHERE id=?", attemptId).inputs));
        run("INSERT INTO evidence (id,request_id,request_revision,attempt_id,source_key,input_hash,kind,recorded_at,data) VALUES (?,?,?,?,?,?,?,?,?)", id, r.id, requestRevision, attemptId, sourceKey, h, kind, now(), json(data));
        run("INSERT INTO request_journal(request_id,type,item_id) VALUES (?,'evidence',?)", r.id, id);
        for (const reference of new Set(refs)) run("INSERT INTO evidence_ref VALUES (?,?)", id, reference);
        run("UPDATE request SET record_revision=record_revision+1,updated_at=? WHERE id=?", now(), r.id);
        return evidenceRead(get("SELECT * FROM evidence WHERE id=?", id));
      });
    },
    // Who may report and about which request: a bound attempt about its own request, or the lead of a tracked conversation about a
    // request of that conversation. Nothing here looks at an agent's name or role.
    scopeForReport({ sessionId, requestId }) {
      const { enrollment: e, attempt: a } = scoped(sessionId);
      if (a) {
        if (!["launching", "started"].includes(a.status)) refuse("NOT_BOUND", "A current bound attempt is required", 403);
        const r = get("SELECT * FROM request WHERE id=?", a.request_id);
        return { request: refOf(r), requestRevision: a.request_revision, attemptId: a.id, agent: a.agent, inputs: parse(a.inputs) };
      }
      enabled(e);
      requireString(requestId, 200);
      const r = get("SELECT * FROM request WHERE id=? AND enrollment_id=?", requestId, e.id);
      if (!r) refuse("not_found", "That request isn't part of this conversation", 404);
      return { request: refOf(r), requestRevision: r.revision, attemptId: null, agent: null, inputs: [] };
    },
    codeVersion(request, id) {
      const r = selected(request);
      const ev = typeof id === "string" ? get("SELECT * FROM evidence WHERE id=? AND request_id=? AND kind='code-version'", id, r.id) : null;
      return ev ? evidenceRead(ev) : null;
    },
    scopedEvidence({ sessionId, request, requestRevision, ids }) {
      const { enrollment: e, attempt: own } = scoped(sessionId), r = selected(request);
      if (r.enrollment_id !== e.id || own && (own.request_id !== r.id || own.request_revision !== requestRevision)) refuse("not_found", "Evidence not found", 404);
      if (!Array.isArray(ids) || ids.length > 50 || new Set(ids).size !== ids.length) refuse("invalid_input", "Invalid evidence selection");
      return ids.map((id) => {
        const ev = get("SELECT * FROM evidence WHERE id=? AND request_id=? AND request_revision=?", id, r.id, requestRevision);
        if (!ev || own && !get(`WITH RECURSIVE visible(id) AS (
          SELECT value FROM json_each(?) UNION SELECT id FROM evidence WHERE attempt_id=?
          UNION SELECT er.referenced_id FROM evidence_ref er JOIN visible v ON v.id=er.evidence_id
        ) SELECT 1 FROM visible WHERE id=?`, own.inputs, own.id, id)) refuse("not_found", "Evidence not found in the scoped context", 404);
        return evidenceRead(ev);
      });
    },
    context({ sessionId, cursor = null }) {
      const { enrollment: e, attempt: own } = scoped(sessionId);
      const filter = canonical(["context", sessionId, e.id, own?.id ?? null]);
      const page = pageCursor(cursor, filter, 20);
      const requests = own ? all("SELECT r.id,r.project_slug,rr.revision,rr.title FROM request r JOIN request_revision rr ON rr.request_id=r.id WHERE r.id=? AND rr.revision=?", own.request_id, own.request_revision) : all("SELECT * FROM request WHERE enrollment_id=? ORDER BY updated_at DESC,id LIMIT 21", e.id);
      const sources = own
        ? all("SELECT * FROM source WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC,message_id", json(requestSpans(own.request_id, own.request_revision, true).map((s) => s.userMessageId)))
        : all("SELECT * FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id LIMIT 21", e.id);
      const operations = own ? all("SELECT * FROM operation WHERE id=?", own.operation_id) : all("SELECT * FROM operation WHERE enrollment_id=? ORDER BY rowid DESC LIMIT 21", e.id);
      const attempts = own ? [own] : all("SELECT a.* FROM attempt a JOIN request r ON r.id=a.request_id WHERE r.enrollment_id=? ORDER BY a.rowid DESC LIMIT 21", e.id);
      let bytes = 2048; // fixed envelope, keys, punctuation and the own-attempt record
      let partial = [requests, sources, operations, attempts].some((a) => a.length > 20);
      const bounded = (items) => {
        const out = [];
        for (const item of items.slice(0, 20)) {
          const n = Buffer.byteLength(json(item));
          if (bytes + n > 64 * 1024) { partial = true; break; }
          bytes += n; out.push(item);
        }
        return out;
      };
      const evidenceRows = visibleEvidence(e, own, page.last || Number.MAX_SAFE_INTEGER);
      if (evidenceRows.length > 20) partial = true;
      // Page evidence first so busy source/request lists cannot starve the
      // continuation stream. Oversized evidence fails loudly.
      const evidence = bounded(evidenceRows.map(evidenceRead));
      if (evidenceRows.length && !evidence.length) refuse("unavailable", "This evidence is too large for request context", 503);
      const eligibleRequests = bounded(requests.map((r) => ({ request: refOf(r), requestRevision: r.revision, title: r.title, project: projectOf(r.id), sourceSpans: requestSpans(r.id, own?.request_revision ?? r.revision, Boolean(own)) })));
      return {
        v: 1, projectionRevision: page.revision, asOf: page.asOf, enrollmentId: e.id, projectSlug: e.project_slug, enabled: Boolean(e.enabled),
        nextCursor: evidence.length < evidenceRows.length && evidence.length ? signCursor({ ...page, v: 1, filter, limit: 20, last: evidence.at(-1).sequence }) : null,
        delivered: bounded(sources.flatMap((s) => {
          if (own) return requestSpans(own.request_id, own.request_revision, true).filter((span) => span.userMessageId === s.message_id).map((span) => ({ userMessageId: s.message_id, text: s.text.slice(span.start, span.end), createdAt: s.created_at, classification: "resolved", spans: [{ ...span, request: { projectSlug: e.project_slug, requestId: own.request_id }, requestRevision: own.request_revision }] }));
          const intents = s.classification ? resolvedIntents(s) : [];
          return [{ userMessageId: s.message_id, text: s.text, createdAt: s.created_at, classification: !s.classification ? "pending" : intents.some((i) => i.kind === "uncertain" && !i.requestId) ? "uncertain" : "resolved", spans: intents.map((i) => ({ ...i.span, request: i.requestId ? { projectSlug: e.project_slug, requestId: i.requestId } : null, requestRevision: i.requestRevision })) }];
        })),
        requests: eligibleRequests, operations: bounded(operations.map(operation)), attempt: own ? attemptRead(own) : null,
        eligible: { codeVersions: bounded(evidence.filter((ev) => ev.kind === "code-version")), attempts: bounded(attempts.map(attemptRead)), reports: bounded(evidence.filter((ev) => ev.kind === "report")), evidence }, partial,
      };
    },
    // `direct`: the server already chose the request (attachTarget); bind to it without re-reading the source's classification.
    reserveOperation({ sessionId, messageId, callId, agent, source, inputEvidenceIds = [], requestId, requestRevision, continuationOperationId = null, dispatchRecord = null, intent = {}, direct = false }) {
      requireString(agent, 100);
      if (!direct && !source) refuse("REQUEST_REQUIRED", "Call request_context and pass source");
      requireString(messageId, 200); requireString(callId, 200);
      // Only after verified invocation. Lookup itself is deliberately independent
      // of the runtime's consume-once fence (the engine must call it first).
      return tx(() => {
        const e = enrollmentOf(sessionId);
        if (!e) refuse("not_enrolled", "Conversation isn't enrolled", 403);
        const full = { agent, source, inputEvidenceIds, requestId: requestId ?? null, requestRevision: requestRevision ?? null, ...(continuationOperationId ? { continuationOperationId } : {}), intent };
        const key = json([sessionId, messageId, callId]);
        const h = hash(full);
        const prior = get("SELECT * FROM operation WHERE producer_key=?", key);
        if (prior) {
          if (prior.input_hash !== h) refuse("idempotency_conflict", "This operation's input changed", 409);
          return operation(prior);
        }
        enabled(e);
        let r;
        if (direct) {
          r = get("SELECT * FROM request WHERE id=? AND enrollment_id=?", requestId, e.id);
          if (!r) refuse("not_found", "Request not found", 404);
          if (requestRevision && r.revision !== requestRevision) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409);
        } else r = resolveSource(e, source);
        const id = mint("op");
        run("INSERT INTO operation (id,producer_key,input_hash,enrollment_id,source_span,intent,agent,status) VALUES (?,?,?,?,?,?,?,?)", id, key, h, e.id, json(source), json(full), agent, "pending_binding");
        const o = get("SELECT * FROM operation WHERE id=?", id);
        const result = r ? bind(o, r) : operation(o);
        if (dispatchRecord) run("INSERT INTO request_delivery VALUES ('dispatch',?,?)", dispatchRecord.key, json({ ...dispatchRecord, operationId: id }));
        return result;
      });
    },
    // Best-effort choice of the request a launch attaches to; never a refusal. In order: the caller's source (its latest revision
    // when it moved on), the caller's request, with a project named the one ask of the message the launching turn answers, the most recent
    // human ask carrying a new/revise request (one for the named project first; the message the launching turn answers, when known, instead of the newest), else an implicit request made from the latest delivered human message. `{ reason }` when nothing can attach.
    attachTarget({ sessionId, source = null, requestId = null, turnMessageId = null, before = null, project = null, title: titleText = "" }) {
      return tx(() => {
        const e = enrollmentOf(sessionId);
        if (!e?.enabled) return { reason: "tracking is off for this conversation" };
        // An explicit project labels the chosen request (it wins over inference), except a fallback ask already about another project.
        const pick = (r, why, chosen = true) => {
          if (project && (chosen || !projectOf(r.id))) labelProject(r.id, project, { explicit: true });
          return { requestId: r.id, requestRevision: r.revision, source: parse(r.source_span), why };
        };
        const requestOf = (id) => (typeof id === "string" ? get("SELECT * FROM request WHERE id=? AND enrollment_id=?", id, e.id) : null);
        const asksOf = (s) => resolvedIntents(s).filter((i) => i.kind !== "follow_up" && i.requestId);
        const usable = (s) => s && s.enrollment_id === e.id && s.state === "delivered" && (before == null || s.created_at <= before);
        if (source && typeof source.userMessageId === "string") {
          const s = get("SELECT * FROM source WHERE message_id=?", source.userMessageId);
          if (usable(s) && s.classification) {
            const asks = asksOf(s), exact = asks.filter((i) => i.span.start === source.start && i.span.end === source.end);
            const chosen = exact.length === 1 ? exact[0] : asks.length === 1 ? asks[0] : null;
            const r = requestOf(chosen?.requestId);
            if (r) return pick(r, r.revision === chosen.requestRevision ? "the caller's source" : "the latest revision of the caller's request");
          }
        }
        const named = requestOf(requestId);
        if (named) return pick(named, "the caller's request");
        const recent = all("SELECT * FROM source WHERE enrollment_id=? AND state='delivered' AND (? IS NULL OR created_at<=?) ORDER BY created_at DESC,message_id DESC LIMIT 50", e.id, before, before);
        // With a project named, the launching turn's own message beats the project guess when it holds exactly one ask. Every
        // non-follow-up intent counts, an unresolved uncertain span included, so a message that may hold a second ask is left alone.
        // The named project labels that ask unless an earlier launch already gave it an explicit label.
        const turnSource = project && typeof turnMessageId === "string" ? recent.find((s) => s.message_id === turnMessageId) : null;
        if (turnSource?.classification) {
          const intents = resolvedIntents(turnSource).filter((i) => i.kind !== "follow_up");
          const r = intents.length === 1 ? requestOf(intents[0].requestId) : null;
          if (r) {
            if (!get("SELECT explicit FROM request_label WHERE request_id=?", r.id)?.explicit) labelProject(r.id, project, { explicit: true });
            return pick(r, "the ask the launching turn answers", false);
          }
        }
        if (project) {
          for (const s of recent) for (const i of s.classification ? asksOf(s).reverse() : []) {
            const r = requestOf(i.requestId);
            if (r && projectOf(r.id) === project) return pick(r, "the most recent request about that project");
          }
        }
        // A launch whose own turn is known belongs to the message that turn answers, never to a newer one that arrived meanwhile.
        const turn = typeof turnMessageId === "string" ? recent.find((s) => s.message_id === turnMessageId) : null;
        const candidates = turn ? [turn] : recent;
        let latest = candidates[0];
        for (const s of candidates) {
          // The newest unclassified ask may be the real one: its work must not land on an older request.
          if (!s.classification) { latest = s; break; }
          const r = requestOf(asksOf(s).at(-1)?.requestId);
          if (r) return pick(r, "the most recent human ask", false);
        }
        if (!latest?.text) return { reason: "no delivered human message to attach to" };
        const existing = get("SELECT r.* FROM request r JOIN request_label l ON l.request_id=r.id WHERE r.enrollment_id=? AND l.implicit=1 AND json_extract(r.source_span,'$.userMessageId')=? ORDER BY r.created_at LIMIT 1", e.id, latest.message_id);
        if (existing) return pick(existing, "the implicit request of the latest human message", false);
        const span = { userMessageId: latest.message_id, start: 0, end: latest.text.length, quote: latest.text };
        const title = (typeof titleText === "string" && titleText.trim() ? titleText : latest.text).trim().slice(0, 120);
        const id = mint("req");
        run("INSERT INTO request VALUES (?,?,?,?,?,?,?,?,?,?,?)", id, e.id, e.project_slug, 1, 1, title, latest.text, json(span), latest.session_id, latest.created_at, now());
        run("INSERT INTO request_revision VALUES (?,?,?,?,?,?)", id, 1, json(span), latest.session_id, title, latest.text);
        run("INSERT OR IGNORE INTO request_journal(request_id,type,item_id) VALUES (?,'revision',?)", id, `${id}#1`);
        run("INSERT INTO request_label(request_id,implicit) VALUES (?,1)", id);
        return pick(get("SELECT * FROM request WHERE id=?", id), "an implicit request from the latest human message");
      });
    },
    // A reservation that can no longer bind is abandoned so its launch can go ahead untracked.
    abandonPending(operationId) { return tx(() => run("UPDATE operation SET status='never_started' WHERE id=? AND status='pending_binding'", operationId)); },
    // A launch that provably never started (it was refused before the launch boundary) is prepared again under the SAME operation and
    // attempt (with a fresh job, session and message id: see below), on the request's latest revision. One compare-and-swap: of any number of simultaneous retries exactly one wins
    // (`true`); everything else sees an operation that is no longer never_started. `false` when it can't be tracked any more
    // (tracking is off, or no attempt was ever bound): the caller then starts the work untracked.
    reopenNeverStarted(operationId) {
      return tx(() => {
        const o = get("SELECT * FROM operation WHERE id=? AND status='never_started'", operationId);
        if (!o?.attempt_id || !o.request_id) return false;
        const e = get("SELECT * FROM enrollment WHERE id=?", o.enrollment_id);
        const r = get("SELECT revision FROM request WHERE id=?", o.request_id);
        if (!e?.enabled || !r) return false;
        // Fresh job, session and message ids: a launch the box released keeps its record, session and worktree (it never deletes them), so the
        // old ids already name those leftovers and a second launch under them would meet the kept record and never start.
        run("UPDATE operation SET status='prepared',request_revision=?,child_session_id=?,job_id=?,launch_message_id=?,result_message_id=? WHERE id=? AND status='never_started'", r.revision, mint("ses"), mint("job"), mint("msg"), mint("msg"), o.id);
        const reopened = get("SELECT child_session_id FROM operation WHERE id=?", o.id);
        run("UPDATE attempt SET status='prepared',request_revision=?,session_id=? WHERE id=?", r.revision, reopened.child_session_id, o.attempt_id);
        return true;
      });
    },
    requestProjects(ref) { const r = selected(ref), p = projectOf(r.id); return p && p !== r.project_slug ? [r.project_slug, p] : [r.project_slug]; },
    resolvePending(operationId) {
      return tx(() => {
        const o = get("SELECT * FROM operation WHERE id=?", operationId);
        if (!o) refuse("not_found", "Operation not found", 404);
        if (o.status !== "pending_binding") return operation(o);
        try {
          const e = get("SELECT * FROM enrollment WHERE id=?", o.enrollment_id); enabled(e);
          const r = resolveSource(e, parse(o.source_span));
          return r ? bind(o, r) : operation(o);
        } catch (e) {
          if (!(e instanceof RequestError) || !["SOURCE_AMBIGUOUS", "REVISION_CONFLICT", "not_enrolled", "not_found"].includes(e.code)) throw e;
          const refusal = { ok: false, code: e.code, error: e.message, launchState: "never_started", operationId };
          run("UPDATE operation SET status='never_started' WHERE id=?", o.id);
          run("INSERT OR REPLACE INTO request_delivery VALUES ('dispatch-refusal',?,?)", o.id, json(refusal));
          return operation(get("SELECT * FROM operation WHERE id=?", o.id));
        }
      });
    },
    transitionOperation(operationId, status) {
      // A launch that undoes itself before any session exists (launching) or is found to have never created one (unknown) never started.
      const next = { prepared: ["launching", "never_started"], launching: ["started", "unknown", "never_started"], unknown: ["started", "never_started"], started: ["terminal"] };
      return tx(() => {
        const o = get("SELECT * FROM operation WHERE id=?", operationId);
        if (!o) refuse("not_found", "Operation not found", 404);
        if (o.status === status) return operation(o);
        if (!next[o.status]?.includes(status)) refuse("OPERATION_PENDING", "This operation needs reconciliation before it can advance", 409);
        if (status === "launching") enabled(get("SELECT * FROM enrollment WHERE id=?", o.enrollment_id));
        run("UPDATE operation SET status=? WHERE id=?", status, o.id);
        if (o.attempt_id) run("UPDATE attempt SET status=? WHERE id=?", status, o.attempt_id);
        return operation(get("SELECT * FROM operation WHERE id=?", o.id));
      });
    },
    close() { if (db) db.close(); db = undefined; },
  };
}
