// @vitest-environment jsdom
//
// What a row of Needs you does when the card can't answer it (work/openNeed.ts): one test per kind of row, each against the box calls and the window it ends on.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import { installMockApi, resetStore } from "../testHarness";
import { openNeedAction } from "./openNeed";

const project = (tmuxSession: string, windows: Array<{ index: number; sid: string | null }>) =>
  ({ tmuxSession, defaultCwd: "/x", attached: false, windows: windows.map((w) => ({ index: w.index, name: `w${w.index}`, active: false, paneCurrentPath: "/x", opencodeSessionId: w.sid })) }) as never;

describe("openNeedAction", () => {
  const activateWindow = vi.fn(async () => {});
  const refresh = vi.fn(async () => {});

  beforeEach(() => {
    resetStore();
    activateWindow.mockClear();
    refresh.mockClear();
    useStore.setState({ projects: [project("envie", [{ index: 0, sid: "ses_manta" }, { index: 2, sid: "ses_parent" }]), project("capo", [{ index: 1, sid: "ses_mine" }])], activateWindow, refresh } as never);
  });

  it("team: the Team page opens", async () => {
    installMockApi();
    const openTeam = vi.fn();
    await openNeedAction({ kind: "team" }, openTeam);
    expect(openTeam).toHaveBeenCalledTimes(1);
    expect(activateWindow).not.toHaveBeenCalled();
  });

  it("session: the chat that is that session's window is selected (after the tree is re-read)", async () => {
    installMockApi();
    await openNeedAction({ kind: "session", sessionId: "ses_parent" }, vi.fn());
    expect(refresh).toHaveBeenCalled();
    expect(activateWindow).toHaveBeenCalledWith("envie", 2);
  });

  it("session: another project's chat is found in its own project", async () => {
    installMockApi();
    await openNeedAction({ kind: "session", sessionId: "ses_mine" }, vi.fn());
    expect(activateWindow).toHaveBeenCalledWith("capo", 1);
  });

  it("session: a chat nobody has a window for is opened again by the box, in a new window that is selected", async () => {
    const { api } = installMockApi({ agentsOpenSessionChat: () => Promise.resolve({ tmuxSession: "leasebot", windowIndex: 5 }) });
    useStore.setState({ projects: [project("leasebot", [{ index: 0, sid: "ses_other" }, { index: 5, sid: null }])] } as never);
    await openNeedAction({ kind: "session", sessionId: "ses_closed" }, vi.fn());
    expect(api.calls.agentsOpenSessionChat[0]).toEqual([{ sessionId: "ses_closed" }]);
    expect(activateWindow).toHaveBeenCalledWith("leasebot", 5);
  });

  it("session: a chat that no longer exists throws the box's sentence (the toast), and selects nothing", async () => {
    installMockApi({ agentsOpenSessionChat: () => Promise.reject(new Error("That conversation no longer exists, so its question is dropped")) });
    await expect(openNeedAction({ kind: "session", sessionId: "ses_gone" }, vi.fn())).rejects.toThrow(/no longer exists, so its question is dropped/);
    expect(activateWindow).not.toHaveBeenCalled();
  });

  it("agent-chat: the box opens the agent's conversation and its window is selected", async () => {
    const { api } = installMockApi({ agentsOpenChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }) });
    await openNeedAction({ kind: "agent-chat", slug: "tech-lead" }, vi.fn());
    expect(api.calls.agentsOpenChat[0]).toEqual([{ slug: "tech-lead" }]);
    expect(activateWindow).toHaveBeenCalledWith("envie", 0);
  });

  it("session with a fallback: a conversation no window has opens the agent's conversation instead", async () => {
    const { api } = installMockApi({ agentsOpenChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }) });
    await openNeedAction({ kind: "session", sessionId: "ses_gone", fallbackSlug: "dev" }, vi.fn());
    expect(api.calls.agentsOpenChat[0]).toEqual([{ slug: "dev" }]);
    expect(activateWindow).toHaveBeenCalledWith("envie", 0);
  });

  it("project-chat: the box opens Manta's conversation in the project", async () => {
    const { api } = installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }) });
    await openNeedAction({ kind: "project-chat", project: "envie" }, vi.fn());
    expect(api.calls.agentsOpenProjectChat[0]).toEqual([{ project: "envie" }]);
    expect(activateWindow).toHaveBeenCalledWith("envie", 0);
  });

  it("job: the task's session is opened through the box and selected; a refusal is thrown as a sentence", async () => {
    const { api } = installMockApi({ delegateOpenSession: () => Promise.resolve({ ok: true, tmuxSession: "envie", windowIndex: 2 }) });
    await openNeedAction({ kind: "job", jobId: "job_1" }, vi.fn());
    expect(api.calls.delegateOpenSession[0]).toEqual([{ jobId: "job_1" }]);
    expect(activateWindow).toHaveBeenCalledWith("envie", 2);
    installMockApi({ delegateOpenSession: () => Promise.resolve({ ok: false, error: "That task has no session." }) });
    await expect(openNeedAction({ kind: "job", jobId: "job_2" }, vi.fn())).rejects.toThrow("That task has no session.");
  });
});
