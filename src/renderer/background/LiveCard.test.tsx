// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { LiveCardAnnouncer, LiveCardAtPart, LiveCardView } from "./LiveCard";
import { readLiveCards, resetLiveCardsStore } from "./liveCardsStore";
import { card, cardsAnswer, T0 } from "./fixtures";
import type { LiveCard } from "../../shared/topicsWire";

const MIN = 60_000;
const at = (h: number, m: number) => new Date(2026, 11, 10, h, m).getTime();

describe("the live progress card", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    resetLiveCardsStore();
    resetStore();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(at(15, 0));
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetLiveCardsStore();
    vi.useRealTimers();
  });
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];

  describe("LiveCardView", () => {
    const base: LiveCard = card("c1", { topicId: "T", checkedAt: at(14, 30), nextAt: at(15, 30) });

    it("says what is watched, the latest status, and when it was checked and will be", () => {
      h = mount(<LiveCardView card={base} />);
      expect(q('[data-testid="live-card"]')!.getAttribute("aria-label")).toBe("Check-ins: App Store review of 2.4");
      expect(q(".lh")!.textContent).toContain("App Store review of 2.4");
      expect(q('[data-testid="live-card-status"]')!.textContent).toBe("Waiting for Apple’s review");
      expect(q('[data-testid="live-card-times"]')!.textContent).toBe("checked 14:30 · next 15:30");
      expect(q('[data-testid="session-dot"]')!.getAttribute("data-status")).toBe("run");
    });

    it("a check-in that needs the founder shows the red ? and says so to a screen reader", () => {
      h = mount(<LiveCardView card={{ ...base, needsYou: true }} />);
      expect(q('[data-testid="live-card"]')!.getAttribute("data-needs-you")).toBe("true");
      expect(q(".ls .q")!.textContent).toBe("?");
      expect(q(".ls .sr-only")!.textContent).toBe("Needs you: ");
      expect(q('[data-testid="session-dot"]')!.getAttribute("data-status")).toBe("att");
    });

    it("an ended card shows its final status and no next time", () => {
      h = mount(<LiveCardView card={{ ...base, status: "Approved: 2.4 is live", endedAt: at(14, 31), needsYou: true }} />);
      expect(q('[data-testid="live-card-status"]')!.textContent).toBe("Approved: 2.4 is live");
      expect(q('[data-testid="live-card-times"]')!.textContent).toBe("Check-ins stopped · last checked 14:30");
      expect(q('[data-testid="live-card"]')!.getAttribute("data-ended")).toBe("true");
      expect(q(".ls .q")).toBeNull(); // nothing is waiting on you once it ended
      expect(q('[data-testid="session-dot"]')!.getAttribute("data-status")).toBe("ok");
    });

    it("no history, no fold; with history the only control is the native fold, closed, listing each range", () => {
      h = mount(<LiveCardView card={base} />);
      expect(q('[data-testid="live-card-history"]')).toBeNull();
      h.rerender(
        <LiveCardView
          card={{ ...base, history: [{ from: at(14, 0), to: at(15, 30), status: "No change" }, { from: at(12, 0), to: at(12, 0), status: "Submitted" }] }}
        />,
      );
      const fold = q('[data-testid="live-card-history"]') as HTMLDetailsElement;
      expect(fold.tagName).toBe("DETAILS");
      expect(fold.open).toBe(false);
      expect(q('[data-testid="live-card-history-summary"]')!.textContent).toBe("Earlier check-ins · 2");
      expect(qa('[data-testid="live-card-history-row"]').map((r) => r.textContent)).toEqual(["14:00–15:30No change", "12:00Submitted"]);
      // the fold is the card's only control
      expect(qa("button, a, input, select, textarea, [role='button']")).toHaveLength(0);
      expect(qa("summary")).toHaveLength(1);
    });

    it("the clock labels re-read once a minute, not faster: after midnight 'checked 23:30' becomes 'checked yesterday 23:30'", () => {
      vi.setSystemTime(at(23, 59));
      h = mount(<LiveCardView card={{ ...base, checkedAt: at(23, 30), nextAt: null }} />);
      expect(q('[data-testid="live-card-times"]')!.textContent).toBe("checked 23:30");
      vi.setSystemTime(at(23, 59) + 2 * MIN); // it is now 00:01 the next day, but no minute tick has happened yet
      act(() => void vi.advanceTimersByTime(30_000));
      expect(q('[data-testid="live-card-times"]')!.textContent).toBe("checked 23:30");
      act(() => void vi.advanceTimersByTime(31_000));
      expect(q('[data-testid="live-card-times"]')!.textContent).toBe("checked yesterday 23:30");
    });
  });

  describe("LiveCardAtPart: one copy", () => {
    async function seed(cards: LiveCard[]) {
      installMockApi({ backgroundLiveCards: () => Promise.resolve(cardsAnswer(cards)) });
      resetStore();
      await readLiveCards("ses_chat");
    }
    it("draws at the card's current anchor and nowhere else", async () => {
      await seed([card("c1", { messageId: "m_new" })]);
      h = mount(
        <>
          <div id="old"><LiveCardAtPart part={{ cardId: "c1", messageID: "m_old" }} /></div>
          <div id="new"><LiveCardAtPart part={{ cardId: "c1", messageID: "m_new" }} /></div>
        </>,
      );
      expect(qa('[data-testid="live-card"]')).toHaveLength(1);
      expect(q("#new [data-testid='live-card']")).not.toBeNull();
      expect(q("#old")!.children).toHaveLength(0);
    });
    it("a card the box doesn't know (or no answer at all) draws nothing", async () => {
      await seed([card("c1")]);
      h = mount(<LiveCardAtPart part={{ cardId: "ghost", messageID: "m_ghost" }} />);
      expect(q('[data-testid="live-card"]')).toBeNull();
    });
    it("a check-in with no news changes only the time, in the same element", async () => {
      await seed([card("c1", { messageId: "m1", checkedAt: at(14, 30), nextAt: at(15, 0) })]);
      h = mount(<LiveCardAtPart part={{ cardId: "c1", messageID: "m1" }} />);
      const el = q('[data-testid="live-card"]');
      expect(q('[data-testid="live-card-times"]')!.textContent).toBe("checked 14:30 · next 15:00");
      installMockApi({ backgroundLiveCards: () => Promise.resolve(cardsAnswer([card("c1", { messageId: "m1", checkedAt: at(15, 0), nextAt: at(15, 30) })], 2)) });
      await act(async () => void (await readLiveCards("ses_chat")));
      expect(q('[data-testid="live-card"]')).toBe(el);
      expect(q('[data-testid="live-card-status"]')!.textContent).toBe("Waiting for Apple’s review");
      expect(q('[data-testid="live-card-times"]')!.textContent).toBe("checked 15:00 · next 15:30");
    });
  });

  describe("LiveCardAnnouncer: one polite announcement per status change", () => {
    const answerOf = (cards: LiveCard[], rev: number) => installMockApi({ backgroundLiveCards: () => Promise.resolve(cardsAnswer(cards, rev)) });
    const region = () => q('[data-testid="live-card-announcer"]')!;

    it("a chat with no card has no region at all (it draws what it always drew)", async () => {
      h = mount(<LiveCardAnnouncer sessionId="s" active />);
      expect(q('[data-testid="live-card-announcer"]')).toBeNull();
    });

    it("a chat with a card has one polite status region", async () => {
      answerOf([card("c1")], 1);
      await readLiveCards("s");
      h = mount(<LiveCardAnnouncer sessionId="s" active />);
      expect(region().getAttribute("role")).toBe("status");
      expect(region().getAttribute("aria-live")).toBe("polite");
      expect(region().textContent).toBe("");
    });

    it("a new status is said once; the same status again (a check-in with no news) is not", async () => {
      answerOf([card("c1", { status: "Waiting" })], 1);
      await readLiveCards("s");
      h = mount(<LiveCardAnnouncer sessionId="s" active />);
      expect(region().textContent).toBe(""); // what was already there is not said on open
      answerOf([card("c1", { status: "In review", messageId: "m2" })], 2); // news: the card also moved to a new message
      await act(async () => void (await readLiveCards("s")));
      expect(region().textContent).toBe("App Store review of 2.4: In review");
      let changes = 0;
      const mo = new MutationObserver(() => changes++);
      mo.observe(region(), { childList: true, characterData: true, subtree: true });
      answerOf([card("c1", { status: "In review", messageId: "m2", checkedAt: T0 + 1, nextAt: T0 + 2 })], 3); // no news
      await act(async () => void (await readLiveCards("s")));
      await Promise.resolve();
      expect(changes).toBe(0);
      expect(region().textContent).toBe("App Store review of 2.4: In review");
      mo.disconnect();
    });

    it("the sentence is cleared after a while so it can't be read later as if it were new", async () => {
      vi.useRealTimers();
      vi.useFakeTimers();
      answerOf([card("c1", { status: "Waiting" })], 1);
      await readLiveCards("s");
      h = mount(<LiveCardAnnouncer sessionId="s" active />);
      answerOf([card("c1", { status: "In review" })], 2);
      await act(async () => void (await readLiveCards("s")));
      expect(region().textContent).not.toBe("");
      act(() => void vi.advanceTimersByTime(11_000));
      expect(region().textContent).toBe("");
    });

    it("a chat that is not on screen says nothing, and what it missed is not said when it comes back", async () => {
      answerOf([card("c1", { status: "Waiting" })], 1);
      await readLiveCards("s");
      h = mount(<LiveCardAnnouncer sessionId="s" active={false} />);
      answerOf([card("c1", { status: "In review" })], 2);
      await act(async () => void (await readLiveCards("s")));
      expect(region().textContent).toBe("");
      h.rerender(<LiveCardAnnouncer sessionId="s" active />);
      expect(region().textContent).toBe("");
    });
  });
});
