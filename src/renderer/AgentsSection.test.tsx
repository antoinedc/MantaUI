// @vitest-environment jsdom
//
// The sidebar Agents section (agent screens spec §1.1): the Needs you and Fleet rows, one row per agent that opens its PROFILE
// (the direct chat is the profile's Chat button; a specialist's existing conversations are read there; Manta's are listed under its row), and New agent, which opens a chat with Manta (no dialog). Every press ends
// visibly: a page opens, a draft opens.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, type ComponentProps } from "react";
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

  describe("Manta's conversations under its row; a specialist has none (consolidated work, phase 1)", () => {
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

    async function setupConv(withConversations = true) {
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
      h = mount(<AgentsSection view={null} needs={{ decisions: 0, questionDot: false }} fleetCount={0} onOpenView={onOpenView} conversations={withConversations ? conversations : undefined} />);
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
    const toggle = (slug: string) => block(slug).querySelector<HTMLButtonElement>('[data-testid="agent-conversations-toggle"]');
    const rowOrder = (slug: string) => [...block(slug).querySelectorAll<HTMLElement>('[data-testid="conversation-row"], [data-testid="agent-conversations-toggle"], [data-testid="agent-new-conversation"]')].map((e) => e.getAttribute("data-testid") === "conversation-row" ? e.getAttribute("data-id") : e.getAttribute("data-testid"));

    it("ONLY Manta (the lead) is a disclosure; every specialist, the Architect and an invalid agent keep their plain profile row, with no chevron, list or New conversation", async () => {
      await setupConv();
      expect([...h!.container.querySelectorAll('[data-testid="agent-block"]')].map((b) => b.getAttribute("data-slug"))).toEqual(["manta"]);
      expect(h!.container.querySelectorAll('[data-testid="agent-row"]')).toHaveLength(4);
      for (const slug of ["dev", "architect", "bad"]) {
        const row = h!.container.querySelector<HTMLElement>(`[data-testid="agent-row"][data-slug="${slug}"]`)!;
        expect(row.closest('[data-testid="agent-block"]')).toBeNull();
        await click2(row);
        expect(onOpenView).toHaveBeenLastCalledWith({ page: "profile", slug });
      }
      expect(h!.container.querySelectorAll('[data-testid="agent-chevron"]')).toHaveLength(1);
      expect(h!.container.querySelectorAll('[data-testid="agent-new-conversation"]')).toHaveLength(0); // closed: nothing listed yet
      await click2(chevron("manta"));
      expect(h!.container.querySelectorAll('[data-testid="agent-new-conversation"]')).toHaveLength(1);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it("there is no Conversations row or page entry: the page is gone (its rows were every agent's)", async () => {
      await setupConv();
      expect(nav("conversations")).toBeNull();
    });

    it("the chevron lists Manta's THREE newest conversations, newest first, with the project label where the age was ('Ronda +1' for tasks in two projects, nothing when it only talked)", async () => {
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

    it("'All 5 conversations' appears only past three and expands them inline (then 'Show less'); 'New conversation' starts one for Manta", async () => {
      await setupConv();
      await click2(chevron("manta"));
      expect(toggle("manta")!.textContent).toBe("All 5 conversations");
      expect(rowOrder("manta")).toEqual(["m1", "m2", "m3", "agent-conversations-toggle", "agent-new-conversation"]);
      await click2(toggle("manta"));
      expect(rowOrder("manta")).toEqual(["m1", "m2", "m3", "m4", "m5", "agent-conversations-toggle", "agent-new-conversation"]);
      expect(toggle("manta")!.textContent).toBe("Show less");
      expect(toggle("manta")!.getAttribute("aria-expanded")).toBe("true");
      expect(onOpenView).not.toHaveBeenCalled();
      await click2(toggle("manta"));
      expect(rowOrder("manta")).toEqual(["m1", "m2", "m3", "agent-conversations-toggle", "agent-new-conversation"]);
      await click2(block("manta").querySelector('[data-testid="agent-new-conversation"]'));
      expect(onNew).toHaveBeenCalledWith("manta");
    });

    it("Manta's row opens its NEWEST conversation (none: the box makes a first one); a conversation row opens that conversation (click and Enter)", async () => {
      await setupConv();
      await click2(block("manta").querySelector('[data-testid="agent-row"]'));
      expect(onOpen).toHaveBeenLastCalledWith("manta", "m1");
      list = [];
      h!.unmount();
      await setupConv();
      await click2(block("manta").querySelector('[data-testid="agent-row"]'));
      expect(onOpen).toHaveBeenLastCalledWith("manta", null);
      list = [conv("m1", "manta", "First")];
      h!.unmount();
      await setupConv();
      await click2(chevron("manta"));
      onOpen.mockClear();
      await click2(kids("manta")[0].querySelector('[role="treeitem"]'));
      expect(onOpen).toHaveBeenLastCalledWith("manta", "m1");
      onOpen.mockClear();
      await act(async () => kids("manta")[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
      expect(onOpen).toHaveBeenCalledWith("manta", "m1");
    });

    it("closed, Manta carries ONE roll-up dot: the most urgent of its conversations (asking, then working, then done)", async () => {
      statuses.m2 = { running: true };
      statuses.m4 = { attention: true, attentionKind: "question" };
      await setupConv();
      const rollup = () => block("manta").querySelector('[data-testid="agent-rollup"]')?.getAttribute("data-state");
      expect(rollup()).toBe("asking");
      h!.unmount();
      delete statuses.m4;
      await setupConv();
      expect(rollup()).toBe("working");
      await click2(chevron("manta"));
      expect(block("manta").querySelector('[data-testid="agent-rollup"]')).toBeNull(); // open: the conversations show their own dots
    });

    it("the conversation whose window is showing is selected, and Manta opens by itself; a specialist's conversation window opens nothing here", async () => {
      selectedId = "m2";
      await setupConv();
      expect(chevron("manta").getAttribute("aria-expanded")).toBe("true");
      expect(kids("manta")[1].querySelector('[role="treeitem"]')!.getAttribute("aria-selected")).toBe("true");
      h!.unmount();
      selectedId = "d1";
      await setupConv();
      expect(chevron("manta").getAttribute("aria-expanded")).toBe("false");
      expect(h!.container.querySelectorAll('[data-testid="conversation-row"]')).toHaveLength(0);
    });

    it("without conversation data (an older box) every agent row, Manta's included, opens the profile", async () => {
      await setupConv(false);
      expect(h!.container.querySelectorAll('[data-testid="agent-block"]')).toHaveLength(0);
      await click2(h!.container.querySelector('[data-testid="agent-row"][data-slug="manta"]'));
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "profile", slug: "manta" });
      expect(onOpen).not.toHaveBeenCalled();
    });
  });
  describe("Manta's one conversation (live feedback, phase 3)", () => {
    const onOpenConversation = vi.fn();
    const mantaConversation = (over: Partial<NonNullable<ComponentProps<typeof AgentsSection>["mantaConversation"]>> = {}) => ({
      dot: { variant: "run" as const, title: "Working" },
      selected: false,
      opening: false,
      onOpen: onOpenConversation,
      ...over,
    });
    async function setupManta(mc: ReturnType<typeof mantaConversation> | undefined, withList = true) {
      installMockApi({ agentsList: () => Promise.resolve([MANTA, DEV]) });
      resetPackageAgentsForTest();
      onOpenConversation.mockClear();
      const conversations: SidebarConversations = { list: [], statusOf: () => undefined, selectedId: null, busySlug: null, onOpen: vi.fn(), onNew: vi.fn() };
      h = mount(<AgentsSection view={null} needs={{ decisions: 0, questionDot: false }} fleetCount={0} onOpenView={onOpenView} conversations={withList ? conversations : undefined} mantaConversation={mc} />);
      await h.flush();
      await h.flush();
    }
    const mantaRow = () => h!.container.querySelector<HTMLButtonElement>('[data-testid="agent-row"][data-slug="manta"]')!;

    it("the row opens the conversation (not the profile), wears its dot, and no list, 'All N conversations' or 'New conversation' is drawn", async () => {
      await setupManta(mantaConversation());
      expect(mantaRow().querySelector('[data-testid="session-dot"]')?.getAttribute("data-status")).toBe("run");
      expect(h!.container.querySelector('[data-testid="agent-chevron"]')).toBeNull();
      expect(h!.container.querySelector('[data-testid="agent-new-conversation"]')).toBeNull();
      expect(h!.container.querySelector('[data-testid="agent-conversations-toggle"]')).toBeNull();
      await click(mantaRow());
      expect(onOpenConversation).toHaveBeenCalledTimes(1);
      expect(onOpenView).not.toHaveBeenCalled();
    });

    it("is selected while its conversation is on screen, and ignores presses while its window is being made", async () => {
      await setupManta(mantaConversation({ selected: true }));
      expect(mantaRow().getAttribute("aria-current")).toBe("page");
      h!.unmount();
      await setupManta(mantaConversation({ opening: true }));
      expect(mantaRow().disabled).toBe(true);
    });

    it("the specialists' rows are the plain profile rows they were, with no dot", async () => {
      await setupManta(mantaConversation());
      const dev = h!.container.querySelector<HTMLElement>('[data-testid="agent-row"][data-slug="dev"]')!;
      expect(dev.querySelector('[data-testid="session-dot"]')).toBeNull();
      await click(dev);
      expect(onOpenView).toHaveBeenLastCalledWith({ page: "profile", slug: "dev" });
    });

    it("without the field Manta keeps its disclosure row (chevron, list, New conversation)", async () => {
      await setupManta(undefined);
      expect(h!.container.querySelector('[data-testid="agent-chevron"]')).not.toBeNull();
    });
  });
});
