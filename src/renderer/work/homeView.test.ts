// Home and sidebar words and numbers (UI build plan A1.1, A1.2): the logo is the status, a quiet box says nothing, the strip is the mockup's, the rail's badges are `work:counts`.

import { describe, expect, it } from "vitest";
import { applyProjectOrder, cardSentence, greeting, homeLede, lastActiveFromStrip, logoForStatus, orderProjects, railProjects, stripBars } from "./homeView";
import { timeText } from "./projectView";
import { countsData, facts, homeData, STRIP } from "./homeFixtures";
import type { WorkHome } from "../../shared/workTypes";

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
  it("is a short list: what needs you, what failed, what runs, what finished since you last looked", () => {
    const home = homeData({ box: { needs: 1, ready: 0, facts: facts({ needs: 1, failedOpen: 2, running: 9, finishedSinceLook: 25 }) } });
    expect(homeLede(home)).toEqual(["1 decision needs you", "2 tasks failed", "9 running", "25 finished since you last looked"]);
  });
  it("leaves out a line whose count is zero, and says 'failure' and 'decisions' as the count asks", () => {
    expect(homeLede(homeData({ box: { needs: 0, ready: 0, facts: facts({ failedOpen: 1, running: 8 }) } }))).toEqual(["1 task failed", "8 running"]);
    expect(homeLede(homeData({ box: { needs: 3, ready: 0, facts: facts({ needs: 3 }) } }))).toEqual(["3 decisions need you"]);
  });
  it("A1.2 is empty for a quiet box: nothing announces itself", () => {
    expect(homeLede(homeData({ box: { needs: 0, ready: 0, facts: facts() }, projects: [] }))).toEqual([]);
  });
});

describe("cardSentence (a project card's one line)", () => {
  const strip = (at: number) => STRIP.map((_, i) => (i === at ? 1 : 0));
  const NOW_AT = Date.parse("2026-12-19T15:30:00");
  const HOUR = 3_600_000;
  it("is the most relevant fact, in workWords' words: failed, needs you, blocked, running, quiet", () => {
    expect(cardSentence({ facts: facts({ running: 2, failedOpen: 2, needs: 1 }), strip: STRIP }, NOW_AT)).toBe("2 tasks failed");
    expect(cardSentence({ facts: facts({ running: 3 }), strip: STRIP }, NOW_AT)).toBe("3 running");
    expect(cardSentence({ facts: facts({ running: 1, waits: [{ kind: "plan", provider: "Codex", count: 1 }] }), strip: STRIP }, NOW_AT)).toBe("Waiting for the Codex plan · 1 running");
    expect(cardSentence({ facts: facts({ waits: [{ kind: "slots", count: 8 }] }), strip: STRIP }, NOW_AT)).toBe("8 tasks waiting for a free slot (the box is busy)");
  });
  it("a quiet project says since when it last finished something, from its 24-hour strip", () => {
    // the strip's last bucket is the hour `now` is in: bucket 20 of 24 is three hours before it
    const line = cardSentence({ facts: facts(), strip: strip(20) }, NOW_AT);
    expect(line).toMatch(/^Quiet since .+/);
    expect(line).toContain(timeText(Math.floor(NOW_AT / HOUR) * HOUR - 2 * HOUR, NOW_AT)); // the end of that hour
    expect(cardSentence({ facts: facts(), strip: STRIP.map(() => 0) }, NOW_AT)).toBe("Quiet");
  });
  it("a quiet project with something launchable says it is ready to start, inside the one line", () => {
    expect(cardSentence({ facts: facts({ launchable: 1 }), strip: STRIP.map(() => 0) }, NOW_AT)).toBe("1 ready to start");
  });
});

describe("lastActiveFromStrip", () => {
  it("is the end of the last hour with a finished run, never later than now; nothing for an empty strip", () => {
    const H = 3_600_000;
    const now = Date.parse("2026-12-19T15:30:00");
    const hourStart = Math.floor(now / H) * H;
    expect(lastActiveFromStrip([0, 0, 3, ...Array(20).fill(0), 1], now)).toBe(now); // this hour is not over: capped at now
    expect(lastActiveFromStrip([0, 0, 3, ...Array(19).fill(0), 1, 0], now)).toBe(hourStart);
    expect(lastActiveFromStrip([1, ...Array(23).fill(0)], now)).toBe(hourStart - 22 * H);
    expect(lastActiveFromStrip(Array(24).fill(0), now)).toBeNull();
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

describe("orderProjects (Home's cards, most important first)", () => {
  const ZERO = STRIP.map(() => 0);
  const at = (hoursAgo: number) => ZERO.map((_, i) => (i === ZERO.length - 1 - hoursAgo ? 1 : 0)); // one finished run, that many hours ago
  const proj = (name: string, f: Partial<WorkHome["box"]["facts"]> = {}, strip = ZERO, status: WorkHome["projects"][number]["status"] = "quiet"): WorkHome["projects"][number] => ({
    slug: name.toLowerCase(),
    name,
    status,
    facts: facts(f),
    strip,
  });
  const order = (...ps: WorkHome["projects"]) => orderProjects(ps);

  it("needs you first (a chat waiting for a permission is already in `needs`), then failed, blocked, running, recently active, quiet", () => {
    const got = order(
      proj("Quiet"),
      proj("Recent", {}, at(3)),
      proj("Running", { running: 1 }),
      proj("Blocked", { waits: [{ kind: "plan", provider: "Codex", count: 1 }] }),
      proj("Failed", { failedOpen: 1 }),
      proj("Needs", { needs: 1 }),
    );
    expect(got).toEqual(["needs", "failed", "blocked", "running", "recent", "quiet"]);
  });

  it("a project that needs you beats one that failed, even when it also runs a lot and failed too", () => {
    expect(order(proj("Alpha", { failedOpen: 3, running: 9 }), proj("Zed", { needs: 1 }))).toEqual(["zed", "alpha"]);
  });

  it("blocked is a plan, budget or couldn't-start wait or the blocked status; waiting for a free slot is the box being busy, not blocked", () => {
    expect(order(proj("Slots", { waits: [{ kind: "slots", count: 2 }] }), proj("Budget", { waits: [{ kind: "budget", count: 1 }] }), proj("Other", { waits: [{ kind: "other", count: 1 }] }), proj("Status", {}, ZERO, "blocked"))).toEqual(["budget", "other", "status", "slots"]);
  });

  it("a blocked project that also runs is blocked, above a project that only runs", () => {
    expect(order(proj("Alpha", { running: 5 }), proj("Zed", { running: 1, waits: [{ kind: "budget", count: 1 }] }))).toEqual(["zed", "alpha"]);
  });

  it("more running first", () => {
    expect(order(proj("Alpha", { running: 1 }), proj("Zed", { running: 4 }), proj("Mid", { running: 2 }))).toEqual(["zed", "mid", "alpha"]);
  });

  it("recently active: the latest hour with a finished run first, whatever the earlier hours hold", () => {
    expect(order(proj("Old", {}, at(20)), proj("Now", {}, at(0)), proj("Busy-long-ago", {}, ZERO.map((_, i) => (i < 4 ? 9 : 0))), proj("Two", {}, at(2)))).toEqual(["now", "two", "old", "busy-long-ago"]);
  });

  it("quiet projects (nothing in the strip) come last, alphabetically, after the active ones", () => {
    expect(order(proj("Zulu"), proj("Alpha"), proj("Mike", {}, at(23)))).toEqual(["mike", "alpha", "zulu"]);
  });

  it("ties break by name, ignoring case, then slug", () => {
    expect(order(proj("beta", { needs: 1 }), proj("Alpha", { needs: 1 }), proj("Gamma", { needs: 3 }))).toEqual(["alpha", "beta", "gamma"]);
    expect(order(proj("b", { running: 2 }), proj("A", { running: 2 }))).toEqual(["a", "b"]);
    expect(order(proj("B", {}, at(1)), proj("A", {}, at(1)))).toEqual(["a", "b"]);
    const same = [{ ...proj("Same"), slug: "s2" }, { ...proj("Same"), slug: "s1" }];
    expect(orderProjects(same)).toEqual(["s1", "s2"]);
  });

  it("does not change the list it is given", () => {
    const ps = [proj("B"), proj("A", { needs: 1 })];
    orderProjects(ps);
    expect(ps.map((p) => p.slug)).toEqual(["b", "a"]);
  });
});

describe("applyProjectOrder (the snapshot Home keeps)", () => {
  const p = (slug: string) => ({ slug });
  it("lists the projects as the snapshot has them", () => {
    expect(applyProjectOrder([p("a"), p("b"), p("c")], ["c", "a", "b"]).map((x) => x.slug)).toEqual(["c", "a", "b"]);
  });
  it("puts a project the snapshot doesn't know at the end, in the order the box sent it, and drops one that is gone", () => {
    expect(applyProjectOrder([p("new2"), p("a"), p("new1"), p("b")], ["gone", "b", "a"]).map((x) => x.slug)).toEqual(["b", "a", "new2", "new1"]);
  });
});
