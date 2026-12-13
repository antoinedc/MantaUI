import { describe, expect, it } from "vitest";
import { cancelledCheck, failedDelivery, foldedCheck, page, postedCheck, receipt, T0, waitingCheck } from "./fixtures";
import {
  MAPPING_SLACK_MS,
  headlineOf,
  inputsByMessageId,
  mergePages,
  outcomeWords,
  parseDetailAnswer,
  parseListAnswer,
  sameInputs,
  sourceWords,
  stabilizeInputs,
  summarize,
  wantsOlderForTranscript,
  hasActivity,
} from "./model";

describe("words", () => {
  it("says the spec's example: a scheduled check cancelled before it ran", () => {
    expect(headlineOf(cancelledCheck())).toBe("Scheduled check · Cancelled before it ran");
  });

  it("names every source, and an unknown one still gets a name", () => {
    const origins = ["schedule", "routine", "peer", "webhook", "plugin", "tracker", "job"] as const;
    expect(origins.map((origin) => sourceWords({ origin }))).toEqual([
      "Scheduled check",
      "Routine check",
      "Message from another chat",
      "Webhook",
      "Plugin task",
      "Tracker question",
      "Background task",
    ]);
    expect(sourceWords({ origin: "carrier-pigeon" as never })).toBe("Background input");
  });

  it("never says an input 'ran': delivered means it reached the chat", () => {
    expect(outcomeWords({ state: "posted", reason: null })).toBe("Delivered to the chat");
    expect(outcomeWords({ state: "folded", reason: "same-check" })).toBe("Merged into an identical check");
  });

  it("tells a failure apart by its reason, and a waiting input by what it waits for", () => {
    expect(outcomeWords({ state: "failed", reason: "target-gone" })).toBe("Not delivered · the chat is gone");
    expect(outcomeWords({ state: "failed", reason: "not-sent" })).toBe("Not delivered · it was never sent");
    expect(outcomeWords({ state: "failed", reason: "unconfirmed" })).toBe("Not delivered · couldn't confirm it arrived");
    expect(outcomeWords({ state: "waiting", reason: "busy" })).toBe("Waiting for the chat to be free");
    expect(outcomeWords({ state: "waiting", reason: "retry" })).toBe("Waiting to retry");
    expect(outcomeWords({ state: "sending", reason: null })).toBe("Being delivered");
    expect(outcomeWords({ state: "mystery" as never, reason: null })).toBe("Status unknown");
  });
});

describe("inputsByMessageId — only a confirmed input is identified", () => {
  it("maps a posted receipt to its message, with its folded repeats newest first", () => {
    const lead = postedCheck("r1", "m_check", { at: T0 });
    const f1 = foldedCheck("r2", lead, { at: T0 + 1000 });
    const f2 = foldedCheck("r3", lead, { at: T0 + 2000 });
    const map = inputsByMessageId([f2, f1, lead]);
    expect([...map.keys()]).toEqual(["m_check"]);
    expect(map.get("m_check")!.leader.id).toBe("r1");
    expect(map.get("m_check")!.folded.map((r) => r.id)).toEqual(["r3", "r2"]);
  });

  it("identifies nothing from a receipt that has no message, or is not posted: waiting, cancelled, failed", () => {
    const map = inputsByMessageId([waitingCheck("a"), cancelledCheck("b"), failedDelivery("c"), receipt("d", { state: "sending", messageId: "m_x" }), receipt("e", { state: "failed", messageId: "m_y" })]);
    expect(map.size).toBe(0);
  });

  it("a folded member alone (its leader not read yet) identifies nothing", () => {
    const lead = postedCheck("r1", "m_check");
    expect(inputsByMessageId([foldedCheck("r2", lead)]).size).toBe(0);
  });

  it("is the same map for the same receipts, and stabilizeInputs keeps the old objects", () => {
    const a = inputsByMessageId([postedCheck("r1", "m1"), postedCheck("r2", "m2")]);
    const b = inputsByMessageId([postedCheck("r1", "m1"), postedCheck("r2", "m2")]);
    expect(sameInputs(a, b)).toBe(true);
    expect(stabilizeInputs(a, b)).toBe(a);
    const c = inputsByMessageId([postedCheck("r1", "m1"), postedCheck("r2", "m2"), postedCheck("r3", "m3")]);
    const kept = stabilizeInputs(a, c);
    expect(kept).not.toBe(a);
    expect(kept.get("m1")).toBe(a.get("m1"));
    expect(kept.get("m3")).toBe(c.get("m3"));
    const changed = inputsByMessageId([postedCheck("r1", "m1"), foldedCheck("r9", postedCheck("r2", "m2")), postedCheck("r2", "m2")]);
    expect(stabilizeInputs(a, changed).get("m1")).toBe(a.get("m1"));
    expect(stabilizeInputs(a, changed).get("m2")).not.toBe(a.get("m2"));
  });
});

describe("summarize — what the chat and a focused topic show", () => {
  const items = [
    failedDelivery("f_a", { topicId: "A" }),
    postedCheck("p_a", "m1", { topicId: "A" }),
    cancelledCheck("c_none"), // unassigned
    failedDelivery("f_b", { topicId: "B" }),
    postedCheck("p_b", "m2", { topicId: "B" }),
  ];

  it("the whole chat lists everything, unassigned too, and counts every failure as here", () => {
    const s = summarize(items, 2, null);
    expect(s.visible.map((r) => r.id)).toEqual(["f_a", "p_a", "c_none", "f_b", "p_b"]);
    expect(s.failedHere).toBe(2);
    expect(s.failedElsewhere).toBe(0);
  });

  it("a focused topic lists only its own; failures elsewhere are counted, never listed", () => {
    const s = summarize(items, 2, "A");
    expect(s.visible.map((r) => r.id)).toEqual(["f_a", "p_a"]);
    expect(s.failedHere).toBe(1);
    expect(s.failedElsewhere).toBe(1);
    expect(hasActivity(s)).toBe(true);
  });

  it("a topic with nothing of its own still says a failure happened in another", () => {
    const s = summarize(items, 2, "Z");
    expect(s.visible).toEqual([]);
    expect(s.failedElsewhere).toBe(2);
    expect(hasActivity(s)).toBe(true);
  });

  it("says nothing when there is nothing", () => {
    expect(hasActivity(summarize([], 0, null))).toBe(false);
    expect(hasActivity(summarize([postedCheck("p", "m", { topicId: "B" })], 0, "A"))).toBe(false);
  });

  it("failures on pages not read yet have no topic known: a focused topic says the box's total, never 'elsewhere'", () => {
    const s = summarize([postedCheck("p", "m", { topicId: "A" })], 3, "A");
    expect(s).toMatchObject({ failedHere: 0, failedElsewhere: 0, failedAcrossTopics: 3 });
    expect(hasActivity(s)).toBe(true);
  });

  it("unseen failures keep the total neutral even when some loaded ones are known; once all are loaded they are attributed", () => {
    const some = [failedDelivery("f_b", { topicId: "B" }), failedDelivery("f_a", { topicId: "A" })];
    expect(summarize(some, 3, "A")).toMatchObject({ failedHere: 0, failedElsewhere: 0, failedAcrossTopics: 3 });
    expect(summarize(some, 2, "A")).toMatchObject({ failedHere: 1, failedElsewhere: 1, failedAcrossTopics: 0 });
  });

  it("the whole chat says the box's total even before every failed receipt is read", () => {
    expect(summarize([failedDelivery("f1")], 4, null)).toMatchObject({ failedHere: 4, failedElsewhere: 0, failedAcrossTopics: 0 });
  });
});

describe("wantsOlderForTranscript — read older pages only while they could name a loaded message", () => {
  const items = [postedCheck("r1", "m1", { at: T0 })];
  it("is yes while the oldest receipt is not older than the oldest loaded message (by the slack)", () => {
    expect(wantsOlderForTranscript(items, "cur", T0 - 1000)).toBe(true);
    expect(wantsOlderForTranscript(items, "cur", T0 + MAPPING_SLACK_MS)).toBe(true);
  });
  it("is no once the oldest receipt is far older than every loaded message", () => {
    expect(wantsOlderForTranscript(items, "cur", T0 + MAPPING_SLACK_MS + 1)).toBe(false);
  });
  it("is no with no older page, no loaded message, or nothing read", () => {
    expect(wantsOlderForTranscript(items, null, T0)).toBe(false);
    expect(wantsOlderForTranscript(items, "cur", null)).toBe(false);
    expect(wantsOlderForTranscript([], "cur", T0)).toBe(false);
  });
});

describe("reading the wire", () => {
  it("accepts a §4 answer, wire-exact", () => {
    const wire = { ok: true, items: [{ id: "rc_1", at: 1797000000000, origin: "schedule", topicId: null, project: null, messageId: null, state: "cancelled", reason: "schedule-cancelled", leaderId: null }], next: "c2", failed: 0 };
    expect(parseListAnswer(wire)).toEqual(wire);
    expect(parseListAnswer(page([]))).toEqual({ ok: true, items: [], next: null, failed: 0 });
  });

  it("accepts the three wire refusals", () => {
    for (const code of ["INVALID", "NOT_FOUND", "UNAVAILABLE"]) expect(parseListAnswer({ ok: false, code })).toEqual({ ok: false, code });
  });

  it("refuses anything that is not the §4 shape, so the caller says 'unavailable' instead of drawing half of it", () => {
    for (const bad of [undefined, null, "<html>", {}, { ok: true }, { ok: true, items: [], next: 3, failed: 0 }, { ok: true, items: [{ id: "x" }], next: null, failed: 0 }, { ok: true, items: [], next: null }, { ok: false }]) {
      expect(parseListAnswer(bad)).toBeNull();
    }
  });

  it("reads a detail answer", () => {
    expect(parseDetailAnswer({ ok: true, text: "check the build" })).toEqual({ ok: true, text: "check the build" });
    expect(parseDetailAnswer({ ok: false, code: "NOT_FOUND" })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(parseDetailAnswer({ ok: true })).toBeNull();
    expect(parseDetailAnswer(undefined)).toBeNull();
  });

  it("merges pages newest first, an id once, the first reading winning", () => {
    const a = receipt("1", { state: "waiting" });
    const a2 = receipt("1", { state: "posted" });
    expect(mergePages([a, receipt("2")], [a2, receipt("3")]).map((r) => `${r.id}:${r.state}`)).toEqual(["1:waiting", "2:posted", "3:posted"]);
  });
});
