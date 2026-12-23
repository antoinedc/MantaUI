// @vitest-environment jsdom
//
// The Artifacts screens (UI build plan P3: A3.1, A3.2, A3.4, E1, E2; rows 9 and 10): a project's tab with its Type row, the global screen with Project and Type rows and one card per day. The box
// (`artifacts:all`) filters and counts; `serve` below is a small box that does it the way the server's reads are specified (any-of within a group, and across groups; counts of the other group's
// filter; newest first; a keyset cursor), so what is asserted is what the screen asks for and draws, not how this fake works.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactRow, ArtifactsAll, ArtifactsAllInput } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { FLEET_REFETCH_DEBOUNCE_MS } from "../agents/agentsView";
import { useStore } from "../store";
import { ArtifactsScreen } from "./ArtifactsScreen";
import { setRoutineReportOpener, type RoutineReportRef } from "./routineReportStore";
import { art, homeData } from "./homeFixtures";

const NOW = new Date(2026, 11, 18, 10, 15);
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();

const ROWS: ArtifactRow[] = [
  art({ id: "e_text", project: "envie", projectName: "Envie", kind: "text", action: "copy", title: "TestFlight notes", createdAt: at(18, 9, 58), ready: true }),
  art({ id: "e_file", project: "envie", projectName: "Envie", kind: "file", action: "download", title: "Instagram templates", createdAt: at(18, 8, 0), ready: true }),
  art({ id: "e_link", project: "envie", projectName: "Envie", kind: "link", action: "open", url: "https://example.test/map", title: "Map mockup", createdAt: at(17, 12, 0), ready: false, seenAt: at(17, 13) }),
  art({ id: "r_text", project: "ronda", projectName: "Ronda", kind: "text", action: "copy", title: "Release note", createdAt: at(17, 9, 0), ready: true }),
  art({ id: "m_report", project: "mantaui", projectName: "MantaUI", kind: "report", action: "read", title: "Needs-you root cause", createdAt: at(15, 14, 0), ready: false, seenAt: at(15, 15) }),
  art({ id: "m_file", project: "mantaui", projectName: "MantaUI", kind: "file", action: "download", title: "snapshot.json", createdAt: at(15, 9, 0), ready: false, seenAt: at(15, 10) }),
];

const tally = (rows: ArtifactRow[], key: (r: ArtifactRow) => string, all: string[]) => Object.fromEntries(all.map((k) => [k, rows.filter((r) => key(r) === k).length]));

/** The box's `artifacts:all`: filters any-of within a group and across groups, counts of each group under the OTHER group's filter, newest first, a keyset cursor. */
const serve = (rows: ArtifactRow[], pageSize = 50, counted: string[] = ["text", "link", "file", "report"]) =>
  vi.fn(async (input?: ArtifactsAllInput): Promise<ArtifactsAll> => {
    const projects = input?.projects?.length ? input.projects : null;
    const kinds = input?.kinds?.length ? input.kinds : null;
    const sorted = [...rows].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    const okP = (r: ArtifactRow) => !projects || projects.includes(r.project);
    const okK = (r: ArtifactRow) => !kinds || kinds.includes(r.kind);
    const cut = input?.before ? input.before.split(":") : null;
    const after = sorted.filter((r) => okP(r) && okK(r) && (!cut || r.createdAt < Number(cut[0]) || (r.createdAt === Number(cut[0]) && r.id < cut[1])));
    const page = after.slice(0, pageSize);
    const last = page.at(-1);
    return {
      rows: page,
      nextCursor: after.length > pageSize && last ? `${last.createdAt}:${last.id}` : null,
      counts: {
        byProject: tally(sorted.filter(okK), (r) => r.project, [...new Set(rows.map((r) => r.project))]),
        byKind: tally(sorted.filter(okP), (r) => r.kind, counted),
      },
    };
  });

/** jsdom has no IntersectionObserver: this one lets a test say when the end of the list is in view. */
class FakeObserver {
  static all = new Set<FakeObserver>();
  static live = () => [...FakeObserver.all];
  el: Element | null = null;
  constructor(private cb: IntersectionObserverCallback) {
    FakeObserver.all.add(this);
  }
  observe(el: Element) {
    this.el = el;
  }
  unobserve() {}
  disconnect() {
    FakeObserver.all.delete(this);
  }
  fire(isIntersecting: boolean) {
    this.cb([{ isIntersecting, target: this.el } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

describe("the Artifacts screens", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    FakeObserver.all.clear();
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    resetStore();
    useStore.setState({ appToasts: [] });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const open = async (el: JSX.Element, overrides: Record<string, unknown> = {}, absent: string[] = []) => {
    ({ api } = installMockApi(
      {
        artifactsAll: serve(ROWS),
        workHome: () => Promise.resolve(homeData()),
        artifactsGet: ({ id }: { id: string }) => Promise.resolve({ row: ROWS.find((r) => r.id === id), body: "the words", context: null, availability: "available" }),
        artifactsSeen: ({ id }: { id: string }) => Promise.resolve({ ok: true, row: ROWS.find((r) => r.id === id) }),
        ...overrides,
      },
      { absent },
    ));
    h = mount(el);
    await h.flush();
    await h.flush();
  };
  const global = () => <ArtifactsScreen />;
  const tab = () => <ArtifactsScreen project={{ slug: "envie", name: "Envie" }} />;
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const press = async (el: HTMLElement) => {
    await act(async () => void el.click());
    await h!.flush();
    await h!.flush();
  };
  const row = (label: string) => qa(".wm-frow").find((r) => r.querySelector(".wm-flab")!.textContent === label)!;
  const chip = (label: string, name: string) => [...row(label).querySelectorAll<HTMLButtonElement>(".wm-fchips button")].find((b) => b.firstChild!.textContent === name)!;
  const chipsOf = (label: string) => [...row(label).querySelectorAll<HTMLButtonElement>(".wm-fchips button")].map((b) => `${b.firstChild!.textContent} ${b.querySelector(".wm-fn")!.textContent}`);
  const asked = () => (api.calls.artifactsAll ?? []).map((c) => c[0] as ArtifactsAllInput | undefined);
  const lastAsk = () => asked().at(-1);
  /** The end of the list comes into view (or leaves it), as the browser would say it. */
  const endInView = async (inView: boolean) => {
    await act(async () => void FakeObserver.live().at(-1)!.fire(inView));
    await h!.flush();
    await h!.flush();
  };
  const clearBtn = () => qa("button").find((b) => b.textContent === "Clear filters");
  const titles = () => qa('[data-testid="wm-artifact"] .wm-atitle').map((t) => t.textContent);

  describe("A3.1 the filters", () => {
    it("the Project and Type rows start with All and carry the box's counts, nothing is filtered, and Clear filters is not there", async () => {
      await open(global());
      expect(chipsOf("Project")).toEqual(["All 6", "Envie 3", "MantaUI 2", "Ronda 1"]);
      expect(chipsOf("Type")).toEqual(["All 6", "Text 2", "Links 1", "Files 2", "Reports 1"]);
      expect(chip("Project", "All").getAttribute("aria-pressed")).toBe("true");
      expect(chip("Type", "All").getAttribute("aria-pressed")).toBe("true");
      expect(clearBtn()).toBeUndefined();
      expect(lastAsk()).toEqual({}); // the first read asks for everything
    });

    it("a project with no row on the page still goes by its name: the box names every project it counts", async () => {
      const answer = { rows: [ROWS[0]], nextCursor: null, counts: { byProject: { envie: 1, "box-26": 4, "misc-b7": 2 }, byKind: { text: 7 } }, projectNames: { envie: "Envie", "box-26": "Manta", "misc-b7": "misc" } };
      await open(global(), { artifactsAll: () => Promise.resolve(answer) });
      expect(chipsOf("Project")).toEqual(["All 7", "Envie 1", "Manta 4", "misc 2"]);
    });

    it("chips within a row combine as any-of, and the two rows as and: the box is asked for exactly that, and the other row's counts follow it", async () => {
      await open(global());
      await press(chip("Project", "Envie"));
      await press(chip("Project", "Ronda"));
      expect(lastAsk()).toEqual({ projects: ["envie", "ronda"] });
      expect(titles()).toEqual(["TestFlight notes", "Instagram templates", "Map mockup", "Release note"]);
      await press(chip("Type", "Text"));
      expect(lastAsk()).toEqual({ projects: ["envie", "ronda"], kinds: ["text"] });
      expect(titles()).toEqual(["TestFlight notes", "Release note"]);
      // the counts are the box's own: the Project row under "Text", the Type row under "Envie + Ronda"
      expect(chipsOf("Project")).toEqual(["All 2", "Envie 1", "MantaUI 0", "Ronda 1"]);
      expect(chipsOf("Type")).toEqual(["All 4", "Text 2", "Links 1", "Files 1", "Reports 0"]);
      expect(chip("Project", "Envie").getAttribute("aria-pressed")).toBe("true");
      expect(chip("Project", "MantaUI").getAttribute("aria-pressed")).toBe("false");
      expect(chip("Type", "Text").getAttribute("aria-pressed")).toBe("true");
      // a pressed chip pressed again is out
      await press(chip("Project", "Ronda"));
      expect(lastAsk()).toEqual({ projects: ["envie"], kinds: ["text"] });
    });

    it("All empties its own row, and only that row", async () => {
      await open(global());
      await press(chip("Project", "Envie"));
      await press(chip("Type", "Files"));
      await press(chip("Project", "All"));
      expect(lastAsk()).toEqual({ kinds: ["file"] });
      expect(chip("Project", "All").getAttribute("aria-pressed")).toBe("true");
      expect(chip("Type", "All").getAttribute("aria-pressed")).toBe("false");
    });

    it("Clear filters appears only while a filter is on, and clears both rows", async () => {
      await open(global());
      expect(clearBtn()).toBeUndefined();
      await press(chip("Type", "Links"));
      expect(clearBtn()).toBeDefined();
      await press(chip("Project", "Envie"));
      await press(clearBtn()!);
      expect(lastAsk()).toEqual({});
      expect(clearBtn()).toBeUndefined();
      expect(chip("Project", "All").getAttribute("aria-pressed")).toBe("true");
      expect(chip("Type", "All").getAttribute("aria-pressed")).toBe("true");
    });

    it("a filter that matches nothing says so in one quiet line, with the filters still there to undo it", async () => {
      await open(global());
      await press(chip("Project", "Ronda"));
      await press(chip("Type", "Reports"));
      expect(titles()).toEqual([]);
      expect(q('[data-testid="wm-artifact-list"]')!.textContent).toBe("No artifacts match these filters.");
      expect(clearBtn()).toBeDefined();
    });

    it("a project's tab has only the Type row (its project is the tab's) and asks for that project alone", async () => {
      await open(tab());
      expect(qa(".wm-frow").map((r) => r.querySelector(".wm-flab")!.textContent)).toEqual(["Type"]);
      expect(lastAsk()).toEqual({ projects: ["envie"] });
      expect(chipsOf("Type")).toEqual(["All 3", "Text 1", "Links 1", "Files 1", "Reports 0"]);
      await press(chip("Type", "Links"));
      await press(chip("Type", "Files"));
      expect(lastAsk()).toEqual({ projects: ["envie"], kinds: ["link", "file"] });
      expect(titles()).toEqual(["Instagram templates", "Map mockup"]);
      expect(clearBtn()).toBeUndefined();
      await press(chip("Type", "All"));
      await press(chip("Type", "Reports"));
      expect(q('[data-testid="wm-artifact-list"]')!.textContent).toBe("Nothing of this kind yet.");
    });

    it("selected chips are marked pressed for assistive technology, not only by colour", async () => {
      await open(global());
      await press(chip("Type", "Files"));
      const states = [...row("Type").querySelectorAll<HTMLButtonElement>(".wm-fchips button")].map((b) => [b.firstChild!.textContent, b.getAttribute("aria-pressed")]);
      expect(states).toEqual([["All", "false"], ["Text", "false"], ["Links", "false"], ["Files", "true"], ["Reports", "false"]]);
      expect(row("Type").querySelector('[role="group"]')!.getAttribute("aria-labelledby")).toBe(row("Type").querySelector(".wm-flab")!.id);
    });
  });

  describe("A3.2 one card per day, and the pages", () => {
    it("the days are Today, Yesterday, then the date in the system locale (dateStyle medium), newest first, one card each", async () => {
      await open(global());
      const cards = qa('[data-testid="wm-artifact-day"]');
      const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(2026, 11, 15));
      expect(cards.map((c) => c.querySelector(".wm-dayh")!.textContent)).toEqual(["Today", "Yesterday", date]);
      expect(cards.map((c) => [...c.querySelectorAll(".wm-atitle")].map((t) => t.textContent))).toEqual([
        ["TestFlight notes", "Instagram templates"],
        ["Map mockup", "Release note"],
        ["Needs-you root cause", "snapshot.json"],
      ]);
    });

    it("the project tab is one card, with no day headers", async () => {
      await open(tab());
      expect(qa('[data-testid="wm-artifact-day"]')).toHaveLength(0);
      expect(qa(".wm-dayh")).toHaveLength(0);
      expect(qa(".wm-card")).toHaveLength(1);
    });

    it("the end of the list coming into view reads exactly the next page by its cursor and appends it; a row the box sends twice shows once; there is no button for it", async () => {
      const box = serve(ROWS, 2);
      // the box repeats the last row of page 1 at the top of page 2 (something changed between the two reads)
      const twice = vi.fn(async (input?: ArtifactsAllInput) => {
        const page = await box(input);
        return input?.before ? { ...page, rows: [ROWS[1], ...page.rows] } : page;
      });
      await open(global(), { artifactsAll: twice });
      expect(titles()).toEqual(["TestFlight notes", "Instagram templates"]);
      expect(qa("button").some((b) => /more/i.test(b.textContent ?? ""))).toBe(false);
      expect(twice).toHaveBeenCalledTimes(1); // nothing is read until the end is in view
      await endInView(true);
      expect(twice.mock.calls.at(-1)![0]).toEqual({ before: `${ROWS[1].createdAt}:e_file` });
      expect(titles()).toEqual(["TestFlight notes", "Instagram templates", "Map mockup", "Release note"]);
      expect(new Set(qa('[data-testid="wm-artifact"]').map((r) => r.dataset.id)).size).toBe(4);
      // the page after, then no more: the sentinel is gone with the last page and nothing is asked again
      await endInView(true);
      expect(titles()).toHaveLength(6);
      expect(q('[data-testid="wm-artifact-more"]')).toBeNull();
      expect(FakeObserver.live()).toHaveLength(0);
    });

    it("the end in view twice at once is one read: a page already being read is not asked for again", async () => {
      const box = serve(ROWS, 2);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const slow = vi.fn(async (input?: ArtifactsAllInput) => {
        if (input?.before) await gate;
        return box(input);
      });
      await open(global(), { artifactsAll: slow });
      await act(async () => {
        FakeObserver.live().at(-1)!.fire(true);
        FakeObserver.live().at(-1)!.fire(true);
      });
      expect(slow.mock.calls.filter((c) => c[0]?.before)).toHaveLength(1);
      release();
      await h!.flush();
      await h!.flush();
      expect(titles()).toHaveLength(4);
    });

    it("a page that failed is not asked for again while the end stays in view, says why, and is tried once more when the end is scrolled away from and back to", async () => {
      const box = serve(ROWS, 2);
      let fail = true;
      const flaky = vi.fn((input?: ArtifactsAllInput) => (input?.before && fail ? Promise.reject(new Error("no route to the box")) : box(input)));
      await open(global(), { artifactsAll: flaky });
      const asksForPage2 = () => flaky.mock.calls.filter((c) => c[0]?.before).length;
      await endInView(true);
      expect(asksForPage2()).toBe(1);
      expect(titles()).toEqual(["TestFlight notes", "Instagram templates"]); // what was shown stays
      expect(q('[role="alert"]')!.textContent).toBe("no route to the box");
      await endInView(true);
      await endInView(true);
      expect(asksForPage2()).toBe(1); // not a loop
      await endInView(false);
      fail = false;
      await endInView(true);
      expect(asksForPage2()).toBe(2);
      expect(titles()).toHaveLength(4);
      expect(q('[role="alert"]')).toBeNull();
    });

    it("a new filter starts at the first page again", async () => {
      await open(global(), { artifactsAll: serve(ROWS, 2) });
      await endInView(true);
      await press(chip("Type", "Text"));
      expect(lastAsk()).toEqual({ kinds: ["text"] });
      expect(titles()).toEqual(["TestFlight notes", "Release note"]);
    });
  });

  describe("A3.4 the project pill", () => {
    it("rows that mix projects carry the pill, on the title's line", async () => {
      await open(global());
      const pills = qa('[data-testid="wm-artifact"]').map((r) => r.querySelector(".wm-tline .wm-aproj")?.textContent);
      expect(pills).toEqual(["Envie", "Envie", "Envie", "Ronda", "MantaUI", "MantaUI"]);
    });
    it("rows inside a project don't", async () => {
      await open(tab());
      expect(qa(".wm-aproj")).toHaveLength(0);
    });
  });

  describe("the rows here", () => {
    it("have no Dismiss and no slot for one (it belongs to Ready for you), and the primaries sit in the same fixed slot", async () => {
      await open(global());
      expect(qa(".wm-adis")).toHaveLength(0);
      expect(qa(".wm-abtn").map((b) => b.textContent)).toEqual(["Copy", "Download", "Open", "Copy", "Read", "Download"]);
    });

    it("an unopened artifact is bold and an opened one is regular; acting on one makes it regular at once and it stays in the list", async () => {
      await open(global());
      const bold = () => qa('[data-testid="wm-artifact"]').map((r) => r.querySelector(".wm-atitle")!.classList.contains("unread"));
      expect(bold()).toEqual([true, true, false, true, false, false]);
      await press(qa(".wm-abtn")[0]);
      await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
      expect(writeText).toHaveBeenCalledWith("the words");
      expect(api.calls.artifactsSeen).toHaveLength(1);
      expect(bold()).toEqual([false, true, false, true, false, false]);
      expect(titles()).toHaveLength(6); // not removed: the tab is for finding
    });

    describe("a routine's report row", () => {
      const ROUTINE = art({ id: "e_routine", project: "envie", projectName: "Envie", kind: "report", action: "read", source: "routine", runId: "run9", routineId: "rt1", routineName: "Weekly disk audit", title: "Disk audit: root 95% full", createdAt: at(18, 11, 0), ready: true });
      const opened: RoutineReportRef[] = [];
      let off: () => void = () => {};
      beforeEach(() => {
        opened.length = 0;
        off = setRoutineReportOpener((r) => opened.push(r));
      });
      afterEach(() => off());

      for (const [where, screen] of [["the global screen", global], ["a project's tab", tab]] as const) {
        it(`on ${where} leads with the routine's name, and its title opens the run's report page and marks it seen, as Read does`, async () => {
          await open(screen(), { artifactsAll: serve([ROUTINE]) });
          const title = q('[data-testid="wm-artifact"] .wm-atitle')!;
          expect(title.textContent).toBe("Weekly disk audit");
          expect(q('[data-testid="wm-artifact"] .wm-asub')!.textContent).toBe("Disk audit: root 95% full");
          await press(title);
          await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
          expect(opened).toEqual([{ routineId: "rt1", runId: "run9" }]);
          expect(api.calls.artifactsSeen).toEqual([[{ id: "e_routine" }]]);
          expect(api.calls.artifactsGet ?? []).toHaveLength(0);
        });
      }
    });

    it("the title is the button of its Context panel", async () => {
      await open(global());
      expect(qa('[data-testid="wm-artifact"] .wm-atitle').every((t) => t.tagName === "BUTTON")).toBe(true);
    });
  });

  describe("states (round 9 §4)", () => {
    it("with no artifact at all: only the heading (and the tab's lede), no filters, no list, no 'nothing here' line", async () => {
      await open(global(), { artifactsAll: serve([]) });
      expect(q("h1")!.textContent).toBe("Artifacts");
      expect(q('[data-testid="wm-artifact-filters"]')).toBeNull();
      expect(q('[data-testid="wm-artifact-list"]')).toBeNull();
      expect(q(".wm-page")!.textContent).toBe("Artifacts");
      h!.unmount();
      await open(tab(), { artifactsAll: serve([]) });
      expect(q('[data-testid="wm-artifact-filters"]')).toBeNull();
      expect(q(".wm-page")!.textContent).toBe("ArtifactsEverything the agents made for you in Envie: links, text to paste, files and reports. Each one links back to its task and to the message that asked for it.");
    });

    it("loading is the delayed loader and nothing else; a read that failed is one calm line with Retry, and Retry asks again", async () => {
      let fail = true;
      const box = serve(ROWS);
      await open(global(), { artifactsAll: vi.fn((i?: ArtifactsAllInput) => (fail ? Promise.reject(new Error("no route to the box")) : box(i))) });
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load artifacts.");
      expect(q('[data-testid="wm-artifact-filters"]')).toBeNull();
      fail = false;
      await press(qa("button").find((b) => b.textContent === "Retry")!);
      expect(titles()).toHaveLength(6);
    });

    it("the project tab's lede names the project", async () => {
      await open(tab());
      expect(q(".wm-lede")!.textContent).toContain("in Envie:");
    });
  });

  describe("E2 no polling", () => {
    it("left open for ten minutes it reads nothing more; ten hints in a second are at most two reads", async () => {
      const heard = new Set<(p: { project: string }) => void>();
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
      vi.setSystemTime(NOW);
      await open(global(), {
        onArtifactsChanged: (cb: (p: { project: string }) => void) => {
          heard.add(cb);
          return () => void heard.delete(cb);
        },
      });
      const before = asked().length;
      await act(async () => void vi.advanceTimersByTime(10 * 60_000));
      expect(asked().length).toBe(before);
      await act(async () => {
        for (let i = 0; i < 10; i++) heard.forEach((cb) => cb({ project: "envie" }));
      });
      await act(async () => void vi.advanceTimersByTime(FLEET_REFETCH_DEBOUNCE_MS + 50));
      await h!.flush();
      expect(asked().length - before).toBeLessThanOrEqual(2);
      expect(asked().length - before).toBeGreaterThanOrEqual(1);
    });
  });

  describe("E1 nothing without its action", () => {
    it("without artifacts:get the title is plain text, not a button to nothing", async () => {
      await open(global(), {}, ["artifactsGet"]);
      expect(qa('[data-testid="wm-artifact"] .wm-atitle').every((t) => t.tagName === "SPAN")).toBe(true);
    });
  });

  describe("the Pages filter (HTML artifacts)", () => {
    const PAGE = art({ id: "e_page", project: "envie", projectName: "Envie", kind: "page", action: "open", title: "Onboarding checklist: mockup", createdAt: at(18, 9, 30), ready: true });

    it("a box that counts pages gets a Pages chip last, with its count; pressing it asks for kind page and shows the page", async () => {
      await open(tab(), { artifactsAll: serve([...ROWS, PAGE], 50, ["text", "link", "file", "report", "page"]) });
      expect(chipsOf("Type")).toEqual(["All 4", "Text 1", "Links 1", "Files 1", "Reports 0", "Pages 1"]);
      await press(chip("Type", "Pages"));
      expect(lastAsk()).toEqual({ projects: ["envie"], kinds: ["page"] });
      expect(titles()).toEqual(["Onboarding checklist: mockup"]);
      expect(chip("Type", "Pages").getAttribute("aria-pressed")).toBe("true");
      expect(qa('[data-testid="wm-artifact"] .wm-aact button').map((b) => b.textContent)).toContain("Open");
    });

    it("a box from before pages counts none, so there is no Pages chip to press (it would be refused)", async () => {
      await open(tab());
      expect(chipsOf("Type").some((c) => c.startsWith("Pages"))).toBe(false);
    });
  });
});
