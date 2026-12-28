import { describe, expect, it } from "vitest";
import type { NeedsYou, NeedsYouItemWait } from "../../shared/types";
import { answeredRow, needCards } from "./needsCards";
import { needsOfProject } from "./projectView";

const wait: NeedsYouItemWait = {
  itemId: null, number: null, project: null, title: "q", reason: "failure", text: "", since: 1, waitId: "fq_1", holdSeq: 1, question: "7 routines can’t start. Pause them?",
  options: ["Pause the 7 routines"], optionValues: ["pause"], recommended: "Pause the 7 routines", next: { kind: "apply" },
  failure: { cause: "folder-missing", tasks: [1, 2, 3].map((n) => ({ itemId: null, number: n, title: `T${n}`, project: "a" })), taskCount: 7, projects: ["a", "b"], effects: ["Nothing starts."] },
};
const needs = { itemWaits: [wait], questions: [], chatQuestions: [], changes: [], reviews: [], count: 1 } as NeedsYou;

describe("a failure question", () => {
  const [card] = needCards(needs, 2, "Manta").decisions;
  it("names three tasks, counts the rest and says what each option does", () => {
    expect(card.about).toBe("#1 T1, #2 T2, #3 T3, and 4 more");
    expect(card.options[0].description).toBe("Nothing starts.");
    expect(answeredRow(card, "Pause the 7 routines").rest).toBe("The 7 routines are paused. Turn them on again in Routines.");
  });
  it("shows on every project it covers, and no other", () => {
    expect(needsOfProject(needs, "b")?.itemWaits).toHaveLength(1);
    expect(needsOfProject(needs, "c")?.itemWaits).toHaveLength(0);
  });
});
