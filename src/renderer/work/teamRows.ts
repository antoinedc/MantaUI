// The Team page's rows and its "Waiting for your click" rows (UI build plan row 19; r9 mockup `#team`) — pure logic, no DOM.

import type { AgentChange, AgentInfo, FleetTask, OpencodeModel } from "../../shared/types";
import { firstLine } from "../agents/agentsView";
import { taskModelLabel } from "../taskModel";

/** How many project names a row spells out before it only counts them ("Envie, Ronda, MantaUI" / "6 projects"). */
export const WORKS_ON_NAMES = 3;

export type TeamRow = {
  slug: string;
  name: string;
  color: string | null;
  isLead: boolean;
  /** The agent's own one-line description. */
  about: string;
  worksOn: string;
  model: string;
  /** Tasks it is running now (a paused one is not running). */
  running: number;
};

/** Every valid agent: the lead first, the Architect second, then the rest in the box's order. An agent whose package failed to parse isn't usable and has no row. */
export function teamAgentsOrdered(agents: ReadonlyArray<AgentInfo> | null | undefined): AgentInfo[] {
  const valid = (agents ?? []).filter((a) => !a.error);
  const lead = valid.filter((a) => a.role === "lead");
  const architect = valid.filter((a) => a.role === "architect");
  return [...lead, ...architect, ...valid.filter((a) => a.role !== "lead" && a.role !== "architect")];
}

/** Where an agent works: every project for Manta and the Architect, else the projects it is seated in by name (a few) or by count. */
export function worksOnLabel(info: Pick<AgentInfo, "role" | "seats">, projectName: (slug: string) => string): string {
  if (info.role === "lead" || info.role === "architect") return "All projects";
  const seats = info.seats ?? [];
  if (seats.length === 0) return "No projects yet";
  if (seats.length <= WORKS_ON_NAMES) return seats.map(projectName).join(", ");
  return `${seats.length} projects`;
}

export function teamRows(
  agents: ReadonlyArray<AgentInfo> | null | undefined,
  running: ReadonlyArray<Pick<FleetTask, "agentSlug" | "status">> | null | undefined,
  projectName: (slug: string) => string,
  models: ReadonlyArray<OpencodeModel> | null,
): TeamRow[] {
  return teamAgentsOrdered(agents).map((a) => ({
    slug: a.slug,
    name: a.name || a.slug,
    color: a.color,
    isLead: a.role === "lead",
    about: firstLine(a.description),
    worksOn: worksOnLabel(a, projectName),
    model: taskModelLabel(a.model, models) ?? "Model not set",
    running: (running ?? []).filter((t) => t.agentSlug === a.slug && t.status === "in-progress").length,
  }));
}

/** The words a person types into Manta's conversation to change an agent: "Update dev to ". The slug names exactly one agent. */
export const updatePrompt = (slug: string): string => `Update ${slug} to `;
/** And to ask for a new one. */
export const NEW_AGENT_PROMPT = "Create an agent that ";

export type ProposalRow = {
  id: string;
  /** "Architect proposes:" */
  lead: string;
  /** "update Dev's instructions (run targeted tests while iterating)" */
  text: string;
  /** "Trial passed 2 of 2 runs" — null when the proposal has no trial. */
  detail: string | null;
  change: AgentChange;
};

/** Who is asking, in the row's own words. */
function proposer(change: Pick<AgentChange, "origin">): string {
  const k = change.origin.kind;
  if (k === "job") return "Architect proposes:";
  if (k === "template-update") return "New built-in version:";
  if (k === "learned") return "Learned from you:";
  return "Manta proposes:";
}

/** What it would do, in a short clause: the box's one-line summary when there is one, else a plain sentence from the record. */
function proposalText(change: Pick<AgentChange, "summary" | "kind" | "agentName" | "origin">): string {
  const said = firstLine(change.summary);
  if (said) return said;
  if (change.kind === "create") return `create ${change.agentName}`;
  if (change.origin.kind === "template-update") return `update ${change.agentName} to the new built-in version`;
  if (change.origin.kind === "learned") return `remember a preference for ${change.agentName}`;
  return `update ${change.agentName}'s instructions`;
}

/** "Trial passed 2 of 2 runs" / "Trial: 1 of 2 runs passed". */
export function trialLine(change: Pick<AgentChange, "trial">): string | null {
  const verdicts = change.trial?.verdicts ?? [];
  if (verdicts.length === 0) return null;
  const passed = verdicts.filter((v) => v.pass).length;
  return passed === verdicts.length ? `Trial passed ${passed} of ${verdicts.length} runs` : `Trial: ${passed} of ${verdicts.length} runs passed`;
}

/** The changes that wait for the user's click, oldest first. None → no section. */
export function proposalRows(changes: ReadonlyArray<AgentChange> | null | undefined): ProposalRow[] {
  return (changes ?? [])
    .filter((c) => c.state === "pending")
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((c) => ({ id: c.id, lead: proposer(c), text: proposalText(c), detail: trialLine(c), change: c }));
}
