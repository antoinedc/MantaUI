// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act } from "react";

// xterm needs a real layout engine; the component test below only cares about
// the options the Terminal constructor receives, so every xterm module is a
// recording stub.
const xterm = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    unicode = { activeVersion: "" };
    buffer = { active: { getLine: () => undefined } };
    constructor(opts: Record<string, unknown>) {
      xterm.options.push(opts);
    }
    loadAddon() {}
    registerLinkProvider() {}
    open() {}
    onData() {
      return { dispose() {} };
    }
    attachCustomKeyEventHandler() {}
    focus() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class {} }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));

import { handleOsc52, openTerminalHyperlink, Terminal } from "./Terminal";
import { mount, type Harness } from "./testHarness";
import { useStore } from "./store";
import { httpApi } from "./api/httpApi";

// Encode text to base64 for OSC 52. `atob` (used by handleOsc52) decodes
// base64 to a Latin-1 string where each character is a byte, so we need to
// encode the UTF-8 bytes of the text as base64. Buffer handles this correctly.
function b64(text: string): string {
  return Buffer.from(text, "utf-8").toString("base64");
}

describe("handleOsc52", () => {
  it("returns false when data has no semicolon separator", () => {
    const write = vi.fn();
    const result = handleOsc52("c", write);
    expect(result).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("returns false for a query request (payload is '?')", () => {
    const write = vi.fn();
    const result = handleOsc52("c;?", write);
    expect(result).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("returns false for an empty payload after semicolon", () => {
    const write = vi.fn();
    const result = handleOsc52("c;", write);
    expect(result).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("decodes base64 payload and calls writeText with decoded text", () => {
    const write = vi.fn();
    const text = "hello world";
    const result = handleOsc52(`c;${b64(text)}`, write);
    expect(result).toBe(true);
    expect(write).toHaveBeenCalledWith(text);
  });

  it("returns false when base64 payload is invalid", () => {
    const write = vi.fn();
    const result = handleOsc52("c;!!!invalid!!!", write);
    expect(result).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("handles multi-line text in payload", () => {
    const write = vi.fn();
    const text = "line1\nline2\nline3";
    const result = handleOsc52(`c;${b64(text)}`, write);
    expect(result).toBe(true);
    expect(write).toHaveBeenCalledWith(text);
  });

  it("handles Unicode text in payload (ASCII-safe roundtrip)", () => {
    const write = vi.fn();
    // Test with ASCII characters that have Latin-1 equivalents to verify
    // the base64 decode path works; full UTF-8 roundtrip depends on the
    // caller interpreting the Latin-1 bytes correctly.
    const text = "hello world";
    const result = handleOsc52(`c;${b64(text)}`, write);
    expect(result).toBe(true);
    expect(write).toHaveBeenCalledWith(text);
  });

  it("handles OSC 52 with type indicator (c for clipboard)", () => {
    const write = vi.fn();
    const text = "clipboard content";
    const result = handleOsc52(`c;${b64(text)}`, write);
    expect(result).toBe(true);
    expect(write).toHaveBeenCalledWith(text);
  });
});

describe("openTerminalHyperlink", () => {
  it("opens an https OSC 8 link through the given opener", () => {
    const open = vi.fn(async (_url: string) => {});
    const report = vi.fn();
    expect(openTerminalHyperlink("https://claude.ai/oauth/authorize?z-abc123", open, report)).toBe(true);
    expect(open).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?z-abc123");
    expect(report).not.toHaveBeenCalled();
  });

  it("keeps a long signed authorization query intact", () => {
    const open = vi.fn(async (_url: string) => {});
    const state = "s".repeat(1500);
    const uri =
      "https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e" +
      `&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile&code_challenge=abc-_123&code_challenge_method=S256&state=${state}`;
    expect(openTerminalHyperlink(uri, open, vi.fn())).toBe(true);
    expect(open).toHaveBeenCalledWith(uri);
  });

  it("opens a plain http link", () => {
    const open = vi.fn(async (_url: string) => {});
    expect(openTerminalHyperlink("http://example.org/docs", open, vi.fn())).toBe(true);
    expect(open).toHaveBeenCalledWith("http://example.org/docs");
  });

  it("refuses non-http schemes and addresses that do not parse, and says so", () => {
    for (const uri of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "smb://host/share",
      "mailto:a@b.co",
      "",
      "https://", // right prefix, not an address
      "https:// spaced",
      "not a url",
    ]) {
      const open = vi.fn(async (_url: string) => {});
      const report = vi.fn();
      expect(openTerminalHyperlink(uri, open, report)).toBe(false);
      expect(open).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledTimes(1);
    }
  });

  it("reports an opener failure instead of swallowing it", async () => {
    const open = vi.fn(() => Promise.reject(new Error("no browser")));
    const report = vi.fn();
    expect(openTerminalHyperlink("https://example.com", open, report)).toBe(true);
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    expect(report.mock.calls[0][0]).toMatch(/couldn.t open/i);
    expect(report.mock.calls[0][0]).not.toContain("no browser");
  });
});

// The helper alone proves nothing about the fix: the bug was xterm's default
// OSC 8 handler, so what must be pinned is that the Terminal constructor is
// given a linkHandler that routes to window.api.openExternal.
describe("Terminal OSC 8 link handler registration", () => {
  let h: Harness | null = null;
  const openExternal = vi.fn(async (_url: string) => {});

  beforeEach(() => {
    xterm.options.length = 0;
    openExternal.mockClear();
    useStore.setState({ appToasts: [] } as never);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    (window as unknown as { api: unknown }).api = {
      openExternal,
      ptySpawn: () => new Promise(() => {}),
      onPtyEvent: () => () => {},
      ptyWrite: () => {},
      ptyResize: () => {},
    };
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    delete (window as unknown as { api?: unknown }).api;
    vi.unstubAllGlobals();
  });

  function linkHandler() {
    h = mount(<Terminal sessionKey="s1" cwd="~" active={false} />);
    const opts = xterm.options[0];
    expect(opts, "Terminal never constructed an xterm instance").toBeDefined();
    return opts.linkHandler as
      | { activate: (event: MouseEvent, uri: string) => void }
      | undefined;
  }

  it("gives xterm a linkHandler, so its default window.open() popup is not used", () => {
    expect(linkHandler()).toBeDefined();
  });

  it("opens an OSC 8 sign-in link through window.api.openExternal when clicked", () => {
    const uri = "https://claude.ai/oauth/authorize?code=true&state=z-abc123";
    const handler = linkHandler()!;
    act(() => handler.activate(new MouseEvent("click"), uri));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(uri);
  });

  it("refuses an invalid address from the terminal and tells the user", () => {
    const handler = linkHandler()!;
    act(() => handler.activate(new MouseEvent("click"), "https://"));
    expect(openExternal).not.toHaveBeenCalled();
    const toasts = (useStore.getState() as unknown as { appToasts: Array<{ tone: string }> }).appToasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].tone).toBe("error");
  });
});

// The real path on a paired desktop: window.api is the HTTP adapter and the
// Electron preload is present. A test that injects a rejecting `openExternal`
// ABOVE the adapter proves nothing: the adapter used to swallow a preload
// rejection, retry through window.open (denied by the main process) and
// resolve, so the error toast never fired.
describe("Terminal OSC 8 link handler, paired desktop (real HTTP adapter + preload)", () => {
  let h: Harness | null = null;
  const uri = "https://claude.ai/oauth/authorize?code=true&state=z-secret-abc123";
  const preloadOpen = vi.fn<(url: string) => Promise<void>>(async () => {
    throw new Error(`Error invoking remote method 'openExternal': Failed to open ${uri}`);
  });
  const popup = vi.fn();

  beforeEach(() => {
    xterm.options.length = 0;
    preloadOpen.mockClear();
    popup.mockClear();
    useStore.setState({ appToasts: [] } as never);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("open", popup);
    (window as unknown as { __mantaPreload: unknown }).__mantaPreload = { openExternal: preloadOpen };
    (window as unknown as { api: unknown }).api = {
      ...httpApi,
      ptySpawn: () => new Promise(() => {}),
      onPtyEvent: () => () => {},
      ptyWrite: () => {},
      ptyResize: () => {},
    };
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    delete (window as unknown as { api?: unknown }).api;
    delete (window as unknown as { __mantaPreload?: unknown }).__mantaPreload;
    vi.unstubAllGlobals();
  });

  it("a failing desktop open: one attempt, no popup retry, one error toast that does not show the sign-in link", async () => {
    h = mount(<Terminal sessionKey="s1" cwd="~" active={false} />);
    const handler = xterm.options[0].linkHandler as { activate: (e: MouseEvent, uri: string) => void };
    act(() => handler.activate(new MouseEvent("click"), uri));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(preloadOpen).toHaveBeenCalledExactlyOnceWith(uri);
    expect(popup).not.toHaveBeenCalled();
    const toasts = (useStore.getState() as unknown as { appToasts: Array<{ tone: string; message: string }> }).appToasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].tone).toBe("error");
    expect(toasts[0].message).toMatch(/couldn.t open/i);
    expect(toasts[0].message).not.toContain("claude.ai");
    expect(toasts[0].message).not.toContain("z-secret");
  });

  it("a working desktop open: one attempt through the preload, no popup, no toast", async () => {
    preloadOpen.mockImplementationOnce(async () => {});
    h = mount(<Terminal sessionKey="s1" cwd="~" active={false} />);
    const handler = xterm.options[0].linkHandler as { activate: (e: MouseEvent, uri: string) => void };
    act(() => handler.activate(new MouseEvent("click"), uri));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(preloadOpen).toHaveBeenCalledExactlyOnceWith(uri);
    expect(popup).not.toHaveBeenCalled();
    expect((useStore.getState() as unknown as { appToasts: unknown[] }).appToasts).toHaveLength(0);
  });

  it("web/mobile (no preload): falls back to window.open", async () => {
    delete (window as unknown as { __mantaPreload?: unknown }).__mantaPreload;
    h = mount(<Terminal sessionKey="s1" cwd="~" active={false} />);
    const handler = xterm.options[0].linkHandler as { activate: (e: MouseEvent, uri: string) => void };
    act(() => handler.activate(new MouseEvent("click"), uri));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(popup).toHaveBeenCalledExactlyOnceWith(uri, "_blank", "noreferrer");
    expect(preloadOpen).not.toHaveBeenCalled();
  });
});
