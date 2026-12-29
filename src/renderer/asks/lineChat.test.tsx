// @vitest-environment jsdom
// A line's conversation is the chat view: what differs is its header, who the text box says it is to, and that Escape there leaves it.
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes";
import { ChatPanel } from "../ChatPanel";
import type { NeedsYou, NeedsYouItemWait } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { needsData, wait } from "../work/homeFixtures";
import { linePlaceholder } from "./model";
import { emitStreamAndFlush, installMockApi, mount, resetStore, type Harness } from "../testHarness";

const SID = "ses_line";
let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
});

describe("a line's conversation", () => {
  it("has the line's header, says To:, and Escape does not stop the run", async () => {
    const abort = vi.fn(async () => {});
    const { bus } = installMockApi({ opencodeAbort: abort });
    resetStore();
    const onBack = vi.fn();
    const askLine = { title: "Slow calendar on phones", state: "running" as const, placeholder: "Reply, or say what to change…", uploadProject: "harbor", onBack, line: { ...EXAMPLE_ASKS_LIST.asks[1], runs: [] }, project: "harbor", show: vi.fn() };
    h = mount(<ChatPanel sessionId={SID} tmuxSession={null} windowIndex={null} cwd="/x" isActive askLine={askLine} />);
    await h.flush();
    await emitStreamAndFlush(bus, h, { sub: "running", sessionId: SID, payload: { running: true } });
    expect(h.container.querySelector("h3")?.textContent).toBe("Slow calendar on phones");
    expect(h.text()).toContain("To: Slow calendar on phones");
    const box = h.container.querySelector("textarea")!;
    await act(async () => void box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(abort).not.toHaveBeenCalled();
    [...h.container.querySelectorAll("button")].find((b) => b.textContent === "Back to Manta")!.click();
    expect(onBack).toHaveBeenCalled();
  });

  it.each([
    [{ dropped: true }, "Dropped"],
    [{}, "Done"],
  ])("says in its header pill whether a finished line was dropped (%o)", async (over, word) => {
    installMockApi({});
    resetStore();
    const line = { ...EXAMPLE_ASKS_LIST.asks[1], state: "earlier" as const, runs: [], ...over };
    const askLine = { title: line.title, state: line.state, placeholder: "", uploadProject: null, onBack: vi.fn(), line, project: "harbor", show: vi.fn() };
    h = mount(<ChatPanel sessionId={SID} tmuxSession={null} windowIndex={null} cwd="/x" isActive askLine={askLine} />);
    await h.flush();
    expect(h.container.querySelector(".asks-pill")?.textContent).toBe(word);
  });
});

describe("a line's questions held on work items", () => {
  const read = (itemWaits: NeedsYouItemWait[]): AgentsRead<NeedsYou> => ({
    data: needsData({ itemWaits, count: itemWaits.length }), error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(async () => {}),
  });
  // a line's conversation always holds at least its brief (an empty one shows the welcome line and no tail)
  const opencodeMessages = async () => [{ info: { id: "msg_1", role: "user" as const, time: { created: 1 }, sessionID: SID }, parts: [{ id: "p1", messageID: "msg_1", type: "text", text: "Do it" }] }];
  const mine = wait({ waitId: "itm_1", itemId: "itm_1", question: "Sell them online or in the shop?", options: ["Online", "In the shop"], recommended: "Online" });
  const other = wait({ waitId: "itm_2", itemId: "itm_2", question: "Another line's question?" });
  const panel = (needs: AgentsRead<NeedsYou>, held: string[] | undefined) => {
    const line = { ...EXAMPLE_ASKS_LIST.asks[1], state: "needs" as const, runs: [], held };
    const askLine = { title: line.title, state: line.state, placeholder: "", uploadProject: null, onBack: vi.fn(), line, project: "harbor", show: vi.fn(), needs };
    return <ChatPanel sessionId={SID} tmuxSession={null} windowIndex={null} cwd="/x" isActive askLine={askLine} />;
  };

  it("shows Home's card for its own items only, answers it there, and drops it once the read does", async () => {
    const answer = vi.fn(async () => ({ ok: true as const, route: "resume" }));
    installMockApi({ agentsItemWaitAnswer: answer, opencodeMessages });
    resetStore();
    const needs = read([mine, other]);
    h = mount(panel(needs, ["itm_1"]));
    await h.flush();
    expect(h.container.querySelectorAll('[data-testid="wm-decision"]')).toHaveLength(1);
    expect(h.text()).toContain("Sell them online or in the shop?");
    expect(h.text()).not.toContain("Another line's question?");
    expect(h.container.querySelector('[data-testid="wm-needs"] h2')).toBeNull(); // no heading in a chat: the cards alone
    const go = [...h.container.querySelectorAll("button")].find((b) => b.textContent === "Go with “Online”")!;
    await act(async () => void go.click());
    expect(answer).toHaveBeenCalledWith({ waitId: "itm_1", holdSeq: mine.holdSeq, choice: "Online" });
    expect(needs.reload).toHaveBeenCalled();
    expect(h.text()).toContain("Answer sent");
  });

  it("has no card once it was answered somewhere else", async () => {
    installMockApi({ opencodeMessages });
    resetStore();
    h = mount(panel(read([mine]), ["itm_1"]));
    await h.flush();
    expect(h.container.querySelector('[data-testid="wm-decision"]')).not.toBeNull();
    h.rerender(panel(read([]), ["itm_1"]));
    await h.flush();
    expect(h.container.querySelector('[data-testid="wm-decision"]')).toBeNull();
  });

  it("asks for no answer in the text box, which doesn't reach the item", () => {
    const question = { id: "itm_1", text: "Where?" };
    expect(linePlaceholder({ state: "needs", question })).toBe("Answer in your own words…");
    expect(linePlaceholder({ state: "needs", question: { ...question, held: true } })).toBe("Reply, or say what to change…");
  });
});
