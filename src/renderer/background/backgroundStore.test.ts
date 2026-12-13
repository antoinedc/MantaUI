// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { installMockApi, resetStore, type MockEventBus } from "../testHarness";
import { getBackgroundEntry, loadOlder, readBackground, readBackgroundDetail, resetBackgroundStore, watchBackground } from "./backgroundStore";
import { UNAVAILABLE_SENTENCE, UNREACHABLE_SENTENCE } from "./model";
import { cancelledCheck, failedDelivery, page, postedCheck, receipt } from "./fixtures";

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); });
type Hint = (p: { sessionId: string | null }) => void;
type Ask = { sessionId: string | null; before?: string };

describe("backgroundStore: reads, hints, reconnects, paging, stale answers, failures", () => {
  let bus: MockEventBus;
  let hint: Hint | null = null;
  let asked: Ask[] = [];
  beforeEach(() => {
    resetBackgroundStore();
    hint = null;
    asked = [];
  });
  afterEach(() => resetBackgroundStore());

  function boot(list: (i: Ask) => Promise<unknown>, over: Record<string, unknown> = {}) {
    const mock = installMockApi({
      backgroundList: (i: Ask) => {
        asked.push(i);
        return list(i);
      },
      onBackgroundChanged: (cb: Hint) => {
        hint = cb;
        return () => {};
      },
      ...over,
    });
    bus = mock.bus;
    resetStore();
  }
  const deferred = () => {
    const pending: Array<(v: unknown) => void> = [];
    return { pending, list: () => new Promise((r) => pending.push(r)) };
  };

  it("reads the newest page of a chat on open, and says nothing was ever asked of any other scope", async () => {
    boot(() => Promise.resolve(page([cancelledCheck("c1")], { next: "cur1", failed: 0 })));
    const stop = watchBackground("ses_a");
    await flush();
    expect(asked).toEqual([{ sessionId: "ses_a" }]);
    const e = getBackgroundEntry("ses_a");
    expect(e).toMatchObject({ loaded: true, hidden: false, error: null, next: "cur1", failed: 0 });
    expect(e.items.map((r) => r.id)).toEqual(["c1"]);
    expect(getBackgroundEntry("ses_b").loaded).toBe(false);
    stop();
  });

  it("the orphan scope is asked with a null session and kept apart from every chat", async () => {
    boot((i) => Promise.resolve(page(i.sessionId === null ? [failedDelivery("f1")] : [postedCheck("p1", "m1")])));
    const stopOrphan = watchBackground(null);
    const stopChat = watchBackground("ses_a");
    await flush();
    expect(getBackgroundEntry(null).items.map((r) => r.id)).toEqual(["f1"]);
    expect(getBackgroundEntry("ses_a").items.map((r) => r.id)).toEqual(["p1"]);
    stopOrphan();
    stopChat();
  });

  it("re-reads on a hint that names the scope, and only then; a null hint is the orphan scope", async () => {
    boot(() => Promise.resolve(page([])));
    const stop = watchBackground("ses_a");
    const stopOrphan = watchBackground(null);
    await flush();
    expect(asked).toHaveLength(2);
    act(() => hint!({ sessionId: "ses_other" }));
    await flush();
    expect(asked).toHaveLength(2);
    act(() => hint!({ sessionId: "ses_a" }));
    await flush();
    expect(asked.filter((a) => a.sessionId === "ses_a")).toHaveLength(2);
    act(() => hint!({ sessionId: null }));
    await flush();
    expect(asked.filter((a) => a.sessionId === null)).toHaveLength(2);
    stop();
    stopOrphan();
  });

  it("re-reads on a reconnect and on window focus", async () => {
    boot(() => Promise.resolve(page([])));
    const stop = watchBackground("ses_a");
    await flush();
    act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
    await flush();
    expect(asked).toHaveLength(2);
    act(() => void window.dispatchEvent(new Event("focus")));
    await flush();
    expect(asked).toHaveLength(3);
    stop();
  });

  it("stops listening when the last watcher leaves", async () => {
    boot(() => Promise.resolve(page([])));
    const stop = watchBackground("ses_a");
    await flush();
    stop();
    act(() => void window.dispatchEvent(new Event("focus")));
    act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
    await flush();
    expect(asked).toHaveLength(1);
  });

  it("an answer asked before the latest reconnect is dropped (a late reply from a dead connection)", async () => {
    const d = deferred();
    boot(d.list);
    const stop = watchBackground("ses_a");
    await flush();
    act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} })); // the first read is still out: the resync is remembered
    await act(async () => d.pending[0](page([postedCheck("OLD", "m_old")])));
    await flush();
    expect(getBackgroundEntry("ses_a").loaded).toBe(false); // the old reply was NOT applied
    expect(d.pending).toHaveLength(2);
    await act(async () => d.pending[1](page([postedCheck("NEW", "m_new")])));
    await flush();
    expect(getBackgroundEntry("ses_a").items.map((r) => r.id)).toEqual(["NEW"]);
    stop();
  });

  it("a hint during a read is answered after it, not doubled", async () => {
    const d = deferred();
    boot(d.list);
    const stop = watchBackground("ses_a");
    await flush();
    act(() => hint!({ sessionId: "ses_a" }));
    act(() => hint!({ sessionId: "ses_a" }));
    expect(d.pending).toHaveLength(1);
    await act(async () => d.pending[0](page([])));
    await flush();
    expect(d.pending).toHaveLength(2);
    await act(async () => d.pending[1](page([])));
    await flush();
    expect(d.pending).toHaveLength(2);
    stop();
  });

  it("a switched session's late answer lands in its own scope, never in the one on screen", async () => {
    const d = deferred();
    boot(d.list);
    const stopA = watchBackground("ses_a");
    await flush();
    stopA(); // the person switched away; ses_a's read is still out
    const stopB = watchBackground("ses_b");
    await flush();
    await act(async () => d.pending[0](page([postedCheck("A1", "m_a")])));
    await act(async () => d.pending[1](page([postedCheck("B1", "m_b")])));
    await flush();
    expect(getBackgroundEntry("ses_b").items.map((r) => r.id)).toEqual(["B1"]);
    expect(getBackgroundEntry("ses_a").items.map((r) => r.id)).toEqual(["A1"]);
    stopB();
  });

  describe("paging", () => {
    const pages: Record<string, ReturnType<typeof page>> = {
      "": page([receipt("5"), receipt("4")], { next: "c2", failed: 1 }),
      c2: page([receipt("3"), receipt("2")], { next: "c3", failed: 1 }),
      c3: page([receipt("1")], { next: null, failed: 1 }),
    };
    const serve = (i: Ask) => Promise.resolve(pages[i.before ?? ""]);

    it("reads older pages on demand, one at a time, until the oldest", async () => {
      boot(serve);
      const stop = watchBackground("ses_a");
      await flush();
      await loadOlder("ses_a");
      await loadOlder("ses_a");
      expect(getBackgroundEntry("ses_a").items.map((r) => r.id)).toEqual(["5", "4", "3", "2", "1"]);
      expect(getBackgroundEntry("ses_a").next).toBeNull();
      await loadOlder("ses_a"); // nothing older: no request
      expect(asked.map((a) => a.before)).toEqual([undefined, "c2", "c3"]);
      stop();
    });

    it("never asks for two older pages at once", async () => {
      const d = deferred();
      let first = true;
      boot(() => {
        if (!first) return d.list();
        first = false;
        return Promise.resolve(pages[""]);
      });
      const stop = watchBackground("ses_a");
      await flush();
      void loadOlder("ses_a");
      void loadOlder("ses_a");
      await flush();
      expect(asked.filter((a) => a.before === "c2")).toHaveLength(1);
      expect(getBackgroundEntry("ses_a").loadingMore).toBe(true);
      await act(async () => d.pending[0](pages.c2));
      expect(getBackgroundEntry("ses_a").loadingMore).toBe(false);
      stop();
    });

    it("a refresh re-reads as many pages as are loaded, so the list is one snapshot", async () => {
      boot(serve);
      const stop = watchBackground("ses_a");
      await flush();
      await loadOlder("ses_a");
      asked.length = 0;
      act(() => hint!({ sessionId: "ses_a" }));
      await flush();
      expect(asked.map((a) => a.before)).toEqual([undefined, "c2"]);
      expect(getBackgroundEntry("ses_a").items.map((r) => r.id)).toEqual(["5", "4", "3", "2"]);
      stop();
    });

    it("a refresh never asks for a cursor twice: a box that loops back ends the list there and says so", async () => {
      // head → c1 → c2 → c1 → …
      const loop = (i: Ask) => Promise.resolve(page([receipt(`r_${i.before ?? "head"}`)], { next: i.before === undefined || i.before === "c2" ? "c1" : "c2" }));
      boot(loop);
      const stop = watchBackground("ses_a");
      await flush();
      await loadOlder("ses_a");
      await loadOlder("ses_a");
      asked.length = 0;
      act(() => hint!({ sessionId: "ses_a" })); // re-reads the three loaded pages
      await flush();
      expect(asked.map((a) => a.before)).toEqual([undefined, "c1", "c2"]);
      expect(getBackgroundEntry("ses_a")).toMatchObject({ next: null, cut: true });
      stop();
    });

    it("an older page that was asked for before a refresh is dropped, not glued onto the new head", async () => {
      const olderOut = deferred();
      let n = 0;
      boot((i) => {
        n++;
        if (i.before === "c2") return olderOut.list();
        return Promise.resolve(n === 1 ? pages[""] : page([receipt("6"), receipt("5")], { next: "c2", failed: 1 }));
      });
      const stop = watchBackground("ses_a");
      await flush();
      void loadOlder("ses_a");
      await flush();
      // while the older page is out, a hint refreshes the head, then the old page's answer arrives
      act(() => hint!({ sessionId: "ses_a" }));
      await flush();
      await act(async () => olderOut.pending[0](pages.c2));
      await flush();
      const e = getBackgroundEntry("ses_a");
      expect(e.items.map((r) => r.id)).toEqual(["6", "5"]);
      expect(e.next).toBe("c2");
      expect(e.loadingMore).toBe(false);
      stop();
    });

    it("an id on two pages is kept once", async () => {
      boot((i) => Promise.resolve(i.before ? page([receipt("4"), receipt("3")], { next: null }) : page([receipt("5"), receipt("4")], { next: "c2" })));
      const stop = watchBackground("ses_a");
      await flush();
      await loadOlder("ses_a");
      expect(getBackgroundEntry("ses_a").items.map((r) => r.id)).toEqual(["5", "4", "3"]);
      stop();
    });

    it("a failed older page keeps the rows, says so, and can be asked again", async () => {
      let fail = true;
      boot((i) => (i.before ? (fail ? Promise.reject(new Error("net")) : Promise.resolve(page([receipt("1")]))) : Promise.resolve(page([receipt("2")], { next: "c2" }))));
      const stop = watchBackground("ses_a");
      await flush();
      await loadOlder("ses_a");
      let e = getBackgroundEntry("ses_a");
      expect(e.items.map((r) => r.id)).toEqual(["2"]);
      expect(e.moreError).toBe(UNREACHABLE_SENTENCE);
      expect(e.loadingMore).toBe(false);
      fail = false;
      await loadOlder("ses_a");
      e = getBackgroundEntry("ses_a");
      expect(e.items.map((r) => r.id)).toEqual(["2", "1"]);
      expect(e.moreError).toBeNull();
      stop();
    });
  });

  describe("failures and old boxes", () => {
    it("a box without the channel, and a session it does not know, are 'nothing here', not an error", async () => {
      boot(() => Promise.resolve({ ok: false, code: "UNSUPPORTED" }));
      await readBackground("ses_old");
      expect(getBackgroundEntry("ses_old")).toMatchObject({ hidden: true, error: null, items: [] });
      boot(() => Promise.resolve({ ok: false, code: "NOT_FOUND" }));
      await readBackground("ses_unknown");
      expect(getBackgroundEntry("ses_unknown")).toMatchObject({ hidden: true, error: null });
      installMockApi({}, { absent: ["backgroundList"] });
      await readBackground("ses_preload");
      expect(getBackgroundEntry("ses_preload").hidden).toBe(true);
    });

    it("a transient failure keeps the last good rows and says the activity is unavailable; the next good read clears it", async () => {
      let mode: "ok" | "throw" | "unavailable" | "invalid" | "junk" = "ok";
      boot(() => {
        if (mode === "throw") return Promise.reject(new Error("socket hang up"));
        if (mode === "unavailable") return Promise.resolve({ ok: false, code: "UNAVAILABLE" });
        if (mode === "invalid") return Promise.resolve({ ok: false, code: "INVALID" });
        if (mode === "junk") return Promise.resolve("<html>bad gateway</html>");
        return Promise.resolve(page([cancelledCheck("c1")]));
      });
      await readBackground("ses_a");
      mode = "throw";
      await readBackground("ses_a");
      expect(getBackgroundEntry("ses_a").error).toBe(UNREACHABLE_SENTENCE);
      expect(getBackgroundEntry("ses_a").items.map((r) => r.id)).toEqual(["c1"]);
      mode = "unavailable";
      await readBackground("ses_a");
      expect(getBackgroundEntry("ses_a").error).toBe(UNAVAILABLE_SENTENCE);
      mode = "invalid";
      await readBackground("ses_a");
      expect(getBackgroundEntry("ses_a").error).toMatch(/couldn't be read/);
      mode = "junk";
      await readBackground("ses_a");
      expect(getBackgroundEntry("ses_a").error).toBe(UNAVAILABLE_SENTENCE);
      mode = "ok";
      await readBackground("ses_a");
      expect(getBackgroundEntry("ses_a")).toMatchObject({ error: null, loaded: true });
    });

    it("a first read that fails is an error on the entry, not 'nothing here'", async () => {
      boot(() => Promise.reject(new Error("down")));
      await readBackground("ses_a");
      expect(getBackgroundEntry("ses_a")).toMatchObject({ loaded: false, hidden: false, error: UNREACHABLE_SENTENCE, items: [] });
    });

    it("a session the box stops knowing clears what was held", async () => {
      let known = true;
      boot(() => Promise.resolve(known ? page([cancelledCheck("c1")]) : { ok: false, code: "NOT_FOUND" }));
      await readBackground("ses_a");
      known = false;
      await readBackground("ses_a");
      expect(getBackgroundEntry("ses_a")).toMatchObject({ hidden: true, items: [] });
    });
  });

  describe("the original text of one receipt", () => {
    it("is read once and kept (it never changes)", async () => {
      let n = 0;
      boot(() => Promise.resolve(page([])), { backgroundDetail: () => (n++, Promise.resolve({ ok: true, text: "check the build" })) });
      expect(await readBackgroundDetail("ses_a", "rc_1")).toEqual({ ok: true, text: "check the build" });
      expect(await readBackgroundDetail("ses_a", "rc_1")).toEqual({ ok: true, text: "check the build" });
      expect(n).toBe(1);
      await readBackgroundDetail("ses_b", "rc_1"); // another scope's id is another receipt
      expect(n).toBe(2);
    });

    it("says why it could not be read, keeps nothing, and tries the box again next time", async () => {
      let mode: "throw" | "gone" | "junk" | "ok" = "throw";
      let n = 0;
      boot(() => Promise.resolve(page([])), {
        backgroundDetail: () => {
          n++;
          if (mode === "throw") return Promise.reject(new Error("down"));
          if (mode === "gone") return Promise.resolve({ ok: false, code: "NOT_FOUND" });
          if (mode === "junk") return Promise.resolve(undefined);
          return Promise.resolve({ ok: true, text: "t" });
        },
      });
      expect(await readBackgroundDetail("s", "x")).toMatchObject({ ok: false, message: expect.stringMatching(/try again/i) });
      mode = "gone";
      expect(await readBackgroundDetail("s", "x")).toMatchObject({ ok: false, message: expect.stringMatching(/no longer available/) });
      mode = "junk";
      expect(await readBackgroundDetail("s", "x")).toMatchObject({ ok: false });
      mode = "ok";
      expect(await readBackgroundDetail("s", "x")).toEqual({ ok: true, text: "t" });
      expect(n).toBe(4);
    });
  });
});
