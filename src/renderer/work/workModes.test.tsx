// @vitest-environment jsdom
//
// The work-modes switch (UI build plan A0.1, A0.2, A0.7): no control, a config key on the desktop and `?ui=wm` on the web; asking is not enough, the box must
// also offer `work-reads-1`. Off: <html> carries no `data-ui` and the hook asks the box nothing.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { WORK_READS_CAPABILITY, setWorkModesConfig, useWorkModes, useWorkModesAttribute, workModesAsked, workModesConfigFlag } from "./workModes";

const caps = (ids: string[], loadedOnce = true) => useStore.getState().setBoxCapabilities({ state: loadedOnce ? "loaded" : "loading", ids, loadedOnce });
const html = () => document.documentElement;

function Probe() {
  const on = useWorkModesAttribute();
  return <span data-testid="on">{String(on)}</span>;
}

describe("workModesAsked / workModesConfigFlag (pure)", () => {
  it("asks for the layout with ?ui=wm or the config key, and for nothing else", () => {
    expect(workModesAsked("?ui=wm", false)).toBe(true);
    expect(workModesAsked("?demo&ui=wm&x=1", false)).toBe(true);
    expect(workModesAsked("", true)).toBe(true);
    expect(workModesAsked("", false)).toBe(false);
    expect(workModesAsked("?ui=old", false)).toBe(false);
    expect(workModesAsked("?wm", false)).toBe(false);
  });
  it("reads only an explicit `true` from ui.workModes", () => {
    expect(workModesConfigFlag({ ui: { workModes: true } })).toBe(true);
    for (const c of [undefined, null, {}, { ui: {} }, { ui: { workModes: false } }, { ui: { workModes: "true" } }, { ui: { workModes: 1 } }]) expect(workModesConfigFlag(c)).toBe(false);
  });
});

describe("the work-modes switch", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    resetStore();
    window.history.replaceState({}, "", "/");
    setWorkModesConfig(false);
    html().removeAttribute("data-ui");
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    window.history.replaceState({}, "", "/");
    setWorkModesConfig(false);
  });
  const on = () => h!.container.querySelector('[data-testid="on"]')!.textContent;

  it("A0.1 off: <html> has no data-ui, even on a box that offers the reads, and the box is asked nothing", async () => {
    const { api } = installMockApi();
    caps([WORK_READS_CAPABILITY]);
    h = mount(<Probe />);
    await h.flush();
    expect(on()).toBe("false");
    expect(html().hasAttribute("data-ui")).toBe(false);
    expect(api.calls.apiVersion ?? []).toHaveLength(0);
  });

  it("A0.2 on by ?ui=wm: data-ui=wm is set, and taken away again when the layout unmounts", async () => {
    installMockApi();
    caps([WORK_READS_CAPABILITY]);
    window.history.replaceState({}, "", "/?ui=wm");
    h = mount(<Probe />);
    await h.flush();
    expect(on()).toBe("true");
    expect(html().getAttribute("data-ui")).toBe("wm");
    h.unmount();
    h = null;
    expect(html().hasAttribute("data-ui")).toBe(false);
  });

  it("A0.2 on by the desktop config key (read at boot)", async () => {
    installMockApi();
    caps([WORK_READS_CAPABILITY]);
    setWorkModesConfig(true);
    h = mount(<Probe />);
    await h.flush();
    expect(html().getAttribute("data-ui")).toBe("wm");
    act(() => setWorkModesConfig(false));
    expect(html().hasAttribute("data-ui")).toBe(false);
  });

  it("A0.7 an older box (no work-reads-1) with the switch on keeps the old layout: no data-ui", async () => {
    installMockApi();
    caps(["chat-cards-1", "transcript-runs-1"]);
    window.history.replaceState({}, "", "/?ui=wm");
    h = mount(<Probe />);
    await h.flush();
    expect(on()).toBe("false");
    expect(html().hasAttribute("data-ui")).toBe(false);
  });

  it("A0.7 until the box has answered the switch stays off, and turns on when the capability arrives", async () => {
    installMockApi();
    caps([], false);
    window.history.replaceState({}, "", "/?ui=wm");
    h = mount(<Probe />);
    await h.flush();
    expect(html().hasAttribute("data-ui")).toBe(false);
    act(() => caps([WORK_READS_CAPABILITY]));
    expect(on()).toBe("true");
    expect(html().getAttribute("data-ui")).toBe("wm");
  });

  it("useWorkModes alone (no attribute) reports the same answer", async () => {
    installMockApi();
    caps([WORK_READS_CAPABILITY]);
    window.history.replaceState({}, "", "/?ui=wm");
    function Only() {
      return <span data-testid="on">{String(useWorkModes())}</span>;
    }
    h = mount(<Only />);
    await h.flush();
    expect(on()).toBe("true");
    expect(html().hasAttribute("data-ui")).toBe(false);
  });
});
