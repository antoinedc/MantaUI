// ===== An agent's conversations — pure view logic (docs/screens/agents/conversations-combined-v2-decisions.md) =====
//
// What the sidebar rows, the profile's Conversations tab and the Conversations page decide that has no DOM in it: the label of a
// conversation's project, its title, which three show under an agent, the roll-up dot of an agent, which conversations are "ongoing".
// The box does the listing and the grouping (`agents:conversations`); nothing here is stored.

import type { AgentConversation } from "../shared/types";
import { dotFor } from "./rowStatus";
import type { WindowStatusUI } from "./store";

/** How many of an agent's conversations its sidebar rows list (the newest); "All N conversations" expands the rest inline. */
export const SIDEBAR_CONVERSATIONS = 3;

// ---- the project label (derived from the tasks a conversation started; never set by hand) ----

/**
 * The muted label next to a conversation and its tooltip. One project → its name; several → the newest task's project and "+N"
 * (the tooltip names them all); a conversation that only talked has no label ("" — the page and the profile say "No project");
 * `null` (the box couldn't read its tasks) says nothing but explains itself in the tooltip.
 */
export function conversationProject(projects: ReadonlyArray<{ name: string }> | null | undefined): { label: string; title: string } {
  if (projects == null) return { label: "", title: "Couldn't read the tasks started in this conversation" };
  if (projects.length === 0) return { label: "", title: "No task started here: no project" };
  const label = projects.length > 1 ? `${projects[0].name} +${projects.length - 1}` : projects[0].name;
  return { label, title: `Tasks started here ran in ${projects.map((p) => p.name).join(", ")}` };
}

/** The Workspace column of the page and the profile: the label, or "No project" (or "—" when the box couldn't tell). */
export function projectColumn(projects: ReadonlyArray<{ name: string }> | null | undefined): { text: string; muted: boolean; title: string } {
  const { label, title } = conversationProject(projects);
  if (label) return { text: label, muted: false, title };
  return { text: projects == null ? "—" : "No project", muted: true, title };
}

// ---- titles ----

const dayMonth = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/**
 * What a conversation is called: OpenCode's own title once it has one. A conversation that has none yet is "New conversation" while it
 * is fresh; an older one with no real title (the agent's own name was the title before conversations were listed) is dated.
 */
export function conversationTitle(c: Pick<AgentConversation, "title" | "createdAt" | "updatedAt">, agentName: string): string {
  const t = (c.title ?? "").trim();
  const placeholder = !t || t.toLowerCase() === agentName.trim().toLowerCase() || /^new session\b/i.test(t);
  if (!placeholder) return t;
  const fresh = c.createdAt == null || c.updatedAt == null || c.updatedAt - c.createdAt < 60_000;
  return fresh || c.createdAt == null ? "New conversation" : `Conversation · ${dayMonth(c.createdAt)}`;
}

// ---- lists ----

/** One agent's conversations, in the order the box gave them (newest first). */
export const conversationsOf = (all: ReadonlyArray<AgentConversation> | null | undefined, slug: string): AgentConversation[] => (all ?? []).filter((c) => c.slug === slug);

/** The conversations an agent's sidebar rows list (the three newest, or all when expanded), and how many more than three it has. */
export function sidebarConversations(list: ReadonlyArray<AgentConversation>, expanded = false): { shown: AgentConversation[]; more: number } {
  return { shown: expanded ? [...list] : list.slice(0, SIDEBAR_CONVERSATIONS), more: Math.max(0, list.length - SIDEBAR_CONVERSATIONS) };
}

/** The conversation a session belongs to: the entry whose live end or earlier part it is (so an earlier part's window still highlights its row). */
export function conversationOfSession(all: ReadonlyArray<AgentConversation> | null | undefined, sessionId: string | null | undefined): AgentConversation | null {
  if (!sessionId) return null;
  return (all ?? []).find((c) => c.id === sessionId || c.earlierIds.includes(sessionId)) ?? null;
}

// ---- state: the three dots that mean "ongoing" ----

export type ConversationState = "asking" | "working" | "done" | "idle";

/** What a conversation's dot says: asking you (red), working (blue), done and not yet opened (green), else idle. */
export function conversationState(status: WindowStatusUI | undefined): ConversationState {
  const v = dotFor(status).variant;
  return v === "att" ? "asking" : v === "run" ? "working" : v === "ok" ? "done" : "idle";
}

export const STATE_WORD: Record<ConversationState, string> = { asking: "Asking you", working: "Working", done: "Done", idle: "Idle" };

const URGENCY: Record<ConversationState, number> = { asking: 3, working: 2, done: 1, idle: 0 };

/** Ongoing = working, asking you, or done and not yet opened. */
export const isOngoing = (s: ConversationState): boolean => s !== "idle";

/** An agent's one dot: the most urgent of its conversations' (asking, then working, then done). */
export function rollUp(states: ReadonlyArray<ConversationState>): ConversationState {
  return states.reduce<ConversationState>((best, s) => (URGENCY[s] > URGENCY[best] ? s : best), "idle");
}

export type PageScope = "ongoing" | "all";

/**
 * The Conversations page's rows: the scope (ongoing or all), the agent filter, the most urgent first and, within a state, as the box
 * ordered them (newest first). `stateOf` reads a conversation's live state.
 */
export function pageRows(
  all: ReadonlyArray<AgentConversation>,
  stateOf: (c: AgentConversation) => ConversationState,
  scope: PageScope,
  agent: string | null,
): Array<{ conversation: AgentConversation; state: ConversationState }> {
  return all
    .map((conversation, i) => ({ conversation, state: stateOf(conversation), i }))
    .filter((r) => (scope === "all" || isOngoing(r.state)) && (!agent || r.conversation.slug === agent))
    .sort((a, b) => URGENCY[b.state] - URGENCY[a.state] || a.i - b.i)
    .map(({ conversation, state }) => ({ conversation, state }));
}

/** How many conversations each agent has in a set (the page's filter chips). */
export function countByAgent(rows: ReadonlyArray<{ conversation: Pick<AgentConversation, "slug"> }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.conversation.slug] = (out[r.conversation.slug] ?? 0) + 1;
  return out;
}

// ---- which agent a window is the conversation of ----

/**
 * The agent a window of the agents' tmux session is the conversation of, from where it runs: every conversation runs in its agent's
 * home folder (`…/agents/<slug>/home`). Null for any other folder, or a folder of no known agent.
 */
export function agentOfHome(cwd: string | null | undefined, agents: ReadonlyArray<{ slug: string; name: string }> | null | undefined): { slug: string; name: string } | null {
  const m = /(?:^|\/)agents\/([^/]+)\/home\/?$/.exec(String(cwd ?? ""));
  const found = m ? agents?.find((a) => a.slug === m[1]) : undefined;
  return found ? { slug: found.slug, name: found.name || found.slug } : null;
}
