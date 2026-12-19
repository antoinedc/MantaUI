// ===== Tasks an agent started from its own conversation — card logic (no DOM) =====
//
// Spec docs/superpowers/specs/2026-11-28-agent-chat-tasks.md §7; design docs/screens/agents/chat-tasks-decisions.md §1.
// The running card, the result card, the "starting" card (from the `agent_start_task` tool part) and the refused row are ONE
// card family; what they say lives here, so the words match Fleet's and the components stay thin.

import type { DelegateJob, OpencodePart } from "../shared/types";
import { isEndFactLine } from "../shared/jobEndFacts.mjs";

/** Is this job a task an agent started from its own conversation (spec §6.8 `startedFrom`)? */
export const isChatTask = (job: Pick<DelegateJob, "startedFrom"> | null | undefined): boolean => job?.startedFrom === "agent-chat";

/**
 * The result text without the header lines the server writes (`[background job …]`, `Project: …`) and the end facts after them (the agent's
 * own line, commands still running): the card's chip already says the state, and the card shows neither.
 */
export function cleanResultText(text: string | null | undefined): string {
  const raw = typeof text === "string" ? text : "";
  const lines = raw.split("\n");
  let i = 0;
  if (/^\[background job .*\]$/.test(lines[0] ?? "")) i++;
  if (/^Project: /.test(lines[i] ?? "")) i++;
  if (i === 0) return raw;
  while (isEndFactLine(lines[i])) i++;
  return lines.slice(i).join("\n").replace(/^(?:[ \t]*\n)+/, "");
}

// ---- the `agent_start_task` tool part ----

export const START_TASK_TOOL = "agent_start_task";

type ToolState = { status?: string; input?: Record<string, unknown>; output?: unknown; error?: unknown };
const stateOf = (part: OpencodePart): ToolState => (((part as Record<string, unknown>).state ?? {}) as ToolState);

/** The sentence a refused (or failed) call got back, or null when the call is not finished or started its task. */
export function refusalOf(part: OpencodePart): string | null {
  const s = stateOf(part);
  if (s.status === "error") return typeof s.error === "string" && s.error ? s.error : "The call failed";
  if (s.status !== "completed") return null;
  const out = typeof s.output === "string" ? s.output : "";
  const m = /^Not started: ([\s\S]*)$/.exec(out);
  return m ? m[1].trim() : null;
}

/** The agent's own words for the task (title) and the project id it named, from the call's input. */
export function startInputOf(part: OpencodePart): { title: string; project: string } {
  const input = stateOf(part).input ?? {};
  return { title: typeof input.title === "string" ? input.title.trim() : "", project: typeof input.project === "string" ? input.project.trim() : "" };
}
