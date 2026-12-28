// @vitest-environment jsdom
// A line's conversation is the chat view: what differs is its header, who the text box says it is to, and that Escape there leaves it.
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes";
import { ChatPanel } from "../ChatPanel";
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
