// @vitest-environment jsdom
//
// What the main conversation shows about lines, through a real <Transcript>. Invented data.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes";
import type { OpencodeMessage } from "../../shared/types";
import { Transcript, type TranscriptProps } from "../Transcript";
import { mount, resetStore, type Harness } from "../testHarness";
import { viewed } from "../testRunViews";
import { asst, text, user } from "../work/stepsFixtures";
import { resetTranscriptMotion, transcriptProps } from "../work/conversationTestSupport";
import type { MainAsks } from "./model";

const [BERTHS, CALENDAR] = EXAMPLE_ASKS_LIST.asks;
const open = vi.fn();
const mainAsks = (over: Partial<MainAsks> = {}): MainAsks => ({ lines: EXAMPLE_ASKS_LIST.asks, filed: [], finishes: [], open, ...over });

let h: Harness | null = null;
beforeEach(() => {
  resetStore();
  resetTranscriptMotion();
  vi.clearAllMocks();
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const props = (messages: OpencodeMessage[], over: Partial<TranscriptProps> = {}) => transcriptProps(viewed(messages), false, over);
const show = (messages: OpencodeMessage[], over: Partial<TranscriptProps> = {}) => {
  h = mount(<Transcript {...props(messages, over)} />);
};
const rows = () => [...h!.container.querySelectorAll<HTMLElement>("[data-message-id]")].map((e) => e.dataset.messageId);
const refs = () => [...h!.container.querySelectorAll<HTMLButtonElement>(".asks-ref")];
const rowOf = (el: Element) => el.closest("[data-item-index]")!.querySelector<HTMLElement>("[data-message-id]")!.dataset.messageId;
const press = (el: HTMLElement) => act(() => el.click());

describe("Following and Added to", () => {
  const convo = () => [
    user("u1", "block berths, and the calendar is slow"),
    asst("a1", [text("a1", "Looking.")]),
    asst("a2", [text("a2", "Both are under way.")]),
    user("u2", "thanks"),
    asst("a3", [text("a3", "Any time.")]),
  ];
  const filed = [
    { messageId: "u1", ask: BERTHS.id, how: "opened" as const },
    { messageId: "u1", ask: CALENDAR.id, how: "added" as const },
  ];

  it("puts both of a message's labels under the last row of the reply to it, each with its line's state and title", () => {
    show(convo(), { asks: mainAsks({ filed }) });
    expect(refs().map((b) => b.textContent)).toEqual([`Following ${BERTHS.title}`, `Added to ${CALENDAR.title}`]);
    expect(refs().map(rowOf)).toEqual(["a2", "a2"]);
    expect(refs().map((b) => b.querySelector("[role=img]")!.getAttribute("aria-label"))).toEqual(["Needs you", "Running"]);
    press(refs()[1]);
    expect(open).toHaveBeenCalledWith(CALENDAR);
  });

  it("does not put them on a message the box posted", () => {
    const posted = asst("b1", [text("b1", "A background result.")]);
    posted.info.background = true;
    show([user("u1", "block berths"), asst("a1", [text("a1", "On it.")]), posted], { asks: mainAsks({ filed: [filed[0]] }) });
    expect(refs().map(rowOf)).toEqual(["a1"]);
  });

  it("shows none with the list off", () => {
    show(convo());
    expect(refs()).toHaveLength(0);
    expect(rows()).toEqual(["u1", "a1", "a2", "u2", "a3"]);
  });
});

const posted = (id: string, info: Partial<OpencodeMessage["info"]>, words: string): OpencodeMessage => {
  const m = asst(id, [text(id, words)]);
  Object.assign(m.info, { background: true, ...info });
  return m;
};
const note = (id: string, count: number) => posted(id, { askNote: { ask: CALENDAR.id, title: "Old title", count } }, "Old title");

describe("the quiet line", () => {
  it("is one row with the line's title and what you did, and opens the line", () => {
    show([note("n1", 1), note("n2", 3)], { asks: mainAsks() });
    const lines = [...h!.container.querySelectorAll<HTMLButtonElement>(".asks-quiet button")];
    expect(lines.map((b) => b.textContent)).toEqual([`${CALENDAR.title} · You added a message`, `${CALENDAR.title} · You added 3 messages`]);
    expect(rows()).toEqual(["n1", "n2"]);
    press(lines[0]);
    expect(open).toHaveBeenCalledWith(CALENDAR);
  });
});
