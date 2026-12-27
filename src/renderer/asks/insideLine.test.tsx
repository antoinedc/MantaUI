// @vitest-environment jsdom
//
// What the transcript shows inside a line's conversation, through a real <Transcript>. Invented data.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes";
import type { OpencodeMessage } from "../../shared/types";
import { resetGroupExpansion } from "../toolGroupExpansion";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { Transcript, type TranscriptProps } from "../Transcript";
import { viewed } from "../testRunViews";
import { asst, text, user } from "../work/stepsFixtures";
import { resetTranscriptMotion, transcriptProps } from "../work/conversationTestSupport";

const LINE = EXAMPLE_ASKS_LIST.asks[1];
const showInMain = vi.fn();
const inside = (over: Partial<typeof LINE> = {}) => ({ line: { ...LINE, runs: [], ...over }, show: showInMain });

let h: Harness | null = null;
beforeEach(() => {
  resetStore();
  resetTranscriptMotion();
  resetGroupExpansion();
  vi.clearAllMocks();
  installMockApi({});
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const show = (messages: OpencodeMessage[], over: Partial<TranscriptProps> = {}) => {
  h = mount(<Transcript {...transcriptProps(viewed(messages), false, over)} />);
};
const press = (el: HTMLElement) => act(() => el.click());
const buttons = (label: string) => [...h!.container.querySelectorAll("button")].filter((b) => b.textContent === label);
const bubbles = () => [...h!.container.querySelectorAll('[data-message-id] .justify-end')].map((e) => e.textContent);
const info = (m: OpencodeMessage, extra: Partial<OpencodeMessage["info"]>) => {
  Object.assign(m.info, extra);
  return m;
};

describe("a message you wrote in the main conversation", () => {
  const from = { sessionId: "ses_main", messageId: "msg_more" };
  const convo = () => [info(user("u1", "the calendar is slow"), { askFrom: from }), asst("a1", [text("a1", "Looking.")]), user("u2", "thanks")];

  it("has a button under it that shows it there, and no other message does", () => {
    show(convo(), { insideLine: inside() });
    const found = buttons("Show in the conversation");
    expect(found).toHaveLength(1);
    expect(found[0].closest("[data-item-index]")!.textContent).toContain("the calendar is slow");
    press(found[0]);
    expect(showInMain).toHaveBeenCalledWith(from);
  });

  it("has none outside a line", () => {
    show(convo());
    expect(buttons("Show in the conversation")).toHaveLength(0);
  });
});

describe("what Manta passed on", () => {
  const BRIEF = "Find out why the calendar is slow. Keep it short.";
  const convo = () => [info(user("u1", BRIEF), { askManta: { ask: LINE.id }, origin: { kind: "plugin" } }), asst("a1", [text("a1", "Looking.")])];

  it("is folded under its own name, never a bubble of yours, and opens to its words; the reply stays", () => {
    show(convo(), { insideLine: inside() });
    const fold = buttons("What Manta passed on")[0];
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(h!.container.textContent).not.toContain(BRIEF);
    expect(h!.container.textContent).toContain("Looking.");
    press(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(h!.container.textContent).toContain(BRIEF);
    expect(bubbles().join()).not.toContain(BRIEF);
  });

  it("is drawn as before outside a line", () => {
    show([info(user("u1", BRIEF), { askManta: { ask: LINE.id } })]);
    expect(buttons("What Manta passed on")).toHaveLength(0);
    expect(h!.container.textContent).toContain(BRIEF);
  });
});
