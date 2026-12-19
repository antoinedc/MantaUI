// @vitest-environment jsdom
//
// P7, the sidebar: with the work-modes layout on, the Team row opens the new Team page (not today's Fleet), an agent's name opens the new agent page, and with the layout off Team is today's
// Fleet. Drives the real <App/>, like App.test.tsx.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { installCanvasStub, installMockApi, installDialogPolyfill, mount, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";
import { setWorkModesConfig } from "./work/workModes";
import { countsData, homeData } from "./work/homeFixtures";
import { resetPackageAgentsForTest } from "./packageAgents";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";
const agent = (slug: string, name: string, role = "specialist") => ({ slug, name, role, description: `${name} works.`, isolation: "none", model: null, color: "#2f6bd8", builtIn: true, useWhen: null, notFor: null, notice: null, seats: [] });

describe("App — the Team row (P7)", () => {
  let h: Harness | null = null;

  beforeEach(() => {
    installDialogPolyfill();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mantaPreload = null;
    resetPackageAgentsForTest();
    resetStore();
    act(() => {
      useStore.setState({ loaded: true, onboardingForced: false, serverUrl: `https://${VALID_BOX}.boxes.mantaui.com`, boxId: VALID_BOX, boxToken: VALID_BOX, projects: [{ tmuxSession: "envie", defaultCwd: "/x", attached: false, windows: [] }] as never, activeProjectName: null, activeWindowByProject: {} });
    });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    window.history.replaceState({}, "", "/");
    setWorkModesConfig(false);
  });

  const mountApp = async (on: boolean) => {
    window.history.replaceState({}, "", on ? "/?ui=wm" : "/");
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
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const press = async (el: HTMLElement) => {
    await act(async () => void el.click());
    await h!.flush();
    await h!.flush();
  };
  const rail = (label: RegExp) => [...h!.container.querySelectorAll<HTMLElement>("nav.wm-side button")].find((b) => label.test(b.textContent ?? ""))!;

  it("on: Team opens the new Team page, and an agent's name opens the new agent page, which goes back to Team", async () => {
    await mountApp(true);
    expect(document.documentElement.getAttribute("data-ui")).toBe("wm");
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

  it("Home takes the page back from Team", async () => {
    await mountApp(true);
    await press(rail(/^Team/));
    await press(rail(/^Home/));
    expect(q('[data-screen="wm-team"]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).toBeTruthy();
  });

  it("off: nothing of the new Team exists, and the sidebar's Agents section is today's", async () => {
    await mountApp(false);
    expect(document.documentElement.hasAttribute("data-ui")).toBe(false);
    expect(q('[data-screen="wm-team"]')).toBeNull();
    expect(q('[data-testid="agents-section"]')).toBeTruthy();
  });
});
