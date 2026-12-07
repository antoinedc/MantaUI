import { describe, expect, it } from "vitest";
import type { NeedsYouItemWait } from "../../shared/types";
import { itemLineOf, itemWaitWords, projectList, sinceWhen, trackerCounts, trackerLineText } from "./trackerView";
import { itemWaitTitle } from "../../shared/fleetProjects.mjs";

// the words the screens never show (design.md: Must keep)
const BANNED = /\b(label|labels|duty|duties|workflow|category|categories|config)\b/i;
const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime(); // Monday 7 Dec, local
const wait = (over: Partial<NeedsYouItemWait>): NeedsYouItemWait => ({ itemId: "itm_1", number: 17, project: "p", title: "New headline", reason: "scope", text: "", since: NOW - 3_600_000, ...over });

describe("the counts line", () => {
  it("keeps only the parts that are not zero, and says nothing with both zero or no read", () => {
    expect(trackerCounts({ open: 4, active: 2, dueFollowUps: 0 })).toEqual({ inProgress: 2, toDo: 4 });
    expect(trackerCounts({ open: 4, active: 0, dueFollowUps: 0 })).toEqual({ inProgress: 0, toDo: 4 });
    expect(trackerCounts({ open: 0, active: 1, dueFollowUps: 3 })).toEqual({ inProgress: 1, toDo: 0 });
    expect(trackerCounts({ open: 0, active: 0, dueFollowUps: 2 })).toBeNull();
    expect(trackerCounts(undefined)).toBeNull();
    expect(trackerCounts(null)).toBeNull();
  });
});

describe("the item line on a running row", () => {
  it("names the item and its title; only the number when the task is titled as the item is (any case, trimmed)", () => {
    expect(itemLineOf({ title: "Fix the table", item: { number: 14, title: "Second confirmation email" } })).toEqual({ number: 14, title: "Second confirmation email" });
    expect(itemLineOf({ title: "  second Confirmation email ", item: { number: 14, title: "Second confirmation email" } })).toEqual({ number: 14, title: null });
    expect(itemLineOf({ title: "x", item: undefined })).toBeNull();
  });
});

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
  const cases: Array<[Partial<NeedsYouItemWait>, string, string]> = [
    [{ reason: "user-visible", text: "It replaces “Simple pricing”." }, "needs your OK", "This changes what people see, so Manta wants your OK before it goes ahead. It replaces “Simple pricing”."],
    [{ reason: "scope" }, "needs your OK", "Manta wants your OK on what this should cover."],
    [{ reason: "priority", text: "A security fix is in the new version." }, "needs your OK", "Manta wants your OK on how urgent this is. A security fix is in the new version."],
    [{ reason: "no-handler", subject: "needs claims check" }, "can’t find anyone for the next step", "Nobody in this project takes items marked “needs claims check”, so this can’t move on. Tell Manta who should, or to skip that step."],
    [{ reason: "label-repeat", subject: "needs build", text: "Last note: the form submits twice." }, "stopped it after three rounds", "This has gone back to “needs build” three times, so Manta stopped it here instead of going round again. Last note: the form submits twice. Tell Manta whether to try once more, change the plan or drop it."],
    [{ reason: "no-next-label", subject: "Dev" }, "doesn’t know the next step", "Dev finished its part without saying what comes next. Tell Manta the next step, or that this is done."],
    [{ reason: "stuck", progressAt: new Date(2026, 11, 1, 10).getTime() }, "found it stuck", "Nothing has moved since Tuesday, and two reminders didn’t change that. Tell Manta whether to hand it to someone else, change it or drop it."],
    [{ reason: "no-project", text: "Filed by the weekly SEO check." }, "doesn’t know which project this is for", "Manta couldn’t tell which project this belongs to. Filed by the weekly SEO check. Tell Manta where it goes."],
    [{ reason: "duty-conflict", itemId: null, number: null, duty: "sort", agentNames: ["Delivery lead", "Product manager"] }, "needs you to choose who sorts", "Delivery lead and Product manager can both sort this project’s new items. Manta sorts them until you choose."],
    [{ reason: "duty-conflict", itemId: null, number: null, duty: "chase", agentNames: ["A", "B"] }, "needs you to choose who chases", "A and B can both chase this project’s stuck items. Manta chases them until you choose."],
    [{ reason: "something-newer", text: "Only its own sentence." }, "needs your OK", "Only its own sentence."],
  ];
  it.each(cases)("%j", (over, who, lead) => {
    expect(itemWaitWords(wait(over), NOW)).toEqual({ who, lead });
  });
  it("a missing marker or agent never prints a hole", () => {
    expect(itemWaitWords(wait({ reason: "no-handler" }), NOW).lead.startsWith("Nobody in this project can take the next step")).toBe(true);
    expect(itemWaitWords(wait({ reason: "label-repeat" }), NOW).lead).toContain("gone back to the same step three times");
    expect(itemWaitWords(wait({ reason: "no-next-label" }), NOW).lead.startsWith("The agent finished")).toBe(true);
  });
  it("the title is the item with its number, or the question itself", () => {
    expect(itemWaitTitle(wait({}))).toBe("#17 New headline");
    expect(itemWaitTitle(wait({ number: null, title: "Check the help center" }))).toBe("Check the help center");
  });
  it("no sentence of any reason uses the words the screens never show", () => {
    const sentences = [...cases.map(([over]) => itemWaitWords(wait({ ...over, subject: over.subject ?? "needs build", agentNames: over.agentNames ?? ["A", "B"] }), NOW)), itemWaitWords(wait({ reason: "stuck" }), NOW)].flatMap((w) => [w.who, w.lead]);
    sentences.push(trackerLineText({ sort: ["Ronda"], chase: ["Ronda"], handle: [{ label: "needs build", projects: ["Ronda"] }] })?.text ?? "");
    for (const s of sentences) expect(s).not.toMatch(BANNED);
  });
});
