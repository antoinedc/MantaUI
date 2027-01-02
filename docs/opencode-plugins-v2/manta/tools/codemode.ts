// The Manta tools that sit behind Code Mode (`execute`) instead of riding every request with their full definition
// (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5).
//
// An EXPLICIT list of the rare tools: a new tool is direct until someone adds it here. The rule that put each tool where it is:
//   stays direct  used on >= 1% of a role's model calls over the 7 days to 16 Dec (scripts/audit/tokens/tool-usage.mjs), OR the app or the
//                 box recognises the call by its tool name (the renderer draws a card for it, the box verifies the live call, a rule keys on it)
//                 OR a direct tool next to it would be taken for it (KEPT_DIRECT_BY_NEIGHBOUR)
//   moves here    everything else
// The "recognised by name" names are pinned by scripts/opencode-v2/codemode.test.mjs (a tool named there that is also named here fails the
// test), because a call made from inside `execute` shows up as ONE `execute` part: nothing keyed on the tool name would find it.
//
// A background task's rules deny `execute`, so Code Mode is not there for it (OpenCode 2.0.30: a denied `execute` leaves a Code Mode tool
// unreachable, it does NOT list it directly). lib/codemode.ts therefore only takes a tool out of a request that still has `execute`; a task
// keeps every tool its rules allow, in both trial arms.
//
// Usage over the 7 days to 16 Dec, share of a lead chat's / a task's model calls (12,672 / 111,344):
//   stays direct by use     agent_handoff 13.2%, schedule_create 2.3%, schedule_cancel 2.2%, tracker_read 2.0%, tracker_label 1.7%, box_read 1.3%,
//                           routine_report 1.1%, schedule_list 1.1% (lead); progress_report 5.6%, todo_write 2.6%, tracker_read 1.2%,
//                           tracker_label 1.0% (task)
//   stays direct by name    see KEPT_DIRECT_BY_NAME below
//   moves (all < 1%)        the list in CODE_MODE_TOOLS: routine_list/run/delete, knowledge_*, secrets_*, peers_*, plugin_*, webhook_list/remove, forge_rules_*, manta_*, ...

/** The Code Mode namespace the moved tools live under: the model calls `tools.manta.<name>(…)`. */
export const CODE_MODE_NAMESPACE = "manta";

export const CODE_MODE_TOOLS: readonly string[] = [
  "forge_rules_docs",
  "forge_rules_get",
  "forge_rules_list",
  "forge_rules_save",
  "knowledge_note",
  "knowledge_read",
  "knowledge_search",
  "list_pages",
  "manta_compact_session",
  "manta_list_sessions",
  "manta_rename_session",
  "manta_switch_model",
  "model_list",
  "peers_inspect",
  "peers_list",
  "peers_message",
  "plan_render",
  "plugin_docs",
  "plugin_get",
  "plugin_list",
  "plugin_run",
  "plugin_save",
  "plugin_status",
  "progress_report",
  "resource_snapshot",
  "routine_delete",
  "routine_list",
  "routine_run",
  "secrets_list",
  "secrets_provide",
  "session_link",
  "session_unlink",
  "stop_page",
  "webhook_list",
  "webhook_remove",
];

/**
 * Tools that are NOT in CODE_MODE_TOOLS because something keys on their name (the codemode test pins this list against the source, and fails
 * when one of them is moved). Kept next to the list it constrains so a reader sees both.
 *   renderer   todo_write (the pinned checklist), send_file, serve_page, media_begin/save/show (inline media), routine_create / routine_update /
 *              routine_report (the routine cards), delegate* (the job cards), handoff, agent_handoff, agent_start_task, notify
 *   box        every tool whose route verifies the live call by tool name and call id (`verifyInvocation`): every agent_*, topic_*, tracker_*,
 *              research_*, request_context / request_report, delegate / send_file / serve_page / deliver / git_publish / git_fetch / git_merge ...; the test derives this set from what each tool
 *              sends (a call id), so a tool that gains the check fails it. webhook_create stays by an autonomy rule that denies it by name
 *   guidance   widget_show: the global guidance sends the model to its long description for the sizing rules, and a Code Mode catalog cuts
 *              a description to 120 characters
 */
export const KEPT_DIRECT_BY_NAME: readonly string[] = [
  "question_withdraw", // the box proves the calling session from this call, under this name
  "ask", // the box proves the call and drops it from what clients get, both by this name
  "ask_line", // the same two, as `ask`
  "todo_write",
  "send_file",
  "serve_page",
  "deliver",
  "git_publish",
  "git_fetch",
  "git_merge",
  "media_begin",
  "media_save",
  "media_show",
  "routine_create",
  "routine_update",
  "routine_mark_read", // the box checks the live call by this name
  "routine_report",
  "delegate",
  "delegate_extend",
  "delegate_list",
  "delegate_send",
  "delegate_stop",
  "handoff",
  "notify",
  "agent_handoff",
  "agent_change",
  "agent_projects",
  "agent_propose",
  "agent_read",
  "agent_start_task",
  "agent_trial",
  "agent_trial_read",
  "agent_trial_wait",
  "project_remove",
  "skills_installed",
  "topic_start",
  "topic_suggest",
  "topic_done",
  "topic_title",
  "request_context",
  "request_report",
  "research_library_save",
  "webhook_create",
  "widget_show",
  // the box checks the live call by tool name and call id (agents.mjs `verifyInvocation`: `bindResearcher`, the tracker's `trackerCaller`): through
  // Code Mode the only part in the transcript is `execute`, so the box refuses them. Derived, not listed by hand, in codemode.test.mjs.
  "research_fetch",
  "research_library_find",
  "research_read",
  "research_search",
  "research_source",
  "secret_share",
  "tracker_duty",
  "tracker_file",
  "tracker_set",
  "tracker_suggest",
];

/** Tools that stay direct only because they are used on >= 1% of a lead chat's model calls (the rest of the used ones are in the list above). */
export const KEPT_DIRECT_BY_USE: readonly string[] = [
  "box_read",
  "schedule_create",
  "schedule_cancel",
  "schedule_list",
  "tracker_read",
  "tracker_label",
];

/**
 * Tools that stay direct because a direct neighbour passes for them when they are hidden. Measured (scripts/opencode-v2/codemode-reach.eval.mjs, 3 repeats,
 * the same prompt in both arms): "add this comment to tracker item #7" with `tracker_comment` behind Code Mode ended in `tracker_label` (which takes a `note`)
 * 3 of 3 times on Haiku 5.5 and 1 of 3 on Sonnet 5.5, never when `tracker_comment` was listed. It is the smallest tool of the family (~100 tokens).
 */
export const KEPT_DIRECT_BY_NEIGHBOUR: readonly string[] = ["tracker_comment"];

const MOVED = new Set(CODE_MODE_TOOLS);
export const isCodeModeTool = (name: string): boolean => MOVED.has(name);
