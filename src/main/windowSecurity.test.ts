import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  createPageCommentModeHandler,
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

// Comment mode of the page panel (HTML artifacts step 4): the gate refuses every link request while it is on, whatever the page's script says.
describe("Comment mode in the link gate (setCommentMode, createPageCommentModeHandler)", () => {
  const URL_A = "https://example.com/setup";

  it("while Comment mode is on no link request is authorized, even one for a link a real click was just reported on", () => {
    let t = 1000;
    const gate = createLinkGate({ now: () => t });
    gate.noteLinkClick(URL_A);
    gate.setCommentMode(true);
    expect(gate.authorize(URL_A)).toBe(false);
    gate.noteLinkClick(URL_A);
    expect(gate.authorize(URL_A)).toBe(false);
    t += 10;
    expect(gate.authorize("https://evil.example/forged")).toBe(false);
  });

  it("a click made in Comment mode, or before it, can't be used the moment it goes off: outside Comment mode a link needs its own fresh click", () => {
    const gate = createLinkGate({ now: () => 1000 });
    gate.noteLinkClick(URL_A);
    gate.setCommentMode(true);
    gate.noteLinkClick(URL_A);
    gate.setCommentMode(false);
    expect(gate.authorize(URL_A)).toBe(false);
    gate.noteLinkClick(URL_A);
    expect(gate.authorize(URL_A)).toBe(true);
    expect(gate.authorize(URL_A)).toBe(false);
  });

  it("openPageLinkChecked opens nothing in Comment mode, and opens the clicked link outside it", async () => {
    const gate = createLinkGate();
    const open = vi.fn(() => Promise.resolve());
    gate.setCommentMode(true);
    gate.noteLinkClick(URL_A);
    await expect(openPageLinkChecked(gate, URL_A, open)).resolves.toEqual({ opened: false });
    gate.setCommentMode(false);
    gate.noteLinkClick(URL_A);
    await expect(openPageLinkChecked(gate, URL_A, open)).resolves.toEqual({ opened: true });
    expect(open).toHaveBeenCalledExactlyOnceWith(URL_A);
  });

  it("the handler takes a boolean from the app's own page only: another window, a sub-frame and a non-boolean are refused and change nothing", async () => {
    const contents = { mainFrame: {} };
    const gate = { setCommentMode: vi.fn() };
    const handle = createPageCommentModeHandler(contents, gate);
    await expect(handle({ sender: contents, senderFrame: contents.mainFrame }, true)).resolves.toBeUndefined();
    expect(gate.setCommentMode).toHaveBeenCalledExactlyOnceWith(true);
    await expect(handle({ sender: {}, senderFrame: contents.mainFrame }, false)).rejects.toThrow(/Refused/);
    await expect(handle({ sender: contents, senderFrame: {} }, false)).rejects.toThrow(/Refused/);
    await expect(handle({ sender: contents, senderFrame: null }, false)).rejects.toThrow(/Refused/);
    for (const bad of ["true", 1, null, undefined, {}]) await expect(handle({ sender: contents, senderFrame: contents.mainFrame }, bad)).rejects.toThrow(/Refused: Comment mode is on or off/);
    expect(gate.setCommentMode).toHaveBeenCalledOnce();
  });
});

// The screenshot of a pinned spot (HTML artifacts step 4) was built as a bridge that captured window pixels for a rectangle the renderer named, and removed in the security review: those pixels can't be proven to come
// from the trusted page frame (app overlays, zoom rounding), and a page's pin message started a capture with no trusted gesture. Nothing of it may come back without a new design.
describe("no screenshot bridge", () => {
  it("the preload, the main process, the IPC names and the renderer's preload type carry no capture of the window for a page", () => {
    for (const file of ["src/preload/index.ts", "src/main/index.ts", "src/main/windowSecurity.ts", "src/shared/types.ts", "src/renderer/preloadAccess.ts", "src/renderer/work/usePagePins.ts", "src/renderer/work/PageFrame.tsx"]) {
      const code = readFileSync(resolve(process.cwd(), file), "utf8").replace(/\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/capturePage|capture-crop|pageCapture|capturePageCrop|data-page-capture/);
    }
  });
});
