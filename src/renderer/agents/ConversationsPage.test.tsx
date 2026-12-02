// @vitest-environment jsdom
//
// The Conversations page and the profile's Conversations tab (docs/screens/agents/conversations-combined-v2.html): every conversation
// in one aligned table, opening on "Ongoing" (working, asking you, done and not yet opened), "All" the other view; the workspace in its
// own column as the project's display name ("No project" when no task started there); every press opens a window or says why not.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { AgentConversation, AgentInfo } from "../../shared/types";
import { resetPackageAgentsForTest } from "../packageAgents";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { useStore } from "../store";
import { AgentConversationsTab } from "./AgentConversationsTab";
import { ConversationsPage } from "./ConversationsPage";

vi.mock("./useOpenTask", () => ({ openChatWindow: vi.fn(async () => {}) }));
import { openChatWindow } from "./useOpenTask";

const agent = (slug: string, name: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  slug,
  name,
  description: `${name} agent`,
  isolation: "none",
  model: null,
  color: "#336699",
  builtIn: false,
  role: "specialist",
  useWhen: null,
  notFor: null,
  notice: null,
  ...over,
});
const AGENTS = [agent("manta", "Manta", { role: "lead" }), agent("dev", "Dev"), agent("architect", "Architect", { role: "architect" })];
const conv = (id: string, slug: string, title: string, projects: Array<{ slug: string; name: string }> | null, over: Partial<AgentConversation> = {}): AgentConversation => ({
  id,
  slug,
  title,
  createdAt: 1_000,
  updatedAt: Date.now() - 2 * 3_600_000,
  parts: 1,
  earlierIds: [],
  projects,
  ...over,
});
const LIST = [
  conv("ses_m1", "manta", "Rethinking agent conversations", [{ slug: "mantaui", name: "MantaUI" }], { line: "I asked Product Designer for a v2." }),
  conv("ses_d1", "dev", "Fix the flaky upload test", [{ slug: "ronda", name: "Ronda" }, { slug: "mantaui", name: "MantaUI" }]),
  conv("ses_d2", "dev", "Explain the session graph", []),
  conv("ses_m2", "manta", "LLM orchestration layer", [], { parts: 2, earlierIds: ["ses_m0"] }),
];
const payload = (over: Record<string, unknown>) => ({ running: false, busy: false, startedAt: null, attention: null, attentionBelow: null, subagents: 0, stopped: false, ...over });

describe("the Conversations page", () => {
  let h: Harness | null = null;
  let api: MockApi;
  beforeEach(() => {
    resetStore();
    resetPackageAgentsForTest();
    vi.mocked(openChatWindow).mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    document.body.innerHTML = "";
  });

  async function open(over: Record<string, unknown> = {}, statuses: Record<string, unknown> = { ses_m1: payload({ running: true }), ses_d1: payload({ attention: "question" }) }) {
    ({ api } = installMockApi({ agentsList: () => Promise.resolve(AGENTS), agentsConversations: () => Promise.resolve({ conversations: LIST }), ...over }));
    resetStore({ windowStatusBySession: statuses } as never);
    h = mount(<ConversationsPage />);
    await h.flush();
    await h.flush();
  }
  const rows = () => [...h!.container.querySelectorAll<HTMLElement>('[data-testid="conversation-row"]')];
  const ids = () => rows().map((r) => r.getAttribute("data-id"));
  const press = async (el: Element | null | undefined) => {
    expect(el).toBeTruthy();
    await act(async () => (el as HTMLElement).click());
    await h!.flush();
    await h!.flush();
  };
  const menuItem = (name: string) => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((b) => (b.textContent ?? "").trim().endsWith(name));
  const byText = (text: string) => [...document.body.querySelectorAll<HTMLElement>("button, [role=menuitem]")].find((b) => (b.textContent ?? "").trim().startsWith(text));
  /** A filter chip: the agent badge's initial comes first in its text. */
  const chip = (text: string) => [...h!.container.querySelectorAll<HTMLElement>('[aria-label="Filter by agent"] button')].find((b) => (b.textContent ?? "").trim().endsWith(text));

  it("opens on Ongoing: only what is working or asking you, the most urgent first; the counts are on the switch", async () => {
    await open();
    expect(ids()).toEqual(["ses_d1", "ses_m1"]); // asking, then working
    expect(byText("Ongoing · 2")?.getAttribute("aria-pressed")).toBe("true");
    expect(byText("All · 4")?.getAttribute("aria-pressed")).toBe("false");
    expect(rows().map((r) => r.getAttribute("data-state"))).toEqual(["asking", "working"]);
  });

  it("All lists everything", async () => {
    await open();
    await press(byText("All · 4"));
    expect(ids()).toEqual(["ses_d1", "ses_m1", "ses_d2", "ses_m2"]);
  });

  it("the workspace is its own column with the project's display name: 'Ronda +1' for tasks in two projects, 'No project' for none", async () => {
    await open();
    await press(byText("All · 4"));
    const cells = rows().map((r) => r.querySelectorAll("td")[2].textContent);
    expect(cells).toEqual(["Ronda +1", "MantaUI", "No project", "No project"]);
    expect(h!.container.querySelectorAll("thead th")[2].textContent).toBe("Workspace");
    expect(rows()[0].querySelectorAll("td")[2].getAttribute("title")).toBe("Tasks started here ran in Ronda, MantaUI");
  });

  it("each row names its agent, the status in words, the title with its last line, and a handed-off conversation says it continued", async () => {
    await open();
    await press(byText("All · 4"));
    const m1 = rows().find((r) => r.getAttribute("data-id") === "ses_m1")!;
    expect(m1.textContent).toContain("Manta");
    expect(m1.textContent).toContain("Working");
    expect(m1.textContent).toContain("Rethinking agent conversations");
    expect(m1.textContent).toContain("I asked Product Designer for a v2.");
    expect(rows().find((r) => r.getAttribute("data-id") === "ses_m2")!.textContent).toContain("continued");
    expect(api.calls.agentsConversations?.[0]).toEqual([{ lines: true }]);
  });

  it("nothing ongoing says so and offers All", async () => {
    await open({}, {});
    expect(rows()).toHaveLength(0);
    expect(h!.container.querySelector('[data-testid="conversations-empty"]')!.textContent).toContain("Nothing is ongoing");
    await press(byText("Show all 4 conversations"));
    expect(rows()).toHaveLength(4);
  });

  it("an agent filter narrows the list; its chip counts the current view", async () => {
    await open();
    await press(byText("All · 4"));
    await press(chip("Dev · 2"));
    expect(ids()).toEqual(["ses_d1", "ses_d2"]);
    await press(byText("All agents"));
    expect(rows()).toHaveLength(4);
  });

  it("a row opens THAT conversation in its window (the row, and its title button)", async () => {
    await open();
    await press(rows()[1].querySelector("button")); // ses_m1 by its title
    expect(api.calls.agentsOpenChat).toEqual([[{ slug: "manta", sessionId: "ses_m1" }]]);
    expect(openChatWindow).not.toHaveBeenCalled(); // the mock box gave no window
  });

  it("opening: the window the box made is selected; a refusal is said on the page, never swallowed", async () => {
    await open({ agentsOpenChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 4 }) });
    await press(rows()[0]);
    expect(openChatWindow).toHaveBeenCalledWith("manta-agents", 4);
    h!.unmount();
    await open({ agentsOpenChat: () => Promise.reject(new Error("opencode is not running")) });
    await press(rows()[0]);
    expect(h!.container.querySelector('[data-testid="conversations-error"]')!.textContent).toBe("Couldn't open that conversation: opencode is not running");
  });

  it("New conversation asks who to talk to (never the Architect) and starts one with that agent; a refusal is said", async () => {
    await open({ agentsClearChat: () => Promise.resolve({ sessionId: "ses_new", windowIndex: 6 }) });
    await press(byText("New conversation"));
    const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((m) => m.textContent?.trim());
    expect(items.map((t) => t!.slice(1))).toEqual(["Manta", "Dev"]); // the agent badge's initial, then the name
    await press(menuItem("Dev"));
    expect(api.calls.agentsClearChat).toEqual([[{ slug: "dev" }]]);
    expect(openChatWindow).toHaveBeenCalledWith("manta-agents", 6);
    h!.unmount();
    await open({ agentsClearChat: () => Promise.reject(new Error("OpenCode didn't start a chat for this agent")) });
    await press(byText("New conversation"));
    await press(menuItem("Manta"));
    expect(h!.container.querySelector('[data-testid="conversations-error"]')!.textContent).toBe("Couldn't start a conversation with Manta: OpenCode didn't start a chat for this agent");
  });

  it("a deleted conversation leaves the page: its window going away re-reads the list", async () => {
    let list = LIST;
    await open({ agentsConversations: () => Promise.resolve({ conversations: list }) });
    await press(byText("All · 4"));
    expect(ids()).toContain("ses_d2");
    useStore.setState({ projects: [{ tmuxSession: "manta-agents", defaultCwd: "/a", attached: false, windows: [{ index: 2, name: "Dev", active: true, opencodeSessionId: "ses_d2" }] }] } as never);
    await h!.flush();
    list = LIST.filter((c) => c.id !== "ses_d2"); // the box deleted it; the window closes
    await act(async () => useStore.setState({ projects: [{ tmuxSession: "manta-agents", defaultCwd: "/a", attached: false, windows: [] }] } as never));
    await h!.flush();
    await h!.flush();
    expect(ids()).not.toContain("ses_d2");
    expect(rows()).toHaveLength(3);
  });

  it("an older box (no such channel) says to update; a failed first read can be retried", async () => {
    await open({ agentsConversations: () => Promise.reject(new Error("unknown rpc channel: agents:conversations")) });
    expect(h!.container.textContent).toContain("Update the box to list conversations.");
    h!.unmount();
    let calls = 0;
    await open({ agentsConversations: () => (++calls === 1 ? Promise.reject(new Error("box unreachable")) : Promise.resolve({ conversations: LIST })) });
    expect(h!.container.textContent).toContain("Couldn't load the conversations: box unreachable");
    await press(byText("Try again"));
    expect(byText("Ongoing · 2")).toBeTruthy();
  });
});

describe("the profile's Conversations tab", () => {
  let h: Harness | null = null;
  let api: MockApi;
  beforeEach(() => {
    resetStore();
    resetPackageAgentsForTest();
    vi.mocked(openChatWindow).mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  async function open(over: Record<string, unknown> = {}) {
    ({ api } = installMockApi({ agentsConversations: () => Promise.resolve({ conversations: LIST }), ...over }));
    useStore.setState({ windowStatusBySession: {} } as never);
    h = mount(<AgentConversationsTab agent={{ slug: "dev", name: "Dev", color: null }} />);
    await h.flush();
    await h.flush();
  }

  it("lists only this agent's conversations, newest first, with the workspace column and no agent column", async () => {
    await open();
    const rows = [...h!.container.querySelectorAll('[data-testid="conversation-row"]')];
    expect(rows.map((r) => r.getAttribute("data-id"))).toEqual(["ses_d1", "ses_d2"]);
    expect([...h!.container.querySelectorAll("thead th")].map((t) => t.textContent)).toEqual(["Status", "Conversation", "Workspace", "Updated"]);
    expect(rows.map((r) => r.querySelectorAll("td")[2].textContent)).toEqual(["Ronda +1", "No project"]);
  });

  it("a row opens that conversation; a refusal is said in the tab", async () => {
    await open({ agentsOpenChat: () => Promise.reject(new Error("opencode is not running")) });
    await act(async () => h!.container.querySelector<HTMLElement>('[data-testid="conversation-row"]')!.click());
    await h!.flush();
    expect(api.calls.agentsOpenChat).toEqual([[{ slug: "dev", sessionId: "ses_d1" }]]);
    expect(h!.container.querySelector('[data-testid="agent-conversations-error"]')!.textContent).toBe("Couldn't open that conversation: opencode is not running");
  });

  it("a deleted conversation leaves the tab: its window going away re-reads the list", async () => {
    let list = LIST;
    await open({ agentsConversations: () => Promise.resolve({ conversations: list }) });
    expect(h!.container.querySelectorAll('[data-testid="conversation-row"]')).toHaveLength(2);
    useStore.setState({ projects: [{ tmuxSession: "manta-agents", defaultCwd: "/a", attached: false, windows: [{ index: 2, name: "Dev", active: true, opencodeSessionId: "ses_d1" }] }] } as never);
    await h!.flush();
    list = LIST.filter((c) => c.id !== "ses_d1");
    await act(async () => useStore.setState({ projects: [{ tmuxSession: "manta-agents", defaultCwd: "/a", attached: false, windows: [] }] } as never));
    await h!.flush();
    await h!.flush();
    expect([...h!.container.querySelectorAll('[data-testid="conversation-row"]')].map((r) => r.getAttribute("data-id"))).toEqual(["ses_d2"]);
  });

  it("an agent with no conversation yet says how to start one", async () => {
    await open({ agentsConversations: () => Promise.resolve({ conversations: [] }) });
    expect(h!.container.textContent).toContain("No conversations yet. Start one with “New conversation”.");
  });
});
