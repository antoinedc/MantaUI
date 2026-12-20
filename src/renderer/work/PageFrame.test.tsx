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
import { PageFrame } from "./PageFrame";

const SRC = `https://box.example/artifact-pages/${"ab".repeat(32)}`;

describe("PageFrame", () => {
  let h: Harness | null = null;
  let openExternal: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resetStore();
    openExternal = vi.fn(() => Promise.resolve());
    installMockApi({ openExternal });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.restoreAllMocks();
    delete (navigator as { userActivation?: unknown }).userActivation;
  });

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

  it("the source of the frame never says srcdoc or allow-same-origin (a rule of the page frame, pinned in the file itself)", () => {
    const code = readFileSync(resolve(process.cwd(), "src/renderer/work/PageFrame.tsx"), "utf8").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/srcDoc|srcdoc/i);
    expect(code).not.toMatch(/allow-same-origin/);
    expect(code).toMatch(/sandbox="allow-scripts"/);
  });

  it("hands a link the frame sends to the system browser, once", async () => {
    await mountFrame();
    await post({ open: "https://example.com/docs?x=1" });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/docs?x=1");
  });

  it("ignores a message from any window that is not this frame's: the app's own, another frame, none", async () => {
    await mountFrame();
    const other = document.createElement("iframe");
    document.body.appendChild(other);
    await post({ open: "https://example.com" }, window);
    await post({ open: "https://example.com" }, other.contentWindow);
    await post({ open: "https://example.com" }, null);
    other.remove();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("ignores a message of the wrong shape or a scheme that is not http(s)", async () => {
    await mountFrame();
    for (const data of [{ open: "javascript:alert(1)" }, { open: "file:///etc/passwd" }, { open: "mailto:a@b.co" }, { open: "https://example.com", more: 1 }, { url: "https://example.com" }, "https://example.com", null, { open: 3 }]) await post(data);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("opens nothing when the person's click is no longer fresh (a page script can't make a click)", async () => {
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: false } });
    await mountFrame();
    await post({ open: "https://example.com" });
    expect(openExternal).not.toHaveBeenCalled();
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
    await post({ open: "https://example.com" });
    expect(openExternal).toHaveBeenCalledOnce();
  });

  it("says so when the browser can't be opened: an error toast, never silence", async () => {
    openExternal.mockRejectedValueOnce(new Error("refused"));
    await mountFrame();
    await post({ open: "https://example.com" });
    expect(useStore.getState().appToasts.map((t) => String(t.message))).toEqual(["Couldn’t open the link in your browser."]);
  });

  it("stops listening when it goes away, and another address is another frame", async () => {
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
});
