// @vitest-environment jsdom
//
// P7, the sidebar: the Team row opens the Team page, and an agent's name opens its page, which goes back to Team. Drives the real <App/>, like App.test.tsx.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { installCanvasStub, installMockApi, mount, type Harness } from "./testHarness";
import { appDom, prepareApp } from "./work/appTestSupport";
import { resetExplorerStore, setSidebarHidden } from "./explorer/explorerStore";
import { countsData, homeData } from "./work/homeFixtures";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");

const agent = (slug: string, name: string, role = "specialist") => ({ slug, name, role, description: `${name} works.`, isolation: "none", model: null, color: "#2f6bd8", builtIn: true, useWhen: null, notFor: null, notice: null, seats: [] });

describe("App — the Team row (P7)", () => {
  let h: Harness | null = null;

  beforeEach(() => {
    localStorage.clear();
    resetExplorerStore();
    prepareApp();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    localStorage.clear();
    resetExplorerStore();
  });

  const mountApp = async () => {
    installMockApi({
      apiVersion: () => Promise.resolve({ capabilities: ["work-reads-1"] }),
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      agentsList: () => Promise.resolve([agent("manta", "Manta", "lead"), agent("dev", "Dev")]),
      agentsProjects: () => Promise.resolve([]),
      agentsProfile: () => Promise.resolve({ info: agent("dev", "Dev"), seats: [], lastChangedAt: 1, builtBy: null, refresh: { enabled: false, routineId: null, day: 1 }, instructions: "", research: [] }),
      agentsHistory: () => Promise.resolve([]),
    });
    h = mount(<App />);
    await h.flush();
    await h.flush();
    await h.flush();
  };
  const { q, press, rail } = appDom(() => h);

  it("Team opens the new Team page, and an agent's name opens the new agent page, which goes back to Team", async () => {
    await mountApp();
    await press(rail(/^Team/));
    expect(q('[data-screen="wm-team"]')).toBeTruthy();
    expect(q('[data-screen="agents-fleet"]')).toBeNull();
    expect(rail(/^Team/).getAttribute("aria-current")).toBe("page");
    await press([...q('[data-screen="wm-team"]')!.querySelectorAll<HTMLElement>('[data-testid="wm-team-row"] button')].find((b) => b.textContent === "Dev")!);
    expect(q('[data-screen="wm-agent"]')).toBeTruthy();
    expect(q('[data-screen="wm-team"]')).toBeNull();
    expect(rail(/^Team/).getAttribute("aria-current")).toBe("page");
    await press(q('[data-testid="agents-crumbs"] button')!);
    expect(q('[data-screen="wm-team"]')).toBeTruthy();
  });

  it("a research report's Open entry (manta-open-agent-profile with tab research) opens that agent's page on its Research tab; without a tab it opens on the Overview", async () => {
    await mountApp();
    act(() => void window.dispatchEvent(new CustomEvent("manta-open-agent-profile", { detail: { slug: "dev", tab: "research" } })));
    await h!.flush();
    await h!.flush();
    expect(q('[data-screen="wm-agent"]')).toBeTruthy();
    const tab = (name: string) => [...q('[data-screen="wm-agent"]')!.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => (t.textContent ?? "").startsWith(name))!;
    expect(tab("Research").getAttribute("aria-selected")).toBe("true");
    await press(q('[data-testid="agents-crumbs"] button')!);
    act(() => void window.dispatchEvent(new CustomEvent("manta-open-agent-profile", { detail: { slug: "dev" } })));
    await h!.flush();
    await h!.flush();
    expect(tab("Overview").getAttribute("aria-selected")).toBe("true");
  });

  it("Home takes the page back from Team", async () => {
    await mountApp();
    await press(rail(/^Team/));
    await press(rail(/^Home/));
    expect(q('[data-screen="wm-team"]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).toBeTruthy();
  });

  it("with the sidebar hidden (⌘B) a page's top bar carries the Show sidebar button, which brings it back; with the sidebar showing there is none", async () => {
    act(() => setSidebarHidden(true));
    await mountApp();
    const sidebar = () => q('[data-testid="sidebar"]')!;
    expect(sidebar().hasAttribute("inert")).toBe(true);
    const reveal = () => q('[data-screen="wm-home"] .wm-top button[aria-label="Show sidebar"]');
    expect(reveal()).not.toBeNull();
    await press(reveal()!);
    expect(sidebar().hasAttribute("inert")).toBe(false);
    expect(reveal()).toBeNull();
    // and on another page of the shell (Team) the bar has it too once ⌘B hides the sidebar again
    await press(rail(/^Team/));
    act(() => setSidebarHidden(true));
    expect(q('[data-screen="wm-team"] .wm-top button[aria-label="Show sidebar"]')).not.toBeNull();
  });
});
