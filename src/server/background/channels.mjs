// background/channels.mjs — the `background:*` RPC channels (spec 2026-12-13 §4). They sit behind the transport's own
// bearer-token auth like every channel; the answer is always one of the `{ok:true,…} | {ok:false, code}` unions, with a
// code literal and nothing else (no paths, no errno, no ids of other chats).

const CODES = new Set(["INVALID", "NOT_FOUND", "UNAVAILABLE"]);

/** `args` arrive as the single object the client sent (`{sessionId, before?}` / `{sessionId, id}`). */
const pick = (input) => (input && typeof input === "object" && !Array.isArray(input) ? input : {});

/** @param {ReturnType<import("./engine.mjs").createBackgroundEngine>|null} engine */
export function buildBackgroundChannels(engine) {
  const safe = (fn) => async (input) => {
    if (!engine) return { ok: false, code: "UNAVAILABLE" };
    const i = pick(input);
    if (!("sessionId" in i) || (i.sessionId !== null && typeof i.sessionId !== "string")) return { ok: false, code: "INVALID" };
    try {
      const r = await fn(i);
      return r && (r.ok === true || CODES.has(r.code)) ? r : { ok: false, code: "UNAVAILABLE" };
    } catch (e) {
      console.warn("[background] channel failed:", e?.message ?? e);
      return { ok: false, code: "UNAVAILABLE" };
    }
  };
  return {
    "background:list": safe((i) => engine.list({ sessionId: i.sessionId, before: i.before })),
    "background:detail": safe((i) => engine.detail({ sessionId: i.sessionId, id: i.id })),
  };
}
