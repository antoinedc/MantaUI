// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { TopicCard } from "./TopicCard";
import { TopicOutcomeCard } from "./OutcomeCard";
import { TopicRowExtras } from "./TopicRowExtras";
import { TopicFocusHeader } from "./TopicFocusHeader";
import { readTopics, resetTopicsStore } from "./topicsStore";
import { waitingWords } from "./model";
import { membership, T0, thread, topic, work } from "./fixtures";
import type { TopicSummary, TopicOutcome } from "../../shared/topicsWire";
import { useStore } from "../store";

const NO_PARTS = new Map();

async function seed(topics: TopicSummary[], extra: Record<string, unknown> = {}, threadOver = {}) {
  installMockApi({
    topicsThread: () => Promise.resolve(thread(topics, threadOver)),
    topicsMembership: () => Promise.resolve(membership()),
    ...extra,
  });
  resetStore();
  await readTopics("ses_chat");
}

describe("topic cards", () => {
  let h: Harness | null = null;
  beforeEach(() => resetTopicsStore());
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
  });
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];

  describe("TopicCard: every status", () => {
    it("waiting on you: red dot and what it waits on", async () => {
      await seed([topic("T", { title: "Map filters", status: "waiting", waiting: { kind: "question", text: "Which provider?" } })]);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-card"]')!.getAttribute("data-status")).toBe("waiting");
      expect(q('[data-testid="session-dot"]')!.getAttribute("data-status")).toBe("att");
      expect(q('[data-testid="topic-card-line"]')!.textContent).toBe("Waiting on you · Which provider?");
    });
    it("waiting with no words from the box: the line is words for the kind of item, never a bare 'Waiting on you'", async () => {
      await seed([topic("T", { status: "waiting", waiting: { kind: "permission" } })]);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      const line = q('[data-testid="topic-card-line"]')!.textContent;
      expect(line).toBe(`Waiting on you · ${waitingWords({ kind: "permission" })}`);
      expect(line!.length).toBeGreaterThan("Waiting on you · ".length);
    });
    it("waiting on a task: the line is the box's own words and only the work row it names is marked", async () => {
      const text = '"Simplify menu identity" needs your decision: Which provider?';
      await seed([
        topic("T", { status: "waiting", waiting: { kind: "failed", text, workKey: "w2" }, work: [work("w1", { state: "done" }), work("w2", { state: "done" })] }),
      ]);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-card-line"]')!.textContent).toBe(`Waiting on you · ${text}`);
      const rows = qa('[data-testid="topic-work-row"]');
      expect(rows.map((r) => r.getAttribute("data-waiting"))).toEqual([null, "true"]);
      expect(rows[1].querySelector('[data-testid="session-dot"]')!.getAttribute("data-status")).toBe("att");
      expect(rows[0].querySelector('[data-testid="session-dot"]')!.getAttribute("data-status")).not.toBe("att");
    });
    it("in progress with an agent: who is working", async () => {
      await seed([topic("T", { status: "inProgress", work: [work("a", { agent: "Dev" })] })]);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="session-dot"]')!.getAttribute("data-status")).toBe("run");
      expect(q('[data-testid="topic-card-line"]')!.textContent).toContain("Dev · working on it");
    });
    it("open: nothing running", async () => {
      await seed([topic("T", { status: "open" })]);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-card-line"]')!.textContent).toBe("Talking it through with you · nothing running");
      expect(q('[data-testid="topic-work"]')).toBeNull();
    });
    it("done / went quiet / dropped", async () => {
      const o: TopicOutcome = { asked: "a", conclusion: "c", startedAt: T0 - 18 * 60_000, endedAt: T0, links: [], messageId: null };
      await seed([
        topic("D", { status: "done", doneKind: "done", doneAt: T0, outcome: o }),
        topic("Q", { status: "done", doneKind: "quiet", doneAt: T0, outcome: o }),
        topic("S", { status: "done", doneKind: "stopped", doneAt: T0, outcome: o }),
      ]);
      h = mount(<TopicCard topicId="D" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-card-line"]')!.textContent).toMatch(/^Done /);
      expect(q(".ctop")!.textContent).toContain("Done · took 18 min");
      h.rerender(<TopicCard topicId="Q" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-card-line"]')!.textContent).toMatch(/^Closed /);
      h.rerender(<TopicCard topicId="S" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-card-line"]')!.textContent).toMatch(/^Stopped /);
    });
    it("a topic the thread does not have draws nothing", async () => {
      await seed([topic("T")]);
      h = mount(<TopicCard topicId="NOPE" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-card"]')).toBeNull();
    });
    it("'Started from' appears only when the topic began from a background source", async () => {
      await seed([topic("T", { startedFrom: "Scheduled check-in" }), topic("U")]);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-started-from"]')!.textContent).toBe("Started from Scheduled check-in");
      h.rerender(<TopicCard topicId="U" resultParts={NO_PARTS} embedResults />);
      expect(q('[data-testid="topic-started-from"]')).toBeNull();
    });
  });

  describe("Agent work", () => {
    const topics = [
      topic("T", {
        status: "inProgress",
        work: [
          work("run", { title: "Build the fix", state: "running", startedAt: T0 - 14 * 60_000 }),
          work("done", { title: "Review", agent: "Reviewer", state: "done", startedAt: T0 - 30 * 60_000, endedAt: T0 - 12 * 60_000, resultMessageId: "r1" }),
          work("bad", { title: "Try again", state: "failed" }),
          work("nosession", { title: "Queued thing", state: "queued", sessionId: null }),
        ],
      }),
    ];
    it("is folded (closed) with the count; each row has title, agent, state and model", async () => {
      await seed(topics);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      const d = q('[data-testid="topic-work"]') as HTMLDetailsElement;
      expect(d.open).toBe(false);
      expect(q('[data-testid="topic-work-summary"]')!.textContent).toContain("Agent work · 4");
      const rows = qa('[data-testid="topic-work-row"]');
      expect(rows.map((r) => r.querySelector("span.truncate")?.textContent)).toEqual(["Build the fix", "Review", "Try again", "Queued thing"]);
      const meta = qa('[data-testid="topic-work-meta"]').map((m) => m.textContent);
      expect(meta[1]).toContain("Reviewer · Finished · 18 min");
      expect(meta[2]).toContain("Failed");
    });
    it("Open is there only for work with a session; it awaits the box's open and selects the window", async () => {
      const materialize = vi.fn(() => Promise.resolve({ ok: true, project: "envie", windowIndex: 3, sessionId: "ses_run" }));
      await seed(topics, { sessionsMaterialize: materialize });
      useStore.setState({ projects: [{ tmuxSession: "envie", windows: [{ index: 3, name: "w", active: false }] }] as never, refresh: async () => {}, activateWindow: vi.fn(async () => {}) } as never);
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      const opens = qa('[data-testid="topic-work-row"] button.manta-minibtn');
      expect(opens).toHaveLength(3); // the queued row has no session
      await act(async () => opens[0].click());
      expect(materialize).toHaveBeenCalledWith({ sessionId: "ses_run" });
      expect(useStore.getState().activateWindow).toHaveBeenCalledWith("envie", 3);
    });
    it("a refused Open says why next to the row", async () => {
      await seed(topics, { sessionsMaterialize: () => Promise.resolve({ ok: false, reason: "not-found", message: "That session is gone." }) });
      h = mount(<TopicCard topicId="T" resultParts={NO_PARTS} embedResults />);
      await act(async () => qa('[data-testid="topic-work-row"] button.manta-minibtn')[0].click());
      expect(q('[data-testid="topic-work-row"] [role="alert"]')!.textContent).toBe("That session is gone.");
    });
    it("an ended piece of work carries its result card folded inside (whole chat); not when one topic is focused", async () => {
      await seed(topics);
      const parts = new Map([["r1", { type: "background-result", id: "p", messageID: "r1", childSessionId: "ses_c", state: "completed", text: "Reviewed." }]]);
      h = mount(<TopicCard topicId="T" resultParts={parts as never} embedResults />);
      expect(q('[data-testid="topic-work-result"]')).not.toBeNull();
      expect(q('[data-testid="background-result-card"]')).not.toBeNull();
      h.rerender(<TopicCard topicId="T" resultParts={parts as never} embedResults={false} />);
      expect(q('[data-testid="topic-work-result"]')).toBeNull();
    });
  });

  describe("OutcomeCard", () => {
    const o = (over: Partial<TopicOutcome> = {}): TopicOutcome => ({
      asked: "put the address on two lines",
      conclusion: "Addresses wrap on quotes now.",
      startedAt: T0 - 18 * 60_000,
      endedAt: T0,
      links: [],
      messageId: "mo",
      ...over,
    });
    it("done: asked, conclusion, how long, links", async () => {
      await seed([topic("T", { title: "Quote address", status: "done", doneKind: "done", outcome: o({ links: [{ kind: "pr", url: "https://github.com/x/y/pull/9", label: "PR #9", source: "forge" }] }) })]);
      h = mount(<TopicOutcomeCard topicId="T" />);
      expect(q('[data-testid="topic-outcome-meta"]')!.textContent).toBe("Done · took 18 min");
      expect(q('[data-testid="topic-outcome-asked"]')!.textContent).toBe("Asked: “put the address on two lines”");
      expect(q('[data-testid="topic-outcome-conclusion"]')!.textContent).toBe("Addresses wrap on quotes now.");
      expect(q('[data-testid="topic-outcome-links"]')!.textContent).toContain("PR #9");
    });
    it("went quiet reads 'Where it stood'; dropped reads 'Stopped · you dropped it'", async () => {
      await seed([
        topic("Q", { status: "done", doneKind: "quiet", outcome: o({ conclusion: "Settled on Mapbox." }) }),
        topic("S", { status: "done", doneKind: "stopped", outcome: o() }),
      ]);
      h = mount(<TopicOutcomeCard topicId="Q" />);
      expect(q('[data-testid="topic-outcome-meta"]')!.textContent).toBe("Closed · went quiet");
      expect(q('[data-testid="topic-outcome-conclusion"]')!.textContent).toBe("Where it stood. Settled on Mapbox.");
      h.rerender(<TopicOutcomeCard topicId="S" />);
      expect(q('[data-testid="topic-outcome-meta"]')!.textContent).toBe("Stopped · you dropped it");
    });
    it("a link taken from a report is labelled 'From the report'", async () => {
      await seed([topic("T", { status: "done", doneKind: "done", outcome: o({ links: [{ kind: "url", url: "https://x.test", label: "Staging", source: "report" }, { kind: "pr", url: "https://g/1", label: "PR #1", source: "forge" }] }) })]);
      h = mount(<TopicOutcomeCard topicId="T" />);
      const labels = qa(".manta-topic-link").map((b) => b.textContent);
      expect(labels).toEqual(["From the report · Staging", "PR #1"]);
    });
    it("a link press opens it and reports a failure", async () => {
      const openExternal = vi.fn(() => Promise.reject(new Error("no")));
      await seed([topic("T", { status: "done", doneKind: "done", outcome: o({ links: [{ kind: "url", url: "https://x.test", label: "Staging", source: "forge" }] }) })], { openExternal });
      h = mount(<TopicOutcomeCard topicId="T" />);
      await act(async () => qa(".manta-topic-link")[0].click());
      expect(openExternal).toHaveBeenCalledWith("https://x.test");
      expect(useStore.getState().appToasts?.some((t: { message: unknown }) => t.message === "Couldn't open the link.")).toBe(true);
    });
    it("a link that is not a web address (file:, javascript:) is never handed to the OS: the press says it couldn't open it", async () => {
      const openExternal = vi.fn(() => Promise.resolve());
      await seed([topic("T", { status: "done", doneKind: "done", outcome: o({ links: [{ kind: "url", url: "file:///etc/passwd", label: "Notes", source: "report" }, { kind: "url", url: "javascript:alert(1)", label: "Other", source: "report" }] }) })], { openExternal });
      h = mount(<TopicOutcomeCard topicId="T" />);
      await act(async () => qa(".manta-topic-link")[0].click());
      await act(async () => qa(".manta-topic-link")[1].click());
      expect(openExternal).not.toHaveBeenCalled();
      expect(useStore.getState().appToasts?.some((t: { message: unknown }) => t.message === "Couldn't open the link.")).toBe(true);
    });
    it("a topic that is not there is one plain line, never a crash", async () => {
      await seed([topic("T")]);
      h = mount(<TopicOutcomeCard topicId="GONE" />);
      expect(q('[data-testid="topic-outcome-missing"]')!.textContent).toBe("This topic was removed");
    });
    it("while the thread has not been read yet it draws nothing (not a 'removed' line)", async () => {
      installMockApi();
      h = mount(<TopicOutcomeCard topicId="T" />);
      expect(q('[data-testid="topic-outcome-missing"]')).toBeNull();
      expect(q('[data-testid="topic-outcome"]')).toBeNull();
    });
    it("a topic with no outcome yet still draws its head", async () => {
      await seed([topic("T", { status: "done", doneKind: "done", outcome: null })]);
      h = mount(<TopicOutcomeCard topicId="T" />);
      expect(q('[data-testid="topic-outcome"]')).not.toBeNull();
      expect(q('[data-testid="topic-outcome-conclusion"]')).toBeNull();
    });
  });

  describe("lines under a reply", () => {
    it("'This became a topic' and 'Looks related to … · Move it there' (Move it there moves that message, toasts Undo)", async () => {
      const move = vi.fn(() => Promise.resolve({ ok: true, undoToken: "tok", fromTopicId: null, toTopicId: "T" }));
      await seed([topic("T", { title: "Switch iOS maps to Mapbox?" })], { topicsMove: move });
      h = mount(
        <TopicRowExtras
          sessionId="ses_chat"
          resultParts={NO_PARTS}
          embedResults
          extras={[
            { kind: "promotion", topicId: "T", movedCount: 2 },
            { kind: "suggestion", topicId: "T", userMessageId: "u7" },
          ]}
        />,
      );
      expect(q('[data-testid="topic-promotion"]')!.textContent).toBe("This became a topic · Switch iOS maps to Mapbox? · with the 2 earlier messages about it");
      const s = q('[data-testid="topic-suggestion"]')!;
      expect(s.textContent).toContain("Looks related to Switch iOS maps to Mapbox?");
      // no "Keep here"
      expect([...s.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Move it there"]);
      await act(async () => s.querySelector("button")!.click());
      expect(move).toHaveBeenCalledWith({ sessionId: "ses_chat", messageId: "u7", toTopicId: "T" });
      const toast = useStore.getState().appToasts?.at(-1) as { message: string; actions?: { label: string }[] };
      expect(toast.message).toBe("Moved to Switch iOS maps to Mapbox?");
      expect(toast.actions?.[0].label).toBe("Undo");
    });
    it("one earlier message is singular", async () => {
      await seed([topic("T")]);
      h = mount(<TopicRowExtras sessionId="ses_chat" resultParts={NO_PARTS} embedResults extras={[{ kind: "promotion", topicId: "T", movedCount: 1 }]} />);
      expect(q('[data-testid="topic-promotion"]')!.textContent).toContain("with the 1 earlier message about it");
    });
  });

  describe("focus header", () => {
    it("the focus line names the topic and 'Show the whole chat' leaves", async () => {
      const t = topic("T", { title: "Fix the quote PDF" });
      await seed([t]);
      const leave = vi.fn();
      h = mount(<TopicFocusHeader topic={t} cardHere={false} resultParts={NO_PARTS} onLeave={leave} onOpenSource={async () => null} />);
      expect(q('[data-testid="topic-focus-line"]')!.textContent).toBe("Fix the quote PDF·Show the whole chat");
      await act(async () => q(".manta-linkbtn")!.click());
      expect(leave).toHaveBeenCalled();
      expect(q('[data-testid="topic-earlier"]')).toBeNull();
      expect(q('[data-testid="topic-card"]')).toBeNull();
    });
    it("'Earlier, in …' is a fold that opens the older conversation only when opened", async () => {
      const t = topic("T", { source: { sessionId: "ses_old", title: "Old maps chat" } });
      await seed([t]);
      const open = vi.fn(async () => null);
      h = mount(<TopicFocusHeader topic={t} cardHere={false} resultParts={NO_PARTS} onLeave={() => {}} onOpenSource={open} />);
      expect(q('[data-testid="topic-earlier"] summary')!.textContent).toContain("Earlier, in Old maps chat");
      expect(open).not.toHaveBeenCalled(); // nothing loaded before it is opened
      const d = q('[data-testid="topic-earlier"]') as HTMLDetailsElement;
      await act(async () => {
        d.open = true;
        d.dispatchEvent(new Event("toggle"));
      });
      expect(open).toHaveBeenCalledWith({ sessionId: "ses_old", title: "Old maps chat" });
    });
    it("an older conversation that can't be opened says so and the fold shuts", async () => {
      const t = topic("T", { source: { sessionId: "ses_old", title: "Old maps chat" } });
      await seed([t]);
      h = mount(<TopicFocusHeader topic={t} cardHere={false} resultParts={NO_PARTS} onLeave={() => {}} onOpenSource={async () => "Couldn't open the earlier conversation — it may have been deleted."} />);
      const d = q('[data-testid="topic-earlier"]') as HTMLDetailsElement;
      await act(async () => {
        d.open = true;
        d.dispatchEvent(new Event("toggle"));
      });
      expect(q('[data-testid="topic-earlier-error"]')!.textContent).toContain("may have been deleted");
      expect(d.open).toBe(false);
    });
    it("the card is drawn at the top only when no shown reply carries it", async () => {
      const t = topic("T", { title: "Fix the quote PDF" });
      await seed([t]);
      h = mount(<TopicFocusHeader topic={t} cardHere resultParts={NO_PARTS} onLeave={() => {}} onOpenSource={async () => null} />);
      expect(q('[data-testid="topic-card"]')).not.toBeNull();
    });
  });
});
