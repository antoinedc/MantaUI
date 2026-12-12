import { describe, expect, it } from "vitest";
import { applyTopicFilter, cardAnchoredIn, extrasByMessage, focusedJobKeys, focusedMessageIds, foldedResultIds, jobInFocus, pendingJobKeysFor } from "./focus";
import { assistant, bgResult, membership, outcomeMsg, thread, topic, user, work } from "./fixtures";

describe("focus: what a selected topic shows", () => {
  const messages = [
    user("u1"), assistant("a1", "u1"),
    user("u2"), assistant("a2", "u2"),
    user("u3"), assistant("a3", "u3"),
    bgResult("r1", "job1"),
    outcomeMsg("o1", "T1"),
    outcomeMsg("o2", "T2"),
  ];
  const t1 = topic("T1", { work: [work("job1", { resultMessageId: "r1" })] });
  const m = membership({ messages: { u1: "T1", u3: "T1", u2: "T2" } });

  it("its user messages, the replies that answer them, its outcome and the results of its work — and nothing else", () => {
    expect([...focusedMessageIds("T1", messages, m, t1)].sort()).toEqual(["a1", "a3", "o1", "r1", "u1", "u3"]);
  });

  it("another topic's messages, plain-chat messages and another topic's outcome are not shown", () => {
    const ids = focusedMessageIds("T1", messages, m, t1);
    for (const id of ["u2", "a2", "o2"]) expect(ids.has(id)).toBe(false);
    const plain = [...messages, user("u9"), assistant("a9", "u9")];
    const ids2 = focusedMessageIds("T1", plain, m, t1);
    expect(ids2.has("u9") || ids2.has("a9")).toBe(false);
  });

  it("a message sent from here stays in that topic until the box has a row for it; once the box names another topic (or plain chat) it is gone", () => {
    const ms = [...messages, user("sent")];
    expect(focusedMessageIds("T1", ms, m, t1, new Set(["sent"])).has("sent")).toBe(true); // no explicit row yet
    const moved = membership({ messages: { u1: "T1", u3: "T1", u2: "T2", sent: "T2" } });
    expect(focusedMessageIds("T1", ms, moved, t1, new Set(["sent"])).has("sent")).toBe(false);
    expect(focusedMessageIds("T2", ms, moved, topic("T2"), new Set(["sent"])).has("sent")).toBe(true);
  });

  it("an assistant reply without parentID follows the last user message before it", () => {
    const ms = [user("u1"), assistant("a1"), user("u2"), assistant("a2")];
    expect([...focusedMessageIds("T1", ms, membership({ messages: { u2: "T1" } }), null)].sort()).toEqual(["a2", "u2"]);
  });

  it("a background result is never taken for the answer to the user message before it", () => {
    const ms = [user("u1"), bgResult("r9", "jobX")];
    expect([...focusedMessageIds("T1", ms, membership({ messages: { u1: "T1" } }), topic("T1"))]).toEqual(["u1"]);
  });

  it("a source session that is the topic: the whole session is shown", () => {
    const all = focusedMessageIds("T1", messages, membership({ sessionTopic: "T1" }), t1);
    expect(all.size).toBe(messages.length);
  });

  it("a message sent from this panel with the chip selected is in the topic at once", () => {
    const ms = [user("u1"), assistant("a1", "u1")];
    expect([...focusedMessageIds("T1", ms, membership(), t1, new Set(["u1"]))].sort()).toEqual(["a1", "u1"]);
  });

  it("filters the data: a focus keeps only those ids; whole chat leaves the list (same array) unless a result is folded into a card", () => {
    const list = messages;
    expect(applyTopicFilter(list, new Set(["u1", "a1"]), undefined).map((x) => x.info.id)).toEqual(["u1", "a1"]);
    expect(applyTopicFilter(list, null, undefined)).toBe(list);
    expect(applyTopicFilter(list, null, new Set())).toBe(list);
    expect(applyTopicFilter(list, null, new Set(["r1"])).map((x) => x.info.id)).not.toContain("r1");
    expect(applyTopicFilter(list, null, new Set(["not-there"]))).toBe(list);
  });
});

describe("results folded into a topic's card (whole chat)", () => {
  const t1 = topic("T1", { work: [work("job1", { resultMessageId: "r1" }), work("job2", { resultMessageId: "r2" })] });
  const th = thread([t1]);
  it("only where the card is on screen; a result with no card to hold it keeps its own card; a job with no topic keeps today's card", () => {
    const withCard = foldedResultIds(th, membership({ cards: { a1: "T1" } }), new Set(["a1", "r1", "r2", "rX"]));
    expect([...withCard].sort()).toEqual(["r1", "r2"]);
    expect(foldedResultIds(th, membership({ cards: { a1: "T1" } }), new Set(["r1"])).size).toBe(0); // anchor reply not loaded
    expect(foldedResultIds(th, membership(), new Set(["a1", "r1"])).size).toBe(0);
  });
});

describe("what hangs under a reply", () => {
  const th = thread([topic("T1"), topic("T2")]);
  it("the card, the promotion line and the suggestion, by reply id", () => {
    const e = extrasByMessage(
      th,
      membership({ cards: { a1: "T1" }, promotions: { a1: { topicId: "T1", movedCount: 2 } }, suggestions: { a2: { topicId: "T2", userMessageId: "u2" } } }),
    );
    expect(e.get("a1")).toEqual([
      { kind: "promotion", topicId: "T1", movedCount: 2 },
      { kind: "card", topicId: "T1" },
    ]);
    expect(e.get("a2")).toEqual([{ kind: "suggestion", topicId: "T2", userMessageId: "u2" }]);
  });
  it("a suggestion is gone once its message is in that topic; anything about an unknown topic is dropped", () => {
    const e = extrasByMessage(th, membership({ messages: { u2: "T2" }, suggestions: { a2: { topicId: "T2", userMessageId: "u2" } }, cards: { a3: "NOPE" } }));
    expect(e.size).toBe(0);
  });
  it("the focused card is drawn at the top only when no shown reply carries it", () => {
    const m = membership({ cards: { a1: "T1" } });
    expect(cardAnchoredIn("T1", m, new Set(["a1"]))).toBe(true);
    expect(cardAnchoredIn("T1", m, new Set(["u1"]))).toBe(false);
  });
});

describe("focus: which background jobs a selected topic shows", () => {
  const t1 = topic("T1", { work: [work("jobA", { sessionId: "ses_a" }), work("ses_b", { sessionId: null })] });
  it("the job ids and run sessions of the topic's work, and nothing of another topic's", () => {
    const keys = focusedJobKeys("T1", membership(), t1)!;
    expect(jobInFocus({ id: "jobA" }, keys)).toBe(true);
    expect(jobInFocus({ id: "jobX", childSessionID: "ses_a" }, keys)).toBe(true);
    expect(jobInFocus({ id: "jobX", childSessionID: "ses_b" }, keys)).toBe(true); // work keyed by its session
    expect(jobInFocus({ id: "jobB", childSessionID: "ses_other" }, keys)).toBe(false);
    expect(jobInFocus({ id: "jobZ" }, keys)).toBe(false); // in no topic
  });
  it("a topic the box does not list shows no job; a chat that is itself the topic filters nothing", () => {
    expect(focusedJobKeys("T1", membership(), null)!.size).toBe(0);
    expect(focusedJobKeys("T1", membership({ sessionTopic: "T1" }), t1)).toBeNull();
  });
  it("the jobs this panel just started under a topic, by that topic only", () => {
    const pending = [{ jobId: "jobN", topicId: "T1" }, { jobId: "jobM", topicId: "T2" }, { jobId: "jobO", topicId: null }, { topicId: "T1" }, { jobId: "jobP" }];
    expect([...pendingJobKeysFor(pending, "T1")]).toEqual(["jobN"]);
    expect([...pendingJobKeysFor(pending, "T2")]).toEqual(["jobM"]);
  });
});
