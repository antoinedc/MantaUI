// @vitest-environment jsdom
//
// A message sent with a chip selected is in that topic's focus at once; once the box has a row for it, the box decides — a later move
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

const SID = "ses_chat";
const PROPS = { sessionId: SID, tmuxSession: "envie", windowIndex: 0, cwd: "/home/dev/projects/envie", isActive: true };
const TOPICS = [topic("A", { title: "Fix the quote PDF", status: "inProgress", updatedAt: 3 }), topic("B", { title: "Brainstorm pricing", status: "open", updatedAt: 2 })];
const chat = () => [user("u1", "pdf", T0 - 9000), assistant("a1", "u1", T0 - 8000), user("u3", "pricing", T0 - 5000), assistant("a3", "u3", T0 - 4000)];

describe("a message sent into a topic and then moved", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    localStorage.clear();
    resetTopicsStore();
    resetSeenTracker();
    resetExplorerStore();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
  });

  it("send into A, then the box moves it to B: A's focus no longer shows it", async () => {
    let memb = membership({ messages: { u1: "A", u3: "B" }, cards: {} });
    let hint: ((p: { sessionIds: string[] }) => void) | null = null;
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
    const q = (s: string) => h!.container.querySelector<HTMLElement>(s);
    const qa = (s: string) => [...h!.container.querySelectorAll<HTMLElement>(s)];
    const chip = (id: string) => qa('[data-testid="topic-chip"]').find((c) => c.getAttribute("data-topic-id") === id)!;
    await act(async () => chip("A").click());
    await h.flush();
    const ta = q("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(ta, "wrong topic");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await h.flush();
    const sentId = (api.calls.opencodePrompt.at(-1)![6] as { messageID: string }).messageID;
    const ids = () => qa("[data-message-id]").map((e) => e.getAttribute("data-message-id"));
    expect(ids()).toContain(sentId); // shown in A's focus at once: fine
    // the founder moves it to B (the box now has an explicit row for it)
    memb = membership({ messages: { u1: "A", u3: "B", [sentId]: "B" }, cards: {}, revision: 2 } as never);
    await act(async () => hint!({ sessionIds: [SID] }));
    await h.flush();
    expect(ids()).not.toContain(sentId);
  });

  it("the same when the box then moves it to plain chat: its row is gone and A's focus does not bring it back", async () => {
    let memb = membership({ messages: { u1: "A", u3: "B" }, cards: {} });
    let hint: ((p: { sessionIds: string[] }) => void) | null = null;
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
    const q = (s: string) => h!.container.querySelector<HTMLElement>(s);
    const qa = (s: string) => [...h!.container.querySelectorAll<HTMLElement>(s)];
    await act(async () => qa('[data-testid="topic-chip"]').find((c) => c.getAttribute("data-topic-id") === "A")!.click());
    await h.flush();
    const ta = q("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(ta, "wrong topic");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await h.flush();
    const sentId = (api.calls.opencodePrompt.at(-1)![6] as { messageID: string }).messageID;
    const ids = () => qa("[data-message-id]").map((e) => e.getAttribute("data-message-id"));
    // the box lists the message in A, then the founder moves it to plain chat (the explicit row goes away)
    memb = membership({ messages: { u1: "A", u3: "B", [sentId]: "A" }, cards: {}, revision: 2 } as never);
    await act(async () => hint!({ sessionIds: [SID] }));
    await h.flush();
    expect(ids()).toContain(sentId);
    memb = membership({ messages: { u1: "A", u3: "B" }, cards: {}, revision: 3 } as never);
    await act(async () => hint!({ sessionIds: [SID] }));
    await h.flush();
    expect(ids()).not.toContain(sentId);
  });
});
