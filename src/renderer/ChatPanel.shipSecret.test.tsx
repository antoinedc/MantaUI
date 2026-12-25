// @vitest-environment jsdom
//
// The Create pull request button when the box's secret check stops the push: the warning, Cancel, and "Push anyway".

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { installDialogPolyfill, installMockApi, mount, resetStore, type Harness, type MockApi } from "./testHarness";
import type { ForgeShipInput, ForgeShipResult } from "../shared/types";

const CHECK = {
  sha: "a".repeat(40),
  title: "Possible secret in this push",
  detail: "Nothing was pushed. These look like secrets in commits that would be sent:\n• github: config.env, commit 0123456789",
};
const STOPPED: ForgeShipResult = { ok: false, error: "secret_found", message: "old-client text", secretCheck: CHECK };
const OPENED = { ok: true, url: "", pr: { number: 7, title: "T", url: "", state: "open", headRef: "feat/x", baseRef: "main", headSha: "a", reviewers: [], unresolvedThreads: 0 } } as unknown as ForgeShipResult;

describe("ChatPanel — Create pull request stopped by the secret check", () => {
  let h: Harness | null = null;
  let api: MockApi;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const button = (text: string) => [...document.body.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === text);
  async function click(el: Element | null | undefined) {
    expect(el, "expected the control").toBeTruthy();
    await act(async () => {
      el!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      (el as HTMLElement).click();
    });
    await h!.flush();
  }
  const dialog = () => document.body.querySelector<HTMLDialogElement>("dialog.wm-confirm[open]");
  const ships = () => (api.calls.forgeShip ?? []).map(([input]) => input as ForgeShipInput);

  async function pressCreate() {
    installDialogPolyfill();
    let opened = false;
    ({ api } = installMockApi({
      forgeStatus: () => Promise.resolve({ connected: true, login: "ann", kind: "github", source: "cli" }),
      forgePullRequest: () =>
        Promise.resolve({
          pr: opened && OPENED.ok ? OPENED.pr : null, checks: [], rollup: "none", stale: false, error: null, branch: "feat/x", base: "main", aheadCount: 1,
          view: { panel: "no-pr", chipLabel: "feat/x", ship: { state: "ready", copy: null }, merge: null, checks: { counts: { passed: 0, failed: 0, running: 0 }, chip: null, failuresPrompt: null, logsUrl: null } },
        }),
      forgeShipPreview: () => Promise.resolve({ ok: true, head: "feat/x", base: "main", fileCount: 1, title: "T", body: "B" }),
      forgeShip: (input: ForgeShipInput) => {
        opened = !!input.pushAnywaySha;
        return Promise.resolve(input.pushAnywaySha ? OPENED : STOPPED);
      },
    }));
    resetStore({} as never);
    h = mount(<ChatPanel sessionId="ses_1" tmuxSession="p" windowIndex={1} cwd="/repo" isActive projectName="p" winName="w" />);
    await h.flush();
    await h.flush();
    await click(h.container.querySelector("button.manta-branch-chip"));
    await click(button("Create pull request"));
  }

  it("shows the box's warning, with Cancel focused, and nothing else happens until the owner chooses", async () => {
    await pressCreate();
    expect(dialog()?.textContent).toContain("Possible secret in this push");
    expect(dialog()?.textContent).toContain("• github: config.env, commit 0123456789");
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(ships()).toEqual([{ cwd: "/repo", title: "T", body: "B" }]);
  });

  it("Cancel pushes nothing and leaves the button ready", async () => {
    await pressCreate();
    await click(button("Cancel"));
    expect(dialog()).toBeNull();
    expect(ships()).toHaveLength(1);
    expect(button("Create pull request")).toBeTruthy();
  });

  it("Push anyway sends the warned commit's sha and finishes the normal flow", async () => {
    await pressCreate();
    await click(button("Push anyway"));
    expect(ships()[1]).toEqual({ cwd: "/repo", title: "T", body: "B", pushAnywaySha: CHECK.sha });
    expect(dialog()).toBeNull();
    expect(document.body.textContent).toContain("Opened #7");
  });

  it("Escape on the warning leaves the popover open (its Escape would take the warning with it)", async () => {
    await pressCreate();
    await act(async () => {
      dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await h!.flush();
    expect(document.body.querySelector(".manta-branch-popover")).not.toBeNull();
  });
});
