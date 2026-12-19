// @vitest-environment jsdom
//
// The narrow layout (UI build plan row 27, A1.7): the window is narrow under 760 px; ≡ opens a drawer that is a native modal dialog with a close button that takes focus; Esc, the close
// button and a tap outside close it; closing it from the page calls nothing; a closed drawer holds nothing (no rail, so no reads).

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installDialogShim } from "../work/dialogShim";
import { mount, type Harness } from "../testHarness";
import { NARROW_QUERY, WmDrawer, WmMenuButton, WmNarrowBar, WmNavButton, useNarrow } from "./WmNarrow";
import { getAppState, resetExplorerStore, setSidebarHidden } from "../explorer/explorerStore";

beforeAll(installDialogShim);

/** A matchMedia whose "narrow" answer the test controls and whose listeners it can fire. */
function mockMedia(initial: boolean) {
  let narrow = initial;
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query === NARROW_QUERY ? narrow : false;
    },
    media: query,
    addEventListener: (_: string, l: () => void) => void (query === NARROW_QUERY && listeners.add(l)),
    removeEventListener: (_: string, l: () => void) => void listeners.delete(l),
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
  return { set: (v: boolean) => act(() => { narrow = v; listeners.forEach((l) => l()); }) };
}

function Probe() {
  return <span data-testid="n">{String(useNarrow())}</span>;
}

describe("narrow layout", () => {
  let h: Harness | null = null;
  const real = window.matchMedia;
  beforeEach(() => {
    mockMedia(false);
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    window.matchMedia = real;
    vi.useRealTimers();
  });
  const dlg = () => h!.container.querySelector("dialog") as HTMLDialogElement;

  it("useNarrow follows the window: wide, then narrow when it is resized under 760 px, then wide again", () => {
    const media = mockMedia(false);
    h = mount(<Probe />);
    const n = () => h!.container.querySelector('[data-testid="n"]')!.textContent;
    expect(n()).toBe("false");
    media.set(true);
    expect(n()).toBe("true");
    media.set(false);
    expect(n()).toBe("false");
  });

  it("the ≡ is named Menu, says whether the drawer is open and controls it", () => {
    const onOpen = vi.fn();
    h = mount(<WmMenuButton open={false} onOpen={onOpen} />);
    const b = h.container.querySelector("button")!;
    expect(b.getAttribute("aria-label")).toBe("Menu");
    expect(b.getAttribute("aria-expanded")).toBe("false");
    expect(b.getAttribute("aria-controls")).toBe("wm-drawer");
    act(() => b.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
    h.rerender(<WmMenuButton open onOpen={onOpen} />);
    expect(h.container.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("the bar above a page without a top bar carries the ≡", () => {
    const onOpen = vi.fn();
    h = mount(<WmNarrowBar open={false} onOpen={onOpen} />);
    act(() => (h!.container.querySelector('[aria-label="Menu"]') as HTMLElement).click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  describe("the drawer", () => {
    const drawer = (open: boolean, onClose = () => {}) => (
      <WmDrawer open={open} onClose={onClose}>
        <nav data-testid="rail">rail</nav>
      </WmDrawer>
    );

    it("is a native modal dialog with a name; closed it holds nothing, open it shows the rail and a close button that takes focus", async () => {
      h = mount(drawer(false));
      expect(dlg().hasAttribute("open")).toBe(false);
      expect(h.container.querySelector('[data-testid="rail"]')).toBeNull();
      h.rerender(drawer(true));
      await h.flush();
      expect(dlg().hasAttribute("open")).toBe(true);
      expect(dlg().getAttribute("aria-label")).toBe("Navigation");
      expect(h.container.querySelector('[data-testid="rail"]')).not.toBeNull();
      const x = dlg().querySelector('[aria-label="Close menu"]') as HTMLButtonElement;
      expect(document.activeElement).toBe(x);
    });

    it("Esc (the browser's cancel and close) closes it and tells the page", async () => {
      const onClose = vi.fn();
      h = mount(drawer(true, onClose));
      await h.flush();
      act(() => void dlg().close()); // what Esc does to a modal dialog
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("the close button closes it and tells the page", async () => {
      const onClose = vi.fn();
      h = mount(drawer(true, onClose));
      await h.flush();
      act(() => (dlg().querySelector('[aria-label="Close menu"]') as HTMLElement).click());
      expect(dlg().hasAttribute("open")).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("a tap outside it closes it (press and release outside), a tap inside does not", async () => {
      const onClose = vi.fn();
      h = mount(drawer(true, onClose));
      await h.flush();
      dlg().getBoundingClientRect = () => ({ left: 0, right: 300, top: 0, bottom: 800, width: 300, height: 800, x: 0, y: 0, toJSON: () => ({}) });
      const at = (type: string, x: number) => act(() => void dlg().dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { clientX: x, clientY: 100 })));
      at("pointerdown", 100);
      at("pointerup", 100);
      expect(onClose).not.toHaveBeenCalled();
      at("pointerdown", 350);
      at("pointerup", 350);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closing it from the page (a row was pressed) calls nothing, and the rail goes once it has slid out", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      const onClose = vi.fn();
      h = mount(drawer(true, onClose));
      await h.flush();
      h.rerender(drawer(false, onClose));
      await h.flush();
      expect(dlg().hasAttribute("open")).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
      expect(h.container.querySelector('[data-testid="rail"]')).not.toBeNull(); // still there while it slides out
      await act(async () => void vi.advanceTimersByTime(400));
      expect(h.container.querySelector('[data-testid="rail"]')).toBeNull();
    });
  });
});

describe("what a page's top bar carries at its left (WmNavButton)", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    localStorage.clear();
    resetExplorerStore();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetExplorerStore();
  });
  const show = () => h!.container.querySelector<HTMLButtonElement>('button[aria-label="Show sidebar"]');

  it("is nothing while the sidebar is beside the page", () => {
    h = mount(<WmNavButton />);
    expect(h.container.innerHTML).toBe("");
  });

  it("is the existing Show sidebar button while ⌘B has hidden the sidebar, and pressing it brings the sidebar back", () => {
    act(() => setSidebarHidden(true));
    h = mount(<WmNavButton />);
    expect(show()).not.toBeNull();
    expect(show()!.title).toMatch(/Show sidebar/);
    act(() => show()!.click());
    expect(getAppState().sidebarHidden).toBe(false);
    expect(show()).toBeNull(); // and it goes again once the sidebar is back
  });

  it("under 760 px it is the ≡ instead, whether or not the sidebar is hidden (the sidebar is behind the ≡ there)", () => {
    act(() => setSidebarHidden(true));
    const onOpenMenu = vi.fn();
    h = mount(<WmNavButton onOpenMenu={onOpenMenu} />);
    expect(show()).toBeNull();
    act(() => h!.container.querySelector<HTMLButtonElement>('button[aria-label="Menu"]')!.click());
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
  });
});
