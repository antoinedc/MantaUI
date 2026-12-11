// @vitest-environment jsdom
//
// Live progress cards, Manta's notes and background-origin messages in the project chat (consolidated work, phase 4b), through the real
// ChatPanel: one copy of a card at its current anchor, an in-place update, a move with one announcement, the pinned card of a focus,
// notes in their topic, one-line origin notes, the fold as the only control, and the transcript-row render count.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

const rowRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("./MessageRow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageRow")>();
  const { memo, createElement } = await import("react");
  const Counted = memo(function CountedRow(props: React.ComponentProps<typeof actual.MessageRow>) {
    rowRenders.n++;
    return createElement(actual.MessageRow, props);
  });
  return { ...actual, MessageRow: Counted };
});

import { ChatPanel } from "./ChatPanel";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "./testHarness";
import { viewed } from "./testRunViews";
import { resetTopicsStore } from "./topics/topicsStore";
import { resetSeenTracker } from "./topics/seenTracker";
import { assistant, membership, thread, topic, user } from "./topics/fixtures";
import { resetExplorerStore } from "./explorer/explorerStore";
import { resetLiveCardsStore } from "./background/liveCardsStore";
import { card, cardMsg, cardsAnswer, noteMsg, originUser, T0 } from "./background/fixtures";
import type { LiveCard } from "../shared/topicsWire";
import type { OpencodeMessage } from "../shared/types";

const SID = "ses_chat";
const PROPS = { sessionId: SID, tmuxSession: "envie", windowIndex: 0, cwd: "/home/dev/projects/envie", isActive: true };
const MIN = 60_000;

const TOPICS = [topic("R", { title: "App Store release", status: "inProgress", updatedAt: 3, startedFrom: "Scheduled check-in" }), topic("M", { title: "Brainstorm pricing", status: "open", updatedAt: 2 })];

const chat = (): OpencodeMessage[] => [
  user("u1", "submit 2.4 and keep an eye on the review", T0 - 9 * MIN), assistant("a1", "u1", T0 - 8 * MIN),
  user("u2", "let's brainstorm pricing", T0 - 7 * MIN), assistant("a2", "u2", T0 - 6 * MIN),
];

type Over = { messages?: OpencodeMessage[]; cards?: LiveCard[] | "unsupported"; topics?: typeof TOPICS; memberOver?: object; api?: Record<string, unknown> };

describe("ChatPanel — live progress cards and background labels", () => {
  let api: MockApi;
  let h: Harness | null = null;
  let hint: ((p: { sessionIds: string[] }) => void) | null = null;
  let cardsNow: LiveCard[] | "unsupported" = [];
  let rev = 1;
  beforeEach(() => {
    localStorage.clear();
    resetTopicsStore();
    resetSeenTracker();
    resetExplorerStore();
    resetLiveCardsStore();
    rowRenders.n = 0;
    hint = null;
    rev = 1;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
    resetSeenTracker();
    resetLiveCardsStore();
  });

  async function open(o: Over = {}) {
    const messages = o.messages ?? chat();
    cardsNow = o.cards ?? [];
    ({ api } = installMockApi({
      opencodeMessages: (_sid: string, opts?: { view?: boolean }) => Promise.resolve(opts?.view ? viewed(messages) : messages),
      topicsThread: () => Promise.resolve(thread(o.topics ?? TOPICS)),
      topicsMembership: () => Promise.resolve(membership({ messages: { u1: "R", u2: "M" }, cards: { a1: "R", a2: "M" }, ...o.memberOver })),
      backgroundLiveCards: () => Promise.resolve(cardsNow === "unsupported" ? { supported: false } : cardsAnswer(cardsNow, rev)),
      onBackgroundUpdated: (cb: (p: { sessionIds: string[] }) => void) => ((hint = cb), () => {}),
      ...o.api,
    }));
    resetStore();
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    await h.flush();
    return h;
  }
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const rowIds = () => qa("[data-message-id]").map((e) => e.getAttribute("data-message-id"));
  const chipsEl = () => qa('[data-testid="topic-chip"]');
  const typeInto = (el: HTMLTextAreaElement, value: string) => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const update = async (cards: LiveCard[]) => {
    cardsNow = cards;
    rev++;
    await act(async () => hint!({ sessionIds: [SID] }));
    await h!.flush();
  };

  describe("one copy of a card", () => {
    it("is drawn once, at the message that is the card's current anchor; an older anchor's message is not a row", async () => {
      await open({ messages: [...chat(), cardMsg("m_old", "c1", T0 - 5 * MIN), cardMsg("m_new", "c1", T0 - 1 * MIN)], cards: [card("c1", { topicId: "R", messageId: "m_new" })] });
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      expect(q('[data-message-id="m_new"] [data-testid="live-card"]')).not.toBeNull();
      expect(rowIds()).not.toContain("m_old");
      expect(rowIds().at(-1)).toBe("m_new"); // at the end of the chat
    });

    it("a no-news check-in changes only the time, in the same element, and adds no row", async () => {
      await open({ messages: [...chat(), cardMsg("m1", "c1", T0 - MIN)], cards: [card("c1", { messageId: "m1", checkedAt: T0 - 5 * MIN, nextAt: T0 + 25 * MIN })] });
      const el = q('[data-testid="live-card"]');
      const rows = rowIds();
      const before = q('[data-testid="live-card-times"]')!.textContent;
      await update([card("c1", { messageId: "m1", checkedAt: T0, nextAt: T0 + 30 * MIN })]);
      expect(q('[data-testid="live-card"]')).toBe(el);
      expect(q('[data-testid="live-card-times"]')!.textContent).not.toBe(before);
      expect(q('[data-testid="live-card-status"]')!.textContent).toBe("Waiting for Apple’s review");
      expect(rowIds()).toEqual(rows);
      expect(q('[data-testid="live-card-announcer"]')!.textContent).toBe(""); // nothing said for a check-in with no news
    });

    it("news moves the card to the end (a new anchor): still one copy, one announcement", async () => {
      await open({ messages: [...chat(), cardMsg("m1", "c1", T0 - 8 * MIN), assistant("a9", "u2", T0 - 4 * MIN), cardMsg("m2", "c1", T0 - MIN)], cards: [card("c1", { messageId: "m1", topicId: "R" })] });
      expect(q('[data-message-id="m1"] [data-testid="live-card"]')).not.toBeNull();
      expect(rowIds()).not.toContain("m2"); // m2 is not the anchor yet: no card, and no empty row
      await update([card("c1", { messageId: "m2", topicId: "R", status: "In review: Apple started reviewing 2.4" })]);
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      expect(q('[data-message-id="m2"] [data-testid="live-card"]')).not.toBeNull();
      expect(rowIds()).not.toContain("m1");
      expect(q('[data-testid="live-card-announcer"]')!.textContent).toBe("App Store review of 2.4: In review: Apple started reviewing 2.4");
    });

    it("an ended card shows its final status and no next time", async () => {
      await open({ messages: [...chat(), cardMsg("m1", "c1", T0 - MIN)], cards: [card("c1", { messageId: "m1", status: "Approved: 2.4 is live", nextAt: null, endedAt: T0 - MIN })] });
      expect(q('[data-testid="live-card-status"]')!.textContent).toBe("Approved: 2.4 is live");
      expect(q('[data-testid="live-card-times"]')!.textContent).toMatch(/^Check-ins stopped · last checked /);
    });

    it("{supported:false} (an older box, or a session it can't place): no card and no row for the card's message", async () => {
      await open({ messages: [...chat(), cardMsg("m1", "c1", T0 - MIN), noteMsg("n1", null)], cards: "unsupported" });
      expect(qa('[data-testid="live-card"]')).toHaveLength(0);
      expect(rowIds()).not.toContain("m1");
      expect(rowIds()).toContain("n1"); // a note is text: it needs no answer from the box
      expect(q('[data-testid="live-card-announcer"]')).toBeNull();
    });

    it("the card's fold is the only control it adds", async () => {
      await open({
        messages: [...chat(), cardMsg("m1", "c1", T0 - MIN)],
        cards: [card("c1", { messageId: "m1", history: [{ from: T0 - 3 * MIN * 60, to: T0 - 40 * MIN, status: "No change" }] })],
      });
      const c = q('[data-testid="live-card"]')!;
      expect(c.querySelectorAll("button, a, input, select, textarea, [role='button']")).toHaveLength(0);
      expect([...c.querySelectorAll("summary")].map((s) => s.textContent)).toEqual(["Earlier check-ins · 1"]);
    });
  });

  describe("a topic in focus", () => {
    const running = card("c1", { topicId: "R", messageId: "m2" });
    const msgs = () => [...chat(), cardMsg("m1", "c1", T0 - 8 * MIN), cardMsg("m2", "c1", T0 - MIN)];
    const focus = async (id: string) => {
      await act(async () => chipsEl().find((c) => c.getAttribute("data-topic-id") === id)!.click());
      await h!.flush();
    };

    it("its running card is pinned under the focus line, once, and its anchor message is not also a row", async () => {
      await open({ messages: msgs(), cards: [running] });
      expect(qa('[data-testid="live-card"]')).toHaveLength(1); // the whole chat: at its anchor
      await focus("R");
      const header = q('[data-testid="topic-focus-header"]')!;
      expect(header.querySelectorAll('[data-testid="live-card"]')).toHaveLength(1);
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      expect(rowIds()).toEqual(["u1", "a1"]);
      // under the focus line
      const line = header.querySelector('[data-testid="topic-focus-line"]')!;
      expect(line.compareDocumentPosition(header.querySelector('[data-testid="live-card"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("leaving the focus puts the card back at its anchor", async () => {
      await open({ messages: msgs(), cards: [running] });
      await focus("R");
      await focus("R");
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      expect(q('[data-message-id="m2"] [data-testid="live-card"]')).not.toBeNull();
    });

    it("another topic's focus shows no card of this one", async () => {
      await open({ messages: msgs(), cards: [running] });
      await focus("M");
      expect(qa('[data-testid="live-card"]')).toHaveLength(0);
    });

    it("an ended card of the topic keeps its place in the list, and is not pinned", async () => {
      await open({ messages: msgs(), cards: [{ ...running, endedAt: T0 - MIN, nextAt: null }] });
      await focus("R");
      expect(q('[data-testid="topic-focus-header"] [data-testid="live-card"]')).toBeNull();
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      expect(rowIds()).toEqual(["u1", "a1", "m2"]);
    });

    it("a card of no topic is in the whole chat only", async () => {
      await open({ messages: msgs(), cards: [{ ...running, topicId: null }] });
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      await focus("R");
      expect(qa('[data-testid="live-card"]')).toHaveLength(0);
    });

    it("a topic's focus where the card is the only thing: the header still draws it", async () => {
      await open({ messages: [cardMsg("m2", "c1", T0)], cards: [running], memberOver: { messages: {}, cards: {} } });
      await focus("R");
      expect(q('[data-testid="topic-focus-header"] [data-testid="live-card"]')).not.toBeNull();
    });
  });

  describe("Manta's notes and the one-line origin notes", () => {
    it("a note is Manta's own text with its source in small text; it is not a founder bubble and has no control", async () => {
      await open({ messages: [...chat(), noteMsg("n1", "R", "Apple asked for a **new screenshot**.", "Scheduled check-in", T0 - MIN)] });
      const note = q('[data-message-id="n1"] [data-testid="topic-note"]')!;
      expect(note.textContent).toContain("Apple asked for a new screenshot.");
      expect(note.querySelector("strong")).not.toBeNull();
      expect(q('[data-testid="topic-note-source"]')!.textContent).toBe("From the scheduled check-in");
      expect(q('[data-message-id="n1"] [data-motion], [data-message-id="n1"] .bg-fill')).toBeNull();
      expect(note.querySelectorAll("button, a, input")).toHaveLength(0);
    });

    it("a note belongs to its topic: in that topic's focus and not in another's; a note of no topic is in neither", async () => {
      await open({ messages: [...chat(), noteMsg("n1", "R"), noteMsg("n2", null, "General note")] });
      await act(async () => chipsEl().find((c) => c.getAttribute("data-topic-id") === "R")!.click());
      await h!.flush();
      expect(rowIds()).toEqual(["u1", "a1", "n1"]);
      await act(async () => chipsEl().find((c) => c.getAttribute("data-topic-id") === "R")!.click());
      await act(async () => chipsEl().find((c) => c.getAttribute("data-topic-id") === "M")!.click());
      await h!.flush();
      expect(rowIds()).toEqual(["u2", "a2"]);
    });

    it("a message a background source sent is one line in its topic, not a founder bubble; its text is not shown", async () => {
      await open({
        messages: [...chat(), originUser("ub", "Check the App Store review of 2.4 and tell me if anything changed.", { kind: "background-ask", label: "Background check" }, T0 - 2 * MIN)],
        memberOver: { messages: { u1: "R", u2: "M", ub: "R" } },
      });
      const row = q('[data-message-id="ub"]')!;
      expect(row.querySelector('[data-testid="origin-note"]')!.textContent).toBe("Manta was asked to check this with you · from a background check");
      expect(row.textContent).not.toContain("Check the App Store review");
      expect(row.querySelector(".bg-fill")).toBeNull();
      await act(async () => chipsEl().find((c) => c.getAttribute("data-topic-id") === "R")!.click());
      await h!.flush();
      expect(rowIds()).toEqual(["u1", "a1", "ub"]);
    });

    it("an ordinary user message is still a bubble", async () => {
      await open();
      expect(q('[data-message-id="u1"] [data-testid="origin-note"]')).toBeNull();
      expect(q('[data-message-id="u1"]')!.textContent).toContain("submit 2.4 and keep an eye on the review");
    });
  });

  describe("render counts", () => {
    it("typing with live cards and notes on screen re-renders no transcript row", async () => {
      const many = Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? user(`x${i}`, `question ${i}`, T0 - 400 * MIN + i) : assistant(`y${i}`, `x${i - 1}`, T0 - 400 * MIN + i)));
      await open({
        messages: [...many, cardMsg("m1", "c1", T0 - 2 * MIN), noteMsg("n1", "R", "A note", "Scheduled check-in", T0 - MIN)],
        cards: [card("c1", { topicId: "R", messageId: "m1", history: [{ from: T0 - 99 * MIN, to: T0 - 50 * MIN, status: "No change" }] })],
        memberOver: { messages: {}, cards: {} },
      });
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      const before = rowRenders.n;
      expect(before).toBeGreaterThan(0);
      const ta = q("textarea") as HTMLTextAreaElement;
      for (const text of ["h", "he", "hel", "hell", "hello"]) await act(async () => typeInto(ta, text));
      expect(rowRenders.n).toBe(before);
    });

    it("a card update re-renders the card's own row at most, never the rest of the chat", async () => {
      const many = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? user(`x${i}`, `question ${i}`, T0 - 400 * MIN + i) : assistant(`y${i}`, `x${i - 1}`, T0 - 400 * MIN + i)));
      await open({ messages: [...many, cardMsg("m1", "c1", T0 - 2 * MIN)], cards: [card("c1", { messageId: "m1" })], memberOver: { messages: {}, cards: {} } });
      const before = rowRenders.n;
      await update([card("c1", { messageId: "m1", checkedAt: T0, nextAt: T0 + 30 * MIN })]);
      expect(rowRenders.n).toBe(before);
    });
  });
});
