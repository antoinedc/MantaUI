// @vitest-environment jsdom
//
// A message sent with a topic selected is in that topic's focus at once; once the box has a row for it, the box decides — a later move
// (to another topic, or to plain chat) takes it out of the first topic's focus. (From the independent review of 705dec2a.)

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import { viewed } from "./testRunViews";
import { resetTopicsStore } from "./topics/topicsStore";
import { resetSeenTracker } from "./topics/seenTracker";
import { assistant, membership, T0, thread, topic, user } from "./topics/fixtures";
import { resetExplorerStore } from "./explorer/explorerStore";
import { installPopoverShim, pickTopic } from "./topics/statusBarTestUtil";

const SID = "ses_chat";
const PROPS = { sessionId: SID, tmuxSession: "envie", windowIndex: 0, cwd: "/home/dev/projects/envie", isActive: true };
const TOPICS = [topic("A", { title: "Fix the quote PDF", status: "inProgress", updatedAt: 3 }), topic("B", { title: "Brainstorm pricing", status: "open", updatedAt: 2 })];
const chat = () => [user("u1", "pdf", T0 - 9000), assistant("a1", "u1", T0 - 8000), user("u3", "pricing", T0 - 5000), assistant("a3", "u3", T0 - 4000)];

describe("a message sent into a topic and then moved", () => {
  let h: Harness | null = null;
  let restorePopover: () => void;
  beforeEach(() => {
    restorePopover = installPopoverShim();
    localStorage.clear();
    resetTopicsStore();
    resetSeenTracker();
    resetExplorerStore();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
    restorePopover();
  });

  /** Opens the chat with topic A selected, sends a message, and returns what is needed to change the box's membership afterwards. */
  async function sendIntoA() {
    let hint: ((p: { sessionIds: string[] }) => void) | null = null;
    let memb = membership({ messages: { u1: "A", u3: "B" }, cards: {} });
    const { api } = installMockApi({
      opencodeMessages: (_s: string, opts?: { view?: boolean }) => Promise.resolve(opts?.view ? viewed(chat()) : chat()),
      topicsThread: () => Promise.resolve(thread(TOPICS, { revision: 1 })),
      topicsMembership: () => Promise.resolve(memb),
      onTopicsUpdated: (cb: (p: { sessionIds: string[] }) => void) => ((hint = cb), () => {}),
    });
    resetStore();
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    await h.flush();
    const root = h.container;
    await pickTopic(root, "A");
    await h.flush();
    const ta = root.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(ta, "wrong topic");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await h.flush();
    const sentId = (api.calls.opencodePrompt.at(-1)![6] as { messageID: string }).messageID;
    return {
      sentId,
      ids: () => [...root.querySelectorAll<HTMLElement>("[data-message-id]")].map((e) => e.getAttribute("data-message-id")),
      /** The box now says this about the sent message (undefined = no row = plain chat), and the hint reaches the panel. */
      boxSays: async (topicId: string | undefined, revision: number) => {
        memb = membership({ messages: { u1: "A", u3: "B", ...(topicId ? { [sentId]: topicId } : {}) }, cards: {}, revision } as never);
        await act(async () => hint!({ sessionIds: [SID] }));
        await h!.flush();
      },
    };
  }

  it("send into A, then the box moves it to B: A's focus no longer shows it", async () => {
    const s = await sendIntoA();
    expect(s.ids()).toContain(s.sentId); // shown in A's focus at once, before the box lists it
    await s.boxSays("B", 2);
    expect(s.ids()).not.toContain(s.sentId);
  });

  it("the same when the box lists it in A first and the founder then moves it to plain chat (its row is gone)", async () => {
    const s = await sendIntoA();
    await s.boxSays("A", 2);
    expect(s.ids()).toContain(s.sentId);
    await s.boxSays(undefined, 3);
    expect(s.ids()).not.toContain(s.sentId);
  });
});
