// @vitest-environment jsdom
//
// The frame a page runs in (HTML artifacts step 1, spec §2): its attributes, and the one message it may send. The security rules are pinned here:
// `sandbox="allow-scripts"` only, a `src` and never a `srcdoc`, no `allow-same-origin`; messages only from this frame's own window, only `{ open: <http(s)> }`, only while the click is fresh.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { useStore } from "../store";
import { createRef } from "react";
import type { FrameMessage } from "./pagePins";
import { PageFrame, type PageFrameHandle } from "./PageFrame";
import { frameAddress } from "./pageView";
import { shouldAllowFrameNavigation } from "../../main/windowSecurity";

const SRC = `https://box.example/artifact-pages/${"ab".repeat(32)}`;

describe("PageFrame", () => {
  let h: Harness | null = null;
  let openExternal: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resetStore();
    useStore.setState({ appToasts: [] });
    openExternal = vi.fn(() => Promise.resolve());
    installMockApi({ openExternal });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.restoreAllMocks();
    delete (navigator as { userActivation?: unknown }).userActivation;
    (window as unknown as { __mantaPreload: unknown }).__mantaPreload = null;
  });
  /** the desktop: an Electron preload whose `openPageLink` is the main process's gate (it answers `opened`) */
  const desktop = (answer: () => Promise<{ opened: boolean }> = () => Promise.resolve({ opened: true })) => {
    const openPageLink = vi.fn(answer);
    (window as unknown as { __mantaPreload: unknown }).__mantaPreload = { openPageLink };
    return openPageLink;
  };
  const activation = (isActive: boolean) => Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive } });
  const toasts = () => useStore.getState().appToasts.map((t) => String(t.message));

  const frame = () => document.querySelector<HTMLIFrameElement>("iframe.wm-pframe")!;
  const mountFrame = async (src = SRC) => {
    h = mount(<PageFrame src={src} title="Onboarding" />);
    await h.flush();
  };
  /** the message arrives at the window, from `source` */
  const post = async (data: unknown, source: unknown = frame().contentWindow) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source: source as MessageEventSource })));
    await h!.flush();
  };

  it("is an iframe with a src, sandbox=allow-scripts and nothing else, no referrer, and neither srcdoc nor allow-same-origin", async () => {
    await mountFrame();
    expect(frame().getAttribute("src")).toBe(SRC);
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame().getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame().hasAttribute("srcdoc")).toBe(false);
    expect(frame().getAttribute("sandbox")).not.toMatch(/same-origin|popups|top-navigation|forms|modals|downloads/);
    expect(frame().getAttribute("title")).toBe("Onboarding");
  });

  it("loads the page from the address the app is connected to, whichever of the box's addresses was written; the desktop's frame guard lets it through", async () => {
    const connected = "https://paired.example";
    useStore.setState({ serverUrl: `${connected}/` });
    await mountFrame();
    const loaded = frame().getAttribute("src")!;
    expect(loaded).toBe(SRC.replace("https://box.example", connected));
    const appUrl = "http://localhost:5173/";
    const trust = { boxOrigin: connected, appUrl };
    const asked = (url: string) => shouldAllowFrameNavigation({ url, isMainFrame: false, frame: { url: "", parent: { url: appUrl, parent: null } } }, trust);
    expect(asked(loaded)).toBe(true);
    expect(asked(SRC)).toBe(false);
  });

  it("only a box page's address is moved; with no known connection it stays as written", () => {
    const widget = `https://box.example/widgets/${"cd".repeat(32)}`;
    expect(frameAddress(widget, "http://100.64.0.1:8787")).toBe(`http://100.64.0.1:8787/widgets/${"cd".repeat(32)}`);
    expect(frameAddress("https://elsewhere.example/a", "https://paired.example")).toBe("https://elsewhere.example/a");
    expect(frameAddress(SRC, "")).toBe(SRC);
  });

  it("the source of the frame never says srcdoc or allow-same-origin (a rule of the page frame, pinned in the file itself)", () => {
    const code = readFileSync(resolve(process.cwd(), "src/renderer/work/PageFrame.tsx"), "utf8").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/srcDoc|srcdoc/i);
    expect(code).not.toMatch(/allow-same-origin/);
    expect(code).toMatch(/sandbox="allow-scripts"/);
  });

  it("desktop: a link the frame offers is handed to the main process, which decides (the app never opens it itself); an answer of opened says nothing more", async () => {
    const openPageLink = desktop();
    await mountFrame();
    await post({ open: "https://example.com/docs?x=1" });
    expect(openPageLink).toHaveBeenCalledExactlyOnceWith("https://example.com/docs?x=1");
    expect(openExternal).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });

  it("desktop: when the main process saw no click on that link it opens nothing, and the person is told it was blocked", async () => {
    desktop(() => Promise.resolve({ opened: false }));
    await mountFrame();
    await post({ open: "https://evil.example/" });
    expect(openExternal).not.toHaveBeenCalled();
    expect(toasts()).toEqual(["The page tried to open a link without a click on it, so it was blocked."]);
  });

  it("desktop: a failed open is an error toast, never silence", async () => {
    desktop(() => Promise.reject(new Error("no browser")));
    await mountFrame();
    await post({ open: "https://example.com" });
    expect(toasts()).toEqual(["Couldn’t open the link in your browser."]);
  });

  it("web (no main process): opens only while the window's transient activation is active; no way to check means no open (fail closed), and it says so", async () => {
    await mountFrame();
    // the browser can't say (no userActivation): nothing opens
    await post({ open: "https://example.com" });
    expect(openExternal).not.toHaveBeenCalled();
    expect(toasts()).toEqual(["The page tried to open a link without a click on it, so it was blocked."]);
    // said no
    activation(false);
    await post({ open: "https://example.com" });
    expect(openExternal).not.toHaveBeenCalled();
    // said yes
    activation(true);
    await post({ open: "https://example.com" });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/");
  });

  it("the app's own activation is never what authorizes the desktop: an active window with a page that was not clicked still opens nothing", async () => {
    activation(true);
    const openPageLink = desktop(() => Promise.resolve({ opened: false }));
    await mountFrame();
    await post({ open: "https://example.com" });
    expect(openPageLink).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("ignores a message from any window that is not this frame's: the app's own, another frame, none", async () => {
    await mountFrame();
    const other = document.createElement("iframe");
    document.body.appendChild(other);
    const openPageLink = desktop();
    activation(true);
    await post({ open: "https://example.com" }, window);
    await post({ open: "https://example.com" }, other.contentWindow);
    await post({ open: "https://example.com" }, null);
    other.remove();
    expect(openExternal).not.toHaveBeenCalled();
    expect(openPageLink).not.toHaveBeenCalled();
  });

  it("ignores a message of the wrong shape or a scheme that is not http(s)", async () => {
    await mountFrame();
    const openPageLink = desktop();
    activation(true);
    for (const data of [{ open: "javascript:alert(1)" }, { open: "file:///etc/passwd" }, { open: "mailto:a@b.co" }, { open: "https://example.com", more: 1 }, { url: "https://example.com" }, "https://example.com", null, { open: 3 }]) await post(data);
    expect(openExternal).not.toHaveBeenCalled();
    expect(openPageLink).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });

  it("a height from this frame's own window is handed on, bounded; from any other window, or in any other shape, it is ignored (inline HTML, step 2)", async () => {
    const heights: number[] = [];
    h = mount(<PageFrame src={SRC} title="Funnel" onHeight={(n) => heights.push(n)} />);
    await h.flush();
    const other = document.createElement("iframe");
    document.body.appendChild(other);
    await post({ height: 412.5 });
    await post({ height: 9_999_999 });
    expect(heights).toEqual([413, 6000]);
    await post({ height: 100 }, window);
    await post({ height: 100 }, other.contentWindow);
    await post({ height: 100 }, null);
    await post({ height: "100" });
    await post({ height: 100, open: "https://example.com" });
    other.remove();
    expect(heights).toEqual([413, 6000]);
  });

  it("a height message is not a link: it opens nothing, and a link message is not a height", async () => {
    const heights: number[] = [];
    const openPageLink = desktop();
    h = mount(<PageFrame src={SRC} title="Funnel" onHeight={(n) => heights.push(n)} />);
    await h.flush();
    await post({ height: 300 });
    expect(openPageLink).not.toHaveBeenCalled();
    await post({ open: "https://example.com" });
    expect(heights).toEqual([300]);
    expect(openPageLink).toHaveBeenCalledOnce();
  });

  it("stops listening when it goes away, and another address is another frame", async () => {
    activation(true);
    await mountFrame();
    const first = frame();
    h!.unmount();
    h = null;
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data: { open: "https://example.com" }, source: first.contentWindow as MessageEventSource })));
    expect(openExternal).not.toHaveBeenCalled();
    h = mount(<PageFrame src={SRC} title="a" />);
    await h.flush();
    const a = frame();
    h.rerender(<PageFrame src={`${SRC.slice(0, -1)}c`} title="a" />);
    expect(frame()).not.toBe(a);
  });

  describe("pins (HTML artifacts step 4)", () => {
    const PIN = { pin: { x: 12, y: 20, rect: { x: 0, y: 0, w: 100, h: 20 }, anchor: { tag: "p", path: "html > p", text: "Hello", quote: { exact: "Hello", prefix: "", suffix: "" }, ox: 0.1, oy: 0.2 } } };
    const heard: FrameMessage[] = [];
    const mountPins = async (over: Partial<Parameters<typeof PageFrame>[0]> = {}) => {
      heard.length = 0;
      h = mount(<PageFrame src={SRC} title="Onboarding" onPins={(m) => heard.push(m)} {...over} />);
      await h.flush();
    };

    it("a pin, a spot and where the marks were placed are handed on, only from THIS frame's own window and only in their fixed shapes", async () => {
      await mountPins();
      const other = document.createElement("iframe");
      document.body.appendChild(other);
      await post(PIN);
      await post({ spot: { key: "note:1", x: 3, y: 4 } });
      await post({ placed: { results: [{ key: "note:1", how: "none" }] } });
      expect(heard.map((m) => m.kind)).toEqual(["pin", "spot", "placed"]);
      // another window, the app's own, none, a bad shape, two messages in one
      await post(PIN, other.contentWindow);
      await post(PIN, window);
      await post(PIN, null);
      await post({ pin: { ...PIN.pin, extra: 1 } });
      await post({ ...PIN, height: 40 });
      await post({ spot: { key: "", x: 1, y: 1 } });
      other.remove();
      expect(heard).toHaveLength(3);
    });

    it("a frame that was not given onPins (an inline page, a widget) ignores pin messages altogether", async () => {
      const openPageLink = desktop();
      h = mount(<PageFrame src={SRC} title="Funnel" />);
      await h.flush();
      await post(PIN);
      expect(openPageLink).not.toHaveBeenCalled();
      expect(toasts()).toEqual([]);
    });

    it("a pin message is not a link and a link message is not a pin: each does its own thing", async () => {
      const openPageLink = desktop();
      await mountPins();
      await post(PIN);
      expect(openPageLink).not.toHaveBeenCalled();
      await post({ open: "https://example.com" });
      expect(openPageLink).toHaveBeenCalledOnce();
      expect(heard).toHaveLength(1);
    });

    it("`post` says { mantaPins } to this frame's window only (target '*': a sandboxed frame's origin is opaque and can't be named)", async () => {
      const ref = createRef<PageFrameHandle>();
      h = mount(<PageFrame ref={ref} src={SRC} title="Onboarding" />);
      await h.flush();
      const spy = vi.spyOn(frame().contentWindow!, "postMessage");
      const message = { mantaPins: { mode: true, show: true, marks: [] } };
      ref.current!.post(message);
      expect(spy).toHaveBeenCalledExactlyOnceWith(message, "*");
    });

    it("says where the frame is on screen, for the popover over a spot", async () => {
      const ref = createRef<PageFrameHandle>();
      h = mount(<PageFrame ref={ref} src={SRC} title="Onboarding" />);
      await h.flush();
      vi.spyOn(frame(), "getBoundingClientRect").mockReturnValue({ left: 10, top: 20, width: 300, height: 200 } as DOMRect);
      expect(ref.current!.rect()).toEqual({ left: 10, top: 20, width: 300, height: 200 });
    });

    it("while Comment mode is on (linksOff) no link request of the page is handed to anyone, with the window's activation on and a main process that would say yes; outside Comment mode it is the trusted-click rule as before", async () => {
      const openPageLink = desktop();
      activation(true);
      h = mount(<PageFrame src={SRC} title="Onboarding" linksOff />);
      await h.flush();
      await post({ open: "https://example.com/setup" });
      await post({ open: "https://example.org/other" });
      expect(openPageLink).not.toHaveBeenCalled();
      expect(openExternal).not.toHaveBeenCalled();
      expect(toasts()).toEqual(["The page asked to open a link while you were adding a note, so it was blocked.", "The page asked to open a link while you were adding a note, so it was blocked."]);
      h.rerender(<PageFrame src={SRC} title="Onboarding" linksOff={false} />);
      await post({ open: "https://example.com/setup" });
      expect(openPageLink).toHaveBeenCalledExactlyOnceWith("https://example.com/setup");
      h.rerender(<PageFrame src={SRC} title="Onboarding" linksOff />);
      await post({ open: "https://example.com/setup" });
      expect(openPageLink).toHaveBeenCalledOnce();
    });

    it("the web client too: Comment mode refuses the link even with a live user activation", async () => {
      activation(true);
      h = mount(<PageFrame src={SRC} title="Onboarding" linksOff />);
      await h.flush();
      await post({ open: "https://example.com/setup" });
      expect(openExternal).not.toHaveBeenCalled();
    });
  });
});
