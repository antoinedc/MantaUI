// The box's copy of a person's notes and changes on a delivered page (docs/superpowers/specs/2026-12-28-visual-mockups-technical.md P1.4, P1.5), behind the
// `artifacts:page-changes*` channels. One row per change, keyed by the page's lineage, which the box works out from the artifact id (a client never names it).
// The box owns `state`, `sent`, `outcome`, `rev` and the numbers. Nothing here logs what a person typed or page text, and no refusal quotes it.
import { ArtifactError, STATEMENTS as ARTIFACTS, lineageOf } from "./artifactBook.mjs";
import { CHANGE_CAPS as C, checkChange, checkFound, outcomeOf } from "../../shared/pageChanges.mjs";

/** Every statement the store runs, by name (`artifactPlans.test.mjs` holds them to "no table scan"). */
export const PAGE_CHANGE_STATEMENTS = Object.freeze({
  versionOf: "SELECT version_key, created_at FROM artifact WHERE id=?",
  head: "SELECT rev, sent_n, sent_line FROM page_change_head WHERE lineage=?",
  setHead: "INSERT INTO page_change_head (lineage,rev,sent_n,sent_line,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(lineage) DO UPDATE SET rev=excluded.rev, sent_n=excluded.sent_n, sent_line=excluded.sent_line, updated_at=excluded.updated_at",
  rows: "SELECT id, n, state, rev, body FROM page_change WHERE lineage=?",
  index: "SELECT id, n, state, updated_at FROM page_change WHERE lineage=?",
  row: "SELECT n, state, rev, body FROM page_change WHERE lineage=? AND id=?",
  insert: "INSERT INTO page_change (lineage,id,n,state,rev,body,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
  update: "UPDATE page_change SET state=?, rev=?, body=?, updated_at=? WHERE lineage=? AND id=?",
  remove: "DELETE FROM page_change WHERE lineage=? AND id=?",
});
const S = PAGE_CHANGE_STATEMENTS;

const bad = (reason) => new ArtifactError("invalid_input", `That change can’t be kept: ${reason}.`, 400);
const full = () => new ArtifactError("page_full", `This page already has ${C.unsentPerPage} changes waiting. Send them or remove some.`, 409);
const listOf = (v, max, what) => {
  if (!Array.isArray(v)) throw bad(`${what} is not a list`);
  if (v.length > max) throw bad(`${what} has more than ${max} entries`);
  return v;
};
const checked = (check, value) => { const r = check(value); if (!r.ok) throw bad(r.reason); return r.value; };
/** The part of a stored change a client owns, for "did this write change anything". */
const owned = ({ state, sent, outcome, n, ...rest }) => JSON.stringify(rest);
/** A sent change nothing will look at again: it is dropped first when a page is at its row cap. */
const settled = (body) => body.outcome?.result === "built" || body.outcome?.result === "unchecked" || (!body.edits || !!body.draw);

/**
 * @param {{ handle: { get, all, run, tx }, book: { rowOf: (id: string) => { kind: string } }, publish?: (evt: object) => void, now?: () => number }} deps
 *   `handle` is the request store's `trackerHandle()`, as the artifact book's.
 */
export function createPageChanges({ handle, book, publish = () => {}, now = Date.now }) {
  /** The page an artifact id belongs to: its lineage, this version, and the latest one. Refuses anything but a page. */
  function pageOf(id) {
    if (book.rowOf(id).kind !== "page") throw new ArtifactError("invalid_input", "This artifact is not a page", 400);
    const own = handle.get(S.versionOf, id);
    const latest = handle.get(ARTIFACTS.versionsNewest, own.version_key, 1);
    return { id, lineage: lineageOf(own.version_key), createdAt: own.created_at, latest: { id: latest.id, version: handle.get(ARTIFACTS.versionCount, own.version_key).n } };
  }
  const headOf = (lineage) => handle.get(S.head, lineage) ?? { rev: 0, sent_n: 0, sent_line: null };
  const changeOf = (r) => ({ ...JSON.parse(r.body), n: r.n, rev: r.rev });
  function docOf(lineage) {
    const head = headOf(lineage);
    return { v: 1, lineage, rev: head.rev, changes: handle.all(S.rows, lineage).map(changeOf).sort((a, b) => a.n - b.n), sentLine: head.sent_line ? JSON.parse(head.sent_line) : null };
  }

  /**
   * One transaction on a page. `fn` gets the head and the revision this write would make, edits rows, and says whether anything changed (and may move
   * `sentN` / `sentLine`). The revision moves, and the hint goes out, only when something did.
   */
  function commit(lineage, fn) {
    const out = handle.tx(() => {
      const head = headOf(lineage);
      const state = { rev: head.rev + 1, sentN: head.sent_n, sentLine: head.sent_line, changed: false };
      const extra = fn(state);
      if (state.changed) handle.run(S.setHead, lineage, state.rev, state.sentN, state.sentLine, now());
      return { extra, changed: state.changed, rev: state.rev, doc: docOf(lineage) };
    });
    if (out.changed) publish({ kind: "page.changes", payload: { lineage, rev: out.rev } });
    return out;
  }

  /** Over the row cap, the oldest sent and settled rows go first, then the oldest sent ones. Unsent changes are never dropped. */
  function trim(lineage) {
    const rows = handle.all(S.index, lineage);
    const over = rows.length - C.rowsPerPage;
    if (over <= 0) return;
    const sent = rows.filter((r) => r.state === "sent")
      .map((r) => ({ ...r, settled: settled(JSON.parse(handle.get(S.row, lineage, r.id).body)) }))
      .sort((a, b) => b.settled - a.settled || a.updated_at - b.updated_at || a.n - b.n);
    for (const r of sent.slice(0, over)) handle.run(S.remove, lineage, r.id);
  }

  function read({ id } = {}) {
    return docOf(pageOf(id).lineage);
  }

  function write({ id, set, remove } = {}) {
    const { lineage } = pageOf(id);
    const changes = listOf(set, C.set, "the write").map((c) => checked(checkChange, c));
    const removals = listOf(remove, C.remove, "the removal");
    if (!removals.every((r) => typeof r === "string")) throw bad("a removal is not in the expected form");
    const out = commit(lineage, (state) => {
      for (const changeId of removals) if (handle.run(S.remove, lineage, changeId).changes) state.changed = true;
      const rows = handle.all(S.index, lineage);
      const numbers = new Set(rows.map((r) => r.n));
      let top = rows.reduce((max, r) => Math.max(max, r.n), state.sentN);
      let drafts = rows.filter((r) => r.state === "draft").length;
      const refused = [];
      for (const { n: asked, ...change } of changes) {
        const had = handle.get(S.row, lineage, change.id);
        if (had) {
          if (had.state === "sent") { refused.push({ id: change.id, why: "sent" }); continue; }
          const before = JSON.parse(had.body);
          if (owned(before) === owned(change)) continue;
          handle.run(S.update, "draft", state.rev, JSON.stringify({ ...change, state: "draft", sent: null, outcome: null }), now(), lineage, change.id);
        } else {
          if (drafts >= C.unsentPerPage) { refused.push({ id: change.id, why: "full" }); continue; }
          // a free number is kept; one already used, or one the agent may have seen, is not
          const n = asked > state.sentN && !numbers.has(asked) ? asked : top + 1;
          numbers.add(n);
          top = Math.max(top, n);
          drafts++;
          handle.run(S.insert, lineage, change.id, n, "draft", state.rev, JSON.stringify({ ...change, state: "draft", sent: null, outcome: null }), now(), now());
        }
        state.changed = true;
      }
      if (state.changed) trim(lineage);
      // nothing of this write could be kept because the page is full: say so in words (inside the transaction, so nothing is half done)
      if (!state.changed && refused.length > 0 && refused.length === changes.length && refused.every((r) => r.why === "full")) throw full();
      return refused;
    });
    return { ...out.doc, refused: out.extra };
  }

  function sent({ id, sent: entries, line } = {}) {
    const page = pageOf(id);
    const { lineage } = page;
    const wanted = listOf(entries, C.set, "the sent list");
    if (!wanted.every((e) => e && typeof e.id === "string" && Number.isInteger(e.rev))) throw bad("the sent list is not in the expected form");
    if (typeof line !== "string" || line.length > C.words) throw bad("the sent line is not in the expected form");
    return commit(lineage, (state) => {
      for (const want of wanted) {
        const had = handle.get(S.row, lineage, want.id);
        // edited while Send was in flight: it stays a draft, with its new content
        if (!had || had.state !== "draft" || had.rev !== want.rev) continue;
        const body = { ...JSON.parse(had.body), state: "sent", sent: { on: page.latest.id, version: page.latest.version, at: now() } };
        handle.run(S.update, "sent", state.rev, JSON.stringify(body), now(), lineage, want.id);
        state.sentN = Math.max(state.sentN, had.n);
        state.changed = true;
      }
      const sentLine = line ? JSON.stringify({ text: line, version: page.latest.version }) : null;
      if (sentLine && sentLine !== state.sentLine) { state.sentLine = sentLine; state.changed = true; }
    }).doc;
  }

  /** Is the measured version newer than version `other` of the same page? One that retention removed is older than every version left. */
  function newerThan(page, other) {
    const row = handle.get(S.versionOf, other);
    return !row || page.createdAt > row.created_at || (page.createdAt === row.created_at && page.id > other);
  }

  function check({ id, results } = {}) {
    const page = pageOf(id);
    const { lineage } = page;
    const measured = listOf(results, C.results, "the results").map((f) => checked(checkFound, f));
    const version = handle.get(ARTIFACTS.versionsBefore, handle.get(S.versionOf, id).version_key, page.createdAt, page.createdAt, id).n + 1;
    return commit(lineage, (state) => {
      for (const found of measured) {
        const had = handle.get(S.row, lineage, found.id);
        if (!had || had.state !== "sent") continue;
        const body = JSON.parse(had.body);
        // only a version newer than the one it was sent for; the first answer for a version stands, and an older version never replaces a newer one's
        if (!newerThan(page, body.sent.on) || (body.outcome && !newerThan(page, body.outcome.on))) continue;
        const outcome = { on: id, version, at: now(), ...outcomeOf(body, found) };
        handle.run(S.update, "sent", state.rev, JSON.stringify({ ...body, outcome }), now(), lineage, found.id);
        state.changed = true;
      }
    }).doc;
  }

  return { read, write, sent, checked: check };
}
