import { describe, expect, it } from "vitest";
import {
  MAX_CHIPS,
  acceptAnswer,
  activeTopics,
  chipSet,
  durationWords,
  movedMessage,
  outcomeMeta,
  selectableTopic,
  selectionStillValid,
  showAllTopicsButton,
  sortByStatus,
  topicSections,
  whenLabel,
  workStateWords,
  workingAgents,
} from "./model";
import { T0, thread, topic, work } from "./fixtures";

describe("chips: order, cap and +N", () => {
  it("waiting first, then in progress, then open; ties by updatedAt, newest first", () => {
    const ts = [
      topic("open1", { status: "open", updatedAt: 5 }),
      topic("run-old", { status: "inProgress", updatedAt: 1 }),
      topic("wait", { status: "waiting", updatedAt: 0 }),
      topic("run-new", { status: "inProgress", updatedAt: 9 }),
      topic("open2", { status: "open", updatedAt: 6 }),
    ];
    expect(sortByStatus(ts).map((t) => t.id)).toEqual(["wait", "run-new", "run-old", "open2", "open1"]);
  });

  it("shows at most four chips and counts the rest in +N; done topics have no chip", () => {
    const ts = [
      ...Array.from({ length: 6 }, (_, i) => topic(`a${i}`, { status: "inProgress", updatedAt: 100 - i })),
      topic("d", { status: "done", updatedAt: 1000 }),
    ];
    const { chips, overflow } = chipSet(thread(ts), null);
    expect(chips).toHaveLength(MAX_CHIPS);
    expect(chips.map((t) => t.id)).toEqual(["a0", "a1", "a2", "a3"]);
    expect(overflow).toBe(2);
    expect(activeTopics(thread(ts))).toHaveLength(6);
  });

  it("four or fewer active topics: no +N", () => {
    expect(chipSet(thread([topic("a"), topic("b")]), null)).toMatchObject({ overflow: 0 });
  });

  it("chips keep their order when one is selected", () => {
    const ts = [topic("w", { status: "waiting" }), topic("r", { status: "inProgress" }), topic("o", { status: "open" })];
    const before = chipSet(thread(ts), null).chips.map((t) => t.id);
    expect(chipSet(thread(ts), "o").chips.map((t) => t.id)).toEqual(before);
  });

  it("the selected topic always has its chip: it takes the last slot when it would not fit, and a finished one keeps its chip while selected", () => {
    const ts = Array.from({ length: 6 }, (_, i) => topic(`a${i}`, { status: "inProgress", updatedAt: 100 - i }));
    const sel = chipSet(thread(ts), "a5");
    expect(sel.chips.map((t) => t.id)).toEqual(["a0", "a1", "a2", "a5"]);
    expect(sel.overflow).toBe(2);
    const finished = chipSet(thread([topic("x", { status: "done" }), topic("y")]), "x");
    expect(finished.chips.map((t) => t.id)).toEqual(["y", "x"]);
  });

  it("a selection the thread no longer has is not valid", () => {
    expect(selectionStillValid(thread([topic("a")]), "gone")).toBe(false);
    expect(selectionStillValid(thread([topic("a")]), "a")).toBe(true);
    expect(selectionStillValid(thread([topic("a")]), null)).toBe(true);
  });

  it("a topic is selectable when it is in the thread or in the loaded Older list — one lookup for the selection, its topic and its chip", () => {
    const old = topic("old", { status: "done", older: true });
    const th = thread([topic("a")]);
    expect(selectableTopic(th, null, "old")).toBeNull();
    expect(selectableTopic(th, [old], "old")).toBe(old);
    expect(selectableTopic(th, [old], "a")?.id).toBe("a");
    expect(selectableTopic(th, [old], null)).toBeNull();
    expect(selectionStillValid(th, "old", null)).toBe(false);
    expect(selectionStillValid(th, "old", [old])).toBe(true);
    // a selected older topic keeps a chip, like any selected topic
    expect(chipSet(th, "old", [old]).chips.map((t) => t.id)).toEqual(["a", "old"]);
  });
});

describe("the All topics header button", () => {
  it("appears only when something is not shown by the chips", () => {
    expect(showAllTopicsButton(thread([topic("a"), topic("b", { status: "waiting" })]))).toBe(false);
    expect(showAllTopicsButton(thread([topic("a"), topic("d", { status: "done" })]))).toBe(true);
    expect(showAllTopicsButton(thread([topic("a")], { olderCount: 2 }))).toBe(true);
    expect(showAllTopicsButton(thread(Array.from({ length: 5 }, (_, i) => topic(`t${i}`))))).toBe(true);
    expect(showAllTopicsButton(thread([]))).toBe(false);
  });
});

describe("All topics sections", () => {
  it("Waiting on you, In progress (open ones included), Done; older ones are not here", () => {
    const s = topicSections(
      thread([
        topic("w", { status: "waiting" }),
        topic("r", { status: "inProgress", updatedAt: 2 }),
        topic("o", { status: "open", updatedAt: 3 }),
        topic("d", { status: "done" }),
        topic("old", { status: "done", older: true }),
      ]),
    );
    expect(s.waiting.map((t) => t.id)).toEqual(["w"]);
    expect(s.inProgress.map((t) => t.id)).toEqual(["o", "r"]);
    expect(s.done.map((t) => t.id)).toEqual(["d"]);
  });
});

describe("accepting answers (stale answers are dropped)", () => {
  const sup = (revision: number) => ({ supported: true, revision });
  it("an answer asked before the latest resync is dropped", () => {
    expect(acceptAnswer(null, sup(1), { epoch: 0, seq: 1 }, { epoch: 1, appliedSeq: 0 })).toBe(false);
  });
  it("an answer older than one already applied is dropped", () => {
    expect(acceptAnswer(null, sup(1), { epoch: 0, seq: 1 }, { epoch: 0, appliedSeq: 2 })).toBe(false);
  });
  it("an older revision than the held one is dropped; a newer or equal one wins", () => {
    expect(acceptAnswer(sup(5), sup(4), { epoch: 0, seq: 3 }, { epoch: 0, appliedSeq: 2 })).toBe(false);
    expect(acceptAnswer(sup(5), sup(5), { epoch: 0, seq: 3 }, { epoch: 0, appliedSeq: 2 })).toBe(true);
    expect(acceptAnswer(sup(5), sup(6), { epoch: 0, seq: 3 }, { epoch: 0, appliedSeq: 2 })).toBe(true);
  });
  it("'not supported' always wins", () => {
    expect(acceptAnswer(sup(9), { supported: false }, { epoch: 0, seq: 3 }, { epoch: 0, appliedSeq: 2 })).toBe(true);
  });
});

describe("words", () => {
  it("durations in plain words", () => {
    expect(durationWords(20_000)).toBe("under a minute");
    expect(durationWords(18 * 60_000)).toBe("18 min");
    expect(durationWords(125 * 60_000)).toBe("2 h 5 min");
    expect(durationWords(3 * 3_600_000)).toBe("3 h");
    expect(durationWords(3 * 86_400_000)).toBe("3 days");
    expect(durationWords(86_400_000)).toBe("1 day");
  });
  it("when: today, yesterday, a weekday this week, a date", () => {
    const now = new Date(2026, 11, 10, 15, 0).getTime();
    expect(whenLabel(new Date(2026, 11, 10, 9, 5).getTime(), now)).toBe("today 09:05");
    expect(whenLabel(new Date(2026, 11, 9, 23, 59).getTime(), now)).toBe("yesterday 23:59");
    expect(whenLabel(new Date(2026, 11, 7, 8, 0).getTime(), now)).toMatch(/^[A-Z][a-z]{2} 08:00$/);
    expect(whenLabel(new Date(2026, 10, 1, 8, 0).getTime(), now)).toBe("1 Nov");
  });
  it("work state words", () => {
    expect(workStateWords(work("a", { state: "running", startedAt: T0 - 14 * 60_000 }), T0)).toBe("Working · 14 min");
    expect(workStateWords(work("a", { state: "done", startedAt: T0 - 18 * 60_000, endedAt: T0 }), T0)).toBe("Finished · 18 min");
    expect(workStateWords(work("a", { state: "failed" }), T0)).toBe("Failed");
    expect(workStateWords(work("a", { state: "stopped" }), T0)).toBe("Stopped");
    expect(workStateWords(work("a", { state: "paused" }), T0)).toBe("Paused");
    expect(workStateWords(work("a", { state: "queued" }), T0)).toBe("Queued");
  });
  it("outcome meta: done, went quiet, dropped", () => {
    const o = { asked: "a", conclusion: "c", startedAt: T0 - 18 * 60_000, endedAt: T0, links: [], messageId: null };
    expect(outcomeMeta({ doneKind: "done", outcome: o })).toBe("Done · took 18 min");
    expect(outcomeMeta({ doneKind: "quiet", outcome: o })).toBe("Closed · went quiet");
    expect(outcomeMeta({ doneKind: "stopped", outcome: o })).toBe("Stopped · you dropped it");
    expect(outcomeMeta({ doneKind: "done", outcome: null })).toBe("Done");
  });
  it("who is working: running or paused work, without repeats", () => {
    const t = topic("a", { work: [work("1", { agent: "Dev" }), work("2", { agent: "Dev" }), work("3", { agent: "Reviewer", state: "paused" }), work("4", { agent: "Old", state: "done" })] });
    expect(workingAgents(t)).toEqual(["Dev", "Reviewer"]);
  });
  it("moved toast words", () => {
    expect(movedMessage("Fix the quote PDF")).toBe("Moved to Fix the quote PDF");
    expect(movedMessage(null)).toBe("Moved to plain chat");
  });
});
