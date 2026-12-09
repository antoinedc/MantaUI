import { describe, expect, it } from "vitest";
import type { FleetBudgetPause, FleetProjectWork, NeedsYouItemWait } from "../../shared/types";
import { budgetLine, idleBecausePaused, itemLineOf, itemNumbersText, itemWaitWords, noOpenWorkItems, projectList, sinceWhen, trackerLineText, workItemParts, workItemRows, workPartsText, type WorkContext } from "./trackerView";
import { itemWaitTitle } from "../../shared/fleetProjects.mjs";

// the words the screens never show (design.md: Must keep)
const BANNED = /\b(label|labels|duty|duties|workflow|category|categories|config)\b/i;
const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime(); // Monday 7 Dec, local
const wait = (over: Partial<NeedsYouItemWait>): NeedsYouItemWait => ({ itemId: "itm_1", number: 17, project: "p", title: "New headline", reason: "scope", text: "", since: NOW - 3_600_000, ...over });

const work = (over: Partial<FleetProjectWork> = {}): FleetProjectWork => ({ running: 0, waiting: 0, waitingBackground: 0, waitingMarks: [], manta: [], noNext: 0, noNextSorting: 0, noNextItems: [], toDo: 0, you: 0, ...over });
const parts = (w: FleetProjectWork, nothingRunning = true) => workItemParts(w, { nothingRunning }).map((p) => (p.n == null ? p.word : `${p.n} ${p.word}`));
const pause = (over: Partial<FleetBudgetPause["paused"]> = {}): FleetBudgetPause => ({ paused: { reason: "level-cap", windowKey: "five", value: 10, resumesAt: new Date(2026, 11, 7, 14, 0).getTime(), ...over }, plan: { adapter: "claude", fallback: false, paused: null, windows: [{ key: "five", kind: "session", label: "5-hour", pct: 40, bgPct: 10, cap: 10, projectedPct: null, resetsAt: null, windowStart: null, spanMs: 5 * 3_600_000 }] }, dailyCapUsd: 5 });
const ctx = (over: Partial<WorkContext> = {}): WorkContext => ({ budget: null, full: false, cap: 10, now: NOW, ...over });

describe("the work items line", () => {
  it("keeps only the parts that are not zero, in the order running · waiting · Manta's own markers · no next step · to do", () => {
    expect(parts(work({ running: 2, waiting: 1, manta: [{ label: "ready to ship", count: 3 }], noNext: 1, toDo: 4 }))).toEqual(["2 running", "1 waiting", "3 ready to ship", "1 no next step", "4 to do"]);
    expect(parts(work({ toDo: 4 }))).toEqual(["Nothing running", "4 to do"]);
    expect(parts(work({ manta: [{ label: "ready to ship", count: 2 }, { label: "needs review", count: 1 }] }))).toEqual(["Nothing running", "2 ready to ship", "1 needs review"]);
  });
  it("says 'Nothing running' when items are open and none runs, but not while background work is paused, and not with nothing open", () => {
    expect(parts(work({ waiting: 3, noNext: 2 }))).toEqual(["Nothing running", "3 waiting", "2 no next step"]);
    expect(parts(work({ waiting: 3, noNext: 2 }), false)).toEqual(["3 waiting", "2 no next step"]);
    expect(parts(work())).toEqual([]);
    expect(workItemParts(null, { nothingRunning: true })).toEqual([]);
    expect(workItemParts(undefined, { nothingRunning: true })).toEqual([]);
  });
  it("a running item says no 'Nothing running'", () => {
    expect(parts(work({ running: 1, toDo: 2 }))).toEqual(["1 running", "2 to do"]);
  });
  it("items waiting on the user are the decision card's: a part of the line only when they are all there is", () => {
    expect(parts(work({ waiting: 1, you: 2 }))).toEqual(["Nothing running", "1 waiting"]);
    expect(parts(work({ you: 2 }))).toEqual(["2 waiting on you"]);
  });
  it("says 'No open work items' for a project that has had items and has none open, never for one with items waiting on the user", () => {
    expect(noOpenWorkItems(work())).toBe(true);
    expect(noOpenWorkItems(work({ you: 1 }))).toBe(false);
    expect(noOpenWorkItems(work({ toDo: 1 }))).toBe(false);
    expect(noOpenWorkItems(undefined)).toBe(false);
  });
  it("reads as one sentence for a screen reader", () => {
    expect(workPartsText(workItemParts(work({ running: 1, toDo: 2 }), { nothingRunning: true }))).toBe("1 running, 2 to do");
    expect(workPartsText(workItemParts(work({ toDo: 2 }), { nothingRunning: true }))).toBe("Nothing running, 2 to do");
  });
});

describe("the work items details", () => {
  const rows = (w: FleetProjectWork, c = ctx()) => workItemRows(w, c).map((r) => [r.title, r.n, r.text, r.ids]);
  it("one row per state that is not zero, with the sentence that says why and who acts", () => {
    expect(rows(work({ running: 1, manta: [{ label: "ready to ship", count: 2 }], noNext: 1, noNextSorting: 1, noNextItems: [11], toDo: 3, you: 1 }))).toEqual([
      ["Running", 1, "Shown under Working now.", null],
      ["Ready to ship", 2, "Marked “ready to ship”. Manta does this step itself.", null],
      ["No next step", 1, "Its last step ended without a next one. Manta picks one; nothing is needed from you.", "#11"],
      ["To do", 3, "Not sorted yet. Manta sorts new items on its next pass.", null],
      ["Waiting on you", 1, "Shown in this project’s decision card.", null],
    ]);
  });
  it("names the item numbers of 'no next step': at most four, then how many more", () => {
    expect(itemNumbersText([4, 9, 12, 15], 4)).toBe("#4, #9, #12, #15");
    expect(itemNumbersText([4, 9, 12, 15], 7)).toBe("#4, #9, #12, #15 and 3 more");
    expect(itemNumbersText([], 0)).toBeNull();
    expect(rows(work({ noNext: 7, noNextSorting: 7, noNextItems: [4, 9, 12, 15] }))[0][3]).toBe("#4, #9, #12, #15 and 3 more");
    expect(rows(work({ noNext: 2, noNextSorting: 2, noNextItems: [4, 9] }))[0][2]).toBe("Their last step ended without a next one. Manta picks one for each; nothing is needed from you.");
  });
  it("'no next step' promises a pick only for the items the box has queued for its sorter, and says it neutrally for the others", () => {
    // none queued (older items, or a last step that nothing follows): no promise
    expect(rows(work({ noNext: 1, noNextSorting: 0, noNextItems: [3] }))[0][2]).toBe("Its last step ended without a next one.");
    expect(rows(work({ noNext: 18, noNextItems: [1, 2, 3, 4] }))[0][2]).toBe("Their last step ended without a next one.");
    // some queued: the promise names how many
    expect(rows(work({ noNext: 5, noNextSorting: 2, noNextItems: [1, 2, 3, 4] }))[0][2]).toBe("Their last step ended without a next one. Manta picks one for 2 of them.");
    // never more than there are
    expect(rows(work({ noNext: 1, noNextSorting: 4, noNextItems: [1] }))[0][2]).toBe("Its last step ended without a next one. Manta picks one; nothing is needed from you.");
  });
  it("waiting items say why: paused with all background work and when it ends, or that all the task slots are in use, or just that they haven't started", () => {
    const w = work({ waiting: 2, waitingBackground: 2, waitingMarks: [{ label: "needs spec", count: 1 }] });
    expect(rows(w, ctx({ budget: pause() }))[0][2]).toBe("Paused with all background work; it resumes at 14:00. Includes 1 marked “needs spec”.");
    expect(rows(work({ waiting: 3, waitingBackground: 1 }), ctx({ budget: pause({ resumesAt: null }) }))[0][2]).toBe("1 of them paused with all background work.");
    expect(rows(work({ waiting: 2 }), ctx({ full: true, cap: 10 }))[0][2]).toBe("All 10 task slots are in use right now.");
    expect(rows(work({ waiting: 2 }))[0][2]).toBe("Waiting to start.");
    // work a person is behind is not held back by the budget
    expect(rows(work({ waiting: 2, waitingBackground: 0 }), ctx({ budget: pause() }))[0][2]).toBe("Waiting to start.");
  });
  it("'to do' says sorting waits too while background work is paused", () => {
    expect(rows(work({ toDo: 1 }), ctx({ budget: pause() }))[0][2]).toBe("Not sorted yet; sorting waits too.");
  });
  it("no sentence uses the words the screens never show", () => {
    const all = workItemRows(work({ running: 1, waiting: 2, waitingBackground: 2, manta: [{ label: "ready to ship", count: 1 }], noNext: 7, noNextItems: [1], toDo: 1, you: 1 }), ctx({ budget: pause(), full: true })).flatMap((r) => [r.title, r.text]);
    all.push(budgetLine(pause(), NOW)?.text ?? "", budgetLine(pause({ reason: "off" }), NOW)?.text ?? "");
    for (const s of all) expect(s).not.toMatch(BANNED);
  });
});

describe("the one line at the top while background work is paused", () => {
  it("the Settings wording for the reason, then what it holds back; nothing when nothing is paused", () => {
    const line = budgetLine(pause(), NOW)!;
    expect(line.lead).toBe("Background work is paused.");
    expect(line.text).toBe("It has used its share of your 5-hour window (10%). It resumes at 14:00 when that window resets. Until then, work items that agents and routines filed don’t start, and new ones aren’t sorted, in any project.");
    expect(budgetLine(null, NOW)).toBeNull();
    expect(budgetLine(undefined, NOW)).toBeNull();
  });
  it("a reason that already says 'off' isn't said twice", () => {
    expect(budgetLine(pause({ reason: "off" }), NOW)).toEqual({ lead: "Background work is off.", text: "While it is off, work items that agents and routines filed don’t start, and new ones aren’t sorted, in any project." });
  });
  it("an empty project says why nobody works on it only when background work it is waiting on is paused", () => {
    expect(idleBecausePaused(work({ waiting: 2, waitingBackground: 2 }), { budget: pause(), now: NOW })).toBe("background work is paused; it resumes at 14:00.");
    expect(idleBecausePaused(work({ waiting: 2, waitingBackground: 0 }), { budget: pause(), now: NOW })).toBeNull();
    expect(idleBecausePaused(work({ waiting: 2, waitingBackground: 2 }), { budget: null, now: NOW })).toBeNull();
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
