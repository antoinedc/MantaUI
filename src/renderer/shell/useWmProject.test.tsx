// @vitest-environment jsdom
//
// What App's project page needs around `wmView` (UI build plan rows 3 and 5, P2): "Show where it started" opens the conversation a task came from (its window, as the project's) and puts the page on
// its Conversation tab; the page survives selecting its own window and nothing else.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { useShowWhere } from "../work/showWhere";
import { keepWmView, useWmProject } from "./useWmProject";
import { openProject, openSessionWindow, projectWindowIsActive } from "./openProject";
import type { WmView } from "./wmView";

const PROJECTS = [{ tmuxSession: "envie", defaultCwd: "~", windows: [{ index: 0, name: "Manta", opencodeSessionId: "ses_main" }, { index: 4, name: "Reader debugging", opencodeSessionId: "ses_reader" }], attached: false } as never];

let hook: ReturnType<typeof useWmProject>;
let seen: ReturnType<typeof useShowWhere>;
let moveTo: (v: WmView) => void;
function Probe({ initial, wm = true }: { initial: WmView; wm?: boolean }) {
  const [view, setView] = useState<WmView>(initial);
  moveTo = setView;
  hook = useWmProject({ wm, wmView: view, setWmView: setView, blocked: false, activeChatSessionId: null });
  seen = useShowWhere("ses_reader");
  return <span data-testid="v">{JSON.stringify(view)}</span>;
}

describe("the project page's windows", () => {
  let h: Harness | null = null;
  const activate = vi.fn((tmuxSession: string, windowIndex: number) => {
    useStore.setState((s) => ({ activeProjectName: tmuxSession, activeWindowByProject: { ...s.activeWindowByProject, [tmuxSession]: windowIndex }, navSeq: s.navSeq + 1 }));
    return Promise.resolve();
  });
  beforeEach(() => {
    resetStore();
    activate.mockClear();
    useStore.setState({ projects: PROJECTS, activeProjectName: "envie", activeWindowByProject: { envie: 0 }, refresh: (() => Promise.resolve()) as never, activateWindow: activate as never });
    installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }), workHome: () => Promise.resolve({ version: 1, box: { needs: 0, ready: 0, facts: {} }, projects: [{ slug: "envie", name: "Envie", status: "quiet", facts: {}, strip: [] }] }) });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const view = () => JSON.parse(h!.container.querySelector('[data-testid="v"]')!.textContent!);

  it("openSessionWindow selects the window of that conversation and says whether it is the project's own; only the project's own is remembered as the project's", async () => {
    expect(await openSessionWindow("envie", "ses_reader")).toEqual({ own: false }); // a chat the person opened
    expect(activate).toHaveBeenCalledWith("envie", 4);
    expect(projectWindowIsActive("envie")).toBe(false);
    expect(await openSessionWindow("envie", "ses_main")).toEqual({ own: true }); // the one the box names for the project
    expect(activate).toHaveBeenLastCalledWith("envie", 0);
    expect(projectWindowIsActive("envie")).toBe(true);
    expect(projectWindowIsActive("ronda")).toBe(false);
  });

  it("a conversation that is gone is an error and moves nothing; so is a box that can't name the project's own", async () => {
    await expect(openSessionWindow("envie", "ses_gone")).rejects.toThrow("that conversation isn’t open any more");
    expect(activate).not.toHaveBeenCalled();
    installMockApi({ agentsOpenProjectChat: () => Promise.reject(new Error("its folder couldn't be found")) });
    await expect(openSessionWindow("envie", "ses_main")).rejects.toThrow("its folder couldn't be found");
    expect(activate).not.toHaveBeenCalled();
  });

  it("the page is kept when the selected window is the project's own, and closed when it is another one", async () => {
    installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }) });
    await openProject("envie");
    const page: WmView = { page: "project", slug: "envie", tab: "conversation" };
    expect(keepWmView(page)).toBe(page);
    expect(keepWmView({ page: "home" })).toBeNull();
    expect(keepWmView(null)).toBeNull();
    await act(async () => void (await useStore.getState().activateWindow("envie", 4)));
    expect(keepWmView(page)).toBeNull(); // another window of the project is on screen now
  });

  it("Show where it started, from the project's own conversation: its window is selected, the page goes to its Conversation tab and the message is published for the transcript", async () => {
    h = mount(<Probe initial={{ page: "project", slug: "envie", tab: "overview" }} />);
    await h.flush();
    await act(async () => hook.showWhere("envie", { sessionId: "ses_main", messageId: "msg_9" }));
    expect(activate).toHaveBeenCalledWith("envie", 0);
    expect(view()).toEqual({ page: "project", slug: "envie", tab: "conversation" });
    expect(seen).toBeNull(); // published for ses_main, which this probe doesn't watch
  });

  it("from a conversation that is not the project's (a chat the person opened) its window is selected and the project's page closes: that is not the Conversation tab", async () => {
    h = mount(<Probe initial={{ page: "project", slug: "envie", tab: "conversation" }} />);
    await h.flush();
    await act(async () => hook.showWhere("envie", { sessionId: "ses_reader", messageId: "msg_9" }));
    expect(activate).toHaveBeenCalledWith("envie", 4);
    expect(view()).toBeNull();
    expect(seen).toMatchObject({ sessionId: "ses_reader", messageId: "msg_9" }); // the transcript still has the message to show
  });

  it("a conversation that can't be opened throws the sentence and leaves the page where it was", async () => {
    h = mount(<Probe initial={{ page: "project", slug: "envie", tab: "overview" }} />);
    await h.flush();
    await expect(act(async () => hook.showWhere("envie", { sessionId: "ses_gone", messageId: "msg_9" }))).rejects.toThrow("Couldn’t open the conversation: that conversation isn’t open any more.");
    expect(view().tab).toBe("overview");
  });

  it("leaving the project's page ends its visit (what the Overview holds for it); moving between its tabs does not", async () => {
    const { visitOf } = await import("../work/projectVisit");
    h = mount(<Probe initial={{ page: "project", slug: "envie", tab: "overview" }} />);
    await h.flush();
    const visit = visitOf("envie");
    visit.lookedSent = true;
    act(() => moveTo({ page: "project", slug: "envie", tab: "conversation" }));
    expect(visitOf("envie")).toBe(visit); // the same page, another tab
    h.unmount();
    h = null;
    expect(visitOf("envie")).not.toBe(visit); // the page was left
  });

  it("the switch comes on after the first render (the box's capabilities arrive): the name is read then, not never", async () => {
    const page: WmView = { page: "project", slug: "envie", tab: "overview" };
    h = mount(<Probe initial={page} wm={false} />);
    await h.flush();
    expect(hook.name).toBe(""); // not on: no view, nothing asked
    h.rerender(<Probe initial={page} wm />);
    await h.flush();
    expect(hook.name).toBe("Envie");
  });

  it("the name comes from Home's projects, the slug until it has arrived", async () => {
    h = mount(<Probe initial={{ page: "project", slug: "envie", tab: "overview" }} />);
    expect(hook.name).toBe("envie");
    await h.flush();
    expect(hook.name).toBe("Envie");
  });
});
