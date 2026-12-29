// The artifact record (spec 2026-12-18-work-modes-backend.md §2): what an agent made for a person to use. One table in the request
// store, written in short transactions, read only through the indexes in artifactSchema.mjs.
//
// Load rules every statement here keeps (artifactPlans.test.mjs fails the build on a table scan):
//  - every list read has a LIMIT and starts from an index prefix, bounded by the retention window;
//  - the only scan allowed is a covering-index scan of a partial/narrow index, named in `BOUNDED_SCANS`;
//  - reads are memoized per store version, so an idle screen costs nothing;
//  - nothing here opens delegate-jobs.json, routines.json or the opencode database.
import { readFile, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dropContext, raiseContext, settleContext } from "./contextText.mjs";
import { artifactKey } from "./contextKeys.mjs";
import { researchBlock, storedResearch } from "./researchLink.mjs";

export const KINDS = Object.freeze(["text", "link", "file", "report", "page"]);
export const ACTION_OF_KIND = Object.freeze({ text: "copy", link: "open", file: "download", report: "read", page: "open" });
/** The newest versions of a page that `artifacts:get` lists (the same title delivered again): far more than anyone steps through. Numbers stay absolute (v1 is the oldest), whatever is listed. */
export const VERSIONS_MAX = 200;
export const RETENTION_MS = 90 * 24 * 3600 * 1000;
export const READY_PER_PROJECT = 20;
export const READY_PER_BOX = 50;
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 100;
const MAX_FILTER_PROJECTS = 50;
const MAX_BODY_BYTES = 256 * 1024;
const HINT_WINDOW_MS = 1000;
const CACHE_ENTRIES = 64;
const PRUNE_BATCH = 200;
const CURSOR_RE = /^(\d{1,16}):(art_[0-9a-f-]{36})$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A refusal with a safe human sentence (rpc sends `rpcStatus` and the message to the client as is). */
export class ArtifactError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = "ArtifactError"; this.code = code; this.rpcStatus = status; }
}
const bad = (message) => new ArtifactError("invalid_input", message, 400);

// The Ready statements name their index (`INDEXED BY`): without stats the planner prefers the general project index, which walks the whole history.
const READY_SQL = "for_user=1 AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL";

/** Every statement the book runs, by name. `artifactPlans.test.mjs` runs EXPLAIN QUERY PLAN on each and fails on a table scan. */
export const STATEMENTS = Object.freeze({
  insert: "INSERT INTO artifact (id,source_key,version_key,project_slug,item_id,request_id,job_id,session_id,kind,source,title,preview,payload,size,agent,agent_name,model,for_user,created_at,expires_at,seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  bySourceKey: "SELECT * FROM artifact WHERE source_key=?",
  byId: "SELECT * FROM artifact WHERE id=?",
  versionCount: "SELECT COUNT(*) AS n FROM artifact WHERE version_key=?",
  versionsNewest: "SELECT id, created_at, json_extract(payload, '$.changes') AS changes FROM artifact WHERE version_key=? ORDER BY created_at DESC, id DESC LIMIT ?",
  versionsBefore: "SELECT COUNT(*) AS n FROM artifact WHERE version_key=? AND (created_at<? OR (created_at=? AND id<?))",
  newerVersion: "SELECT id FROM artifact WHERE version_key=? AND created_at>? AND id<>? ORDER BY created_at DESC LIMIT 1",
  supersedeOlder: "UPDATE artifact SET superseded_by=? WHERE version_key=? AND id<>? AND superseded_by IS NULL AND created_at<=?",
  supersedeSelf: "UPDATE artifact SET superseded_by=? WHERE id=?",
  markSeen: "UPDATE artifact SET seen_at=? WHERE id=? AND seen_at IS NULL",
  markDismissed: "UPDATE artifact SET dismissed_at=? WHERE id=? AND dismissed_at IS NULL",
  readyCounts: `SELECT project_slug, COUNT(*) AS n FROM artifact INDEXED BY artifact_ready WHERE ${READY_SQL} GROUP BY project_slug`,
  readyKeys: `SELECT project_slug, id FROM artifact INDEXED BY artifact_ready WHERE ${READY_SQL} ORDER BY created_at DESC, id DESC LIMIT ?`,
  readyIdsOfSource: `SELECT id FROM artifact INDEXED BY artifact_ready WHERE source=? AND ${READY_SQL} LIMIT ?`,
  // the unseen automatic PR links that are Ready, or could be (request-linked): what the Ready pass looks at
  openPulls: "SELECT id, job_id, payload, for_user FROM artifact INDEXED BY artifact_open_pulls WHERE source='pull-request' AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL AND (for_user=1 OR request_id IS NOT NULL) ORDER BY created_at DESC LIMIT ?",
  setForUser: "UPDATE artifact SET for_user=? WHERE id=? AND for_user<>? AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL",
  rowsByIds: "SELECT * FROM artifact WHERE id IN (SELECT value FROM json_each(?))",
  ofItem: "SELECT * FROM artifact WHERE item_id=? AND superseded_by IS NULL ORDER BY created_at DESC, id DESC LIMIT ?",
  readyOfProject: `SELECT * FROM artifact INDEXED BY artifact_ready WHERE project_slug=? AND ${READY_SQL} ORDER BY created_at DESC, id DESC LIMIT ?`,
  projectSlugs: "WITH RECURSIVE p(slug) AS (SELECT MIN(project_slug) FROM artifact UNION ALL SELECT (SELECT MIN(project_slug) FROM artifact WHERE project_slug>p.slug) FROM p WHERE slug IS NOT NULL) SELECT slug FROM p WHERE slug IS NOT NULL",
  chipCounts: "SELECT kind, COUNT(*) AS n FROM artifact INDEXED BY artifact_chips WHERE project_slug=? AND created_at>=? AND superseded_by IS NULL GROUP BY kind",
  pagesOfRun: "SELECT * FROM artifact INDEXED BY artifact_project WHERE project_slug=? AND created_at>=? AND created_at<=? AND +kind='page' AND (session_id=? OR job_id=?) ORDER BY created_at DESC, id DESC LIMIT ?",
  jobsOfSourceSince: "SELECT job_id FROM artifact WHERE created_at>=? AND source=? AND job_id IS NOT NULL ORDER BY created_at DESC LIMIT ?",
  itemNumbers: "SELECT id, number FROM item WHERE id IN (SELECT value FROM json_each(?))",
  pruneIds: `SELECT id, kind, payload, version_key FROM artifact WHERE created_at<? AND NOT (${READY_SQL}) ORDER BY created_at LIMIT ?`,
  deleteById: "DELETE FROM artifact WHERE id=?",
  // the numbers of a page's changes the person has sent (work/pageChanges.mjs keeps the rows)
  sentNumbers: "SELECT n FROM page_change WHERE lineage=? AND state='sent'",
  // a page's kept changes (work/pageChanges.mjs) go with its last version
  prunePageChanges: "DELETE FROM page_change WHERE lineage=?",
  prunePageHead: "DELETE FROM page_change_head WHERE lineage=?",
  metaGet: "SELECT value FROM work_meta WHERE key=?",
  metaSet: "INSERT INTO work_meta(key,value,at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, at=excluded.at",
});

/** Statements allowed to scan: one named index whose size is bounded by design (it holds only the rows Ready counts). */
export const BOUNDED_SCANS = Object.freeze({ readyCounts: "artifact_ready", readyKeys: "artifact_ready", readyIdsOfSource: "artifact_ready", openPulls: "artifact_open_pulls" });

/**
 * The list page, built from the filters in play (project, 0–4 kinds, cursor, superseded); the plan test runs every shape this can produce.
 * `+kind` keeps the kind filter a plain test on the rows the (project, time) range already yields, so no plan picks the kind index and re-sorts.
 */
export function pageSql({ project, kinds = 0, cursor = false, older = false }) {
  const where = [project ? "project_slug=?" : null, "created_at>=?", cursor ? "created_at<=?" : null, cursor ? "(created_at<? OR id<?)" : null,
    kinds ? `+kind IN (${Array(kinds).fill("?").join(",")})` : null, older ? null : "superseded_by IS NULL"].filter(Boolean);
  return `SELECT * FROM artifact WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`;
}

/** A page's name across its versions: a hash of the version key, which also holds the project or task scope. */
export const lineageOf = (versionKey) => createHash("sha256").update(versionKey).digest("hex").slice(0, 24);

const parse = (s) => { try { return JSON.parse(s); } catch { return {}; } };

/**
 * @param {{ handle: { get, all, run, tx }, now?: () => number, publish?: (evt: object) => void, projectName?: (slug: string) => string,
 *   bodyPath?: (id: string) => string, removeBody?: (id: string) => Promise<void>|void, setTimer?: typeof setTimeout, warn?: (...a) => void,
 *   pageUrl?: (pageId: string) => string|null, hasPage?: (pageId: string) => Promise<boolean>, removePage?: (pageId: string) => Promise<void>|void }} deps
 *   `pageUrl` / `hasPage` / `removePage` are the page store's (pageStore.mjs): the address the frame loads, whether the file is still there, and its removal with a pruned row.
 *   `researchEntry({ project, id })` is the research library's exact read of one entry (or null) and `researchUsers({ id, exceptSlug })` the names of the agents that use it: a report's "Research library" block in `artifacts:get` is that entry as the library has it now (work/researchLink.mjs).
 *   `handle` is the request store's `trackerHandle()`: the same connection, so a write here and a link there can share a transaction.
 *   `contextOf(id)` is the context text of an artifact for its panel (`artifacts:get`): the engine's stored block, never a model call.
 */
export function createArtifactBook({ handle, now = Date.now, publish = () => {}, projectName = (s) => s, bodyPath = null, removeBody = null, setTimer = setTimeout, warn = console.warn, onChange = () => {}, onRecorded = () => {}, contextOf = null, onSeen = () => {},
  pageUrl = () => null, hasPage = async () => false, removePage = null, researchEntry = null, researchUsers = null }) {
  let version = 0;
  const cache = { version: -1, entries: new Map() };
  const memo = (key, fn) => {
    if (cache.version !== version) { cache.entries.clear(); cache.version = version; }
    if (cache.entries.has(key)) { const v = cache.entries.get(key); cache.entries.delete(key); cache.entries.set(key, v); return v; }
    const value = fn();
    cache.entries.set(key, value);
    if (cache.entries.size > CACHE_ENTRIES) cache.entries.delete(cache.entries.keys().next().value);
    return value;
  };

  // `artifacts.changed {project}`: at most one per project per second (the first at once, one more when more arrived in the window).
  const hints = new Map();
  function hint(project) {
    const h = hints.get(project) ?? { last: 0, timer: null };
    hints.set(project, h);
    const send = () => { h.last = now(); h.timer = null; publish({ kind: "artifacts.changed", payload: { project } }); };
    const wait = h.last + HINT_WINDOW_MS - now();
    if (wait <= 0 && !h.timer) { send(); return; }
    if (h.timer) return;
    h.timer = setTimer(send, Math.max(0, wait));
    h.timer?.unref?.();
  }
  function changed(project) { version++; hint(project); try { onChange(project); } catch (e) { warn("[artifacts] change hook failed:", e?.message ?? e); } }

  const numbersOf = (rows) => {
    const ids = [...new Set(rows.map((r) => r.item_id).filter(Boolean))];
    if (!ids.length) return new Map();
    return new Map(handle.all(STATEMENTS.itemNumbers, JSON.stringify(ids)).map((r) => [r.id, r.number]));
  };
  function wire(r, numbers) {
    const payload = parse(r.payload);
    const row = {
      id: r.id, project: r.project_slug, projectName: projectName(r.project_slug), kind: r.kind, source: r.source, title: r.title,
      action: ACTION_OF_KIND[r.kind], createdAt: r.created_at, ready: !!r.for_user && r.seen_at == null && r.dismissed_at == null && r.superseded_by == null,
    };
    if (r.item_id) { row.itemId = r.item_id; const n = numbers.get(r.item_id); if (n != null) row.number = n; }
    // where it was made: the run that made it and the session that run (or Manta itself) was in. A conversation matches its own artifacts on these (UI build plan §1.1 S4).
    if (r.job_id) row.jobId = r.job_id;
    if (r.session_id) row.sessionId = r.session_id;
    // a routine's report names its run and routine, so Read opens that run's page (the Schedules page with the run selected)
    if (r.source === "routine" && typeof payload.runId === "string" && payload.runId) {
      row.runId = payload.runId;
      if (typeof payload.routineId === "string" && payload.routineId) row.routineId = payload.routineId;
    }
    // a research report: the library entry its task saved (the count is as it was when the report was delivered)
    const research = storedResearch(r.kind, payload);
    if (research) row.research = { sourceCount: research.sourceCount };
    if (r.preview) row.preview = r.preview;
    if (r.kind === "link" && typeof payload.url === "string") row.url = payload.url;
    if (r.size != null) row.size = r.size;
    if (r.expires_at != null) row.expiresAt = r.expires_at;
    if (r.agent) row.agent = r.agent;
    if (r.agent_name) row.agentName = r.agent_name;
    if (r.model) row.model = r.model;
    if (r.seen_at != null) row.seenAt = r.seen_at;
    if (r.dismissed_at != null) row.dismissedAt = r.dismissed_at;
    return row;
  }
  const wireAll = (rows) => { const numbers = numbersOf(rows); return rows.map((r) => wire(r, numbers)); };

  /**
   * Record one artifact. Idempotent on `sourceKey`: a retried call changes nothing and returns `created:false`. A newer record with the same
   * `versionKey` supersedes the older ones in the same transaction. `seen:true` (the one-time backfill) records it already seen.
   * `id` (optional, `art_` + uuid) is for a writer that stored the body file first, under that id.
   * `previous` in the answer: an older version of this one exists. A first version has nothing to compare with, so its `payload.changes` is not stored.
   */
  function record(input) {
    const t = now();
    const createdAt = Number.isFinite(input.createdAt) ? input.createdAt : t;
    const out = handle.tx(() => {
      const existing = handle.get(STATEMENTS.bySourceKey, input.sourceKey);
      if (existing) return { created: false, row: existing, previous: handle.get(STATEMENTS.versionsBefore, existing.version_key, existing.created_at, existing.created_at, existing.id).n > 0 };
      const id = input.id ?? `art_${randomUUID()}`; // a writer that stores a body file first names the id it wrote the file under
      const previous = handle.get(STATEMENTS.versionCount, input.versionKey).n > 0;
      const { changes, ...unchanged } = input.payload ?? {};
      const payload = previous && changes ? { ...unchanged, changes } : unchanged;
      handle.run(STATEMENTS.insert, id, input.sourceKey, input.versionKey, input.project, input.itemId ?? null, input.requestId ?? null, input.jobId ?? null, input.sessionId ?? null,
        input.kind, input.source, input.title, input.preview ?? null, JSON.stringify(payload), input.size ?? null,
        input.agent ?? null, input.agentName ?? null, input.model ?? null, input.forUser ? 1 : 0, createdAt, input.expiresAt ?? null, input.seen ? t : null);
      // an artifact for the person gets a context text, written once, later (the 60 s pass): the row is raised in this very transaction. One already seen (the backfill) gets none.
      if (input.forUser && !input.seen) raiseContext(handle, { key: artifactKey(id), itemId: input.itemId ?? null }, t);
      const newer = handle.get(STATEMENTS.newerVersion, input.versionKey, createdAt, id);
      if (newer) handle.run(STATEMENTS.supersedeSelf, newer.id, id);
      else handle.run(STATEMENTS.supersedeOlder, id, input.versionKey, id, createdAt);
      return { created: true, row: handle.get(STATEMENTS.byId, id), previous };
    });
    const row = wireAll([out.row])[0];
    if (out.created) {
      changed(input.project);
      // what the news needs: the row and the facts it was recorded with (the request, the session, whether it is for the person and not already seen)
      announce(row, { requestId: input.requestId ?? null, sessionId: input.sessionId ?? null, forUser: !!input.forUser, seen: !!input.seen });
    }
    return { created: out.created, row, previous: out.previous };
  }

  function announce(row, facts) {
    try { onRecorded({ row, ...facts }); } catch (e) { warn("[artifacts] record hook failed:", e?.message ?? e); }
  }

  /** The change numbers sent for the page with this version key. */
  function sentNumbers(versionKey) { return handle.all(STATEMENTS.sentNumbers, lineageOf(versionKey)).map((r) => r.n); }

  function projectsWithRows() { return handle.all(STATEMENTS.projectSlugs).map((r) => r.slug); }
  /** counts[project][kind], live rows inside the retention window: one indexed range per project. */
  function chipMatrix() {
    return memo("chips", () => {
      const since = now() - RETENTION_MS;
      const matrix = {};
      for (const slug of projectsWithRows()) {
        const row = Object.fromEntries(KINDS.map((k) => [k, 0]));
        for (const r of handle.all(STATEMENTS.chipCounts, slug, since)) if (r.kind in row) row[r.kind] = r.n;
        matrix[slug] = row;
      }
      return matrix;
    });
  }
  function chipCounts({ projects, kinds }) {
    const matrix = chipMatrix();
    const byProject = {}, byKind = Object.fromEntries(KINDS.map((k) => [k, 0]));
    for (const [slug, row] of Object.entries(matrix)) {
      const kindsHere = kinds?.length ? kinds : KINDS;
      byProject[slug] = kindsHere.reduce((n, k) => n + row[k], 0);
      if (!projects?.length || projects.includes(slug)) for (const k of KINDS) byKind[k] += row[k];
    }
    return { byProject, byKind };
  }

  function readyCounts() {
    return memo("readyCounts", () => {
      const byProject = {};
      let total = 0;
      for (const r of handle.all(STATEMENTS.readyCounts)) { byProject[r.project_slug] = r.n; total += r.n; }
      return { byProject, total };
    });
  }
  /**
   * The ids of the newest Ready rows of the whole box, at most `READY_PER_PROJECT` of any one project and `READY_PER_BOX` in all: ONE covering read of
   * `artifact_ready` (its keys only, newest first), then the per-project cap in memory. Reads further only when the cap dropped rows (one project
   * dominating the newest ones), doubling its window each time, so the common answer is a single read of ~50 keys, not one query per project.
   */
  function readyIdsOfBox() {
    for (let limit = READY_PER_BOX; ; limit *= 2) {
      const keys = handle.all(STATEMENTS.readyKeys, limit);
      const perProject = new Map();
      const ids = [];
      for (const k of keys) {
        const n = perProject.get(k.project_slug) ?? 0;
        if (n >= READY_PER_PROJECT) continue;
        perProject.set(k.project_slug, n + 1);
        ids.push(k.id);
        if (ids.length >= READY_PER_BOX) return ids;
      }
      if (keys.length < limit) return ids; // (every Ready row was looked at)
    }
  }
  /** Ready rows, newest first: ≤ 20 per project and ≤ 50 for the box, with the counts. */
  function ready({ project } = {}) {
    if (project != null && !(typeof project === "string" && SLUG_RE.test(project))) throw bad("Invalid project");
    return memo(`ready:${project ?? ""}`, () => {
      const counts = readyCounts();
      let rows;
      if (project) rows = counts.byProject[project] ? handle.all(STATEMENTS.readyOfProject, project, READY_PER_PROJECT) : [];
      else {
        const ids = counts.total ? readyIdsOfBox() : [];
        const byId = new Map(ids.length ? handle.all(STATEMENTS.rowsByIds, JSON.stringify(ids)).map((r) => [r.id, r]) : []);
        rows = ids.map((id) => byId.get(id)).filter(Boolean); // (a row marked seen between the two reads is simply left out)
      }
      return { rows: wireAll(rows), counts };
    });
  }

  function parseFilter(input) {
    const o = input && typeof input === "object" ? input : {};
    const projects = o.projects == null ? null : o.projects;
    if (projects != null && (!Array.isArray(projects) || projects.length > MAX_FILTER_PROJECTS || !projects.every((p) => typeof p === "string" && SLUG_RE.test(p)))) throw bad("Invalid projects filter");
    const kinds = o.kinds == null ? null : o.kinds;
    if (kinds != null && (!Array.isArray(kinds) || !kinds.every((k) => KINDS.includes(k)))) throw bad("Invalid kinds filter");
    const limit = o.limit == null ? PAGE_DEFAULT : o.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) throw bad(`limit must be a whole number from 1 to ${PAGE_MAX}`);
    let cursor = null;
    if (o.before != null) {
      const m = typeof o.before === "string" ? CURSOR_RE.exec(o.before) : null;
      if (!m) throw bad("Invalid cursor");
      cursor = { at: Number(m[1]), id: m[2] };
    }
    return { projects: projects?.length ? [...new Set(projects)] : null, kinds: kinds?.length ? [...new Set(kinds)] : null, limit, cursor, older: o.includeOlder === true };
  }
  /** One keyset page across any-of projects and any-of kinds, newest first; the chip counts ride along. */
  function all(input) {
    const f = parseFilter(input);
    return memo(`all:${JSON.stringify([f.projects, f.kinds, f.limit, f.cursor, f.older])}`, () => {
      const since = now() - RETENTION_MS;
      const pageOf = (slug) => {
        const args = [];
        if (slug) args.push(slug);
        args.push(since);
        if (f.cursor) args.push(f.cursor.at, f.cursor.at, f.cursor.id);
        if (f.kinds) args.push(...f.kinds);
        args.push(f.limit + 1);
        return handle.all(pageSql({ project: !!slug, kinds: f.kinds?.length ?? 0, cursor: !!f.cursor, older: f.older }), ...args);
      };
      const rows = (f.projects ? f.projects.flatMap(pageOf) : pageOf(null)).sort(newestFirst);
      const more = rows.length > f.limit;
      const page = rows.slice(0, f.limit);
      const last = page.at(-1);
      return { rows: wireAll(page), nextCursor: more && last ? `${last.created_at}:${last.id}` : null, counts: chipCounts(f) };
    });
  }

  /** Does this artifact still wait unopened for the person (not seen, dismissed or superseded)? False for one that is gone. */
  function isReady(id) {
    const r = typeof id === "string" ? handle.get(STATEMENTS.byId, id) : null;
    return !!r && !!r.for_user && r.seen_at == null && r.dismissed_at == null && r.superseded_by == null;
  }

  /** One batch of Ready ids by source, using the partial Ready index. */
  function readyIdsOfSource(source) {
    return handle.all(STATEMENTS.readyIdsOfSource, source, 200).map((r) => r.id);
  }

  /** The unseen automatic PR links that are Ready or could be, newest first: one walk of their own partial index. */
  function openPulls(limit = 500) {
    return handle.all(STATEMENTS.openPulls, limit).map((r) => ({ id: r.id, jobId: r.job_id ?? null, payload: parse(r.payload), forUser: !!r.for_user }));
  }

  /**
   * Put an unseen artifact in Ready, or take it out, without marking it seen. Its context text is raised or dropped with it, and one that enters Ready is
   * announced like a new one. False when nothing changed.
   */
  function setForUser(id, forUser) {
    const before = found(id);
    const flag = forUser ? 1 : 0;
    const changes = handle.tx(() => {
      const n = handle.run(STATEMENTS.setForUser, flag, id, flag).changes;
      // dropped, not settled: a settled key is never raised again, and this one may come back
      if (n) (forUser ? raiseContext(handle, { key: artifactKey(id), itemId: before.item_id }, now()) : dropContext(handle, artifactKey(id)));
      return n;
    });
    if (!changes) return false;
    changed(before.project_slug);
    if (forUser) announce(wireAll([handle.get(STATEMENTS.byId, id)])[0], { requestId: before.request_id, sessionId: before.session_id, forUser: true, seen: false });
    return true;
  }

  /** The newest artifacts of one item (the task panel): one lookup by `artifact_item`, at most `limit` rows, superseded ones left out. */
  function ofItem(itemId, limit = 10) {
    return wireAll(handle.all(STATEMENTS.ofItem, itemId, Math.min(Math.max(1, limit | 0), 50)));
  }

  const found = (id) => {
    if (typeof id !== "string" || !/^art_[0-9a-f-]{36}$/.test(id)) throw bad("Invalid artifact id");
    const r = handle.get(STATEMENTS.byId, id);
    if (!r) throw new ArtifactError("not_found", "Artifact not found", 404);
    return r;
  };
  /** One row as the lists show it (no body, no availability check); a refusal when it is not there. */
  function rowOf(id) { return wireAll([found(id)])[0]; }
  /** What the box needs to act on a page artifact (Share copies its file and records the link as made from it): the page store's id (the secret half of its address: never sent to a client) and who made it. */
  function pageIdOf(id) {
    const r = found(id);
    const pageId = r.kind === "page" ? parse(r.payload).pageId : null;
    if (typeof pageId !== "string") throw bad("This artifact is not a page");
    return {
      pageId, title: r.title,
      made: { project: r.project_slug, itemId: r.item_id, requestId: r.request_id, jobId: r.job_id, sessionId: r.session_id, agent: r.agent, agentName: r.agent_name, model: r.model },
    };
  }
  /** Set seen once; repeated calls change nothing. Called after the primary action succeeded. */
  function seen(id) {
    const before = found(id);
    const changes = handle.run(STATEMENTS.markSeen, now(), id).changes;
    if (changes) {
      settleContext(handle, artifactKey(id), now());
      changed(before.project_slug); // (seen: its context is never written or rewritten; what was written stays readable)
      // the producer is told once, at the change itself (a routine run's report: its run is read). Never throws: the row is already seen.
      try { onSeen({ id, source: before.source, project: before.project_slug, payload: parse(before.payload) }); } catch (e) { warn("[artifacts] seen hook failed:", e?.message ?? e); }
    }
    return { ok: true, row: wireAll([handle.get(STATEMENTS.byId, id)])[0] };
  }
  /** Set seen the artifact recorded under this source key (once; none, or one already seen, changes nothing). Answers whether it was found. */
  function seenBySourceKey(sourceKey) {
    const row = handle.get(STATEMENTS.bySourceKey, sourceKey);
    if (!row) return false;
    if (row.seen_at == null) seen(row.id);
    return true;
  }
  function dismiss(id) {
    const before = found(id);
    const changes = handle.run(STATEMENTS.markDismissed, now(), id).changes;
    if (changes) { settleContext(handle, artifactKey(id), now()); changed(before.project_slug); }
    return { ok: true, row: wireAll([handle.get(STATEMENTS.byId, id)])[0] };
  }

  async function bodyOf(r) {
    if (r.kind !== "text" && r.kind !== "report") return { body: null, present: null };
    if (!bodyPath) return { body: null, present: false };
    try {
      const text = await readFile(bodyPath(r.id), "utf8");
      return { body: text.length > MAX_BODY_BYTES ? text.slice(0, MAX_BODY_BYTES) : text, present: true };
    } catch (e) {
      if (e?.code === "ENOENT") return { body: null, present: false };
      throw e;
    }
  }
  async function availabilityOf(r, bodyPresent) {
    if (r.expires_at != null && r.expires_at <= now()) return "expired";
    if (r.kind === "file") {
      const p = parse(r.payload).path;
      if (typeof p !== "string") return "missing";
      try { await stat(p); return "available"; } catch (e) { if (e?.code === "ENOENT") return "missing"; throw e; }
    }
    if (r.kind === "text" || r.kind === "report") return bodyPresent ? "available" : "missing";
    if (r.kind === "page") { const id = parse(r.payload).pageId; return typeof id === "string" && await hasPage(id) ? "available" : "missing"; }
    return "available";
  }
  /**
   * A page's address for the frame, its lineage, its number, the newest `VERSIONS_MAX` of its versions (newest first, absolutely numbered: v1 is the oldest row of the title) and the spots its agent marked for feedback.
   * The versions of one title are the rows sharing its version key; none is deleted when a newer one supersedes it. `latestId` is the newest row whatever the cap, so feedback goes to the real latest producer.
   * (A version number counts the rows that still exist: retention removes rows past 90 days.)
   */
  function pageOf(r, payload) {
    const total = handle.get(STATEMENTS.versionCount, r.version_key).n;
    const newest = handle.all(STATEMENTS.versionsNewest, r.version_key, VERSIONS_MAX);
    // v1 has nothing to compare with, whatever it was delivered with (retention can make a later row the oldest)
    const changesOf = (number, changes) => (number > 1 && typeof changes === "string" && changes ? { changes } : {});
    const versions = newest.map((v, i) => ({ id: v.id, version: total - i, createdAt: v.created_at, ...changesOf(total - i, v.changes) }));
    const before = handle.get(STATEMENTS.versionsBefore, r.version_key, r.created_at, r.created_at, r.id).n;
    return {
      url: typeof payload.pageId === "string" ? pageUrl(payload.pageId) : null,
      // `lineage` names the page across its versions (a hash of the version key, which also holds the project or task scope): the app keeps an unsent note under it, so a new version or another version of the same page keeps it and another page never gets it
      lineage: lineageOf(r.version_key),
      version: before + 1, latestId: versions[0]?.id ?? r.id, versions,
      ...changesOf(before + 1, payload.changes),
      feedback: Array.isArray(payload.feedback) ? payload.feedback : [],
      // the agent's answer per numbered change, for this version
      ...(Array.isArray(payload.answers) ? { answers: payload.answers } : {}),
      // what the page declared its own controls show (`pageViews.mjs`), for notes to remember and reopen their screen; absent on a plain page
      ...(payload.views ? { views: payload.views } : {}),
    };
  }
  /**
   * The row, its body (text/report), and whether it can still be used. Opening a panel never starts a model call and never lists a store:
   * one row by key, and (a file only) one stat. `context` is the context-text engine's stored block (`{state, text, sources, writtenAt, stale}`;
   * `pending` until the 60 s pass has written it); null for an artifact that never gets one (not for the person, or recorded already seen).
   * `markSeen` marks the row seen only when `availability` is "available".
   */
  async function get({ id, markSeen = false } = {}) {
    let r = found(id);
    const { body, present } = await bodyOf(r);
    const availability = await availabilityOf(r, present);
    // seen only once what the person asked to read is found: a report whose body is gone (or a file or link that is gone or expired) stays Ready, since nothing was shown
    if (markSeen === true && availability === "available" && r.seen_at == null) { seen(id); r = handle.get(STATEMENTS.byId, id); }
    const payload = parse(r.payload);
    const out = { row: wireAll([r])[0], availability, context: r.for_user && r.source !== "backfill" && contextOf ? contextOf(r.id) : null };
    if (body != null) out.body = body;
    if (r.kind === "file") out.file = { sessionId: r.session_id, name: payload.name ?? null, mime: payload.mime ?? null, path: typeof payload.path === "string" ? payload.path : null };
    if (r.kind === "page") out.page = pageOf(r, payload);
    const research = storedResearch(r.kind, payload);
    if (research && researchEntry) out.research = await researchBlock(research, { entryById: researchEntry, usersOf: researchUsers ?? (async () => []), warn });
    return out;
  }

  /** Retention: rows older than 90 days go with their body files, unless they are still Ready. Bounded per pass. */
  async function prune() {
    const rows = handle.all(STATEMENTS.pruneIds, now() - RETENTION_MS, PRUNE_BATCH);
    const ids = rows.map((r) => r.id);
    for (const r of rows) {
      handle.tx(() => {
        handle.run(STATEMENTS.deleteById, r.id);
        if (r.kind !== "page" || handle.get(STATEMENTS.versionCount, r.version_key).n > 0) return;
        const lineage = lineageOf(r.version_key);
        handle.run(STATEMENTS.prunePageChanges, lineage);
        handle.run(STATEMENTS.prunePageHead, lineage);
      });
      try { await removeBody?.(r.id); } catch (e) { warn("[artifacts] couldn't remove a pruned body:", e?.code ?? e?.message ?? e); }
      const pageId = r.kind === "page" ? parse(r.payload).pageId : null;
      if (typeof pageId === "string") try { await removePage?.(pageId); } catch (e) { warn("[artifacts] couldn't remove a pruned page:", e?.code ?? e?.message ?? e); }
    }
    if (ids.length) version++;
    return ids.length;
  }

  /**
   * The pages a routine run delivered while it ran (HTML artifacts step 2: the report page draws them in its card): the page artifacts of the run's session or job, in the run's project, made between
   * `from` and `to`. Oldest first, at most `limit`. A page replaced by a newer one OF THE SAME RUN shows only the newer; one a LATER run replaced stays (an old run keeps its numbers: superseded rows stay
   * readable). `url` is what the frame loads (null: this box has no address for pages). One indexed range of `artifact_project`, bounded.
   * @returns {Array<{ id: string, title: string, createdAt: number, url: string|null }>}
   */
  function pagesOfRun({ project, sessionId = null, jobId = null, from, to, limit = 6 }) {
    if (!(typeof project === "string" && SLUG_RE.test(project)) || !(sessionId || jobId) || !Number.isFinite(from) || !Number.isFinite(to)) return [];
    const rows = handle.all(STATEMENTS.pagesOfRun, project, from, to, sessionId ?? "", jobId ?? "", 50);
    const newestOfTitle = new Map();
    for (const r of rows) if (!newestOfTitle.has(r.version_key)) newestOfTitle.set(r.version_key, r); // (newest first: the first of a title is its newest)
    return [...newestOfTitle.values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1)).slice(0, Math.max(1, limit | 0))
      .map((r) => { const pageId = parse(r.payload).pageId; return { id: r.id, title: r.title, createdAt: r.created_at, url: typeof pageId === "string" ? pageUrl(pageId) : null }; });
  }

  /** The runs (job ids) that already have an artifact of `source` recorded since `since`: one range of `artifact_time`, at most `limit` rows. */
  function jobsWith(source, since, limit = 500) {
    return new Set(handle.all(STATEMENTS.jobsOfSourceSince, since, source, limit).map((r) => r.job_id));
  }

  const meta = {
    get: (key) => handle.get(STATEMENTS.metaGet, key)?.value ?? null,
    set: (key, value) => handle.run(STATEMENTS.metaSet, key, value, now()),
  };

  return { record, sentNumbers, ready, readyCounts, readyIdsOfSource, openPulls, setForUser, all, get, rowOf, pageIdOf, ofItem, isReady, seen, seenBySourceKey, dismiss, prune, pagesOfRun, jobsWith, meta, version: () => version, _tx: handle.tx };
}

const newestFirst = (a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
