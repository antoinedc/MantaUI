// @vitest-environment jsdom
//
// Background receipts through the real ChatPanel (spec docs/specs/consolidated-work/2026-12-13-fix-design-background.md §4): a message the
// box has CONFIRMED as an automated input is drawn as a source row, never a human bubble; the original and the outcome stay findable
// after a reload; human messages, replies, job results and unknown messages are never touched; the focused topic, unassigned activity,
// older pages, a switched chat, an old box and a failed read all behave as the contract says.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

// Count how many times a transcript row renders (see ChatPanel.topics.test.tsx): typing must re-render none.
const rowRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("./MessageRow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageRow")>();
  const { memo, createElement } = await import("react");
  const Counted = memo(function CountedRow(props: React.ComponentProps<typeof actual.MessageRow>) {
    rowRenders.n++;
    return createElement(actual.MessageRow, props);
  });
  return { ...actual, MessageRow: Counted };
});

import { ChatPanel } from "./ChatPanel";
import { installMockApi, mount, resetStore, type Harness, type MockEventBus } from "./testHarness";
import { viewed } from "./testRunViews";
import { resetPackageAgentsForTest } from "./packageAgents";
import { resetTopicsStore } from "./topics/topicsStore";
import { resetSeenTracker } from "./topics/seenTracker";
import { assistant, bgResult, membership, thread, topic, user } from "./topics/fixtures";
import { resetExplorerStore } from "./explorer/explorerStore";
import { installPopoverShim, pickTopic } from "./topics/statusBarTestUtil";
import { resetBackgroundStore } from "./background/backgroundStore";
import { cancelledCheck, failedDelivery, foldedCheck, page, postedCheck, T0 } from "./background/fixtures";
import type { OpencodeMessage } from "../shared/types";
import type { Receipt } from "../shared/backgroundTypes";

const SID = "ses_chat";
const PROPS = { sessionId: SID, tmuxSession: "envie", windowIndex: 0, cwd: "/home/dev/projects/envie", isActive: true };
const CHECK_TEXT = "[Scheduled check] look at the build and report";

type Ask = { sessionId: string | null; before?: string };
type Hint = (p: { sessionId: string | null }) => void;

describe("ChatPanel — background receipts", () => {
  let bus: MockEventBus;
  let h: Harness | null = null;
  let restorePopover: () => void;
  let hint: Hint | null = null;
  let asked: Ask[] = [];
  beforeEach(() => {
    restorePopover = installPopoverShim();
    localStorage.clear();
    resetTopicsStore();
    resetSeenTracker();
    resetExplorerStore();
    resetBackgroundStore();
    resetPackageAgentsForTest();
    rowRenders.n = 0;
    hint = null;
    asked = [];
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
    resetSeenTracker();
    resetBackgroundStore();
    restorePopover();
  });

  /** Human, assistant and automated messages: u1/a1 human; m_chk is the scheduled check the box confirmed; a_chk answers it. */
  const chat = (): OpencodeMessage[] => [
    user("u1", "put the menus into the app", T0 - 9000),
    assistant("a1", "u1", T0 - 8000),
    user("m_chk", CHECK_TEXT, T0 - 5000),
    assistant("a_chk", "m_chk", T0 - 4000),
    user("u2", CHECK_TEXT, T0 - 3000), // a HUMAN who typed the very same words: no receipt names it
    assistant("a2", "u2", T0 - 2000),
  ];

  type Over = {
    messages?: OpencodeMessage[];
    list?: (i: Ask) => Promise<unknown>;
    topics?: boolean;
    props?: Partial<typeof PROPS>;
    api?: Record<string, unknown>;
  };
  async function open(o: Over = {}) {
    const messages = o.messages ?? chat();
    ({ bus } = installMockApi({
      opencodeMessages: (_sid: string, opts?: { view?: boolean }) => Promise.resolve(opts?.view ? viewed(messages) : messages),
      backgroundList: (i: Ask) => {
        asked.push(i);
        return (o.list ?? (() => Promise.resolve(page([]))))(i);
      },
      onBackgroundChanged: (cb: Hint) => {
        hint = cb;
        return () => {};
      },
      ...(o.topics
        ? {
            topicsThread: () => Promise.resolve(thread([topic("A", { title: "Fix the quote PDF", status: "inProgress" }), topic("B", { title: "Brainstorm pricing" })])),
            topicsMembership: () => Promise.resolve(membership({ messages: { u1: "A", m_chk: "A", u2: "B" }, cards: {} })),
          }
        : {}),
      ...o.api,
    }));
    resetStore();
    h = mount(<ChatPanel {...PROPS} {...o.props} />);
    await h.flush();
    await h.flush();
    return h;
  }
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const rowIds = () => qa("[data-message-id]").map((e) => e.getAttribute("data-message-id"));
  const inputRows = () => qa('[data-testid="background-input"]').map((e) => e.getAttribute("data-message-id"));
  const lead = postedCheck("rc_chk", "m_chk", { at: T0 - 6000 });

  describe("a box with receipts", () => {
    it("draws a confirmed input as a source row, and every other message exactly as before", async () => {
      await open({ list: () => Promise.resolve(page([lead])) });
      expect(inputRows()).toEqual(["m_chk"]);
      expect(rowIds()).toEqual(["u1", "a1", "m_chk", "a_chk", "u2", "a2"]); // nothing hidden, nothing moved
      const row = q('[data-testid="background-input"]')!;
      expect(row.tagName).toBe("DETAILS");
      expect(row.querySelector("summary")!.textContent).toContain("Scheduled check");
      expect(row.querySelector("summary")!.textContent).toContain("Delivered to the chat");
      expect(row.querySelector('[data-testid="background-original"]')!.textContent).toBe(CHECK_TEXT);
      // the lookalike a person typed is still a human message, and the replies to both are still there
      expect(q('[data-message-id="u2"]')!.textContent).toContain(CHECK_TEXT);
      expect(q('[data-message-id="u2"]')!.closest('[data-testid="background-input"]')).toBeNull();
      expect(q('[data-message-id="a_chk"]')!.textContent).toContain("answer a_chk");
    });

    it("the original and the outcome are found again after a reload (a fresh panel reads the same receipts)", async () => {
      const list = () => Promise.resolve(page([cancelledCheck("rc_cx", { at: T0 - 1000 }), lead]));
      await open({ list });
      h!.unmount();
      resetBackgroundStore();
      await open({ list });
      expect(inputRows()).toEqual(["m_chk"]);
      expect(q('[data-testid="background-original"]')!.textContent).toBe(CHECK_TEXT);
      expect(q('[data-testid="background-summary"]')!.textContent).toContain("Scheduled check · Cancelled before it ran");
    });

    it("a folded repeat says it was merged into the one that reached the chat", async () => {
      await open({ list: () => Promise.resolve(page([foldedCheck("rc_f2", lead, { at: T0 - 5500 }), lead])) });
      expect(inputRows()).toEqual(["m_chk"]);
      expect(q('[data-testid="background-input-folded"]')!.textContent).toBe("· 1 identical repeat merged");
    });

    it("never collapses a box-posted result, a message with an attachment, or an unknown message", async () => {
      const withFile: OpencodeMessage = { ...user("m_file", "see attached", T0 - 4500), parts: [{ type: "text", id: "f_t", messageID: "m_file", text: "see attached" }, { type: "file", id: "f_f", messageID: "m_file", url: "file:///x.png", filename: "x.png" }] };
      // a job's result can arrive as a user-role synthetic message: it still has its own card, whatever a receipt says
      const jobAsUser: OpencodeMessage = {
        info: { id: "m_job_u", sessionID: SID, role: "user", background: true, time: { created: T0 - 4200 } },
        parts: [{ type: "text", id: "ju_t", messageID: "m_job_u", text: "Background task finished: menu reader" }, { type: "background-result", id: "ju_p", messageID: "m_job_u", sessionID: SID, childSessionId: "ses_child", jobId: "job2", state: "completed", text: "done" }],
      };
      const messages = [...chat(), bgResult("m_job", "job1"), jobAsUser, withFile];
      const receipts = [lead, postedCheck("rc_job", "m_job", { origin: "job" }), postedCheck("rc_job_u", "m_job_u", { origin: "job" }), postedCheck("rc_file", "m_file"), postedCheck("rc_ghost", "m_not_loaded")];
      await open({ messages, list: () => Promise.resolve(page(receipts)) });
      expect(inputRows()).toEqual(["m_chk"]);
      expect(q('[data-message-id="m_job"]')).not.toBeNull();
      expect(qa('[data-testid="background-result-card"]').length).toBeGreaterThanOrEqual(1); // the job's result card(s) stay
      expect(q('[data-message-id="m_file"]')!.closest('[data-testid="background-input"]')).toBeNull();
    });

    it("beside the cards: one closed Background line with the newest outcome, and it is the only extra element", async () => {
      await open({ list: () => Promise.resolve(page([failedDelivery("rc_f", { at: T0 - 100 }), lead])) });
      const d = qa('[data-testid="background-disclosure"]');
      expect(d).toHaveLength(1);
      expect(d[0].querySelector("summary")!.textContent).toContain("Webhook · Not delivered · it was never sent");
      expect(d[0].querySelector('[data-testid="background-failed-count"]')!.textContent).toBe("· 1 not delivered");
      expect(qa("[data-testid='background-disclosure'] button")).toHaveLength(0); // no controls but the disclosures themselves
    });

    it("typing re-renders no transcript row and no source row", async () => {
      await open({ list: () => Promise.resolve(page([lead])) });
      const before = rowRenders.n;
      const ta = q("textarea") as HTMLTextAreaElement;
      for (const v of ["h", "he", "hel"]) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(ta, v);
          ta.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      expect(rowRenders.n).toBe(before);
      expect(inputRows()).toEqual(["m_chk"]);
    });
  });

  describe("live updates", () => {
    it("a hint for this chat re-reads, and a message that has just been confirmed collapses", async () => {
      let receipts: Receipt[] = [];
      await open({ list: () => Promise.resolve(page(receipts)) });
      expect(inputRows()).toEqual([]);
      expect(q('[data-testid="background-disclosure"]')).toBeNull();
      receipts = [lead];
      act(() => hint!({ sessionId: SID }));
      await h!.flush();
      expect(inputRows()).toEqual(["m_chk"]);
      act(() => hint!({ sessionId: "ses_other" }));
      await h!.flush();
      expect(asked).toHaveLength(2);
    });

    it("a reconnect re-reads", async () => {
      await open({ list: () => Promise.resolve(page([])) });
      act(() => bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
      await h!.flush();
      expect(asked.length).toBeGreaterThanOrEqual(2);
    });

    it("an inactive panel reads nothing", async () => {
      await open({ props: { isActive: false }, list: () => Promise.resolve(page([lead])) });
      expect(asked).toHaveLength(0);
      expect(inputRows()).toEqual([]);
    });
  });

  describe("older pages", () => {
    it("reads older pages by itself while they could name a loaded message, and stops past the loaded history", async () => {
      const older = postedCheck("rc_old", "m_old", { at: T0 - 20_000 });
      const oldest = postedCheck("rc_oldest", "m_oldest", { at: T0 - 90_000_000 }); // far older than anything loaded
      const messages = [user("m_old", "[Scheduled check] older", T0 - 19_000), assistant("a_old", "m_old", T0 - 18_000), ...chat()];
      const pages: Record<string, unknown> = {
        "": page([lead], { next: "c2" }),
        c2: page([older], { next: "c3" }),
        c3: page([oldest], { next: "c4" }),
        c4: page([receiptNever()], { next: null }),
      };
      await open({ messages, list: (i) => Promise.resolve(pages[i.before ?? ""]) });
      await h!.flush();
      expect(inputRows().sort()).toEqual(["m_chk", "m_old"]);
      expect(asked.map((a) => a.before)).toEqual([undefined, "c2", "c3"]); // c4 would be older than anything loaded: never read
    });

    function receiptNever(): Receipt {
      return postedCheck("rc_never", "m_never", { at: T0 - 99_000_000 });
    }
  });

  describe("the focused topic", () => {
    const receipts = [
      failedDelivery("rc_fb", { topicId: "B", at: T0 - 100 }),
      postedCheck("rc_chk", "m_chk", { topicId: "A", at: T0 - 6000 }),
      cancelledCheck("rc_free", { topicId: null, at: T0 - 7000 }),
    ];

    it("the whole chat lists everything, unassigned activity too", async () => {
      await open({ topics: true, list: () => Promise.resolve(page(receipts)) });
      const summary = q('[data-testid="background-summary"]')!;
      expect(summary.textContent).toContain("Not delivered");
      const d = q('[data-testid="background-disclosure"] > details') as HTMLDetailsElement;
      await act(async () => {
        d.open = true;
        d.dispatchEvent(new Event("toggle"));
      });
      expect(qa('[data-testid="background-receipt"]').map((e) => e.getAttribute("data-state"))).toEqual(["failed", "posted", "cancelled"]);
    });

    it("a focused topic shows its own receipts and its own input row; another topic's failure is counted, never listed; the unassigned vanish", async () => {
      await open({ topics: true, list: () => Promise.resolve(page(receipts)) });
      await pickTopic(h!.container, "A");
      await h!.flush();
      expect(rowIds()).toEqual(["u1", "a1", "m_chk", "a_chk"]); // the topic's own, including its confirmed input
      expect(inputRows()).toEqual(["m_chk"]);
      expect(q('[data-testid="background-failed-count"]')!.textContent).toBe("· 1 not delivered in other topics");
      const d = q('[data-testid="background-disclosure"] > details') as HTMLDetailsElement;
      await act(async () => {
        d.open = true;
        d.dispatchEvent(new Event("toggle"));
      });
      expect(qa('[data-testid="background-receipt"]').map((e) => e.getAttribute("data-state"))).toEqual(["posted"]);
    });

    it("a topic that owns none of the receipts still hears about a failure elsewhere", async () => {
      await open({ topics: true, list: () => Promise.resolve(page([failedDelivery("rc_fb", { topicId: "B" })])) });
      await pickTopic(h!.container, "A");
      await h!.flush();
      expect(q('[data-testid="background-failed-count"]')!.textContent).toBe("· 1 not delivered in other topics");
    });

    it("leaving the focus brings the whole chat back, with its source rows", async () => {
      await open({ topics: true, list: () => Promise.resolve(page(receipts)) });
      await pickTopic(h!.container, "B");
      await h!.flush();
      expect(inputRows()).toEqual([]);
      await act(async () => qa('[data-testid="topic-chip"]')[0].click());
      await h!.flush();
      expect(inputRows()).toEqual(["m_chk"]);
    });
  });

  describe("a switched chat", () => {
    it("shows the new chat's receipts, never the old one's", async () => {
      const list = (i: Ask) => Promise.resolve(page(i.sessionId === SID ? [lead] : [postedCheck("rc_other", "m_other")]));
      await open({ list });
      expect(inputRows()).toEqual(["m_chk"]);
      h!.rerender(<ChatPanel {...PROPS} sessionId="ses_two" />);
      await h!.flush();
      await h!.flush();
      expect(asked.some((a) => a.sessionId === "ses_two")).toBe(true);
      expect(inputRows()).toEqual([]); // m_chk is not a message of ses_two's receipts
    });
  });

  describe("an older box, a failed read", () => {
    it("an older box (no channel): the transcript is intact and nothing extra is drawn", async () => {
      await open({ list: () => Promise.resolve({ ok: false, code: "UNSUPPORTED" }) });
      expect(inputRows()).toEqual([]);
      expect(q('[data-testid="background-disclosure"]')).toBeNull();
      expect(rowIds()).toEqual(["u1", "a1", "m_chk", "a_chk", "u2", "a2"]);
      expect(q('[data-message-id="m_chk"]')!.textContent).toContain(CHECK_TEXT);
    });

    it("a read that fails leaves the transcript intact and says the activity is unavailable, with Try again that reads it again", async () => {
      let fail = true;
      await open({ list: () => (fail ? Promise.reject(new Error("down")) : Promise.resolve(page([lead]))) });
      expect(inputRows()).toEqual([]);
      expect(rowIds()).toEqual(["u1", "a1", "m_chk", "a_chk", "u2", "a2"]);
      expect(q('[data-testid="background-read-error"]')!.textContent).toMatch(/Couldn't reach the box/);
      fail = false;
      await act(async () => [...q('[data-testid="background-disclosure"]')!.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
      await h!.flush();
      expect(q('[data-testid="background-read-error"]')).toBeNull();
      expect(inputRows()).toEqual(["m_chk"]);
    });

    it("a chat the box does not know (NOT_FOUND) reads as nothing here", async () => {
      await open({ list: () => Promise.resolve({ ok: false, code: "NOT_FOUND" }) });
      expect(q('[data-testid="background-disclosure"]')).toBeNull();
      expect(inputRows()).toEqual([]);
    });

    it("a held message with no text keeps its ordinary drawing", async () => {
      const bare: OpencodeMessage = { info: { id: "m_chk", sessionID: SID, role: "user", time: { created: T0 - 5000 } }, parts: [] };
      await open({ messages: [user("u1", "hi", T0 - 9000), bare], list: () => Promise.resolve(page([lead])) });
      expect(inputRows()).toEqual([]);
    });
  });
});
