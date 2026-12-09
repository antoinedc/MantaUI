import type { AgentChange, FleetProject, FleetProjectItems, NeedsYouItemWait, FleetProjectSummary, FleetTask, FleetTasks, NeedsYou } from "./types";

export type DecisionCard = { title: string; who: string; at: number; more: number; /** `ok`: Manta waits for the user's OK on a tracked item. */ ask: "decision" | "ok" };
export type WorkingLine = { key: string; text: string; startedAt: number; task: FleetTask };
export type WorkingAgent = { agentSlug: string; name: string; lines: WorkingLine[] };
export type ProjectSection = {
  slug: string;
  name: string;
  status: "waiting" | "in-progress";
  running: FleetTask[];
  working: WorkingAgent[];
  decision: DecisionCard | null;
  question: { text: string } | null;
  project: FleetProject | null;
  summary: FleetProjectSummary | null;
  finishedToday: number;
};
export type QuietLine = { slug: string; name: string; kind: "paused" | "summary" | "ended" | "none"; text: string; at: number | null; sortAt: number | null; items: FleetProjectItems | null };
export type ProjectsOverview = {
  sections: ProjectSection[];
  unassigned: { working: WorkingAgent[]; running: FleetTask[] } | null;
  loose: DecisionCard | null;
  quiet: QuietLine[];
  counts: { projects: number; agents: number; tasks: number };
  header: string;
  anyDecision: boolean;
  empty: boolean;
};

export function changeTodo(change: Pick<AgentChange, "kind" | "agentName" | "origin">): string;
export function decisionsOf(
  needs: NeedsYou | null | undefined,
  agentName: (slug: string) => string,
): Array<{ id: string; project: string | null; title: string; who: string; at: number; ask: "decision" | "ok" }>;
export function itemWaitTitle(wait: Pick<NeedsYouItemWait, "number" | "title">): string;
export function buildProjectsOverview(input: { tasks: FleetTasks; needs: NeedsYou | null | undefined; agentName: (slug: string) => string }): ProjectsOverview | null;
export function projectFactualLine(parts: { agents: number; waiting: boolean; doneToday: number }): string;
