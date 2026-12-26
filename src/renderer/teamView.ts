// ===== The team's agent rows and the agent conversation — pure logic (docs/superpowers/specs/2026-11-28-agent-profile-redesign.md §6, §7) =====

import type { AgentInfo } from "../shared/types";

/** One row per valid agent except the Architect (it has no conversation): the lead first, the box's order otherwise. */
export function teamAgents(agents: ReadonlyArray<AgentInfo> | null | undefined): AgentInfo[] {
  const rows = (agents ?? []).filter((a) => !a.error && a.role !== "architect");
  const lead = rows.find((a) => a.role === "lead");
  return lead ? [lead, ...rows.filter((a) => a !== lead)] : rows;
}

/**
 * The agent's own model setting ("provider/model") as the model a conversation with it starts on — it then behaves like any session:
 * with the agent's default effort, the picker shows it and the user may pick another for this conversation. null for Auto (the ordinary default applies).
 */
export function agentModelSelection(model: string | null | undefined, effort?: string | null): { providerID: string; modelID: string; variant?: string } | null {
  if (!model) return null;
  const at = model.indexOf("/");
  if (at <= 0 || at === model.length - 1) return null;
  return { providerID: model.slice(0, at), modelID: model.slice(at + 1), ...(effort ? { variant: effort } : {}) };
}
