import { describe, it, expect } from "vitest";
import { WORKSPACES_VARIANTS, pickWorkspacesVariant, workspacesProjects } from "./demoWorkspaces";
import { workspaceConversation } from "../sessionTree";

describe("the `workspaces` demo state", () => {
  it("picks a known variant, else the default", () => {
    for (const v of WORKSPACES_VARIANTS) expect(pickWorkspacesVariant(v)).toBe(v);
    expect(pickWorkspacesVariant("nope")).toBe("running");
    expect(pickWorkspacesVariant(null)).toBe("running");
  });

  it("uses this box's workspace names, each with a readable conversation, except on an old box and for the brand-new empty one", () => {
    const names = workspacesProjects("running").map((p) => p.tmuxSession);
    expect(names).toEqual(expect.arrayContaining(["Capo", "Leasebot", "azcat", "cantina", "chevigne", "crypto-otc", "envie", "manta", "misc", "plugin-builder", "projects_ethernal-main", "ronda", "vcto", "bannerman-web-plugins"]));
    expect(workspacesProjects("running").every((p) => workspaceConversation(p) !== null)).toBe(true);
    expect(workspacesProjects("oldbox").every((p) => p.conversation === undefined && p.tree === undefined)).toBe(true);
    const mixed = workspacesProjects("mixed");
    expect(mixed.filter((p) => workspaceConversation(p) === null).map((p) => p.tmuxSession)).toEqual(["misc"]);
  });

  it("vcto and azcat have no window open for their conversation (it is opened through the box)", () => {
    const by = (n: string) => workspacesProjects("running").find((p) => p.tmuxSession === n)!;
    expect(by("vcto").conversation?.windowIndex).toBeNull();
    expect(by("azcat").conversation?.windowIndex).toBeNull();
    expect(by("envie").conversation?.windowIndex).toBe(0);
  });

  it("the manta variant adds the agents' workspace carrying Manta's one conversation", () => {
    const agents = workspacesProjects("manta").find((p) => p.tmuxSession === "manta-agents");
    expect(agents?.conversation?.kind).toBe("manta");
    expect(workspacesProjects("running").some((p) => p.tmuxSession === "manta-agents")).toBe(false);
  });
});
