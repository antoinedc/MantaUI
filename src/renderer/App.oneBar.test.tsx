// @vitest-environment jsdom
//
// ONE top bar. A project's Conversation tab used to stack the chat's header (workspace / session title, branch chip, context meter, the two toggles and the "…" menu) under the project's bar
// (Projects / Envie and the tabs); its File explorer tab stacked the Explorer's top bar the same way. Now the project's bar holds all of it (`work/wmBarSlots.tsx`): the title and the branch after
// "Projects / Envie", the controls after the tabs. A chat that is not under a project's page (Manta's, an agent's, a window opened from the rail) keeps its own header; on the narrow layout that
// header carries the ≡ so no thin bar sits above it. Drives the real <App/>, <SessionHeader/> and <ExplorerSplit/>; the chat panel around the header is a stub.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installCanvasStub, mount, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";
import { resetPackageAgentsForTest } from "./packageAgents";
import { installWork } from "./work/conversationTestSupport";
import { installDialogShim } from "./work/dialogShim";
import { resetInstructDrafts } from "./work/instructDraft";
import { endVisit } from "./work/projectVisit";
import { art, countsData, homeData } from "./work/homeFixtures";
import { projectData } from "./work/projectFixtures";
import { NARROW_QUERY } from "./shell/WmNarrow";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();

const LONG_TITLE = "Item 141 ready for review: the pulse follow-through, with the reader timeouts and the retry budget written up";

// The chat pane is the real header over a stub body: this file is about where the header is drawn.
vi.mock("./ChatPanel", async () => {
  const { SessionHeader } = await import("./SessionHeader");
  return {
    ChatPanel: (p: { sessionId: string; tmuxSession: string | null; winName: string | null; windowIndex: number | null }) => (
      <div data-testid={`chat-${p.sessionId}`}>
        <SessionHeader
          sessionId={p.sessionId}
          branch="feat/pulse-followthrough"
          ctxBreakdown={{ freshInput: 9000, cacheRead: 0, cacheWrite: 0, totalInput: 9000, pct: 10, hasLimit: true, segments: [{ kind: "fresh", pct: 10 }] } as never}
          ctxLimit={90_000}
          staleCache={{ isStale: false, idleMs: 0, staleTokens: 0 } as never}
          modelName="Sonnet 5.5"
          hasSession={p.tmuxSession != null && p.windowIndex != null}
          onFork={() => {}}
          onCompact={() => {}}
          onClear={() => {}}
          onDelete={() => {}}
          breadcrumb={{ project: "manta-agents", window: p.winName }}
          mode="chat"
          onModeChange={() => {}}
          artifactsOpen={false}
          onToggleArtifacts={() => {}}
        />
        <textarea data-testid={`draft-${p.sessionId}`} defaultValue="" />
      </div>
    ),
  };
});
vi.mock("./Terminal", () => ({ Terminal: () => <div data-testid="terminal" /> }));
vi.mock("./ArtifactsPanel", () => ({ ArtifactsPanel: () => <aside data-testid="artifacts" /> }));

const { App } = await import("./App");
const explorerStore = await import("./explorer/explorerStore");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";
const PROJECTS = [
  {
    tmuxSession: "envie",
    defaultCwd: "/home/u/envie",
    attached: false,
    windows: [
      { index: 0, name: LONG_TITLE, active: true, paneCurrentPath: "/home/u/envie", opencodeSessionId: "ses_envie" },
      { index: 1, name: "Reader debugging", active: false, paneCurrentPath: "/home/u/envie", opencodeSessionId: "ses_other" },
    ],
  },
];

/** A matchMedia that answers "narrow" as the test says (the layout under 760 px). */
function narrowMedia(narrow: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === NARROW_QUERY ? narrow : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
}

describe("one top bar", () => {
  let h: Harness | null = null;
  const realMedia = window.matchMedia;
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const press = (b: HTMLElement | null | undefined) => act(async () => void b!.click());
  const bar = () => q('[data-testid="wm-project-bar"]')!;
  const tab = (name: string) => qa('nav[aria-label="Project view"] button').find((t) => t.textContent === name)!;
  /** every header a person can see stacked at the top of the main area: the project's bar, the conversation's header, the Explorer's top bar, the thin ≡ bar */
  const shown = (e: Element) => e.closest('[style*="display: none"]') == null; // the conversations stay mounted behind the one on screen, hidden
  const headers = () => qa('[data-testid="wm-project-bar"], .manta-session-header, .manta-explorer-top, .wm-narrow-bar').filter(shown);
  const label = (el: Element) => el.getAttribute("aria-label") ?? el.textContent ?? "";

  async function mountApp(opened: "project" | "none" = "project") {
    // "project": the project's page is open (on its Overview); "none": a conversation is on screen with no project page over it
    await installWork({
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      workProject: () => Promise.resolve(projectData()),
      artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }),
      artifactsAll: () => Promise.resolve({ rows: [art({})], nextCursor: null, counts: { byProject: {}, byKind: {}, total: 1 } }),
      workActivity: () => Promise.resolve({ rows: [], nextCursor: null }),
      agentsList: () => Promise.resolve([]),
      agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }),
    });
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
        // as the real action does it: the active window moves and the navigation counter bumps (which closes the project's page unless the window is its own)
        activateWindow: ((tmuxSession: string, windowIndex: number) => {
          useStore.setState((st) => ({ activeProjectName: tmuxSession, activeWindowByProject: { ...st.activeWindowByProject, [tmuxSession]: windowIndex }, navSeq: st.navSeq + 1, activeDraftId: null }));
          return Promise.resolve();
        }) as never,
      });
    });
    h = mount(<App />);
    await h.flush();
    await h.flush();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]'));
    await h.flush();
    if (opened === "none") {
      // another window of the project is selected from outside: the project's page closes and that conversation is on screen, with no project bar over it
      await press(tab("Conversation"));
      await act(async () => void (await useStore.getState().activateWindow("envie", 1)));
      await h.flush();
    }
  }

  beforeEach(() => {
    installDialogShim();
    localStorage.clear();
    explorerStore.resetExplorerStore();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mantaPreload = null;
    resetStore();
    narrowMedia(false);
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    endVisit("envie");
    resetInstructDrafts();
    window.matchMedia = realMedia;
    vi.restoreAllMocks();
  });

  describe("a project's Conversation tab", () => {
    it("draws the project's bar and nothing under it: the conversation's header is not a second bar", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      expect(tab("Conversation").getAttribute("aria-current")).toBe("page");
      expect(q('[data-testid="chat-ses_envie"]')).not.toBeNull(); // the conversation is on screen
      expect(qa(".manta-session-header")).toEqual([]);
      expect(headers()).toEqual([bar()]);
    });

    it("the bar reads Projects / Envie / <the session's title>, with the branch right after it and no workspace prefix", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      const lead = q('[data-testid="wm-bar-lead"]')!;
      const title = lead.querySelector<HTMLElement>(".wm-bar-title")!;
      expect(title.textContent).toBe(LONG_TITLE);
      expect(title.getAttribute("title")).toBe(LONG_TITLE); // cut with an ellipsis (CSS): the whole text is in the tooltip
      expect(bar().textContent).not.toContain("manta-agents"); // the tmux workspace is internal; the project is in the breadcrumb already
      expect(bar().querySelector("b")!.textContent).toBe("Envie");
      const crumbs = [...bar().querySelectorAll<HTMLElement>(".wm-top-lead > .wm-crumb, .wm-top-lead > b, .wm-bar-title")].map((e) => e.textContent);
      expect(crumbs).toEqual(["Projects", "/", "Envie", LONG_TITLE]);
      const branch = [...lead.children].find((e) => /feat\/pulse-followthrough/.test(e.textContent ?? ""))!;
      expect(branch).toBeTruthy();
      expect(title.compareDocumentPosition(branch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("every control of the old header is in the bar, after the tabs: the context meter, the explorer toggle, the side-panel toggle and the … menu", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      const nav = bar().querySelector("nav")!;
      const controls = q('[data-testid="wm-bar-controls"]')!;
      const inside = [...controls.querySelectorAll<HTMLElement>("button")];
      expect(inside.map((b) => b.className.match(/manta-ctx-pill|manta-explorer-toggle|manta-session-menu-trigger/)?.[0] ?? label(b))).toEqual(["manta-ctx-pill", "manta-explorer-toggle", "Show artifacts", "manta-session-menu-trigger"]);
      expect(controls.querySelector(".manta-ctx-pill")!.textContent).toContain("10%");
      for (const b of inside) expect(nav.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING, label(b)).toBeTruthy();
      expect(bar().contains(controls)).toBe(true);
    });

    it("the … menu still opens from the bar and has every item it had", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      expect(bar().contains(q(".manta-session-menu-trigger"))).toBe(true);
      await press(q(".manta-session-menu-trigger"));
      await h!.flush();
      const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
      expect(menu).not.toBeNull();
      expect([...menu.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent?.replace("✓", "").trim())).toEqual(["Chat", "Terminal", "Fork session", "Compact context", "Clear session", "Delete session"]);
      expect(q(".manta-session-menu-trigger")!.getAttribute("aria-expanded")).toBe("true");
    });

    it("the meter's number is still in it when the bar narrows (CSS hides it visually): the tooltip says the percentage too", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      expect(q(".manta-ctx-pill")!.getAttribute("title")).toBe("Context usage 10% — click for details");
      expect(q(".manta-ctx-pill .manta-ctx-pct")!.textContent).toBe("10%");
    });

    it("leaving the tab takes the title and the controls out of the bar", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      await press(tab("Overview"));
      await h!.flush();
      expect(q('[data-testid="wm-bar-lead"]')!.childElementCount).toBe(0);
      expect(q('[data-testid="wm-bar-controls"]')!.childElementCount).toBe(0);
    });
  });

  describe("a project's File explorer tab", () => {
    it("draws the project's bar and nothing under it: the Explorer's top bar is not a second bar", async () => {
      await mountApp();
      await press(tab("File explorer"));
      await h!.flush();
      expect(tab("File explorer").getAttribute("aria-current")).toBe("page");
      expect(explorerStore.shownRightPanel("ses_envie")).toBe("explorer");
      expect(qa(".manta-explorer-top")).toEqual([]);
      expect(qa(".manta-session-header")).toEqual([]);
      expect(headers()).toEqual([bar()]);
    });

    it("its folder is in the bar after the project, and its four buttons (file tree, quick open, expand or restore, close) are after the tabs", async () => {
      await mountApp();
      await press(tab("File explorer"));
      await h!.flush();
      expect(q('[data-testid="wm-bar-lead"] .wm-bar-title')!.textContent).toBe("envie");
      expect(q('[data-testid="wm-bar-lead"] .wm-bar-title')!.getAttribute("title")).toBe("/home/u/envie");
      const buttons = qa('[data-testid="wm-bar-controls"] button').map(label);
      expect(buttons).toEqual([expect.stringMatching(/file tree/), "Quick open", "Restore split", "Close file explorer"]);
    });
  });

  describe("the Explorer beside the Conversation, and closing the File explorer", () => {
    const controls = () => q('[data-testid="wm-bar-controls"] > .wm-bar-controls')!;
    const caption = () => controls().getAttribute("style") ?? "";
    const openRight = async (which: "explorer" | "artifacts") => {
      await act(async () => explorerStore.setRightPanel("ses_envie", which));
      await h!.flush();
    };

    it("with the Explorer open beside the Conversation the bar still spans the window: it keeps the caption buttons' strip clear (Windows), and the Explorer's row under it keeps none", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      expect(caption()).toContain("--titlebar-inset-right"); // nothing open at the right
      await openRight("explorer");
      expect(explorerStore.shownRightPanel("ses_envie")).toBe("explorer");
      expect(explorerStore.getExplorerSession("ses_envie").expanded).toBe(false);
      expect(q(".manta-explorer-top")).not.toBeNull(); // the side Explorer's own toolbar, under the bar
      expect(caption()).toContain("--titlebar-inset-right");
      expect(q(".manta-explorer-top .titlebar-inset-right")).toBeNull(); // not at the window's top edge any more: no second strip
    });

    it("with the Artifacts panel open (a full-height panel at the window's edge, not under the bar) the bar gives the strip back", async () => {
      await mountApp();
      await press(tab("Conversation"));
      await h!.flush();
      await openRight("artifacts");
      expect(caption()).not.toContain("--titlebar-inset-right");
    });

    const onFilesTab = async () => {
      await mountApp();
      await press(tab("File explorer"));
      await h!.flush();
      expect(tab("File explorer").getAttribute("aria-current")).toBe("page");
      expect(qa('[data-testid="wm-bar-controls"] .manta-session-menu-trigger')).toEqual([]); // the Explorer's buttons are in the bar, not the conversation's
    };
    const backOnConversation = () => {
      expect(tab("Conversation").getAttribute("aria-current")).toBe("page");
      expect(tab("File explorer").getAttribute("aria-current")).toBeNull();
      // the conversation's controls are in the bar again
      expect(q('[data-testid="wm-bar-controls"] .manta-session-menu-trigger')).not.toBeNull();
      expect(q('[data-testid="wm-bar-lead"] .wm-bar-title')!.textContent).toBe(LONG_TITLE);
      // one header bar; a side Explorer's own toolbar (or one still sliding shut) is a panel toolbar under it, not a bar
      expect(headers().filter((e) => !e.matches(".manta-explorer-top"))).toEqual([bar()]);
      expect(qa(".manta-session-header")).toEqual([]);
    };

    it("closing the Explorer on the File explorer tab puts the page on Conversation, with the conversation's controls in the bar and the Explorer shut", async () => {
      await onFilesTab();
      await press(qa('[data-testid="wm-bar-controls"] button').find((b) => label(b) === "Close file explorer"));
      await h!.flush();
      backOnConversation();
      expect(explorerStore.shownRightPanel("ses_envie")).toBe("none");
    });

    it("Back to transcript (the rail) puts the page on Conversation, with its controls, the Explorer beside it", async () => {
      await onFilesTab();
      await press(q(".manta-explorer-rail"));
      await h!.flush();
      backOnConversation();
      expect(explorerStore.shownRightPanel("ses_envie")).toBe("explorer");
      expect(explorerStore.getExplorerSession("ses_envie").expanded).toBe(false);
    });

    it("Restore split does the same", async () => {
      await onFilesTab();
      await press(qa('[data-testid="wm-bar-controls"] button').find((b) => label(b) === "Restore split"));
      await h!.flush();
      backOnConversation();
      expect(explorerStore.shownRightPanel("ses_envie")).toBe("explorer");
    });

    it("pressing another tab still closes the Explorer (it is the tab that holds it open)", async () => {
      await onFilesTab();
      await press(tab("Overview"));
      await h!.flush();
      expect(tab("Overview").getAttribute("aria-current")).toBe("page");
      expect(explorerStore.shownRightPanel("ses_envie")).toBe("none");
    });
  });

  describe("a conversation that is not under a project's page", () => {
    it("keeps its own header (the bar is drawn where there is no project bar)", async () => {
      await mountApp("none");
      expect(qa('[data-testid="wm-project-bar"]')).toEqual([]);
      const own = qa(".manta-session-header").filter(shown);
      expect(own).toHaveLength(1);
      expect(headers()).toEqual(own);
      expect(own[0].querySelector(".wm-bar-title")).toBeNull();
      expect(own[0].textContent).toContain("manta-agents / Reader debugging");
    });

    it("on the narrow layout the ≡ is in that header: one bar, not a thin bar of its own above the header", async () => {
      narrowMedia(true);
      await mountApp("none");
      expect(qa(".wm-narrow-bar")).toEqual([]);
      expect(headers()).toHaveLength(1);
      expect(headers()[0].querySelector('[aria-label="Menu"]')).not.toBeNull();
    });
  });
});
