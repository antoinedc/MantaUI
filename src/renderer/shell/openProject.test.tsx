// @vitest-environment jsdom
//
// Opening a project's conversation and Manta's own from the new shell (UI build plan rows 1–3): the box picks the window, the store selects it (which closes whatever page was over it), and a failure
// is thrown as a sentence for the caller to show. The project last opened is remembered for the rail's selected row.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { openFailure, openManta, openProject, useOpenedProject } from "./openProject";

function Probe() {
  const o = useOpenedProject();
  return <span data-testid="o">{o ? `${o.slug}:${o.tmuxSession}:${o.windowIndex}` : "none"}</span>;
}

describe("openProject / openManta", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let activateWindow: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetStore();
    activateWindow = vi.fn(() => Promise.resolve());
    useStore.setState({ refresh: (() => Promise.resolve()) as never, activateWindow: activateWindow as never, projects: [{ tmuxSession: "envie", defaultCwd: "~", windows: [{ index: 3, name: "Manta" }], attached: false } as never, { tmuxSession: "manta-agents", defaultCwd: "~", windows: [{ index: 0, name: "Manta" }], attached: false } as never] });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("a project: the box names its conversation's window, the store selects it, and the rail is told", async () => {
    ({ api } = installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 3 }) }));
    h = mount(<Probe />);
    await openProject("envie");
    await h.flush();
    expect(api.calls.agentsOpenProjectChat.at(-1)![0]).toEqual({ project: "envie" });
    expect(activateWindow).toHaveBeenCalledWith("envie", 3);
    expect(h.container.querySelector('[data-testid="o"]')!.textContent).toBe("envie:envie:3");
  });

  it("a conversation the box names that did not appear is an error, not a silent no-op", async () => {
    installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 9 }) });
    await expect(openProject("envie")).rejects.toThrow("its chat window did not appear — try again");
    expect(activateWindow).not.toHaveBeenCalled();
  });

  it("a refusal from the box is thrown as it is", async () => {
    installMockApi({ agentsOpenProjectChat: () => Promise.reject(new Error("That project's folder couldn't be found")) });
    await expect(openProject("envie")).rejects.toThrow("That project's folder couldn't be found");
  });

  it("Manta's own conversation: the lead's newest, selected; no project is remembered", async () => {
    ({ api } = installMockApi({ agentsOpenChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 0 }), agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 3 }) }));
    h = mount(<Probe />);
    await openProject("envie");
    await openManta("manta");
    await h.flush();
    expect(api.calls.agentsOpenChat.at(-1)![0]).toEqual({ slug: "manta" });
    expect(activateWindow).toHaveBeenLastCalledWith("manta-agents", 0);
    expect(h.container.querySelector('[data-testid="o"]')!.textContent).toBe("none");
  });

  it("openFailure words the toast", () => {
    expect(openFailure("Envie", new Error("its folder couldn't be found."))).toBe("Couldn’t open Envie: its folder couldn't be found.");
    expect(openFailure("Envie", "")).toBe("Couldn’t open Envie: Something went wrong.");
  });

});
