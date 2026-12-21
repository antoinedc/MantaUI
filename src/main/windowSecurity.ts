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
  /** May the page open `url` now? Only a link that was clicked, within the window, once. Consumes the click when it may. Never while Comment mode is on. */
  authorize(url: string): boolean;
  /**
   * Comment mode of the page panel: while it is on, NO link request is authorized (and no click is remembered, so none can be used the moment it goes off). The page can't ask for this: it comes from the app's own
   * page (`createPageCommentModeHandler`), and in Comment mode the person is pinning, never following links, whatever the page's own script says.
   */
  setCommentMode(on: boolean): void;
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
  let commenting = false;
  const fresh = () => {
    const t = now();
    clicks = clicks.filter((c) => t - c.at <= windowMs);
  };
  return {
    noteLinkClick: (href) => {
      const h = hrefOrNull(href);
      if (h === null || commenting) return;
      fresh();
      clicks.push({ at: now(), href: h });
    },
    setCommentMode: (on) => {
      commenting = on;
      clicks = [];
    },
    authorize: (url) => {
      if (commenting) return false;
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

/** The slice of the main window's `WebContents` the Comment-mode handler uses (a test hands a stand-in). */
export type PageCommentContents = { mainFrame: unknown };

/**
 * The IPC handler of "Comment mode is on / off" (pinned feedback, HTML artifacts step 4). Only the app's own page may say it (the top frame of the main window; the preload exposes it to no sub-frame, so a page
 * can't turn links back on). It is a boolean, nothing else.
 */
export function createPageCommentModeHandler(contents: PageCommentContents, gate: Pick<LinkGate, "setCommentMode">) {
  return (e: { sender: unknown; senderFrame: unknown }, on: unknown): Promise<void> => {
    if (e.sender !== contents || e.senderFrame !== contents.mainFrame) return Promise.reject(new Error("Refused: only the app's own page may turn links off."));
    if (typeof on !== "boolean") return Promise.reject(new Error("Refused: Comment mode is on or off."));
    gate.setCommentMode(on);
    return Promise.resolve();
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
