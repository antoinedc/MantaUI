// POST /api/asks: the `ask` tool's one call. GET /api/asks/note: the lead's per-reply note. Both behind the box's auth gate (index.mjs).
import { RequestError } from "../requests/errors.mjs";

export function createAsksRoute({ engine, lineNote = async () => "", readJsonBody, respondJson, warn = console.warn }) {
  return async (req, res, url) => {
    if (url.pathname === "/api/asks/note") {
      const sessionID = url.searchParams.get("sessionID");
      if (req.method !== "GET") respondJson(res, 405, { error: "method not allowed" });
      else if (!sessionID) respondJson(res, 400, { error: "sessionID is required" });
      else {
        try {
          // The trial's note and side chats' own: a conversation has one of them, so the other is empty.
          const texts = [await engine.noteFor(sessionID), await lineNote(sessionID)];
          respondJson(res, 200, { text: texts.filter(Boolean).join("\n\n") });
        } catch (e) {
          warn("[asks] couldn't build the note:", e?.message ?? e);
          // class-2 (BET-1460): read by the lead's plugin, never shown.
          respondJson(res, 503, { error: String(e?.message ?? e) });
        }
      }
      return true;
    }
    if (url.pathname !== "/api/asks") return false;
    if (req.method !== "POST") {
      respondJson(res, 405, { error: "method not allowed" });
      return true;
    }
    try {
      respondJson(res, 200, await engine.apply(await readJsonBody(req)));
    } catch (e) {
      // class-2 (BET-1460): `ask` is a model-only tool, not a UI read; its error text goes back to the model.
      respondJson(res, e instanceof RequestError ? e.status : 503, { v: 1, ok: false, code: e.code ?? "unavailable", error: String(e?.message ?? e) });
      if (!(e instanceof RequestError)) warn("[asks] the ask call failed:", e?.message ?? e);
    }
    return true;
  };
}
