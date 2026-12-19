import { describe, expect, it } from "vitest";
import type { AgentChange, AgentInfo } from "../../shared/types";
import { changeRecord } from "../agents/agentsTestFixtures";
import { NEW_AGENT_PROMPT, proposalRows, teamAgentsOrdered, trialLine, updatePrompt, worksOnLabel } from "./teamRows";

const info = (slug: string, over: Partial<AgentInfo> = {}): AgentInfo => ({ slug, name: slug, description: "", isolation: "none", model: null, color: null, builtIn: true, role: "specialist", useWhen: null, notFor: null, notice: null, ...over });

describe("teamAgentsOrdered", () => {
  it("lead, Architect, then the rest in the box's order; invalid agents are left out", () => {
    const list = [info("dev"), info("architect", { role: "architect" }), info("bad", { error: "x" }), info("seo"), info("manta", { role: "lead" })];
    expect(teamAgentsOrdered(list).map((a) => a.slug)).toEqual(["manta", "architect", "dev", "seo"]);
    expect(teamAgentsOrdered(null)).toEqual([]);
  });
});

describe("worksOnLabel", () => {
  const name = (s: string) => s.toUpperCase();
  it("Manta and the Architect work in every project", () => {
    expect(worksOnLabel({ role: "lead", seats: [] }, name)).toBe("All projects");
    expect(worksOnLabel({ role: "architect", seats: ["a"] }, name)).toBe("All projects");
  });
  it("up to three seats are named, more are counted, none says so", () => {
    expect(worksOnLabel({ role: "specialist", seats: ["a", "b", "c"] }, name)).toBe("A, B, C");
    expect(worksOnLabel({ role: "specialist", seats: ["a", "b", "c", "d"] }, name)).toBe("4 projects");
    expect(worksOnLabel({ role: "specialist", seats: [] }, name)).toBe("No projects yet");
    expect(worksOnLabel({ role: "specialist" }, name)).toBe("No projects yet"); // an older box sends no seats
  });
});

describe("the words typed into Manta", () => {
  it("name the agent by slug and leave the sentence open", () => {
    expect(updatePrompt("dev")).toBe("Update dev to ");
    expect(NEW_AGENT_PROMPT).toBe("Create an agent that ");
  });
});

describe("trialLine", () => {
  const v = (pass: boolean) => ({ case: "c", pass, quote: "", note: "" });
  it("says how many runs passed, and nothing without a trial", () => {
    expect(trialLine({ trial: { id: "t", verdicts: [v(true), v(true)] } })).toBe("Trial passed 2 of 2 runs");
    expect(trialLine({ trial: { id: "t", verdicts: [v(true), v(false)] } })).toBe("Trial: 1 of 2 runs passed");
    expect(trialLine({ trial: { id: "t", verdicts: [] } })).toBeNull();
    expect(trialLine({})).toBeNull();
  });
});

describe("proposalRows", () => {
  const pending = (over: Partial<AgentChange> = {}) => changeRecord({ state: "pending", needsClick: true, ...over });
  it("lists what waits for a click, oldest first, and nothing else", () => {
    const rows = proposalRows([pending({ id: "b", createdAt: 5 }), changeRecord({ id: "x", state: "applied" }), pending({ id: "a", createdAt: 2 })]);
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(proposalRows([])).toEqual([]);
    expect(proposalRows(undefined)).toEqual([]);
  });
  it("words who proposes it and what it does", () => {
    expect(proposalRows([pending({ summary: "update Dev's instructions" })])[0]).toMatchObject({ lead: "Architect proposes:", text: "update Dev's instructions" });
    expect(proposalRows([pending({ origin: { kind: "chat" }, summary: null, agentName: "Dev" })])[0]).toMatchObject({ lead: "Manta proposes:", text: "update Dev's instructions" });
    expect(proposalRows([pending({ kind: "create", agentName: "Scout", summary: null })])[0].text).toBe("create Scout");
  });
});
