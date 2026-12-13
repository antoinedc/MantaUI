// @vitest-environment jsdom
// The "agents" demo state is what the agents-* pixel baselines draw, so its data has to tell one consistent story.

import { afterEach, describe, expect, it, vi } from "vitest";
import { changeAuthor, changedLineCount, diffRows } from "../agentChange.js";
import { buildProjectsOverview } from "../agents/fleetView.js";
import { demoAgentsApi, demoFleet, demoHistory, demoNeedsYou, demoProfile, demoProjectsNeeds, demoProjectsTasks, demoResearchLine } from "./demoAgents.js";

const NOW = Date.UTC(2025, 9, 20, 12);

describe("demoAgents", () => {
  it("the SEO pending change's diff is the one its summary describes: one rule added, two crawler rules dropped", () => {
    const pending = demoHistory(NOW).find((c) => c.state === "pending")!;
    expect(pending.slug).toBe("seo");
    expect(pending.summary).toBe("Adds an llms.txt check and drops 2 crawler rules that no longer hold.");
    const rows = diffRows(pending.before ?? "", pending.after).filter((r) => r.kind === "add" || r.kind === "del");
    expect(rows.filter((r) => r.kind === "add").map((r) => (r as { text: string }).text)).toEqual(["- Check that llms.txt is served at the site root and lists the key pages."]);
    expect(rows.filter((r) => r.kind === "del").map((r) => (r as { text: string }).text)).toEqual(["- Block GPTBot in robots.txt on staging only.", "- Block CCBot in robots.txt on every host."]);
    expect(changedLineCount(pending)).toBe(3);
    expect(changeAuthor(pending)).toBe("Architect");
  });

  it("the pending change says what it rests on, so the folded card has a 'based on' to show", () => {
    expect(demoHistory(NOW).find((c) => c.state === "pending")!.evidence.length).toBeGreaterThan(0);
  });

  it("Needs you holds only what the rules let in: each review item says why, and a decision is marked as one", () => {
    const ny = demoNeedsYou(NOW);
    expect(ny.reviews.length).toBeGreaterThan(0);
    for (const r of ny.reviews) expect(r.reason).toMatch(/^(Needs a decision|Branch ready to merge · \d+ files?)$/);
    expect(ny.count).toBe(ny.questions.length + ny.changes.length + ny.reviews.length);
  });

  it("a needs-you cell in the grid reads like the list's reason", () => {
    const cells = demoFleet(NOW).rows.flatMap((r) => Object.values(r.cells)).filter((c) => c?.state === "needs-you");
    expect(cells.length).toBeGreaterThan(0);
    for (const c of cells) expect(c!.detail).toMatch(/^(Needs a decision|Branch ready to merge · \d+ files?)$/);
  });

  it("the recap tells the new things: Manta-handed work in one line, and its unmerged branches", () => {
    const lines = demoFleet(NOW).recap.lines;
    expect(lines.some((l) => /finished \d+ tasks? Manta handed off$/.test(l))).toBe(true);
    expect(lines.some((l) => /branch(es)? from .*Manta-handed.* still unmerged$/.test(l))).toBe(true);
  });

  it("the profile's research has sources to open, a private count and a used-by on some entries (the Research tab's rows)", () => {
    const research = demoProfile("seo").research;
    expect(research.length).toBeGreaterThanOrEqual(4);
    expect(research.every((r) => (r.sources?.length ?? 0) > 0)).toBe(true);
    expect(research.every((r) => (r.sources ?? []).every((s) => s.url === null || /^https:\/\//.test(s.url)))).toBe(true);
    expect(research.some((r) => (r.usedBy?.length ?? 0) > 0)).toBe(true);
    expect(research.some((r) => r.status === "stale")).toBe(true);
    expect(research.some((r) => r.thin)).toBe(true);
    for (const r of research) expect(r.sources!.length).toBeLessThanOrEqual(r.sourceCount ?? 99);
  });

  it("the history tells the whole story: waiting, live applied automatically, live approved, undone, created — newest first", () => {
    const h = demoHistory(NOW);
    expect(h.map((c) => [c.state, c.decidedBy])).toEqual([["pending", null], ["applied", "auto"], ["applied", "click"], ["undone", "click"], ["applied", "auto"]]);
    expect(h.at(-1)!.kind).toBe("create");
    const at = h.map((c) => c.decidedAt ?? c.createdAt);
    expect([...at].sort((a, b) => b - a)).toEqual(at);
  });

  it("the undone change's diff is the one its summary describes: it dropped the hreflang check", () => {
    const undone = demoHistory(NOW).find((c) => c.state === "undone")!;
    expect(undone.summary).toBe("Dropped the hreflang check.");
    const rows = diffRows(undone.before ?? "", undone.after).filter((r) => r.kind === "add" || r.kind === "del");
    expect(rows).toEqual([{ kind: "del", text: "- Check hreflang pairs on every localised page." }]);
  });

  it("each seat's access map names its own project's memory", () => {
    const seats = demoProfile("seo").seats;
    for (const s of seats) expect(s.memory.map((m) => m.label)).toContain(`${s.projectName} memory`);
  });

  it("the Projects overview scenarios tell three stories: busy, waiting on you, quiet", () => {
    const build = (scenario: "busy" | "waiting" | "quiet") => buildProjectsOverview({ tasks: demoProjectsTasks(NOW, scenario), needs: demoProjectsNeeds(NOW, scenario), agentName: (s) => s })!;
    const busy = build("busy");
    expect(busy.sections.map((s) => [s.name, s.status])).toEqual([["Manta", "in-progress"], ["Tenanture", "in-progress"]]);
    expect(busy.sections[0].working.map((a) => [a.agentSlug, a.lines.length])).toEqual([["dev", 2], ["design", 1]]);
    expect(busy.sections[1].question).not.toBeNull();
    expect(busy.quiet.map((q) => q.name)).toEqual(expect.arrayContaining(["Ronda", "Capo"]));
    // Capo's last task stopped on a decision that is no longer waiting: its Quiet line says "Last work", not "it stopped to ask for a decision"
    expect(busy.quiet.find((q) => q.name === "Capo")?.text).toBe("Last work: Test transcript exports with real audio");
    // Tenanture's bullets name the same open question as the question line under them
    const ten = busy.sections[1];
    expect(ten.question?.text).toMatch(/landlords with under 10 units, or property managers/);
    expect(ten.summary?.details?.[0]).toMatch(/landlords with under 10 units/);
    expect(ten.summary?.details?.[0]).toMatch(/property managers/);
    const waiting = build("waiting");
    expect(waiting.sections.map((s) => [s.name, s.status])).toEqual([["Capo", "waiting"], ["Manta", "in-progress"]]);
    expect(waiting.sections[0].working).toEqual([]);
    const quiet = build("quiet");
    expect(quiet.empty).toBe(true);
    expect(quiet.quiet.length).toBeGreaterThanOrEqual(3);
    // a project with only scheduled work is a Quiet line carrying the written title (spec §13.4)
    expect(quiet.quiet.find((q) => q.name === "Leasebot")).toMatchObject({ kind: "summary", text: "A weekly dependency check runs on Friday" });
    // the busy and waiting stories carry a title, a short summary and 3–5 bullets within the limits
    for (const s of [...busy.sections, ...waiting.sections]) {
      if (!s.summary?.title) continue;
      expect(s.summary.title.length).toBeLessThanOrEqual(60);
      expect(s.summary.short!.length).toBeLessThanOrEqual(200);
      expect(s.summary.details!.length).toBeGreaterThanOrEqual(2);
      expect(s.summary.details!.length).toBeLessThanOrEqual(5);
      for (const b of s.summary.details!) expect(b.length).toBeLessThanOrEqual(120);
    }
  });

  it("the profile's sources line is served only when asked for (`&researchLine`), so the committed Research-tab baseline doesn't move", () => {
    expect(demoProfile("seo")).not.toHaveProperty("researchLine");
    expect(demoProfile("seo", true).researchLine).toBe(demoResearchLine);
    expect(demoResearchLine.sources.filter((x) => x.private).map((x) => x.id)).toEqual(["bookface", "bookface-posts"]);
  });

  describe("the conversations' demo answer", () => {
    afterEach(() => window.history.pushState({}, "", "/"));
    it("served only with `&conversations` (otherwise the channel reads as an older box), so the committed agents-* baselines don't move", async () => {
      window.history.pushState({}, "", "/?demo&state=agents");
      expect(await demoAgentsApi.agentsConversations()).toBeNull();
      window.history.pushState({}, "", "/?demo&state=agents&conversations");
      const got = await demoAgentsApi.agentsConversations();
      expect(got!.conversations.filter((c) => c.slug === "manta")).toHaveLength(5);
      expect(got!.conversations.some((c) => c.parts > 1)).toBe(true);
      expect(got!.conversations.some((c) => (c.projects?.length ?? 0) > 1)).toBe(true);
      expect(got!.conversations.some((c) => c.projects?.length === 0)).toBe(true);
    });
  });

  describe("the refresh icon's demo answer", () => {
    afterEach(() => {
      vi.useRealTimers();
      window.history.pushState({}, "", "/");
    });

    it("`&refresh=fail` fails with the same sentence the box writes: a full stop, then the model's reason with a capital — one colon only", async () => {
      vi.useFakeTimers();
      window.history.pushState({}, "", "/?demo&refresh=fail");
      const p = demoAgentsApi.agentsProjectSummaryRefresh();
      await vi.advanceTimersByTimeAsync(1000);
      const res = await p;
      expect(res).toEqual({ ok: false, error: "Couldn’t write a new summary. The model refused: OAuth access token has been revoked." });
    });
  });
});
