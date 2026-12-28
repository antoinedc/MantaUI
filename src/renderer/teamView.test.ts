// Pure logic of the agent rows (the team list and an agent conversation's starting model) (docs/superpowers/specs/2026-11-28-agent-profile-redesign.md §7).

import { describe, expect, it } from "vitest";
import type { AgentInfo } from "../shared/types";
import { agentModelSelection, teamAgents } from "./teamView";

const agent = (slug: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  slug,
  name: slug[0].toUpperCase() + slug.slice(1),
  description: "d",
  isolation: "worktree",
  model: null,
  color: null,
  builtIn: false,
  role: "specialist",
  useWhen: null,
  notFor: null,
  notice: null,
  ...over,
});

describe("teamAgents", () => {
  it("one row per valid agent except the Architect, the lead first, the box's order otherwise", () => {
    const list = [agent("dev"), agent("architect", { role: "architect" }), agent("broken", { error: "no description" }), agent("manta", { role: "lead" }), agent("designer")];
    expect(teamAgents(list).map((a) => a.slug)).toEqual(["manta", "dev", "designer"]);
  });
  it("nothing before the list arrives, on an older box, or with no agents", () => {
    expect(teamAgents(null)).toEqual([]);
    expect(teamAgents(undefined)).toEqual([]);
    expect(teamAgents([])).toEqual([]);
  });
});

describe("agentModelSelection", () => {
  it("a conversation with the agent starts on its default effort too", () => {
    expect(agentModelSelection("openai/gpt-6-sol", "high")).toEqual({ providerID: "openai", modelID: "gpt-6-sol", variant: "high" });
  });
  it("the agent's own model setting as the conversation's default, split into provider and model", () => {
    expect(agentModelSelection("openai/gpt-6-sol")).toEqual({ providerID: "openai", modelID: "gpt-6-sol" });
    expect(agentModelSelection("openrouter/anthropic/claude-sonnet-5-5")).toEqual({ providerID: "openrouter", modelID: "anthropic/claude-sonnet-5-5" });
  });
  it("Auto (no model), or something that isn't a provider/model pair, leaves the ordinary default", () => {
    expect(agentModelSelection(null)).toBeNull();
    expect(agentModelSelection(undefined)).toBeNull();
    expect(agentModelSelection("")).toBeNull();
    expect(agentModelSelection("gpt")).toBeNull();
    expect(agentModelSelection("/x")).toBeNull();
    expect(agentModelSelection("x/")).toBeNull();
  });
});
