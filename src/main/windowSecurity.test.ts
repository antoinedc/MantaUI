import { describe, it, expect, vi } from "vitest";
import {
  shouldAllowNavigation,
  externalUrlOrNull,
  openExternalChecked,
  shouldAllowFrameNavigation,
  installFrameNavigationGuard,
} from "./windowSecurity";

describe("shouldAllowNavigation", () => {
  it("allows navigating to the app's own URL (reload)", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "file:///app/index.html")).toBe(true);
  });

  it("allows a same-URL reload in dev (http origin)", () => {
    expect(shouldAllowNavigation("http://localhost:5173/", "http://localhost:5173/")).toBe(true);
  });

  it("denies navigation to a foreign https origin", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "https://evil.example")).toBe(false);
  });

  it("denies navigation to a file path", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "file:///etc/passwd")).toBe(false);
  });

  it("denies a different same-origin path", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "file:///app/other.html")).toBe(false);
  });

  it("denies when either side is unparseable (fail closed)", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "not a url")).toBe(false);
    expect(shouldAllowNavigation("not a url", "file:///app/index.html")).toBe(false);
  });
});

describe("externalUrlOrNull", () => {
  it("returns the URL for http", () => {
    const url = externalUrlOrNull("http://example.com/path");
    expect(url).toBeInstanceOf(URL);
    expect(url?.href).toBe("http://example.com/path");
  });

  it("returns the URL for https", () => {
    const url = externalUrlOrNull("https://example.com/path");
    expect(url).toBeInstanceOf(URL);
    expect(url?.href).toBe("https://example.com/path");
  });

  it("returns null for file:", () => {
    expect(externalUrlOrNull("file:///etc/passwd")).toBeNull();
  });

  it("returns null for smb:", () => {
    expect(externalUrlOrNull("smb://server/share")).toBeNull();
  });

  it("returns null for javascript:", () => {
    expect(externalUrlOrNull("javascript:alert(1)")).toBeNull();
  });

  it("returns null for a custom scheme", () => {
    expect(externalUrlOrNull("manta://pair?box=abc&code=123456")).toBeNull();
  });

  it("returns null for unparseable garbage", () => {
    expect(externalUrlOrNull("not a url at all")).toBeNull();
  });

  it("returns null for a non-string", () => {
    expect(externalUrlOrNull(undefined as unknown as string)).toBeNull();
  });
});

// The desktop openExternal IPC handler: the renderer is not trusted to have
// validated, so the main process applies the same parsed policy before the OS
// is asked to open anything.
describe("openExternalChecked", () => {
  it("opens a valid web address, normalised, with its signed query intact", async () => {
    const open = vi.fn(async (_href: string) => {});
    const uri = "https://claude.ai/oauth/authorize?code=true&state=z-abc123";
    await openExternalChecked(uri, open);
    expect(open).toHaveBeenCalledExactlyOnceWith(uri);
  });

  it("opens a mailto: link (chat links use it)", async () => {
    const open = vi.fn(async (_href: string) => {});
    await openExternalChecked("mailto:a@b.co", open);
    expect(open).toHaveBeenCalledExactlyOnceWith("mailto:a@b.co");
  });

  it("refuses an invalid address and anything that is not web or mail, without opening", async () => {
    for (const raw of ["https://", "file:///etc/passwd", "javascript:alert(1)", "smb://h/s", "manta://pair?x=1", "", "not a url"]) {
      const open = vi.fn(async (_href: string) => {});
      await expect(openExternalChecked(raw, open)).rejects.toThrow(/refus/i);
      expect(open).not.toHaveBeenCalled();
    }
  });

  it("refuses a non-string argument", async () => {
    const open = vi.fn(async (_href: string) => {});
    await expect(openExternalChecked({ url: "https://a.example" } as unknown as string, open)).rejects.toThrow(/refus/i);
    expect(open).not.toHaveBeenCalled();
  });

  it("passes the opener's own failure on", async () => {
    await expect(openExternalChecked("https://example.com", async () => { throw new Error("no handler"); })).rejects.toThrow("no handler");
  });
});

// HTML artifacts: a page (or widget) runs in a sandboxed sub-frame that may load only its own page. `will-frame-navigate` is where a link click, `location = …`, a form post or a meta refresh inside it stops.
describe("shouldAllowFrameNavigation", () => {
  const ID = "ab".repeat(32);
  const OTHER = "cd".repeat(32);
  const PAGE = `https://box.example/artifact-pages/${ID}`;
  const go = (o: Partial<Parameters<typeof shouldAllowFrameNavigation>[0]>) => shouldAllowFrameNavigation({ url: PAGE, isMainFrame: false, frameUrl: "about:blank", ...o });

  it("lets a blank sub-frame make its first load of a page or a widget of the box", () => {
    expect(go({})).toBe(true);
    expect(go({ frameUrl: "" })).toBe(true);
    expect(go({ url: `https://box.example/widgets/${ID}` })).toBe(true);
    expect(go({ url: `${PAGE}/` })).toBe(true);
  });

  it("denies a blank sub-frame any other address: a site, a file, a script, a data page, a short id, a path out of the store", () => {
    for (const url of ["https://evil.example/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,<p>x</p>", "https://box.example/artifact-pages/abc", `https://box.example/artifact-pages/${ID}/../../rpc/x`, `https://box.example/artifact-pages/${ID}?token=1`, `https://box.example/api/download?path=/etc/passwd`, "not a url"]) {
      expect(go({ url }), url).toBe(false);
    }
  });

  it("denies a frame that already shows a page any other navigation, another page of the same box included, and lets it load its own address again", () => {
    expect(go({ frameUrl: PAGE, url: "https://evil.example/" })).toBe(false);
    expect(go({ frameUrl: PAGE, url: `https://box.example/artifact-pages/${OTHER}` })).toBe(false);
    expect(go({ frameUrl: PAGE, url: `https://box.example/widgets/${OTHER}` })).toBe(false);
    expect(go({ frameUrl: PAGE, url: "javascript:void(0)" })).toBe(false);
    expect(go({ frameUrl: PAGE, url: PAGE })).toBe(true);
  });

  it("allows a #fragment move inside the frame's own document, and leaves the main frame to will-navigate", () => {
    expect(go({ frameUrl: PAGE, url: `${PAGE}#top`, isSameDocument: true })).toBe(true);
    expect(go({ isMainFrame: true, url: "https://anything.example/" })).toBe(true);
  });

  it("fails closed: a frame with no known state, or a frame address that can't be read, is refused", () => {
    expect(go({ frameUrl: null })).toBe(false);
    expect(go({ frameUrl: "::::" })).toBe(false);
  });
});

describe("installFrameNavigationGuard", () => {
  const ID = "ab".repeat(32);
  /** a stand-in WebContents that keeps the one listener */
  const rig = () => {
    let listener: ((e: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frame?: { url: string } | null; preventDefault(): void }) => void) | null = null;
    installFrameNavigationGuard({ on: (event, l) => { expect(event).toBe("will-frame-navigate"); listener = l; } });
    return (e: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frame?: { url: string } | null }) => {
      const preventDefault = vi.fn();
      listener!({ ...e, preventDefault });
      return preventDefault.mock.calls.length > 0;
    };
  };

  it("prevents a sub-frame's navigation to another address and lets its first load through", () => {
    const prevented = rig();
    expect(prevented({ url: "https://evil.example/", isMainFrame: false, frame: { url: `https://box.example/artifact-pages/${ID}` } })).toBe(true);
    expect(prevented({ url: `https://box.example/artifact-pages/${ID}`, isMainFrame: false, frame: { url: "about:blank" } })).toBe(false);
  });

  it("prevents a navigation of a frame that is already gone (no frame to read)", () => {
    const prevented = rig();
    expect(prevented({ url: `https://box.example/artifact-pages/${ID}`, isMainFrame: false, frame: null })).toBe(true);
  });
});
