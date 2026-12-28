// chatCommandRules.mjs — Ask and Never hold in the chats Manta leads (fix design docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md,
// brief 6): the command and tool rules an agent's task gets (autonomy.mjs `KIND_PATTERNS` and the project's "Actions in this project"
// page), asked by the plugin before a shell command, `serve_page` or `webhook_create` runs.
//
//   - Auto / Tell me: nothing changes.
//   - Never: refused.
//   - Ask: refused, unless the reply being made answers a message the user typed or an answer they gave on a card.
//
// A task has its own rules (its session's permissions), so only a chat Manta leads (and its subagents) is judged here. The settings and the
// turn are read at every call. Best effort, like the task rules: a script or another spelling slips past.

import { decide, matchKinds, ACTION_KINDS, KIND_LABELS } from "./autonomy.mjs";

/** The `sourceRef` of a card the user dismissed: theirs, but not an answer, so it starts no turn that may act. */
export const CARD_DISMISSED_REF = "card-dismissed";
/** The `sourceRef` of a skill the user typed as a slash command: recorded "unknown" (its expanded text is not their words), but it is their message. */
export const USER_COMMAND_REF = "user-command";

/** Did the user type this message of this session: a message, a card answer or a slash command? */
export function createUserStarted({ promptOrigins, correlator }) {
  return (messageID, sessionID) => {
    if (correlator.isUserCommand(sessionID, messageID)) return true;
    const rec = promptOrigins.getRecord(messageID);
    if (!rec || rec.sessionID !== sessionID) return false;
    return rec.sourceRef === USER_COMMAND_REF || (rec.origin === "user" && rec.sourceRef !== CARD_DISMISSED_REF);
  };
}

const NEVER = (what) => `Your settings don't allow this (${what}). Tell the user; only they can change it in Settings.`;
const ASK = (what) => `Your settings say to ask before this (${what}). Ask the user, then run it in the turn that answers them.`;
const SUBAGENT = " You can't from here: report back that it needs the user's go-ahead, and the chat that started you runs it.";
const UNREADABLE_SETTINGS = (what) => `Not run: Manta couldn't read your settings (${what}). Try again.`;
const UNREADABLE_CHAT = (what) => `Not run: Manta couldn't check this conversation against your settings (${what}). Try again.`;

/**
 * The inputs (`user` records) of the reply being made, from a session's raw timeline (oldest first): everything after the last finished
 * reply. A message that arrives while a reply is still going (a steer, a card answer) is part of it; a task's result, a schedule or
 * another chat's message that starts a new reply leaves the earlier message behind.
 */
export function replyInputs(records) {
  const list = Array.isArray(records) ? records : [];
  const inputs = [];
  let calling = true; // the newest assistant message is the one making this call, whatever its `finish` says
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (r?.type === "idle") break;
    if (r?.type === "assistant") {
      if (!calling && r.finish && r.finish !== "tool-calls") break;
      calling = false;
    } else if (r?.type === "user") inputs.push(r);
  }
  return inputs;
}

const words = (kinds) => [...new Set(kinds.map((k) => KIND_LABELS[k]))].join("; ");

/** The action kinds a call matches (merges have their own tool and rule: agentMerge.mjs). */
function kindsOf(tool, command, projectPatterns) {
  const input = typeof command === "string" ? { command } : {};
  return [...new Set(matchKinds({ tool, state: { input } }, { projectPatterns }).map((m) => m.kind))].filter((k) => k !== "merge" && ACTION_KINDS.includes(k));
}

/**
 * @param {object} deps
 * @param {(sessionID: string) => Promise<{ kind: "manta"|"project"|"none", directory?: string, viaSubagent?: boolean }>} deps.reach  which chat is this (throws when it can't be told)
 * @param {() => Promise<object>} deps.policy  the user's CURRENT autonomy policy; throws when it can't be read
 * @param {(directory: string) => Promise<Array<object>|{error: string}>} deps.projectPatterns  the folder's own listed commands
 * @param {(sessionID: string) => Promise<object[]>} deps.timeline  the newest records of the session, oldest first
 * @param {(messageID: string, sessionID: string) => boolean} deps.userStarted  did the user type this message, or answer a card with it? (createUserStarted)
 */
export function createChatCommandRules({ reach, policy, projectPatterns, timeline, userStarted, log = console }) {
  const warn = (what, e) => log.warn?.(`[command-rules] ${what}: ${String(e?.message ?? e)}`);

  /** The sentence this call is refused with, or null to let it run. */
  async function refusal(sessionID, tool, command) {
    const builtIn = kindsOf(tool, command, []);
    let settings;
    try {
      settings = await policy();
    } catch (e) {
      warn("couldn't read the settings", e);
      if (!builtIn.length) return null;
      const chat = await reach(sessionID).catch(() => null);
      return chat?.kind === "none" ? null : UNREADABLE_SETTINGS(words(builtIn));
    }
    const held = (kind) => ["ask", "never"].includes(decide(kind, settings));
    if (!ACTION_KINDS.some(held)) return null;

    let chat;
    try {
      chat = await reach(sessionID);
    } catch (e) {
      warn("couldn't tell which conversation this is", e);
      const known = builtIn.filter(held);
      return known.length ? UNREADABLE_CHAT(words(known)) : null;
    }
    if (chat.kind === "none") return null;

    let listed = [];
    if (tool === "shell" && chat.directory) {
      try {
        const found = await projectPatterns(chat.directory);
        if (Array.isArray(found)) listed = found;
        else warn("the project's listed commands are not applied", found?.error);
      } catch (e) {
        warn("the project's listed commands are not applied", e);
      }
    }
    const matched = kindsOf(tool, command, listed).filter(held);
    if (!matched.length) return null;

    const never = matched.filter((k) => decide(k, settings) === "never");
    if (never.length) return NEVER(words(never));
    if (chat.viaSubagent) return ASK(words(matched)) + SUBAGENT;
    try {
      if (replyInputs(await timeline(sessionID)).some((r) => userStarted(r.id, sessionID))) return null;
    } catch (e) {
      warn("couldn't read the conversation", e);
      return UNREADABLE_CHAT(words(matched));
    }
    return ASK(words(matched));
  }

  return { refusal };
}

export const COMMAND_CHECK_PATH = "/api/agent/command-check";
const TOOLS = ["shell", "serve_page", "webhook_create"];

/** `{ status, body }` for POST /api/agent/command-check. Read-only, so no running call is asked for. */
export async function commandCheckResponse(body, rules) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  if (!sessionID) return { status: 400, body: { error: "sessionID is required" } };
  if (!TOOLS.includes(body?.tool)) return { status: 400, body: { error: "unknown tool" } };
  return { status: 200, body: { refuse: await rules.refusal(sessionID, body.tool, String(body?.command ?? "")) } };
}
