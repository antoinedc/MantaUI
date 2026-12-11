import { describe, expect, it } from "vitest";
import {
  checkLine,
  currentCardFor,
  focusIncludesBackgroundMessage,
  hideStaleLiveCardMessages,
  indexCards,
  isPinnedCardMessage,
  noteSourceLine,
  originNoteText,
  pinnedCardsOf,
  rangeLabel,
  sourcePhrase,
  statusAnnouncement,
} from "./model";
import { card, cardMsg, noteMsg, T0 } from "./fixtures";
import { assistant, user } from "../topics/fixtures";

const MIN = 60_000;
const at = (h: number, m: number) => new Date(2026, 11, 10, h, m).getTime();
const NOW = at(15, 0);

describe("one copy of a card", () => {
  it("a card draws only at its current anchor message", () => {
    const cards = indexCards([card("c1", { messageId: "m_new" })]);
    expect(currentCardFor("c1", "m_new", cards)?.id).toBe("c1");
    expect(currentCardFor("c1", "m_old", cards)).toBeNull();
    expect(currentCardFor("unknown", "m_new", cards)).toBeNull();
  });

  it("the rows of an older anchor are not rows; the same array comes back when nothing is hidden", () => {
    const cards = indexCards([card("c1", { messageId: "m_new" })]);
    const list = [user("u1"), cardMsg("m_old", "c1"), assistant("a1", "u1"), cardMsg("m_new", "c1")];
    expect(hideStaleLiveCardMessages(list, cards).map((m) => m.info.id)).toEqual(["u1", "a1", "m_new"]);
    const clean = [user("u1"), assistant("a1", "u1"), cardMsg("m_new", "c1")];
    expect(hideStaleLiveCardMessages(clean, cards)).toBe(clean);
  });

  it("no cards at all (an older box, or none read yet) hides every card message and nothing else", () => {
    const list = [user("u1"), cardMsg("m1", "c1"), assistant("a1", "u1"), noteMsg("n1", null)];
    expect(hideStaleLiveCardMessages(list, indexCards([])).map((m) => m.info.id)).toEqual(["u1", "a1", "n1"]);
  });
});

describe("a card in a topic's focus", () => {
  const running = card("c1", { topicId: "T", messageId: "m_new" });
  const ended = card("c2", { topicId: "T", messageId: "m_end", endedAt: T0 });
  const other = card("c3", { topicId: "U", messageId: "m_other" });
  const cards = indexCards([running, ended, other]);

  it("a running card of the topic is pinned; an ended one, a card of another topic and one of no topic are not", () => {
    expect(pinnedCardsOf("T", cards).map((c) => c.id)).toEqual(["c1"]);
    expect(pinnedCardsOf("U", cards).map((c) => c.id)).toEqual(["c3"]);
    expect(pinnedCardsOf("none", cards)).toEqual([]);
  });

  it("the pinned card's message is not also a row; an ended card's message is one of the topic's messages", () => {
    expect(isPinnedCardMessage(cardMsg("m_new", "c1"), "T", cards)).toBe(true);
    expect(focusIncludesBackgroundMessage(cardMsg("m_new", "c1"), "T", cards)).toBe(false);
    expect(focusIncludesBackgroundMessage(cardMsg("m_end", "c2"), "T", cards)).toBe(true);
    expect(focusIncludesBackgroundMessage(cardMsg("m_other", "c3"), "T", cards)).toBe(false);
  });

  it("a stale anchor of the topic's ended card is not part of the focus either", () => {
    expect(focusIncludesBackgroundMessage(cardMsg("m_older", "c2"), "T", cards)).toBe(false);
  });

  it("a note belongs to its topic: in that topic's focus, not in another's, and a note of no topic in none", () => {
    expect(focusIncludesBackgroundMessage(noteMsg("n1", "T"), "T", cards)).toBe(true);
    expect(focusIncludesBackgroundMessage(noteMsg("n1", "T"), "U", cards)).toBe(false);
    expect(focusIncludesBackgroundMessage(noteMsg("n2", null), "T", cards)).toBe(false);
  });
});

describe("what is said aloud", () => {
  const was = card("c1", { status: "Waiting", checkedAt: T0 - 30 * MIN });
  it("a changed status is said once, with what is watched", () => {
    expect(statusAnnouncement(was, { ...was, status: "In review" })).toBe("App Store review of 2.4: In review");
    expect(statusAnnouncement(was, { ...was, status: "In review", needsYou: true })).toBe("App Store review of 2.4: In review. It needs you");
  });
  it("a check-in with no news (same status, new time), a first sight and an ending with the same status say nothing", () => {
    expect(statusAnnouncement(was, { ...was, checkedAt: T0, nextAt: T0 + 30 * MIN })).toBeNull();
    expect(statusAnnouncement(undefined, was)).toBeNull();
    expect(statusAnnouncement(was, { ...was, endedAt: T0, nextAt: null })).toBeNull();
  });
});

describe("words", () => {
  it("checked and next times: clock times today", () => {
    expect(checkLine({ checkedAt: at(14, 30), nextAt: at(15, 0), endedAt: null }, NOW)).toBe("checked 14:30 · next 15:00");
    expect(checkLine({ checkedAt: at(14, 30), nextAt: null, endedAt: null }, NOW)).toBe("checked 14:30");
  });
  it("an ended card has no next time", () => {
    expect(checkLine({ checkedAt: at(14, 30), nextAt: at(15, 0), endedAt: at(14, 31) }, NOW)).toBe("Check-ins stopped · last checked 14:30");
  });
  it("a moment on another day names the day", () => {
    const yesterday = new Date(2026, 11, 9, 9, 5).getTime();
    expect(checkLine({ checkedAt: yesterday, nextAt: null, endedAt: null }, NOW)).toBe("checked yesterday 09:05");
  });
  it("history ranges: a span, a single minute, and across days", () => {
    expect(rangeLabel({ from: at(14, 0), to: at(15, 30) }, NOW)).toBe("14:00–15:30");
    expect(rangeLabel({ from: at(14, 0), to: at(14, 0) }, NOW)).toBe("14:00");
    expect(rangeLabel({ from: new Date(2026, 11, 9, 22, 0).getTime(), to: at(1, 0) }, NOW)).toBe("yesterday 22:00 – 01:00");
    expect(rangeLabel({ from: new Date(2026, 11, 9, 8, 0).getTime(), to: new Date(2026, 11, 9, 9, 0).getTime() }, NOW)).toBe("yesterday 08:00–09:00");
  });
  it("where a background message came from, as a phrase for 'from …'", () => {
    expect(sourcePhrase({ kind: "schedule" })).toBe("the scheduled check-in");
    expect(sourcePhrase({ label: "Scheduled check-in" })).toBe("the scheduled check-in");
    expect(sourcePhrase({ label: "Webhook" })).toBe("a webhook");
    expect(sourcePhrase({ label: "Another session" })).toBe("another session");
    expect(sourcePhrase({ label: "Some new thing" })).toBe("some new thing");
    expect(sourcePhrase({ label: " " })).toBeNull();
    expect(noteSourceLine("Scheduled check-in")).toBe("From the scheduled check-in");
    expect(noteSourceLine("")).toBeNull();
  });
  it("the one line for a message a background source sent", () => {
    expect(originNoteText({ kind: "background-ask", label: "Background check" })).toBe("Manta was asked to check this with you · from a background check");
    expect(originNoteText({ kind: "schedule", label: "Scheduled check-in" })).toBe("Manta was asked to check this with you · from the scheduled check-in");
  });
});
