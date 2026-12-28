// @vitest-environment jsdom
//
// Terminal mode is hidden (docs/superpowers/specs/2026-12-23-hide-terminal-mode.md): no action leads to a terminal, a conversation last left in Terminal or an AI CLI shows its chat, and a window
// with no conversation gets a sentence, not a terminal. Drives the real <App/>; the chat panel and the terminal are stubs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installCanvasStub, installMockApi, mount, resetStore, type Harness, type MockApi } from "./testHarness";
import { useStore } from "./store";
import { NO_CONVERSATION_GRACE_MS } from "./NoConversationNotice";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();

vi.mock("./ChatPanel", () => ({ ChatPanel: (p: { sessionId: string }) => <div data-testid={`chat-${p.sessionId}`} /> }));
vi.mock("./Terminal", () => ({ Terminal: () => <div data-testid="terminal" /> }));

const { App } = await import("./App");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";
const win = (index: number, sid: string | null) => ({ index, name: `w${index}`, active: index === 0, paneCurrentPath: "/home/u/proj", opencodeSessionId: sid });
const project = (name: string, windows: ReturnType<typeof win>[]) => ({ tmuxSession: name, defaultCwd: "/home/u/proj", attached: false, windows });

let h: Harness | null = null;
let api: MockApi;
beforeEach(() => {
  localStorage.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).__mantaPreload = null;
  ({ api } = installMockApi({ launchersList: () => Promise.resolve([{ id: "claude", label: "Claude", flags: [] }]) }));
  resetStore();
});
afterEach(() => {
  h?.unmount();
  h = null;
  vi.useRealTimers();
});

const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
async function mountApp(windows: ReturnType<typeof win>[], windowIndex: number) {
  act(() => {
    useStore.setState({
      loaded: true,
      onboardingForced: false,
      serverUrl: `https://${VALID_BOX}.boxes.mantaui.com`,
      boxId: VALID_BOX,
      boxToken: VALID_BOX,
      projects: [project("p", windows)] as never,
      activeProjectName: "p",
      activeWindowByProject: { p: windowIndex },
      status: {},
      liveRunning: {},
    });
  });
  h = mount(<App />);
  await h.flush();
  act(() => useStore.setState((s) => ({ navSeq: s.navSeq + 1 }))); // the app starts on Home; this brings the selected window up
  await h.flush();
}

describe("terminal mode is hidden", () => {
  it.each(["terminal", "tui:claude"])("a conversation last left in %s opens as its chat, with no terminal started and no wait for the installed CLIs", async (saved) => {
    localStorage.setItem("manta:session:ses_a:mode", saved);
    await mountApp([win(0, "ses_a")], 0);
    expect(q('[data-testid="chat-ses_a"]')!.closest<HTMLElement>("div.absolute.inset-0")!.style.display).toBe("block");
    expect(q('[data-testid="terminal"]')).toBeNull();
    expect(api.calls.launchersList ?? []).toHaveLength(0);
    expect(localStorage.getItem("manta:session:ses_a:mode")).toBe(saved); // ignored, not erased
  });

  it("a window with no conversation shows the loading state first, then says how to reach it over SSH; no terminal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await mountApp([win(0, "ses_a"), win(2, null)], 2);
    expect(q('[data-testid="terminal"]')).toBeNull();
    expect(h!.container.textContent).not.toContain("Manta no longer opens terminals");
    await act(async () => void vi.advanceTimersByTime(NO_CONVERSATION_GRACE_MS));
    expect(h!.container.textContent).toContain("Manta no longer opens terminals. This one is still running on your server. To use it, connect over SSH and run:");
    expect(q("code")!.textContent).toBe("tmux attach -t '=p:2'");
    expect(q("code")!.className).toContain("select-text");
    expect(q('button[aria-label="Terminal"]')).toBeNull();
  });

  it("a conversation whose id arrives during the loading state shows the chat and never the sentence", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await mountApp([win(0, "ses_a"), win(1, null)], 1);
    await act(async () => void useStore.setState({ projects: [project("p", [win(0, "ses_a"), win(1, "ses_new")])] as never }));
    await act(async () => void vi.advanceTimersByTime(NO_CONVERSATION_GRACE_MS));
    expect(q('[data-testid="chat-ses_new"]')).not.toBeNull();
    expect(h!.container.textContent).not.toContain("Manta no longer opens terminals");
  });

  it("closing the last chat of a workspace goes Home, not to its terminal", async () => {
    await mountApp([win(0, "ses_a"), win(1, null)], 0);
    expect(q('[data-screen="wm-home"]')).toBeNull();
    await act(async () => useStore.getState().applyProjects([project("p", [win(1, null)])]));
    await h!.flush();
    expect(q('[data-screen="wm-home"]')).not.toBeNull();
    expect(q('[data-testid="terminal"]')).toBeNull();
  });
});
