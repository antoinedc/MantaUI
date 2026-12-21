// @vitest-environment jsdom
//
// The project's Overview (UI build plan A2.1–A2.5, A2.7's states, E1, E2; row 4; round 6 §1–§2, round 9 §4): the sentence and the Earlier lines are the shared words, Now is a row per task, Next is
// in the box's order, Show all pages without a duplicate, `work:looked` after about two seconds, the pill's rule, the task panel from every row and every `#n`, and what the page does
// while loading, on an error and with nothing to say.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { NeedsYou } from "../../shared/types";
import type { ActivityRow, WorkActivity, WorkItem, WorkProject } from "../../shared/workTypes";
import { defaultClockFormat, defaultTimeFormat } from "../../shared/workWords.mjs";
import type { AgentsRead } from "../agents/useAgentsRead";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { installDialogShim } from "./dialogShim";
import { LOADER_DELAY_MS } from "./DelayedLoader";
import { art, facts, needsData, question } from "./homeFixtures";
import { Overview, LOOKED_AFTER_MS } from "./Overview";
import { resetInstructDrafts } from "./instructDraft";
import { endVisit } from "./projectVisit";
import { EARLIER, activity, ago, itemData, nowRow, projectData, status } from "./projectFixtures";
import { WorkTaskPanel } from "./TaskPanel";
import { closeWorkItem } from "./taskPanelStore";

type Fixture = { cases: Array<{ name: string; facts: WorkProject["facts"]; sentence: string }>; earlierCases: Array<{ name: string; earlier: WorkProject["earlier"]; lines: { line1: string; line2: string | null } | null }> };
const fixture: Fixture = JSON.parse(readFileSync(resolve(process.cwd(), "src/shared/workWords.fixture.json"), "utf8"));
/** The fixture writes a time as "@<ms>"; the page writes it the way the system's locale does. */
const inLocale = (text: string, f: (ms: number) => string) => text.replace(/@(\d+)/g, (_m, ms: string) => f(Number(ms)));

const needsRead = (data: NeedsYou | null): AgentsRead<NeedsYou> => ({ data, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()) });

beforeAll(installDialogShim);
afterAll(() => vi.restoreAllMocks());

describe("Overview", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let workHeard: Set<(p: { projects: string[]; version: number }) => void>;
  let onShowWhere: ReturnType<typeof vi.fn>;
  let looked: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetStore();
    workHeard = new Set();
    onShowWhere = vi.fn(() => Promise.resolve());
    looked = vi.fn(() => Promise.resolve({ lastLookedAt: 1 }));
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeWorkItem();
    vi.useRealTimers();
    endVisit("envie");
    resetInstructDrafts();
  });

  const open = async (overrides: Record<string, unknown> = {}, { needs = needsData(), absent = [] as string[] } = {}) => {
    ({ api } = installMockApi(
      {
        workProject: () => Promise.resolve(projectData()),
        artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }),
        workActivity: () => Promise.resolve({ rows: [], nextCursor: null }),
        workItem: () => Promise.resolve(itemData()),
        workLooked: looked,
        agentsList: () => Promise.resolve([]),
        onWorkChanged: (cb: (p: { projects: string[]; version: number }) => void) => {
          workHeard.add(cb);
          return () => void workHeard.delete(cb);
        },
        ...overrides,
      },
      { absent },
    ));
    h = mount(
      <>
        <Overview slug="envie" name="Envie" needs={needsRead(needs)} onOpenNeed={() => {}} />
        <WorkTaskPanel onShowWhere={onShowWhere as never} />
      </>,
    );
    await h.flush();
    await h.flush();
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const press = (b: HTMLElement) => act(async () => void b.click());
  const rows = (phase?: string) => qa(`[data-testid="wm-activity-row"]${phase ? `[data-phase="${phase}"]` : ""}`);
  const rowTitles = (phase: string) => rows(phase).map((r) => r.querySelector(".wm-t")!.textContent);
  const panel = () => q('dialog[data-testid="wm-task-panel"]') as HTMLDialogElement;
  const hint = () => act(async () => workHeard.forEach((cb) => cb({ projects: ["envie"], version: 2 })));
  const fakeTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
  const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

  describe("A2.1 the words are the shared ones", () => {
    it("the sentence is workWords' statusSentence of the box's facts, for every fixture case", async () => {
      for (const c of fixture.cases) {
        await open({ workProject: () => Promise.resolve(projectData({ facts: c.facts })) });
        expect(q('[data-testid="wm-sentence"]')!.textContent, c.name).toBe(inLocale(c.sentence, (ms) => defaultTimeFormat(ms)));
        h!.unmount();
        h = null;
      }
    });

    it("Earlier's two lines are workWords' earlierLines of the box's `earlier`, for every fixture case", async () => {
      for (const c of fixture.earlierCases) {
        await open({ workProject: () => Promise.resolve(projectData({ earlier: c.earlier, now: [nowRow()], next: [] })) });
        if (!c.lines) {
          expect(q('[data-testid="wm-earlier"]'), c.name).toBeNull();
        } else {
          expect(q('[data-testid="wm-earlier-l1"]')!.textContent, c.name).toBe(inLocale(c.lines.line1, (ms) => defaultClockFormat(ms)));
          expect(q('[data-testid="wm-earlier-l2"]')?.textContent ?? null, c.name).toBe(c.lines.line2);
        }
        h!.unmount();
        h = null;
      }
    });
  });

  describe("A2.2 Now, Next and Earlier", () => {
    it("Now is a row per item: an item with two runs is one row", async () => {
      await open({ workProject: () => Promise.resolve(projectData({ now: [nowRow({ runs: 2 }), nowRow({ itemId: "itm_212", number: 212, title: "Second" })] })) });
      expect(rows("now")).toHaveLength(2);
      expect(rowTitles("now")).toEqual(["#210Send duplicate-merge numbers to PostHog", "#212Second"]);
    });

    it("every row shows the model by its catalogue name; Auto is a way of choosing, never a model's name", async () => {
      await open({ workProject: () => Promise.resolve(projectData({ now: [nowRow({ model: null }), nowRow({ itemId: "itm_212", number: 212, model: "anthropic/claude-sonnet-5-5", auto: true })] })) });
      expect(rows("now").map((r) => r.querySelector(".wm-mdl")!.textContent)).toEqual(["Dev", "Dev · claude-sonnet-5-5 (auto)"]);
    });

    it("a long title and a long activity line are one line with an ellipsis, and the whole text is the tooltip", async () => {
      const title = "Location checks: judge “same area” by geocoded distance, not town or street names (suburbs, neighbouring streets)";
      const line = "Now I have enough context. Let me look at how the location check compares names today and where the geocoder is called";
      await open({ workProject: () => Promise.resolve(projectData({ now: [nowRow({ title, line })] })) });
      const t = rows("now")[0].querySelector<HTMLElement>(".wm-t")!;
      const s = rows("now")[0].querySelector<HTMLElement>(".wm-s")!;
      expect([t.className, s.className]).toEqual(["wm-t wm-1line", "wm-s wm-1line"]);
      expect([t.getAttribute("title"), s.getAttribute("title")]).toEqual([title, `${line} · next: review`]);
    });

    it("Next is queued, then waits, then scheduled, whatever order the box sent; an open item with no step is not a row", async () => {
      await open({
        workProject: () =>
          Promise.resolve(
            projectData({
              next: [
                { kind: "scheduled", title: "Weekly check", at: Date.now() + 86_400_000 },
                { kind: "open", itemId: "itm_53", number: 53, title: "Open one" },
                { kind: "wait", title: "", waitKind: "plan", provider: "Codex", count: 16, at: Date.now() + 86_400_000 },
                { kind: "queued", queuedFor: "start", itemId: "itm_9", number: 9, title: "Queued one" },
              ],
            }),
          ),
      });
      expect(rowTitles("next")).toEqual(["#9Queued one", "16 tasks resume when the Codex plan resets", "Weekly check"]);
    });

    it("tasks waiting for a free slot are one row, in plain words, however many ways the box counted them", async () => {
      await open({
        workProject: () =>
          Promise.resolve(
            projectData({
              next: [
                { kind: "queued", queuedFor: "slot", itemId: "itm_235", number: 235, title: "Menu recognition" },
                { kind: "wait", title: "", waitKind: "slots", scope: "project", project: "envie", count: 10 },
              ],
            }),
          ),
      });
      expect(rowTitles("next")).toEqual(["11 tasks waiting for a free slot (the box is busy)"]);
      expect(q('[data-testid="wm-activity"]')!.textContent).not.toMatch(/queued/i);
    });

    it("Earlier is not drawn when the box has none; a project with nothing in Now or Next then has no Activity either", async () => {
      await open({ workProject: () => Promise.resolve(projectData({ earlier: null, now: [], next: [] })) });
      expect(q('[data-testid="wm-earlier"]')).toBeNull();
      expect(q('[data-testid="wm-activity"]')).toBeNull();
      h!.unmount();
      await open({ workProject: () => Promise.resolve(projectData({ earlier: null })) });
      expect(q('[data-testid="wm-earlier"]')).toBeNull();
      expect(q('[data-testid="wm-activity"]')).not.toBeNull();
    });

    it("Earlier is one summary row; Show all reads the feed from the boundary on, page after page, and a row on two pages is one row", async () => {
      const row = (at: number, over: Partial<ActivityRow> = {}) => activity({ at, itemId: `itm_${at}`, number: at, title: `t${at}`, ...over });
      const pages: Record<string, WorkActivity> = {
        first: { rows: [row(5), row(4), row(3)], nextCursor: "c1" },
        c1: { rows: [row(3), row(2), row(1)], nextCursor: null }, // the feed moved: the boundary row came again
      };
      await open({ workActivity: (i: { cursor?: string }) => Promise.resolve(pages[i.cursor ?? "first"]) });
      expect(rows("earlier")).toHaveLength(0);
      expect(api.calls.workActivity ?? []).toHaveLength(0);
      const more = qa("button").find((b) => b.textContent === `Show all ${EARLIER.total}`)!;
      expect(more.getAttribute("aria-expanded")).toBe("false");
      await press(more);
      await h!.flush();
      expect(rowTitles("earlier")).toEqual(["#1t1", "#2t2", "#3t3", "#4t4", "#5t5"]); // oldest first, no duplicate
      expect(api.calls.workActivity.map((c) => c[0])).toEqual([
        { project: "envie", after: EARLIER.since, limit: 100 },
        { project: "envie", after: EARLIER.since, limit: 100, cursor: "c1" },
      ]);
      const hide = qa("button").find((b) => b.textContent === "Hide")!;
      expect(hide.getAttribute("aria-expanded")).toBe("true");
      await press(hide);
      expect(rows("earlier")).toHaveLength(0);
    });

    it("a feed that fails says so in one line with Retry, inside Earlier", async () => {
      let fail = true;
      await open({ workActivity: () => (fail ? Promise.reject(new Error("The box is busy")) : Promise.resolve({ rows: [activity()], nextCursor: null })) });
      await press(qa("button").find((b) => /^Show all/.test(b.textContent ?? ""))!);
      await h!.flush();
      expect(q(".wm-act-note")!.textContent).toBe("Couldn’t load earlier activity.Retry");
      fail = false;
      await press(qa("button").find((b) => b.textContent === "Retry")!);
      await h!.flush();
      expect(q(".wm-act-note")).toBeNull();
      expect(rows("earlier")).toHaveLength(1);
    });

    it("the range select: the first option says when the last look was; Today and Last 7 days read the feed from there and list its rows without the summary", async () => {
      await open({ workActivity: () => Promise.resolve({ rows: [activity()], nextCursor: null }) });
      const select = q('select[aria-label="Show activity since"]') as HTMLSelectElement;
      expect([...select.options].map((o) => o.textContent)).toEqual([`Since you last looked · ${defaultClockFormat(EARLIER.since)}`, "Today", "Last 7 days"]);
      await act(async () => {
        select.value = "week";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await h!.flush();
      expect(q('[data-testid="wm-earlier"]')).toBeNull();
      expect(rows("earlier")).toHaveLength(1);
      const asked = api.calls.workActivity.at(-1)![0] as { after: number };
      expect(Date.now() - asked.after).toBeGreaterThan(6.9 * 86_400_000);
      expect(Date.now() - asked.after).toBeLessThan(7.1 * 86_400_000);
    });
  });

  describe("A2.3 work:looked", () => {
    it("is sent once, after about two seconds on screen", async () => {
      fakeTime();
      await open();
      await tick(LOOKED_AFTER_MS - 500);
      expect(looked).not.toHaveBeenCalled();
      await tick(700);
      expect(looked).toHaveBeenCalledTimes(1);
      expect(looked.mock.calls[0][0]).toMatchObject({ project: "envie" });
      await hint();
      await tick(60_000);
      expect(looked).toHaveBeenCalledTimes(1);
    });

    it("is never sent for a visit shorter than two seconds", async () => {
      fakeTime();
      await open();
      await tick(LOOKED_AFTER_MS - 500);
      h!.unmount();
      h = null;
      await tick(10_000);
      expect(looked).not.toHaveBeenCalled();
    });

    it("the two seconds count from when the page has something on screen, not from the first paint", async () => {
      fakeTime();
      let resolve: (v: WorkProject) => void = () => {};
      await open({ workProject: () => new Promise<WorkProject>((r) => (resolve = r)) });
      await tick(LOOKED_AFTER_MS + 500); // still loading
      expect(looked).not.toHaveBeenCalled();
      await act(async () => resolve(projectData()));
      await tick(LOOKED_AFTER_MS + 100);
      expect(looked).toHaveBeenCalledTimes(1);
    });

    it("Earlier keeps its boundary for the rest of the visit, however the box moves its own", async () => {
      fakeTime();
      let earlier: WorkProject["earlier"] = EARLIER;
      await open({ workProject: () => Promise.resolve(projectData({ earlier })) });
      const before = q('[data-testid="wm-earlier-l1"]')!.textContent;
      await tick(LOOKED_AFTER_MS + 100);
      expect(looked).toHaveBeenCalledTimes(1);
      earlier = { ...EARLIER, since: ago(1), counts: { shipped: 1, checks: 0, decisions: 0, failed: 0, failedThenPassed: 0 }, names: { kind: "shipped", items: [], more: 0 }, total: 1 }; // what the box says once the look is written
      await hint();
      await tick(2000);
      await h!.flush();
      expect(api.calls.workProject.length).toBeGreaterThan(1);
      expect(q('[data-testid="wm-earlier-l1"]')!.textContent).toBe(before);
    });

    it("the visit is the project's page, not the tab: coming back to the Overview from its Conversation tab keeps the boundary and marks nothing twice; leaving the page starts a new visit", async () => {
      fakeTime();
      let earlier: WorkProject["earlier"] = EARLIER;
      const read = { workProject: () => Promise.resolve(projectData({ earlier })) };
      await open(read);
      const before = q('[data-testid="wm-earlier-l1"]')!.textContent;
      await tick(LOOKED_AFTER_MS + 100);
      expect(looked).toHaveBeenCalledTimes(1);
      h!.unmount(); // the Conversation tab: the Overview is not drawn
      h = null;
      earlier = { ...EARLIER, since: ago(1), counts: { shipped: 1, checks: 0, decisions: 0, failed: 0, failedThenPassed: 0 }, names: { kind: "shipped", items: [], more: 0 }, total: 1 };
      await open(read); // back on the Overview
      expect(q('[data-testid="wm-earlier-l1"]')!.textContent).toBe(before);
      await tick(LOOKED_AFTER_MS + 100);
      expect(looked).toHaveBeenCalledTimes(1);
      h!.unmount();
      h = null;
      endVisit("envie"); // the project's page was left
      await open(read);
      expect(q('[data-testid="wm-earlier-l1"]')!.textContent).not.toBe(before);
      await tick(LOOKED_AFTER_MS + 100);
      expect(looked).toHaveBeenCalledTimes(2);
    });

    it("a mark the box did not take is a warning, not a broken page", async () => {
      fakeTime();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      looked.mockRejectedValue(new Error("down"));
      await open();
      await tick(LOOKED_AFTER_MS + 100);
      expect(warn).toHaveBeenCalled();
      expect(q('[data-testid="wm-activity"]')).not.toBeNull();
    });
  });

  describe("A2.4 the pill", () => {
    it("names the state, and pressing it shows the rule: five rows, the matched one marked", async () => {
      await open();
      const pill = q(".wm-pillbtn")!;
      expect(pill.getAttribute("aria-label")).toBe("How this status is decided");
      expect(pill.textContent).toBe("2 decisions need you");
      expect(q('[data-testid="wm-rule"]')!.hasAttribute("hidden")).toBe(true); // popover not supported in jsdom: the fallback keeps it closed until pressed
      await press(pill);
      const rule = q('[data-testid="wm-rule"]')!;
      expect(rule.hasAttribute("hidden")).toBe(false);
      expect([...rule.querySelectorAll("tr")].map((tr) => [tr.children[0].textContent, tr.hasAttribute("data-matched")])).toEqual([["Needs you", true], ["Failed", false], ["Blocked", false], ["On track", false], ["Quiet", false]]);
      expect(rule.querySelector("tr[data-matched] td:last-child")!.textContent).toContain("✓");
      expect(rule.textContent).toContain("The first row that matches wins.");
      act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
      expect(rule.hasAttribute("hidden")).toBe(true);
    });

    it("where the browser has no popover, a press outside the panel closes it (as its own text says), and a press inside or on the pill does not", async () => {
      await open();
      const rule = q('[data-testid="wm-rule"]')!;
      await press(q(".wm-pillbtn")!);
      expect(rule.hasAttribute("hidden")).toBe(false);
      act(() => void rule.querySelector("td")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
      expect(rule.hasAttribute("hidden")).toBe(false);
      expect(rule.textContent).toContain("Press Esc or click outside it to close.");
      act(() => void document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
      expect(rule.hasAttribute("hidden")).toBe(true);
    });
  });

  describe("A2.5 the task panel", () => {
    const opened = () => panel().hasAttribute("open");
    const heading = () => panel().querySelector("h1")!.textContent;

    it("opens from a Now row, a Next row and an expanded Earlier row, each with its own task", async () => {
      await open(
        { workActivity: () => Promise.resolve({ rows: [activity()], nextCursor: null }), workItem: ({ item }: { item: string | number }) => Promise.resolve(itemData({ item: { id: String(item), number: 7, title: `Task ${item}`, state: "active", priority: "normal" } })) },
      );
      const via = async (button: HTMLElement) => {
        await press(button);
        await h!.flush();
        expect(opened()).toBe(true);
        const last = api.calls.workItem.at(-1)![0];
        act(() => panel().close());
        expect(opened()).toBe(false);
        return last;
      };
      expect(await via(rows("now")[0].querySelector("button")!)).toEqual({ item: "itm_210", project: "envie" });
      expect(await via(rows("next")[0].querySelector("button")!)).toEqual({ item: "itm_53", project: "envie" });
      await press(qa("button").find((b) => /^Show all/.test(b.textContent ?? ""))!);
      await h!.flush();
      expect(await via(rows("earlier")[0].querySelector("button")!)).toEqual({ item: "itm_82", project: "envie" });
    });

    it("a wait and a schedule have no panel: they are not buttons", async () => {
      await open();
      const scheduled = rows("next").find((r) => r.textContent!.includes("Weekly check"))!;
      expect(scheduled.querySelector("button")).toBeNull();
    });

    it("Esc and a click outside close it; the heading names the task, the subtitle says where it started", async () => {
      await open();
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect(heading()).toBe("#210 Send duplicate-merge numbers to PostHog");
      expect(panel().querySelector(".wm-sheet-sub")!.textContent).toMatch(/^Started from your request · /);
      expect(panel().getAttribute("closedby")).toBe("any");
      act(() => panel().close()); // Esc
      expect(opened()).toBe(false);
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      vi.spyOn(panel(), "getBoundingClientRect").mockReturnValue({ left: 700, right: 1200, top: 0, bottom: 900, width: 500, height: 900, x: 700, y: 0, toJSON() {} });
      act(() => void panel().dispatchEvent(new MouseEvent("pointerdown", { clientX: 300, clientY: 400, bubbles: true })));
      act(() => void panel().dispatchEvent(new MouseEvent("pointerup", { clientX: 300, clientY: 400, bubbles: true })));
      expect(opened()).toBe(false);
    });

    it("the facts are what is happening, who, the model and how long; the history is the task's, oldest first, on the rail", async () => {
      await open();
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect([...panel().querySelectorAll(".wm-kv-row")].map((r) => r.textContent)).toEqual(["NowDev is running the tests", "WhoDev", "Modelclaude-sonnet-5-5", "Running for28 min"]);
      const history = [...panel().querySelectorAll(".wm-sb .wm-row")];
      expect(history.map((r) => r.querySelector(".wm-t")!.textContent)).toEqual(["Added", "Design", "Build and tests"]);
      // a long label is clamped to two lines (not one), so most of it can be read without a hover; the facts' value is clamped the same way
      expect(history.map((r) => r.querySelector(".wm-t")!.className)).toEqual(["wm-t wm-clamp", "wm-t wm-clamp", "wm-t wm-clamp"]);
      expect([...panel().querySelectorAll(".wm-kv dd .wm-clamp")]).toHaveLength(4);
      // who did it and on what are parts of their own, under the label: the agent secondary, the model muted
      expect(history.map((r) => [r.querySelector(".wm-ha")?.textContent ?? null, r.querySelector(".wm-hm")?.textContent ?? null])).toEqual([[null, null], ["Product designer", "gpt-6.2-astra"], ["Dev", "claude-sonnet-5-5"]]);
      expect(history.map((r) => r.querySelector(".wm-logo")!.getAttribute("data-state"))).toEqual(["queued", "ok", "run"]); // the run still going is the one that breathes
    });

    it("Open <agent>'s session is there only when a run has a session; Show where it started only when the task came from a message", async () => {
      await open({ workItem: () => Promise.resolve(itemData({ runs: [], header: { pill: "running" } })) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect([...panel().querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Expand", "Close"]); // the panel's own two buttons; no action is drawn
      act(() => panel().close());
      h!.unmount();
      await open();
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect([...panel().querySelectorAll(".wm-acts button")].map((b) => b.firstChild!.textContent)).toEqual(["Open Dev’s session", "Show where it started"]);
    });

    it("Open <agent>'s session opens the run's window (the box's open-session) and the panel closes", async () => {
      const activateWindow = vi.fn(() => {
        useStore.setState((s) => ({ navSeq: s.navSeq + 1 }));
        return Promise.resolve();
      });
      useStore.setState({ refresh: (() => Promise.resolve()) as never, activateWindow: activateWindow as never });
      await open({ delegateOpenSession: () => Promise.resolve({ ok: true, tmuxSession: "envie", windowIndex: 4 }) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      await press(panel().querySelector<HTMLElement>(".wm-acts button")!);
      await h!.flush();
      expect(api.calls.delegateOpenSession).toEqual([[{ jobId: "job_210" }]]);
      expect(activateWindow).toHaveBeenCalledWith("envie", 4);
      expect(opened()).toBe(false);
    });

    it("a session that can't be opened is said in the panel, which stays", async () => {
      await open({ delegateOpenSession: () => Promise.resolve({ ok: false, error: "The window is gone" }) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      await press(panel().querySelector<HTMLElement>(".wm-acts button")!);
      await h!.flush();
      expect(panel().querySelector('[role="alert"]')!.textContent).toBe("The window is gone");
      expect(opened()).toBe(true);
    });

    it("Show where it started asks App to open that conversation, with the project and the message; a refusal is said in the panel", async () => {
      await open();
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      const where = () => [...panel().querySelectorAll<HTMLElement>(".wm-acts button")].find((b) => b.textContent!.startsWith("Show where it started"))!;
      onShowWhere.mockRejectedValueOnce(new Error("Couldn’t open the conversation: it isn’t open any more."));
      await press(where());
      await h!.flush();
      expect(panel().querySelector('[role="alert"]')!.textContent).toBe("Couldn’t open the conversation: it isn’t open any more.");
      expect(opened()).toBe(true);
      await press(where());
      await h!.flush();
      expect(onShowWhere).toHaveBeenLastCalledWith("envie", { requestId: "req_210", sessionId: "ses_envie", messageId: "msg_1" });
      expect(opened()).toBe(false);
    });

    it("a task that can't be read is one calm line with Retry, inside the panel", async () => {
      let fail = true;
      await open({ workItem: () => (fail ? Promise.reject(new Error("The box is busy")) : Promise.resolve(itemData())) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect(heading()).toBe("#210 Send duplicate-merge numbers to PostHog"); // the row's own words, until the read answers
      expect(panel().querySelector(".wm-read-error")!.textContent).toBe("Couldn’t load this task’s history.Retry");
      fail = false;
      await press([...panel().querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Retry")!);
      await h!.flush();
      expect(panel().querySelector(".wm-read-error")).toBeNull();
      expect(panel().querySelector(".wm-kv")).not.toBeNull();
    });

    it("the pill says where the task stands, and a done task's result", async () => {
      const done: WorkItem = itemData({ header: { pill: "done" }, now: null, result: { status: "done", at: ago(77), text: "Shipped" }, runs: [{ jobId: "job_1", sessionId: "ses_1", status: "done", live: false }] });
      await open({ workItem: () => Promise.resolve(done) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect(panel().querySelector(".wm-pill")!.textContent).toBe("Done");
      expect(panel().querySelector(".wm-kv")!.textContent).toMatch(/^ResultShipped at /);
      expect(panel().querySelector(".wm-acts button")!.querySelector("small")!.textContent).toBe("The transcript of the run that did it, read-only.");
    });
  });

  describe("what the person can do about a failed task", () => {
    const failed = (over: Partial<ActivityRow> = {}) => activity({ at: ago(30), kind: "run-ended", status: "failed", itemId: "itm_214", number: 214, title: "Export the numbers", text: "time-limit", durationMs: 4 * 3_600_000, ...over });
    const showAll = async () => {
      await press(qa("button").find((b) => /^Show all/.test(b.textContent ?? ""))!);
      await h!.flush();
    };
    const buttonsOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLButtonElement>(".wm-fail-btns button")].map((b) => b.textContent);

    it("a failed row whose failure stands shows its reason and the actions the box offers; one that doesn't stand, or any other row, shows none", async () => {
      await open({ workActivity: () => Promise.resolve({ rows: [failed({ actions: ["run-again", "drop"] }), failed({ at: ago(50), itemId: "itm_215", number: 215, title: "Passed since" }), activity({ at: ago(60), actions: ["drop"] })], nextCursor: null }) });
      await showAll();
      const [standing, over, shipped] = rows("earlier").reverse();
      expect(standing.querySelector(".wm-s")!.textContent).toBe("Ran out of time after 4 h");
      expect(buttonsOf(standing)).toEqual(["Run again", "Drop"]);
      expect(over.querySelector(".wm-s")!.textContent).toBe("Ran out of time after 4 h");
      expect(buttonsOf(over)).toEqual([]);
      expect(buttonsOf(shipped), "actions on a row that is not a failed run are not drawn").toEqual([]);
    });

    it("Run again on a row calls the box with the task and says it did; the row is not a second button inside the row's own button", async () => {
      const workRunAgain = vi.fn(() => Promise.resolve({ ok: true }));
      await open({ workRunAgain, workActivity: () => Promise.resolve({ rows: [failed({ actions: ["run-again", "drop"] })], nextCursor: null }) });
      await showAll();
      const row = rows("earlier")[0];
      expect(row.querySelector("button button")).toBeNull();
      await press([...row.querySelectorAll<HTMLButtonElement>(".wm-fail-btns button")].find((b) => b.textContent === "Run again")!);
      expect(workRunAgain).toHaveBeenCalledWith({ item: "itm_214", project: "envie" });
      expect(useStore.getState().appToasts.map((t) => t.message)).toEqual(["#214 is queued to run again."]);
    });

    it("a handed-over task's failed row offers Resume first; pressing it calls the box with the task and says it did", async () => {
      const workResume = vi.fn(() => Promise.resolve({ ok: true }));
      useStore.setState({ appToasts: [] });
      await open({ workResume, workActivity: () => Promise.resolve({ rows: [failed({ text: "the run was cut off — opencode stopped before it finished", actions: ["resume", "run-again", "drop"] })], nextCursor: null }) });
      await showAll();
      const row = rows("earlier")[0];
      expect(row.querySelector(".wm-s")!.textContent).toBe("Cut off by a restart");
      expect(buttonsOf(row)).toEqual(["Resume", "Run again", "Drop"]);
      await press([...row.querySelectorAll<HTMLButtonElement>(".wm-fail-btns button")].find((b) => b.textContent === "Resume")!);
      expect(workResume).toHaveBeenCalledWith({ item: "itm_214", project: "envie" });
      expect(useStore.getState().appToasts.map((t) => t.message)).toEqual(["#214 is picking up where it left off."]);
    });

    it("the task panel offers Resume first for a handed-over task whose job can be picked up", async () => {
      const failure: WorkItem["failure"] = { actions: ["resume", "run-again", "drop"], endReason: "the run was cut off — opencode stopped before it finished", at: ago(30) };
      await open({ workItem: () => Promise.resolve(itemData({ header: { pill: "next" }, now: null, failure })) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect(buttonsOf(panel())).toEqual(["Resume", "Run again", "Drop"]);
    });

    it("the task panel says why and offers the same actions; a task with no standing failure has none", async () => {
      const failure: WorkItem["failure"] = { actions: ["run-again", "drop"], endReason: "time-limit", durationMs: 4 * 3_600_000, at: ago(30) };
      await open({ workItem: () => Promise.resolve(itemData({ header: { pill: "next" }, now: null, failure })) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect(panel().querySelector("[data-testid=wm-panel-failure] .wm-panel-fail-line")!.textContent).toBe("Ran out of time after 4 h");
      expect(buttonsOf(panel())).toEqual(["Run again", "Drop"]);
      act(() => panel().close());
      h!.unmount();
      await open({ workItem: () => Promise.resolve(itemData({ header: { pill: "next" }, now: null })) });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect(panel().querySelector("[data-testid=wm-panel-failure]")).toBeNull();
    });

    it("Reconnect opens the login of the FAILED run's model, not of the newest agent in the history", async () => {
      const asked: Array<{ provider?: string }> = [];
      const onSettings = (e: Event) => asked.push((e as CustomEvent).detail);
      window.addEventListener("manta-open-settings", onSettings);
      try {
        const failure: WorkItem["failure"] = { actions: ["drop"], endReason: "OAuth access token has been revoked.", at: ago(30), model: "openai/gpt-6.2-sol" };
        // the newest agent entry of the history is an Anthropic reviewer: the failed run (older) ran on OpenAI
        const history: WorkItem["history"] = [
          { at: ago(5), kind: "run-ended", status: "done", agent: "reviewer", agentName: "Reviewer", model: "anthropic/claude-opus-5-5", text: "Review" },
          { at: ago(30), kind: "run-ended", status: "failed", agent: "dev", agentName: "Dev", model: "openai/gpt-6.2-sol", text: "OAuth access token has been revoked." },
        ];
        await open({ workItem: () => Promise.resolve(itemData({ header: { pill: "next" }, now: null, failure, history })) });
        await press(rows("now")[0].querySelector("button")!);
        await h!.flush();
        await press([...panel().querySelectorAll<HTMLButtonElement>(".wm-fail-btns button")].find((b) => b.textContent === "Reconnect")!);
        expect(asked).toEqual([{ section: "accounts", provider: "codex" }]);
      } finally {
        window.removeEventListener("manta-open-settings", onSettings);
      }
    });

    it("Reconnect in the task panel closes the panel and opens Settings → Accounts for a lost login", async () => {
      const asked: unknown[] = [];
      const onSettings = (e: Event) => asked.push((e as CustomEvent).detail);
      window.addEventListener("manta-open-settings", onSettings);
      try {
        const failure: WorkItem["failure"] = { actions: ["drop"], endReason: "OAuth access token has been revoked.", at: ago(30), model: "anthropic/claude-sonnet-5-5" };
        await open({ workItem: () => Promise.resolve(itemData({ header: { pill: "next" }, now: null, failure, history: [{ at: ago(30), kind: "run-ended", status: "failed", agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", text: "OAuth access token has been revoked." }] })) });
        await press(rows("now")[0].querySelector("button")!);
        await h!.flush();
        expect(panel().querySelector(".wm-panel-fail-line")!.textContent).toBe("Lost its login to the model provider");
        await press([...panel().querySelectorAll<HTMLButtonElement>(".wm-fail-btns button")].find((b) => b.textContent === "Reconnect")!);
        expect(panel().hasAttribute("open")).toBe(false);
        expect(asked).toEqual([{ section: "accounts", provider: "claude" }]);
      } finally {
        window.removeEventListener("manta-open-settings", onSettings);
      }
    });
  });

  describe("what the page shows", () => {
    it("Needs you is this project's only, with no project name on its cards; Ready is this project's", async () => {
      const needs = needsData({ questions: [question({ project: "envie" }), question({ project: "ronda", id: "sq_2" })] });
      await open({ artifactsReady: () => Promise.resolve({ rows: [art()], counts: { byProject: { envie: 1 }, total: 1 } }) }, { needs });
      expect(qa('[data-testid="wm-decision"]')).toHaveLength(1);
      expect(q('[data-testid="wm-decision"] .wm-ask-h')!.textContent).toMatch(/^Asked /);
      expect(api.calls.artifactsReady[0][0]).toEqual({ project: "envie" });
      expect(q('[data-testid="wm-artifact"] .wm-aproj')).toBeNull();
    });

    it("the order: the name and pill, the sentence, Needs you, Ready for you, Activity, then the instruct box", async () => {
      await open({ artifactsReady: () => Promise.resolve({ rows: [art()], counts: { byProject: { envie: 1 }, total: 1 } }) }, { needs: needsData({ questions: [question()] }) });
      expect(q("h1")!.textContent).toBe("Envie");
      expect(q(".wm-titlerow .wm-pillbtn")!.textContent).toBe("2 decisions need you");
      expect(qa("section h2").map((x) => x.textContent!.replace(/\s*New$/, ""))).toEqual(["Needs you", "Ready for you", "Activity"]);
      expect(q('[data-testid="wm-instruct"]')).not.toBeNull();
    });

    it("Loading: the name stays, the loader comes after 300 ms, and there is no instruct box until there is something to talk about", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      let resolve: (v: WorkProject) => void = () => {};
      await open({ workProject: () => new Promise<WorkProject>((r) => (resolve = r)) });
      expect(q("h1")!.textContent).toBe("Envie");
      expect(q(".wm-loader")).toBeNull();
      await tick(LOADER_DELAY_MS + 50);
      expect(q(".wm-loader")).not.toBeNull();
      expect(q('[data-testid="wm-instruct"]')).toBeNull();
      await act(async () => resolve(projectData()));
      expect(q(".wm-loader")).toBeNull();
      expect(q('[data-testid="wm-activity"]')).not.toBeNull();
    });

    it("Error: one calm line with Retry and the title kept; Retry asks again", async () => {
      let fail = true;
      await open({ workProject: () => (fail ? Promise.reject(new Error("The box is busy")) : Promise.resolve(projectData())) });
      expect(q("h1")!.textContent).toBe("Envie");
      expect(q('[role="alert"]')!.textContent).toBe("Couldn’t load Envie.Retry");
      expect(q('[data-testid="wm-activity"]')).toBeNull();
      expect(q('[data-testid="wm-instruct"]')).not.toBeNull();
      fail = false;
      await press(qa("button").find((b) => b.textContent === "Retry")!);
      await h!.flush();
      expect(q(".wm-read-error")).toBeNull();
      expect(q('[data-testid="wm-activity"]')).not.toBeNull();
    });

    it("Empty: the Quiet pill, “Nothing is running or waiting.”, no Needs you, Ready or Activity; the instruct box stays", async () => {
      await open({ workProject: () => Promise.resolve(projectData({ status: status("quiet"), facts: facts(), earlier: null, now: [], next: [] })) });
      expect(q(".wm-pillbtn")!.textContent).toBe("Quiet");
      expect(q('[data-testid="wm-sentence"]')!.textContent).toBe("Nothing is running or waiting.");
      expect(qa("section")).toHaveLength(0);
      expect(q('[data-testid="wm-instruct"]')).not.toBeNull();
    });
  });

  describe("E1 a control with nothing behind it is not drawn", () => {
    it("the instruct box needs the box's project conversation and a way to send", async () => {
      await open({}, { absent: ["agentsOpenProjectChat"] });
      expect(q('[data-testid="wm-instruct"]')).toBeNull();
      h!.unmount();
      await open({}, { absent: ["opencodePrompt"] });
      expect(q('[data-testid="wm-instruct"]')).toBeNull();
    });

    it("the panel has no Open session button on a transport that cannot open one", async () => {
      await open({}, { absent: ["delegateOpenSession"] });
      await press(rows("now")[0].querySelector("button")!);
      await h!.flush();
      expect([...panel().querySelectorAll(".wm-acts button")].map((b) => b.firstChild!.textContent)).toEqual(["Show where it started"]);
    });
  });

  describe("E2 no polling", () => {
    it("a page left open for ten minutes asks nothing more", async () => {
      fakeTime();
      await open();
      const asked = () => ["workProject", "artifactsReady", "workActivity", "workItem", "workLooked"].map((k) => (api.calls[k] ?? []).length);
      await tick(LOOKED_AFTER_MS + 100); // the one write the page makes on its own, once
      expect(looked).toHaveBeenCalledTimes(1);
      const first = asked();
      await tick(10 * 60_000);
      expect(asked()).toEqual(first);
    });

    it("ten hints within a second are one more read of each", async () => {
      fakeTime();
      await open();
      for (let i = 0; i < 10; i++) await hint();
      await tick(1500);
      await h!.flush();
      expect(api.calls.workProject).toHaveLength(2);
      expect(api.calls.artifactsReady).toHaveLength(2);
    });
  });
});
