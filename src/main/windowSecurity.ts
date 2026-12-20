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
// the person clicked SOMEWHERE in the window lately. What the main process can see, and the page can't forge, is the input the browser itself received (`input-event`, `before-input-event`) and the link the browser's
// hit-testing says is under the pointer or has the keyboard focus (`update-target-url`: the real anchor's resolved address, emitted for a frame as for the page). The gate puts them together:
//   an open is allowed only for the address of the link that was under the pointer / focused AT a real mouse release or Enter, only within `windowMs` of it, and each such input allows ONE open.
// A click on something else (a button, the app's own chrome), a click on another link, an input that was already used, or a timer that fires after the window, can't authorize an open.

export type LinkGate = {
  /** A real mouse release (`input-event` `mouseUp`) or Enter key arrived: remembers which link was under the pointer / focused at that moment (none: nothing to authorize). */
  noteClick(): void;
  /** The browser says this link (or none: "") is under the pointer / focused (`update-target-url`). */
  noteHover(url: string): void;
  /** May the page open `url` now? Only the link that was clicked, within the window, once. Consumes the click when it may. */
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
  let click: { at: number; link: string } | null = null;
  let hover: string | null = null;
  return {
    // the link under the pointer AT THE CLICK is what the click was on: a click on a button, the app's own chrome or nothing has no link, and moving the pointer onto a link afterwards doesn't give it one
    noteClick: () => {
      click = hover === null ? null : { at: now(), link: hover };
    },
    noteHover: (url) => {
      hover = url === "" ? null : hrefOrNull(url);
    },
    authorize: (url) => {
      const wanted = hrefOrNull(url);
      if (click === null || wanted === null || click.link !== wanted || now() - click.at > windowMs) return false;
      click = null; // one click, one open
      return true;
    },
  };
}

/** The slice of `WebContents` the link gate listens to. */
export type LinkGateSource = {
  on(event: "input-event", listener: (event: unknown, input: { type: string }) => void): unknown;
  on(event: "before-input-event", listener: (event: unknown, input: { type: string; key: string }) => void): unknown;
  on(event: "update-target-url", listener: (event: unknown, url: string) => void): unknown;
};

/** Feed a gate from the window's own input and hover events. */
export function installLinkGate(contents: LinkGateSource, gate: LinkGate = createLinkGate()): LinkGate {
  contents.on("input-event", (_e, input) => {
    if (input.type === "mouseUp") gate.noteClick();
  });
  contents.on("before-input-event", (_e, input) => {
    if (input.type === "keyDown" && input.key === "Enter") gate.noteClick();
  });
  contents.on("update-target-url", (_e, url) => gate.noteHover(url));
  return gate;
}

/**
 * The desktop's "open a link a page offered" IPC handler: the address must be http(s) and the gate must say a real click is on that very link; then it goes to the system browser through
 * `openExternalChecked`. `{ opened: false }` is a refusal (nothing was opened); a failure of the OS open REJECTS.
 */
export async function openPageLinkChecked(gate: LinkGate, raw: unknown, open: (href: string) => Promise<void>): Promise<{ opened: boolean }> {
  if (typeof raw !== "string" || !externalUrlOrNull(raw)) return { opened: false };
  if (!gate.authorize(raw)) return { opened: false };
  await openExternalChecked(raw, open);
  return { opened: true };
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
