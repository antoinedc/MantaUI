// @vitest-environment jsdom
//
// A7.1 — "Update dev…" (and Update on a Team row, and New agent) open Manta's conversation with the words typed and the cursor at the end, and send nothing. The first group is the helper against the
// store; the second mounts the real chat panel the way App does (the store's seed handed to the panel for its own session) and reads the message box.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { ChatPanel } from "../ChatPanel";
import { FOCUS_COMPOSER_EVENT } from "../composerFocus";
import { installDialogPolyfill, installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { useStore } from "../store";

const opened = vi.hoisted(() => ({ chatWindow: vi.fn<(tmux: string, index: number) => Promise<void>>() }));
vi.mock("../agents/useOpenTask", async (importOriginal) => ({ ...(await importOriginal<typeof import("../agents/useOpenTask")>()), openChatWindow: opened.chatWindow }));

import { NEW_AGENT_PROMPT, updatePrompt } from "./teamRows";
import { openMantaWith } from "./updateAgent";

const MANTA_WINDOW = { index: 2, name: "Manta", active: true, paneCurrentPath: "/home/dev/.manta/agents/manta/home", opencodeSessionId: "ses_manta" };

function seedStore(windows: unknown[] = [MANTA_WINDOW]) {
  act(() => {
    useStore.setState({ projects: [{ tmuxSession: "manta-agents", defaultCwd: "/x", attached: false, windows }] as never, seedPrompt: null });
  });
}

describe("A7.1 openMantaWith", () => {
  let api: MockApi;
  beforeEach(() => {
    resetStore({ jobs: {}, jobSkew: {} } as never);
    opened.chatWindow.mockReset().mockResolvedValue(undefined);
    ({ api } = installMockApi({ agentsOpenChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 2 }) }));
    seedStore();
  });

  it("opens Manta's own conversation, seeds exactly 'Update dev to ' for that conversation and asks for the cursor in its box", async () => {
    const focus = vi.fn();
    window.addEventListener(FOCUS_COMPOSER_EVENT, focus);
    await openMantaWith("manta", updatePrompt("dev"));
    window.removeEventListener(FOCUS_COMPOSER_EVENT, focus);
    expect(api.calls.agentsOpenChat).toEqual([[{ slug: "manta" }]]); // the lead's current conversation, not a new one
    expect(opened.chatWindow).toHaveBeenCalledWith("manta-agents", 2);
    expect(useStore.getState().seedPrompt).toEqual({ sid: "ses_manta", text: "Update dev to " });
    expect(focus).toHaveBeenCalledTimes(1);
    expect((focus.mock.calls[0][0] as CustomEvent).detail).toEqual({ sessionId: "ses_manta" });
  });

  it("sends nothing and starts nothing: the only box call is opening the conversation", async () => {
    await openMantaWith("manta", NEW_AGENT_PROMPT);
    expect(Object.keys(api.calls)).toEqual(["agentsOpenChat"]);
    expect(useStore.getState().seedPrompt?.text).toBe("Create an agent that ");
  });

  it("the words name the agent by its slug", () => {
    expect(updatePrompt("tech-lead")).toBe("Update tech-lead to ");
  });

  it("says why when the conversation has no session to type in, and types nothing", async () => {
    seedStore([{ ...MANTA_WINDOW, opencodeSessionId: undefined }]);
    await expect(openMantaWith("manta", updatePrompt("dev"))).rejects.toThrow(/no session/i);
    expect(useStore.getState().seedPrompt).toBeNull();
  });

  it("says why when the box can't open it, and types nothing", async () => {
    installMockApi({ agentsOpenChat: () => Promise.reject(new Error("opencode is not running")) });
    await expect(openMantaWith("manta", updatePrompt("dev"))).rejects.toThrow("opencode is not running");
    expect(useStore.getState().seedPrompt).toBeNull();
  });
});

describe("A7.1 in the real chat panel", () => {
  beforeAll(installDialogPolyfill);
  let h: Harness | null = null;
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    h?.unmount();
    h = null;
    document.body.innerHTML = "";
  });

  // what App does: the store's seed goes to the panel of its own session
  function AsApp() {
    const seedPrompt = useStore((s) => s.seedPrompt);
    return <ChatPanel sessionId="ses_manta" tmuxSession="manta-agents" windowIndex={2} cwd="/x" isActive projectName="manta-agents" winName="Manta" artifactsOpen={false} onToggleArtifacts={() => {}} seedPrompt={seedPrompt?.sid === "ses_manta" ? seedPrompt : undefined} />;
  }

  it("the message box holds 'Update dev to ', is focused, has the cursor at the end, and nothing was sent", async () => {
    const { api } = installMockApi({ opencodeMessages: () => Promise.resolve([]), agentsOpenChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 2 }) });
    resetStore({ jobs: {}, jobSkew: {} } as never);
    opened.chatWindow.mockReset().mockResolvedValue(undefined);
    seedStore();
    h = mount(<AsApp />);
    await h.flush();
    await h.flush();
    await h.flush();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await act(async () => {
      await openMantaWith("manta", updatePrompt("dev"));
      await new Promise((r) => setTimeout(r, 50)); // the focus waits one animation frame
    });
    const box = h.container.querySelector("textarea") as HTMLTextAreaElement;
    expect(box.value).toBe("Update dev to ");
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([14, 14]);
    expect(Object.keys(api.calls).filter((k) => /send|prompt|command/i.test(k))).toEqual([]);
  });

  async function openWithDraft(draft: string, words = updatePrompt("dev")) {
    installMockApi({ opencodeMessages: () => Promise.resolve([]), agentsOpenChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 2 }) });
    resetStore({ jobs: {}, jobSkew: {} } as never);
    opened.chatWindow.mockReset().mockResolvedValue(undefined);
    seedStore();
    h = mount(<AsApp />);
    await h.flush();
    await h.flush();
    await h.flush();
    const box = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
    if (draft) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(box(), draft);
        box().dispatchEvent(new Event("input", { bubbles: true }));
      });
      await h.flush();
    }
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await act(async () => {
      await openMantaWith("manta", words);
      await new Promise((r) => setTimeout(r, 50));
    });
    return box();
  }

  it("a draft already in the box is kept: the words go on a new line after it, with the cursor at the end", async () => {
    const box = await openWithDraft("half typed");
    expect(box.value).toBe("half typed\nUpdate dev to ");
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([box.value.length, box.value.length]);
  });

  it("pressing Update twice does not double the words", async () => {
    const box = await openWithDraft("half typed");
    await act(async () => {
      await openMantaWith("manta", updatePrompt("dev"));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(box.value).toBe("half typed\nUpdate dev to ");
  });
});
