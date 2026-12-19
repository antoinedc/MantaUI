// @vitest-environment jsdom
//
// A6.5 composer parity: the work-modes restyle is a restyle, not a restructure. With the switch ON the composer offers exactly the controls it offers with the
// switch OFF, in every state the mockup draws (idle, a turn running with a draft, a screenshot waiting), and the usage dial is the bar and a percentage in
// the same button and popover. The behaviours themselves (steer and queue, Stop, the @ and / typeaheads, model and effort, plan, attachments, voice, the
// optimizer pill, the toolbar, handoff mode) are covered by their own existing tests, which run with the switch off and are unchanged.

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { ChatPanel } from "../ChatPanel";
import { UsageDial } from "../UsageDial";
import { claudeSnapshot } from "../seatFixtures";
import { emitStreamAndFlush, mount, resetStore, type Harness } from "../testHarness";
import { clearSwitch, installWithSwitch } from "./conversationTestSupport";

const SID = "ses_test";
const PROPS = { sessionId: SID, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true };

let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
  clearSwitch();
});

/** Every control of the composer, by what a person (or the visual gate) can tell them apart by. */
const controls = (root: Element): string[] =>
  [...root.querySelectorAll("button, textarea, input, select, [role='button']")].map((e) =>
    [e.tagName, e.getAttribute("aria-label") ?? "", e.getAttribute("title") ?? "", [...e.classList].filter((c) => c.startsWith("manta-")).join(".")].join("|"),
  );

type Scenario = "idle" | "running" | "screenshot";

async function composerControls(on: boolean, scenario: Scenario): Promise<string[]> {
  const { bus } = await installWithSwitch(on);
  resetStore(scenario === "screenshot" ? ({ pendingScreenshots: [{ id: "a", filename: "a.png", bytes: new ArrayBuffer(4), previewUrl: "blob:a" }] } as never) : {});
  h = mount(<ChatPanel {...PROPS} />);
  await h.flush();
  if (scenario === "running") {
    await emitStreamAndFlush(bus, h, { sub: "running", sessionId: SID, payload: { running: true } });
    const ta = h.container.querySelector("textarea") as HTMLTextAreaElement;
    const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      set?.call(ta, "also check Thai Samut");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const composer = h.container.querySelector(".manta-composer") as HTMLElement;
  const found = controls(composer);
  h.unmount();
  h = null;
  return found;
}

describe("A6.5 the composer keeps every control with the switch on", () => {
  for (const scenario of ["idle", "running", "screenshot"] as const) {
    it(`${scenario}: the same controls, switch on and off`, async () => {
      const off = await composerControls(false, scenario);
      const on = await composerControls(true, scenario);
      expect(on).toEqual(off);
      // not vacuous: what the state is about is really there
      expect(off.some((c) => c.startsWith("TEXTAREA"))).toBe(true);
      expect(off.some((c) => c.includes("manta-model-picker-btn"))).toBe(true);
      if (scenario === "running") expect(off.some((c) => c.includes("Stop the running turn"))).toBe(true);
      if (scenario === "screenshot") expect(off.some((c) => c.includes("Add a.png to the message"))).toBe(true);
    });
  }
});

describe("the composer box", () => {
  const boxOf = async (on: boolean) => {
    await installWithSwitch(on);
    resetStore();
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    return h.container.querySelector(".manta-composer .wm-composer-box");
  };

  it("on: the message row and the controls row sit in one box", async () => {
    const box = await boxOf(true);
    expect(box).not.toBeNull();
    expect(box!.querySelector("textarea")).not.toBeNull();
    expect(box!.querySelector(".manta-model-picker-btn")).not.toBeNull();
  });

  it("off: no wrapper, today's markup", async () => {
    expect(await boxOf(false)).toBeNull();
  });
});

describe("the usage dial as a bar", () => {
  const open = async (on: boolean) => {
    await installWithSwitch(on, { accountsList: () => Promise.resolve({ providers: [] }), accountsSessionSeat: () => Promise.resolve(null) });
    resetStore({ usage: [{ ...claudeSnapshot, windows: [{ kind: "session", label: "5h", pct: 42, tone: "under" }] }], alwaysShowUsage: true, appToasts: [], accounts: [], sessionSeats: {} } as never);
    h = mount(<UsageDial providerID="anthropic" sessionId="s" />);
    await h.flush();
    return h.container.querySelector("button.manta-usage-dial") as HTMLButtonElement;
  };

  it("on: a small bar filled to the percentage and the number, in the same button that opens the same popover", async () => {
    const button = await open(true);
    const bar = h!.container.querySelector('[data-testid="wm-usage"]')!;
    expect(bar.textContent).toBe("42%");
    expect((bar.querySelector(".wm-usage-bar > i") as HTMLElement).style.width).toBe("42%");
    expect(button.getAttribute("aria-label")).toBe("plan usage");
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    await act(async () => button.click());
    await h!.flush();
    expect(h!.docQuery(".manta-usage-popover")).not.toBeNull();
  });

  it("off: today's ring, no bar", async () => {
    const button = await open(false);
    expect(h!.container.querySelector('[data-testid="wm-usage"]')).toBeNull();
    expect(button.querySelector(".rounded-full")).not.toBeNull();
  });
});
