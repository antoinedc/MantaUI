// POST /api/agent/publish, /fetch and /merge — the routes behind the `git_publish`, `git_fetch` (agent-isolation spec §7.2) and `git_merge`
// (agentMerge.mjs) tools — and /merge-command, the plugin's question before a shell merge command runs.
//
// The box token says "something on this box", not "this chat", so before it believes the body's session the box establishes WHICH chat is
// calling: the body's `sessionID` is accepted only when `messageID` + `callID` name the running tool call of that session's own transcript
// with exactly this input (`verifyRequestCall`, the same proof `delegate_stop` and the launching tools use). The publish rules are the
// publisher's (agentPublish.mjs); a refusal of those rules is a 200 `{ ok: false, error, message }` (the tool reads `message`), a call that
// can't be verified is a 4xx/503 whose `error` is the text the tool hands back.
import { refuseUnverifiedCall } from "./delegateRoute.mjs";

const ACTIONS = Object.freeze({
  publish: { tool: "git_publish", fields: ["title", "body"] },
  // (`branch` matters on a task's machine only, which answers itself: a worktree here already sees the box's branches)
  fetch: { tool: "git_fetch", fields: ["branch"] },
  merge: { tool: "git_merge", fields: ["number", "commit", "whenChecksPass", "project", "method"] },
});

/** `{ action }` for one of the four paths, else null. */
export function matchAgentGitPath(path) {
  const m = /^\/api\/agent\/(publish|fetch|merge|merge-command)$/.exec(typeof path === "string" ? path : "");
  return m ? { action: m[1] } : null;
}

/**
 * `{ status, body }` for one call. `deps`: `publisher` (createAgentPublisher), `merger` (createAgentMerger), `listMessages(sessionID, opts)`
 * (the calling chat's transcript).
 */
export async function agentGitResponse(action, body, { publisher, merger, listMessages }) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  // Read-only: it says whether a command is refused, and changes nothing, so no running call is asked for.
  if (action === "merge-command") {
    if (!sessionID) return { status: 400, body: { ok: false, error: "sessionID is required" } };
    return { status: 200, body: { refuse: await merger.commandRefusal(sessionID, String(body?.command ?? "")) } };
  }
  const spec = ACTIONS[action];
  if (!spec) return { status: 404, body: { ok: false, error: "unknown action" } };
  if (!sessionID) return { status: 400, body: { ok: false, error: "sessionID is required" } };
  const input = { sessionID, messageID: body?.messageID, callID: body?.callID };
  for (const f of spec.fields) if (body?.[f] !== undefined) input[f] = body[f];
  const refused = await refuseUnverifiedCall(listMessages, spec.tool, input, { doing: `calling ${spec.tool}`, undone: { publish: "pushed", fetch: "fetched", merge: "merged" }[action] });
  if (refused) return refused;
  const args = { sessionID };
  for (const f of spec.fields) if (["string", "number", "boolean"].includes(typeof input[f])) args[f] = input[f];
  return { status: 200, body: await (action === "merge" ? merger.request(args) : publisher[action](args)) };
}
