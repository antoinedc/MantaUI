import { describe, it, expect, vi } from "vitest";
import {
  shouldAllowNavigation,
  externalUrlOrNull,
  openExternalChecked,
  shouldAllowFrameNavigation,
  installFrameNavigationGuard,
  createLinkGate,
  isTrustedPageFrame,
  openPageLinkChecked,
  cropInFrame,
  capturePageCropChecked,
  createPageCaptureHandler,
  CROP_LIMIT,
  PAGE_CAPTURE_SELECTOR,
  PAGE_FRAME_RECT_SCRIPT,
  type Rect,
  type FrameInfo,
  type FrameTrust,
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

// HTML artifacts: a page (or widget) runs in a sandboxed sub-frame that may load only its own page, from the box, as a direct child of the app. `will-frame-navigate` is where a link click, `location = …`, a form
// post or a meta refresh inside it stops.
const ID = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const BOX = "https://box.example";
const APP = "file:///app/out/renderer/index.html";
const PAGE = `${BOX}/artifact-pages/${ID}`;
const TRUST: FrameTrust = { boxOrigin: BOX, appUrl: `${APP}?demo&desktop#/home` };
const child = (url: string, parentUrl = `${APP}?demo`) => ({ url, parent: { url: parentUrl, parent: null } });

describe("shouldAllowFrameNavigation", () => {
  const go = (o: Partial<Parameters<typeof shouldAllowFrameNavigation>[0]> = {}, trust = TRUST) => shouldAllowFrameNavigation({ url: PAGE, isMainFrame: false, frame: child("about:blank"), ...o }, trust);

  it("lets a blank sub-frame make its first load of a page or a widget of the box", () => {
    expect(go()).toBe(true);
    expect(go({ frame: child("") })).toBe(true);
    expect(go({ url: `${BOX}/widgets/${ID}` })).toBe(true);
    expect(go({ url: `${PAGE}/` })).toBe(true);
  });

  it("denies a blank sub-frame any other address: a site, a file, a script, a data page, a short id, a path out of the store", () => {
    for (const url of ["https://evil.example/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,<p>x</p>", "https://box.example/artifact-pages/abc", `${PAGE}/../../rpc/x`, `${PAGE}?token=1`, `${BOX}/api/download?path=/etc/passwd`, "not a url"]) {
      expect(go({ url }), url).toBe(false);
    }
  });

  it("denies a page of ANOTHER origin, whatever its path looks like: the box is the one the app is paired with", () => {
    for (const url of [`https://evil.example/artifact-pages/${ID}`, `http://box.example/artifact-pages/${ID}`, `https://box.example:8443/artifact-pages/${ID}`, `https://sub.box.example/artifact-pages/${ID}`, `https://box.example.evil.example/widgets/${ID}`]) {
      expect(go({ url }), url).toBe(false);
    }
    expect(go({}, { ...TRUST, boxOrigin: null }), "nothing paired: no frame loads").toBe(false);
  });

  it("an http box (a Tailscale install: http://<tailnet address>:<port>) works like an https one: ITS pages and widgets load, any other http origin, port, host or route does not", () => {
    const tail = { boxOrigin: "http://100.64.1.7:8787", appUrl: TRUST.appUrl };
    const at = (url: string) => go({ url }, tail);
    expect(at(`http://100.64.1.7:8787/artifact-pages/${ID}`)).toBe(true);
    expect(at(`http://100.64.1.7:8787/widgets/${ID}`)).toBe(true);
    for (const url of [`http://100.64.1.7:9999/artifact-pages/${ID}`, `http://100.64.1.8:8787/widgets/${ID}`, `http://evil.example/widgets/${ID}`, `https://100.64.1.7:8787/widgets/${ID}`, `http://100.64.1.7:8787/widgets/${ID}?x=1`, "http://100.64.1.7:8787/api/download?path=/etc/passwd", "http://example.com/"]) {
      expect(at(url), url).toBe(false);
    }
    expect(go({ url: PAGE }, tail), "an https address of the same host is another origin").toBe(false);
  });

  it("denies a frame that already shows a page any other navigation, another page of the same box included, and lets it load its own address again", () => {
    const shows = child(PAGE);
    expect(go({ frame: shows, url: "https://evil.example/" })).toBe(false);
    expect(go({ frame: shows, url: `${BOX}/artifact-pages/${OTHER}` })).toBe(false);
    expect(go({ frame: shows, url: `${BOX}/widgets/${OTHER}` })).toBe(false);
    expect(go({ frame: shows, url: "javascript:void(0)" })).toBe(false);
    expect(go({ frame: shows, url: PAGE })).toBe(true);
    expect(go({ frame: child("https://evil.example/x"), url: "https://evil.example/x" }), "a frame somewhere else never 'reloads' itself").toBe(false);
  });

  it("allows a #fragment move inside the frame's own document, and leaves the main frame to will-navigate", () => {
    expect(go({ frame: child(PAGE), url: `${PAGE}#top`, isSameDocument: true })).toBe(true);
    expect(go({ isMainFrame: true, url: "https://anything.example/" })).toBe(true);
  });

  it("only a DIRECT child of the app's own page navigates: a frame inside a frame, a top-level frame that claims to be a child, and a child of any other document are refused", () => {
    const nested = { url: "about:blank", parent: { url: PAGE, parent: { url: `${APP}?demo`, parent: null } } };
    expect(go({ frame: nested })).toBe(false);
    const appInsideAnotherFrame = { url: "about:blank", parent: { url: `${APP}?demo`, parent: { url: "https://evil.example/shell.html", parent: null } } };
    expect(go({ frame: appInsideAnotherFrame }), "the app's own address is not enough when the app is itself framed").toBe(false);
    expect(go({ frame: { url: "about:blank", parent: null } }), "no parent: a top frame is will-navigate's").toBe(false);
    expect(go({ frame: child("about:blank", "https://evil.example/app.html") })).toBe(false);
    expect(go({ frame: child("about:blank", `${BOX}/artifact-pages/${ID}`) }), "a page's own document is not the app").toBe(false);
    expect(go({ frame: child("about:blank", "file:///other/index.html") })).toBe(false);
    expect(go({ frame: child("about:blank", "file:///app/out/renderer/index.html#/x") })).toBe(true);
  });

  it("fails closed: a frame with no known state, or a frame address that can't be read, is refused", () => {
    expect(go({ frame: null })).toBe(false);
    expect(go({ frame: child("::::") })).toBe(false);
  });
});

describe("installFrameNavigationGuard", () => {
  /** a stand-in WebContents that keeps the one listener */
  const rig = (trust = TRUST) => {
    let listener: ((e: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frame?: FrameInfo | null; preventDefault(): void }) => void) | null = null;
    installFrameNavigationGuard({ on: (event, l) => { expect(event).toBe("will-frame-navigate"); listener = l; } }, () => trust);
    return (e: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frame?: FrameInfo | null }) => {
      const preventDefault = vi.fn();
      listener!({ ...e, preventDefault });
      return preventDefault.mock.calls.length > 0;
    };
  };

  it("prevents a sub-frame's navigation to another address and lets its first load through", () => {
    const prevented = rig();
    expect(prevented({ url: "https://evil.example/", isMainFrame: false, frame: child(PAGE) })).toBe(true);
    expect(prevented({ url: PAGE, isMainFrame: false, frame: child("about:blank") })).toBe(false);
  });

  it("prevents a navigation of a frame that is already gone, and of a nested frame", () => {
    const prevented = rig();
    expect(prevented({ url: PAGE, isMainFrame: false, frame: null })).toBe(true);
    expect(prevented({ url: PAGE, isMainFrame: false, frame: { url: "about:blank", parent: { url: PAGE, parent: { url: APP, parent: null } } } })).toBe(true);
  });

  it("reads the trust at each event: the box paired later is allowed from then on, one unpaired is not", () => {
    let trust: { boxOrigin: string | null; appUrl: string } = { boxOrigin: null, appUrl: APP };
    let listener: ((e: { url: string; isMainFrame: boolean; frame?: FrameInfo | null; preventDefault(): void }) => void) | null = null;
    installFrameNavigationGuard({ on: (_e, l) => { listener = l; } }, () => trust);
    const prevents = () => { const preventDefault = vi.fn(); listener!({ url: PAGE, isMainFrame: false, frame: child("about:blank", APP), preventDefault }); return preventDefault.mock.calls.length > 0; };
    expect(prevents()).toBe(true);
    trust = { boxOrigin: BOX, appUrl: APP };
    expect(prevents()).toBe(false);
  });
});

// A page can post any message whenever it likes; what the main process can trust is a report from outside the page's realm: the preload's isolated world saw an `isTrusted` click on a link.
describe("createLinkGate", () => {
  const LINK = "https://example.com/setup";
  const rig = () => {
    let t = 1_000_000;
    const gate = createLinkGate({ now: () => t, windowMs: 1500 });
    return { gate, tick: (ms: number) => void (t += ms) };
  };

  it("opens the link that was clicked, once", () => {
    const { gate } = rig();
    gate.noteLinkClick(LINK);
    expect(gate.authorize(LINK)).toBe(true);
    expect(gate.authorize(LINK), "one click, one open").toBe(false);
  });

  it("opens nothing for a page that was not clicked: no click report at all, whatever the page says", () => {
    const { gate } = rig();
    expect(gate.authorize(LINK)).toBe(false);
    expect(gate.authorize("https://evil.example/")).toBe(false);
  });

  it("a click on another link, or on something that is not a link (no report), can't authorize this one or any other address", () => {
    const { gate } = rig();
    gate.noteLinkClick("https://other.example/chat-link");
    expect(gate.authorize(LINK)).toBe(false);
    expect(gate.authorize("https://evil.example/")).toBe(false);
    expect(gate.authorize("https://other.example/chat-link"), "(the one that was clicked is still its own)").toBe(true);
  });

  it("a timer that fires after the click is too late; one inside the window is the click's own", () => {
    const early = rig();
    early.gate.noteLinkClick(LINK);
    early.tick(1499);
    expect(early.gate.authorize(LINK)).toBe(true);
    const late = rig();
    late.gate.noteLinkClick(LINK);
    late.tick(1501);
    expect(late.gate.authorize(LINK)).toBe(false);
  });

  it("two quick clicks on two links are two opens, in either order; a second click on the same link is a second open", () => {
    const { gate } = rig();
    gate.noteLinkClick(LINK);
    gate.noteLinkClick("https://example.com/other");
    expect(gate.authorize("https://example.com/other")).toBe(true);
    expect(gate.authorize(LINK)).toBe(true);
    gate.noteLinkClick(LINK);
    gate.noteLinkClick(LINK);
    expect(gate.authorize(LINK)).toBe(true);
    expect(gate.authorize(LINK)).toBe(true);
    expect(gate.authorize(LINK)).toBe(false);
  });

  it("compares addresses as addresses (normalised), not as text; an unparseable one never matches and is never recorded", () => {
    const { gate } = rig();
    gate.noteLinkClick("https://EXAMPLE.com:443/setup");
    expect(gate.authorize("https://example.com/setup")).toBe(true);
    gate.noteLinkClick("not a url");
    expect(gate.authorize("not a url")).toBe(false);
  });
});

describe("isTrustedPageFrame", () => {
  it("only a page or widget frame of the box, directly under the app's own page, may report a click", () => {
    const page = { url: PAGE, parent: { url: `${APP}?demo`, parent: null } };
    expect(isTrustedPageFrame(page, TRUST)).toBe(true);
    expect(isTrustedPageFrame({ ...page, url: `${BOX}/widgets/${ID}` }, TRUST)).toBe(true);
    expect(isTrustedPageFrame({ ...page, url: "https://evil.example/artifact-pages/" + ID }, TRUST), "another origin").toBe(false);
    expect(isTrustedPageFrame({ ...page, url: `${BOX}/rpc/x` }, TRUST), "the box's other routes").toBe(false);
    expect(isTrustedPageFrame({ ...page, parent: { url: PAGE, parent: { url: APP, parent: null } } }, TRUST), "nested").toBe(false);
    expect(isTrustedPageFrame({ ...page, parent: { url: "https://evil.example/", parent: null } }, TRUST), "another top page").toBe(false);
    expect(isTrustedPageFrame({ ...page, parent: null }, TRUST), "the main frame itself").toBe(false);
    expect(isTrustedPageFrame(page, { ...TRUST, boxOrigin: null })).toBe(false);
    expect(isTrustedPageFrame(null, TRUST)).toBe(false);
  });
});

describe("openPageLinkChecked", () => {
  const LINK = "https://example.com/setup";

  it("opens a link a trusted click was reported on, once, through the system browser", async () => {
    const gate = createLinkGate();
    const open = vi.fn(async (_h: string) => {});
    expect(await openPageLinkChecked(gate, LINK, open)).toEqual({ opened: false });
    gate.noteLinkClick(LINK);
    expect(await openPageLinkChecked(gate, LINK, open)).toEqual({ opened: true });
    expect(open).toHaveBeenCalledExactlyOnceWith(LINK);
    expect(await openPageLinkChecked(gate, LINK, open)).toEqual({ opened: false });
  });

  it("opens only http(s): a mailto, a file or a script is refused even with a click on it, and nothing but a string is looked at", async () => {
    const gate = createLinkGate();
    const open = vi.fn(async (_h: string) => {});
    for (const bad of ["mailto:a@b.co", "file:///etc/passwd", "javascript:alert(1)", 5, null, { href: LINK }]) {
      if (typeof bad === "string") gate.noteLinkClick(bad);
      expect(await openPageLinkChecked(gate, bad, open), String(bad)).toEqual({ opened: false });
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("a failure of the OS open rejects (the caller says so), after the click is spent", async () => {
    const gate = createLinkGate();
    gate.noteLinkClick(LINK);
    await expect(openPageLinkChecked(gate, LINK, async () => { throw new Error("no browser"); })).rejects.toThrow("no browser");
    expect(await openPageLinkChecked(gate, LINK, async () => {})).toEqual({ opened: false });
  });
});

// The screenshot bridge of pinned feedback (HTML artifacts step 4): whatever is asked, only a spot INSIDE the open page's own frame can be captured.
describe("the screenshot of a spot of a page (cropInFrame, capturePageCropChecked)", () => {
  const FRAME: Rect = { x: 300, y: 100, width: 800, height: 600 };
  const image = (empty = false) => ({ isEmpty: () => empty, toJPEG: vi.fn(() => new Uint8Array([1, 2, 3])) });

  it("a spot inside the frame is taken where it is on the window: the frame's top left plus the spot's own place", () => {
    expect(cropInFrame(FRAME, { x: 10, y: 20, width: 100, height: 50 })).toEqual({ x: 310, y: 120, width: 100, height: 50 });
  });

  it("a request that reaches out of the frame is cut to the frame (never the sidebar to its left, the bar above or the composer below)", () => {
    expect(cropInFrame(FRAME, { x: -50, y: 550, width: 200, height: 200 })).toEqual({ x: 300, y: 650, width: 150, height: 50 });
    expect(cropInFrame(FRAME, { x: 700, y: -30, width: 400, height: 100 })).toEqual({ x: 1000, y: 100, width: 100, height: 70 });
  });

  it("a request wholly outside the frame is nothing, and one that is not a rectangle, or is not a spot-sized one, is refused", () => {
    expect(cropInFrame(FRAME, { x: -300, y: 0, width: 100, height: 100 })).toBeNull();
    expect(cropInFrame(FRAME, { x: 0, y: 900, width: 100, height: 100 })).toBeNull();
    for (const bad of [null, "x", 5, {}, { x: 0, y: 0, width: 0, height: 10 }, { x: 0, y: 0, width: 10, height: -1 }, { x: NaN, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: Infinity, height: 10 }, { x: "0", y: 0, width: 10, height: 10 }]) {
      expect(() => cropInFrame(FRAME, bad), JSON.stringify(bad)).toThrow(/Refused/);
    }
    expect(() => cropInFrame(FRAME, { x: 0, y: 0, width: CROP_LIMIT.width + 1, height: 10 })).toThrow(/larger than a spot/);
    expect(() => cropInFrame(FRAME, { x: 0, y: 0, width: 10, height: CROP_LIMIT.height + 1 })).toThrow(/larger than a spot/);
    expect(cropInFrame(FRAME, { x: 0, y: 0, width: CROP_LIMIT.width, height: CROP_LIMIT.height })).not.toBeNull();
  });

  it("whatever is asked, the pixels taken are inside the frame's rectangle (a sweep of awkward requests)", () => {
    const taken: Rect[] = [];
    const inside = (r: Rect) => r.x >= FRAME.x && r.y >= FRAME.y && r.x + r.width <= FRAME.x + FRAME.width && r.y + r.height <= FRAME.y + FRAME.height;
    const asks = [-5000, -1, 0, 0.5, 1, 399, 400, 799, 800, 801, 5000];
    for (const x of asks) for (const y of asks) for (const w of [1, 50, 800]) for (const h of [1, 50, 600]) {
      try {
        const area = cropInFrame(FRAME, { x, y, width: w, height: h });
        if (area) taken.push(area);
      } catch {
        // refused: nothing is taken
      }
    }
    expect(taken.length).toBeGreaterThan(100);
    expect(taken.filter((r) => !inside(r))).toEqual([]);
  });

  it("takes the cut rectangle from the window and answers the JPEG; the frame's place is asked of the app's own page, never given by the caller", async () => {
    const capture = vi.fn(() => Promise.resolve(image()));
    const frameRect = vi.fn(() => Promise.resolve(FRAME));
    const out = await capturePageCropChecked({ request: { x: -50, y: 550, width: 200, height: 200 }, frameRect, capture });
    expect(capture).toHaveBeenCalledExactlyOnceWith({ x: 300, y: 650, width: 150, height: 50 });
    expect(out.jpeg).toEqual(new Uint8Array([1, 2, 3]));
    expect(frameRect).toHaveBeenCalledOnce();
  });

  it("at a zoom the window's pixels are scaled with it (what the page shows at 125% takes 125% of the pixels)", async () => {
    const capture = vi.fn(() => Promise.resolve(image()));
    await capturePageCropChecked({ request: { x: 0, y: 0, width: 100, height: 40 }, frameRect: () => Promise.resolve(FRAME), capture, zoom: 1.25 });
    expect(capture).toHaveBeenCalledExactlyOnceWith({ x: 375, y: 125, width: 125, height: 50 });
  });

  it("with no open page frame it takes nothing and says so; a spot off the screen, a refused request and an empty capture all reject with their reason", async () => {
    const capture = vi.fn(() => Promise.resolve(image()));
    await expect(capturePageCropChecked({ request: { x: 0, y: 0, width: 10, height: 10 }, frameRect: () => Promise.resolve(null), capture })).rejects.toThrow("There is no open page to take a screenshot of.");
    await expect(capturePageCropChecked({ request: { x: 0, y: 5000, width: 10, height: 10 }, frameRect: () => Promise.resolve(FRAME), capture })).rejects.toThrow("That spot is not on the screen.");
    await expect(capturePageCropChecked({ request: { x: 0, y: 0, width: 5000, height: 10 }, frameRect: () => Promise.resolve(FRAME), capture })).rejects.toThrow(/Refused/);
    await expect(capturePageCropChecked({ request: { x: 0, y: 0, width: 10, height: 10 }, frameRect: () => Promise.resolve(FRAME), capture: () => Promise.resolve(image(true)) })).rejects.toThrow("The screenshot came out empty.");
    expect(capture).not.toHaveBeenCalled();
  });

  it("finds the frame by a fixed script over the open page dialog's marked frame only", () => {
    expect(PAGE_CAPTURE_SELECTOR).toBe('dialog[data-testid="wm-artifact-page"][open] iframe[data-page-capture]');
    expect(PAGE_FRAME_RECT_SCRIPT).toContain(JSON.stringify(PAGE_CAPTURE_SELECTOR));
    expect(PAGE_FRAME_RECT_SCRIPT).not.toMatch(/\$\{|\+\s*request/);
  });
});

describe("createPageCaptureHandler (the IPC handler of the screenshot bridge)", () => {
  const BOX = "https://box.example";
  const APP = "file:///app/index.html";
  const trust = () => ({ boxOrigin: BOX, appUrl: APP });
  const appFrame = { url: APP, parent: null };
  const pageFrame = { url: `${BOX}/artifact-pages/${"a".repeat(64)}`, parent: appFrame };
  const setup = (frames: unknown[] = [pageFrame], rect: Rect | null = { x: 300, y: 100, width: 800, height: 600 }) => {
    const mainFrame = { frames: frames as FrameInfo[], executeJavaScript: vi.fn(() => Promise.resolve(rect)) };
    const capturePage = vi.fn((_r: Rect) => Promise.resolve({ isEmpty: () => false, toJPEG: () => new Uint8Array([7]) }));
    const contents = { mainFrame, getZoomFactor: () => 1, capturePage };
    return { contents, mainFrame, capturePage, handle: createPageCaptureHandler(contents, trust) };
  };

  it("takes a spot of the open page for the app's own page, cut to the frame's rectangle, asking the frame's place of the app's page by the fixed script", async () => {
    const { handle, contents, mainFrame, capturePage } = setup();
    await expect(handle({ sender: contents, senderFrame: mainFrame }, { x: -20, y: 10, width: 100, height: 50 })).resolves.toEqual({ jpeg: new Uint8Array([7]) });
    expect(capturePage).toHaveBeenCalledExactlyOnceWith({ x: 300, y: 110, width: 80, height: 50 });
    expect(mainFrame.executeJavaScript).toHaveBeenCalledExactlyOnceWith(PAGE_FRAME_RECT_SCRIPT);
  });

  it("refuses any other asker: another window's contents, a sub-frame (a page's own frame can't reach it, and must not be able to ask), nothing", async () => {
    const { handle, contents, mainFrame, capturePage } = setup();
    await expect(handle({ sender: {}, senderFrame: mainFrame }, { x: 0, y: 0, width: 10, height: 10 })).rejects.toThrow(/Refused: only the app's own page/);
    await expect(handle({ sender: contents, senderFrame: pageFrame }, { x: 0, y: 0, width: 10, height: 10 })).rejects.toThrow(/Refused/);
    await expect(handle({ sender: contents, senderFrame: null }, { x: 0, y: 0, width: 10, height: 10 })).rejects.toThrow(/Refused/);
    expect(capturePage).not.toHaveBeenCalled();
  });

  it("takes nothing when no page frame of the box is there (a frame of another site, a widget under another parent, no frame), and says so", async () => {
    for (const frames of [[], [{ url: "https://evil.example/artifact-pages/" + "a".repeat(64), parent: appFrame }], [{ url: `${BOX}/artifact-pages/${"a".repeat(64)}`, parent: { url: "https://other.example/", parent: null } }]]) {
      const { handle, contents, mainFrame, capturePage } = setup(frames);
      await expect(handle({ sender: contents, senderFrame: mainFrame }, { x: 0, y: 0, width: 10, height: 10 })).rejects.toThrow("There is no open page to take a screenshot of.");
      expect(capturePage).not.toHaveBeenCalled();
    }
    const none = setup([pageFrame], null);
    await expect(none.handle({ sender: none.contents, senderFrame: none.mainFrame }, { x: 0, y: 0, width: 10, height: 10 })).rejects.toThrow("There is no open page to take a screenshot of.");
  });
});
