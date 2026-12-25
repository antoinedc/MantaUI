// @vitest-environment jsdom
//
// The failed-update banner inside the REAL <App/> shell: its button has to act
// on the thing that failed. A failed BOX update is retried (same confirm as
// every box update); a failed DESKTOP update is downloaded by hand.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { installCanvasStub, installMockApi, resetStore, mount, type Harness } from "./testHarness";
import { useStore } from "./store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";
const DMG = "https://mantaui.com/downloads/Manta-latest.dmg";

const button = (text: string): HTMLButtonElement | null =>
  Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === text) ?? null;
const press = (b: HTMLButtonElement | null) => {
  expect(b, "button to press").not.toBeNull();
  act(() => b!.click());
};

describe("failed-update banner in <App/>", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mantaPreload = null;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function mountShell(api: Record<string, unknown>): Promise<void> {
    installMockApi({
      getClientVersion: async () => ({ version: "1.0.0" }),
      getServerVersion: async () => ({ version: "1.0.0", minClient: "0.0.0", opencodeVersion: "1.0.0" }),
      upgradeStatus: async () => null,
      ...api,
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
        connectionState: { state: "connected" },
        refresh: vi.fn(async () => {}),
        updateError: null,
        updateTargets: [],
        updatingTargetId: null,
      });
    });
    h = mount(<App />);
    await h.flush();
  }

  const offerBoxUpdate = async (): Promise<void> => {
    act(() => {
      useStore.getState().setUpdateTargets([
        { id: "server", label: "Manta Server", current: "1.0.0", latest: "1.0.1", available: true, ok: true, manual: false, disruption: "ends-turns" },
      ]);
    });
    await h!.flush();
    press(button("Update"));
    await h!.flush();
    // "Update everything?" — the banner's own confirm.
    press(Array.from(document.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "Update").at(-1) ?? null);
    await h!.flush();
  };

  it("a box update call that rejects offers Retry", async () => {
    const serverUpdateApply = vi.fn(async () => {
      throw new Error("disk full");
    });
    await mountShell({ serverUpdateApply });
    await offerBoxUpdate();
    expect(document.body.textContent).toContain("Update failed: disk full");
    expect(button("Download manually")).toBeNull();
    expect(button("Retry")).not.toBeNull();
  });

  it("a box update the box reports as failed later offers Retry", async () => {
    let fail: ((info: { error: string }) => void) | null = null;
    await mountShell({
      serverUpdateApply: vi.fn(async () => ({ ok: true })),
      onServerUpdateFailed: (cb: (info: { error: string }) => void) => {
        fail = cb;
        return () => {};
      },
    });
    await offerBoxUpdate();
    act(() => fail!({ error: "new version did not start" }));
    await h!.flush();
    expect(document.body.textContent).toContain("Update failed: new version did not start");
    expect(button("Download manually")).toBeNull();
    expect(button("Retry")).not.toBeNull();
  });

  it("a failed box update offers Retry, which confirms and runs the box update again", async () => {
    const serverUpdateApply = vi.fn(async () => ({ ok: false, error: "checksum mismatch" }));
    const openExternal = vi.fn(async () => {});
    await mountShell({ serverUpdateApply, openExternal });
    await offerBoxUpdate();
    expect(serverUpdateApply).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Update failed: checksum mismatch");
    expect(button("Download manually")).toBeNull();

    press(button("Retry"));
    await h!.flush();
    expect(serverUpdateApply).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Update Manta Server?");
    press(button("Update & restart"));
    await h!.flush();
    expect(serverUpdateApply).toHaveBeenCalledTimes(2);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("a failed desktop update still offers Download manually", async () => {
    let fail: ((info: { message: string; raw: string }) => void) | null = null;
    const serverUpdateApply = vi.fn(async () => ({ ok: true }));
    const openExternal = vi.fn(async () => {});
    await mountShell({
      serverUpdateApply,
      openExternal,
      onAutoUpdateError: (cb: (info: { message: string; raw: string }) => void) => {
        fail = cb;
        return () => {};
      },
    });
    act(() => fail!({ message: "integrity check failed", raw: "sha512 mismatch" }));
    await h!.flush();
    expect(button("Retry")).toBeNull();
    press(button("Download manually"));
    await h!.flush();
    expect(openExternal).toHaveBeenCalledWith(DMG);
    expect(serverUpdateApply).not.toHaveBeenCalled();
  });
});
