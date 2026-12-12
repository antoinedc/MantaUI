import { describe, expect, it } from "vitest";
import {
  acceptAnswer,
  activeTopics,
  durationWords,
  movedMessage,
  nextIndex,
  outcomeMeta,
  selectableTopic,
  selectionStillValid,
  showAllTopicsButton,
  sortByStatus,
  statusGroups,
  topicSections,
  waitingWords,
  whenLabel,
  workStateWords,
  workingAgents,
} from "./model";
import { T0, thread, topic, work } from "./fixtures";

describe("status groups: order and counts", () => {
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

  it("every active topic is in exactly one group, newest first (no cap); done topics are in none", () => {
    const ts = [
      ...Array.from({ length: 9 }, (_, i) => topic(`a${i}`, { status: "inProgress", updatedAt: 100 - i })),
      topic("w1", { status: "waiting", updatedAt: 1 }),
      topic("w2", { status: "waiting", updatedAt: 2 }),
      topic("o", { status: "open" }),
      topic("d", { status: "done", updatedAt: 1000 }),
    ];
    const g = statusGroups(thread(ts));
    expect(g.waiting.map((t) => t.id)).toEqual(["w2", "w1"]);
    expect(g.inProgress.map((t) => t.id)).toEqual(["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"]);
    expect(g.open.map((t) => t.id)).toEqual(["o"]);
    expect(activeTopics(thread(ts))).toHaveLength(12);
  });

  it("a project with no active topic has three empty groups", () => {
    expect(statusGroups(thread([topic("d", { status: "done" })]))).toEqual({ waiting: [], inProgress: [], open: [] });
  });

  it("a selection the thread no longer has is not valid", () => {
    expect(selectionStillValid(thread([topic("a")]), "gone")).toBe(false);
    expect(selectionStillValid(thread([topic("a")]), "a")).toBe(true);
    expect(selectionStillValid(thread([topic("a")]), null)).toBe(true);
  });

  it("a topic is selectable when it is in the thread or in the loaded Older list — one lookup for the selection and its topic", () => {
    const old = topic("old", { status: "done", older: true });
    const th = thread([topic("a")]);
    expect(selectableTopic(th, null, "old")).toBeNull();
    expect(selectableTopic(th, [old], "old")).toBe(old);
    expect(selectableTopic(th, [old], "a")?.id).toBe("a");
    expect(selectableTopic(th, [old], null)).toBeNull();
    expect(selectionStillValid(th, "old", null)).toBe(false);
    expect(selectionStillValid(th, "old", [old])).toBe(true);
  });
});

describe("what a waiting topic waits on", () => {
  it("the box's own line wins", () => {
    expect(waitingWords({ kind: "failed", text: "The simulator did not start." })).toBe("The simulator did not start.");
  });
  it("without text the words come from the kind of item", () => {
    expect(waitingWords({ kind: "question" })).toBe("A question for you");
    expect(waitingWords({ kind: "permission" })).toBe("Permission to go on");
    expect(waitingWords({ kind: "failed" })).toBe("Work stopped — decide what next");
    expect(waitingWords({ kind: "tracker", text: "" })).toBe("An item for you in Needs you");
    expect(waitingWords({ kind: "ask" })).toBe("A finding to review");
  });
  it("a waiting topic with no waiting item at all is never a bare nothing", () => {
    expect(waitingWords(null)).toBe("Something for you");
  });
});

describe("arrow keys in a row or a list", () => {
  it("← → move along a row and wrap; Home and End go to the ends", () => {
    expect(nextIndex(0, 3, "ArrowRight")).toBe(1);
    expect(nextIndex(2, 3, "ArrowRight")).toBe(0);
    expect(nextIndex(0, 3, "ArrowLeft")).toBe(2);
    expect(nextIndex(1, 3, "Home")).toBe(0);
    expect(nextIndex(0, 3, "End")).toBe(2);
  });
  it("↑ ↓ move along a list; the row's keys do not move a list and the list's keys do not move a row", () => {
    expect(nextIndex(0, 3, "ArrowDown", "list")).toBe(1);
    expect(nextIndex(0, 3, "ArrowUp", "list")).toBe(2);
    expect(nextIndex(0, 3, "ArrowRight", "list")).toBeNull();
    expect(nextIndex(0, 3, "ArrowDown")).toBeNull();
  });
  it("any other key, an unknown control or an empty row is left alone", () => {
    expect(nextIndex(1, 3, "Enter")).toBeNull();
    expect(nextIndex(-1, 3, "ArrowRight")).toBeNull();
    expect(nextIndex(0, 0, "ArrowRight")).toBeNull();
  });
});

describe("the All topics header button", () => {
  it("appears only for done or older topics, never because there are many active ones", () => {
    expect(showAllTopicsButton(thread([topic("a"), topic("b", { status: "waiting" })]))).toBe(false);
    expect(showAllTopicsButton(thread([topic("a"), topic("d", { status: "done" })]))).toBe(true);
    expect(showAllTopicsButton(thread([topic("a")], { olderCount: 2 }))).toBe(true);
    expect(showAllTopicsButton(thread(Array.from({ length: 12 }, (_, i) => topic(`t${i}`))))).toBe(false);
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
