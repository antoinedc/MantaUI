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
