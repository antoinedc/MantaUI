// @vitest-environment jsdom
//
// Team (UI build plan row 19, round 6 §3 / round 7, mockup `#team`): one row per agent with an Update link that types "Update <slug> to " into Manta's conversation; no subheader under the title;
// "Waiting for your click" with the Architect's proposals and their trial, present only while one waits; New agent. A control whose action isn't there is not drawn (E1).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { AgentChange, AgentInfo, FleetTasks, NeedsYou } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { changeRecord } from "../agents/agentsTestFixtures";
import { resetPackageAgentsForTest } from "../packageAgents";
import { useStore } from "../store";
import { refreshModelCatalog } from "../modelCatalog";
import { installMockApi, installDialogPolyfill, mount, resetStore, type Harness } from "../testHarness";

const opens = vi.hoisted(() => ({ typeIn: vi.fn<(lead: string, text: string) => Promise<void>>(), manta: vi.fn<(lead: string) => Promise<{ tmuxSession: string; windowIndex: number }>>() }));
vi.mock("./updateAgent", async (importOriginal) => ({ ...(await importOriginal<typeof import("./updateAgent")>()), openMantaWith: opens.typeIn }));
vi.mock("../shell/openProject", async (importOriginal) => ({ ...(await importOriginal<typeof import("../shell/openProject")>()), openManta: opens.manta }));

import { TeamPage } from "./TeamPage";

const agent = (slug: string, name: string, over: Partial<AgentInfo> = {}): AgentInfo => ({ slug, name, description: `${name} does its work. It never guesses.`, isolation: "worktree", model: null, color: "#2f6bd8", builtIn: true, role: "specialist", useWhen: null, notFor: null, notice: null, seats: [], ...over });

const AGENTS: AgentInfo[] = [
  agent("dev", "Dev", { model: "anthropic/claude-sonnet-5-5", seats: ["a", "b", "c", "d", "e", "f"] }),
  agent("architect", "Architect", { role: "architect", model: "anthropic/claude-opus-5-5" }),
  agent("manta", "Manta", { role: "lead", model: "anthropic/claude-opus-5-5" }),
  agent("tech-lead", "Tech lead", { model: "anthropic/claude-opus-5-5", seats: ["envie-1", "ronda-1", "manta-1"] }),
  agent("broken", "Broken", { error: "agent.md has no description" }),
];

const read = <T,>(data: T | null, over: Partial<AgentsRead<T>> = {}): AgentsRead<T> => ({ data, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()), ...over });

const needs = (changes: AgentChange[] = []): NeedsYou => ({ questions: [], changes, reviews: [], count: changes.length });
const task = (agentSlug: string, status: "in-progress" | "paused-by-you" = "in-progress") => ({ agentSlug, status }) as FleetTasks["running"][number];
const tasks = (running: FleetTasks["running"] = []): FleetTasks => ({ asOf: 1, running, ended: [], cap: 10, full: false });

const proposal = (over: Partial<AgentChange> = {}): AgentChange =>
  changeRecord({ id: "c_dev", state: "pending", needsClick: true, slug: "dev", agentName: "Dev", summary: "update Dev's instructions (run targeted tests while iterating)", trial: { id: "tr_1", verdicts: [{ case: "a", pass: true, quote: "", note: "" }, { case: "b", pass: true, quote: "", note: "" }] }, ...over });

describe("Team", () => {
  let h: Harness | null = null;

  beforeEach(() => {
    installDialogPolyfill();
    resetStore();
    resetPackageAgentsForTest();
    opens.typeIn.mockReset().mockResolvedValue(undefined);
    opens.manta.mockReset().mockResolvedValue({ tmuxSession: "manta-agents", windowIndex: 1 });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const open = async ({ changes = [] as AgentChange[], running = [] as FleetTasks["running"], overrides = {} as Record<string, unknown>, absent = [] as string[], onOpenAgent = vi.fn() } = {}) => {
    installMockApi(
      {
        agentsList: () => Promise.resolve(AGENTS),
        agentsProjects: () => Promise.resolve([{ slug: "envie-1", name: "Envie" }, { slug: "ronda-1", name: "Ronda" }, { slug: "manta-1", name: "MantaUI" }]),
        opencodeModels: () => Promise.resolve([]),
        ...overrides,
      },
      { absent },
    );
    h = mount(<TeamPage needs={read(needs(changes))} tasks={read(tasks(running))} onOpenAgent={onOpenAgent} />);
    await h.flush();
    await h.flush();
    return onOpenAgent;
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const row = (slug: string) => q(`[data-testid="wm-team-row"][data-slug="${slug}"]`)!;
  const press = (b: HTMLElement) => act(async () => void b.click());
  const button = (scope: ParentNode, name: RegExp) => [...scope.querySelectorAll<HTMLElement>("button")].find((b) => name.test(b.textContent ?? "") || name.test(b.getAttribute("aria-label") ?? ""))!;

  describe("the list", () => {
    it("Manta first, the Architect second, then the others in the box's order; an agent that can't be used has no row", async () => {
      await open();
      expect(qa('[data-testid="wm-team-row"]').map((r) => r.getAttribute("data-slug"))).toEqual(["manta", "architect", "dev", "tech-lead"]);
    });

    it("says where each works (all, a few by name, many by count), its model and what it is running now", async () => {
      await open({ running: [task("dev"), task("dev"), task("dev"), task("dev", "paused-by-you"), task("tech-lead")] });
      expect(row("manta").children[1].textContent).toBe("All projects");
      expect(row("architect").children[1].textContent).toBe("All projects");
      expect(row("tech-lead").children[1].textContent).toBe("Envie, Ronda, MantaUI");
      expect(row("dev").children[1].textContent).toBe("6 projects");
      expect(row("dev").children[2].textContent).toBe("claude-sonnet-5-5");
      expect(row("dev").children[3].textContent).toBe("3 running"); // a paused task is not running
      expect(row("tech-lead").children[3].textContent).toBe("1 running");
      expect(row("architect").children[3].textContent).toBe("");
    });

    it("names each model the way the model picker does (the catalog's name), and falls back to the id for one it doesn't list", async () => {
      await open({ overrides: { opencodeModels: () => Promise.resolve([{ providerID: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5" }]) } });
      refreshModelCatalog();
      await act(async () => {
        await h!.flush();
      });
      await h!.flush();
      expect(row("dev").children[2].textContent).toBe("Sonnet 5.5");
      expect(row("tech-lead").children[2].textContent).toBe("claude-opus-5-5");
    });

    it("has no subheader under the title (round 6 removed it)", async () => {
      await open();
      expect(q("h1")!.textContent).toBe("Team");
      expect(q(".wm-lede")).toBeNull();
      expect(h!.container.textContent).not.toContain("Manta leads");
    });

    it("an agent's name opens its page; Manta's opens Manta's conversation", async () => {
      const onOpenAgent = await open();
      await press(button(row("dev"), /^Dev/));
      expect(onOpenAgent).toHaveBeenCalledWith("dev");
      await press(button(row("manta"), /^Manta/));
      expect(opens.manta).toHaveBeenCalledWith("manta");
    });
  });

  describe("A7.1 Update", () => {
    it("every agent but Manta has Update, and it types 'Update <slug> to ' into Manta's conversation", async () => {
      await open();
      expect(qa('[data-testid="wm-team-row"]').filter((r) => button(r, /^Update/)).map((r) => r.getAttribute("data-slug"))).toEqual(["architect", "dev", "tech-lead"]);
      await press(button(row("tech-lead"), /^Update/));
      expect(opens.typeIn).toHaveBeenCalledTimes(1);
      expect(opens.typeIn).toHaveBeenCalledWith("manta", "Update tech-lead to ");
    });

    it("New agent types 'Create an agent that ' the same way", async () => {
      await open();
      await press(button(q(".wm-top")!, /New agent/));
      expect(opens.typeIn).toHaveBeenCalledWith("manta", "Create an agent that ");
    });

    it("when Manta's conversation can't be opened, the person is told and nothing else happens", async () => {
      opens.typeIn.mockRejectedValue(new Error("opencode is not running"));
      await open();
      await press(button(row("dev"), /^Update/));
      expect(useStore.getState().appToasts.map((t) => t.message)).toEqual(["Couldn’t open Manta: opencode is not running."]);
    });

    it("E1: with no way to open Manta's conversation there is no Update and no New agent, not an inert one", async () => {
      await open({ absent: ["agentsOpenChat"] });
      expect(button(h!.container, /^Update/)).toBeUndefined();
      expect(button(h!.container, /New agent/)).toBeUndefined();
      expect(qa('[data-testid="wm-team-row"]')).toHaveLength(4); // the list itself still reads
    });
  });

  describe("Waiting for your click", () => {
    it("lists a proposal with who proposes it, what it does and its trial; Review opens it, with its own card", async () => {
      await open({ changes: [proposal()] });
      expect(q("#wm-team-wait-h")!.textContent).toBe("Waiting for your click");
      const r = q('[data-testid="wm-team-proposal"]')!;
      expect(r.textContent).toContain("Architect proposes:");
      expect(r.textContent).toContain("update Dev's instructions (run targeted tests while iterating)");
      expect(r.textContent).toContain("Trial passed 2 of 2 runs");
      await press(button(r, /^Review/));
      const sheet = q('[data-testid="wm-team-review"]') as HTMLDialogElement;
      expect(sheet.open).toBe(true);
      expect(button(sheet, /^Apply/)).toBeTruthy(); // the change card's own decision buttons
    });

    it("is absent when nothing waits (no heading, no 'nothing waiting' line)", async () => {
      await open({ changes: [] });
      expect(q("#wm-team-wait-h")).toBeNull();
      expect(h!.container.textContent).not.toMatch(/nothing/i);
    });

    it("only a change that waits for a click is listed: an applied one is not", async () => {
      await open({ changes: [proposal({ id: "c_old", state: "applied" })] });
      expect(q("#wm-team-wait-h")).toBeNull();
    });

    it("a box that doesn't answer the Needs-you read leaves the section out and the list in", async () => {
      installMockApi({ agentsList: () => Promise.resolve(AGENTS), agentsProjects: () => Promise.resolve([]) });
      h = mount(<TeamPage needs={read<NeedsYou>(null, { unsupported: true })} tasks={read<FleetTasks>(null, { unsupported: true })} onOpenAgent={() => {}} />);
      await h.flush();
      await h.flush();
      expect(q("#wm-team-wait-h")).toBeNull();
      expect(qa('[data-testid="wm-team-row"]')).toHaveLength(4);
    });
  });
});
