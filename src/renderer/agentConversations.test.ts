// Pure logic of the agents' conversations (docs/screens/agents/conversations-combined-v2-decisions.md): the derived project label, titles,
// which three show under an agent, the roll-up dot, the Ongoing / All views, and whose conversation a window is.

import { describe, expect, it } from "vitest";
import type { AgentConversation } from "../shared/types";
import {
  agentOfHome,
  conversationOfSession,
  conversationProject,
  conversationState,
  conversationTitle,
  conversationsOf,
  countByAgent,
  isOngoing,
  pageRows,
  projectColumn,
  rollUp,
  sidebarConversations,
  type ConversationState,
} from "./agentConversations";
import type { WindowStatusUI } from "./store";

const c = (id: string, slug = "dev", over: Partial<AgentConversation> = {}): AgentConversation => ({ id, slug, title: `T ${id}`, createdAt: 0, updatedAt: 1, parts: 1, earlierIds: [], projects: [], ...over });
const status = (over: Partial<WindowStatusUI>): WindowStatusUI => ({ running: false, attention: false, subagents: 0, ...over }) as WindowStatusUI;

describe("the project label (derived from the tasks a conversation started)", () => {
  it("one project: its name, the tooltip says where the tasks ran", () => {
    expect(conversationProject([{ name: "Ronda" }])).toEqual({ label: "Ronda", title: "Tasks started here ran in Ronda" });
  });
  it("several: the newest task's project and +N, the tooltip names them all", () => {
    expect(conversationProject([{ name: "Ronda" }, { name: "MantaUI" }])).toEqual({ label: "Ronda +1", title: "Tasks started here ran in Ronda, MantaUI" });
    expect(conversationProject([{ name: "A" }, { name: "B" }, { name: "C" }]).label).toBe("A +2");
  });
  it("a conversation that only talked has no label; the page and profile column says 'No project'", () => {
    expect(conversationProject([])).toEqual({ label: "", title: "No task started here: no project" });
    expect(projectColumn([])).toEqual({ text: "No project", muted: true, title: "No task started here: no project" });
    expect(projectColumn([{ name: "Ronda" }, { name: "X" }])).toMatchObject({ text: "Ronda +1", muted: false });
  });
  it("tasks the box couldn't read are not 'no project': no label, an explaining tooltip and a dash in the column", () => {
    expect(conversationProject(null).label).toBe("");
    expect(conversationProject(null).title).toMatch(/Couldn't read/);
    expect(projectColumn(null)).toMatchObject({ text: "—", muted: true });
  });
});

describe("conversationTitle", () => {
  it("OpenCode's own title when it has one", () => {
    expect(conversationTitle({ title: "Fix the flaky upload test", createdAt: 0, updatedAt: 9_000_000 }, "Dev")).toBe("Fix the flaky upload test");
  });
  it("a fresh untitled conversation is 'New conversation'; the agent's own name or a default placeholder is no title", () => {
    expect(conversationTitle({ title: "", createdAt: 1000, updatedAt: 1000 }, "Dev")).toBe("New conversation");
    expect(conversationTitle({ title: "dev", createdAt: 1000, updatedAt: 1000 }, "Dev")).toBe("New conversation");
    expect(conversationTitle({ title: "New session - 2026-12-01", createdAt: 1000, updatedAt: 1000 }, "Dev")).toBe("New conversation");
  });
  it("an older conversation that never got a title is dated, not all called 'Dev'", () => {
    const created = Date.UTC(2026, 10, 27, 12);
    expect(conversationTitle({ title: "Dev", createdAt: created, updatedAt: created + 3_600_000 }, "Dev")).toBe("Conversation · 27 Nov");
  });
});

describe("lists", () => {
  it("one agent's conversations keep the box's order (newest first)", () => {
    expect(conversationsOf([c("a", "dev"), c("b", "manta"), c("c", "dev")], "dev").map((x) => x.id)).toEqual(["a", "c"]);
    expect(conversationsOf(null, "dev")).toEqual([]);
  });
  it("the sidebar shows the three newest; the rest are counted for 'All N conversations'", () => {
    const five = ["1", "2", "3", "4", "5"].map((i) => c(i));
    expect(sidebarConversations(five)).toEqual({ shown: five.slice(0, 3), more: 2 });
    expect(sidebarConversations(five.slice(0, 3)).more).toBe(0);
    expect(sidebarConversations([]).shown).toEqual([]);
  });

  it("expanded, the sidebar shows every conversation in order, and still reports how many the collapsed list hides", () => {
    const five = ["1", "2", "3", "4", "5"].map((i) => c(i));
    expect(sidebarConversations(five, true)).toEqual({ shown: five, more: 2 });
    expect(sidebarConversations(five.slice(0, 3), true)).toEqual({ shown: five.slice(0, 3), more: 0 });
  });
  it("a session belongs to the conversation it is the live end OR an earlier part of (a handed-off conversation is one entry)", () => {
    const list = [c("new", "manta", { earlierIds: ["old1", "old2"], parts: 3 }), c("other")];
    expect(conversationOfSession(list, "new")?.id).toBe("new");
    expect(conversationOfSession(list, "old2")?.id).toBe("new");
    expect(conversationOfSession(list, "zzz")).toBeNull();
    expect(conversationOfSession(list, null)).toBeNull();
  });
});

describe("states and the roll-up dot", () => {
  it("working, asking you, done and not yet opened, idle — the three sidebar dots", () => {
    expect(conversationState(status({ running: true }))).toBe("working");
    expect(conversationState(status({ attention: true, attentionKind: "question" }))).toBe("asking");
    expect(conversationState(status({ attention: true, attentionKind: "permission" }))).toBe("asking");
    expect(conversationState(status({ attention: true, attentionKind: "idle" }))).toBe("done");
    expect(conversationState(status({}))).toBe("idle");
    expect(conversationState(undefined)).toBe("idle");
  });
  it("an agent's one dot is the most urgent of its conversations: asking, then working, then done, else idle", () => {
    expect(rollUp(["idle", "done", "working", "asking"])).toBe("asking");
    expect(rollUp(["idle", "done", "working"])).toBe("working");
    expect(rollUp(["idle", "done"])).toBe("done");
    expect(rollUp(["idle", "idle"])).toBe("idle");
    expect(rollUp([])).toBe("idle");
  });
  it("ongoing = anything but idle", () => {
    expect((["asking", "working", "done", "idle"] as ConversationState[]).map(isOngoing)).toEqual([true, true, true, false]);
  });
});

describe("the Conversations page rows", () => {
  const all = [c("1", "dev"), c("2", "manta"), c("3", "dev"), c("4", "seo"), c("5", "manta")];
  const states: Record<string, ConversationState> = { "1": "idle", "2": "working", "3": "asking", "4": "done", "5": "idle" };
  const stateOf = (x: { id: string }) => states[x.id];
  it("Ongoing (the default view) keeps working, asking and done-unopened ones, the most urgent first", () => {
    expect(pageRows(all, stateOf, "ongoing", null).map((r) => r.conversation.id)).toEqual(["3", "2", "4"]);
  });
  it("All keeps everything: the most urgent first, then the box's order (newest first)", () => {
    expect(pageRows(all, stateOf, "all", null).map((r) => r.conversation.id)).toEqual(["3", "2", "4", "1", "5"]);
  });
  it("an agent filter narrows either view", () => {
    expect(pageRows(all, stateOf, "all", "manta").map((r) => r.conversation.id)).toEqual(["2", "5"]);
    expect(pageRows(all, stateOf, "ongoing", "manta").map((r) => r.conversation.id)).toEqual(["2"]);
    expect(pageRows(all, stateOf, "ongoing", "seo").map((r) => r.state)).toEqual(["done"]);
  });
  it("nothing ongoing is an empty list (the page says so and offers All)", () => {
    expect(pageRows(all, () => "idle", "ongoing", null)).toEqual([]);
  });
  it("counts per agent for the filter chips", () => {
    expect(countByAgent(pageRows(all, stateOf, "all", null))).toEqual({ dev: 2, manta: 2, seo: 1 });
  });
});

describe("agentOfHome: whose conversation a window is, from where it runs", () => {
  const agents = [{ slug: "dev", name: "Dev" }, { slug: "manta", name: "" }];
  it("a window in an agent's home folder is that agent's conversation", () => {
    expect(agentOfHome("/home/u/.manta/agents/dev/home", agents)).toEqual({ slug: "dev", name: "Dev" });
    expect(agentOfHome("/home/u/.manta/agents/manta/home/", agents)).toEqual({ slug: "manta", name: "manta" });
  });
  it("any other folder, a subfolder of the home, an unknown agent or nothing is nobody's", () => {
    expect(agentOfHome("/worktrees/dev-task", agents)).toBeNull();
    expect(agentOfHome("/home/u/.manta/agents/dev/home/sub", agents)).toBeNull();
    expect(agentOfHome("/home/u/.manta/agents/ghost/home", agents)).toBeNull();
    expect(agentOfHome(null, agents)).toBeNull();
    expect(agentOfHome("/home/u/.manta/agents/dev/home", null)).toBeNull();
  });
});
