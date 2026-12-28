// @vitest-environment jsdom
//
// The handoff card (spec §3): every action calls the right rpc with the right
// arguments and reports BOTH outcomes in the card; only a `ready` record is
// actionable; an expired record has no actions.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { HandoffModeToggle } from "./HandoffParts";
import { resetHandoffStore } from "./handoffStore";
import { installMockApi, mount, type Harness } from "./testHarness";

async function press(h: Harness, el: HTMLElement | undefined | null) {
  expect(el, "expected the control to exist").toBeTruthy();
  await act(async () => {
    el!.click();
  });
  await h.flush();
}

describe("HandoffModeToggle (per session)", () => {
  let h: Harness | null = null;
  beforeEach(() => resetHandoffStore());
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const btn = () => h!.container.querySelector('[data-testid="handoff-mode"]') as HTMLButtonElement;

  it("shows the session's effective mode and cycles via handoff:set-mode for THIS session only", async () => {
    const { api } = installMockApi({
      handoffList: () => Promise.resolve({ records: [], links: null, continuation: null, mode: "auto", modeIsDefault: false }),
      handoffSetMode: ({ mode }: { mode: string }) => Promise.resolve({ mode }),
    });
    h = mount(<HandoffModeToggle sessionId="ses_a" />);
    await h.flush();
    expect(btn().textContent).toContain("Handoff: auto");
    expect(btn().title).toContain("this conversation only");
    await press(h, btn());
    expect(btn().textContent).toContain("Handoff: suggest");
    await press(h, btn());
    expect(btn().textContent).toContain("Handoff: off");
    await press(h, btn());
    expect(btn().textContent).toContain("Handoff: auto");
    expect(api.calls.handoffSetMode).toEqual([
      [{ sessionId: "ses_a", mode: "suggest" }],
      [{ sessionId: "ses_a", mode: "off" }],
      [{ sessionId: "ses_a", mode: "auto" }],
    ]);
    // never the box default
    expect(api.calls.configUpdate).toBeUndefined();
  });

  it("two sessions are independent", async () => {
    installMockApi({
      handoffList: ({ sessionId }: { sessionId: string }) =>
        Promise.resolve({ records: [], links: null, continuation: null, mode: sessionId === "ses_a" ? "off" : "auto", modeIsDefault: true }),
      handoffSetMode: ({ mode }: { mode: string }) => Promise.resolve({ mode }),
    });
    h = mount(
      <>
        <div id="a"><HandoffModeToggle sessionId="ses_a" /></div>
        <div id="b"><HandoffModeToggle sessionId="ses_b" /></div>
      </>,
    );
    await h.flush();
    const a = () => h!.container.querySelector("#a [data-testid=handoff-mode]") as HTMLButtonElement;
    const b = () => h!.container.querySelector("#b [data-testid=handoff-mode]") as HTMLButtonElement;
    expect(a().textContent).toContain("Handoff: off");
    expect(b().textContent).toContain("Handoff: auto");
    await press(h, a());
    expect(a().textContent).toContain("Handoff: auto");
    expect(b().textContent).toContain("Handoff: auto");
    await press(h, b());
    expect(a().textContent).toContain("Handoff: auto");
    expect(b().textContent).toContain("Handoff: suggest");
  });

  it("falls back to suggest when the box reports no mode (older box)", async () => {
    installMockApi();
    h = mount(<HandoffModeToggle sessionId="ses_a" />);
    await h.flush();
    expect(btn().textContent).toContain("Handoff: suggest");
  });

  it("a failed save restores the old mode and says so", async () => {
    installMockApi({
      handoffList: () => Promise.resolve({ records: [], links: null, continuation: null, mode: "auto", modeIsDefault: true }),
      handoffSetMode: () => Promise.reject(new Error("box unreachable")),
    });
    h = mount(<HandoffModeToggle sessionId="ses_a" />);
    await h.flush();
    await press(h, btn());
    expect(btn().textContent).toContain("Handoff: auto");
    expect(h.container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't save handoff mode: box unreachable");
  });
});
