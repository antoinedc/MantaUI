// @vitest-environment jsdom
//
// The sidebar Agents section (agent screens spec §1.1): the Needs you and Fleet rows, one row per agent that opens its PROFILE
// (the direct chat is the profile's Chat button), and New agent, which opens a chat with Manta (no dialog). Every press ends
// visibly: a page opens, a draft opens.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { AgentsSection, type SidebarConversations } from "./AgentsSection";
import type { AgentsView } from "./agents/agentsView";
import { resetPackageAgentsForTest } from "./packageAgents";
import { installMockApi, resetStore, mount, type Harness } from "./testHarness";
import { useStore, type WindowStatusUI } from "./store";
import type { AgentConversation } from "../shared/types";

const DEV = {
  slug: "dev",
  name: "Dev",
  description: "Writes and fixes code",
  isolation: "worktree" as const,
  model: null,
  color: "#5A88FF",
  builtIn: true,
  role: "specialist" as const,
  useWhen: null,
  notFor: null,
  notice: null,
};
const MANTA = {
  ...DEV,
  slug: "manta",
  name: "Manta",
  description: "Leads the chat",
  isolation: "none" as const,
  color: "#7C5CFF",
  role: "lead" as const,
};
const BAD = { ...DEV, slug: "bad", name: "Bad", color: null, builtIn: false, error: "agent.md has no description" };

describe("AgentsSection", () => {
  let h: Harness | null = null;
  const onOpenView = vi.fn<(v: AgentsView) => void>();

  beforeEach(() => {
    resetStore({ drafts: [], projects: [], activeProjectName: null });
    onOpenView.mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function setup(extra: Record<string, unknown> = {}, props: { view?: AgentsView; decisions?: number; questionDot?: boolean; fleetCount?: number } = {}) {
    const { api } = installMockApi({ agentsList: () => Promise.resolve([DEV, BAD]), ...extra });
    resetPackageAgentsForTest();
    h = mount(<AgentsSection view={props.view ?? null} needs={{ decisions: props.decisions ?? 0, questionDot: props.questionDot ?? false }} fleetCount={props.fleetCount ?? 0} onOpenView={onOpenView} />);
    await h.flush();
    await h.flush();
    // Boxed: the mock api is a Proxy that answers `then`, so returning it directly hangs.
    return { api };
  }

  const rows = () => Array.from(h!.container.querySelectorAll<HTMLElement>('[data-testid="agent-row"]'));
  const click = async (el: Element | null | undefined) => {
    expect(el).toBeTruthy();
    await act(async () => {
      el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await h!.flush();
  };
  const nav = (name: string) => h!.container.querySelector<HTMLButtonElement>(`[data-testid="agents-nav-${name}"]`);

  it("renders nothing when the box has no agents (older box / demo)", async () => {
    await setup({ agentsList: () => Promise.resolve(null) });
    expect(h!.container.querySelector('[data-testid="agents-section"]')).toBeNull();
  });

  it("lists agents; an invalid one is marked and carries its error as the tooltip, but still opens (its profile shows the error)", async () => {
    await setup();
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining("Dev"), expect.stringContaining("Bad")]);
    expect(rows()[0].title).toBe("Writes and fixes code");
    expect(rows()[1].title).toContain("agent.md has no description");
    expect(rows()[1].textContent).toContain("invalid");
    await click(rows()[1]);
    expect(onOpenView).toHaveBeenCalledWith({ page: "profile", slug: "bad" });
  });

  it("the valid lead is listed first with a lead tag, whatever the box's order; other rows have none", async () => {
    await setup({ agentsList: () => Promise.resolve([DEV, MANTA, BAD]) });
    expect(rows().map((r) => r.dataset.slug)).toEqual(["manta", "dev", "bad"]);
    expect(rows()[0].textContent).toContain("lead");
    expect(rows()[1].textContent).not.toContain("lead");
  });

  it("the Architect is listed with a via-Manta tag and opens its profile like any other agent", async () => {
    const ARCH = { ...DEV, slug: "architect", name: "Architect", description: "Builds agents", isolation: "none" as const, role: "architect" as const };
    await setup({ agentsList: () => Promise.resolve([DEV, ARCH]) });
    expect(rows().map((r) => r.dataset.slug)).toEqual(["dev", "architect"]);
    expect(rows()[1].textContent).toContain("via Manta");
    await click(rows()[1]);
    expect(onOpenView).toHaveBeenCalledWith({ page: "profile", slug: "architect" });
  });

  it("clicking an agent opens its profile — not its chat", async () => {
    const { api } = await setup({ agentsList: () => Promise.resolve([DEV, MANTA]) });
    await click(rows()[1]);
    expect(onOpenView).toHaveBeenCalledWith({ page: "profile", slug: "dev" });
    await click(rows()[0]);
    expect(onOpenView).toHaveBeenCalledWith({ page: "profile", slug: "manta" });
    expect(api.calls.agentsOpenChat).toBeUndefined();
  });

  it("the row of the open profile is the selected one", async () => {
    await setup({}, { view: { page: "profile", slug: "dev" } });
    expect(rows()[0].getAttribute("aria-current")).toBe("page");
    expect(rows()[1].getAttribute("aria-current")).toBeNull();
  });

  it("a notice shows as a muted hint under its row, not as an error", async () => {
    const legacy = { ...DEV, slug: "manta", name: "Manta", notice: "Rename this folder to enable the Manta lead" };
    await setup({ agentsList: () => Promise.resolve([legacy, DEV]) });
    const hint = h!.container.querySelector('[data-testid="agent-notice"]')!;
    expect(hint.textContent).toBe("Rename this folder to enable the Manta lead");
    expect(hint.className).not.toContain("danger");
    expect(rows()[0].getAttribute("aria-describedby")).toBe(hint.id);
  });

  describe("Needs you and Fleet", () => {
    it("two rows above the agents: Needs you with its red number, then Fleet", async () => {
      await setup({}, { decisions: 3 });
      const section = h!.container.querySelector('[data-testid="agents-section"]')!;
      const order = [...section.querySelectorAll('[data-testid^="agents-nav-"], [data-testid="agent-row"]')].map((e) => e.getAttribute("data-testid"));
      expect(order).toEqual(["agents-nav-needs", "agents-nav-fleet", "agent-row", "agent-row"]);
      expect(nav("needs")?.textContent).toContain("Needs you");
      expect(nav("needs")?.querySelector('[data-testid="agents-needs-badge"]')?.textContent).toBe("3");
      expect(nav("needs")?.getAttribute("aria-label")).toBe("Needs you, 3 decisions waiting");
    });

    it("no number and no dot at zero", async () => {
      await setup({}, { decisions: 0 });
      expect(nav("needs")?.querySelector('[data-testid="agents-needs-badge"], [data-testid="agents-needs-dot"]')).toBeNull();
      expect(nav("needs")?.getAttribute("aria-label")).toBe("Needs you");
    });

    it("only optional questions: a small blue dot, never a number; a decision beats the dot", async () => {
      await setup({}, { questionDot: true });
      expect(nav("needs")?.querySelector('[data-testid="agents-needs-dot"]')).toBeTruthy();
      expect(nav("needs")?.querySelector('[data-testid="agents-needs-badge"]')).toBeNull();
      h!.unmount();
      await setup({}, { decisions: 1, questionDot: true });
      expect(nav("needs")?.querySelector('[data-testid="agents-needs-dot"]')).toBeNull();
      expect(nav("needs")?.querySelector('[data-testid="agents-needs-badge"]')?.textContent).toBe("1");
    });

    it("Fleet carries the number in progress, and nothing at zero", async () => {
      await setup({}, { fleetCount: 2 });
      expect(nav("fleet")?.querySelector('[data-testid="agents-fleet-count"]')?.textContent).toBe("2");
      expect(nav("fleet")?.getAttribute("aria-label")).toBe("Fleet, 2 in progress");
      h!.unmount();
      await setup({}, { fleetCount: 0 });
      expect(nav("fleet")?.querySelector('[data-testid="agents-fleet-count"]')).toBeNull();
      expect(nav("fleet")?.getAttribute("aria-label")).toBe("Fleet");
    });

    it("Needs you opens the Needs you page; Fleet opens the Fleet page", async () => {
      await setup({}, { decisions: 1 });
      await click(nav("needs"));
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "needs" });
      await click(nav("fleet"));
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "fleet" });
    });

    it("the open page's row is selected", async () => {
      await setup({}, { view: { page: "fleet" } });
      expect(nav("fleet")?.getAttribute("aria-current")).toBe("page");
      expect(nav("needs")?.getAttribute("aria-current")).toBeNull();
      h!.unmount();
      await setup({}, { view: { page: "needs" } });
      expect(nav("needs")?.getAttribute("aria-current")).toBe("page");
      expect(nav("fleet")?.getAttribute("aria-current")).toBeNull();
    });
  });

  describe("New agent", () => {
    it("is a button that opens a chat with Manta, 'Create an agent that ' typed, in the active project — and no dialog", async () => {
      resetStore({ drafts: [], projects: [{ tmuxSession: "manta", defaultCwd: "/work/manta", windows: [] } as never], activeProjectName: "manta" });
      await setup();
      const button = [...h!.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "New agent");
      expect(h!.container.textContent).toContain("opens a chat with Manta to describe it");
      await click(button);
      const draft = useStore.getState().drafts.at(-1)!;
      expect(draft.input).toBe("Create an agent that ");
      expect(draft.mode).toEqual({ projectName: "manta" });
      expect(h!.container.querySelector("dialog")).toBeNull();
    });
  });

  describe("the agents' conversations (docs/screens/agents/conversations-combined-v2.html)", () => {
    const ARCH = { ...DEV, slug: "architect", name: "Architect", role: "architect" as const };
    const conv = (id: string, slug: string, title: string, projects: Array<{ slug: string; name: string }> | null = [], over: Partial<AgentConversation> = {}): AgentConversation => ({ id, slug, title, createdAt: 1_000, updatedAt: 2_000, parts: 1, earlierIds: [], projects, ...over });
    const statuses: Record<string, Partial<WindowStatusUI>> = {};
    const onOpen = vi.fn<(slug: string, sessionId: string | null) => void>();
    const onNew = vi.fn<(slug: string) => void>();
    let list: AgentConversation[] | null = [];
    let selectedId: string | null = null;

    beforeEach(() => {
      for (const k of Object.keys(statuses)) delete statuses[k];
      onOpen.mockClear();
      onNew.mockClear();
      selectedId = null;
      list = [
        conv("m1", "manta", "Rethinking agent conversations", [{ slug: "mantaui", name: "MantaUI" }]),
        conv("m2", "manta", "LLM orchestration layer", []),
        conv("m3", "manta", "Fix CI cache misses", [{ slug: "ronda", name: "Ronda" }, { slug: "mantaui", name: "MantaUI" }]),
        conv("m4", "manta", "Release notes", [{ slug: "mantaui", name: "MantaUI" }]),
        conv("m5", "manta", "Bookface source", []),
        conv("d1", "dev", "Fix the flaky upload test", [{ slug: "ronda", name: "Ronda" }]),
      ];
    });

    async function setupConv() {
      installMockApi({ agentsList: () => Promise.resolve([DEV, MANTA, ARCH, BAD]) });
      resetPackageAgentsForTest();
      const conversations: SidebarConversations = {
        list,
        statusOf: (id) => (statuses[id] ? ({ running: false, attention: false, subagents: 0, ...statuses[id] } as WindowStatusUI) : undefined),
        selectedId,
        busySlug: null,
        onOpen,
        onNew,
      };
      h = mount(<AgentsSection view={null} needs={{ decisions: 0, questionDot: false }} fleetCount={0} onOpenView={onOpenView} conversations={conversations} />);
      await h.flush();
      await h.flush();
    }
    const block = (slug: string) => h!.container.querySelector<HTMLElement>(`[data-testid="agent-block"][data-slug="${slug}"]`)!;
    const chevron = (slug: string) => block(slug).querySelector<HTMLButtonElement>('[data-testid="agent-chevron"]')!;
    const kids = (slug: string) => [...block(slug).querySelectorAll<HTMLElement>('[data-testid="conversation-row"]')];
    const click2 = async (el: Element | null | undefined) => {
      expect(el).toBeTruthy();
      await act(async () => el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
      await h!.flush();
    };

    it("each agent appears ONCE (no separate Team block); the Architect and an invalid agent keep their plain profile row", async () => {
      await setupConv();
      expect(h!.container.querySelectorAll('[data-testid="agent-row"]')).toHaveLength(4);
      expect([...h!.container.querySelectorAll('[data-testid="agent-block"]')].map((b) => b.getAttribute("data-slug"))).toEqual(["manta", "dev"]);
      await click2(h!.container.querySelector('[data-testid="agent-row"][data-slug="architect"]'));
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "profile", slug: "architect" });
      await click2(h!.container.querySelector('[data-testid="agent-row"][data-slug="bad"]'));
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "profile", slug: "bad" });
      expect(onOpen).not.toHaveBeenCalled();
    });

    it("the chevron lists the agent's THREE newest conversations, newest first, with the project label where the age was ('Ronda +1' for tasks in two projects, nothing when it only talked)", async () => {
      await setupConv();
      expect(chevron("manta").getAttribute("aria-expanded")).toBe("false");
      expect(kids("manta")).toHaveLength(0);
      await click2(chevron("manta"));
      expect(chevron("manta").getAttribute("aria-expanded")).toBe("true");
      expect(kids("manta").map((k) => k.textContent)).toEqual(["Rethinking agent conversationsMantaUI", "LLM orchestration layer", "Fix CI cache missesRonda +1"]);
      expect(kids("manta")[2].querySelector('[role="treeitem"]')!.getAttribute("title")).toContain("Tasks started here ran in Ronda, MantaUI");
      expect(kids("manta")[1].querySelector('[data-testid="conversation-project"]')).toBeNull();
      expect(onOpen).not.toHaveBeenCalled(); // the chevron only discloses
    });

    const toggle = (slug: string) => block(slug).querySelector<HTMLButtonElement>('[data-testid="agent-conversations-toggle"]');
    const rowOrder = (slug: string) => [...block(slug).querySelectorAll<HTMLElement>('[data-testid="conversation-row"], [data-testid="agent-conversations-toggle"], [data-testid="agent-new-conversation"]')].map((e) => e.getAttribute("data-testid") === "conversation-row" ? e.getAttribute("data-id") : e.getAttribute("data-testid"));

    it("'All 5 conversations' appears only past three; 'New conversation' starts one", async () => {
      await setupConv();
      await click2(chevron("manta"));
      expect(toggle("manta")!.textContent).toBe("All 5 conversations");
      expect(rowOrder("manta")).toEqual(["m1", "m2", "m3", "agent-conversations-toggle", "agent-new-conversation"]);
      await click2(block("manta").querySelector('[data-testid="agent-new-conversation"]'));
      expect(onNew).toHaveBeenCalledWith("manta");
      await click2(chevron("dev"));
      expect(toggle("dev")).toBeNull();
    });

    it("'All 5 conversations' expands every conversation inline (newest first) and becomes 'Show less'; it does not open the profile", async () => {
      await setupConv();
      await click2(chevron("manta"));
      await click2(toggle("manta"));
      expect(rowOrder("manta")).toEqual(["m1", "m2", "m3", "m4", "m5", "agent-conversations-toggle", "agent-new-conversation"]);
      expect(toggle("manta")!.textContent).toBe("Show less");
      expect(onOpenView).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
      // another agent is untouched
      await click2(chevron("dev"));
      expect(rowOrder("dev")).toEqual(["d1", "agent-new-conversation"]);
    });

    it("'Show less' goes back to the three newest, with 'New conversation' still last", async () => {
      await setupConv();
      await click2(chevron("manta"));
      await click2(toggle("manta"));
      await click2(toggle("manta"));
      expect(rowOrder("manta")).toEqual(["m1", "m2", "m3", "agent-conversations-toggle", "agent-new-conversation"]);
      expect(toggle("manta")!.textContent).toBe("All 5 conversations");
    });

    it("the toggle is a native button whose aria-expanded follows the state and whose aria-controls names the agent's conversation list", async () => {
      await setupConv();
      await click2(chevron("manta"));
      const t = toggle("manta")!;
      expect(t.tagName).toBe("BUTTON");
      expect(t.getAttribute("aria-expanded")).toBe("false");
      const group = block("manta").querySelector('[role="group"]')!;
      expect(group.id).toBeTruthy();
      expect(t.getAttribute("aria-controls")).toBe(group.id);
      await click2(t);
      expect(toggle("manta")!.getAttribute("aria-expanded")).toBe("true");
      expect(toggle("manta")!.getAttribute("aria-controls")).toBe(group.id);
      // the other action is not a disclosure
      expect(block("manta").querySelector('[data-testid="agent-new-conversation"]')!.hasAttribute("aria-expanded")).toBe(false);
    });

    it("an expanded agent stays expanded when its chevron is closed and reopened", async () => {
      await setupConv();
      await click2(chevron("manta"));
      await click2(toggle("manta"));
      await click2(chevron("manta"));
      expect(kids("manta")).toHaveLength(0);
      await click2(chevron("manta"));
      expect(kids("manta")).toHaveLength(5);
      expect(toggle("manta")!.textContent).toBe("Show less");
    });

    it("the agent's row opens its NEWEST conversation (an agent with none: the box makes a first one)", async () => {
      list = [conv("d1", "dev", "Newest"), conv("d0", "dev", "Older")];
      await setupConv();
      await click2(block("dev").querySelector('[data-testid="agent-row"]'));
      expect(onOpen).toHaveBeenLastCalledWith("dev", "d1");
      await click2(block("manta").querySelector('[data-testid="agent-row"]'));
      expect(onOpen).toHaveBeenLastCalledWith("manta", null);
    });

    it("a conversation row opens that conversation (click and Enter)", async () => {
      await setupConv();
      await click2(chevron("dev"));
      await click2(kids("dev")[0].querySelector('[role="treeitem"]'));
      expect(onOpen).toHaveBeenLastCalledWith("dev", "d1");
      onOpen.mockClear();
      await act(async () => kids("dev")[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
      expect(onOpen).toHaveBeenCalledWith("dev", "d1");
    });

    it("closed, an agent carries ONE roll-up dot: the most urgent of its conversations (asking, then working, then done)", async () => {
      statuses.m2 = { running: true };
      statuses.m4 = { attention: true, attentionKind: "question" };
      statuses.d1 = { attention: true, attentionKind: "idle" };
      await setupConv();
      const rollup = (slug: string) => block(slug).querySelector('[data-testid="agent-rollup"]')?.getAttribute("data-state");
      expect(rollup("manta")).toBe("asking");
      expect(rollup("dev")).toBe("done");
      h!.unmount();
      delete statuses.m4;
      statuses.d1 = {};
      await setupConv();
      expect(rollup("manta")).toBe("working");
      expect(rollup("dev")).toBe("idle");
      await click2(chevron("manta"));
      expect(block("manta").querySelector('[data-testid="agent-rollup"]')).toBeNull(); // open: the conversations show their own dots
    });

    it("the conversation whose window is showing is selected, and its agent opens by itself", async () => {
      selectedId = "d1";
      await setupConv();
      expect(chevron("dev").getAttribute("aria-expanded")).toBe("true");
      expect(kids("dev")[0].querySelector('[role="treeitem"]')!.getAttribute("aria-selected")).toBe("true");
      expect(chevron("manta").getAttribute("aria-expanded")).toBe("false");
    });

    it("the Conversations row sits under Fleet, opens the page and carries no number", async () => {
      await setupConv();
      const row = nav("conversations")!;
      expect(row.textContent).toBe("Conversations");
      expect(row.querySelector('[data-testid="agents-fleet-count"], [data-testid="agents-needs-badge"]')).toBeNull();
      await click2(row);
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "conversations" });
    });

    it("without conversation data the agent rows open the profile, and there is no Conversations row (an older box)", async () => {
      await setup();
      expect(nav("conversations")).toBeNull();
      await click(rows()[0]);
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "profile", slug: "dev" });
    });
  });
});
