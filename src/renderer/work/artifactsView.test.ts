// The Artifacts screens' logic (UI build plan P3: A3.1, A3.2): what to ask the box for a filter, the chips and their counts, the day cards, the merged pages.

import { describe, expect, it } from "vitest";
import { art } from "./homeFixtures";
import { dayCards, dayLabel, isFiltered, kindChips, mergePages, NO_FILTER, projectChips, queryOf, toggled } from "./artifactsView";

const NOW = new Date(2026, 11, 18, 10, 15).getTime();
const at = (day: number, h = 12) => new Date(2026, 11, day, h).getTime();

describe("the filter", () => {
  it("an empty group is All and asks for nothing; a group with chips asks for those, the two groups together", () => {
    expect(isFiltered(NO_FILTER)).toBe(false);
    expect(queryOf(NO_FILTER)).toEqual({});
    expect(isFiltered({ projects: ["envie"], kinds: [] })).toBe(true);
    expect(queryOf({ projects: ["envie", "ronda"], kinds: ["text"] })).toEqual({ projects: ["envie", "ronda"], kinds: ["text"] });
    expect(queryOf({ projects: [], kinds: ["link", "file"] }, "170:art_9")).toEqual({ kinds: ["link", "file"], before: "170:art_9" });
  });

  it("a chip pressed goes into its group, pressed again it goes out", () => {
    expect(toggled(["envie"], "ronda")).toEqual(["envie", "ronda"]);
    expect(toggled(["envie", "ronda"], "envie")).toEqual(["ronda"]);
    expect(toggled<string>([], "text")).toEqual(["text"]);
  });
});

describe("the chips carry the box's counts", () => {
  it("Type: All is the sum, then the four kinds in the design's order, a kind the box doesn't count is 0", () => {
    expect(kindChips({ file: 2, text: 1 }, [])).toEqual([
      { value: "*", label: "All", count: 3, on: true },
      { value: "text", label: "Text", count: 1, on: false },
      { value: "link", label: "Links", count: 0, on: false },
      { value: "file", label: "Files", count: 2, on: false },
      { value: "report", label: "Reports", count: 0, on: false },
    ]);
    expect(kindChips({ text: 1 }, ["text"]).map((c) => [c.label, c.on])).toEqual([["All", false], ["Text", true], ["Links", false], ["Files", false], ["Reports", false]]);
  });

  it("Pages: a box that counts pages gets a Pages chip after Reports; a box that doesn't gets none (unless it is pressed, so it can be turned off)", () => {
    expect(kindChips({ text: 1, page: 2 }, []).map((c) => [c.label, c.count])).toEqual([["All", 3], ["Text", 1], ["Links", 0], ["Files", 0], ["Reports", 0], ["Pages", 2]]);
    expect(kindChips({ text: 1 }, []).map((c) => c.label)).not.toContain("Pages");
    expect(kindChips({ text: 1 }, ["page"]).map((c) => [c.label, c.on])).toContainEqual(["Pages", true]);
    expect(queryOf({ projects: [], kinds: ["page"] })).toEqual({ kinds: ["page"] });
  });

  it("Project: All is the sum, then the projects by name; a pressed project the box counts none of stays, so it can be turned off", () => {
    const name = (s: string) => ({ envie: "Envie", ronda: "Ronda", mantaui: "MantaUI" })[s] ?? s;
    expect(projectChips({ ronda: 1, envie: 4 }, [], name).map((c) => `${c.label} ${c.count}`)).toEqual(["All 5", "Envie 4", "Ronda 1"]);
    expect(projectChips({ envie: 4 }, ["mantaui"], name).map((c) => `${c.label} ${c.count} ${c.on}`)).toEqual(["All 4 false", "Envie 4 false", "MantaUI 0 true"]);
  });
});

describe("the days", () => {
  it("Today, Yesterday, then the date in the system locale, dateStyle medium", () => {
    expect(dayLabel(at(18, 0), NOW)).toBe("Today");
    expect(dayLabel(at(17, 23), NOW)).toBe("Yesterday");
    expect(dayLabel(at(16), NOW)).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(at(16)));
  });

  it("yesterday is the calendar day before, also across a month's edge", () => {
    const first = new Date(2026, 11, 1, 9).getTime();
    expect(dayLabel(new Date(2026, 10, 30, 22).getTime(), first)).toBe("Yesterday");
  });

  it("one card per day, newest first, a day is the viewer's own; rows of one day stay together", () => {
    const rows = [art({ id: "a", createdAt: at(15, 9) }), art({ id: "b", createdAt: at(18, 8) }), art({ id: "c", createdAt: at(18, 9) }), art({ id: "d", createdAt: at(17, 9) })];
    expect(dayCards(rows, NOW).map((c) => [c.label, c.rows.map((r) => r.id)])).toEqual([
      ["Today", ["c", "b"]],
      ["Yesterday", ["d"]],
      [new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(at(15)), ["a"]],
    ]);
  });
});

describe("pages", () => {
  it("are appended in the order read, and a row on two pages is there once (the first answer wins)", () => {
    const a = art({ id: "a", title: "first answer" });
    const b = art({ id: "b" });
    const aAgain = art({ id: "a", title: "second answer" });
    const c = art({ id: "c" });
    const merged = mergePages([[a, b], [aAgain, c]]);
    expect(merged.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(merged[0].title).toBe("first answer");
  });
});
