// POST /api/tracker/<op>: the six tools' HTTP entry (class 2: only the plugin's tool registrars call it, and they relay the message to the model).
// The caller is bound by the host (verified live call, then how that session is connected to the tracker); the engine decides what it may do.
import { RequestError } from "../requests/errors.mjs";

const OPS = new Set(["file", "read", "suggest", "comment", "label", "set", "duty"]);
const META = ["sessionID", "messageID", "callID"];

export function createTrackerRoute({ engine, bind, notes = null, readJsonBody, respondJson, warn = console.warn }) {
  return async function handleTracker(req, res, url) {
    if (!url.pathname.startsWith("/api/tracker/")) return false;
    const op = url.pathname.slice("/api/tracker/".length);
    // GET /api/tracker/notes?sessionID= → { text }: the one-line notes Manta says in this chat's next reply (the plugin asks about once a minute per led chat)
    if (op === "notes") {
      if (req.method !== "GET") { respondJson(res, 405, { error: "method not allowed" }); return true; }
      try {
        respondJson(res, 200, notes ? await notes(url.searchParams.get("sessionID") ?? "") : { text: "" });
      } catch (e) {
        // class-2 (BET-1460): only the plugin's per-request ask reads this; it treats any failure as "no notes" and asks again later
        warn("[tracker] reading the notes failed:", e?.message ?? e);
        respondJson(res, 503, { ok: false, code: "UNAVAILABLE", error: "The tracker couldn't read its notes" });
      }
      return true;
    }
    if (!OPS.has(op)) { respondJson(res, 404, { ok: false, code: "NOT_FOUND", error: `There is no tracker operation "${op}"` }); return true; }
    if (req.method !== "POST") { respondJson(res, 405, { error: "method not allowed" }); return true; }
    try {
      const body = await readJsonBody(req);
      const bound = await bind(op, body ?? {});
      if (bound?.refused) { respondJson(res, 403, { ok: false, code: "NOT_ALLOWED", error: bound.refused }); return true; }
      const args = Object.fromEntries(Object.entries(body ?? {}).filter(([k]) => !META.includes(k)));
      // (the third argument: which conversation is calling, so a filed item inherits its run's ask)
      respondJson(res, 200, await engine[op](bound.caller, args, { sessionID: body?.sessionID }));
    } catch (e) {
      // class-2 (BET-1460): tracker tools are model-only; a refusal says what to do instead, anything else is logged and answered plainly.
      if (e instanceof SyntaxError) { respondJson(res, 400, { ok: false, code: "INVALID", error: "invalid JSON body" }); return true; }
      if (e instanceof RequestError) { respondJson(res, e.status, { ok: false, code: e.code, error: e.message }); return true; }
      warn("[tracker] a tool call failed:", e?.message ?? e);
      respondJson(res, 503, { ok: false, code: "UNAVAILABLE", error: "The tracker couldn't read its store. Try again in a moment" });
    }
    return true;
  };
}
