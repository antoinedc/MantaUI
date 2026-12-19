// @vitest-environment jsdom
//
// A pick in the All topics panel: the scroll position the focus leaves behind is saved on the way in and comes back
// on the way out. The hook runs here with spy scroll callbacks (jsdom has no layout, so the rows' rectangles are stated by hand).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { useStore } from "../store";
import { WORK_READS_CAPABILITY } from "../work/workModes";
import { AllTopicsPanel } from "./AllTopicsPanel";
import { resetTopicsStore, selectTopic } from "./topicsStore";
import { assistant, membership, thread, topic, user } from "./fixtures";
import { useProjectTopics } from "./useProjectTopics";
import { resetExplorerStore } from "../explorer/explorerStore";
import type { OpencodeMessage } from "../../shared/types";

const SID = "ses_chat";
const MESSAGES: OpencodeMessage[] = [user("u1"), assistant("a1", "u1"), user("u2"), assistant("a2", "u2")];

function Probe({ messages, scrollToMessage, scrollToTail }: { messages: OpencodeMessage[]; scrollToMessage: (id: string, b?: "smooth" | "auto") => string | null; scrollToTail: () => void }) {
  const scrollerElRef = useRef<HTMLElement | null>(null);
  const followingRef = useRef(false);
  const t = useProjectTopics({ sessionId: SID, isActive: true, messages, enabled: true, scrollerElRef, followingRef, scrollToMessage, scrollToTail, openSource: async () => null });
  return (
    <div>
      <div
        data-testid="scroller"
        ref={(el) => {
          scrollerElRef.current = el;
          if (!el) return;
          // the viewport starts at 0; u1 is scrolled out above it, u2 is the first row in view
          el.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 300, width: 300, height: 400, x: 0, y: 0, toJSON: () => ({}) });
          const bottoms: Record<string, number> = { u1: -50, a1: -10, u2: 40, a2: 90 };
          for (const row of el.querySelectorAll<HTMLElement>("[data-message-id]")) {
            const b = bottoms[row.getAttribute("data-message-id")!] ?? 0;
            row.getBoundingClientRect = () => ({ top: b - 30, bottom: b, left: 0, right: 300, width: 300, height: 30, x: 0, y: b - 30, toJSON: () => ({}) });
          }
        }}
      >
        {messages.map((m) => (
          <div key={m.info.id} data-message-id={m.info.id} />
        ))}
      </div>
    </div>
  );
}

describe("a pick in the All topics panel", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    localStorage.clear();
    resetTopicsStore();
    resetExplorerStore();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
  });

  it("saves the scroll position on the way in and restores it when the focus is left", async () => {
    installMockApi({
      topicsThread: () => Promise.resolve(thread([topic("A", { title: "Fix the quote PDF", status: "inProgress" })])),
      topicsMembership: () => Promise.resolve(membership({ messages: { u1: "A" } })),
    });
    resetStore();
    const scrollToMessage = vi.fn(() => "x");
    const scrollToTail = vi.fn();
    h = mount(
      <>
        <Probe messages={MESSAGES} scrollToMessage={scrollToMessage} scrollToTail={scrollToTail} />
        <AllTopicsPanel sessionId={SID} />
      </>,
    );
    await h.flush();
    const row = h.container.querySelector<HTMLElement>('[data-testid="all-topics-row"][data-topic-id="A"]')!;
    await act(async () => row.click());
    // go back to the whole chat (the focus line's "Show the whole chat" and Esc leave the same way)
    await act(async () => selectTopic(SID, null));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120)); // two animation frames
    });
    expect(scrollToMessage).toHaveBeenCalledWith("u2", "auto");
  });

  // A1.6: no topic read is made in the new shell; the old shell reads them as before
  describe("the work-modes shell (UI build plan A1.6)", () => {
    const topicsRead = () => installMockApi({
      topicsThread: () => Promise.resolve(thread([topic("A", { title: "Fix the quote PDF", status: "inProgress" })])),
      topicsMembership: () => Promise.resolve(membership({ messages: { u1: "A" } })),
    });
    const wmOn = (on: boolean) => {
      window.history.replaceState({}, "", on ? "/?ui=wm" : "/");
      useStore.getState().setBoxCapabilities({ state: "loaded", ids: on ? [WORK_READS_CAPABILITY] : [], loadedOnce: true });
    };
    afterEach(() => wmOn(false));

    it("reads no topic and draws no topic of a chat while the layout is on", async () => {
      const { api } = topicsRead();
      resetStore();
      wmOn(true);
      h = mount(<Probe messages={MESSAGES} scrollToMessage={vi.fn(() => "x")} scrollToTail={vi.fn()} />);
      await h.flush();
      await h.flush();
      expect(api.calls.topicsThread ?? []).toHaveLength(0);
      expect(api.calls.topicsMembership ?? []).toHaveLength(0);
    });

    it("the same chat in the old layout does read them (so the test above is about the switch)", async () => {
      const { api } = topicsRead();
      resetStore();
      wmOn(false);
      h = mount(<Probe messages={MESSAGES} scrollToMessage={vi.fn(() => "x")} scrollToTail={vi.fn()} />);
      await h.flush();
      await h.flush();
      expect(api.calls.topicsThread).toHaveLength(1);
    });
  });
});
