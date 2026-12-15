// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockApi, type MockApi } from "../testHarness";
import { SEEN_BATCH_MS, noteOutcomeVisible, reportLeft, resetSeenTracker, setSeenTarget } from "./seenTracker";
import { scrollSettled } from "./scrollSettled";

describe("seenTracker (topics:seen)", () => {
  let api: MockApi;
  beforeEach(() => {
    vi.useFakeTimers();
    ({ api } = installMockApi());
    resetSeenTracker();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetSeenTracker();
  });
  const target = { sessionId: "ses_chat", newestAt: () => 1234 };
  const seenCalls = () => (api.calls.topicsSeen ?? []).map((c) => c[0]);

  it("leaving reports the newest message time it showed", async () => {
    await reportLeft(target);
    expect(seenCalls()).toEqual([{ sessionId: "ses_chat", at: 1234 }]);
  });

  it("nothing shown and nothing seen: nothing to tell the box", async () => {
    await reportLeft({ sessionId: "s", newestAt: () => 0 });
    expect(seenCalls()).toEqual([]);
  });

  it("outcome cards seen are batched into one call every two seconds", async () => {
    setSeenTarget(target);
    noteOutcomeVisible("T1");
    noteOutcomeVisible("T2");
    noteOutcomeVisible("T1");
    expect(seenCalls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(SEEN_BATCH_MS);
    expect(seenCalls()).toEqual([{ sessionId: "ses_chat", at: 1234, outcomeTopicIds: ["T1", "T2"] }]);
    noteOutcomeVisible("T3");
    await vi.advanceTimersByTimeAsync(SEEN_BATCH_MS);
    expect(seenCalls()).toHaveLength(2);
    expect(seenCalls()[1]).toMatchObject({ outcomeTopicIds: ["T3"] });
  });

  it("leaving flushes the outcomes that were waiting, in the same call", async () => {
    setSeenTarget(target);
    noteOutcomeVisible("T1");
    await reportLeft(target);
    expect(seenCalls()).toEqual([{ sessionId: "ses_chat", at: 1234, outcomeTopicIds: ["T1"] }]);
    await vi.advanceTimersByTimeAsync(SEEN_BATCH_MS * 2);
    expect(seenCalls()).toHaveLength(1);
  });

  it("with no visible project chat an outcome is not reported", async () => {
    noteOutcomeVisible("T1");
    await vi.advanceTimersByTimeAsync(SEEN_BATCH_MS * 2);
    expect(seenCalls()).toEqual([]);
  });

  it("a failing call is not thrown into the page", async () => {
    ({ api } = installMockApi({ topicsSeen: () => Promise.reject(new Error("offline")) }));
    await expect(reportLeft(target)).resolves.toBeUndefined();
  });
});

describe("scrollSettled", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("resolves on scrollend, or by the fallback when none comes", async () => {
    const el = document.createElement("div");
    let done = false;
    void scrollSettled(el).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    el.dispatchEvent(new Event("scrollend"));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    let late = false;
    void scrollSettled(el, 50).then(() => (late = true));
    await vi.advanceTimersByTimeAsync(60);
    expect(late).toBe(true);
  });
  it("no element: resolved at once", async () => {
    await expect(scrollSettled(null)).resolves.toBeUndefined();
  });
});
