// The project page's words and rows (UI build plan A2.1, A2.2, A2.4's table): pure, no DOM.

import { describe, expect, it } from "vitest";
import { defaultClockFormat } from "../../shared/workWords.mjs";
import type { ActivityRow, NextRow } from "../../shared/workTypes";
import { NOW } from "./homeFixtures";
import { activity, ago, nowRow, status } from "./projectFixtures";
import { catalogueOf, earlierRowView, elapsedText, mergePages, modelText, needsOfProject, nextRowViews, nowRowView, pillOf, rangeOptions, rangeStart, ruleRows, timeText, waitTitle } from "./projectView";
import { needsData, question, wait } from "./homeFixtures";

const MODELS = catalogueOf([{ providerID: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5" }]);

describe("the status pill", () => {
  it("says how many decisions need you, or names the state", () => {
    expect(pillOf(status("needs-you", { "needs-you": { needs: 2 } }))).toEqual({ tone: "you", label: "2 decisions need you" });
    expect(pillOf(status("needs-you", { "needs-you": { needs: 1 } })).label).toBe("1 decision needs you");
    expect(pillOf(status("failed"))).toEqual({ tone: "bad", label: "Failed" });
    expect(pillOf(status("blocked"))).toEqual({ tone: "wait", label: "Blocked" });
    expect(pillOf(status("on-track"))).toEqual({ tone: "ok", label: "On track" });
    expect(pillOf(status("quiet"))).toEqual({ tone: "idle", label: "Quiet" });
  });

  it("A2.4: the rule has the five states in the box's order, the matched one marked, with this project's figures", () => {
    const rows = ruleRows(status("on-track", { "needs-you": { needs: 0 }, failed: { failed: 0 }, blocked: { running: 5, queued: 0, waiting: 16, limits: 1 }, "on-track": { running: 5, launchable: 0 } }));
    expect(rows.map((r) => [r.name, r.matched])).toEqual([["Needs you", false], ["Failed", false], ["Blocked", false], ["On track", true], ["Quiet", false]]);
    expect(rows.map((r) => r.figure)).toEqual(["0", "0", "0", "5 running", "—"]);
    expect(rows[2].note).toBe("16 wait, 5 run"); // blocked, and why it is not
    expect(rows[0].when).toBe("Any open real question.");
  });
});

describe("rows", () => {
  it("A2.2: a running item is one row; its words are the box's line and next step, its time how long it has run, its model the catalogue's name", () => {
    const r = nowRowView(nowRow({ runs: 2 }), NOW, MODELS);
    expect(r).toMatchObject({ phase: "now", logo: "run", number: 210, item: "itm_210", title: "Send duplicate-merge numbers to PostHog", sub: "Dev is running the tests · next: review", time: "28 min", who: "Dev · Sonnet 5.5" });
  });

  it("a model the catalogue doesn't know shows its id; a task whose model isn't known yet shows the agent alone, never \"Auto\"", () => {
    expect(nowRowView(nowRow({ model: "openai/gpt-6.2-astra" }), NOW, MODELS).who).toBe("Dev · gpt-6.2-astra");
    expect(nowRowView(nowRow({ model: null }), NOW, MODELS).who).toBe("Dev");
    expect(nowRowView(nowRow({ agent: null, agentName: null }), NOW, MODELS).who).toBeNull();
  });

  it("a model Auto chose is written with its name and (auto), never as just Auto", () => {
    expect(nowRowView(nowRow({ auto: true }), NOW, MODELS).who).toBe("Dev · Sonnet 5.5 (auto)");
    expect(earlierRowView(activity({ kind: "run-ended", status: "done", auto: true }), NOW, MODELS).who).toBe("Dev · Sonnet 5.5 (auto)");
    expect(modelText("anthropic/claude-sonnet-5-5", true, MODELS)).toBe("Sonnet 5.5 (auto)");
    expect(modelText("anthropic/claude-sonnet-5-5", undefined, MODELS)).toBe("Sonnet 5.5");
    expect(modelText(null, true, MODELS)).toBeNull();
  });

  it("A2.2: Next is queued, waits, scheduled, whatever order the box listed them in; an open item with no step is not drawn", () => {
    const rows: NextRow[] = [
      { kind: "scheduled", title: "Weekly check", at: NOW + 1000 },
      { kind: "open", itemId: "itm_53", number: 53, title: "Prices after a bullet" },
      { kind: "wait", title: "", waitKind: "plan", provider: "Codex", count: 16, at: NOW + 1000 },
      { kind: "queued", queuedFor: "start", itemId: "itm_9", number: 9, title: "Queued one" },
      { kind: "open", itemId: "itm_54", number: 54, title: "Second open" },
    ];
    const views = nextRowViews(rows, NOW, MODELS);
    expect(views.map((v) => v.title)).toEqual(["Queued one", "16 tasks resume when the Codex plan resets", "Weekly check"]);
    expect(views.map((v) => v.item)).toEqual(["itm_9", null, null]); // a wait and a schedule have no task to open
  });

  it("tasks waiting for a free slot are ONE row in plain words, whether the box listed them as queued or as a wait", () => {
    const wait: NextRow = { kind: "wait", title: "", waitKind: "slots", scope: "project", project: "envie", count: 10 };
    const slotQueued: NextRow = { kind: "queued", queuedFor: "slot", itemId: "itm_235", number: 235, title: "Menu recognition" };
    const both = nextRowViews([slotQueued, wait], NOW, MODELS);
    expect(both.map((v) => v.title)).toEqual(["11 tasks waiting for a free slot (the box is busy)"]);
    expect(both[0].item).toBeNull();
    // an older box's queued row has no `queuedFor`: it was always a slot
    expect(nextRowViews([{ kind: "queued", itemId: "itm_9", number: 9, title: "Queued one" }], NOW, MODELS).map((v) => v.title)).toEqual(["1 task waiting for a free slot (the box is busy)"]);
    expect(nextRowViews([wait], NOW, MODELS).map((v) => v.title)).toEqual(["10 tasks waiting for a free slot (the box is busy)"]);
    // a task waiting for the tracker to start its step is its own row, and not a slot wait
    const start: NextRow = { kind: "queued", queuedFor: "start", itemId: "itm_234", number: 234, title: "Triage" };
    expect(nextRowViews([start, wait], NOW, MODELS).map((v) => [v.title, v.sub])).toEqual([["Triage", "Waiting to start"], ["10 tasks waiting for a free slot (the box is busy)", null]]);
  });

  it("a wait is worded from its facts", () => {
    expect(waitTitle({ kind: "wait", title: "", waitKind: "plan", provider: "Codex", count: 1 })).toBe("1 task resumes when the Codex plan resets");
    expect(waitTitle({ kind: "wait", title: "", waitKind: "budget", count: 3 })).toBe("3 tasks wait for the background budget");
    expect(waitTitle({ kind: "wait", title: "", waitKind: "slots", count: 2 })).toBe("2 tasks waiting for a free slot (the box is busy)");
    expect(waitTitle({ kind: "wait", title: "", waitKind: "slots", count: 1 })).toBe("1 task waiting for a free slot (the box is busy)");
  });

  it("a failed run's earlier row says why in plain words, the agent's own line when the reason is not one the words know, and the state's word with no reason", () => {
    const failed = (over: object) => earlierRowView(activity({ kind: "run-ended", status: "failed", ...over }), NOW, MODELS);
    expect(failed({ text: "the run was cut off — opencode stopped before it finished" })).toMatchObject({ logo: "bad", sub: "Cut off by a restart" });
    expect(failed({ text: "time-limit", durationMs: 4 * 3_600_000 }).sub).toBe("Ran out of time after 4 h");
    expect(failed({ text: "never-started" }).sub).toBe("Couldn’t start");
    expect(failed({ text: "The Mac was offline" }).sub).toBe("The Mac was offline");
    expect(failed({ text: undefined }).sub).toBe("Didn’t finish");
    expect(earlierRowView(activity({ kind: "run-ended", status: "done", text: "cut off" }), NOW, MODELS).sub, "only a failure is reworded").toBe("cut off");
  });

  it("a failed run's row carries what the box offers on it, with the raw reason and the model; rows without a standing failure carry nothing", () => {
    const failed = (over: object) => earlierRowView(activity({ kind: "run-ended", status: "failed", text: "OAuth access token has been revoked.", ...over }), NOW, MODELS);
    expect(failed({ actions: ["drop"] }).failure).toEqual({ actions: ["drop"], endReason: "OAuth access token has been revoked.", model: "anthropic/claude-sonnet-5-5" });
    expect(failed({}).failure).toBeUndefined();
    expect(failed({ actions: [] }).failure).toBeUndefined();
    expect(earlierRowView(activity({ kind: "run-ended", status: "done", actions: ["drop"] }), NOW, MODELS).failure).toBeUndefined();
  });

  it("an earlier row says what happened, with the right logo", () => {
    expect(earlierRowView(activity(), NOW, MODELS)).toMatchObject({ logo: "ok", sub: "Shipped", number: 82, item: "itm_82", who: "Dev · Sonnet 5.5" });
    expect(earlierRowView(activity({ kind: "run-ended", status: "failed", text: "The Mac was offline" }), NOW, MODELS)).toMatchObject({ logo: "bad", sub: "The Mac was offline" });
    expect(earlierRowView(activity({ kind: "run-ended", status: "stopped", text: undefined }), NOW, MODELS)).toMatchObject({ logo: "queued", sub: "Stopped" });
    expect(earlierRowView(activity({ kind: "answered", text: "Google wins: Closed" }), NOW, MODELS)).toMatchObject({ logo: "you", sub: "Google wins: Closed" });
    expect(earlierRowView(activity({ kind: "request", itemId: "itm_210", number: 210, title: "You asked to send numbers" }), NOW, MODELS).sub).toBe("Became task #210");
    expect(earlierRowView(activity({ kind: "check", agent: undefined, agentName: undefined, model: undefined, itemId: undefined, number: undefined }), NOW, MODELS)).toMatchObject({ item: null, who: null, sub: "Ran" });
  });

  it("times are today's clock or a weekday and clock, in the system's locale", () => {
    expect(timeText(NOW, NOW)).toBe(defaultClockFormat(NOW));
    expect(timeText(NOW - 3 * 86_400_000, NOW)).not.toBe(defaultClockFormat(NOW - 3 * 86_400_000)); // another day carries its weekday
    expect(elapsedText(28 * 60_000)).toBe("28 min");
    expect(elapsedText(72 * 60_000)).toBe("1 h 12 min");
    expect(elapsedText(5_000)).toBe("1 min");
  });
});

describe("A2.2: Show all", () => {
  const row = (at: number, over: Partial<ActivityRow> = {}) => activity({ at, itemId: `itm_${at}`, number: at, title: `t${at}`, ...over });

  it("pages (newest first) become one list, oldest first, with a row that came on two pages only once", () => {
    const page1 = [row(5), row(4), row(3)];
    const page2 = [row(3), row(2), row(1)]; // the feed moved: the boundary row is on both pages
    expect(mergePages([page1, page2]).map((r) => r.at)).toEqual([1, 2, 3, 4, 5]);
  });

  it("two different rows at the same time are both kept", () => {
    const a = row(7, { kind: "shipped" });
    const b = row(7, { kind: "answered", itemId: "itm_other", number: 9 });
    expect(mergePages([[a, b]])).toHaveLength(2);
  });
});

describe("range", () => {
  it("the first option says when the last look was; with no look on record the box's day", () => {
    const earlier = { since: ago(755) } as never;
    expect(rangeOptions({ lastLookedAt: ago(755), earlier }).map((o) => o.label)).toEqual([`Since you last looked · ${defaultClockFormat(ago(755))}`, "Today", "Last 7 days"]);
    expect(rangeOptions({ lastLookedAt: null, earlier: null })[0].label).toBe("Last 24 hours");
  });

  it("each range starts where it says", () => {
    const now = new Date(2026, 11, 18, 10, 15).getTime();
    expect(rangeStart("look", 123, now)).toBe(123);
    expect(rangeStart("today", 123, now)).toBe(new Date(2026, 11, 18, 0, 0).getTime());
    expect(rangeStart("week", 123, now)).toBe(now - 7 * 86_400_000);
  });
});

describe("what the page draws", () => {
  it("Needs you inside a project is that project's: its holds, questions, chats waiting for a permission, changes and reviews; never a question of another project or of an agent's own conversation", () => {
    const n = needsData({
      itemWaits: [wait({ project: "envie" }), wait({ project: "ronda", waitId: "itm_9", itemId: "itm_9" })],
      questions: [question({ project: "envie" }), question({ project: "ronda", id: "sq_2" })],
      chatQuestions: [{ sessionId: "s", id: "c", question: "?", askedAt: 1 } as never],
      chatPermissions: [{ id: "p1", sessionId: "s1", project: "envie" } as never, { id: "p2", sessionId: "s2", project: "ronda" } as never],
      changes: [{ id: "c1" } as never, { id: "c2" } as never],
      changeProjects: { c1: "envie", c2: "ronda" },
      reviews: [{ jobId: "j1", project: "envie", name: "n", endedBlocked: true } as never, { jobId: "j2", project: "ronda" } as never],
    });
    const mine = needsOfProject(n, "envie")!;
    expect([mine.itemWaits!.length, mine.questions.length, mine.chatQuestions!.length, mine.chatPermissions!.length, mine.changes.length, mine.reviews.length, mine.count]).toEqual([1, 1, 0, 1, 1, 1, 5]);
    expect(needsOfProject(null, "envie")).toBeNull();
  });
});
