// @vitest-environment jsdom
//
// Sheet — the side panel (UI build plan §4; A2.5's primitives): a native modal <dialog> named by its heading, which takes focus; Esc, the × and a click outside
// close it (the outside click through the feature-detected fallback, since Chromium 126 has no `closedby`); the page closing it calls nothing.
// jsdom has no showModal / close: the polyfill below does what the browser does (open attribute, returnValue, a `close` event) so the component's own wiring is under test.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { Sheet } from "./Sheet";

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});

describe("Sheet", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });
  const dlg = () => h!.container.querySelector("dialog") as HTMLDialogElement;
  const heading = () => dlg().querySelector("h1") as HTMLHeadingElement;
  const sheet = (props: Partial<Parameters<typeof Sheet>[0]> = {}) => (
    <Sheet open onClose={() => {}} title="#212 Google's earlier closing time wins" {...props}>
      <p>body</p>
    </Sheet>
  );

  it("opens as a native modal named by its heading, and the heading takes focus", async () => {
    h = mount(sheet({ open: false }));
    expect(dlg().hasAttribute("open")).toBe(false);
    h.rerender(sheet());
    await h.flush();
    expect(dlg().hasAttribute("open")).toBe(true);
    expect(dlg().getAttribute("aria-labelledby")).toBe(heading().id);
    expect(heading().textContent).toBe("#212 Google's earlier closing time wins");
    expect(heading().tagName).toBe("H1");
    expect(document.activeElement).toBe(heading());
    expect(dlg().querySelector('[aria-label="Close"]')).not.toBeNull();
  });

  it("has a slot for one muted line under the title (the task panel's 'Started from …'), and none when there is nothing to say", async () => {
    h = mount(sheet({ subtitle: "Started from “can we also log it” · 09:41" }));
    await h.flush();
    expect(heading().nextElementSibling!.className).toBe("wm-sheet-sub");
    expect(heading().nextElementSibling!.textContent).toBe("Started from “can we also log it” · 09:41");
    h.rerender(sheet());
    expect(dlg().querySelector(".wm-sheet-sub")).toBeNull();
  });

  it("asks for light dismiss declaratively and adds no role/aria-modal of its own", () => {
    h = mount(sheet());
    expect(dlg().getAttribute("closedby")).toBe("any");
    expect(dlg().hasAttribute("role")).toBe(false);
    expect(dlg().hasAttribute("aria-modal")).toBe(false);
  });

  it("Esc (the browser's close), the × and the page each close it; only the person's close calls onClose", async () => {
    const onClose = vi.fn();
    const reopen = async () => {
      h!.rerender(sheet({ onClose, open: false }));
      h!.rerender(sheet({ onClose }));
      await h!.flush();
      expect(dlg().hasAttribute("open")).toBe(true);
    };
    h = mount(sheet({ onClose }));
    await h.flush();
    act(() => dlg().close()); // what Esc does
    expect(onClose).toHaveBeenCalledTimes(1);
    await reopen();
    act(() => (dlg().querySelector('[aria-label="Close"]') as HTMLButtonElement).click());
    expect(onClose).toHaveBeenCalledTimes(2);
    await reopen();
    h.rerender(sheet({ onClose, open: false }));
    await h.flush();
    expect(dlg().hasAttribute("open")).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(2); // closing it from the page is nobody's choice
  });

  it("a press and release outside the panel close it where `closedby` is missing; a click inside does not", async () => {
    expect("closedBy" in HTMLDialogElement.prototype).toBe(false);
    const onClose = vi.fn();
    h = mount(sheet({ onClose }));
    await h.flush();
    vi.spyOn(dlg(), "getBoundingClientRect").mockReturnValue({ left: 700, right: 1200, top: 0, bottom: 900, width: 500, height: 900, x: 700, y: 0, toJSON() {} });
    const fire = (type: string, x: number, y: number) => act(() => void dlg().dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true })));
    fire("pointerdown", 900, 400);
    fire("pointerup", 900, 400);
    expect(onClose).not.toHaveBeenCalled();
    fire("pointerdown", 900, 400); // a text selection that starts inside and ends on the backdrop
    fire("pointerup", 300, 400);
    expect(onClose).not.toHaveBeenCalled();
    fire("pointerdown", 300, 400);
    fire("pointerup", 300, 400);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dlg().hasAttribute("open")).toBe(false);
  });

  it("keeps its content while it fades out, then drops it (a closed panel runs no effects)", async () => {
    vi.useFakeTimers();
    h = mount(sheet());
    expect(dlg().textContent).toContain("body");
    h.rerender(sheet({ open: false }));
    expect(dlg().textContent).toContain("body");
    await act(async () => void vi.advanceTimersByTime(300));
    expect(dlg().textContent).not.toContain("body");
  });
});
