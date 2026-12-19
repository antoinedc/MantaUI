// A decision's Context panel as words (UI build plan P4: A4.1, row 7): the box's written text as it is, or — pending, or a fallback — the agent's own words under a calm line.

import { describe, expect, it } from "vitest";
import type { NeedsContext, QuestionContextText } from "../../shared/workTypes";
import { FALLBACK_NOTE, PENDING_NOTE, needsContextView } from "./needsContextView";

const NOW = new Date(2026, 11, 18, 10, 15).getTime();
const TEXT: QuestionContextText = {
  ledHere: [{ at: "17 Dec 21:46", text: "The tech lead flagged it." }],
  rule: "Guideline 1.2 asks for a way to report content.",
  options: [
    { label: "Report button now", cost: "About a day", effect: "Adds a report button.", recommended: true },
    { label: "Hide them for now", effect: "Hides other accounts’ reels.", recommended: false },
  ],
  ifItWaits: "Testers can’t be invited.",
};
const block = (over: Partial<NeedsContext> = {}): NeedsContext => ({ state: "written", text: TEXT, sources: [{ kind: "question", ref: "itm_13", at: null }, { kind: "item-events", ref: "itm_13", at: null }], writtenAt: new Date(2026, 11, 18, 9, 58).getTime(), stale: false, ...over });

describe("needsContextView", () => {
  it("written: every part as the box worded it, and who wrote it from what", () => {
    const v = needsContextView(block(), "the card’s words", NOW);
    expect(v.ledHere).toEqual([{ at: "17 Dec 21:46", text: "The tech lead flagged it." }]);
    expect(v.rule).toBe("Guideline 1.2 asks for a way to report content.");
    expect(v.options).toEqual([
      { label: "Report button now", cost: "About a day", effect: "Adds a report button.", recommended: true },
      { label: "Hide them for now", cost: null, effect: "Hides other accounts’ reels.", recommended: false },
    ]);
    expect(v.ifItWaits).toBe("Testers can’t be invited.");
    expect(v.own).toBeNull();
    expect(v.note).toBeNull();
    expect(v.foot).toMatch(/^Written by Manta today at .* from the question and the task’s history\.$/);
    expect(v.stale).toBe(false);
  });

  it("a part the box left out is absent; a stale text keeps its words and says so", () => {
    const v = needsContextView(block({ stale: true, text: { ledHere: [], options: [], ifItWaits: "" } }), "x", NOW);
    expect(v).toMatchObject({ ledHere: [], rule: null, options: [], ifItWaits: null, own: null, stale: true });
  });

  it("pending: nothing is written yet, so the card’s own words show at once under a calm line", () => {
    const v = needsContextView({ state: "pending", text: null, sources: [], writtenAt: null, stale: false }, "Turn on the measurement?", NOW);
    expect(v).toMatchObject({ own: "Turn on the measurement?", note: PENDING_NOTE, foot: null, options: [], ledHere: [] });
  });

  it("fallback: the agent’s own words as the box kept them, else the card’s", () => {
    const kept = needsContextView({ state: "fallback", text: { agentOwn: "I need a go or no-go on the report button." }, sources: [], writtenAt: null, stale: false }, "card words", NOW);
    expect(kept).toMatchObject({ own: "I need a go or no-go on the report button.", note: FALLBACK_NOTE });
    const none = needsContextView({ state: "fallback", text: { agentOwn: null }, sources: [], writtenAt: null, stale: false }, "card words", NOW);
    expect(none.own).toBe("card words");
  });

  it("no words anywhere: nothing to show, still a calm line", () => {
    expect(needsContextView({ state: "pending", text: null, sources: [], writtenAt: null, stale: false }, "  ", NOW)).toMatchObject({ own: null, note: PENDING_NOTE });
  });
});
