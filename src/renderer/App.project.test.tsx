// @vitest-environment jsdom
//
// The project's page inside App (UI build plan A2.6, rows 3 and 5, P2): a project card or rail row opens its Overview; the Conversation tab is today's chat panel (kept mounted, so what was typed
// in it is still there) and File explorer is today's Explorer; selecting any other window closes the page, selecting the project's own does not; with the switch off nothing of this exists.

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
import { art, countsData, homeData } from "./work/homeFixtures";
import { itemData, projectData } from "./work/projectFixtures";
import { closeArtifactContext } from "./work/artifactPanelStore";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();

// The chat pane is a stub with one draft box: this file is about how App routes to it and keeps it.
vi.mock("./ChatPanel", () => ({ ChatPanel: (p: { sessionId: string }) => <div data-testid={`chat-${p.sessionId}`}><textarea data-testid={`draft-${p.sessionId}`} defaultValue="" /></div> }));
vi.mock("./Terminal", () => ({ Terminal: () => <div data-testid="terminal" /> }));
vi.mock("./RoutinesRoot", () => ({ RoutinesRoot: () => <div data-testid="routines" /> }));
vi.mock("./ArtifactsPanel", () => ({ ArtifactsPanel: () => <aside data-testid="artifacts" /> }));
vi.mock("./TaskSidePanel", () => ({ TaskSidePanel: () => <aside data-testid="task-panel" /> }));
vi.mock("./agents/AgentsRoot", () => ({ AgentsRoot: () => <div data-testid="agents-root" /> }));

const { App } = await import("./App");
const explorerStore = await import("./explorer/explorerStore");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";
const PROJECTS = [
  {
    tmuxSession: "envie",
    defaultCwd: "/home/u/envie",
    attached: false,
    windows: [
      { index: 0, name: "Manta", active: true, paneCurrentPath: "/home/u/envie", opencodeSessionId: "ses_envie" },
      { index: 1, name: "Reader debugging", active: false, paneCurrentPath: "/home/u/envie", opencodeSessionId: "ses_other" },
    ],
  },
];

describe("a project's page in App", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const press = (b: HTMLElement | null) => act(async () => void b!.click());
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
    clearSwitch();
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
    await mountApp(true, { agentsOpenProjectChat: () => Promise.reject(new Error("its folder couldn't be found")) });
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

  it("with the switch off none of it exists: no project bar, no rail, no project reads, no task panel", async () => {
    await mountApp(false);
    expect(document.documentElement.hasAttribute("data-ui")).toBe(false);
    expect(q('[data-testid="wm-project-bar"]')).toBeNull();
    expect(q('[data-testid="wm-rail-project"]')).toBeNull();
    expect(document.querySelector('dialog[data-testid="wm-task-panel"]')).toBeNull();
    for (const k of ["workHome", "workCounts", "workProject", "workActivity", "workItem", "workLooked"]) expect(api.calls[k] ?? [], k).toHaveLength(0);
    expect(panelOf("chat-ses_envie").style.display).toBe("block");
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
      await mountApp(true, { artifactsAll: serve(BOX) });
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
      await mountApp(true, { artifactsAll: serve(BOX) });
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
      await mountApp(true, { artifactsAll: serve(BOX), workHome: () => Promise.resolve(homeData()) });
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
      expect(rows.findIndex((t) => /^Artifacts/.test(t))).toBeLessThan(rows.findIndex((t) => /^Schedules/.test(t)));
      await press(rail(/^Home/)!);
      await h!.flush();
      expect(q('[data-screen="wm-artifacts-all"]')).toBeNull();
      expect(q('[data-screen="wm-home"]')).not.toBeNull();
    });

    it("the artifact panels are mounted once for the whole app: a title opens its Context", async () => {
      await mountApp(true, { artifactsAll: serve(BOX), artifactsGet: () => Promise.resolve({ row: BOX[0], body: "b", context: null, availability: "available" }) });
      await press(rail(/^Artifacts/)!);
      await h!.flush();
      await press(q('[data-testid="wm-artifact"] .wm-atitle'));
      await h!.flush();
      await h!.flush();
      expect(document.querySelectorAll('dialog[data-testid="wm-artifact-context"]')).toHaveLength(1);
      expect(document.querySelector('dialog[data-testid="wm-artifact-context"]')!.hasAttribute("open")).toBe(true);
    });

    it("a box that can't list artifacts has no Artifacts row and no tab: nothing leads to nothing", async () => {
      await mountApp(true, {}, ["artifactsAll"]);
      expect(rail(/^Artifacts/)).toBeUndefined();
      await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
      await h!.flush();
      expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Sessions", "File explorer"]);
    });

    it("with the switch off there is no Artifacts row, no screen and no panel, and nothing is read", async () => {
      await mountApp(false);
      expect(rail(/^Artifacts/)).toBeUndefined();
      expect(document.querySelector('dialog[data-testid="wm-artifact-context"]')).toBeNull();
      expect(document.querySelector('dialog[data-testid="wm-artifact-read"]')).toBeNull();
      expect(api.calls.artifactsAll ?? []).toHaveLength(0);
    });
  });
});
