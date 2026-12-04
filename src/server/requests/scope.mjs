// Which project a conversation's asks belong to. Decided on the box from facts
// the box owns — the session's own classification and its own folder — never
// from anything a client sends. A folder outside any repository is the box's
// own pseudo-project, which is where projectless personal chats live.
import { SLUG_RE } from "../knowledge/identity.mjs";
import { RequestError, refuse } from "./errors.mjs";

const COULD_NOT = "Request tracking couldn't start for this conversation. Retry tracking";

/**
 * `conversationKind(id)` → "human" | "machine" | "unknown" (agents.mjs): a conversation a person talks to — Manta's lead chats, an agent's own
 * conversation, the CTO conversation — or one the box runs for itself
 * `readSession(id)` → `{ state: "found", session: { directory } }` (opencode.mjs)
 * `identify(directory)` → `{ slug }` | null (the project registry)
 *
 * Resolves to `{ tracked: false }` for a machine session (a live job, a routine
 * run in flight, a subagent, an internal session) and `{ tracked: true,
 * projectSlug }` for a human conversation. Whether a message in it is a
 * person's is decided separately, by its recorded origin. A fact that
 * can't be read throws a safe RequestError (the cause goes to the server log):
 * guessing a project is how asks leak across projects.
 */
export function createScopeResolver({ conversationKind, readSession, identify, warn = console.warn }) {
  return async function resolveScope(sessionId) {
    try {
      const kind = await conversationKind(sessionId);
      if (kind === "machine") return { tracked: false };
      if (kind !== "human") refuse("tracking_unavailable", COULD_NOT, 503);
      const read = await readSession(sessionId);
      const directory = read?.state === "found" ? read.session?.directory : null;
      if (typeof directory !== "string" || directory === "") refuse("tracking_unavailable", COULD_NOT, 503);
      const project = await identify(directory);
      if (typeof project?.slug !== "string" || !SLUG_RE.test(project.slug)) refuse("tracking_unavailable", COULD_NOT, 503);
      return { tracked: true, projectSlug: project.slug };
    } catch (e) {
      if (e instanceof RequestError) throw e;
      warn("[requests] couldn't resolve a conversation's project:", e?.code ?? e?.message ?? "unavailable");
      throw new RequestError("tracking_unavailable", COULD_NOT, 503);
    }
  };
}
