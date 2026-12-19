// The work-modes Team and agent pages in the demo (`?demo&desktop&ui=wm&wmteam`): the mockup's team (r9 `#team`, `#agent`) — Manta, the Architect, Tech lead, Dev, Reviewer, Product designer —
// with what each is running now, the Architect's pending proposal with its trial, and Dev's page. Served only with `wmteam`, so Home's Needs you keeps its two decisions and no other capture moves.

import type { Api } from "../../shared/api.js";
import type { AgentChange, AgentConversation, AgentInfo, FleetTask } from "../../shared/types.js";
import { nowMs } from "../clock.js";
import { demoHistory, demoProfile } from "./demoAgents.js";

export const WM_TEAM = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmteam");

const PROJECTS = [
  { slug: "envie", name: "Envie" },
  { slug: "ronda", name: "Ronda" },
  { slug: "mantaui", name: "MantaUI" },
  { slug: "leasebot", name: "Leasebot" },
  { slug: "cantina", name: "Cantina" },
  { slug: "ethernal", name: "Ethernal" },
];

const agent = (slug: string, name: string, color: string, model: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  slug, name, description: "", isolation: "none", model, color, builtIn: true, role: "specialist", useWhen: null, notFor: null, notice: null, seats: [], ...over,
});

const TEAM: AgentInfo[] = [
  agent("manta", "Manta", "oklch(55% 0.19 258)", "anthropic/claude-opus-5-5", { role: "lead", description: "Leads every project." }),
  agent("architect", "Architect", "#7c5cd6", "anthropic/claude-opus-5-5", { role: "architect", description: "Builds agents from research." }),
  agent("tech-lead", "Tech lead", "#178a5e", "anthropic/claude-opus-5-5", { description: "Senior engineer: owns the technical areas its brief names end to end (root-cause spec, @dev brief, branch review, sign-off) and picks the approach for other fixes and costly designs.", isolation: "worktree", seats: ["envie", "ronda", "mantaui"] }),
  agent("dev", "Dev", "#2f6bd8", "anthropic/claude-sonnet-5-5", { description: "Writes and fixes code in the current project, on its own branch, proven by tests.", isolation: "worktree", useWhen: "Code needs writing or fixing and a test can prove it.", notFor: "Design calls or specs that don't exist yet.", seats: PROJECTS.map((p) => p.slug) }),
  agent("reviewer", "Reviewer", "#c46a1a", "anthropic/claude-opus-5-5", { description: "Independently reviews and runs a finished code branch against its spec, and returns a clear verdict with numbered, evidenced findings.", seats: PROJECTS.map((p) => p.slug) }),
  agent("product-designer", "Product designer", "#b0417f", "openai/gpt-6-2-astra", { description: "Designs features, flows and screens.", seats: ["envie", "mantaui"] }),
];

const run = (n: number, agentSlug: string): FleetTask[] =>
  Array.from({ length: n }, (_, i) => ({ jobId: `job-${agentSlug}-${i}`, rootJobId: `job-${agentSlug}-${i}`, title: "Task", agentSlug, project: "envie", projectName: "Envie", startedAt: nowMs() - 20 * 60_000, branch: null, askedBy: { by: "you" }, status: "in-progress", pausedAt: null }) as unknown as FleetTask);

const proposal = (): AgentChange => ({
  id: "chg_demo_dev", kind: "update", slug: "dev", agentName: "Dev", sessionID: "ses_demo", messageID: "m", callID: "c", state: "pending", needsClick: true, reason: "checkup",
  before: "---\nname: Dev\n---\nRun the full test suite before every commit.\n", after: "---\nname: Dev\n---\nRun targeted tests while iterating; run the full suite once before handing over.\n",
  createdAt: nowMs() - 3 * 3_600_000, decidedAt: null, error: null, origin: { kind: "job", jobId: "job-arch", rootJobId: "job-arch", attempt: 1 }, mode: "checkup", releasedAt: nowMs() - 3 * 3_600_000, decidedBy: null,
  summary: "update Dev's instructions (run targeted tests while iterating)", evidence: [], admission: [],
  trial: { id: "tr_demo", verdicts: [{ case: "iterating", pass: true, quote: "", note: "" }, { case: "handing over", pass: true, quote: "", note: "" }] },
});

const conversations = (): AgentConversation[] => [
  { id: "ses_dev_1", slug: "dev", title: "#202 merge round", createdAt: nowMs() - 86_400_000, updatedAt: nowMs() - 20 * 3_600_000, parts: 1, earlierIds: [], projects: [{ slug: "ronda", name: "Ronda" }], line: "Brief from Manta · read-only" } as unknown as AgentConversation,
  { id: "ses_dev_2", slug: "dev", title: "#126 owner review", createdAt: nowMs() - 2 * 86_400_000, updatedAt: nowMs() - 44 * 3_600_000, parts: 1, earlierIds: [], projects: [{ slug: "envie", name: "Envie" }], line: "Brief from Manta · read-only" } as unknown as AgentConversation,
];

export const demoWmTeamApi: Partial<Api> = {
  agentsList: () => Promise.resolve(TEAM),
  agentsProjects: () => Promise.resolve(PROJECTS),
  agentsTasks: () => Promise.resolve({ asOf: nowMs(), running: [...run(2, "tech-lead"), ...run(3, "dev"), ...run(1, "reviewer")], ended: [], cap: 10, full: false }),
  agentsNeedsYou: () => Promise.resolve({ questions: [], changes: [proposal()], reviews: [], count: 1 }),
  agentsProfile: ({ slug }: { slug: string }) => {
    const info = TEAM.find((a) => a.slug === slug) ?? TEAM[3];
    return Promise.resolve({ ...demoProfile("dev"), info });
  },
  agentsHistory: () => Promise.resolve(demoHistory(nowMs())),
  agentsConversations: () => Promise.resolve({ conversations: conversations() }),
  agentsOpenChat: () => Promise.reject(new Error("Not available in the demo.")),
};
