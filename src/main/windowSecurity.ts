// windowSecurity.ts — shared window-hardening helpers for the Electron main
// process (BET-1324).
//
// The main BrowserWindow (index.ts) applies two guards; the logic lives here
// so it can be unit-tested without Electron:
//
//   • will-navigate   — deny any top-level navigation away from the app's own
//                       URL, so embedded/foreign content can't replace the
//                       whole window with a page of its choosing.
//   • setWindowOpenHandler — only hand http:/https: URLs to the OS; drop
//                       everything else (file:, smb:, javascript:, custom
//                       schemes, unparseable strings) instead of launching it.
//
// Both helpers are pure (no Electron import) so they can be unit-tested in
// isolation.

import { externalUrlOrNull, openableUrlOrNull } from "../shared/externalUrl.mjs";

/**
 * Whether a `will-navigate` target is the app's own URL and may be allowed.
 *
 * The renderer is a single-page app that never initiates a top-level
 * navigation, so the only URL it legitimately navigates to is the page it
 * already holds. Returning true only for an exact match of the current URL
 * (allowing reloads) denies everything else — https://evil.example, a
 * file:///etc/passwd path, a differing same-origin path — while still
 * permitting the app to reload its own page.
 *
 * An unparseable current or target string is denied (fail closed), never
 * passed through.
 */
export function shouldAllowNavigation(currentUrl: string, targetUrl: string): boolean {
  let current: URL;
  let target: URL;
  try {
    current = new URL(currentUrl);
    target = new URL(targetUrl);
  } catch {
    return false;
  }
  return target.href === current.href;
}

/** A box page or widget frame's address: `/artifact-pages/<256-bit id>` (a page artifact) or `/widgets/<256-bit id>` (an inline widget). Nothing else is a frame this app opens. */
const FRAME_PATH = /^\/(?:artifact-pages|widgets)\/[0-9a-f]{64}\/?$/;

/** What the frame guard trusts: the box the app is paired with (its origin) and the app's own page (the only parent a page frame may have). */
export type FrameTrust = { boxOrigin: string | null; appUrl: string };

/** The frame, as far as the guard needs it: where it is, and its parent chain up to the top. */
export type FrameInfo = { url: string; parent?: { url: string; parent?: unknown | null } | null };

const sameDocumentAddress = (a: string, b: string): boolean => {
  try {
    const [x, y] = [new URL(a), new URL(b)];
    return x.protocol === y.protocol && x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return false;
  }
};

/**
 * Whether a sub-frame's navigation may go ahead (`will-frame-navigate`). Pages and widgets run in sandboxed frames; a frame may load ONLY its own page, and only from the box:
 *   - the main frame is `shouldAllowNavigation`'s (`will-navigate`): not decided here;
 *   - the frame must be a DIRECT child of the app's own page (its parent is the top frame and that is `trust.appUrl`): a frame inside a page's frame, or under any other document, never navigates;
 *   - a navigation inside the same document (a #fragment) changes nothing;
 *   - a frame that has not loaded anything yet (blank) may load a page or widget address of THE BOX (`trust.boxOrigin`): its first load;
 *   - a frame that has loaded something may only load that same address again.
 * So a link, a `location = …`, a form post or a meta refresh inside a page goes nowhere, a page of another site can't be framed, and a frame can't be turned into a browser. A frame with no known state, no known
 * box, or an unparseable address is refused (fail closed).
 */
export function shouldAllowFrameNavigation(
  { url, isMainFrame, isSameDocument = false, frame }: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frame: FrameInfo | null },
  trust: FrameTrust,
): boolean {
  if (isMainFrame) return true;
  if (frame === null) return false;
  // a direct child of the top frame, which is the app
  const parent = frame.parent;
  if (!parent || parent.parent) return false;
  if (!sameDocumentAddress(parent.url, trust.appUrl)) return false;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (isSameDocument) return true;
  if (!trust.boxOrigin || target.origin !== trust.boxOrigin) return false;
  const frameUrl = frame.url;
  if (frameUrl === "" || frameUrl === "about:blank") return FRAME_PATH.test(target.pathname) && target.search === "" && target.hash === "";
  try {
    return new URL(frameUrl).href === target.href;
  } catch {
    return false;
  }
}

/** The slice of Electron's `WebContents` the frame guard needs (a test hands a stand-in; the real one is the window's). */
export type FrameNavigationSource = {
  on(event: "will-frame-navigate", listener: (event: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frame?: FrameInfo | null; preventDefault(): void }) => void): unknown;
};

/** Install the sub-frame guard: `will-frame-navigate` is prevented unless `shouldAllowFrameNavigation` says the frame loads its own page from the box. `trust` is read at each event (the box can be paired, or unpaired, later). */
export function installFrameNavigationGuard(contents: FrameNavigationSource, trust: () => FrameTrust): void {
  contents.on("will-frame-navigate", (event) => {
    if (!shouldAllowFrameNavigation({ url: event.url, isMainFrame: event.isMainFrame, isSameDocument: event.isSameDocument, frame: event.frame ?? null }, trust())) event.preventDefault();
  });
}

// ---- the link a person clicked in a page ----------------------------------------------------------------------------------------------------------------------
// A page runs in its own realm and can post any message to the app, whenever it likes. So "the person clicked this link" can't come from the page, and the app's own transient user activation proves only that
// the person clicked SOMEWHERE in the window lately. What the main process can trust is a report from OUTSIDE the page's realm: the app's preload runs in every sub-frame too (`nodeIntegrationInSubFrames`) in its
// own isolated world, where the page's scripts can't reach, and listens for `click` events that are `isTrusted` (a person's click or Enter, never a script's `a.click()` or `dispatchEvent`) on an `<a href>`
// (`src/preload/pageLinkReporter.ts`). It tells the main process which address the link resolves to. (Electron 31 gives no other way: `input-event` is not emitted for input that goes to a cross-process frame,
// and a navigation event carries no user-gesture flag.) The gate puts the report and the page's request together:
//   an open is allowed only for the address of a link a trusted click was reported on, from a page frame of the box, only within `windowMs` of that click, and each click allows ONE open.
// So a page that says "open this" with no click on it, a click on something that is not a link, a click on another link, a click elsewhere in the app, a click that was already used, or a timer that fires after the
// window, can't authorize an open.

export type LinkGate = {
  /** A trusted click on a link whose address is `href` was reported by a page frame. */
  noteLinkClick(href: string): void;
  /** May the page open `url` now? Only a link that was clicked, within the window, once. Consumes the click when it may. */
  authorize(url: string): boolean;
};

const hrefOrNull = (raw: string): string | null => {
  try {
    return new URL(raw).href;
  } catch {
    return null;
  }
};

export function createLinkGate({ now = Date.now, windowMs = 1500 }: { now?: () => number; windowMs?: number } = {}): LinkGate {
  let clicks: Array<{ at: number; href: string }> = [];
  const fresh = () => {
    const t = now();
    clicks = clicks.filter((c) => t - c.at <= windowMs);
  };
  return {
    noteLinkClick: (href) => {
      const h = hrefOrNull(href);
      if (h === null) return;
      fresh();
      clicks.push({ at: now(), href: h });
    },
    authorize: (url) => {
      const wanted = hrefOrNull(url);
      fresh();
      const at = wanted === null ? -1 : clicks.findIndex((c) => c.href === wanted);
      if (at < 0) return false;
      clicks.splice(at, 1); // one click, one open
      return true;
    },
  };
}

/** Is this the frame of a page (or widget) of the box, directly under the app's own page? Only such a frame's click reports count. */
export function isTrustedPageFrame(frame: FrameInfo | null | undefined, trust: FrameTrust): boolean {
  if (!frame || !trust.boxOrigin) return false;
  const parent = frame.parent;
  if (!parent || parent.parent || !sameDocumentAddress(parent.url, trust.appUrl)) return false;
  try {
    const u = new URL(frame.url);
    return u.origin === trust.boxOrigin && FRAME_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * The desktop's "open a link a page offered" IPC handler: the address must be http(s) and the gate must hold a trusted click on that very link; then it goes to the system browser through
 * `openExternalChecked`. `{ opened: false }` is a refusal (nothing was opened); a failure of the OS open REJECTS.
 */
export async function openPageLinkChecked(gate: LinkGate, raw: unknown, open: (href: string) => Promise<void>): Promise<{ opened: boolean }> {
  if (typeof raw !== "string" || !externalUrlOrNull(raw)) return { opened: false };
  if (!gate.authorize(raw)) return { opened: false };
  await openExternalChecked(raw, open);
  return { opened: true };
}

// ---- a screenshot of a spot on a page ------------------------------------------------------------------------------------------------------------------------------
// Pinned feedback (HTML artifacts step 4) can add a narrow picture of the pinned spot to a note. Only the main process can take it, so the renderer asks through ONE narrow bridge, and the bridge is what keeps it
// narrow, whatever is asked:
//   - the request is a rectangle RELATIVE TO THE PAGE'S OWN FRAME (the iframe of the open page panel, found by the main process itself from the app's own page, never named by the caller): it is cut to the frame's
//     rectangle, and nothing of the sidebar, the composer, another window or the rest of the screen can be asked for;
//   - at most `CROP_LIMIT` pixels either way, so it is a crop of a spot and not the whole page;
//   - only the app's own page (the top frame of the main window) may ask, and the preload exposes it to no sub-frame: a page can't reach it;
//   - when no page frame of the box is open, there is nothing to take, and it says so.
export type Rect = { x: number; y: number; width: number; height: number };
export const CROP_LIMIT = { width: 800, height: 600 };
/** The page panel's frame: the iframe of the OPEN page dialog that the panel marked `data-page-capture` (an inline page in a report or a chat never is). */
export const PAGE_CAPTURE_SELECTOR = 'dialog[data-testid="wm-artifact-page"][open] iframe[data-page-capture]';
/** Run in the app's own page: where that frame is on screen (CSS pixels), or null. A constant: nothing the caller sends goes into it. */
export const PAGE_FRAME_RECT_SCRIPT = `(() => { const f = document.querySelector(${JSON.stringify(PAGE_CAPTURE_SELECTOR)}); if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isRect = (v: unknown): v is Rect => typeof v === "object" && v !== null && ["x", "y", "width", "height"].every((k) => finite((v as Record<string, unknown>)[k]));

/**
 * The part of a request (relative to the frame's top left, in the frame's own pixels) that lies inside the frame, as a rectangle in the window's own coordinates, rounded out to whole pixels;
 * null when nothing of it is inside, and an error when it is not a rectangle of a sensible size.
 */
export function cropInFrame(frame: Rect, request: unknown): Rect | null {
  if (!isRect(request) || request.width <= 0 || request.height <= 0) throw new Error("Refused: that is not a rectangle to take.");
  if (request.width > CROP_LIMIT.width || request.height > CROP_LIMIT.height) throw new Error("Refused: that area is larger than a spot of a page.");
  const x0 = Math.max(0, request.x);
  const y0 = Math.max(0, request.y);
  const x1 = Math.min(frame.width, request.x + request.width);
  const y1 = Math.min(frame.height, request.y + request.height);
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { x: Math.floor(frame.x + x0), y: Math.floor(frame.y + y0), width: Math.ceil(x1 - x0), height: Math.ceil(y1 - y0) };
}

/** The slice of a captured image the bridge needs. */
export type CapturedImage = { isEmpty(): boolean; toJPEG(quality: number): Uint8Array };

/**
 * The desktop's "screenshot of a spot of the open page" handler. `frameRect` asks the app's own page where the page panel's frame is; `capture` takes the window's pixels for a rectangle (in the window's own
 * coordinates, scaled by `zoom`, the page's zoom factor). Everything wrong REJECTS with a sentence the person can read.
 */
export async function capturePageCropChecked({ request, frameRect, capture, zoom = 1 }: { request: unknown; frameRect: () => Promise<Rect | null>; capture: (rect: Rect) => Promise<CapturedImage>; zoom?: number }): Promise<{ jpeg: Uint8Array }> {
  const frame = await frameRect();
  if (!frame || !isRect(frame)) throw new Error("There is no open page to take a screenshot of.");
  const area = cropInFrame(frame, request);
  if (!area) throw new Error("That spot is not on the screen.");
  const image = await capture({ x: Math.floor(area.x * zoom), y: Math.floor(area.y * zoom), width: Math.ceil(area.width * zoom), height: Math.ceil(area.height * zoom) });
  if (image.isEmpty()) throw new Error("The screenshot came out empty.");
  return { jpeg: image.toJPEG(80) };
}

/** The parts of the main window's `WebContents` the capture handler uses (a test hands a stand-in). */
export type PageCaptureContents = {
  mainFrame: { frames: FrameInfo[]; executeJavaScript(code: string): Promise<unknown> };
  getZoomFactor(): number;
  capturePage(rect: Rect): Promise<CapturedImage>;
};

/**
 * The IPC handler of the screenshot bridge. Only the app's own page may ask (the top frame of the main window: the preload exposes the bridge to no sub-frame, and a page can't reach it); a page frame of the box
 * must really be there; where the page panel's frame is comes from the app's own page by a fixed script, never from the caller; what is taken is cut to that frame (`capturePageCropChecked`).
 */
export function createPageCaptureHandler(contents: PageCaptureContents, trust: () => FrameTrust) {
  return (e: { sender: unknown; senderFrame: unknown }, request: unknown): Promise<{ jpeg: Uint8Array }> => {
    if (e.sender !== contents || e.senderFrame !== contents.mainFrame) return Promise.reject(new Error("Refused: only the app's own page may take a screenshot of a page."));
    return capturePageCropChecked({
      request,
      zoom: contents.getZoomFactor(),
      frameRect: async () => (contents.mainFrame.frames.some((f) => isTrustedPageFrame(f, trust())) ? ((await contents.mainFrame.executeJavaScript(PAGE_FRAME_RECT_SCRIPT)) as Rect | null) : null),
      capture: (rect) => contents.capturePage(rect),
    });
  };
}

// The parsed http/https policy lives in src/shared so the renderer applies the
// very same one (terminal links); re-exported here for the main-process callers.
export { externalUrlOrNull };

/**
 * The desktop `openExternal` IPC handler. The renderer is not trusted to have
 * validated what it sends, so the address is checked here, with the same parsed
 * policy as the window-open handler, before the OS is asked to open anything.
 * A refused address REJECTS (the caller sees why) rather than resolving as if it
 * had opened.
 */
export async function openExternalChecked(
  raw: string,
  open: (href: string) => Promise<void>,
): Promise<void> {
  const url = openableUrlOrNull(raw);
  if (!url) throw new Error("Refused to open an address that is not a valid http(s) or mailto link");
  await open(url.href);
}
