// Home and sidebar words and numbers (UI build plan A1.1, A1.2): the logo is the status, a quiet box says nothing, the strip is the mockup's, the rail's badges are `work:counts`.

import { describe, expect, it } from "vitest";
import { statusSentence } from "../../shared/workWords.mjs";
import { cardSentence, greeting, homeLede, isQuiet, logoForStatus, needsClause, railProjects, stripBars } from "./homeView";
import { countsData, facts, homeData, STRIP } from "./homeFixtures";

describe("greeting", () => {
  it("follows the hour of the device", () => {
    expect(greeting(new Date(2026, 11, 18, 9, 0))).toBe("Good morning");
    expect(greeting(new Date(2026, 11, 18, 12, 0))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 11, 18, 17, 59))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 11, 18, 18, 0))).toBe("Good evening");
  });
});

describe("logoForStatus (A1.1: the project logo state equals its status)", () => {
  it("maps each status to its logo: needs you blue, failed red, blocked amber, on track breathing blue, quiet grey", () => {
    expect(logoForStatus("needs-you")).toBe("you");
    expect(logoForStatus("failed")).toBe("bad");
    expect(logoForStatus("blocked")).toBe("wait");
    expect(logoForStatus("on-track")).toBe("run");
    expect(logoForStatus("quiet")).toBe("idle");
  });
});

describe("the lede", () => {
  it("is the box's status sentence, then who needs you (one project is named)", () => {
    const home = homeData();
    const sentence = statusSentence(home.box.facts);
    expect(homeLede(home)).toBe(`${sentence} 2 decisions on Envie need you.`);
  });
  it("names no project when the decisions are spread over several, and says 'needs' for one", () => {
    expect(needsClause([{ name: "Envie", facts: facts({ needs: 1 }) }, { name: "Ronda", facts: facts({ needs: 1 }) }], 2)).toBe("2 decisions need you.");
    expect(needsClause([{ name: "Envie", facts: facts({ needs: 1 }) }], 1)).toBe("1 decision on Envie needs you.");
    expect(needsClause([], 0)).toBe("");
  });
  it("A1.2 is absent for a quiet box: nothing announces itself", () => {
    const quiet = homeData({ box: { needs: 0, ready: 0, facts: facts() }, projects: [] });
    expect(isQuiet(quiet.box.facts)).toBe(true);
    expect(homeLede(quiet)).toBeNull();
  });
  it("is only the needs clause when the rest is quiet", () => {
    const home = homeData({ box: { needs: 1, ready: 0, facts: facts({ needs: 1 }) }, projects: [{ slug: "envie", name: "Envie", status: "needs-you", facts: facts({ needs: 1 }), strip: STRIP }] });
    expect(homeLede(home)).toBe("1 decision on Envie needs you.");
  });
});

describe("cardSentence", () => {
  it("is the project's status sentence, and nothing for a quiet project (its strip says the rest)", () => {
    expect(cardSentence(facts({ running: 2 }))).toBe(statusSentence(facts({ running: 2 })));
    expect(cardSentence(facts())).toBeNull();
    // a quiet project that has a next task says so, as the mockup's Cantina does
    expect(cardSentence(facts({ nextUp: { itemId: "i", number: 88, title: "The pilot database volume is 99% full" } }))).toContain("Next up: #88");
  });
});

describe("stripBars (the 24-hour strip)", () => {
  it("is as tall as its share of the busiest hour (at least 18 %), a stub for an idle hour, and the last busy hour is the gradient", () => {
    const bars = stripBars(STRIP);
    expect(bars).toHaveLength(24);
    expect(bars[13]).toEqual({ height: 100, zero: false, now: false }); // the busiest hour: 4
    expect(bars[12].height).toBe(50); // 2 of 4
    expect(bars[10].height).toBe(25); // 1 of 4
    expect(bars[0]).toEqual({ height: 8, zero: true, now: false });
    expect(bars[23]).toEqual({ height: 25, zero: false, now: true });
  });
  it("keeps a small hour readable next to a big one, and an all-zero day is all stubs", () => {
    expect(stripBars([1, 100])[0].height).toBe(18);
    expect(stripBars([0, 0, 0]).every((b) => b.zero && b.height === 8 && !b.now)).toBe(true);
    // an idle last hour is not the gradient
    expect(stripBars([2, 0])[1]).toEqual({ height: 8, zero: true, now: false });
  });
});

describe("railProjects (A1.1: badges equal work:counts)", () => {
  it("takes the figures from the counts and the order and names from Home's read", () => {
    const rows = railProjects(homeData(), countsData());
    expect(rows.map((r) => [r.slug, r.name, r.logo, r.needs, r.ready])).toEqual([
      ["envie", "Envie", "you", 2, 2],
      ["leasebot", "Leasebot", "run", 0, 0],
      ["cantina", "Cantina", "idle", 0, 0],
    ]);
  });
  it("uses Home's status for a project the counts don't know yet, with no badge; and a project only in the counts is no row", () => {
    const rows = railProjects(homeData(), countsData({ projects: { other: { status: "quiet", needs: 3, ready: 1, running: 0 } } }));
    expect(rows.map((r) => r.slug)).toEqual(["envie", "leasebot", "cantina"]);
    expect(rows[0]).toMatchObject({ logo: "you", needs: 0, ready: 0 });
    expect(railProjects(null, countsData())).toEqual([]);
  });
});
