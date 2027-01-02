// The Manta tools that only some conversations can use (docs/specs/token-optimisation.md, step 1).
//
// A tool's definition rides EVERY model request of the session, so a tool the session can never use is pure cost. These three groups are
// refused by the box outside one kind of conversation anyway (the tools bind to the live call and check who is calling), so lib/toolScope.ts
// removes a group from the request of every session the box says does not keep it:
//
//   architect  an Architect round: the running job carrying the capability stamp (src/server/agents.mjs `bindArchitect`)
//   lead       a chat the lead leads (`classify` = led)
//   ownChat    an agent's own conversation (`ownChat`)
//   asks       a chat whose asks are recorded: a trial project's led chat, or Manta's own while any project is on (asks `offeredTo`)
//   askLine    where side chats are on: a chat Manta leads there, or the working conversation of one of its asks (lineTool `offeredTo`)
//
// The box decides (GET /api/agents/tool-set → { keep: [group…] }); this file is only the names. The group names are the box's
// (src/server/toolScopes.mjs). scripts/opencode-v2/tool-scope.test.mjs checks that every name here is a registered tool, that no tool is
// in two groups, and that the group names agree with the box's. A tool that is not listed here is never removed.
//
// Do NOT add a tool that any session may call. The Architect's own research tools, agent_projects (the lead AND an agent's own conversation),
// and everything else stay out: only add a name when its route refuses every session outside the group.

export const TOOL_SCOPES = {
  architect: ["agent_propose", "agent_trial", "agent_trial_wait", "agent_trial_read", "agent_read", "skills_installed"],
  lead: ["agent_handoff", "agent_change", "git_merge", "project_remove", "routine_mark_read", "research_source", "secret_share", "topic_start", "topic_suggest", "topic_done", "topic_title"],
  ownChat: ["agent_start_task"],
  asks: ["ask"],
  askLine: ["ask_line"],
} as const;

export type ToolScope = keyof typeof TOOL_SCOPES;
