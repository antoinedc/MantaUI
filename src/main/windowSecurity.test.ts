import { describe, it, expect, vi } from "vitest";
import {
  shouldAllowNavigation,
  externalUrlOrNull,
  openExternalChecked,
  shouldAllowFrameNavigation,
  installFrameNavigationGuard,
  createLinkGate,
  installLinkGate,
  openPageLinkChecked,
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

// A page can post any message whenever it likes; what the main process can trust is what the browser itself saw: a real mouse release or Enter, and the link under the pointer at that moment.
describe("createLinkGate", () => {
  const LINK = "https://example.com/setup";
  const rig = () => {
    let t = 1_000_000;
    const gate = createLinkGate({ now: () => t, windowMs: 1500 });
    return { gate, tick: (ms: number) => void (t += ms) };
  };

  it("opens the link that was clicked, once", () => {
    const { gate } = rig();
    gate.noteHover(LINK);
    gate.noteClick();
    expect(gate.authorize(LINK)).toBe(true);
    expect(gate.authorize(LINK), "one click, one open").toBe(false);
  });

  it("opens nothing for a page that was not clicked: no click, no link under the pointer", () => {
    const { gate } = rig();
    expect(gate.authorize(LINK)).toBe(false);
    gate.noteHover(LINK);
    expect(gate.authorize(LINK), "a hover is not a click").toBe(false);
  });

  it("a click elsewhere in the app can't authorize an open: on a button or nothing (no link under the pointer), or on another link", () => {
    const { gate } = rig();
    gate.noteHover("");
    gate.noteClick();
    expect(gate.authorize(LINK)).toBe(false);
    gate.noteHover("https://other.example/chat-link");
    gate.noteClick();
    expect(gate.authorize(LINK), "the click was on another link").toBe(false);
    expect(gate.authorize("https://evil.example/"), "and the page can't pick any other address").toBe(false);
  });

  it("moving the pointer onto a link AFTER an unrelated click does not give that click a link", () => {
    const { gate } = rig();
    gate.noteClick();
    gate.noteHover(LINK);
    expect(gate.authorize(LINK)).toBe(false);
  });

  it("a timer that fires after the click is too late; one inside the window is the click's own", () => {
    const early = rig();
    early.gate.noteHover(LINK);
    early.gate.noteClick();
    early.tick(1499);
    expect(early.gate.authorize(LINK)).toBe(true);
    const late = rig();
    late.gate.noteHover(LINK);
    late.gate.noteClick();
    late.tick(1501);
    expect(late.gate.authorize(LINK)).toBe(false);
  });

  it("compares addresses as addresses (normalised), not as text; an unparseable one never matches", () => {
    const { gate } = rig();
    gate.noteHover("https://EXAMPLE.com:443/setup");
    gate.noteClick();
    expect(gate.authorize("https://example.com/setup")).toBe(true);
    gate.noteHover("not a url");
    gate.noteClick();
    expect(gate.authorize("not a url")).toBe(false);
  });
});

describe("installLinkGate and openPageLinkChecked", () => {
  const LINK = "https://example.com/setup";
  const wire = () => {
    const handlers: Record<string, (e: unknown, a: never) => void> = {};
    const source = { on: (event: string, l: (e: unknown, a: never) => void) => void (handlers[event] = l) } as unknown as Parameters<typeof installLinkGate>[0];
    const gate = installLinkGate(source, createLinkGate());
    return { gate, hover: (u: string) => handlers["update-target-url"]({}, u as never), input: (type: string) => handlers["input-event"]({}, { type } as never), key: (type: string, key: string) => handlers["before-input-event"]({}, { type, key } as never) };
  };

  it("a real mouse release over a link, or Enter on a focused link, authorizes that link; a press, a move or another key does not", async () => {
    const w = wire();
    const open = vi.fn(async (_h: string) => {});
    w.hover(LINK);
    w.input("mouseDown"); w.input("mouseMove"); w.key("keyDown", "a"); w.key("keyUp", "Enter");
    expect(await openPageLinkChecked(w.gate, LINK, open)).toEqual({ opened: false });
    w.input("mouseUp");
    expect(await openPageLinkChecked(w.gate, LINK, open)).toEqual({ opened: true });
    expect(open).toHaveBeenCalledExactlyOnceWith(LINK);
    w.key("keyDown", "Enter");
    expect(await openPageLinkChecked(w.gate, LINK, open)).toEqual({ opened: true });
  });

  it("opens only http(s): a mailto, a file or a script is refused even with a click on it, and nothing but a string is looked at", async () => {
    const w = wire();
    const open = vi.fn(async (_h: string) => {});
    for (const bad of ["mailto:a@b.co", "file:///etc/passwd", "javascript:alert(1)", 5, null, { href: LINK }]) {
      w.hover(typeof bad === "string" ? bad : "");
      w.input("mouseUp");
      expect(await openPageLinkChecked(w.gate, bad, open), String(bad)).toEqual({ opened: false });
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("a failure of the OS open rejects (the caller says so), after the click is spent", async () => {
    const w = wire();
    w.hover(LINK);
    w.input("mouseUp");
    await expect(openPageLinkChecked(w.gate, LINK, async () => { throw new Error("no browser"); })).rejects.toThrow("no browser");
    expect(await openPageLinkChecked(w.gate, LINK, async () => {})).toEqual({ opened: false });
  });
});
