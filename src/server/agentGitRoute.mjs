// POST /api/agent/publish and /api/agent/fetch — the routes behind the `git_publish` and `git_fetch` tools (agent-isolation spec §7.2).
//
// The box token says "something on this box", not "this chat", so before it believes the body's session the box establishes WHICH chat is
// calling: the body's `sessionID` is accepted only when `messageID` + `callID` name the running tool call of that session's own transcript
// with exactly this input (`verifyRequestCall`, the same proof `delegate_stop` and the launching tools use). The publish rules are the
// publisher's (agentPublish.mjs); a refusal of those rules is a 200 `{ ok: false, error, message }` (the tool reads `message`), a call that
// can't be verified is a 4xx/503 whose `error` is the text the tool hands back.
import { refuseUnverifiedCall } from "./delegateRoute.mjs";

const ACTIONS = Object.freeze({
  publish: { tool: "git_publish", fields: ["title", "body"] },
  fetch: { tool: "git_fetch", fields: [] },
});

/** `{ action }` for `/api/agent/publish` or `/api/agent/fetch`, else null. */
export function matchAgentGitPath(path) {
  const m = /^\/api\/agent\/(publish|fetch)$/.exec(typeof path === "string" ? path : "");
  return m ? { action: m[1] } : null;
}

/**
 * `{ status, body }` for one call. `deps`: `publisher` (createAgentPublisher), `listMessages(sessionID, opts)` (the calling chat's transcript).
 */
export async function agentGitResponse(action, body, { publisher, listMessages }) {
  const spec = ACTIONS[action];
  if (!spec) return { status: 404, body: { ok: false, error: "unknown action" } };
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  if (!sessionID) return { status: 400, body: { ok: false, error: "sessionID is required" } };
  const input = { sessionID, messageID: body?.messageID, callID: body?.callID };
  for (const f of spec.fields) if (body?.[f] !== undefined) input[f] = body[f];
  const refused = await refuseUnverifiedCall(listMessages, spec.tool, input, { doing: `calling ${spec.tool}`, undone: action === "publish" ? "pushed" : "fetched" });
  if (refused) return refused;
  const args = { sessionID };
  for (const f of spec.fields) if (typeof input[f] === "string") args[f] = input[f];
  return { status: 200, body: await publisher[action](args) };
}
