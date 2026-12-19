// @vitest-environment jsdom
//
// A project's Sessions tab inside App (UI build plan P5: A5.1–A5.4, rows 12–14): the tab is a page of the new shell; its rows open an agent's read-only view in the same slot, or today's terminal
// full height under a bar of Chat and Close; Main and your chats open as conversations; New chat and New terminal use the store's own paths; with the switch off none of it exists.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installCanvasStub, mount, resetStore, type Harness, type MockApi } from "./testHarness";
import { useStore } from "./store";
import { resetPackageAgentsForTest } from "./packageAgents";
import { clearSwitch, installWithSwitch } from "./work/conversationTestSupport";
import { installDialogShim } from "./work/dialogShim";
import { closeWorkItem } from "./work/taskPanelStore";
import { resetInstructDrafts } from "./work/instructDraft";
import { endVisit } from "./work/projectVisit";
import { countsData, homeData } from "./work/homeFixtures";
import { itemData, projectData } from "./work/projectFixtures";
import { endedTask, fleet, runTask } from "./work/sessionFixtures";
import { viewed } from "./testRunViews";
import { turn, user } from "./work/stepsFixtures";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();

vi.mock("./ChatPanel", () => ({ ChatPanel: (p: { sessionId: string }) => <div data-testid={`chat-${p.sessionId}`} /> }));
vi.mock("./Terminal", () => ({ Terminal: (p: { sessionKey: string; active: boolean }) => <div data-testid="terminal" data-key={p.sessionKey} data-active={String(p.active)} /> }));
vi.mock("./RoutinesRoot", () => ({ RoutinesRoot: () => <div data-testid="routines" /> }));
vi.mock("./ArtifactsPanel", () => ({ ArtifactsPanel: () => <aside data-testid="artifacts" /> }));
vi.mock("./TaskSidePanel", () => ({ TaskSidePanel: () => <aside data-testid="task-panel" /> }));
vi.mock("./agents/AgentsRoot", () => ({ AgentsRoot: () => <div data-testid="agents-root" /> }));

const { App } = await import("./App");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";
const PROJECTS = [
  {
    tmuxSession: "envie",
    defaultCwd: "/home/u/envie",
    attached: false,
    windows: [
      { index: 0, name: "Manta", active: true, paneCurrentPath: "/home/u/envie", opencodeSessionId: "ses_envie" },
      { index: 1, name: "Reader debugging", active: false, paneCurrentPath: "/home/u/envie", opencodeSessionId: "ses_other" },
      { index: 2, name: "zsh", active: false, paneCurrentPath: "/home/u/envie", opencodeSessionId: null },
    ],
  },
];

describe("the Sessions tab in App", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const press = (b: HTMLElement | null | undefined) => act(async () => void b!.click());
  const views = () => qa('nav[aria-label="Project view"] button');
  const tab = (name: string) => views().find((t) => t.textContent === name)!;
  const selectedTab = () => views().find((t) => t.getAttribute("aria-current") === "page")?.textContent ?? null;
  const panelOf = (testid: string) => q(`[data-testid="${testid}"]`)!.closest<HTMLElement>("div.absolute.inset-0")!;
  const row = (name: string) => qa('[data-testid="wm-session-row"]').find((r) => r.getAttribute("data-name") === name)!;
  const barButtons = () => [...q('[data-testid="wm-session-bar"]')!.querySelectorAll("button")].map((b) => b.textContent);

  const activate = vi.fn((tmuxSession: string, windowIndex: number) => {
    useStore.setState((s) => ({ activeProjectName: tmuxSession, activeWindowByProject: { ...s.activeWindowByProject, [tmuxSession]: windowIndex }, navSeq: s.navSeq + 1, activeDraftId: null }));
    return Promise.resolve();
  });

  async function mountApp(on = true, overrides: Record<string, unknown> = {}, absent: string[] = []) {
    ({ api } = await installWithSwitch(on, {
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      workProject: () => Promise.resolve(projectData()),
      workItem: () => Promise.resolve(itemData()),
      artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }),
      workActivity: () => Promise.resolve({ rows: [], nextCursor: null }),
      agentsList: () => Promise.resolve([]),
      agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }),
      agentsTasks: () => Promise.resolve(fleet([runTask()], [endedTask()])),
      opencodeMessages: () => Promise.resolve(viewed([user("u1", "Send the weekly numbers."), ...turn().slice(1)])),
      tmuxNewWindow: () => Promise.resolve({ sessionId: null, windowIndex: 3, projects: [] }),
      ...overrides,
    }, absent));
    resetPackageAgentsForTest();
    act(() => {
      useStore.setState({
        loaded: true,
        onboardingForced: false,
        serverUrl: `https://${VALID_BOX}.boxes.mantaui.com`,
        boxId: VALID_BOX,
        boxToken: VALID_BOX,
        projects: PROJECTS as never,
        activeProjectName: "envie",
        activeWindowByProject: { envie: 0 },
        status: {},
        liveRunning: {},
        drafts: [],
        activeDraftId: null,
        refresh: (() => Promise.resolve()) as never,
        activateWindow: activate as never,
      });
    });
    h = mount(<App />);
    await h.flush();
    await h.flush();
  }
  const openSessions = async () => {
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    await press(tab("Sessions"));
    await h!.flush();
    await h!.flush();
  };

  beforeEach(() => {
    installDialogShim();
    localStorage.clear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mantaPreload = null;
    resetStore();
    activate.mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeWorkItem();
    endVisit("envie");
    resetInstructDrafts();
    clearSwitch();
    vi.restoreAllMocks();
  });

  it("the Sessions tab sits between Artifacts and File explorer, and is a page of the new shell: it opens no window", async () => {
    await mountApp();
    await openSessions();
    expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Artifacts", "Sessions", "File explorer"]);
    expect(selectedTab()).toBe("Sessions");
    expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
    expect(panelOf("chat-ses_envie").style.display).toBe("none");
    expect(activate).not.toHaveBeenCalled();
    expect(qa("section h2").map((h2) => h2.textContent)).toEqual(["Conversations", "Agent sessions", "Terminals"]);
  });

  it("Main and a chat you started open as conversations: Main under the project's Conversation tab, the other as its own window", async () => {
    await mountApp();
    await openSessions();
    await press(row("Envie"));
    await h!.flush();
    expect(selectedTab()).toBe("Conversation");
    expect(panelOf("chat-ses_envie").style.display).toBe("block");
    await press(tab("Sessions"));
    await h!.flush();
    await h!.flush();
    await press(row("Reader debugging"));
    await h!.flush();
    expect(activate).toHaveBeenLastCalledWith("envie", 1);
    expect(q('[data-testid="wm-project-bar"]')).toBeNull(); // another conversation is on screen with no project page over it
    expect(panelOf("chat-ses_other").style.display).toBe("block");
  });

  it("A5.4 New chat makes a new-session draft in the project's workspace; the draft is what the store's '+' makes", async () => {
    await mountApp();
    await openSessions();
    await press([...qa("button")].find((b) => b.textContent === "New chat"));
    const s = useStore.getState();
    expect(s.drafts.map((d) => d.mode)).toEqual([{ projectName: "envie" }]);
    expect(s.activeDraftId).toBe(s.drafts[0].id);
  });

  describe("a terminal", () => {
    const openTerminal = async () => {
      await openSessions();
      await press(row("zsh"));
      await h!.flush();
      await h!.flush();
    };

    it("opens today's terminal at full height under a bar of Chat and Close, in place of the project's tabs", async () => {
      await mountApp();
      await openTerminal();
      expect(activate).toHaveBeenLastCalledWith("envie", 2);
      expect(q('[data-testid="wm-project-bar"]')).toBeNull();
      expect(q('[data-screen="wm-sessions"]')).toBeNull();
      expect(q('[data-testid="wm-session-bar"] b')!.textContent).toBe("zsh");
      expect(q('[data-testid="wm-session-bar"]')!.textContent).toContain("Envie · Sessions");
      expect(q('[data-testid="wm-session-bar"]')!.textContent).toContain("/home/u/envie");
      expect(barButtons()).toEqual(["Envie · Sessions", "Chat", "Close"]);
      const term = q('[data-testid="terminal"]')!;
      expect(term.getAttribute("data-active")).toBe("true"); // the terminal pane itself, today's, is the one on screen
      expect(term.closest<HTMLElement>("div.absolute.inset-0")!.style.display).toBe("block");
    });

    it("the page stays over the terminal it opened (selecting that window does not close it)", async () => {
      await mountApp();
      await openTerminal();
      expect(q('[data-testid="wm-session-bar"]')).not.toBeNull();
      expect(useStore.getState().activeWindowByProject.envie).toBe(2);
    });

    it("Close goes back to the Sessions tab and the terminal window stays open and listed; the project's name does the same", async () => {
      await mountApp();
      await openTerminal();
      await press([...qa("button")].find((b) => b.textContent === "Close"));
      await h!.flush();
      await h!.flush();
      expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
      expect(selectedTab()).toBe("Sessions");
      expect(row("zsh")).toBeDefined();
      expect(useStore.getState().projects[0].windows.some((w) => w.index === 2)).toBe(true);
      await press(row("zsh"));
      await h!.flush();
      await press([...qa("button")].find((b) => b.textContent === "Envie · Sessions"));
      await h!.flush();
      await h!.flush();
      expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
    });

    it("Chat is the project's conversation", async () => {
      await mountApp();
      await openTerminal();
      await press([...qa("button")].find((b) => b.textContent === "Chat"));
      await h!.flush();
      await h!.flush();
      expect(selectedTab()).toBe("Conversation");
      expect(panelOf("chat-ses_envie").style.display).toBe("block");
    });

    it("a terminal that is closed from outside takes the view back to the list", async () => {
      await mountApp();
      await openTerminal();
      await act(async () => void useStore.setState({ projects: [{ ...PROJECTS[0], windows: PROJECTS[0].windows.slice(0, 2) }] as never }));
      await h!.flush();
      expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
    });

    it("a terminal the store can't select says why and stays on the list", async () => {
      await mountApp();
      await openSessions();
      activate.mockImplementationOnce(() => Promise.reject(new Error("tmux isn’t running")));
      await press(row("zsh"));
      await h!.flush();
      await h!.flush();
      expect(useStore.getState().appToasts.map((t) => t.message)).toEqual(["Couldn’t open the terminal: tmux isn’t running."]);
      expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
    });

    it("A5.4 New terminal creates a plain terminal window through the box and opens it as the terminal view", async () => {
      await mountApp();
      await openSessions();
      act(() => void useStore.setState({ projects: [{ ...PROJECTS[0], windows: [...PROJECTS[0].windows, { index: 3, name: "Terminal", active: false, paneCurrentPath: "/home/u/envie", opencodeSessionId: null }] }] as never }));
      await press([...qa("button")].find((b) => b.textContent === "New terminal"));
      await h!.flush();
      await h!.flush();
      expect(api.calls.tmuxNewWindow).toEqual([[{ sessionName: "envie", windowName: "Terminal", cwd: "/home/u/envie", chatMode: false }]]);
      expect(activate).toHaveBeenLastCalledWith("envie", 3);
      expect(q('[data-testid="wm-session-bar"] b')!.textContent).toBe("Terminal");
    });
  });

  describe("an agent session", () => {
    it("opens read-only in the same slot: its bar replaces the project's, it reads the session, and the page is not an aside of the chat", async () => {
      await mountApp();
      await openSessions();
      await press(row("Send duplicate-merge numbers to PostHog"));
      await h!.flush();
      await h!.flush();
      expect(q('[data-screen="wm-agent-session"]')).not.toBeNull();
      expect(q('[data-testid="wm-project-bar"]')).toBeNull(); // the session's own bar is the one on screen
      expect(api.calls.opencodeMessages.at(-1)).toEqual(["ses_210", { view: true }]);
      expect(barButtons()).toEqual(["Envie · Sessions", "Task #210", "Terminal", "Stop"]);
      expect(q('[data-testid="wm-instruct"] input')!.getAttribute("placeholder")).toBe("Tell Manta about #210…");
    });

    it("the project's name in its bar goes back to the Sessions tab", async () => {
      await mountApp();
      await openSessions();
      await press(row("Send duplicate-merge numbers to PostHog"));
      await h!.flush();
      await press([...qa("button")].find((b) => b.textContent === "Envie · Sessions"));
      await h!.flush();
      await h!.flush();
      expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
      expect(q('[data-screen="wm-agent-session"]')).toBeNull();
    });

    it("its Terminal button opens the project's terminal view", async () => {
      await mountApp();
      await openSessions();
      await press(row("Send duplicate-merge numbers to PostHog"));
      await h!.flush();
      await h!.flush();
      await press([...qa("button")].find((b) => b.textContent === "Terminal"));
      await h!.flush();
      await h!.flush();
      expect(barButtons()).toEqual(["Envie · Sessions", "Chat", "Close"]);
    });

    it("A5.3 Stop opens today's stop dialog; nothing is stopped until it is confirmed", async () => {
      await mountApp(true, { delegateStop: () => Promise.resolve({ ok: true }) });
      await openSessions();
      await press(row("Send duplicate-merge numbers to PostHog"));
      await h!.flush();
      await h!.flush();
      await press([...qa("button")].find((b) => b.textContent === "Stop"));
      expect(document.querySelector('dialog[data-testid="stop-dialog"]')!.hasAttribute("open")).toBe(true);
      expect(api.calls.delegateStop ?? []).toHaveLength(0);
    });
  });

  it("Home takes the page back from any of it", async () => {
    await mountApp();
    await openSessions();
    await press(row("Send duplicate-merge numbers to PostHog"));
    await h!.flush();
    await press(qa("nav button").find((b) => /^Home/.test(b.textContent ?? "")));
    await h!.flush();
    expect(q('[data-screen="wm-agent-session"]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).not.toBeNull();
  });

  it("E1: a transport that can't list the box's sessions has no Sessions tab", async () => {
    await mountApp(true, {}, ["agentsTasks"]);
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Artifacts", "File explorer"]);
  });

  it("with the switch off none of it exists: no project bar, no Sessions tab, no session reads", async () => {
    await mountApp(false);
    expect(q('[data-testid="wm-project-bar"]')).toBeNull();
    expect(q('[data-screen="wm-sessions"]')).toBeNull();
    expect(q('[data-testid="wm-session-bar"]')).toBeNull();
    expect(document.querySelector('dialog[data-testid="wm-decision-context"]')).toBeNull(); // the decision Context panel is the new shell's only
    expect(api.calls.tmuxNewWindow ?? []).toHaveLength(0);
    expect(panelOf("chat-ses_envie").style.display).toBe("block");
  });
});
