// The artifact reads and writes the screens call over /rpc (spec §6): the same on desktop, web and iOS. The per-conversation
// `artifacts:list` (src/server/artifacts.mjs) is a different panel and is untouched.
//
// Errors are class 1 (BET-1460): an ArtifactError carries a safe sentence and a status that rpc sends as is; anything else is logged here and the
// client gets one fixed sentence.
import { ArtifactError } from "./artifactBook.mjs";

const UNAVAILABLE = "Couldn't load artifacts. Try again";
const CHANGES_UNAVAILABLE = "Couldn’t save your changes. Trying again.";

/**
 * @param {ReturnType<import('./artifactBook.mjs').createArtifactBook> | null} book  null when not wired (tests): the channels then answer 503.
 * @param {{ warn?: Function, pages?: { share: Function, feedbackTarget: Function, sendFeedback: Function } | null, changes?: ReturnType<import('./pageChanges.mjs').createPageChanges> | null, routineNames?: ((ids: string[]) => Promise<Record<string, string>>) | null, projectNames?: ((slugs: string[]) => Promise<Record<string, string>>) | null }} [o]
 *   `changes` (the person's notes and changes on a page, pageChanges.mjs): without it its channels answer 503.
 *   `pages` (the page tools of the box): without it its channels answer 503. `routineNames` (the routines engine's) says each routine's name NOW, so a routine's report row leads with it (and a rename shows).
 *   `projectNames`: each project's name NOW, as the sidebar shows it, for the rows and for every project the counts name.
 */
export function buildArtifactHandlers(book, { warn = console.warn, pages = null, changes = null, routineNames = null, projectNames = null } = {}) {
  // A routine's report row names its routine (`routineName`), read at the time of the list so a rename shows and an older row gets one. A routine the box no longer has, or a failed read
  // (logged), leaves the row as it was: it then leads with the report's own title.
  const named = async (rows) => {
    const ids = [...new Set(rows.filter((r) => r.source === "routine" && r.routineId).map((r) => r.routineId))];
    if (!routineNames || !ids.length) return rows;
    let names;
    try { names = await routineNames(ids); } catch (e) { warn("[artifacts] couldn't read the routines' names:", e?.message ?? e); return rows; }
    return rows.map((r) => (r.source === "routine" && names[r.routineId] ? { ...r, routineName: names[r.routineId] } : r));
  };
  const projectNamesOf = async (slugs) => {
    if (!projectNames || !slugs.length) return null;
    try { return await projectNames([...new Set(slugs)]); } catch (e) { warn("[artifacts] couldn't read the projects' names:", e?.message ?? e); return null; }
  };
  const inProject = (row, names) => (names[row.project] ? { ...row, projectName: names[row.project] } : row);
  // The projects' names for a list: its rows' `projectName`, and `projectNames` for the filter (it lists projects with no row on this page). A failed read (logged) leaves the ids.
  const withNames = async (out) => {
    const rows = await named(out.rows);
    const names = await projectNamesOf([...rows.map((r) => r.project), ...Object.keys(out.counts?.byProject ?? {})]);
    return names ? { ...out, rows: rows.map((r) => inProject(r, names)), projectNames: names } : { ...out, rows };
  };
  // one artifact opened: its page says which project a note about it goes to
  const withName = async (out) => {
    const names = out?.row ? await projectNamesOf([out.row.project]) : null;
    return names ? { ...out, row: inProject(out.row, names) } : out;
  };
  const channel = (name, fn, unavailable = UNAVAILABLE) => async (input) => {
    if (!book) throw new ArtifactError("unavailable", unavailable, 503);
    try { return await fn(book, input && typeof input === "object" ? input : {}); }
    catch (e) {
      if (e instanceof ArtifactError) throw e;
      warn(`[artifacts] ${name} failed:`, e?.code ?? e?.message ?? e);
      throw new ArtifactError("unavailable", unavailable, 503);
    }
  };
  const page = (name, fn, unavailable) => channel(name, (_b, i) => { if (!pages) throw new ArtifactError("unavailable", unavailable, 503); return fn(pages, i); }, unavailable);
  // A person's changes: the cause of a failure goes to the log without their words (a parse error quotes what it was reading).
  const change = (name, method) => async (input) => {
    try {
      if (!changes) throw new ArtifactError("unavailable", CHANGES_UNAVAILABLE, 503);
      return changes[method](input && typeof input === "object" ? input : {});
    } catch (e) {
      if (e instanceof ArtifactError) throw e;
      warn(`[artifacts] ${name} failed:`, e instanceof SyntaxError ? "a stored change is not readable" : e?.message ?? e?.code);
      throw new ArtifactError("unavailable", CHANGES_UNAVAILABLE, 503);
    }
  };
  return {
    "artifacts:page-changes": change("artifacts:page-changes", "read"),
    "artifacts:page-changes-write": change("artifacts:page-changes-write", "write"),
    "artifacts:page-changes-sent": change("artifacts:page-changes-sent", "sent"),
    "artifacts:page-changes-checked": change("artifacts:page-changes-checked", "checked"),
    "artifacts:ready": channel("artifacts:ready", (b, i) => withNames(b.ready({ project: i.project }))),
    "artifacts:all": channel("artifacts:all", (b, i) => withNames(b.all(i))),
    "artifacts:get": channel("artifacts:get", async (b, i) => withName(await b.get({ id: i.id, markSeen: i.markSeen }))),
    "artifacts:seen": channel("artifacts:seen", (b, i) => b.seen(i.id)),
    "artifacts:dismiss": channel("artifacts:dismiss", (b, i) => b.dismiss(i.id)),
    // a page (spec §4.A, §4.D): the public copy, and where the person's note about it goes
    "artifacts:share-page": page("artifacts:share-page", (p, i) => p.share({ id: i.id }), "Couldn’t make the link. Try again"),
    "artifacts:feedback-target": page("artifacts:feedback-target", (p, i) => p.feedbackTarget({ id: i.id }), "Couldn’t tell where this page’s feedback goes. Try again"),
    "artifacts:send-feedback": page("artifacts:send-feedback", (p, i) => p.sendFeedback({ id: i.id, text: i.text, messageId: i.messageId }), "Couldn’t send your note. Try again"),
  };
}
