// @vitest-environment jsdom
//
// The project's Sessions tab (UI build plan P5: A5.1, A5.4, row 12; E1): three groups, the project's own conversation first and marked "Main"; agent sessions with the running ones first and
// breathing, the finished folded under "N finished since …"; terminals; New chat and New terminal through today's paths; and no control without its action.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { FleetTasks } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { useStore } from "../store";
import { resetPackageAgentsForTest } from "../packageAgents";
import { endVisit, visitOf } from "./projectVisit";
import { endedTask, fleet, readOf, runTask, workspace } from "./sessionFixtures";
import { SessionsTab, type SessionsActions } from "./SessionsTab";


describe("the Sessions tab", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const actions = (): SessionsActions & { [k: string]: ReturnType<typeof vi.fn> } => ({ openMain: vi.fn(), openChat: vi.fn(), openAgent: vi.fn(), openTerminal: vi.fn(), back: vi.fn() });
  let acts = actions();

  beforeEach(() => {
    resetStore();
    resetPackageAgentsForTest();
    acts = actions();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    endVisit("envie");
  });

  const open = async (tasks: AgentsRead<FleetTasks>, overrides: Record<string, unknown> = {}, absent: string[] = [], project = workspace()) => {
    ({ api } = installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }), agentsList: () => Promise.resolve([]), ...overrides }, { absent }));
    act(() => {
      useStore.setState({ projects: [project] as never, refresh: (() => Promise.resolve()) as never });
    });
    h = mount(<SessionsTab slug="envie" name="Envie" tasks={tasks} actions={acts} />);
    await h.flush();
    await h.flush();
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const groups = () => qa("section").map((s) => [s.querySelector("h2")!.textContent, [...s.querySelectorAll('[data-testid="wm-session-row"]')].map((r) => r.getAttribute("data-name"))]);
  const press = (el: HTMLElement | null | undefined) => act(async () => void el!.click());
  const button = (name: string) => qa("button").find((b) => b.textContent === name);

  describe("A5.1 grouping", () => {
    const tasks = () => readOf(fleet([runTask(), runTask({ jobId: "job_202", key: "job_202", item: { number: 202, title: "Merge round" } })], [endedTask()]));

    it("Conversations, Agent sessions and Terminals, in that order, with the project's own conversation first and marked Main", async () => {
      await open(tasks());
      expect(groups()).toEqual([
        ["Conversations", ["Envie", "Reader debugging"]],
        ["Agent sessions", ["Send duplicate-merge numbers to PostHog", "Merge round", "Words split across lines in PDFs"]],
        ["Terminals", ["zsh"]],
      ]);
      expect(qa('[data-testid="wm-session-row"] .wm-tag').map((t) => t.textContent)).toEqual(["Main"]);
      expect(qa("section")[0].querySelector('[data-testid="wm-session-row"]')!.textContent).toContain("project conversation with Manta");
      expect(qa("section")[0].querySelectorAll('[data-testid="wm-session-row"]')[1].textContent).toContain("you started it");
    });

    it("a conversation says when it last had a message, where the store knows", async () => {
      const at = new Date(2026, 11, 16, 10, 13).getTime();
      act(() => void useStore.setState({ status: { envie: { 0: { running: false, subagents: 0, attention: false, lastMessageAt: Date.now() - 60_000 }, 1: { running: false, subagents: 0, attention: false, lastMessageAt: at } } } as never }));
      await open(readOf(fleet([])));
      const [main, chat] = qa("section")[0].querySelectorAll('[data-testid="wm-session-row"] small');
      expect(main.textContent).toMatch(/^last active today at /);
      expect(chat.textContent).toMatch(/^you started it · last active .*16/);
    });

    it("the running agent sessions come first and breathe; the finished ones are folded under 'N finished …' and do not", async () => {
      await open(tasks());
      const agent = qa("section")[1];
      const rows = [...agent.querySelectorAll('[data-testid="wm-session-row"]')];
      const fold = agent.querySelector("details")!;
      expect(fold.hasAttribute("open")).toBe(false);
      expect(rows.filter((r) => !fold.contains(r)).map((r) => r.querySelector(".wm-logo")!.getAttribute("data-state"))).toEqual(["run", "run"]);
      expect(rows.filter((r) => fold.contains(r)).map((r) => r.querySelector(".wm-logo")!.getAttribute("data-state"))).toEqual(["ok"]);
      expect(agent.querySelector("summary")!.textContent).toBe("1 finished today");
      // the breathing logo is the one StatusLogo `run` draws, not a spinner
      expect(rows[0].querySelector(".wm-logo")!.hasAttribute("data-still")).toBe(false);
    });

    it("the fold says 'since' the time of the person's last look when this visit has one", async () => {
      const midday = new Date(new Date().setHours(0, 0, 1, 0)).getTime();
      visitOf("envie").earlier = { since: midday, counts: { shipped: 0, checks: 0, decisions: 0, failed: 0, failedThenPassed: 0 }, names: { kind: "shipped", items: [], more: 0 }, total: 0 };
      await open(readOf(fleet([runTask()], [endedTask({ endedAt: Date.now() - 1000 })])));
      expect(qa("summary")[0].textContent).toMatch(/^1 finished since /);
    });

    it("a group with nothing in it is not drawn: no agent sessions, no terminals", async () => {
      await open(readOf(fleet([])), {}, [], workspace({ windows: workspace().windows.slice(0, 2) }));
      expect(groups().map((g) => g[0])).toEqual(["Conversations"]);
    });

    it("in the shared manta-agents workspace only the project's own windows are listed, and the other projects' conversations are not", async () => {
      const shared = workspace({
        tmuxSession: "manta-agents",
        windows: [
          { index: 0, name: "Manta", active: false, paneCurrentPath: "/home/dev/projects/envie", opencodeSessionId: "ses_envie" },
          { index: 1, name: "Reader debugging", active: false, paneCurrentPath: "/home/dev/projects/envie", opencodeSessionId: "ses_reader" },
          { index: 2, name: "Ronda chat", active: false, paneCurrentPath: "/home/dev/projects/ronda", opencodeSessionId: "ses_ronda" },
          { index: 3, name: "Dev", active: false, paneCurrentPath: "/home/dev/.manta/agents/dev/home", opencodeSessionId: "ses_dev" },
          { index: 4, name: "zsh ronda", active: false, paneCurrentPath: "/home/dev/projects/ronda", opencodeSessionId: null },
        ],
      });
      await open(readOf(fleet([])), { agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 0 }) }, [], shared);
      expect(groups()).toEqual([["Conversations", ["Envie", "Reader debugging"]]]);
    });

    it("another project's agent sessions are not listed", async () => {
      await open(readOf(fleet([runTask({ project: "ronda", key: "r", jobId: "r" })])));
      expect(groups().map((g) => g[0])).not.toContain("Agent sessions");
    });

    it("an agent session with no transcript to read is a row that does not open", async () => {
      await open(readOf(fleet([runTask({ sessionId: null })])));
      const row = qa('[data-testid="wm-session-row"]').find((r) => r.getAttribute("data-name")?.startsWith("Send"))!;
      expect(row.tagName).toBe("DIV");
    });
  });

  describe("what a row opens", () => {
    it("Main opens the project's conversation, a chat opens by its session, an agent session by its key, a terminal by its window", async () => {
      await open(readOf(fleet([runTask()], [endedTask()])));
      const row = (n: string) => qa('[data-testid="wm-session-row"]').find((r) => r.getAttribute("data-name") === n);
      await press(row("Envie"));
      expect(acts.openMain).toHaveBeenCalledTimes(1);
      await press(row("Reader debugging"));
      expect(acts.openChat).toHaveBeenCalledWith("ses_reader");
      await press(row("Send duplicate-merge numbers to PostHog"));
      expect(acts.openAgent).toHaveBeenCalledWith("job_210");
      await press(row("zsh"));
      expect(acts.openTerminal).toHaveBeenCalledWith("envie", 2);
    });
  });

  describe("A5.4 New chat and New terminal", () => {
    it("New chat is the sidebar's '+': a new-session draft in the project's workspace", async () => {
      await open(readOf(fleet([])));
      expect(useStore.getState().drafts).toHaveLength(0);
      await press(button("New chat"));
      const drafts = useStore.getState().drafts;
      expect(drafts).toHaveLength(1);
      expect(drafts[0].mode).toEqual({ projectName: "envie" });
      expect(useStore.getState().activeDraftId).toBe(drafts[0].id);
    });

    it("New terminal asks the box for a plain terminal window in the workspace's folder, then opens it", async () => {
      await open(readOf(fleet([])), { tmuxNewWindow: () => Promise.resolve({ sessionId: null, windowIndex: 3, projects: [] }) });
      await press(button("New terminal"));
      await h!.flush();
      expect(api.calls.tmuxNewWindow).toEqual([[{ sessionName: "envie", windowName: "Terminal", cwd: "/home/dev/projects/envie", chatMode: false }]]);
      expect(acts.openTerminal).toHaveBeenCalledWith("envie", 3);
    });

    it("a terminal the box refuses says why, opens nothing, and the button comes back", async () => {
      await open(readOf(fleet([])), { tmuxNewWindow: () => Promise.reject(new Error("tmux isn’t running")) });
      await press(button("New terminal"));
      await h!.flush();
      expect(q('[role="alert"]')!.textContent).toBe("Couldn’t open a terminal: tmux isn’t running.");
      expect(acts.openTerminal).not.toHaveBeenCalled();
      expect(button("New terminal")!.hasAttribute("disabled")).toBe(false);
    });

    it("a second press while the first is out makes no second window", async () => {
      let done: (v: unknown) => void = () => {};
      await open(readOf(fleet([])), { tmuxNewWindow: () => new Promise((r) => (done = r)) });
      await press(button("New terminal"));
      await press(button("Opening…"));
      expect(api.calls.tmuxNewWindow).toHaveLength(1);
      await act(async () => done({ sessionId: null, windowIndex: 4, projects: [] }));
      await h!.flush();
      expect(acts.openTerminal).toHaveBeenCalledTimes(1);
    });
  });

  describe("states and E1", () => {
    it("the box's list failing is one calm line with Retry, which reads again; the header's buttons are drawn only with a workspace", async () => {
      const tasks = readOf(null, { error: "boom" });
      await open(tasks);
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load Envie’s sessions.");
      await press(button("Retry"));
      expect(tasks.reload).toHaveBeenCalledTimes(1);
    });

    it("a project whose conversation the box can't name says so, and has no New chat or New terminal", async () => {
      await open(readOf(fleet([])), { agentsOpenProjectChat: () => Promise.reject(new Error("its folder couldn’t be found")) });
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load Envie’s sessions.");
      expect(button("New chat")).toBeUndefined();
      expect(button("New terminal")).toBeUndefined();
    });

    it("an older box with no agents:tasks has no agent sessions and the rest still works", async () => {
      await open(readOf(null, { unsupported: true }));
      expect(groups().map((g) => g[0])).toEqual(["Conversations", "Terminals"]);
    });
  });

  it("E2 no polling: ten minutes on the tab ask the box for nothing more", async () => {
    await open(readOf(fleet([runTask()])));
    const calls = () => Object.values(api.calls).reduce((n, c) => n + c.length, 0);
    const before = calls();
    vi.useFakeTimers();
    try {
      await act(async () => void (await vi.advanceTimersByTimeAsync(10 * 60_000)));
    } finally {
      vi.useRealTimers();
    }
    expect(calls()).toBe(before);
  });
  describe("P11: close, rename and pin on a row's context menu", () => {
    const row = (name: string) => qa('[data-testid="wm-session-row"]').find((r) => r.getAttribute("data-name") === name)!;
    const rightClick = (el: HTMLElement) => act(() => void el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })));
    const menu = () => q('[data-testid="wm-context-menu"]');
    const items = () => qa('[data-testid="wm-context-menu"] [role="menuitem"]').map((b) => b.textContent);
    const choose = (label: string) => press(qa('[data-testid="wm-context-menu"] [role="menuitem"]').find((b) => b.textContent === label));
    const CAPS = (...ids: string[]) => ({ getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: ids }) });
    const dialogButton = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => b.textContent === label);
    const closePreview = { title: "Close Reader debugging?", body: "Its chat ends.", confirmLabel: "Close chat", runningCount: 0, worktrees: [] };
    const tasks = () => readOf(fleet([]));

    it("a chat has Rename, Pin and Close chat; a terminal has Rename, Pin and Close terminal; the project's own conversation has no menu", async () => {
      await open(tasks());
      rightClick(row("Reader debugging"));
      expect(menu()!.getAttribute("aria-label")).toBe("Reader debugging actions");
      expect(items()).toEqual(["Rename", "Pin", "Close chat"]);
      await press(q('[role="menuitem"]')); // (Rename opens its dialog; the menu is gone)
      expect(menu()).toBeNull();
      rightClick(row("zsh"));
      expect(items()).toEqual(["Rename", "Pin", "Close terminal"]);
      await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      expect(menu()).toBeNull();
      rightClick(row("Envie"));
      expect(menu()).toBeNull();
    });

    // Linux and macOS report the context menu on the press; a popover shown then is light-dismissed by that same button's release
    it("a right-click still holding its button opens the menu when the button is released", async () => {
      await open(tasks());
      for (const end of ["pointerup", "pointercancel"]) {
        act(() => void row("zsh").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 40, clientY: 50 })));
        expect(menu()).toBeNull();
        act(() => void document.body.dispatchEvent(new MouseEvent(end, { bubbles: true, button: 2 })));
        expect(items()).toEqual(["Rename", "Pin", "Close terminal"]);
        await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        expect(menu()).toBeNull();
      }
    });

    it("Shift+F10 and the menu key open it from the focused row, and Esc gives focus back to the row", async () => {
      await open(tasks());
      const chat = row("Reader debugging");
      chat.focus();
      act(() => void chat.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true })));
      expect(items()).toEqual(["Rename", "Pin", "Close chat"]);
      expect(document.activeElement).toBe(q('[role="menuitem"]'));
      await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      await act(async () => void (await Promise.resolve()));
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(chat);
      act(() => void chat.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true, cancelable: true })));
      expect(items()).toHaveLength(3);
    });

    it("the arrow keys move through the items, wrapping, and Home / End go to the ends", async () => {
      await open(tasks());
      rightClick(row("Reader debugging"));
      const it = qa('[role="menuitem"]');
      const key = (k: string) => act(() => void menu()!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
      expect(document.activeElement).toBe(it[0]);
      key("ArrowDown");
      expect(document.activeElement).toBe(it[1]);
      key("End");
      expect(document.activeElement).toBe(it[2]);
      key("ArrowDown");
      expect(document.activeElement).toBe(it[0]);
      key("ArrowUp");
      expect(document.activeElement).toBe(it[2]);
    });

    it("Rename: the box renames that window with the name typed, then the list is read again", async () => {
      const refresh = vi.fn(() => Promise.resolve());
      await open(tasks(), { tmuxRenameWindow: () => Promise.resolve([]) });
      act(() => void useStore.setState({ refresh: refresh as never }));
      rightClick(row("Reader debugging"));
      await choose("Rename");
      const input = document.querySelector<HTMLInputElement>('input[aria-label="New name"]')!;
      expect(input.value).toBe("Reader debugging");
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Reader fix");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => void document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(api.calls.tmuxRenameWindow).toEqual([[{ sessionName: "envie", windowIndex: 1, newName: "Reader fix" }]]);
      expect(refresh).toHaveBeenCalled();
    });

    it("Pin pins that window and the row says Pinned and comes first; Unpin undoes it", async () => {
      await open(tasks(), { configUpdate: (c: { pinnedWindows: string[] }) => Promise.resolve({ pinnedWindows: c.pinnedWindows }) });
      rightClick(row("Reader debugging"));
      await choose("Pin");
      await act(async () => void (await Promise.resolve()));
      expect(api.calls.configUpdate).toEqual([[{ pinnedWindows: ["envie/1"] }]]);
      expect(row("Reader debugging").querySelector(".wm-tag")!.textContent).toBe("Pinned");
      rightClick(row("Reader debugging"));
      expect(items()).toEqual(["Rename", "Unpin", "Close chat"]);
    });

    it("a pinned terminal is listed before the others of its group", async () => {
      const two = workspace({ windows: [...workspace().windows, { index: 3, name: "logs", active: false, paneCurrentPath: "/x", opencodeSessionId: null }] });
      act(() => void useStore.setState({ pinnedWindows: ["envie/3"] }));
      await open(tasks(), {}, [], two);
      expect(groups().find((g) => g[0] === "Terminals")![1]).toEqual(["logs", "zsh"]);
    });

    it("Close chat: the box words the confirm, nothing is closed until it is confirmed, then that window is closed and the list read again", async () => {
      const refresh = vi.fn(() => Promise.resolve());
      await open(tasks(), { ...CAPS("sessions-close-1"), sessionsClosePreview: () => Promise.resolve(closePreview), sessionsClose: () => Promise.resolve({ ok: true, removed: [], kept: [], failed: [], warnings: [], notice: "Closed." }) });
      act(() => void useStore.setState({ refresh: refresh as never }));
      rightClick(row("Reader debugging"));
      await choose("Close chat");
      await h!.flush();
      expect(api.calls.sessionsClosePreview).toEqual([[{ project: "envie", windowIndex: 1 }]]);
      expect(api.calls.sessionsClose ?? []).toHaveLength(0);
      expect(document.body.textContent).toContain("Close Reader debugging?");
      await press(dialogButton("Close chat"));
      await h!.flush();
      expect(api.calls.sessionsClose).toEqual([[{ project: "envie", windowIndex: 1, expect: { opencodeSessionId: "ses_reader", worktreePath: null } }]]);
      expect(refresh).toHaveBeenCalled();
    });

    it("Cancel on the confirm closes nothing", async () => {
      await open(tasks(), { ...CAPS("sessions-close-1"), sessionsClosePreview: () => Promise.resolve(closePreview), sessionsClose: () => Promise.resolve({ ok: true, removed: [], kept: [], failed: [], warnings: [], notice: null }) });
      rightClick(row("zsh"));
      await choose("Close terminal");
      await h!.flush();
      await press(dialogButton("Cancel"));
      expect(api.calls.sessionsClose ?? []).toHaveLength(0);
    });

    it("a window whose worktree has uncommitted changes asks keep or remove; the answer goes back with the path that was shown", async () => {
      const ask = { kind: "worktree-dirty" as const, path: "/wt/reader", title: "Uncommitted changes", body: "/wt/reader has changes.", removeLabel: "Remove it", keepLabel: "Keep it" };
      let n = 0;
      await open(tasks(), { ...CAPS("sessions-close-1"), sessionsClosePreview: () => Promise.resolve(closePreview), sessionsClose: () => Promise.resolve(n++ === 0 ? { ok: false, needsConfirm: ask } : { ok: true, removed: ["/wt/reader"], kept: [], failed: [], warnings: [], notice: null }) });
      rightClick(row("Reader debugging"));
      await choose("Close chat");
      await h!.flush();
      await press(dialogButton("Close chat"));
      await h!.flush();
      expect(document.body.textContent).toContain("/wt/reader has changes.");
      await press(dialogButton("Remove it"));
      await h!.flush();
      expect(api.calls.sessionsClose[1][0]).toMatchObject({ project: "envie", windowIndex: 1, dirtyWorktree: "remove", expect: { worktreePath: "/wt/reader" } });
    });
  });

});
