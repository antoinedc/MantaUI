import { describe, expect, it } from "vitest";
import type { NeedsYouItemWait } from "../../shared/types";
import { isAnswerableWait, itemWaitAge, itemWaitNext, itemWaitQuestion, projectList, sinceWhen, trackerLineText } from "./trackerView";
import { itemWaitTitle } from "../../shared/fleetProjects.mjs";
const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime(); // Monday 7 Dec, local
const wait = (over: Partial<NeedsYouItemWait>): NeedsYouItemWait => ({ itemId: "itm_1", number: 17, project: "p", title: "New headline", reason: "scope", text: "", since: NOW - 3_600_000, ...over });

describe("the agent page's line", () => {
  it("joins what the agent does, as plain sentences", () => {
    expect(trackerLineText({ sort: ["Ronda"], chase: ["Ronda"], handle: [] })?.text).toBe("In the tracker: sorts new items and chases stuck ones in Ronda.");
    expect(trackerLineText({ sort: ["Ronda"], chase: [], handle: [] })?.text).toBe("In the tracker: sorts new items in Ronda.");
    expect(trackerLineText({ sort: [], chase: ["Ronda", "Capo"], handle: [] })?.text).toBe("In the tracker: chases stuck items in Ronda and Capo.");
    expect(trackerLineText({ sort: ["Ronda"], chase: ["Capo"], handle: [] })?.text).toBe("In the tracker: sorts new items in Ronda; chases stuck items in Capo.");
    expect(trackerLineText({ sort: [], chase: [], handle: [{ label: "needs build", projects: ["Ronda", "MantaUI"] }] })?.text).toBe("In the tracker: takes items marked “needs build” in Ronda and MantaUI.");
    expect(trackerLineText({ sort: ["Ronda"], chase: ["Ronda"], handle: [{ label: "a", projects: ["P"] }, { label: "b", projects: ["Q"] }] })?.text).toBe("In the tracker: sorts new items and chases stuck ones in Ronda; takes items marked “a” in P; takes items marked “b” in Q.");
  });
  it("cuts a long list of projects and keeps the whole one for a tooltip; says nothing when the agent does nothing", () => {
    expect(projectList(["A"])).toEqual({ text: "A", full: null });
    expect(projectList(["A", "B", "C"])).toEqual({ text: "A, B and C", full: null });
    expect(projectList(["MantaUI", "Capo", "Ronda", "Leasebot"])).toEqual({ text: "MantaUI, Capo and 2 more", full: "MantaUI, Capo, Ronda and Leasebot" });
    const long = trackerLineText({ sort: ["A", "B", "C", "D"], chase: [], handle: [] });
    expect(long).toEqual({ text: "In the tracker: sorts new items in A, B and 2 more.", full: "A, B, C and D" });
    expect(trackerLineText({ sort: [], chase: [], handle: [] })).toBeNull();
    expect(trackerLineText(undefined)).toBeNull();
  });
});

describe("a day is said as a weekday this week and a date after", () => {
  it("uses the renderer's own days", () => {
    expect(sinceWhen(new Date(2026, 11, 2, 9, 0).getTime(), NOW)).toBe("Wednesday");
    expect(sinceWhen(new Date(2026, 11, 7, 1, 0).getTime(), NOW)).toBe("Monday");
    expect(sinceWhen(new Date(2026, 11, 1, 9, 0).getTime(), NOW)).toBe("Tuesday");
    expect(sinceWhen(new Date(2026, 10, 30, 9, 0).getTime(), NOW)).toBe("30 Nov");
    expect(sinceWhen(new Date(2026, 11, 3, 9, 0).getTime(), new Date(2026, 11, 20).getTime())).toBe("3 Dec");
    expect(sinceWhen(Number.NaN, NOW)).toBe("a while ago");
  });
});

describe("what each question the tracker holds says", () => {
  it("the title is the item with its number, or the question itself", () => {
    expect(itemWaitTitle(wait({}))).toBe("#17 New headline");
    expect(itemWaitTitle(wait({ number: null, title: "Check the help center" }))).toBe("Check the help center");
  });
});

describe("the answer-inline card's words (design note 2026-12-14-needs-you-answer-inline-design §2)", () => {
  const HOUR = 3_600_000;
  const inline = (over: Partial<NeedsYouItemWait> = {}) => wait({ waitId: "itm_17", holdSeq: 3, next: { kind: "sorter" }, ...over });

  it("a box that sends the contract's fields can be answered; one that doesn't is only opened", () => {
    expect(isAnswerableWait(inline())).toBe(true);
    expect(isAnswerableWait(wait({}))).toBe(false);
    expect(isAnswerableWait(inline({ holdSeq: undefined }))).toBe(false);
  });

  it("the question is the box's sentence, else the screen's own for the reason", () => {
    expect(itemWaitQuestion(inline({ question: "Only the API?" }))).toBe("Only the API?");
    const asked: Array<[string, Partial<NeedsYouItemWait>, string]> = [
      ["no-handler", {}, "Who should take the next step, or should Manta skip it?"],
      ["label-repeat", {}, "Try once more, change the plan, or drop it?"],
      ["no-next-label", {}, "What’s the next step, or is this done?"],
      ["stuck", {}, "Hand it to someone else, change it, or drop it?"],
      ["no-project", {}, "Which project is this for?"],
      ["duty-conflict", { duty: "sort" }, "Who should sort this project’s new items?"],
      ["duty-conflict", { duty: "chase" }, "Who should chase this project’s stuck items?"],
    ];
    for (const [reason, over, said] of asked) expect(itemWaitQuestion(inline({ reason, question: "", text: "", ...over }))).toBe(said);
    expect(itemWaitQuestion(inline({ reason: "scope", question: "", text: "What part?" }))).toBe("What part?");
  });

  it("the age: asked, then what the re-checks say, and 'still open' once they stopped", () => {
    const w = (over: Partial<NeedsYouItemWait>) => inline({ since: NOW - 48 * HOUR, ...over });
    expect(itemWaitAge(w({}), NOW)).toBe("Asked 2 days ago");
    expect(itemWaitAge(w({ since: NOW - 30_000 }), NOW)).toBe("Asked just now");
    expect(itemWaitAge(w({ since: NOW - 24 * HOUR, refreshes: 1, surfacedAt: NOW - 2 * HOUR }), NOW)).toBe("Asked 1 day ago · still relevant, checked 2 hours ago");
    expect(itemWaitAge(w({ refreshes: 2, surfacedAt: NOW - 2 * HOUR }), NOW)).toBe("Asked 2 days ago · still relevant, checked 2 hours ago");
    expect(itemWaitAge(w({ since: NOW - 72 * HOUR, refreshes: 2, surfacedAt: NOW - 30 * HOUR }), NOW)).toBe("Asked 3 days ago · still open");
  });

  it("what an answer and a dismissal lead to, by route", () => {
    const next = (kind: "resume" | "manta-step" | "apply" | "sorter", over: Partial<NeedsYouItemWait> = {}, n: object = {}) => itemWaitNext(inline({ next: { kind, ...n }, ...over }));
    expect(next("resume", {}, { agentName: "Dev" })).toEqual({ answer: "Dev picks this up again with your answer.", dismiss: "Dev’s step continues without this question." });
    expect(next("resume", {}, { agentName: "Dev", how: "launch" }).dismiss).toBe("Dev’s step continues without this question.");
    expect(next("resume", {}, { agentName: "Dev", how: "round" })).toEqual({ answer: "Dev picks this up again with your answer.", dismiss: "Dev doesn’t pick it up again. Manta picks the next step without asking this again." });
    expect(next("manta-step", {}, { step: "Release plan" })).toEqual({ answer: "Manta acts on your answer for “Release plan”.", dismiss: "“Release plan” is closed without acting." });
    expect(next("apply", { reason: "no-project" })).toEqual({ answer: "The item moves to the project you choose, right away.", dismiss: "The item is dropped." });
    expect(next("apply", { reason: "duty-conflict", duty: "sort" })).toEqual({ answer: "The agent you choose sorts them from now on.", dismiss: "Manta keeps doing it." });
    expect(next("apply", { reason: "duty-conflict", duty: "chase" }).answer).toBe("The agent you choose chases them from now on.");
    expect(next("sorter")).toEqual({ answer: "Manta picks the next step with your answer.", dismiss: "Manta picks the next step without asking this again." });
  });
});
