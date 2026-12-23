// @vitest-environment jsdom
//
// The Schedules screens (UI build plan row 21, round 9 §2): the list grouped by project with its Project and Last-run filters, the rows (status logo, cadence in words, outcome), and a schedule's page
// (Active, Change it…, Run now, the runs newest first). A control whose action isn't there is not drawn (E1); nothing polls (E2).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { RoutineDetail, RoutinesSummary } from "../../shared/routines";
import { pinDemoClock } from "../clock";
import { resetPackageAgentsForTest } from "../packageAgents";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";

const opens = vi.hoisted(() => ({ typeIn: vi.fn<(lead: string, text: string) => Promise<void>>() }));
vi.mock("./updateAgent", async (importOriginal) => ({ ...(await importOriginal<typeof import("./updateAgent")>()), openMantaWith: opens.typeIn }));

import { SCHEDULES_NOW, routine, run, schedulesFixture } from "./schedulesFixtures";
import { SchedulePage } from "./SchedulePage";
import { SchedulesPage } from "./SchedulesPage";

const T = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();

let h: Harness | null = null;
beforeEach(() => {
  resetStore();
  resetPackageAgentsForTest();
  pinDemoClock(SCHEDULES_NOW);
  opens.typeIn.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  h?.unmount();
  h = null;
  vi.useRealTimers();
  useStore.setState({ videoRenderNow: null });
});

const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
const press = (el: HTMLElement) => act(async () => void el.click());
const type = (el: HTMLInputElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const button = (name: RegExp, scope: ParentNode = h!.container) => [...scope.querySelectorAll<HTMLElement>("button")].find((b) => name.test(b.textContent ?? ""))!;
const toasts = () => useStore.getState().appToasts.map((t) => String(t.message));

describe("the list", () => {
  const open = async ({ summary = schedulesFixture().summary as RoutinesSummary | null, error = null as string | null, absent = [] as string[], onOpen = vi.fn(), reload = vi.fn(() => Promise.resolve()) } = {}) => {
    const { api } = installMockApi({ agentsList: () => Promise.resolve([{ slug: "manta", name: "Manta", role: "lead", isolation: "none", description: "", model: null, color: "#000", builtIn: true, useWhen: null, notFor: null, notice: null, seats: [] }]) }, { absent });
    h = mount(<SchedulesPage summary={summary} error={error} reload={reload} onOpen={onOpen} />);
    await h.flush();
    await h.flush();
    return { api, onOpen, reload };
  };
  const groups = () => qa('[data-testid="wm-schedule-group"]');
  const unreadNames = () => qa('[data-testid="wm-schedule-unread"] [data-testid="wm-schedule-row"] b').map((b) => b.textContent);
  const search = () => q('input[type="search"]') as HTMLInputElement;
  const chip = (row: string, name: RegExp) => button(name, qa(".wm-frow").find((r) => r.querySelector(".wm-flab")!.textContent === row)!);

  it("is one card per project, a row per schedule: name, cadence in words with the next run, and the last outcome", async () => {
    await open();
    expect(groups().map((g) => g.getAttribute("aria-label"))).toEqual(["Envie", "Leasebot", "MantaUI", "Ronda", "Team"]);
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(13);
    const pulse = qa('[data-testid="wm-schedule-row"]').find((r) => r.textContent!.includes("Daily Ronda pulse"))!;
    expect(pulse.querySelector("b")!.textContent).toBe("Daily Ronda pulse");
    expect(pulse.querySelector("small")!.textContent).toBe("Ronda · Every day at 9:00 · next Tomorrow 9:00"); // (unread: it is in the Unread card, which names the project)
    expect(pulse.querySelector(".wm-sr-out")!.textContent).toBe("Today: 1 signup, 32 edits by 2 workspaces");
  });

  it("draws the last run as the status logo (named, so colour is not the only word) and a failure in red", async () => {
    await open();
    const row = (name: string) => qa('[data-testid="wm-schedule-row"]').find((r) => r.textContent!.includes(name))!;
    expect(row("Daily Ronda pulse").querySelector('[role="img"]')!.getAttribute("data-state")).toBe("you");
    expect(row("Follow-up PR").querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Failed");
    expect(row("Follow-up PR").querySelector(".wm-sr-out")!.getAttribute("data-tone")).toBe("bad");
    expect(row("Rent matcher").querySelector('[role="img"]')!.getAttribute("data-state")).toBe("ok");
    expect(row("Reader: timeouts").querySelector('[role="img"]')!.getAttribute("data-state")).toBe("queued");
  });

  it("the Project chip shows one project's schedules; the Last-run chip one outcome; together they combine; All turns each off", async () => {
    await open();
    await press(chip("Project", /^Ronda/));
    expect(groups().map((g) => g.getAttribute("aria-label"))).toEqual(["Ronda"]);
    expect(chip("Project", /^Ronda/).getAttribute("aria-pressed")).toBe("true");
    await press(chip("Last run", /^Failed/));
    expect(qa('[data-testid="wm-schedule-row"]').map((r) => r.querySelector("b")!.textContent)).toEqual(["Follow-up PR fix live check (PR #657)", "Start a new website: 30-day check"]);
    await press(chip("Project", /^All/));
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(3); // Failed, in every project
    await press(chip("Last run", /^Report ready/));
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(5);
    await press(chip("Last run", /^Nothing to report/));
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(4);
    await press(chip("Last run", /^All/));
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(13);
  });

  it("says so when no schedule matches the filters", async () => {
    await open();
    await press(chip("Project", /^Team/));
    await press(chip("Last run", /^Failed/));
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(0);
    expect(q('[data-testid="wm-schedule-list"]')!.textContent).toBe("No routines match these filters.");
  });

  it("lists the routines with an unread run first, the newest unread run at the top, then the rest by project without repeating them", async () => {
    await open();
    expect(q('[data-testid="wm-schedule-list"] section')!.getAttribute("aria-label")).toBe("Unread");
    expect(unreadNames()).toHaveLength(3);
    expect(new Set(unreadNames())).toEqual(new Set(["Daily Ronda pulse", "Weekly disk audit", "ChatGPT extensions v1 reach and activation"]));
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(13);
    expect(groups().map((g) => [g.getAttribute("aria-label"), g.querySelectorAll("b").length])).toEqual([["Envie", 3], ["Leasebot", 2], ["MantaUI", 1], ["Ronda", 2], ["Team", 2]]);
    expect(qa('[data-testid="wm-schedule-unread"] small').every((e) => /^(Ronda|MantaUI) · Every /.test(e.textContent!))).toBe(true);
  });

  it("the newest unread run decides the order, whatever the project or the name", async () => {
    const f = schedulesFixture().summary;
    await open({ summary: { ...f, unreadBy: { rondachat: 3000, rondapuls: 1000, leasebotq: 2000 }, unread: 3 } });
    expect(unreadNames()).toEqual(["ChatGPT extensions v1 reach and activation", "Tenanture daily prod quality review", "Daily Ronda pulse"]);
  });

  it("a box that predates the per-routine unread times lists them from the unread runs it sends", async () => {
    const { unreadBy: _gone, ...older } = schedulesFixture().summary;
    void _gone;
    const unreadRun = (routineId: string, endedAt: number) => run({ id: `u${routineId}${endedAt}`, routineId, endedAt, readAt: null });
    await open({ summary: { ...older, findings: [unreadRun("mantadisk", 5000), unreadRun("rondapuls", 4000), unreadRun("rondapuls", 1000)] } });
    expect(unreadNames()).toEqual(["Weekly disk audit", "Daily Ronda pulse"]);
  });

  it("no routine unread: no Unread card", async () => {
    await open({ summary: { ...schedulesFixture().summary, unread: 0, unreadBy: {} } });
    expect(q('[data-testid="wm-schedule-unread"]')).toBeNull();
    expect(groups()).toHaveLength(5);
  });

  it("the search box narrows the list to the routines whose name or project matches, in the Unread card too", async () => {
    await open();
    expect(search().getAttribute("type")).toBe("search");
    expect(q('[role="search"] label')!.textContent).toBe("Search");
    await type(search(), "disk");
    expect(qa('[data-testid="wm-schedule-row"]').map((r) => r.querySelector("b")!.textContent)).toEqual(["Weekly disk audit"]);
    expect(groups()).toHaveLength(0); // the match is unread: it is in the Unread card
    await type(search(), "  RONDA ");
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(4); // by project, any case, trimmed
    await type(search(), "nothing like it");
    expect(q('[data-testid="wm-schedule-list"]')!.textContent).toBe("No routines match these filters.");
    await type(search(), "");
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(13);
  });

  it("the search box works with the chips: they narrow each other", async () => {
    await open();
    await press(chip("Last run", /^Failed/));
    await type(search(), "ronda");
    expect(qa('[data-testid="wm-schedule-row"]').map((r) => r.querySelector("b")!.textContent)).toEqual(["Follow-up PR fix live check (PR #657)", "Start a new website: 30-day check"]);
    await type(search(), "rent matcher"); // a routine of another last-run state
    expect(qa('[data-testid="wm-schedule-row"]')).toHaveLength(0);
  });

  it("a row opens that schedule", async () => {
    const { onOpen } = await open();
    await press(qa('[data-testid="wm-schedule-row"]').find((r) => r.textContent!.includes("Weekly disk audit"))!);
    expect(onOpen).toHaveBeenCalledWith("mantadisk", "runmantadisk"); // unread: straight to the report
  });

  it("New routine types 'Every Monday at 9, ' into Manta's conversation, nothing sent", async () => {
    await open();
    await press(button(/New routine/, q(".wm-top")!));
    expect(opens.typeIn).toHaveBeenCalledWith("manta", "Every Monday at 9, ");
  });

  it("when Manta's conversation can't be opened, the person is told", async () => {
    opens.typeIn.mockRejectedValue(new Error("opencode is not running"));
    await open();
    await press(button(/New routine/, q(".wm-top")!));
    expect(toasts().join(" ")).toContain("opencode is not running");
  });

  it("E1: no way to open Manta's conversation, no New routine", async () => {
    await open({ absent: ["agentsOpenChat"] });
    expect(button(/New routine/, q(".wm-top")!)).toBeUndefined();
  });

  it("with no schedule at all only the heading shows: no filters, no card", async () => {
    await open({ summary: { ...schedulesFixture().summary, routines: [], lastRuns: {} } });
    expect(q("h1")!.textContent).toBe("Routines");
    expect(q('[data-testid="wm-schedule-filters"]')).toBeNull();
    expect(q('[data-testid="wm-schedule-list"]')).toBeNull();
  });

  it("before the first answer it shows the loader (not an empty list); when the read failed, 'Couldn’t load routines' with Retry", async () => {
    const { reload } = await open({ summary: null, error: "the box didn’t answer" });
    expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load routines.");
    await press(button(/^Retry/));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="wm-schedule-list"]')).toBeNull();
  });
});

describe("a schedule's page", () => {
  type Over = { detail?: Partial<RoutineDetail>; update?: (...a: unknown[]) => unknown; runNow?: (...a: unknown[]) => unknown; absent?: string[]; get?: (...a: unknown[]) => unknown };
  const lead = { slug: "manta", name: "Manta", role: "lead", isolation: "none", description: "", model: null, color: "#000", builtIn: true, useWhen: null, notFor: null, notice: null, seats: [] };
  const open = async (over: Over = {}) => {
    const r = routine({ id: "rtn00001", name: "Weekly duplicate-merge review", cron: "0 10 * * 5", nextRunAt: T(25, 10) });
    const detail: RoutineDetail = { routine: r, memory: "", runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null }, ...over.detail };
    const onChanged = vi.fn();
    const onBack = vi.fn();
    const onOpenRun = vi.fn();
    const onOpenSettings = vi.fn();
    const { api, bus } = installMockApi(
      { agentsList: () => Promise.resolve([lead]), routinesGet: over.get ?? (() => Promise.resolve(detail)), routinesUpdate: over.update ?? (() => Promise.resolve(r)), routinesRunNow: over.runNow ?? (() => Promise.resolve({ run: run(), alreadyQueued: false })) },
      { absent: over.absent },
    );
    h = mount(<SchedulePage routineId="rtn00001" onBack={onBack} onOpenRun={onOpenRun} onOpenSettings={onOpenSettings} onChanged={onChanged} />);
    await h.flush();
    await h.flush();
    return { api, bus, onChanged, onBack, onOpenRun, onOpenSettings, detail };
  };
  const sw = () => q('input[role="switch"]') as HTMLInputElement | null;

  it("names the schedule, says when it runs, for which project and what it tells you; breadcrumb back to Schedules", async () => {
    const { onBack } = await open();
    expect(q("h1")!.textContent).toBe("Weekly duplicate-merge review");
    expect(q(".wm-lede")!.textContent).toBe("Every Friday at 10:00 · Envie · tells you only when something changed");
    expect(q('[data-testid="wm-schedule-crumbs"] b')!.textContent).toBe("Weekly duplicate-merge review");
    await press(button(/^Routines/, q('[data-testid="wm-schedule-crumbs"]')!));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("lists the runs newest first, each with its outcome and what it found, then the next run", async () => {
    await open({
      detail: {
        runs: [
          run({ id: "a", queuedAt: T(11, 10), startedAt: T(11, 10), endedAt: T(11, 10, 3), report: { outcome: "nothing", title: "t", summary: "All quiet.", body: "" } }),
          run({ id: "b", queuedAt: T(18, 10), startedAt: T(18, 10), endedAt: T(18, 10, 4), report: { outcome: "findings", title: "t", summary: "Two merges looked wrong.", body: "" } }),
        ],
      },
    });
    const rows = qa('[data-testid="wm-schedule-run"]');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Report ready"), expect.stringContaining("Nothing to report")]);
    expect(rows[0].textContent).toContain("Today at 10:00");
    expect(rows[0].textContent).toContain("Two merges looked wrong.");
    expect(rows[1].textContent).toContain("All quiet.");
    expect(q('[data-testid="wm-schedule-next"]')!.textContent).toMatch(/^Fri,? 25 Dec at 10:00 · next run$|^Fri,? Dec 25 at 10:00 · next run$/);
    // the next run comes after the runs
    expect(q('[data-testid="wm-schedule-runs"]')!.lastElementChild).toBe(q('[data-testid="wm-schedule-next"]'));
  });

  it("each run is a button that opens its report; the next run is not (nothing has happened yet)", async () => {
    const { onOpenRun } = await open({ detail: { runs: [run({ id: "a", report: { outcome: "findings", title: "t", summary: "Two merges looked wrong.", body: "" } }), run({ id: "b", status: "failed", error: "boom" })] } });
    const rows = qa('[data-testid="wm-schedule-run"]');
    expect(rows.every((r) => r.tagName === "BUTTON")).toBe(true);
    await press(rows[1]);
    expect(onOpenRun).toHaveBeenLastCalledWith("b");
    expect(q('[data-testid="wm-schedule-next"]')!.tagName).not.toBe("BUTTON");
  });

  it("a failed run is told in red, with the box's reason; the reminder of what a run can produce is there", async () => {
    await open({ detail: { runs: [run({ status: "failed", error: "PostHog returned 401" })] } });
    const r = q('[data-testid="wm-schedule-run"]')!;
    expect(r.querySelector("b")!.textContent).toBe("Failed");
    expect(r.querySelector("b")!.className).toContain("wm-bad");
    expect(r.textContent).toContain("PostHog returned 401");
    expect(h!.text()).toContain("What a run can produce");
    expect(h!.text()).toContain("A question");
  });

  it("says when the box lists only the latest runs", async () => {
    await open({ detail: { hasMore: true, runs: [run()] } });
    expect(h!.text()).toContain("Showing the latest 1 runs.");
  });

  describe("Active", () => {
    it("is on for an active schedule; switching it off asks the box, then shows what the box says", async () => {
      const r = routine({ id: "rtn00001", enabled: true });
      let enabled = true;
      const { api, onChanged } = await open({
        get: () => Promise.resolve({ routine: { ...r, enabled }, memory: "", runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } }),
        update: (_id: unknown, patch: unknown) => {
          enabled = (patch as { enabled: boolean }).enabled;
          return Promise.resolve({ ...r, enabled });
        },
      });
      expect(sw()!.checked).toBe(true);
      await press(sw()!);
      expect(api.calls.routinesUpdate).toEqual([["rtn00001", { enabled: false }]]);
      await h!.flush();
      expect(sw()!.checked).toBe(false);
      expect(onChanged).toHaveBeenCalled();
    });

    it("when the box refuses, the switch stays as it was and the person is told why", async () => {
      await open({ update: () => Promise.reject(new Error("the store is locked")) });
      await press(sw()!);
      await h!.flush();
      expect(sw()!.checked).toBe(true);
      expect(toasts().join(" ")).toMatch(/Couldn't switch off Weekly duplicate-merge review — the store is locked/);
    });

    it("a schedule that runs inside a chat has no switch and no Run now", async () => {
      await open({ detail: { routine: routine({ destination: { type: "session", sessionID: "s", followupId: "f", enabledBeforeMove: true } }) } });
      expect(sw()).toBeNull();
      expect(button(/^Run now/)).toBeUndefined();
      expect(q(".wm-lede")!.textContent).toContain("Runs inside a chat");
    });
  });

  describe("Run now", () => {
    it("asks the box to run it and says it is queued", async () => {
      const { api, onChanged } = await open();
      await press(button(/^Run now/));
      expect(api.calls.routinesRunNow).toEqual([["rtn00001"]]);
      expect(q('[role="status"]')!.textContent).toBe("Queued: runs now");
      expect(onChanged).toHaveBeenCalled();
    });
    it("says when it is already waiting in line", async () => {
      await open({ runNow: () => Promise.resolve({ run: run(), alreadyQueued: true }) });
      await press(button(/^Run now/));
      expect(q('[role="status"]')!.textContent).toBe("Already waiting in line");
    });
    it("a failure is a message with the reason, and nothing says queued", async () => {
      await open({ runNow: () => Promise.reject(new Error("the box is full")) });
      await press(button(/^Run now/));
      expect(toasts().join(" ")).toMatch(/Couldn't start the run — the box is full/);
      expect(q('[role="status"]')!.textContent).toBe("");
    });
  });

  describe("Change it…", () => {
    it("opens the routine's settings page; it opens nothing in Manta's conversation and changes nothing itself", async () => {
      const { api, onOpenSettings } = await open();
      await press(button(/^Change it…/));
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
      expect(opens.typeIn).not.toHaveBeenCalled();
      expect(api.calls.routinesUpdate).toBeUndefined();
    });
    it("is there whether or not Manta's conversation can be opened (it is a page, not a message)", async () => {
      await open({ absent: ["agentsOpenChat"] });
      expect(button(/^Change it…/)).toBeTruthy();
      expect(button(/^Run now/)).toBeTruthy();
    });
  });

  describe("reads", () => {
    it("a read that failed is 'Couldn’t load this schedule' with Retry, and the way back to Schedules stays", async () => {
      let fail = true;
      await open({ get: () => (fail ? Promise.reject(new Error("no such schedule")) : Promise.resolve({ routine: routine(), memory: "", runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } })) });
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load this routine.");
      expect(button(/^Routines/, q('[data-testid="wm-schedule-crumbs"]')!)).toBeTruthy();
      fail = false;
      await press(button(/^Retry/));
      await h!.flush();
      expect(q("h1")).toBeTruthy();
    });

    it("E2: left open for ten minutes it asks nothing more; ten hints in one second are at most two reads", async () => {
      vi.useFakeTimers();
      const get = vi.fn(() => Promise.resolve({ routine: routine(), memory: "", runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } }));
      let hint: () => void = () => {};
      installMockApi({ agentsList: () => Promise.resolve([lead]), routinesGet: get, onRoutinesUpdated: (cb: () => void) => ((hint = cb), () => {}) });
      h = mount(<SchedulePage routineId="rtn00001" onBack={() => {}} onOpenRun={() => {}} onOpenSettings={() => {}} onChanged={() => {}} />);
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
      expect(get).toHaveBeenCalledTimes(1);
      await act(async () => void (await vi.advanceTimersByTimeAsync(10 * 60_000)));
      expect(get).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 10; i++) {
        act(() => hint());
        await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
      }
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
      expect(get.mock.calls.length - 1).toBeLessThanOrEqual(2);
      expect(get.mock.calls.length).toBeGreaterThan(1);
    });
  });
});
