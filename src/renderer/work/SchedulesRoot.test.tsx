// @vitest-environment jsdom
//
// Which page a Schedules view is, and where its buttons lead (the route is `{ page: "schedule", id, run?, back? }`): no run is the schedule's page, a run is its report page; the way back (where the person
// came from) travels with the route as the page moves between the schedule and its runs; See transcript is the run's session in its project's Sessions, with the report page as where back goes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { WmView } from "../shell/wmView";
import { pinDemoClock } from "../clock";
import { resetPackageAgentsForTest } from "../packageAgents";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { SchedulesRoot } from "./SchedulesRoot";
import { pulseRoutine, pulseRuns } from "./routineReportFixtures";
import { SCHEDULES_NOW, schedulesFixture } from "./schedulesFixtures";

let h: Harness | null = null;
beforeEach(() => {
  resetStore();
  resetPackageAgentsForTest();
  pinDemoClock(SCHEDULES_NOW);
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const press = (el: HTMLElement) => act(async () => void el.click());
const button = (name: string, scope: ParentNode = h!.container) => [...scope.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.trim() === name)!;

const BACK = { label: "Home", view: { page: "home" } as WmView };

async function open(view: Extract<NonNullable<WmView>, { page: "schedules" | "schedule" }>) {
  const runs = pulseRuns(SCHEDULES_NOW);
  installMockApi({
    agentsList: () => Promise.resolve([]),
    routinesGet: () => Promise.resolve({ routine: pulseRoutine(), memory: "", runs: [...runs].reverse(), hasMore: false, stats: { runCount: 6, firstRunAt: null, avgTokens: null } }),
    routinesRunGet: (id: string) => {
      const at = runs.findIndex((r) => r.id === id);
      return Promise.resolve({ run: runs[at], routine: pulseRoutine(), prevRunId: runs[at - 1]?.id ?? null, nextRunId: runs[at + 1]?.id ?? null });
    },
    workHome: () => Promise.resolve({ version: 1, box: { needs: 0, ready: 0, facts: {} }, projects: [{ slug: "ronda", name: "Ronda", status: "quiet", facts: {}, strip: [] }] }),
  });
  const setView = vi.fn();
  const reload = vi.fn(() => Promise.resolve());
  h = mount(<SchedulesRoot view={view} setView={setView} summary={schedulesFixture().summary} error={null} reload={reload} />);
  await h.flush();
  await h.flush();
  return { setView, reload };
}

describe("SchedulesRoot", () => {
  it("a schedule with no run is its own page; with a run it is that run's report page", async () => {
    await open({ page: "schedule", id: "rondapuls" });
    expect(h!.container.querySelector('[data-screen="wm-schedule"]')).toBeTruthy();
    h!.unmount();
    await open({ page: "schedule", id: "rondapuls", run: "pulse53" });
    expect(h!.container.querySelector('[data-screen="wm-routine-report"]')).toBeTruthy();
    expect(h!.container.querySelector('[data-screen="wm-schedule"]')).toBeNull();
  });

  it("on the list, a row in the Unread card opens that report; any other row opens the routine's page", async () => {
    const { setView } = await open({ page: "schedules" });
    await press(h!.container.querySelector<HTMLElement>('[data-testid="wm-schedule-unread"] [data-id="mantadisk"]')!);
    expect(setView).toHaveBeenLastCalledWith({ page: "schedule", id: "mantadisk", run: "runmantadisk" });
    await press(h!.container.querySelector<HTMLElement>('[data-testid="wm-schedule-group"] [data-id="leasebotq"]')!);
    expect(setView).toHaveBeenLastCalledWith({ page: "schedule", id: "leasebotq" });
  });

  it("a run row on the schedule's page selects that run, and keeps the way back", async () => {
    const { setView } = await open({ page: "schedule", id: "rondapuls", back: BACK });
    await press(h!.container.querySelectorAll<HTMLElement>('[data-testid="wm-schedule-run"]')[2]);
    expect(setView).toHaveBeenCalledWith({ page: "schedule", id: "rondapuls", run: "pulse51", back: BACK });
  });

  it("Previous and Next select the run before and after, keeping the way back; the schedule's crumb is the schedule's page, still with it", async () => {
    const { setView } = await open({ page: "schedule", id: "rondapuls", run: "pulse52", back: BACK });
    await press(h!.container.querySelector<HTMLElement>(".wm-top-acts button:first-child")!);
    expect(setView).toHaveBeenLastCalledWith({ page: "schedule", id: "rondapuls", run: "pulse51", back: BACK });
    await press(button("Daily ronda pulse", h!.container.querySelector('[data-testid="wm-report-crumbs"]')!));
    expect(setView).toHaveBeenLastCalledWith({ page: "schedule", id: "rondapuls", back: BACK });
    await press(button("Routines", h!.container.querySelector('[data-testid="wm-report-crumbs"]')!));
    expect(setView).toHaveBeenLastCalledWith({ page: "schedules" });
  });

  it("the back link goes to the page it names", async () => {
    const { setView } = await open({ page: "schedule", id: "rondapuls", run: "pulse53", back: BACK });
    await press(h!.container.querySelector<HTMLElement>(".wm-back")!);
    expect(setView).toHaveBeenCalledWith({ page: "home" });
  });

  it("See transcript opens the run's session in its project's Sessions, and back goes to this very page", async () => {
    const view = { page: "schedule" as const, id: "rondapuls", run: "pulse53", back: BACK };
    const { setView } = await open(view);
    await press(button("See transcript", h!.container.querySelector(".wm-top-acts")!));
    await h!.flush();
    expect(setView).toHaveBeenCalledWith({
      page: "project",
      slug: "ronda",
      tab: "sessions",
      session: { kind: "agent", key: "job_pulse53", run: { sessionId: "ses_pulse53", title: "Daily ronda pulse · Run #53", back: { label: "Daily ronda pulse · Run #53", view } } },
    });
  });

  describe("Change it… and the settings page", () => {
    it("on the report page it opens the settings of this routine, remembering the run and the way back", async () => {
      const { setView } = await open({ page: "schedule", id: "rondapuls", run: "pulse52", back: BACK });
      await press(button("Change it…"));
      expect(setView).toHaveBeenCalledWith({ page: "schedule", id: "rondapuls", run: "pulse52", back: BACK, settings: true });
    });

    it("on the schedule's own page it opens the same settings, with no run to go back to", async () => {
      const { setView } = await open({ page: "schedule", id: "rondapuls", back: BACK });
      await press(button("Change it…"));
      expect(setView).toHaveBeenCalledWith({ page: "schedule", id: "rondapuls", back: BACK, settings: true });
    });

    it("a view with `settings` is the settings page; ← Report returns to the run, the crumbs to the schedule and the list", async () => {
      const { setView } = await open({ page: "schedule", id: "rondapuls", run: "pulse52", back: BACK, settings: true });
      expect(h!.container.querySelector('[data-screen="wm-routine-settings"]')).toBeTruthy();
      expect(h!.container.querySelector('[data-screen="wm-routine-report"]')).toBeNull();
      expect(h!.container.querySelector(".wm-back")!.textContent).toBe("Report");
      await press(h!.container.querySelector<HTMLElement>(".wm-back")!);
      expect(setView).toHaveBeenLastCalledWith({ page: "schedule", id: "rondapuls", run: "pulse52", back: BACK });
      const crumbs = h!.container.querySelector('[data-testid="wm-settings-crumbs"]')!;
      await press(button("Daily ronda pulse", crumbs));
      expect(setView).toHaveBeenLastCalledWith({ page: "schedule", id: "rondapuls", back: BACK });
      await press(button("Routines", crumbs));
      expect(setView).toHaveBeenLastCalledWith({ page: "schedules" });
    });

    it("opened from the schedule's page, the way back is the schedule's page", async () => {
      const { setView } = await open({ page: "schedule", id: "rondapuls", settings: true });
      expect(h!.container.querySelector(".wm-back")!.textContent).toBe("Routine");
      await press(h!.container.querySelector<HTMLElement>(".wm-back")!);
      expect(setView).toHaveBeenLastCalledWith({ page: "schedule", id: "rondapuls" });
    });
  });
});
