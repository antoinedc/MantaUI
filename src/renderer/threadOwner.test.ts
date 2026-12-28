import { afterEach, describe, expect, it, vi } from "vitest";
import { useStore } from "./store";
import { findConversationOwner } from "./threadOwner";

const threadGet = vi.fn(async () => ({ threadId: "old", liveSessionId: "live", parts: [], handoff: null }));

function box(capabilities: string[]) {
  vi.stubGlobal("window", { api: { threadGet } });
  useStore.setState({
    projects: [{ tmuxSession: "proj", defaultCwd: "/x", windows: [{ index: 3, opencodeSessionId: "live" }] }] as never,
    boxCapabilities: { state: "loaded", ids: capabilities, loadedOnce: true },
  });
}

describe("findConversationOwner (a link that carries a replaced session id)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    threadGet.mockClear();
  });

  it("finds the window of the session the conversation lives in now", async () => {
    box(["handoff-thread-1"]);
    expect(await findConversationOwner("old")).toMatchObject({ tmuxSession: "proj", windowIndex: 3 });
  });

  it("asks nothing when a window shows the session, and nothing of an older box", async () => {
    box(["handoff-thread-1"]);
    expect(await findConversationOwner("live")).toMatchObject({ windowIndex: 3 });
    box([]);
    expect(await findConversationOwner("old")).toBeNull();
    expect(threadGet).not.toHaveBeenCalled();
  });

  it("fails loudly when the box can't be asked", async () => {
    box(["handoff-thread-1"]);
    threadGet.mockRejectedValueOnce(new Error("offline"));
    await expect(findConversationOwner("old")).rejects.toThrow("offline");
  });
});
