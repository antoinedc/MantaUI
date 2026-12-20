// @vitest-environment jsdom
//
// The window chrome's markup (approved mockup D; the declarations are wmChrome.test.ts, the pixels scripts/visual/wm-chrome-electron.cjs): the window carries the wash, and every page of the new
// shell is a column of its top bar (nothing under it) and `.wm-scroll`, the one thing that scrolls and dissolves under the bar. Drives the real <App/>, like App.wmTeam.test.tsx.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installCanvasStub, installMockApi, mount, type Harness } from "./testHarness";
import { appDom, prepareApp } from "./work/appTestSupport";
import { resetExplorerStore } from "./explorer/explorerStore";
import { art, countsData, homeData } from "./work/homeFixtures";
import { projectData } from "./work/projectFixtures";
import { endVisit } from "./work/projectVisit";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");

describe("App — the window chrome's markup", () => {
  let h: Harness | null = null;

  beforeEach(() => {
    localStorage.clear();
    resetExplorerStore();
    prepareApp();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    endVisit("envie");
    localStorage.clear();
    resetExplorerStore();
  });

  const mountApp = async () => {
    installMockApi({
      apiVersion: () => Promise.resolve({ capabilities: ["work-reads-1"] }),
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      workProject: () => Promise.resolve(projectData()),
      workActivity: () => Promise.resolve({ rows: [], nextCursor: null }),
      artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }),
      artifactsAll: () => Promise.resolve({ rows: [art({})], nextCursor: null, counts: { byProject: {}, byKind: {}, total: 1 } }),
      agentsList: () => Promise.resolve([]),
      agentsProjects: () => Promise.resolve([]),
    });
    h = mount(<App />);
    await h.flush();
    await h.flush();
    await h.flush();
  };
  const { q, press, rail } = appDom(() => h);

  /** The page is a column: its top bar (if it draws one) and the scroller are siblings, the bar is never inside the scroller, and the page's content is. */
  const columnOf = (screen: string, { bar }: { bar: boolean }) => {
    const root = q(`[data-screen="${screen}"]`)!;
    expect(root, screen).toBeTruthy();
    const scroll = root.querySelector<HTMLElement>(":scope > .wm-scroll");
    expect(scroll, `${screen} has its scroller`).not.toBeNull();
    expect(scroll!.querySelector(".wm-page"), `${screen}'s content is in the scroller`).not.toBeNull();
    expect(root.querySelectorAll(".wm-scroll"), `${screen} has one scroller`).toHaveLength(1);
    if (bar) {
      const top = root.querySelector<HTMLElement>(":scope > .wm-top");
      expect(top, `${screen} has its bar as a direct child`).not.toBeNull();
      expect(scroll!.contains(top), `${screen}'s bar is not under the scroller`).toBe(false);
      expect(top!.compareDocumentPosition(scroll!) & Node.DOCUMENT_POSITION_FOLLOWING, `${screen}'s bar comes first`).toBeTruthy();
    }
  };

  it("the window root carries the wash", async () => {
    await mountApp();
    expect(q('[data-screen="session"]')!.classList.contains("wm-window")).toBe(true);
  });

  it("Home, Team, Schedules and the Artifacts screen: top bar, then the scroller", async () => {
    await mountApp();
    columnOf("wm-home", { bar: true });
    await press(rail(/^Team/));
    columnOf("wm-team", { bar: true });
    await press(rail(/^Schedules/));
    columnOf("wm-schedules", { bar: true });
    await press(rail(/^Artifacts/));
    columnOf("wm-artifacts-all", { bar: true });
  });

  it("a project's Overview: its top bar (App's) is above the page, and the page's scroller holds the content", async () => {
    await mountApp();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]')!);
    columnOf("wm-project", { bar: false });
    const top = q('[data-testid="wm-project-bar"]')!;
    const scroll = q('[data-screen="wm-project"] > .wm-scroll')!;
    expect(top.compareDocumentPosition(scroll) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(scroll.contains(top)).toBe(false);
  });
});
