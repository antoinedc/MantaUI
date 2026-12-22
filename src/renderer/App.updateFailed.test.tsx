// @vitest-environment jsdom
//
// A box update that fails after the server already answered "ok" (slow download, disk full, a new Node that can't start)
// reaches the app as a `serverUpdateFailed` event: the in-flight bar must give way to the reason.

import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { installCanvasStub, installMockApi, resetStore, mount, type Harness } from "./testHarness";
import { useStore } from "./store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();

const { App } = await import("./App");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";

describe("App — a box update that fails after the server answered ok", () => {
  let h: Harness | null = null;

  afterEach(() => {
    h?.unmount();
    h = null;
  });

  function click(label: string): void {
    const button = [...document.querySelectorAll("button")].reverse().find((b) => b.textContent?.trim() === label);
    if (!button) throw new Error(`no "${label}" button`);
    act(() => button.click());
  }

  it("ends the in-flight bar and shows why the update failed", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mantaPreload = null;
    let fail: ((p: { error: string }) => void) | null = null;
    const { api } = installMockApi({
      serverUpdateApply: () => Promise.resolve({ ok: true }),
      onServerUpdateFailed: (cb: (p: { error: string }) => void) => {
        fail = cb;
        return () => {};
      },
    });
    resetStore();
    act(() => {
      useStore.setState({
        loaded: true,
        onboardingForced: false,
        serverUrl: `https://${VALID_BOX}.boxes.mantaui.com`,
        boxId: VALID_BOX,
        boxToken: VALID_BOX,
        projects: [],
        activeProjectName: null,
        activeWindowByProject: {},
      });
    });
    h = mount(<App />);
    await h.flush();
    act(() => {
      useStore.getState().setUpdateTargets([
        { id: "server", label: "Server", current: "1.0.0", latest: "1.0.1", available: true, ok: true, manual: false, disruption: "reconnect" },
      ]);
    });
    click("Update"); // the banner
    click("Update"); // the "Update everything?" confirm
    await h.flush();
    expect(api.calls.serverUpdateApply).toHaveLength(1);
    expect(useStore.getState().updatingTargetId).toBe("server");

    act(() => fail?.({ error: "self-update: download failed" }));
    await h.flush();

    expect(h.text()).toContain("Update failed: self-update: download failed");
    expect(h.text()).not.toContain("Updating…");
    expect(useStore.getState().updatingTargetId).toBeNull();
  });
});
