// @vitest-environment jsdom
//
// A click on a desktop notification, through the real <App/>: with side chats off nothing is read first; with them on it opens the line.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { EXAMPLE_ASKS_LIST } from "../shared/askTypes";
import type { AppConfig, DesktopNotifyPayload } from "../shared/types";
import { installCanvasStub, installMockApi, mount, type Harness } from "./testHarness";
import { useStore } from "./store";
import { prepareApp } from "./work/appTestSupport";
import { countsData, homeData } from "./work/homeFixtures";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");

const SESSION = "ses_line";
const line = { ...EXAMPLE_ASKS_LIST.asks[0], question: undefined, open: { sessionId: SESSION, cwd: "/x" } };

describe("App — a click on a desktop notification", () => {
  let h: Harness | null = null;
  let banner: { onclick: (() => void) | null };
  let notify: (p: DesktopNotifyPayload) => void;
  const asksList = vi.fn();
  const workHome = vi.fn();

  beforeEach(() => {
    prepareApp();
    vi.clearAllMocks();
    asksList.mockImplementation(async () => ({ ...EXAMPLE_ASKS_LIST, asks: [line] }));
    workHome.mockImplementation(async () => homeData());
    vi.spyOn(window, "focus").mockImplementation(() => {});
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        onclick: (() => void) | null = null;
        constructor() {
          banner = this;
        }
      },
    );
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.unstubAllGlobals();
  });

  /** The app with side chats on for `lineProjects`, then one notification of a conversation, clicked. */
  async function click(lineProjects: string[]) {
    installMockApi({
      apiVersion: () => Promise.resolve({ capabilities: ["work-reads-1"] }),
      workCounts: () => Promise.resolve(countsData()),
      workHome,
      asksList,
      agentsList: () => Promise.resolve([]),
      agentsProjects: () => Promise.resolve([]),
      onDesktopNotify: (cb: (p: DesktopNotifyPayload) => void) => {
        notify = cb;
        return () => {};
      },
    });
    h = mount(<App />);
    for (let i = 0; i < 4; i++) await h.flush();
    act(() => useStore.getState().applyConfig({ ...useStore.getState(), projects: [], asks: { lineProjects } } as unknown as AppConfig));
    await h.flush();
    asksList.mockClear();
    workHome.mockClear();
    // the conversation's window, which is where main's path goes
    act(() => useStore.setState({ projects: [{ tmuxSession: "envie", defaultCwd: "/x", attached: false, windows: [{ index: 3, name: "chat", opencodeSessionId: SESSION, paneCurrentPath: "/x" }] }] as never }));
    act(() => notify({ title: "Done", body: "", tag: "t", sessionId: SESSION } as DesktopNotifyPayload));
    await act(async () => banner.onclick!());
    for (let i = 0; i < 3; i++) await h.flush();
  }
  const openedWindow = () => useStore.getState().activeWindowByProject.envie;
  const toasts = () => JSON.stringify(useStore.getState().appToasts);

  it("with side chats off reads nothing and opens the conversation", async () => {
    await click([]);
    expect(asksList).not.toHaveBeenCalled();
    expect(workHome).not.toHaveBeenCalled();
    expect(openedWindow()).toBe(3);
  });

  it("with side chats on opens the line", async () => {
    await click(["envie"]);
    expect(asksList).toHaveBeenCalledWith({ project: "envie" });
    expect(openedWindow()).not.toBe(3);
  });

  it("with side chats on, a lookup that fails opens the conversation and says nothing about lines", async () => {
    asksList.mockImplementation(async () => {
      throw new Error("box unreachable");
    });
    await click(["envie"]);
    expect(openedWindow()).toBe(3);
    expect(toasts()).not.toContain("line");
  });
});
