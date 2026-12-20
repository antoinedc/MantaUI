// @vitest-environment jsdom
//
// P8, the sidebar and the page: Schedules opens the Schedules page, its badge is the box's `failedUnpicked` (A8.2) and the old needs-you and unread badges of Routines are not drawn.
// Drives the real <App/>, like App.wmTeam.test.tsx.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import type { RoutinesSummary } from "../shared/routines";
import { installCanvasStub, installMockApi, mount, type Harness } from "./testHarness";
import { useStore } from "./store";
import { appDom, prepareApp } from "./work/appTestSupport";
import { countsData, homeData } from "./work/homeFixtures";
import { openRoutineReport } from "./work/routineReportStore";
import { pulseRoutine, pulseRuns } from "./work/routineReportFixtures";
import { SCHEDULES_NOW, schedulesFixture } from "./work/schedulesFixtures";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");


describe("App — Schedules (P8)", () => {
  let h: Harness | null = null;

  beforeEach(prepareApp);
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const mountApp = async (summary: RoutinesSummary = { ...schedulesFixture().summary, needsYou: 2, unread: 4 }) => {
    const detail = schedulesFixture().details;
    installMockApi({
      apiVersion: () => Promise.resolve({ capabilities: ["work-reads-1"] }),
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      agentsList: () => Promise.resolve([]),
      agentsProjects: () => Promise.resolve([]),
      routinesSummary: () => Promise.resolve(summary),
      routinesRunGet: (runId: string) => {
        const run = pulseRuns(SCHEDULES_NOW).find((r) => r.id === runId);
        return Promise.resolve(runId === "gone" || !run ? null : { run, routine: pulseRoutine(), prevRunId: null, nextRunId: null });
      },
      routinesGet: (id: string) =>
        Promise.resolve(
          id === "rondapuls"
            ? { routine: pulseRoutine(), memory: "", runs: pulseRuns(SCHEDULES_NOW).reverse(), hasMore: false, stats: { runCount: 6, firstRunAt: null, avgTokens: null } }
            : (detail[id] ?? { ...detail.wk0duplic, routine: summary.routines.find((r) => r.id === id) ?? detail.wk0duplic.routine, runs: [] }),
        ),
    });
    h = mount(<App />);
    for (let i = 0; i < 4; i++) await h.flush();
  };
  const { q, press, rail } = appDom(() => h);

  it("A8.2 the Schedules badge is the box's failed-and-unpicked count; the old needs-you and unread counts are not drawn", async () => {
    await mountApp(); // the summary also says 2 need you and 4 are unread
    const badges = [...rail(/^Schedules/).querySelectorAll<HTMLElement>(".wm-cnt")];
    expect(badges.map((b) => [b.textContent, b.getAttribute("aria-label")])).toEqual([["3", "3 failed runs nobody has picked up"]]);
    expect(h!.container.querySelector('[aria-label*="unread"]')).toBeNull();
    expect(h!.container.querySelector(".manta-routines-nav")).toBeNull();
  });

  it("no badge when the box counts none, or doesn't count at all (an older box)", async () => {
    await mountApp({ ...schedulesFixture().summary, failedUnpicked: 0 });
    expect(rail(/^Schedules/).querySelector(".wm-cnt")).toBeNull();
    h!.unmount();
    const { failedUnpicked: _a, failedUnpickedBy: _b, ...older } = schedulesFixture().summary;
    void _a;
    void _b;
    await mountApp(older as RoutinesSummary);
    expect(rail(/^Schedules/).querySelector(".wm-cnt")).toBeNull();
  });

  it("Schedules opens the new list (not today's Routines pane), a row opens the schedule's page, and its crumb goes back", async () => {
    await mountApp();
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

  it("a chat card's 'Open routine' opens the schedule's new page, not today's pane", async () => {
    await mountApp();
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { id: "mantadisk" } })));
    await h!.flush();
    expect(q('[data-screen="wm-schedule"]')).toBeTruthy();
    expect(q('[data-screen="routines"]')).toBeNull();
  });

  it("a notification for a run opens that run's report page, with a back link to where you were; a run that is gone is said so", async () => {
    await mountApp();
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { runId: "pulse53" } })));
    await h!.flush();
    await h!.flush();
    expect(q('[data-screen="wm-routine-report"] h1')!.textContent).toContain("Pulse Dec 20");
    expect(q('[data-screen="wm-schedule"]')).toBeNull();
    expect(q(".wm-back")!.textContent).toBe("Home");
    await press(q(".wm-back")!);
    expect(q('[data-screen="wm-home"]')).toBeTruthy();
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { runId: "gone" } })));
    await h!.flush();
    expect(useStore.getState().appToasts.map((t) => String(t.message)).join(" ")).toContain("That run no longer exists.");
  });

  it("Read on a routine's report (the Ready row's action) opens the run's page from wherever you are; back says where that was, and goes there", async () => {
    await mountApp();
    await press(q('[data-testid="wm-rail-project"][data-slug="envie"]')!);
    expect(q('[data-screen="wm-project"]')).toBeTruthy();
    await act(async () => void openRoutineReport({ routineId: "rondapuls", runId: "pulse53" }));
    await h!.flush();
    await h!.flush();
    expect(q('[data-screen="wm-routine-report"]')).toBeTruthy();
    expect(q('[data-screen="wm-project"]')).toBeNull();
    expect(q(".wm-back")!.textContent).toBe("Envie");
    await press(q(".wm-back")!);
    expect(q('[data-screen="wm-project"]')).toBeTruthy();
    expect(q('[data-screen="wm-routine-report"]')).toBeNull();
  });

  it("Read on a report while you are on the schedule's own page comes back to that page, named by the schedule", async () => {
    await mountApp();
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { id: "rondapuls" } })));
    await h!.flush();
    await act(async () => void openRoutineReport({ routineId: "rondapuls", runId: "pulse53" }));
    await h!.flush();
    await h!.flush();
    expect(q(".wm-back")!.textContent).toBe("Daily Ronda pulse");
    await press(q(".wm-back")!);
    expect(q('[data-screen="wm-schedule"]')).toBeTruthy();
    expect(q('[data-screen="wm-routine-report"]')).toBeNull();
  });

  it("a run row on the schedule's page opens its report, and the schedule's crumb comes back to the page", async () => {
    await mountApp();
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { id: "rondapuls" } })));
    await h!.flush();
    await press(q('[data-testid="wm-schedule-run"]')!);
    expect(q('[data-screen="wm-routine-report"]')).toBeTruthy();
    expect(q(".wm-back")).toBeNull();
    await press([...h!.container.querySelectorAll<HTMLElement>('[data-testid="wm-report-crumbs"] button')].find((b) => b.textContent === "Daily ronda pulse")!);
    expect(q('[data-screen="wm-schedule"]')).toBeTruthy();
  });

  /** The pulse's own page (a chat card's "Open routine"), then Change it…. */
  const openSettingsFromSchedule = async () => {
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { id: "rondapuls" } })));
    await h!.flush();
    await press([...h!.container.querySelectorAll<HTMLElement>(".wm-sched-btns button")].find((b) => /^Change it…/.test(b.textContent ?? ""))!);
  };

  it("Change it… opens the routine's settings page; leaving it with unsaved edits asks first, whoever moves the page (the sidebar too)", async () => {
    await mountApp();
    await openSettingsFromSchedule();
    expect(q('[data-screen="wm-routine-settings"]')).toBeTruthy();
    expect(q('[data-screen="wm-schedule"]')).toBeNull();
    const area = () => q('textarea[name="prompt"]') as HTMLTextAreaElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), "Changed");
      area().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(rail(/^Home/));
    expect(q("dialog[open] h1")!.textContent).toBe("Leave without saving?");
    expect(q('[data-screen="wm-routine-settings"]')).toBeTruthy();
    await press([...h!.container.querySelectorAll<HTMLElement>("dialog[open] button")].find((b) => b.textContent === "Keep editing")!);
    expect(q('[data-screen="wm-routine-settings"]')).toBeTruthy();
    expect(area().value).toBe("Changed");
    await press(rail(/^Home/));
    await press([...h!.container.querySelectorAll<HTMLElement>("dialog[open] button")].find((b) => b.textContent === "Discard changes")!);
    expect(q('[data-screen="wm-routine-settings"]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).toBeTruthy();
  });

  it("⌘N or + with unsaved edits asks first; Keep editing takes the new-session screen away too, so the page is not left under it", async () => {
    await mountApp();
    await openSettingsFromSchedule();
    const area = q('textarea[name="prompt"]') as HTMLTextAreaElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Changed");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void useStore.getState().createDraft("new-project"));
    await h!.flush();
    expect(q("dialog[open] h1")!.textContent).toBe("Leave without saving?");
    expect(q('[data-screen="welcome"]')).toBeTruthy(); // the screen the shortcut opened is over the page
    await press([...h!.container.querySelectorAll<HTMLElement>("dialog[open] button")].find((b) => b.textContent === "Keep editing")!);
    expect(q('[data-screen="welcome"]')).toBeNull();
    expect(useStore.getState().activeDraftId).toBeNull();
    expect(q('[data-screen="wm-routine-settings"]')).toBeTruthy();
    expect((q('textarea[name="prompt"]') as HTMLTextAreaElement).value).toBe("Changed");
  });

  it("with nothing unsaved the settings page is left without a question", async () => {
    await mountApp();
    await openSettingsFromSchedule();
    await press(rail(/^Home/));
    expect(q("dialog[open]")).toBeNull();
    expect(q('[data-screen="wm-home"]')).toBeTruthy();
  });

  it("Home takes the page back from Schedules", async () => {
    await mountApp();
    await press(rail(/^Schedules/));
    await press(rail(/^Home/));
    expect(q('[data-screen="wm-schedules"]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).toBeTruthy();
  });
});
