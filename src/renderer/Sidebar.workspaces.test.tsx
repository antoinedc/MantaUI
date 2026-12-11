// @vitest-environment jsdom
//
// Live feedback, phase 3 (sidebar): a workspace the box sent a `conversation` for is ONE row — its dot and its name — and a press opens that conversation
// (contract C4). Under it only its terminal windows and at most one transient row. A workspace without the field is drawn exactly as before (the legacy blocks in
// Sidebar.test.tsx / Sidebar.tree.test.tsx keep covering that; here a mixed box is checked too). Manta's row opens the one Manta conversation.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRef } from "react";
import { act } from "react";
import { Sidebar, type SidebarHandle } from "./Sidebar";
import { installMockApi, resetStore, mount, type Harness } from "./testHarness";
import { useStore } from "./store";
import { resetPackageAgentsForTest } from "./packageAgents";
import { FOCUS_COMPOSER_EVENT } from "./composerFocus";
import type { Project, SessionMaterializeResult, SessionTreeNode, TmuxWindow } from "../shared/types";

const win = (index: number, name: string, sid: string | null): TmuxWindow => ({ index, name, active: index === 0, paneCurrentPath: "/x", opencodeSessionId: sid });
const node = (over: Partial<SessionTreeNode> & { key: string }): SessionTreeNode => ({
  sessionId: null,
  kind: "window",
  windowIndex: null,
  title: over.key,
  job: null,
  outside: false,
  children: [],
  ...over,
});
const winNode = (w: TmuxWindow, over: Partial<SessionTreeNode> = {}): SessionTreeNode =>
  node({ key: w.opencodeSessionId ?? `window:x:${w.index}`, sessionId: w.opencodeSessionId, windowIndex: w.index, title: w.name, role: w.opencodeSessionId ? "chat" : "terminal", ...over });

type Conv = NonNullable<Project["conversation"]>;
const conv = (over: Partial<Conv> = {}): Conv => ({ sessionId: "ses_env", windowIndex: 0, kind: "project", dot: "idle", ...over });

/** envie: its conversation (window 0), an old chat that became a topic's history (window 1), a terminal (window 2), a job's agent work beneath the conversation. */
const envie = (c: Partial<Conv> | null = {}): Project => {
  const w0 = win(0, "Fix address wrapping in quotes", "ses_env");
  const w1 = win(1, "Old chat about maps", "ses_old");
  const w2 = win(2, "shell", null);
  return {
    tmuxSession: "envie",
    defaultCwd: "~",
    attached: false,
    windows: [w0, w1, w2],
    tree: [
      winNode(w0, { projectChat: true, children: [node({ key: "ses_job", sessionId: "ses_job", kind: "virtual", title: "Dev · wrap addresses", role: "job", live: true })] }),
      winNode(w1, { role: "topicSource" }),
      winNode(w2),
    ],
    ...(c ? { conversation: conv(c) } : {}),
  };
};
/** vcto: a conversation with no window open — it is opened with sessions:materialize. */
const vcto = (c: Partial<Conv> = {}): Project => ({
  tmuxSession: "vcto",
  defaultCwd: "~",
  attached: false,
  windows: [],
  tree: [node({ key: "ses_vcto", sessionId: "ses_vcto", kind: "virtual", title: "vcto chat title", role: "chat", projectChat: true })],
  conversation: conv({ sessionId: "ses_vcto", windowIndex: null, kind: "workspace", ...c }),
});
/** A workspace the box sent no conversation for: drawn as it always was. */
const legacy = (): Project => {
  const w = win(0, "chat one", "ses_l1");
  return { tmuxSession: "newbie", defaultCwd: "~", attached: false, windows: [w], tree: [winNode(w)] };
};

const BASE_PROPS = {
  onOpenSettings: () => {},
  onNewProject: () => {},
  onOpenResumeModal: () => {},
  onOpenRoutines: () => {},
  routinesBadge: { needsYou: 0, unread: 0 },
  agentsView: null,
  needsBadge: { decisions: 0, questionDot: false },
  fleetCount: 0,
  onOpenAgents: () => {},
};

describe("Sidebar — one row per workspace (live feedback, phase 3)", () => {
  let h: Harness | null = null;
  let newSession: ReturnType<typeof vi.fn<(projectName: string) => void>>;
  const ref = createRef<SidebarHandle>();
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const seed = (projects: Project[], over: Parameters<typeof resetStore>[0] = {}) =>
    resetStore({ pinnedWindows: [], appToasts: [], drafts: [], activeDraftId: null, activeProjectName: null, activeWindowByProject: {}, windowStatusBySession: {}, projects, ...over });
  const mountSidebar = async (): Promise<Harness> => {
    h = mount(<Sidebar ref={ref} {...BASE_PROPS} onNewSessionInProject={newSession} />);
    await h.flush();
    return h;
  };
  const wsRows = () => Array.from(h!.container.querySelectorAll<HTMLElement>('[data-testid="workspace-row"]'));
  const wsRow = (name: string) => {
    const r = wsRows().find((x) => x.dataset.workspace === name);
    expect(r, `a workspace row for ${name}`).toBeTruthy();
    return r!;
  };
  const wsButton = (name: string) => wsRow(name).querySelector("button[data-nav-row]") as HTMLButtonElement;
  const treeItems = () => Array.from(h!.container.querySelectorAll<HTMLElement>('[role="treeitem"]'));
  const toasts = () => useStore.getState().appToasts.map((t) => String(t.message));
  const press = (key: string, init: { metaKey?: boolean } = {}) => {
    const tree = h!.container.querySelector('[role="tree"]') as HTMLElement;
    act(() => void tree.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init })));
  };

  beforeEach(() => {
    localStorage.clear();
    newSession = vi.fn<(projectName: string) => void>();
    installMockApi({ apiVersion: () => Promise.resolve({ capabilities: ["sessions-close-1"] } as never) });
  });

  it("draws a Projects heading and one row per workspace — its name, never a chat title — with no fold-out, no child chats, no Agent work line and no New session", async () => {
    seed([envie({ dot: "running" }), vcto({ dot: "waiting" })]);
    await mountSidebar();
    expect(h!.container.querySelector('[data-testid="projects-list"] h3')?.textContent).toBe("Projects");
    expect(wsRows().map((r) => r.dataset.workspace)).toEqual(["envie", "vcto"]);
    const text = h!.container.textContent ?? "";
    expect(text).not.toContain("Fix address wrapping in quotes"); // the chat's own title
    expect(text).not.toContain("vcto chat title");
    expect(text).not.toContain("Old chat about maps"); // a topic's history is not a row
    expect(text).not.toContain("Agent work");
    expect(text).not.toContain("wrap addresses");
    expect(text).not.toContain("New session");
    expect(h!.container.querySelector("[aria-expanded]")).toBeNull();
  });

  it("each row's dot follows conversation.dot: waiting is the red pulsing dot, running the blue one, idle the plain one", async () => {
    seed([envie({ dot: "running" }), vcto({ dot: "waiting" }), { ...envie({ dot: "idle" }), tmuxSession: "idle1" }]);
    await mountSidebar();
    const dotOf = (n: string) => wsRow(n).querySelector('[data-testid="session-dot"]')?.getAttribute("data-status");
    expect([dotOf("envie"), dotOf("vcto"), dotOf("idle1")]).toEqual(["run", "att", "default"]);
    // the state is also said in words, not by colour alone
    expect(wsButton("vcto").textContent).toContain("waiting on you");
  });

  it("keeps a workspace's terminal windows as ordinary rows under its row", async () => {
    seed([envie()]);
    await mountSidebar();
    const names = treeItems().map((r) => r.textContent ?? "");
    expect(names.some((t) => t.includes("shell"))).toBe(true);
    expect(treeItems().find((r) => r.textContent?.includes("shell"))?.querySelector('button[aria-label="Pin"]')).not.toBeNull();
  });

  it("the selected row is the one whose conversation is on screen, and carries aria-current", async () => {
    seed([envie(), vcto()], { activeProjectName: "envie", activeWindowByProject: { envie: 0 } });
    await mountSidebar();
    expect(wsButton("envie").getAttribute("aria-current")).toBe("page");
    expect(wsButton("vcto").getAttribute("aria-current")).toBeNull();
  });

  describe("the transient row", () => {
    it("shows the chat on screen when it is not the conversation, and goes as soon as the founder leaves it", async () => {
      seed([envie()], { activeProjectName: "envie", activeWindowByProject: { envie: 1 } });
      await mountSidebar();
      const old = () => treeItems().find((r) => r.textContent?.includes("Old chat about maps"));
      expect(old()).toBeTruthy();
      expect(wsButton("envie").getAttribute("aria-current")).toBeNull();
      // back to the conversation
      act(() => useStore.getState().setActive("envie", 0));
      await h!.flush();
      expect(old()).toBeUndefined();
      expect(wsButton("envie").getAttribute("aria-current")).toBe("page");
    });

    it("is at most one row, and a chat that is not open has none", async () => {
      seed([envie()], { activeProjectName: "envie", activeWindowByProject: { envie: 2 } });
      await mountSidebar();
      // the terminal on screen is a terminal row, not a second one
      expect(treeItems().filter((r) => r.textContent?.includes("shell")).length).toBe(1);
      expect(treeItems().some((r) => r.textContent?.includes("Old chat about maps"))).toBe(false);
    });
  });

  describe("a press opens the conversation (contract C4)", () => {
    it("opens its window when the box named one", async () => {
      seed([envie({ windowIndex: 0 })], { activeProjectName: "other", activeWindowByProject: {} });
      const { api } = installMockApi();
      await mountSidebar();
      act(() => wsButton("envie").click());
      await h!.flush();
      expect(useStore.getState().activeProjectName).toBe("envie");
      expect(useStore.getState().activeWindowByProject.envie).toBe(0);
      expect(api.calls.sessionsMaterialize).toBeUndefined();
      expect(toasts()).toEqual([]);
    });

    it("materializes it when no window is open, then selects the window the box returns", async () => {
      const calls: unknown[] = [];
      let answer!: (r: SessionMaterializeResult) => void;
      installMockApi({
        sessionsMaterialize: (a: unknown) => (
          calls.push(a),
          new Promise<SessionMaterializeResult>((res) => {
            answer = res;
          })
        ),
      });
      seed([vcto()]);
      await mountSidebar();
      act(() => wsButton("vcto").click());
      await h!.flush();
      expect(calls).toEqual([{ sessionId: "ses_vcto" }]);
      // the box lists the new window by the time it answers
      act(() => useStore.setState({ projects: [{ ...vcto(), windows: [win(4, "vcto", "ses_vcto")] }] }));
      await act(async () => answer({ ok: true, project: "vcto", windowIndex: 4, sessionId: "ses_vcto" }));
      await h!.flush();
      expect(useStore.getState().activeProjectName).toBe("vcto");
      expect(useStore.getState().activeWindowByProject.vcto).toBe(4);
      expect(toasts()).toEqual([]);
    });

    it("a window index the list no longer has is opened through the box, not selected blind", async () => {
      const calls: unknown[] = [];
      installMockApi({ sessionsMaterialize: (a: unknown) => (calls.push(a), Promise.resolve({ ok: false, reason: "failed", message: "nope" })) });
      seed([envie({ windowIndex: 7 })]);
      await mountSidebar();
      act(() => wsButton("envie").click());
      await h!.flush();
      expect(calls).toEqual([{ sessionId: "ses_env" }]);
    });

    it("says why when the box can't open it, and selects nothing", async () => {
      installMockApi({ sessionsMaterialize: () => Promise.resolve({ ok: false, reason: "handoff", message: "A handoff of this conversation is in progress — try again in a moment." }) });
      seed([vcto()]);
      await mountSidebar();
      act(() => wsButton("vcto").click());
      await h!.flush();
      expect(toasts()).toEqual(["A handoff of this conversation is in progress — try again in a moment."]);
      expect(useStore.getState().activeProjectName).toBeNull();
    });

    it("says so when the request itself fails", async () => {
      installMockApi({ sessionsMaterialize: () => Promise.reject(new Error("HTTP 500")) });
      seed([vcto()]);
      await mountSidebar();
      act(() => wsButton("vcto").click());
      await h!.flush();
      expect(toasts()).toEqual(["Couldn't open this session."]);
    });

    it("ignores a second press while the first is being answered", async () => {
      let calls = 0;
      installMockApi({ sessionsMaterialize: () => (calls++, new Promise(() => {})) });
      seed([vcto()]);
      await mountSidebar();
      act(() => wsButton("vcto").click());
      await h!.flush();
      expect(wsButton("vcto").getAttribute("aria-disabled")).toBe("true");
      act(() => wsButton("vcto").click());
      await h!.flush();
      expect(calls).toBe(1);
    });
  });

  describe("without the field, or with one this client can't read, the workspace is drawn as it always was", () => {
    it("an old box: no Projects heading, a fold-out header, the chat rows and New session", async () => {
      seed([legacy()]);
      await mountSidebar();
      expect(h!.container.querySelector('[data-testid="projects-list"]')).toBeNull();
      expect(wsRows()).toEqual([]);
      expect(h!.container.querySelector('[role="treeitem"][aria-expanded]')?.textContent).toContain("newbie");
      expect(treeItems().some((r) => r.textContent?.includes("chat one"))).toBe(true);
      expect(h!.container.textContent).toContain("New session");
    });

    it("a mixed box: the conversation workspaces are rows, the others keep their group (header, chats, New session)", async () => {
      seed([legacy(), envie()]);
      await mountSidebar();
      expect(wsRows().map((r) => r.dataset.workspace)).toEqual(["envie"]);
      expect(h!.container.querySelector('[role="treeitem"][aria-expanded]')?.textContent).toContain("newbie");
      expect(treeItems().some((r) => r.textContent?.includes("chat one"))).toBe(true);
      expect(h!.container.textContent).toContain("New session");
    });

    it("an unreadable conversation (an unknown dot) counts as none", async () => {
      seed([{ ...legacy(), conversation: { sessionId: "ses_l1", windowIndex: 0, kind: "project", dot: "sparkly" as never } }]);
      await mountSidebar();
      expect(wsRows()).toEqual([]);
      expect(h!.container.textContent).toContain("New session");
    });
  });

  describe("the rail keys cover the new rows", () => {
    it("↓ walks the workspace row, then its terminal, then the next workspace; Home / End jump to the ends", async () => {
      seed([envie(), vcto()]);
      await mountSidebar();
      const tabbable = () => Array.from(h!.container.querySelectorAll<HTMLElement>('[tabindex="0"]')).map((el) => el.dataset.workspace ?? el.closest("[data-workspace]")?.getAttribute("data-workspace") ?? el.textContent);
      press("ArrowDown");
      expect(wsButton("envie").tabIndex).toBe(0);
      press("ArrowDown");
      expect(treeItems().find((r) => r.textContent?.includes("shell"))?.tabIndex).toBe(0);
      press("ArrowDown");
      expect(wsButton("vcto").tabIndex).toBe(0);
      press("End");
      expect(wsButton("vcto").tabIndex).toBe(0);
      press("Home");
      expect(wsButton("envie").tabIndex).toBe(0);
      expect(tabbable().length).toBeGreaterThan(0);
    });

    it("Enter on a focused workspace button is left to the button (one open, not two)", async () => {
      const calls: unknown[] = [];
      installMockApi({ sessionsMaterialize: (a: unknown) => (calls.push(a), Promise.resolve({ ok: false, reason: "failed", message: "no" })) });
      seed([vcto()]);
      await mountSidebar();
      press("ArrowDown"); // focus the row on the rail
      const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      act(() => void wsButton("vcto").dispatchEvent(ev));
      await h!.flush();
      expect(calls).toEqual([]); // the keydown itself opens nothing; the browser's own click on the button does
      expect(ev.defaultPrevented).toBe(false);
    });

    it("F2 renames the focused workspace in place", async () => {
      seed([envie()]);
      await mountSidebar();
      press("ArrowDown");
      press("F2");
      expect(wsRow("envie").querySelector("input")).not.toBeNull();
    });
  });

  describe("rename and close are on the row", () => {
    it("double-clicking the name renames the workspace through the same call as before", async () => {
      const { api } = installMockApi({ tmuxRenameSession: () => Promise.resolve({ name: "envie2", projects: [] } as never) });
      seed([envie()], { refresh: async () => {} });
      await mountSidebar();
      const name = wsButton("envie").querySelector('[data-testid="workspace-name"]') as HTMLElement;
      act(() => void name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      const input = wsRow("envie").querySelector("input") as HTMLInputElement;
      expect(input).toBeTruthy();
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "envie2");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      await h!.flush();
      expect(api.calls.tmuxRenameSession?.[0]?.[0]).toMatchObject({ oldName: "envie", newName: "envie2" });
    });

    it("the ✕ on the row asks the box about closing the workspace and opens the same confirmation", async () => {
      const previews: unknown[] = [];
      installMockApi({
        apiVersion: () => Promise.resolve({ capabilities: ["sessions-close-1"] } as never),
        sessionsClosePreview: (a: unknown) => (previews.push(a), Promise.resolve({ title: "Close envie?", body: "Closes it.", confirmLabel: "Close project" } as never)),
      });
      seed([envie()]);
      await mountSidebar();
      const x = wsRow("envie").querySelector("button:not([data-nav-row])") as HTMLButtonElement;
      expect(x.getAttribute("aria-label")).toBe("Close envie");
      act(() => x.click());
      await h!.flush();
      expect(previews).toEqual([{ project: "envie" }]);
      expect(h!.docText()).toContain("Close envie?");
    });

    it("⌘⌫ on the focused row opens that confirmation too", async () => {
      const previews: unknown[] = [];
      installMockApi({
        apiVersion: () => Promise.resolve({ capabilities: ["sessions-close-1"] } as never),
        sessionsClosePreview: (a: unknown) => (previews.push(a), Promise.resolve({ title: "Close vcto?", body: "x", confirmLabel: "Close project" } as never)),
      });
      seed([vcto()]);
      await mountSidebar();
      press("ArrowDown");
      press("Delete", { metaKey: true });
      await h!.flush();
      expect(previews).toEqual([{ project: "vcto" }]);
    });
  });

  describe("⌘T", () => {
    it("on a workspace with a conversation opens it and asks for the cursor in its message box; no new chat is made", async () => {
      seed([envie()], { activeProjectName: "envie", activeWindowByProject: { envie: 1 } });
      const { api } = installMockApi({ tmuxSelectWindow: () => Promise.resolve() });
      await mountSidebar();
      const heard: unknown[] = [];
      const on = (e: Event) => heard.push((e as CustomEvent).detail);
      window.addEventListener(FOCUS_COMPOSER_EVENT, on);
      try {
        await act(async () => {
          ref.current!.openNewSessionInActive();
        });
        await h!.flush();
      } finally {
        window.removeEventListener(FOCUS_COMPOSER_EVENT, on);
      }
      expect(newSession).not.toHaveBeenCalled();
      expect(useStore.getState().drafts).toEqual([]);
      expect(useStore.getState().activeWindowByProject.envie).toBe(0);
      expect(api.calls.tmuxNewWindow).toBeUndefined();
      expect(heard).toEqual([{ sessionId: "ses_env" }]);
    });

    it("says why when the conversation can't be opened, and does not ask for focus", async () => {
      installMockApi({ sessionsMaterialize: () => Promise.resolve({ ok: false, reason: "not-found", message: "That conversation is gone." }) });
      seed([vcto()], { activeProjectName: "vcto" });
      await mountSidebar();
      const heard: unknown[] = [];
      const on = (e: Event) => heard.push(e);
      window.addEventListener(FOCUS_COMPOSER_EVENT, on);
      try {
        await act(async () => {
          ref.current!.openNewSessionInActive();
        });
        await h!.flush();
      } finally {
        window.removeEventListener(FOCUS_COMPOSER_EVENT, on);
      }
      expect(heard).toEqual([]);
      expect(toasts()).toEqual(["That conversation is gone."]);
    });

    it("on a workspace without one is today's ⌘T: a new-session draft in that workspace", async () => {
      seed([legacy()], { activeProjectName: "newbie", activeWindowByProject: { newbie: 0 } });
      await mountSidebar();
      act(() => ref.current!.openNewSessionInActive());
      expect(newSession).toHaveBeenCalledWith("newbie");
    });
  });

  describe("Manta's conversation", () => {
    const AGENTS = (c: Partial<Conv> | null): Project => ({
      tmuxSession: "manta-agents",
      defaultCwd: "~",
      attached: false,
      windows: [win(0, "Manta", "ses_manta")],
      tree: [winNode(win(0, "Manta", "ses_manta"))],
      ...(c ? { conversation: conv({ sessionId: "ses_manta", windowIndex: 0, kind: "manta", ...c }) } : {}),
    });
    const LEAD = { slug: "manta", name: "Manta", description: "Leads the chat", isolation: "none", model: null, color: "#7C5CFF", builtIn: true, role: "lead", useWhen: null, notFor: null, notice: null };
    const DEV = { ...LEAD, slug: "dev", name: "Dev", description: "Writes code", role: "specialist", color: "#5A88FF" };
    const mantaRow = () => h!.container.querySelector<HTMLButtonElement>('[data-testid="agent-row"][data-slug="manta"]')!;

    it("its row opens the one conversation and wears its dot; there is no conversation list, 'All N conversations' or 'New conversation'", async () => {
      installMockApi({ agentsList: () => Promise.resolve([LEAD, DEV]), agentsConversations: () => Promise.resolve({ conversations: [] }) });
      resetPackageAgentsForTest();
      seed([AGENTS({ dot: "waiting" }), envie()], { activeProjectName: "envie", activeWindowByProject: { envie: 0 } });
      await mountSidebar();
      await h!.flush();
      expect(mantaRow().querySelector('[data-testid="session-dot"]')?.getAttribute("data-status")).toBe("att");
      expect(h!.container.querySelector('[data-testid="agent-chevron"]')).toBeNull();
      expect(h!.container.querySelector('[data-testid="agent-new-conversation"]')).toBeNull();
      expect(h!.container.querySelector('[data-testid="agent-conversations-toggle"]')).toBeNull();
      act(() => mantaRow().click());
      await h!.flush();
      expect(useStore.getState().activeProjectName).toBe("manta-agents");
      expect(useStore.getState().activeWindowByProject["manta-agents"]).toBe(0);
    });

    it("the specialists' rows are unchanged, and the agents' workspace is still no workspace row", async () => {
      installMockApi({ agentsList: () => Promise.resolve([LEAD, DEV]) });
      resetPackageAgentsForTest();
      seed([AGENTS({}), envie()]);
      await mountSidebar();
      await h!.flush();
      const dev = h!.container.querySelector('[data-testid="agent-row"][data-slug="dev"]')!;
      expect(dev.querySelector('[data-testid="session-dot"]')).toBeNull();
      expect(wsRows().map((r) => r.dataset.workspace)).toEqual(["envie"]);
    });

    it("selected when the Manta conversation is the window on screen", async () => {
      installMockApi({ agentsList: () => Promise.resolve([LEAD, DEV]) });
      resetPackageAgentsForTest();
      seed([AGENTS({}), envie()], { activeProjectName: "manta-agents", activeWindowByProject: { "manta-agents": 0 } });
      await mountSidebar();
      await h!.flush();
      expect(mantaRow().getAttribute("aria-current")).toBe("page");
    });

    it("a box that sends no conversation for Manta keeps today's row: chevron, list, New conversation", async () => {
      installMockApi({ agentsList: () => Promise.resolve([LEAD, DEV]), agentsConversations: () => Promise.resolve({ conversations: [] }) });
      resetPackageAgentsForTest();
      seed([AGENTS(null), envie()]);
      await mountSidebar();
      await h!.flush();
      expect(h!.container.querySelector('[data-testid="agent-chevron"]')).not.toBeNull();
    });
  });
});
