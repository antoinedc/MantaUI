// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { MoveMenu } from "./MoveMenu";
import { readTopics, resetTopicsStore } from "./topicsStore";
import { membership, thread, topic } from "./fixtures";
import { useStore } from "../store";

// jsdom has no popover API: model the two methods and the :popover-open state the component relies on.
function installPopoverShim() {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const open = new WeakSet<HTMLElement>();
  proto.showPopover = function (this: HTMLElement) {
    open.add(this);
  };
  proto.hidePopover = function (this: HTMLElement) {
    open.delete(this);
    this.dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" }));
  };
  const orig = HTMLElement.prototype.matches;
  HTMLElement.prototype.matches = function (this: HTMLElement, sel: string) {
    if (sel === ":popover-open") return open.has(this);
    return orig.call(this, sel);
  };
  (globalThis as { CSS?: unknown }).CSS ??= {};
  (CSS as unknown as { supports: () => boolean }).supports = () => true;
  return () => {
    HTMLElement.prototype.matches = orig;
  };
}

const lastToast = () => useStore.getState().appToasts.at(-1) as { message: string; tone?: string; actions?: { label: string; onClick: () => void }[] };

describe("MoveMenu — Move to topic… on a user message", () => {
  let h: Harness | null = null;
  let restore: () => void;
  beforeEach(() => {
    resetTopicsStore();
    restore = installPopoverShim();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
    restore();
  });

  const topics = [topic("A", { title: "Fix the quote PDF", status: "inProgress" }), topic("B", { title: "Brainstorm pricing", status: "open" }), topic("D", { title: "Done one", status: "done" })];

  async function open(over: Record<string, unknown> = {}, mem = {}) {
    installMockApi({
      topicsThread: () => Promise.resolve(thread(topics)),
      topicsMembership: () => Promise.resolve(membership({ messages: { u1: "A" }, ...mem })),
      ...over,
    });
    resetStore();
    await readTopics("ses_chat");
    h = mount(<MoveMenu sessionId="ses_chat" messageId="u1" />);
    await act(async () => h!.container.querySelector<HTMLButtonElement>('[data-testid="topic-move-trigger"]')!.click());
    await h.flush();
  }
  const items = () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid="topic-move-item"]')];

  it("lists the active topics (not done ones) and 'No topic (plain chat)'; the current place is marked and not choosable", async () => {
    await open();
    expect(items().map((i) => i.textContent)).toEqual(["Fix the quote PDFHere now", "Brainstorm pricing", "No topic (plain chat)"]);
    expect(items()[0].getAttribute("aria-disabled")).toBe("true");
    expect(items()[1].getAttribute("aria-disabled")).toBeNull();
  });

  it("is the menu pattern: a popover menu named for its job, items are menuitems, the ⋯ is a haspopup button", async () => {
    await open();
    const menu = document.body.querySelector('[data-testid="topic-move-menu"]')!;
    expect(menu.hasAttribute("popover")).toBe(true);
    expect(menu.getAttribute("role")).toBe("menu");
    expect(items().every((i) => i.getAttribute("role") === "menuitem")).toBe(true);
    const trigger = h!.container.querySelector('[data-testid="topic-move-trigger"]')!;
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("choosing a topic moves the message, then toasts 'Moved to <title>' with Undo; Undo takes it back and says so", async () => {
    const move = vi.fn(() => Promise.resolve({ ok: true, undoToken: "tok1", fromTopicId: "A", toTopicId: "B" }));
    const undo = vi.fn(() => Promise.resolve({ ok: true }));
    await open({ topicsMove: move, topicsUndoMove: undo });
    await act(async () => items()[1].click());
    await h!.flush();
    expect(move).toHaveBeenCalledWith({ sessionId: "ses_chat", messageId: "u1", toTopicId: "B" });
    expect(lastToast().message).toBe("Moved to Brainstorm pricing");
    expect(lastToast().actions![0].label).toBe("Undo");
    await act(async () => lastToast().actions![0].onClick());
    await h!.flush();
    expect(undo).toHaveBeenCalledWith({ undoToken: "tok1" });
    expect(lastToast().message).toBe("Move undone");
  });

  it("'No topic (plain chat)' moves to null and says 'Moved to plain chat'", async () => {
    const move = vi.fn(() => Promise.resolve({ ok: true, undoToken: "t", fromTopicId: "A", toTopicId: null }));
    await open({ topicsMove: move });
    await act(async () => items()[2].click());
    await h!.flush();
    expect(move).toHaveBeenCalledWith({ sessionId: "ses_chat", messageId: "u1", toTopicId: null });
    expect(lastToast().message).toBe("Moved to plain chat");
  });

  it("the current place is not a move", async () => {
    const move = vi.fn();
    await open({ topicsMove: move });
    await act(async () => items()[0].click());
    expect(move).not.toHaveBeenCalled();
  });

  it("a refused move shows the box's own sentence as an error toast (no Undo)", async () => {
    await open({ topicsMove: () => Promise.resolve({ ok: false, error: "That topic isn't in this chat any more" }) });
    await act(async () => items()[1].click());
    await h!.flush();
    expect(lastToast()).toMatchObject({ tone: "error", message: "That topic isn't in this chat any more" });
    expect(lastToast().actions).toBeUndefined();
  });

  it("a move that throws is an error toast, not silence", async () => {
    await open({ topicsMove: () => Promise.reject(new Error("offline")) });
    await act(async () => items()[1].click());
    await h!.flush();
    expect(lastToast()).toMatchObject({ tone: "error", message: "Couldn't move the message: offline" });
  });

  it("a refused undo says why", async () => {
    const move = () => Promise.resolve({ ok: true, undoToken: "t", fromTopicId: "A", toTopicId: "B" });
    await open({ topicsMove: move, topicsUndoMove: () => Promise.resolve({ ok: false, error: "This move can't be undone any more" }) });
    await act(async () => items()[1].click());
    await h!.flush();
    await act(async () => lastToast().actions![0].onClick());
    await h!.flush();
    expect(lastToast()).toMatchObject({ tone: "error", message: "This move can't be undone any more" });
  });

  it("an older box says it can't sort messages into topics (never a silent success)", async () => {
    // the real httpApi answer for an unknown channel; here the same sentence arrives as a refusal
    await open({ topicsMove: () => Promise.resolve({ ok: false, error: "This box can't sort messages into topics yet. Update the box to use topics." }) });
    await act(async () => items()[1].click());
    await h!.flush();
    expect(lastToast().tone).toBe("error");
  });

  it("keyboard: ArrowDown / ArrowUp / Home / End move between the choosable items; Esc closes and returns focus to the ⋯", async () => {
    await open();
    const menu = document.body.querySelector<HTMLElement>('[data-testid="topic-move-menu"]')!;
    const choosable = items().filter((i) => i.getAttribute("aria-disabled") !== "true");
    choosable[0].focus();
    const press = (key: string) => act(() => void menu.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    press("ArrowDown");
    expect(document.activeElement).toBe(choosable[1]);
    press("ArrowDown"); // wraps
    expect(document.activeElement).toBe(choosable[0]);
    press("ArrowUp"); // wraps back
    expect(document.activeElement).toBe(choosable[1]);
    press("Home");
    expect(document.activeElement).toBe(choosable[0]);
    press("End");
    expect(document.activeElement).toBe(choosable[1]);
    // Esc closes the popover natively; the toggle handler returns focus to the ⋯
    act(() => menu.dispatchEvent(Object.assign(new Event("toggle", { bubbles: false }), { newState: "closed" })));
    expect(document.activeElement).toBe(h!.container.querySelector('[data-testid="topic-move-trigger"]'));
  });

  it("draws nothing without a project-chat thread (an older box, or another chat)", async () => {
    installMockApi({ topicsThread: () => Promise.resolve({ supported: false }), topicsMembership: () => Promise.resolve({ supported: false }) });
    await readTopics("ses_chat");
    h = mount(<MoveMenu sessionId="ses_chat" messageId="u1" />);
    expect(h.container.querySelector('[data-testid="topic-move-trigger"]')).toBeNull();
  });
});
