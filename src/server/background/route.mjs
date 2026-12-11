// POST /api/background/<quiet|card|tell|ask|chat>: the five decision tools' HTTP entry. Class 2 (BET-1460): only the plugin's tool registrar calls it and
// relays the message straight to the model. The caller is bound by `sessionID` to the one running triage session (decisions.mjs).
import { OPS } from "./decisions.mjs";

export function createBackgroundRoute({ engine, readJsonBody, respondJson, warn = console.warn }) {
  return async function handleBackground(req, res, url) {
    if (!url.pathname.startsWith("/api/background/")) return false;
    const op = url.pathname.slice("/api/background/".length);
    if (!OPS.includes(op)) {
      respondJson(res, 404, { ok: false, error: `There is no background operation "${op}"` });
      return true;
    }
    if (req.method !== "POST") {
      respondJson(res, 405, { error: "method not allowed" });
      return true;
    }
    try {
      const body = (await readJsonBody(req)) ?? {};
      const { sessionID, messageID: _m, callID: _c, ...args } = body;
      const out = await engine.decide(op, typeof sessionID === "string" ? sessionID : "", args);
      respondJson(res, out.ok ? 200 : 400, out);
    } catch (e) {
      // class-2 (BET-1460): model-only route; a malformed body says so, anything else is logged and answered plainly
      if (e instanceof SyntaxError) {
        respondJson(res, 400, { ok: false, error: "invalid JSON body" });
        return true;
      }
      warn("[background] a decision call failed:", e?.message ?? e);
      respondJson(res, 503, { ok: false, error: "The background check-in couldn't be recorded. Try again in a moment." });
    }
    return true;
  };
}
