// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness, type MockEventBus } from "../testHarness";
import { findLiveCard, getLiveCardsEntry, readLiveCards, resetLiveCardsStore, useLiveCards, watchLiveCards } from "./liveCardsStore";
import { card, cardsAnswer } from "./fixtures";

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });

describe("liveCardsStore: reads, hints, resync, stale answers, fallback", () => {
  let bus: MockEventBus;
  let hintCb: ((p: { sessionIds: string[] }) => void) | null = null;
  beforeEach(() => {
    resetLiveCardsStore();
    hintCb = null;
  });
  afterEach(() => resetLiveCardsStore());

  function boot(over: Record<string, unknown> = {}) {
    const calls = { n: 0 };
    const mock = installMockApi({
      backgroundLiveCards: () => {
        calls.n++;
        return Promise.resolve(cardsAnswer([card("c1")], calls.n));
      },
      onBackgroundUpdated: (cb: (p: { sessionIds: string[] }) => void) => {
        hintCb = cb;
        return () => {};
      },
      ...over,
    });
    bus = mock.bus;
    resetStore();
    return calls;
  }

  it("reads the cards on open", async () => {
    boot();
    const stop = watchLiveCards("ses_chat");
    await flush();
    const e = getLiveCardsEntry("ses_chat");
    expect(e.answer?.supported && e.answer.cards.map((c) => c.id)).toEqual(["c1"]);
    expect(findLiveCard("c1")?.watched).toBe("App Store review of 2.4");
    stop();
  });

  it("re-reads on a hint that names this session, and only then", async () => {
    const calls = boot();
    const stop = watchLiveCards("ses_chat");
    await flush();
    expect(calls.n).toBe(1);
    act(() => hintCb!({ sessionIds: ["ses_other"] }));
    await flush();
    expect(calls.n).toBe(1);
    act(() => hintCb!({ sessionIds: ["ses_other", "ses_chat"] }));
    await flush();
    expect(calls.n).toBe(2);
    stop();
  });

  it("re-reads on every resync", async () => {
    const calls = boot();
    const stop = watchLiveCards("ses_chat");
    await flush();
    act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
    await flush();
    expect(calls.n).toBe(2);
    stop();
  });

  it("a hint for a session nobody watches reads nothing", async () => {
    const calls = boot();
    const stop = watchLiveCards("ses_chat");
    await flush();
    act(() => hintCb!({ sessionIds: ["ses_unwatched"] }));
    await flush();
    expect(calls.n).toBe(1);
    expect(getLiveCardsEntry("ses_unwatched").answer).toBeNull();
    stop();
  });

  it("a read in flight is not doubled: the hint is answered after it", async () => {
    const pending: Array<(v: unknown) => void> = [];
    boot({ backgroundLiveCards: () => new Promise((r) => pending.push(r)) });
    const stop = watchLiveCards("ses_chat");
    await flush();
    act(() => hintCb!({ sessionIds: ["ses_chat"] }));
    expect(pending).toHaveLength(1);
    await act(async () => pending[0](cardsAnswer([card("c1")], 1)));
    await flush();
    expect(pending).toHaveLength(2);
    stop();
  });

  it("an answer requested before the latest resync is dropped (a late reply from a dead connection)", async () => {
    const pending: Array<(v: unknown) => void> = [];
    boot({ backgroundLiveCards: () => new Promise((r) => pending.push(r)) });
    const stop = watchLiveCards("ses_chat");
    await flush();
    act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
    await act(async () => pending[0](cardsAnswer([card("OLD")], 1)));
    await flush();
    expect(getLiveCardsEntry("ses_chat").answer).toBeNull();
    await act(async () => pending[1](cardsAnswer([card("NEW")], 2)));
    await flush();
    const e = getLiveCardsEntry("ses_chat");
    expect(e.answer?.supported && e.answer.cards.map((c) => c.id)).toEqual(["NEW"]);
    stop();
  });

  it("an answer with an older revision than the one held is dropped", async () => {
    let rev = 5;
    boot({ backgroundLiveCards: () => Promise.resolve(cardsAnswer([card(`c${rev}`)], rev)) });
    await readLiveCards("ses_chat");
    rev = 3;
    await readLiveCards("ses_chat");
    expect(findLiveCard("c5")).not.toBeNull();
    expect(findLiveCard("c3")).toBeNull();
  });

  it("{supported:false}, no channel and no answer all read as no cards", async () => {
    boot({ backgroundLiveCards: () => Promise.resolve({ supported: false }) });
    await readLiveCards("ses_chat");
    expect(getLiveCardsEntry("ses_chat").answer).toEqual({ supported: false });
    expect(getLiveCardsEntry("ses_chat").byId.size).toBe(0);
    installMockApi({}, { absent: ["backgroundLiveCards"] });
    resetLiveCardsStore();
    await readLiveCards("ses_x");
    expect(getLiveCardsEntry("ses_x").answer).toEqual({ supported: false });
    boot({ backgroundLiveCards: () => Promise.resolve(null) });
    await readLiveCards("ses_y");
    expect(getLiveCardsEntry("ses_y").answer).toEqual({ supported: false });
  });

  it("a failed read keeps what is held and is not thrown", async () => {
    let fail = false;
    boot({ backgroundLiveCards: () => (fail ? Promise.reject(new Error("boom")) : Promise.resolve(cardsAnswer([card("c1")], 1))) });
    await readLiveCards("ses_chat");
    fail = true;
    await expect(readLiveCards("ses_chat")).resolves.toBeUndefined();
    expect(getLiveCardsEntry("ses_chat").byId.has("c1")).toBe(true);
  });

  describe("what a screen reader hears", () => {
    const answers = (list: Array<ReturnType<typeof card>[]>) => {
      let i = 0;
      boot({ backgroundLiveCards: () => Promise.resolve(cardsAnswer(list[Math.min(i, list.length - 1)], ++i)) });
    };
    it("the first read says nothing; a changed status says one thing; a check-in with no news says nothing", async () => {
      answers([[card("c1", { status: "Waiting" })], [card("c1", { status: "In review" })], [card("c1", { status: "In review", checkedAt: 99, nextAt: 199 })]]);
      await readLiveCards("s");
      expect(getLiveCardsEntry("s").announcement).toBeNull();
      await readLiveCards("s");
      const said = getLiveCardsEntry("s").announcement;
      expect(said).toEqual({ seq: 1, text: "App Store review of 2.4: In review" });
      await readLiveCards("s");
      expect(getLiveCardsEntry("s").announcement).toBe(said); // unchanged: nothing new to say
    });
    it("a card that first appears after the first read is not announced", async () => {
      answers([[card("c1")], [card("c1"), card("c2", { status: "Brand new" })]]);
      await readLiveCards("s");
      await readLiveCards("s");
      expect(getLiveCardsEntry("s").announcement).toBeNull();
    });
  });

  describe("useLiveCards", () => {
    let h: Harness | null = null;
    afterEach(() => {
      h?.unmount();
      h = null;
    });
    function Probe({ sessionId, enabled }: { sessionId: string; enabled?: boolean }) {
      const e = useLiveCards(sessionId, enabled);
      return <span data-testid="n">{e.byId.size}</span>;
    }
    it("watches while mounted and stops reading hints after unmount; disabled reads nothing", async () => {
      const calls = boot();
      h = mount(<Probe sessionId="ses_chat" />);
      await h.flush();
      expect(h.container.querySelector('[data-testid="n"]')!.textContent).toBe("1");
      h.unmount();
      h = null;
      act(() => hintCb!({ sessionIds: ["ses_chat"] }));
      await flush();
      expect(calls.n).toBe(1);
      h = mount(<Probe sessionId="ses_off" enabled={false} />);
      await h.flush();
      expect(calls.n).toBe(1);
      expect(h.container.querySelector('[data-testid="n"]')!.textContent).toBe("0");
    });
  });
});
