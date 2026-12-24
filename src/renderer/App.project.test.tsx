// @vitest-environment jsdom
//
// The project's page inside App (UI build plan A2.6, rows 3 and 5, P2): a project card or rail row opens its Overview; the Conversation tab is today's chat panel (kept mounted, so what was typed
// in it is still there) and File explorer is today's Explorer; selecting any other window closes the page, selecting the project's own does not; with the switch off nothing of this exists.
// Its Artifacts tab (P3) and Sessions tab (P5: the list, an agent's read-only view, today's terminal under its own bar) are the last two describes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installCanvasStub, mount, resetStore, type Harness, type MockApi } from "./testHarness";
import { pairEnvie } from "./work/appTestSupport";
import { useStore } from "./store";
import { resetPackageAgentsForTest } from "./packageAgents";
import { installWork } from "./work/conversationTestSupport";
import { installDialogShim } from "./work/dialogShim";
import { closeWorkItem } from "./work/taskPanelStore";
import { resetInstructDrafts } from "./work/instructDraft";
import { endVisit } from "./work/projectVisit";
import { pushPingToast, resetPingToasts } from "./work/pingToasts";
import { art, countsData, homeData, needsData } from "./work/homeFixtures";
import { itemData, projectData } from "./work/projectFixtures";
import { closeArtifactContext } from "./work/artifactPanelStore";
import { endedTask, fleet, runTask } from "./work/sessionFixtures";
import { viewed } from "./testRunViews";
import { turn, user } from "./work/stepsFixtures";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();

// The chat pane is a stub with one draft box: this file is about how App routes to it and keeps it.
vi.mock("./ChatPanel", () => ({ ChatPanel: (p: { sessionId: string }) => <div data-testid={`chat-${p.sessionId}`}><textarea data-testid={`draft-${p.sessionId}`} defaultValue="" /></div> }));
vi.mock("./Terminal", () => ({ Terminal: (p: { active: boolean }) => <div data-testid="terminal" data-active={String(p.active)} /> }));

const { App } = await import("./App");
const explorerStore = await import("./explorer/explorerStore");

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

describe("a project's page in App", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const press = (b: HTMLElement | null | undefined) => act(async () => void b!.click());
  const views = () => [...h!.container.querySelectorAll<HTMLElement>('nav[aria-label="Project view"] button')];
  const tab = (name: string) => views().find((t) => t.textContent === name)!;
  const selectedTab = () => views().find((t) => t.getAttribute("aria-current") === "page")?.textContent ?? null;
  /** The always-mounted wrapper App puts around a pane: its display says whether the pane is on screen. */
  const panelOf = (testid: string) => q(`[data-testid="${testid}"]`)!.closest<HTMLElement>("div.absolute.inset-0")!;

  /** The window the store selects, as the real action does it: the active window moves and the navigation counter bumps. */
  const activate = vi.fn((tmuxSession: string, windowIndex: number) => {
    useStore.setState((s) => ({ activeProjectName: tmuxSession, activeWindowByProject: { ...s.activeWindowByProject, [tmuxSession]: windowIndex }, navSeq: s.navSeq + 1, activeDraftId: null }));
    return Promise.resolve();
  });

  async function mountApp(overrides: Record<string, unknown> = {}, absent: string[] = []) {
    ({ api } = await installWork({
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      workProject: () => Promise.resolve(projectData()),
      workItem: () => Promise.resolve(itemData()),
      artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }),
      workActivity: () => Promise.resolve({ rows: [], nextCursor: null }),
      agentsList: () => Promise.resolve([]),
      agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }),
      ...overrides,
    }, absent));
    resetPackageAgentsForTest();
    act(() => pairEnvie(PROJECTS, activate));
    h = mount(<App />);
    await h.flush();
    await h.flush();
  }

  beforeEach(() => {
    installDialogShim();
    localStorage.clear();
    explorerStore.resetExplorerStore();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mantaPreload = null;
    resetStore();
    activate.mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeWorkItem();
    closeArtifactContext();
    endVisit("envie");
    resetInstructDrafts();
    vi.restoreAllMocks();
  });

  it("a project card on Home opens that project's Overview: the project's top bar over the page, Overview selected, the chat panel stepped aside", async () => {
    await mountApp();
    expect(q('[data-screen="wm-home"]')).not.toBeNull();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    expect(q('[data-screen="wm-project"]')).not.toBeNull();
    expect(q('[data-testid="wm-project-bar"] b')!.textContent).toBe("Envie");
    expect(selectedTab()).toBe("Overview");
    expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Artifacts", "Sessions", "File explorer"]);
    expect(panelOf("chat-ses_envie").style.display).toBe("none");
    expect(api.calls.agentsOpenProjectChat ?? []).toHaveLength(0); // the Overview opens no window
    expect(api.calls.workProject[0][0]).toEqual({ project: "envie" });
  });

  it("a project row of the rail opens the same page, and marks itself", async () => {
    await mountApp();
    await press(q('[data-testid="wm-rail-project"][data-slug="leasebot"]'));
    await h!.flush();
    expect(q('[data-testid="wm-project-bar"] b')!.textContent).toBe("Leasebot");
    expect(q('[data-testid="wm-rail-project"][data-slug="leasebot"]')!.getAttribute("aria-current")).toBe("page");
    expect(q('[data-testid="wm-rail-project"][data-slug="envie"]')!.hasAttribute("aria-current")).toBe(false);
  });

  it("returning to a project from the rail or a Home card opens the tab it was left on; a project never opened goes to its Overview", async () => {
    await mountApp();
    await press(q('[data-testid="wm-rail-project"][data-slug="envie"]'));
    await h!.flush();
    expect(selectedTab()).toBe("Overview"); // a first visit
    await press(tab("Conversation"));
    await h!.flush();
    expect(selectedTab()).toBe("Conversation");
    await press(q('[data-testid="wm-rail-project"][data-slug="leasebot"]'));
    await h!.flush();
    expect(selectedTab()).toBe("Overview"); // another project, also a first visit: it did not inherit Envie's tab
    await press(tab("Sessions"));
    await h!.flush();
    activate.mockClear();
    await press(q('[data-testid="wm-rail-project"][data-slug="envie"]'));
    await h!.flush();
    expect(selectedTab()).toBe("Conversation");
    expect(activate).toHaveBeenCalledWith("envie", 0); // its window was selected, as the tab itself does
    expect(panelOf("chat-ses_envie").style.display).toBe("block");
    await press(q('[data-testid="wm-rail-project"][data-slug="leasebot"]'));
    await h!.flush();
    expect(selectedTab()).toBe("Sessions");
    await press([...h!.container.querySelectorAll<HTMLElement>("nav button")].find((b) => /^Home/.test(b.textContent ?? ""))!);
    await h!.flush();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    expect(selectedTab()).toBe("Conversation");
  });

  it("a notification that names only the project opens its Overview, not the tab the project was left on", async () => {
    await mountApp();
    await press(q('[data-testid="wm-rail-project"][data-slug="envie"]'));
    await h!.flush();
    await press(tab("Sessions"));
    await h!.flush();
    await press([...h!.container.querySelectorAll<HTMLElement>("nav button")].find((b) => /^Home/.test(b.textContent ?? ""))!);
    await h!.flush();
    act(() => pushPingToast({ id: "failure-j9", kind: "failure", title: "Envie: a check failed", body: "Nobody has picked it up.", action: "Open", target: { kind: "failure", itemId: null, number: null, runId: "j9" }, project: "envie", ttl: null }));
    await h!.flush();
    await press(q('[data-testid="wm-toast"] .wm-btn'));
    await h!.flush();
    expect(q('[data-testid="wm-project-bar"] b')!.textContent).toBe("Envie");
    expect(selectedTab()).toBe("Overview"); // not the Sessions tab it was left on
    resetPingToasts();
  });

  it("A2.6 Conversation is today's chat panel and keeps what was typed; coming back to Overview and again changes nothing in it", async () => {
    await mountApp();
    const draft = q('[data-testid="draft-ses_envie"]') as HTMLTextAreaElement;
    draft.value = "a half-written message";
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    await press(tab("Conversation"));
    await h!.flush();
    expect(api.calls.agentsOpenProjectChat.at(-1)![0]).toEqual({ project: "envie" });
    expect(activate).toHaveBeenCalledWith("envie", 0);
    expect(selectedTab()).toBe("Conversation"); // the page stays: it was the project's own window that was selected
    expect(q('[data-screen="wm-project"]')).toBeNull();
    expect(panelOf("chat-ses_envie").style.display).toBe("block");
    expect(q('[data-testid="draft-ses_envie"]')).toBe(draft); // the same panel, not a new one
    expect(draft.value).toBe("a half-written message");
    await press(tab("Overview"));
    await h!.flush();
    expect(q('[data-screen="wm-project"]')).not.toBeNull();
    expect(q('[data-testid="draft-ses_envie"]')).toBe(draft);
    await press(tab("Conversation"));
    await h!.flush();
    expect((q('[data-testid="draft-ses_envie"]') as HTMLTextAreaElement).value).toBe("a half-written message");
  });

  it("what was typed in the instruct box is still there after another tab, Home, or another project", async () => {
    await mountApp();
    const typeInto = (text: string) =>
      act(() => {
        const input = q('[data-testid="wm-instruct"] input') as HTMLInputElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const typed = () => (q('[data-testid="wm-instruct"] input') as HTMLInputElement | null)?.value ?? null;
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    typeInto("tell Manta to move the waiting tasks to Sonnet");
    await press(tab("Conversation"));
    await h!.flush();
    expect(typed()).toBeNull(); // the Overview (and its box) is not drawn on the Conversation tab
    await press(tab("Overview"));
    await h!.flush();
    expect(typed()).toBe("tell Manta to move the waiting tasks to Sonnet");
    await press([...h!.container.querySelectorAll<HTMLElement>("nav button")].find((b) => /^Home/.test(b.textContent ?? ""))!);
    await h!.flush();
    await press(q('[data-testid="wm-rail-project"][data-slug="leasebot"]'));
    await h!.flush();
    expect(typed()).toBe(""); // Leasebot's own line
    await press(q('[data-testid="wm-rail-project"][data-slug="envie"]'));
    await h!.flush();
    expect(typed()).toBe("tell Manta to move the waiting tasks to Sonnet");
  });

  it("a Conversation that can't be opened says why in a toast and the page stays on the Overview", async () => {
    await mountApp({ agentsOpenProjectChat: () => Promise.reject(new Error("its folder couldn't be found")) });
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    await press(tab("Conversation"));
    await h!.flush();
    expect(useStore.getState().appToasts.map((t) => t.message)).toEqual(["Couldn’t open Envie: its folder couldn't be found."]);
    expect(selectedTab()).toBe("Overview");
    expect(tab("Conversation").hasAttribute("disabled")).toBe(false);
  });

  it("File explorer is today's Explorer, open and expanded over the project's chat; leaving the tab closes it", async () => {
    await mountApp();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    await press(tab("File explorer"));
    await h!.flush();
    expect(selectedTab()).toBe("File explorer");
    expect(explorerStore.shownRightPanel("ses_envie")).toBe("explorer");
    expect(explorerStore.getExplorerSession("ses_envie").expanded).toBe(true);
    await press(tab("Conversation"));
    await h!.flush();
    expect(explorerStore.shownRightPanel("ses_envie")).toBe("none");
    await press(tab("Overview"));
    await h!.flush();
    expect(selectedTab()).toBe("Overview");
  });

  it("selecting another window closes the page; Home does too", async () => {
    await mountApp();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    await press(tab("Conversation"));
    await h!.flush();
    expect(selectedTab()).toBe("Conversation");
    await act(async () => void (await useStore.getState().activateWindow("envie", 1)));
    await h!.flush();
    expect(q('[data-testid="wm-project-bar"]')).toBeNull(); // the other conversation is on screen, with no project page over it
    expect(panelOf("chat-ses_other").style.display).toBe("block");
  });

  it("Open on the Overview shows the project's conversation even when its window is the one already selected (a handoff keeps the window)", async () => {
    await mountApp({
      agentsNeedsYou: () => Promise.resolve(needsData({ chatPermissions: [{ id: "per_1", sessionId: "ses_envie", project: "envie", chatTitle: "Manta", permission: "bash", target: "npm test", askedAt: 1 }] })),
    });
    await press(q('[data-testid="wm-rail-project"][data-slug="envie"]'));
    await h!.flush();
    await press(tab("Conversation")); // the project's window has been opened once
    await h!.flush();
    await press(tab("Overview"));
    await h!.flush();
    await press(q('[data-testid="wm-other-need"] button'));
    await h!.flush();
    expect(selectedTab()).toBe("Conversation");
    expect(panelOf("chat-ses_envie").style.display).not.toBe("none");
  });

  it("the Home row leaves the project page for Home", async () => {
    await mountApp();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    await press([...h!.container.querySelectorAll<HTMLElement>("nav button")].find((b) => /^Home/.test(b.textContent ?? ""))!);
    await h!.flush();
    expect(q('[data-testid="wm-project-bar"]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).not.toBeNull();
  });

  it("the task panel is mounted once for the whole app: a row of the Overview opens it", async () => {
    await mountApp();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h!.flush();
    await press(q('[data-testid="wm-activity-row"][data-phase="now"] button'));
    await h!.flush();
    expect(document.querySelector('dialog[data-testid="wm-task-panel"]')!.hasAttribute("open")).toBe(true);
    expect(document.querySelectorAll('dialog[data-testid="wm-task-panel"]')).toHaveLength(1);
  });


  describe("Artifacts (P3)", () => {
    const T = Date.now();
    const ENVIE = [art({ id: "a1", title: "TestFlight notes", createdAt: T - 1000 }), art({ id: "a2", kind: "file", action: "download", title: "Templates", ready: false, createdAt: T - 2000 })];
    const BOX = [...ENVIE, art({ id: "r1", project: "ronda", projectName: "Ronda", title: "Release note", createdAt: T - 3000 })];
    const serve = (rows: typeof BOX) => (i?: { projects?: string[] }) => {
      const r = rows.filter((x) => !i?.projects?.length || i.projects.includes(x.project));
      return Promise.resolve({ rows: r, nextCursor: null, counts: { byProject: { envie: 2, ronda: 1 }, byKind: { text: r.filter((x) => x.kind === "text").length, link: 0, file: r.filter((x) => x.kind === "file").length, report: 0 } } });
    };
    const rail = (label: RegExp) => [...h!.container.querySelectorAll<HTMLElement>("nav.wm-side button")].find((b) => label.test(b.textContent ?? ""));

    it("a project's Artifacts tab is a page of the new shell like Overview: no window is opened for it, and it lists that project's artifacts", async () => {
      await mountApp({ artifactsAll: serve(BOX) });
      await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
      await h!.flush();
      await press(tab("Artifacts"));
      await h!.flush();
      await h!.flush();
      expect(selectedTab()).toBe("Artifacts");
      expect(api.calls.agentsOpenProjectChat ?? []).toHaveLength(0);
      expect(q('[data-screen="wm-artifacts-project"]')).not.toBeNull();
      expect(q('[data-screen="wm-project"]')).toBeNull();
      expect(panelOf("chat-ses_envie").style.display).toBe("none");
      expect(api.calls.artifactsAll.at(-1)![0]).toEqual({ projects: ["envie"] });
      expect([...h!.container.querySelectorAll('[data-testid="wm-artifact"] .wm-atitle')].map((t) => t.textContent)).toEqual(["TestFlight notes", "Templates"]);
    });

    it("Conversation from the Artifacts tab opens the project's window first, and the page goes back to Overview", async () => {
      await mountApp({ artifactsAll: serve(BOX) });
      await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
      await press(tab("Artifacts"));
      await h!.flush();
      await press(tab("Conversation"));
      await h!.flush();
      expect(api.calls.agentsOpenProjectChat.at(-1)![0]).toEqual({ project: "envie" });
      expect(selectedTab()).toBe("Conversation");
      expect(panelOf("chat-ses_envie").style.display).toBe("block");
      await press(tab("Artifacts"));
      await h!.flush();
      expect(q('[data-screen="wm-artifacts-project"]')).not.toBeNull();
      await press(tab("Overview"));
      await h!.flush();
      expect(q('[data-screen="wm-project"]')).not.toBeNull();
    });

    it("the Artifacts row under Workspace opens the global screen across projects; Home takes the page back", async () => {
      await mountApp({ artifactsAll: serve(BOX), workHome: () => Promise.resolve(homeData()) });
      expect(rail(/^Artifacts/)).toBeDefined();
      await press(rail(/^Artifacts/)!);
      await h!.flush();
      await h!.flush();
      expect(q('[data-screen="wm-artifacts-all"]')).not.toBeNull();
      expect(q('[data-screen="wm-home"]')).toBeNull();
      expect(rail(/^Artifacts/)!.getAttribute("aria-current")).toBe("page");
      expect([...h!.container.querySelectorAll('[data-testid="wm-artifact"] .wm-aproj')].map((p) => p.textContent)).toEqual(["Envie", "Envie", "Ronda"]);
      // the rail lists Team, Artifacts, Schedules in that order
      const rows = [...h!.container.querySelectorAll<HTMLElement>("nav.wm-side button")].map((b) => b.textContent ?? "");
      expect(rows.findIndex((t) => /^Team/.test(t))).toBeLessThan(rows.findIndex((t) => /^Artifacts/.test(t)));
      expect(rows.findIndex((t) => /^Artifacts/.test(t))).toBeLessThan(rows.findIndex((t) => /^Routines/.test(t)));
      await press(rail(/^Home/)!);
      await h!.flush();
      expect(q('[data-screen="wm-artifacts-all"]')).toBeNull();
      expect(q('[data-screen="wm-home"]')).not.toBeNull();
    });

    it("the artifact panels are mounted once for the whole app: a title opens its Context", async () => {
      await mountApp({ artifactsAll: serve(BOX), artifactsGet: () => Promise.resolve({ row: BOX[0], body: "b", context: null, availability: "available" }) });
      await press(rail(/^Artifacts/)!);
      await h!.flush();
      await press(q('[data-testid="wm-artifact"] .wm-atitle'));
      await h!.flush();
      await h!.flush();
      expect(document.querySelectorAll('dialog[data-testid="wm-artifact-context"]')).toHaveLength(1);
      expect(document.querySelector('dialog[data-testid="wm-artifact-context"]')!.hasAttribute("open")).toBe(true);
    });

    it("a box that can't list artifacts has no Artifacts row and no tab: nothing leads to nothing", async () => {
      await mountApp({}, ["artifactsAll"]);
      expect(rail(/^Artifacts/)).toBeUndefined();
      await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
      await h!.flush();
      expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Sessions", "File explorer"]);
    });
  });

  describe("Sessions (P5)", () => {
    beforeEach(() => {
      act(() => void useStore.setState({ appToasts: [] }));
    });
    const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
    const row = (name: string) => qa('[data-testid="wm-session-row"]').find((r) => r.getAttribute("data-name") === name)!;
    const barButtons = () => [...q('[data-testid="wm-session-bar"]')!.querySelectorAll("button")].map((b) => b.textContent);
    // the project's windows include a terminal here; the box lists its sessions and reads one's transcript
    const mountSessions = (overrides: Record<string, unknown> = {}, absent: string[] = []) =>
      mountApp({
        agentsTasks: () => Promise.resolve(fleet([runTask()], [endedTask()])),
        opencodeMessages: () => Promise.resolve(viewed([user("u1", "Send the weekly numbers."), ...turn().slice(1)])),
        tmuxNewWindow: () => Promise.resolve({ sessionId: null, windowIndex: 3, projects: [] }),
        ...overrides,
      }, absent);
    const openSessions = async () => {
      await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
      await h!.flush();
      await press(tab("Sessions"));
      await h!.flush();
      await h!.flush();
    };
    it("the Sessions tab sits between Artifacts and File explorer, and is a page of the new shell: it opens no window", async () => {
      await mountSessions();
      await openSessions();
      expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Artifacts", "Sessions", "File explorer"]);
      expect(selectedTab()).toBe("Sessions");
      expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
      expect(panelOf("chat-ses_envie").style.display).toBe("none");
      expect(activate).not.toHaveBeenCalled();
      expect(qa("section h2").map((h2) => h2.textContent)).toEqual(["Conversations", "Agent sessions", "Terminals"]);
    });

    it("Main and a chat you started open as conversations: Main under the project's Conversation tab, the other as its own window", async () => {
      await mountSessions();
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
      await mountSessions();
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
        await mountSessions();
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
        await mountSessions();
        await openTerminal();
        expect(q('[data-testid="wm-session-bar"]')).not.toBeNull();
        expect(useStore.getState().activeWindowByProject.envie).toBe(2);
      });

      it("Close goes back to the Sessions tab and the terminal window stays open and listed; the project's name does the same", async () => {
        await mountSessions();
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
        await mountSessions();
        await openTerminal();
        await press([...qa("button")].find((b) => b.textContent === "Chat"));
        await h!.flush();
        await h!.flush();
        expect(selectedTab()).toBe("Conversation");
        expect(panelOf("chat-ses_envie").style.display).toBe("block");
      });

      it("a terminal that is closed from outside takes the view back to the list", async () => {
        await mountSessions();
        await openTerminal();
        await act(async () => void useStore.setState({ projects: [{ ...PROJECTS[0], windows: PROJECTS[0].windows.slice(0, 2) }] as never }));
        await h!.flush();
        expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
      });

      it("a terminal the store can't select says why and stays on the list", async () => {
        await mountSessions();
        await openSessions();
        activate.mockImplementationOnce(() => Promise.reject(new Error("tmux isn’t running")));
        await press(row("zsh"));
        await h!.flush();
        await h!.flush();
        expect(useStore.getState().appToasts.map((t) => t.message)).toEqual(["Couldn’t open the terminal: tmux isn’t running."]);
        expect(q('[data-screen="wm-sessions"]')).not.toBeNull();
      });

      it("A5.4 New terminal creates a plain terminal window through the box and opens it as the terminal view", async () => {
        await mountSessions();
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
        await mountSessions();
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
        await mountSessions();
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
        await mountSessions();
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
        await mountSessions({ delegateStop: () => Promise.resolve({ ok: true }) });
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
      await mountSessions();
      await openSessions();
      await press(row("Send duplicate-merge numbers to PostHog"));
      await h!.flush();
      await press(qa("nav button").find((b) => /^Home/.test(b.textContent ?? "")));
      await h!.flush();
      expect(q('[data-screen="wm-agent-session"]')).toBeNull();
      expect(q('[data-screen="wm-home"]')).not.toBeNull();
    });

    it("E1: a transport that can't list the box's sessions has no Sessions tab", async () => {
      await mountSessions({}, ["agentsTasks"]);
      await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
      await h!.flush();
      expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Artifacts", "File explorer"]);
    });
  });
});
