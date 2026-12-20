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

/**
 * Whether a sub-frame's navigation may go ahead (`will-frame-navigate`). Pages and widgets run in sandboxed frames; a frame may load ONLY its own page:
 *   - the main frame is `shouldAllowNavigation`'s (`will-navigate`): not decided here;
 *   - a navigation inside the same document (a #fragment) changes nothing;
 *   - a frame that has not loaded anything yet (blank) may load a page or widget address of the box: its first load;
 *   - a frame that has loaded something may only load that same address again.
 * So a link, a `location = …`, a form post or a meta refresh inside a page goes nowhere, and a frame can't be turned into a browser. A frame with no known state, or an unparseable address, is refused (fail closed).
 */
export function shouldAllowFrameNavigation({ url, isMainFrame, isSameDocument = false, frameUrl }: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frameUrl: string | null }): boolean {
  if (isMainFrame) return true;
  if (frameUrl === null) return false;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (isSameDocument) return true;
  if (frameUrl === "" || frameUrl === "about:blank") return (target.protocol === "https:" || target.protocol === "http:") && FRAME_PATH.test(target.pathname) && target.search === "" && target.hash === "";
  try {
    return new URL(frameUrl).href === target.href;
  } catch {
    return false;
  }
}

/** The slice of Electron's `WebContents` the frame guard needs (a test hands a stand-in; the real one is the window's). */
export type FrameNavigationSource = {
  on(event: "will-frame-navigate", listener: (event: { url: string; isMainFrame: boolean; isSameDocument?: boolean; frame?: { url: string } | null; preventDefault(): void }) => void): unknown;
};

/** Install the sub-frame guard: `will-frame-navigate` is prevented unless `shouldAllowFrameNavigation` says the frame loads its own page. */
export function installFrameNavigationGuard(contents: FrameNavigationSource): void {
  contents.on("will-frame-navigate", (event) => {
    if (!shouldAllowFrameNavigation({ url: event.url, isMainFrame: event.isMainFrame, isSameDocument: event.isSameDocument, frameUrl: event.frame ? event.frame.url : null })) event.preventDefault();
  });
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
