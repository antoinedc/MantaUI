// @vitest-environment jsdom
//
// Mockup boards in the page panel: what the app tells the page's frame (`mantaTools`) and the Full size button, drawn only when the frame says it has a canvas that isn't stacked. The frame's answers are
// played by hand, as the box's script would send them.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactGet } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { applyTheme } from "../theme";
import { resetExpandedPanels } from "./expandPanel";
import { closeArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";
import { FULL_ANSWER_MS, setPageTools } from "./pageTools";
import { boxMocks, installPageShims, dialog, frame, opener, presser, rowOf, URLS, type N } from "./pagePanelTestKit";

beforeAll(() => installPageShims());

const got = (n: N, latest: N = 3): ArtifactGet => ({
  row: rowOf(n), context: null, availability: "available",
  page: { url: URLS[n], lineage: "lin", version: n, latestId: `art_p${latest}`, versions: ([3, 2] as N[]).map((v) => ({ id: `art_p${v}`, version: v, createdAt: rowOf(v).createdAt })), feedback: [] },
});

const canvas = (over: Record<string, unknown> = {}) => ({ canvas: { v: 1, boards: 3, narrow: false, full: false, zoom: true, ...over } });

describe("mockup boards in the page panel", () => {
  let h: Harness | null = null;
  let said: Array<Record<string, any>> = [];

  beforeEach(() => {
    // today's behaviour, with the editing tools switched off
    setPageTools(false);
    resetStore();
    resetExpandedPanels();
    said = [];
  });
  afterEach(async () => {
    h?.unmount();
    h = null;
    closeArtifactPage();
    vi.restoreAllMocks();
    installPageShims();
  });

  const flush = async () => {
    await h!.flush();
    await h!.flush();
  };
  const open = async (n: N = 3) => {
    installMockApi({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(got(Number(id.slice(-1)) as N)), ...boxMocks(new Set()) });
    h = mount(<PagePanel />);
    await h.flush();
    await opener(flush)(rowOf(n));
    vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((m: Record<string, unknown>) => void said.push(m)) as never);
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await flush();
  };
  const fromFrame = async (data: unknown, source: MessageEventSource | null = frame().contentWindow) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source })));
    await flush();
  };
  const tools = () => said.filter((m) => m.mantaTools).map((m) => m.mantaTools);
  const fullButton = () => dialog().querySelector<HTMLButtonElement>(".wm-pfull");
  const press = presser(flush);
  // what the panel says when a press wasn't confirmed: in the panel, because a toast is held while this modal is open
  const alerts = () => [...dialog().querySelectorAll('[role="alert"]')].map((e) => e.textContent);
  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

  it("says nothing until the page has loaded, then sends the whole message with the tools off and the composer's height", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("wm-pfloat") ? 96 : 0;
    });
    await open(2);
    expect(tools().at(-1)).toEqual({ v: 1, tool: "use", can: "none", latest: 3, dark: expect.any(Boolean), foot: 96, ack: 0, changes: [] });
  });

  it("sends it again when the app's theme changes", async () => {
    await open();
    act(() => applyTheme("light"));
    await flush();
    expect(tools().at(-1).dark).toBe(false);
    act(() => applyTheme("dark"));
    await flush();
    expect(tools().at(-1).dark).toBe(true);
  });

  it("shows no button before the page answers, and an old box that never answers leaves today's head", async () => {
    await open();
    expect(fullButton()).toBeNull();
    await wait(FULL_ANSWER_MS + 50);
    expect(fullButton()).toBeNull();
    expect(dialog().querySelector(".wm-pnotes-btn")).not.toBeNull();
    expect(alerts()).toEqual([]);
  });

  it.each([
    ["no valid canvas", { zoom: false }],
    ["stacked boards (narrow)", { narrow: true }],
  ])("shows no button for %s", async (_name, over) => {
    await open();
    await fromFrame(canvas(over));
    expect(fullButton()).toBeNull();
  });

  it("shows the button for a canvas that is wide, and takes it away when the frame stops saying so", async () => {
    await open();
    await fromFrame(canvas());
    expect(fullButton()!.textContent).toBe("Full size");
    expect(fullButton()!.getAttribute("aria-pressed")).toBe("false");
    await fromFrame(canvas({ narrow: true }));
    expect(fullButton()).toBeNull();
  });

  it("drops an answer from another window, a faked one and an oversized one", async () => {
    await open();
    await fromFrame(canvas(), window);
    await fromFrame(canvas(), null);
    await fromFrame({ canvas: { ...canvas().canvas, extra: 1 } });
    await fromFrame(canvas({ boards: 1e9 }));
    expect(fullButton()).toBeNull();
  });

  it("asks for full size on a press, shows it on when the page confirms, and leaves with the same button", async () => {
    await open();
    await fromFrame(canvas());
    await press(fullButton());
    expect(tools().at(-1).do).toEqual({ seq: 1, kind: "full" });
    await fromFrame(canvas({ full: true }));
    expect(fullButton()!.getAttribute("aria-pressed")).toBe("true");
    await press(fullButton());
    expect(tools().at(-1).do).toEqual({ seq: 2, kind: "unfull" });
    await fromFrame(canvas({ full: false }));
    expect(fullButton()!.getAttribute("aria-pressed")).toBe("false");
    await wait(FULL_ANSWER_MS + 50);
    expect(alerts()).toEqual([]);
  });

  it("says so when the page doesn't confirm a press", async () => {
    await open();
    await fromFrame(canvas());
    await press(fullButton());
    await fromFrame(canvas({ boards: 4 })); // still not full
    await wait(FULL_ANSWER_MS + 50);
    expect(alerts()).toEqual(["The page didn’t answer, so full size didn’t change."]);
    expect(fullButton()!.getAttribute("aria-pressed")).toBe("false");
    await fromFrame(canvas({ full: true })); // late
    expect(alerts()).toEqual([]);
  });

  it("does not send a press again with the next change", async () => {
    await open();
    await fromFrame(canvas());
    await press(fullButton());
    act(() => applyTheme("light"));
    await flush();
    act(() => applyTheme("dark"));
    await flush();
    expect(tools().filter((t) => t.do)).toHaveLength(1);
  });

  it("forgets the page's canvas, and the press, when another version is shown", async () => {
    await open(3);
    await fromFrame(canvas());
    await press(fullButton());
    await press(dialog().querySelector(".wm-pvers .wm-pmi:not([aria-current])"));
    expect(frame().src).toBe(URLS[2]);
    expect(fullButton()).toBeNull();
    await wait(FULL_ANSWER_MS + 50);
    expect(alerts()).toEqual([]);
  });
});
