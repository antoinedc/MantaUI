// @vitest-environment jsdom
//
// A6.3: "Show where it started" scrolls the conversation to the message the task began from and rings it for 2.4 s. The task panel publishes the message (`requestShowWhere`, showWhere.ts); the
// mounted <ChatPanel> is the half under test: the jump (detaching the follow, the same one ⌘F uses), the ring on the message's row, its end after 2.4 s, and the sentence when the message is older
// than what is loaded. Expected values are the plan's (2.4 s) and the mockup's `.me.hl`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { ChatPanel } from "../ChatPanel";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { requestShowWhere } from "./showWhere";
import { SHOW_WHERE_CLASS, SHOW_WHERE_MS } from "./useShowWhereScroll";

const SID = "ses_test";
const PROPS = { sessionId: SID, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true };
const msg = (id: string, role: "user" | "assistant", body: string, created: number) => ({
  info: { id, sessionID: SID, role, time: { created, completed: created + 1 } },
  parts: [{ type: "text", id: `p_${id}`, messageID: id, text: body }],
});
const TRANSCRIPT = [msg("msg_ask", "user", "also log those measurements in posthog", 1), msg("msg_reply", "assistant", "Yes, I created the task.", 2)];

let h: Harness | null = null;
beforeEach(() => {
  installMockApi({ opencodeMessages: () => Promise.resolve(TRANSCRIPT as never) });
  resetStore({ appToasts: [] });
});
afterEach(() => {
  vi.useRealTimers();
  h?.unmount();
  h = null;
});

const row = (id: string) => h!.container.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
const jumpShown = () => h!.container.querySelector<HTMLElement>(".manta-jump-latest")!.dataset.shown;

async function mountChat() {
  h = mount(<ChatPanel {...PROPS} />);
  await h.flush();
  expect(row("msg_ask")).not.toBeNull(); // the message is drawn, so the ring has something to land on
  expect(jumpShown()).toBe("false");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe("A6.3 Show where it started, in the conversation", () => {
  it("scrolls to the message the task started from and rings it for 2.4 s, then lets go", async () => {
    await mountChat();
    act(() => requestShowWhere({ sessionId: SID, messageId: "msg_ask" }));
    await advance(400); // the panel has just been selected: the jump waits a moment for it to paint
    expect(jumpShown()).toBe("true"); // the jump ran: the transcript is detached from the tail
    expect(row("msg_ask")!.classList.contains(SHOW_WHERE_CLASS)).toBe(true);
    expect(row("msg_reply")!.classList.contains(SHOW_WHERE_CLASS)).toBe(false);
    await advance(SHOW_WHERE_MS - 600);
    expect(row("msg_ask")!.classList.contains(SHOW_WHERE_CLASS)).toBe(true); // still ringed just before 2.4 s
    await advance(400);
    expect(row("msg_ask")!.classList.contains(SHOW_WHERE_CLASS)).toBe(false); // let go after it
    expect(SHOW_WHERE_MS).toBe(2400);
  });

  it("rings again when the same message is asked for a second time", async () => {
    await mountChat();
    act(() => requestShowWhere({ sessionId: SID, messageId: "msg_ask" }));
    await advance(SHOW_WHERE_MS + 600);
    expect(row("msg_ask")!.classList.contains(SHOW_WHERE_CLASS)).toBe(false);
    act(() => requestShowWhere({ sessionId: SID, messageId: "msg_ask" }));
    await advance(400);
    expect(row("msg_ask")!.classList.contains(SHOW_WHERE_CLASS)).toBe(true);
  });

  it("says so when the message is older than what is loaded, and rings nothing", async () => {
    await mountChat();
    act(() => requestShowWhere({ sessionId: SID, messageId: "msg_gone" }));
    await advance(400);
    expect(useStore.getState().appToasts.map((t) => t.message)).toEqual([expect.stringContaining("older than what is loaded")]);
    expect(h!.container.querySelector(`.${SHOW_WHERE_CLASS}`)).toBeNull();
  });

  it("ignores a message asked for in another conversation", async () => {
    await mountChat();
    act(() => requestShowWhere({ sessionId: "ses_other", messageId: "msg_ask" }));
    await advance(400);
    expect(jumpShown()).toBe("false");
    expect(h!.container.querySelector(`.${SHOW_WHERE_CLASS}`)).toBeNull();
    expect(useStore.getState().appToasts).toEqual([]);
  });
});
