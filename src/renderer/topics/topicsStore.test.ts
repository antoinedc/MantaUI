// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { installMockApi, resetStore, type MockEventBus } from "../testHarness";
import { getTopicsEntry, loadOlder, lookupTopic, readTopics, registerTopicSelect, resetTopicsStore, selectTopic, setTopicFocus, watchTopics } from "./topicsStore";
import { membership, thread, topic } from "./fixtures";

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); });

describe("topicsStore: reads, hints, resync, stale answers, fallback", () => {
  let bus: MockEventBus;
  let hintCb: ((p: { sessionIds: string[] }) => void) | null = null;
  beforeEach(() => {
    resetTopicsStore();
    hintCb = null;
  });
  afterEach(() => resetTopicsStore());

  function boot(over: Record<string, unknown> = {}) {
    const calls = { thread: 0, membership: 0 };
    const mock = installMockApi({
      topicsThread: () => {
        calls.thread++;
        return Promise.resolve(thread([topic("A")], { revision: calls.thread }));
      },
      topicsMembership: () => {
        calls.membership++;
        return Promise.resolve(membership({ revision: calls.membership }));
      },
      onTopicsUpdated: (cb: (p: { sessionIds: string[] }) => void) => {
        hintCb = cb;
        return () => {};
      },
      ...over,
    });
    bus = mock.bus;
    resetStore();
    return calls;
  }

  it("reads the thread and the membership on open", async () => {
    boot();
    const stop = watchTopics("ses_chat");
    await flush();
    const e = getTopicsEntry("ses_chat");
    expect(e.thread?.supported && e.thread.topics.map((t) => t.id)).toEqual(["A"]);
    expect(e.membership?.supported).toBe(true);
    stop();
  });

  it("re-reads on a hint that names this session, and only then", async () => {
    const calls = boot();
    const stop = watchTopics("ses_chat");
    await flush();
    expect(calls.thread).toBe(1);
    act(() => hintCb!({ sessionIds: ["ses_other"] }));
    await flush();
    expect(calls.thread).toBe(1);
    act(() => hintCb!({ sessionIds: ["ses_other", "ses_chat"] }));
    await flush();
    expect(calls.thread).toBe(2);
    stop();
  });

  it("re-reads on every resync", async () => {
    const calls = boot();
    const stop = watchTopics("ses_chat");
    await flush();
    act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
    await flush();
    expect(calls.thread).toBe(2);
    stop();
  });

  it("a hint for a session nobody watches reads nothing", async () => {
    const calls = boot();
    const stop = watchTopics("ses_chat");
    await flush();
    act(() => hintCb!({ sessionIds: ["ses_unwatched"] }));
    await flush();
    expect(calls.thread).toBe(1);
    expect(getTopicsEntry("ses_unwatched").thread).toBeNull();
    stop();
  });

  it("an answer requested before the latest resync is dropped (a late reply from a dead connection)", async () => {
    const pending: Array<(v: unknown) => void> = [];
    boot({ topicsThread: () => new Promise((r) => pending.push(r)) });
    const stop = watchTopics("ses_chat");
    await flush();
    act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} })); // the first read is still in flight: the resync is remembered
    await act(async () => pending[0](thread([topic("OLD")], { revision: 1 })));
    await flush();
    // the old reply landed after the resync: it is NOT applied, while the re-read it caused is still out
    expect(getTopicsEntry("ses_chat").thread).toBeNull();
    expect(pending).toHaveLength(2);
    await act(async () => pending[1](thread([topic("NEW")], { revision: 2 })));
    await flush();
    const e = getTopicsEntry("ses_chat");
    expect(e.thread?.supported && e.thread.topics.map((t) => t.id)).toEqual(["NEW"]);
    stop();
  });

  it("a box without the channels, or one that can't place the session, reads as not supported (the chat draws as before)", async () => {
    boot({ topicsThread: () => Promise.resolve({ supported: false }), topicsMembership: () => Promise.resolve({ supported: false }) });
    await readTopics("ses_chat");
    expect(getTopicsEntry("ses_chat").thread).toEqual({ supported: false });
    boot({}, );
    // the API method itself missing (an unpaired preload subset)
    installMockApi({}, { absent: ["topicsThread", "topicsMembership"] });
    resetTopicsStore();
    await readTopics("ses_x");
    expect(getTopicsEntry("ses_x").thread).toEqual({ supported: false });
  });

  it("a failed read keeps what is held and is not thrown", async () => {
    let fail = false;
    boot({ topicsThread: () => (fail ? Promise.reject(new Error("boom")) : Promise.resolve(thread([topic("A")]))) });
    await readTopics("ses_chat");
    fail = true;
    await expect(readTopics("ses_chat")).resolves.toBeUndefined();
    expect(getTopicsEntry("ses_chat").thread?.supported).toBe(true);
  });

  it("a selected topic that leaves the thread clears the selection", async () => {
    let list = [topic("A"), topic("B")];
    let rev = 0;
    boot({ topicsThread: () => Promise.resolve(thread(list, { revision: ++rev })) });
    await readTopics("ses_chat");
    setTopicFocus("ses_chat", "B");
    list = [topic("A")];
    await readTopics("ses_chat");
    expect(getTopicsEntry("ses_chat").focus).toBeNull();
  });

  it("the focus is per session, in memory", async () => {
    boot();
    setTopicFocus("a", "T");
    expect(getTopicsEntry("a").focus).toBe("T");
    expect(getTopicsEntry("b").focus).toBeNull();
  });

  it("a focused Older topic is kept when the thread is read again; one that is nowhere is cleared", async () => {
    let rev = 0;
    boot({
      topicsThread: () => Promise.resolve(thread([topic("A")], { revision: ++rev, olderCount: 1 })),
      topicsList: () => Promise.resolve({ supported: true, topics: [topic("X", { older: true, status: "done" })] }),
    });
    await readTopics("ses_chat");
    await loadOlder("ses_chat");
    setTopicFocus("ses_chat", "X");
    await readTopics("ses_chat");
    expect(getTopicsEntry("ses_chat").focus).toBe("X");
  });

  it("selectTopic goes through the panel's registered select; with none mounted it sets the focus", () => {
    boot();
    selectTopic("s", "T");
    expect(getTopicsEntry("s").focus).toBe("T");
    const picked: Array<string | null> = [];
    const off = registerTopicSelect("s", (id) => picked.push(id));
    selectTopic("s", "U");
    expect(picked).toEqual(["U"]);
    expect(getTopicsEntry("s").focus).toBe("T"); // the registered function decides what happens
    off();
    selectTopic("s", "U");
    expect(getTopicsEntry("s").focus).toBe("U");
  });

  it("looks a topic up by id: found, still loading, or missing", async () => {
    boot();
    expect(lookupTopic("A").state).toBe("loading"); // nothing read yet
    await readTopics("ses_chat");
    expect(lookupTopic("A").state).toBe("found");
    expect(lookupTopic("ZZ").state).toBe("missing");
  });
});
