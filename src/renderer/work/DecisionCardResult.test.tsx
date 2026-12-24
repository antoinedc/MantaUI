// @vitest-environment jsdom
//
// The merge question's Result (spec 2026-12-23-iphone-app.md C1, S6): the card shows it under the label "Result", and draws nothing without one.

import { afterEach, describe, expect, it } from "vitest";
import { mount, type Harness } from "../testHarness";
import { DecisionCard } from "./DecisionCard";
import { needCards } from "./needsCards";
import { needsData, question, NOW } from "./homeFixtures";

describe("DecisionCard Result", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const draw = async (over: Parameters<typeof question>[0]) => {
    const [decision] = needCards(needsData({ questions: [question(over)] }), NOW, "Manta").decisions;
    const never = () => new Promise<never>(() => {});
    h = mount(<DecisionCard decision={decision} onAnswer={never} onDismiss={never} onDone={() => {}} />);
    await h.flush();
    return h.container;
  };

  it("shows the label and the text", async () => {
    const card = await draw({ result: { text: "You can now export a report.", itemId: "itm_1", number: 12 } });
    const result = card.querySelector('[data-testid="wm-result"]')!;
    expect(result.querySelector("b")!.textContent).toBe("Result");
    expect(result.textContent).toContain("You can now export a report.");
  });

  it("draws nothing when the question has none", async () => {
    const card = await draw({});
    expect(card.querySelector('[data-testid="wm-result"]')).toBeNull();
    expect(card.textContent).not.toContain("Result");
  });
});
