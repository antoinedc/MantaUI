// @vitest-environment jsdom
//
// P8, the sidebar and the page: with the work-modes layout on, Schedules opens the new Schedules page, its badge is the box's `failedUnpicked` (A8.2) and today's needs-you and unread badges of Routines
// are not drawn; with the layout off Schedules is today's Routines pane, badges and all. Drives the real <App/>, like App.wmTeam.test.tsx.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import type { RoutinesSummary } from "../shared/routines";
import { installCanvasStub, installMockApi, installDialogPolyfill, mount, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";
import { setWorkModesConfig } from "./work/workModes";
import { countsData, homeData } from "./work/homeFixtures";
import { schedulesFixture } from "./work/schedulesFixtures";
import { resetPackageAgentsForTest } from "./packageAgents";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";

describe("App — Schedules (P8)", () => {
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

  const mountApp = async (on: boolean, summary: RoutinesSummary = { ...schedulesFixture().summary, needsYou: 2, unread: 4 }) => {
    window.history.replaceState({}, "", on ? "/?ui=wm" : "/");
    const detail = schedulesFixture().details;
    installMockApi({
      apiVersion: () => Promise.resolve({ capabilities: ["work-reads-1"] }),
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      agentsList: () => Promise.resolve([]),
      agentsProjects: () => Promise.resolve([]),
      routinesSummary: () => Promise.resolve(summary),
      routinesRunGet: (runId: string) => Promise.resolve(runId === "gone" ? null : { run: { id: runId, routineId: "wk0duplic" } }),
      routinesGet: (id: string) => Promise.resolve(detail[id] ?? { ...detail.wk0duplic, routine: summary.routines.find((r) => r.id === id) ?? detail.wk0duplic.routine, runs: [] }),
    });
    h = mount(<App />);
    for (let i = 0; i < 4; i++) await h.flush();
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const press = async (el: HTMLElement) => {
    await act(async () => void el.click());
    await h!.flush();
    await h!.flush();
  };
  const rail = (label: RegExp) => [...h!.container.querySelectorAll<HTMLElement>("nav.wm-side button")].find((b) => label.test(b.textContent ?? ""))!;

  it("A8.2 on: the Schedules badge is the box's failed-and-unpicked count; the old needs-you and unread counts are not drawn", async () => {
    await mountApp(true); // the summary also says 2 need you and 4 are unread
    const badges = [...rail(/^Schedules/).querySelectorAll<HTMLElement>(".wm-cnt")];
    expect(badges.map((b) => [b.textContent, b.getAttribute("aria-label")])).toEqual([["3", "3 failed runs nobody has picked up"]]);
    expect(h!.container.querySelector('[aria-label*="unread"]')).toBeNull();
    expect(h!.container.querySelector(".manta-routines-nav")).toBeNull();
  });

  it("on: no badge when the box counts none, or doesn't count at all (an older box)", async () => {
    await mountApp(true, { ...schedulesFixture().summary, failedUnpicked: 0 });
    expect(rail(/^Schedules/).querySelector(".wm-cnt")).toBeNull();
    h!.unmount();
    const { failedUnpicked: _a, failedUnpickedBy: _b, ...older } = schedulesFixture().summary;
    void _a;
    void _b;
    await mountApp(true, older as RoutinesSummary);
    expect(rail(/^Schedules/).querySelector(".wm-cnt")).toBeNull();
  });

  it("on: Schedules opens the new list (not today's Routines pane), a row opens the schedule's page, and its crumb goes back", async () => {
    await mountApp(true);
    await press(rail(/^Schedules/));
    expect(q('[data-screen="wm-schedules"]')).toBeTruthy();
    expect(q('[data-screen="routines"]')).toBeNull();
    expect(rail(/^Schedules/).getAttribute("aria-current")).toBe("page");
    await press(q('[data-testid="wm-schedule-row"][data-id="wk0duplic"]')!);
    expect(q('[data-screen="wm-schedule"]')).toBeTruthy();
    expect(q('[data-screen="wm-schedules"]')).toBeNull();
    expect(rail(/^Schedules/).getAttribute("aria-current")).toBe("page");
    await press(q('[data-testid="wm-schedule-crumbs"] button')!);
    expect(q('[data-screen="wm-schedules"]')).toBeTruthy();
  });

  it("on: a chat card's 'Open routine' and a notification for a run open the schedule's new page, not today's pane; a run that is gone is said so", async () => {
    await mountApp(true);
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { id: "mantadisk" } })));
    await h!.flush();
    expect(q('[data-screen="wm-schedule"]')).toBeTruthy();
    expect(q('[data-screen="routines"]')).toBeNull();
    await press(rail(/^Home/));
    expect(q('[data-screen="wm-schedule"]')).toBeNull();
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { runId: "run1" } })));
    await h!.flush();
    await h!.flush();
    expect(q('[data-screen="wm-schedule"] h1')!.textContent).toBe("Weekly duplicate-merge and announced-count review");
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { runId: "gone" } })));
    await h!.flush();
    expect(useStore.getState().appToasts.map((t) => String(t.message)).join(" ")).toContain("That run no longer exists.");
  });

  it("on: Home takes the page back from Schedules", async () => {
    await mountApp(true);
    await press(rail(/^Schedules/));
    await press(rail(/^Home/));
    expect(q('[data-screen="wm-schedules"]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).toBeTruthy();
  });

  it("off: Schedules is today's Routines pane, and the sidebar's Routines row still carries its needs-you and unread counts", async () => {
    await mountApp(false);
    expect(h!.container.querySelector('[aria-label="2 need you"]')).toBeTruthy();
    expect(h!.container.querySelector('[aria-label="4 unread reports"]')).toBeTruthy();
    await press(h!.container.querySelector<HTMLElement>(".manta-routines-nav")!);
    expect(q('[data-screen="routines"]')).toBeTruthy();
    expect(q('[data-screen="wm-schedules"]')).toBeNull();
  });
});
