// The artifact reads and writes the screens call over /rpc (spec §6): the same on desktop, web and iOS. The per-conversation
// `artifacts:list` (src/server/artifacts.mjs) is a different panel and is untouched.
//
// Errors are class 1 (BET-1460): an ArtifactError carries a safe sentence and a status that rpc sends as is; anything else is logged here and the
// client gets one fixed sentence.
import { ArtifactError } from "./artifactBook.mjs";

const UNAVAILABLE = "Couldn't load artifacts. Try again";

/** @param {ReturnType<import('./artifactBook.mjs').createArtifactBook> | null} book  null when not wired (tests): the channels then answer 503. */
export function buildArtifactHandlers(book, { warn = console.warn } = {}) {
  const channel = (name, fn) => async (input) => {
    if (!book) throw new ArtifactError("unavailable", UNAVAILABLE, 503);
    try { return await fn(book, input && typeof input === "object" ? input : {}); }
    catch (e) {
      if (e instanceof ArtifactError) throw e;
      warn(`[artifacts] ${name} failed:`, e?.code ?? e?.message ?? e);
      throw new ArtifactError("unavailable", UNAVAILABLE, 503);
    }
  };
  return {
    "artifacts:ready": channel("artifacts:ready", (b, i) => b.ready({ project: i.project })),
    "artifacts:all": channel("artifacts:all", (b, i) => b.all(i)),
    "artifacts:get": channel("artifacts:get", (b, i) => b.get({ id: i.id, markSeen: i.markSeen })),
    "artifacts:seen": channel("artifacts:seen", (b, i) => b.seen(i.id)),
    "artifacts:dismiss": channel("artifacts:dismiss", (b, i) => b.dismiss(i.id)),
  };
}
