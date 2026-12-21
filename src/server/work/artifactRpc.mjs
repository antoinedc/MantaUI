// The artifact reads and writes the screens call over /rpc (spec §6): the same on desktop, web and iOS. The per-conversation
// `artifacts:list` (src/server/artifacts.mjs) is a different panel and is untouched.
//
// Errors are class 1 (BET-1460): an ArtifactError carries a safe sentence and a status that rpc sends as is; anything else is logged here and the
// client gets one fixed sentence.
import { ArtifactError } from "./artifactBook.mjs";

const UNAVAILABLE = "Couldn't load artifacts. Try again";

/**
 * @param {ReturnType<import('./artifactBook.mjs').createArtifactBook> | null} book  null when not wired (tests): the channels then answer 503.
 * @param {{ warn?: Function, pages?: { share: Function, feedbackTarget: Function, sendFeedback: Function } | null, routineNames?: ((ids: string[]) => Promise<Record<string, string>>) | null }} [o]
 *   `pages` (the page tools of the box): without it its channels answer 503. `routineNames` (the routines engine's) says each routine's name NOW, so a routine's report row leads with it (and a rename shows).
 */
export function buildArtifactHandlers(book, { warn = console.warn, pages = null, routineNames = null } = {}) {
  // A routine's report row names its routine (`routineName`), read at the time of the list so a rename shows and an older row gets one. A routine the box no longer has, or a failed read
  // (logged), leaves the row as it was: it then leads with the report's own title.
  const named = async (rows) => {
    const ids = [...new Set(rows.filter((r) => r.source === "routine" && r.routineId).map((r) => r.routineId))];
    if (!routineNames || !ids.length) return rows;
    let names;
    try { names = await routineNames(ids); } catch (e) { warn("[artifacts] couldn't read the routines' names:", e?.message ?? e); return rows; }
    return rows.map((r) => (r.source === "routine" && names[r.routineId] ? { ...r, routineName: names[r.routineId] } : r));
  };
  const withNames = async (out) => ({ ...out, rows: await named(out.rows) });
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
  return {
    "artifacts:ready": channel("artifacts:ready", (b, i) => withNames(b.ready({ project: i.project }))),
    "artifacts:all": channel("artifacts:all", (b, i) => withNames(b.all(i))),
    "artifacts:get": channel("artifacts:get", (b, i) => b.get({ id: i.id, markSeen: i.markSeen })),
    "artifacts:seen": channel("artifacts:seen", (b, i) => b.seen(i.id)),
    "artifacts:dismiss": channel("artifacts:dismiss", (b, i) => b.dismiss(i.id)),
    // a page (spec §4.A, §4.D): the public copy, and where the person's note about it goes
    "artifacts:share-page": page("artifacts:share-page", (p, i) => p.share({ id: i.id }), "Couldn’t make the link. Try again"),
    "artifacts:feedback-target": page("artifacts:feedback-target", (p, i) => p.feedbackTarget({ id: i.id }), "Couldn’t tell where this page’s feedback goes. Try again"),
    "artifacts:send-feedback": page("artifacts:send-feedback", (p, i) => p.sendFeedback({ id: i.id, text: i.text, messageId: i.messageId }), "Couldn’t send your note. Try again"),
  };
}
