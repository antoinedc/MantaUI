// Schema 3 of the request store: tracking records plain facts, no review concept, verdicts or delivery gates.
// Everything the earlier schemas stored stays readable: reviews and findings become reports (their verdict word is only a label
// now), the fixture's build / deployment / check records become read-only `legacy` items, and the derived delivery phases go.
import { basename, dirname, join } from "node:path";
import { existsSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { RequestError } from "./errors.mjs";

const parse = (value) => JSON.parse(value);
const HEADROOM_BYTES = 64 * 1024 * 1024;
const swap = (key, from, to) => (key.startsWith(from) ? to + key.slice(from.length) : key);

/** What identifies the state a store (or a copy of it) was in: its schema and the revision the store counts every change with. */
function stateOf(db) {
  return `${db.prepare("PRAGMA user_version").get().user_version}/${db.prepare("SELECT revision FROM meta WHERE id=1").get()?.revision}`;
}

/**
 * A finished copy of this store, in this state, that an earlier attempt at the same step already made (`<name>.<tag>-<date>[-n]`, any
 * day). A step that fails rolls back and is tried again on the next open; without this each try would add another full copy. A copy
 * that can't be opened or holds another state (the store changed since) is not the one to reuse, so a fresh copy is made instead.
 */
function existingCopy(d, path, tag) {
  const own = new RegExp(`^${basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.${tag}-\\d{4}-\\d{2}-\\d{2}(-\\d+)?$`);
  const want = stateOf(d);
  for (const name of readdirSync(dirname(path)).filter((n) => own.test(n)).sort().reverse()) {
    const file = join(dirname(path), name);
    let copy;
    try {
      copy = new DatabaseSync(file, { readOnly: true });
      if (stateOf(copy) === want) return file;
    } catch { /* not a readable copy of this store: it is passed over and a new one is made if none matches */ } finally { copy?.close(); }
  }
  return null;
}

/**
 * The one-time copy made BEFORE the first rewrite of a store older than the step: `<name>.<tag>-<YYYY-MM-DD>` beside it (a later
 * start never overwrites one). A consistent snapshot of the live database, not a file copy, so it holds under WAL. When an earlier
 * try of the same step already made a copy of the store as it is now, that copy is returned and no new one is made. It throws
 * when it can't be made (no room, write failure) and the caller then leaves the store exactly as it was.
 */
export function copyStoreBeforeV3(d, path, { now = Date.now, tag = "pre-v3", freeBytes = (dir) => { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } } = {}) {
  const fail = (why) => new RequestError("tracking_unavailable", `Request tracking couldn't make a safety copy of its store, so it was left unchanged (${why})`, 503);
  const dir = dirname(path), day = new Date(now()).toISOString().slice(0, 10);
  const reuse = existingCopy(d, path, tag);
  if (reuse) return reuse;
  let size;
  try { size = statSync(path).size; } catch (e) { throw fail(e?.message ?? e); }
  const free = freeBytes(dir);
  if (free < size + HEADROOM_BYTES) throw fail(`only ${free} bytes free for a ${size} byte store`);
  let name = join(dir, `${basename(path)}.${tag}-${day}`);
  for (let n = 1; existsSync(name); n++) name = join(dir, `${basename(path)}.${tag}-${day}-${n}`);
  const tmp = `${name}.tmp`;
  try {
    if (existsSync(tmp)) unlinkSync(tmp);
    d.prepare("VACUUM INTO ?").run(tmp);
    if (!statSync(tmp).size) throw new Error("the copy is empty");
    renameSync(tmp, name);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* a partial copy is never left behind; nothing to remove */ }
    throw fail(e?.message ?? e);
  }
  return name;
}

const firstLine = (text) => String(text ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 300) ?? "";

/** The schema 2 → 3 rewrite. Runs inside the caller's transaction; `hash` is the store's evidence hash so idempotent re-records still match. */
export function migrateEvidenceToV3(d, hash) {
  const resolvedBy = new Map();
  for (const r of d.prepare("SELECT review_id,finding_id FROM finding_resolution").all()) resolvedBy.set(r.review_id, [...(resolvedBy.get(r.review_id) ?? []), r.finding_id]);
  const agentOf = d.prepare("SELECT agent FROM attempt WHERE id=?");
  const update = d.prepare("UPDATE evidence SET kind=?,source_key=?,input_hash=?,data=? WHERE seq=?");
  for (const ev of d.prepare("SELECT ev.*,r.project_slug FROM evidence ev JOIN request r ON r.id=ev.request_id ORDER BY ev.seq").all()) {
    const old = parse(ev.data), p = old.payload ?? {};
    const agent = ev.attempt_id ? agentOf.get(ev.attempt_id)?.agent ?? null : null;
    const report = (text, label, codeVersionId, refersTo, checkoutUnchanged = null) => ({ text, label, codeVersionId: codeVersionId ?? null, refersTo, agent, startedFromCodeVersion: null, checkoutUnchanged });
    let kind, key = ev.source_key, summary = old.summary, payload;
    if (ev.kind === "revision") { kind = "code-version"; key = swap(key, "revision:", "code-version:"); payload = p; }
    else if (ev.kind === "review") { kind = "report"; payload = report(old.summary, typeof p.verdict === "string" ? p.verdict : null, p.revisionEvidenceId, resolvedBy.get(ev.id) ?? [], p.reviewedTreeShaBefore !== undefined ? p.reviewedTreeShaBefore === p.reviewedTreeShaAfter : null); }
    else if (ev.kind === "finding") { kind = "report"; payload = report(typeof p.text === "string" ? p.text : old.summary, "finding", p.revisionEvidenceId, []); }
    else if (ev.kind === "terminal") { kind = "work-ended"; key = swap(key, "terminal:", "work-ended:"); payload = p; summary = "Work ended"; }
    else if (ev.kind === "milestone" && ev.source_key.startsWith("revision-unavailable:")) { kind = "ended-uncommitted"; key = swap(key, "revision-unavailable:", "ended-uncommitted:"); payload = { reason: p.reason ?? "uncommitted-or-unavailable-output" }; summary = "Ended with uncommitted changes; no code version was recorded"; }
    else if (["build", "deployment", "check-plan", "verification", "milestone"].includes(ev.kind)) { kind = "legacy"; payload = { legacyKind: ev.kind, original: { summary: old.summary, payload: p } }; }
    else continue; // already a schema 3 kind (nothing to convert)
    const data = { ...old, summary: kind === "report" ? firstLine(payload.text) || summary : summary, payload };
    update.run(kind, key, hash({ request: { projectSlug: ev.project_slug, requestId: ev.request_id }, requestRevision: ev.request_revision, attemptId: ev.attempt_id, kind, data }), JSON.stringify(data), ev.seq);
  }
  d.exec("DROP TABLE finding_resolution");
  d.exec("ALTER TABLE attempt ADD COLUMN started_at INTEGER");
  // The derived delivery phases are dropped; the notification outbox and policies stay as read-only history.
  if (d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_delivery'").get()) d.exec("DELETE FROM request_delivery WHERE kind='projection'");
}

/**
 * The timeline holds revisions and answers too. Rebuild each request's journal in time order from what is stored: its revisions (when their
 * source message was sent), its answers (when recorded) and the journal rows it already had (an attempt with no recorded start takes the
 * time of the row before it). Ties keep revision, then earlier row, then answer.
 */
export function rebuildJournalV3(d) {
  d.exec("CREATE TABLE IF NOT EXISTS request_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, type TEXT NOT NULL, item_id TEXT NOT NULL, UNIQUE(type,item_id))");
  const old = d.prepare("SELECT * FROM request_journal ORDER BY seq").all();
  const insert = d.prepare("INSERT INTO request_journal(request_id,type,item_id) VALUES (?,?,?)");
  const evidenceAt = d.prepare("SELECT recorded_at FROM evidence WHERE id=?"), attemptAt = d.prepare("SELECT started_at FROM attempt WHERE id=?");
  const sourceAt = d.prepare("SELECT created_at FROM source WHERE message_id=?");
  const items = [];
  const hasAnswers = Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_answer'").get()); // the earliest stores had no answers table yet
  for (const r of d.prepare("SELECT id,created_at FROM request").all()) {
    const mine = [];
    let last = r.created_at;
    old.filter((j) => j.request_id === r.id && ["evidence", "attempt"].includes(j.type)).forEach((j, order) => {
      last = (j.type === "evidence" ? evidenceAt.get(j.item_id)?.recorded_at : attemptAt.get(j.item_id)?.started_at) ?? last;
      mine.push({ rank: 1, time: last, order, type: j.type, item: j.item_id });
    });
    for (const rr of d.prepare("SELECT revision,source_span FROM request_revision WHERE request_id=?").all(r.id)) mine.push({ rank: 0, time: sourceAt.get(parse(rr.source_span).userMessageId)?.created_at ?? r.created_at, order: rr.revision, type: "revision", item: `${r.id}#${rr.revision}` });
    for (const a of hasAnswers ? d.prepare("SELECT id,data FROM request_answer WHERE request_id=? ORDER BY seq").all(r.id) : []) mine.push({ rank: 2, time: parse(a.data).recordedAt ?? last, order: 0, type: "answer", item: a.id });
    mine.sort((x, y) => x.time - y.time || x.rank - y.rank || x.order - y.order);
    items.push(...mine.map((m) => [r.id, m.type, m.item]));
  }
  d.exec("DELETE FROM request_journal");
  for (const row of items) insert.run(...row);
}
