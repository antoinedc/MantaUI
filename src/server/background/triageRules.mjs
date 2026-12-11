// background/triageRules.mjs — what the hidden check-in session may use. Pure.
//
// The session reads one background message and decides with a `bg_*` tool, then it is deleted seconds later. So it gets READ tools only, never
// something that starts work that outlives it (a task, a follow-up, a webhook, a plugin run, a message to another session, a notification), and
// never more rights than the chat the message was aimed at. The rules are V2-spelled `{action, resource, effect}`, last match wins:
//
//   1. deny everything,
//   2. allow the decision tools, the read tools and the folder of the project (`external_directory`), and `shell` unless the message came from a webhook
//      (a webhook's text is written by someone outside: it must not drive a shell the founder never sees),
//   3. the chat's own rules that are not "allow" (specific ones as they are; the catch-all ones are folded into step 4; its `external_directory`
//      rules are about ITS folder, not this session's), so a deny of the chat wins,
//   4. a deny for each allowed tool the chat itself would not allow (its last rule for that tool, with a `*` resource, is deny or ask),
//   5. `question` denied.

import { permissionKeyToV2 } from "../../shared/opencodeV2.mjs";

/** The decision tools (the only effects a check-in has). */
export const DECISION_TOOLS = Object.freeze(["bg_quiet", "bg_card", "bg_tell", "bg_ask", "bg_chat"]);
/** Reads: the file tools, the box's read-only views, the plain web. Nothing here writes, sends, schedules or starts anything. */
export const READ_TOOLS = Object.freeze(["read", "glob", "grep", "list", "box_read", "plugin_status", "plugin_list", "delegate_list", "peers_list", "peers_inspect", "webfetch", "websearch"]);
/** Allowed except for a message that came from outside the box. */
export const SHELL_TOOL = "bash";
export const TRIAGE_ALLOWED_TOOLS = Object.freeze([...DECISION_TOOLS, ...READ_TOOLS, SHELL_TOOL]);

const rule = (action, resource, effect) => ({ action, resource, effect });

// opencode's wildcard: `*` matches any run of characters
const wildMatch = (pattern, value) => {
  if (pattern === "*" || pattern === "**") return true;
  if (typeof pattern !== "string" || typeof value !== "string") return false;
  const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*")}$`);
  return re.test(value);
};

const isCatchAll = (r) => r?.action === "*" && (r.resource === "*" || r.resource === "**");

/** What the chat's own rules say about a tool used with no particular argument: the last rule that fits, or null when none does. */
export function chatEffectFor(chatRules, action) {
  let effect = null;
  for (const r of chatRules) {
    if (!r || typeof r.action !== "string") continue;
    if (wildMatch(r.action, action) && wildMatch(r.resource ?? "*", "*")) effect = r.effect;
  }
  return effect;
}

/**
 * @param {{ origin: string, projectDir: string, chatRules?: object[] }} a
 * @returns {object[]} the session's ruleset (V2 spelling)
 */
export function buildTriageRuleset({ origin, projectDir, chatRules = [] }) {
  const chat = Array.isArray(chatRules) ? chatRules.filter((r) => r && typeof r === "object") : [];
  const names = [...DECISION_TOOLS, ...READ_TOOLS, ...(origin === "webhook" ? [] : [SHELL_TOOL])];
  const v2 = (n) => permissionKeyToV2(n);
  const dir = String(projectDir ?? "").replace(/\/+$/, "");
  const out = [rule("*", "*", "deny"), ...names.map((n) => rule(v2(n), "*", "allow"))];
  if (dir) out.push(rule("external_directory", `${dir}/**`, "allow"));
  // the chat's own limits win: its specific denies / asks as written …
  // (not `external_directory`: that one is about folders outside the session's own, and this session's only outside folder is the project's)
  out.push(...chat.filter((r) => r.effect !== "allow" && !isCatchAll(r) && r.action !== "external_directory"));
  // … and a tool the chat would not allow stays denied here (its own `bg_*` tools are the check-in's, not the chat's)
  for (const n of [...READ_TOOLS, ...(origin === "webhook" ? [] : [SHELL_TOOL])]) {
    const effect = chatEffectFor(chat, v2(n));
    if (effect === "deny" || effect === "ask") out.push(rule(v2(n), "*", "deny"));
  }
  out.push(rule(v2("question"), "*", "deny"));
  return out;
}
