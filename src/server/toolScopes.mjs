// The groups of Manta tools that only some conversations can use (docs/specs/token-optimisation.md, step 1).
//
// Every Manta tool's definition rides every model request of every session, but a few groups are refused outside one kind of
// conversation anyway, so sending them there is pure cost. The box says which groups a session KEEPS (`agents.toolSet`), and the
// `manta` plugin removes the others from that request. The tool NAMES of each group live next to the tool definitions, in
// docs/opencode-plugins-v2/manta/tools/scopes.ts (the plugin is copied to the box on its own and can't import this file);
// scripts/opencode-v2/tool-scope.test.mjs checks both lists agree.
//
//   architect  agent_propose, agent_trial, …   only an Architect round (the running job carrying the capability stamp)
//   lead       agent_handoff, agent_change, git_merge,    only a chat the lead leads
//              research_source, secret_share,
//              routine_mark_read, …
//   ownChat    agent_start_task                only an agent's own conversation
//   asks       ask                             only a chat whose asks are recorded (asks `offeredTo`; off unless a project is in the trial)
//   askLine    ask_line                        only where side chats are on: a main or working conversation (lineTool `offeredTo`)
//
// No agent's permission settings are involved: this is enforced per request, so no agent block changes.

export const TOOL_SCOPE = Object.freeze({ architect: "architect", lead: "lead", ownChat: "ownChat", asks: "asks", askLine: "askLine" });

/** Every group name, the order the plugin's table uses. */
export const TOOL_SCOPE_NAMES = Object.freeze(Object.values(TOOL_SCOPE));

/** `toolSet`'s answer with `group` (`asks`, or `askLine`) added for a session `offeredTo` says gets it. Unknown when that can't be told. */
export async function withAsksScope(result, sessionID, offeredTo, group = TOOL_SCOPE.asks) {
  if (result.status !== "ok") return result;
  try {
    return (await offeredTo(sessionID)) ? { ...result, keep: [...result.keep, group] } : result;
  } catch (e) {
    console.warn("[asks] couldn't tell whether this session records asks:", e?.message ?? e);
    return { status: "unknown" };
  }
}
