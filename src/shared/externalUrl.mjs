// externalUrl — the ONE parsed policy for an address handed to the operating
// system / a browser (shell.openExternal). Shared by the Electron main process
// (window-open handler, openExternal IPC) and the renderer (terminal links), so
// the two can't drift.
//
// The address is PARSED, never matched by prefix: `https://` has the right
// prefix and is not an address, and a prefix test also lets through look-alikes
// a parser normalises differently from the OS.

/**
 * Returns the parsed URL when `raw` is a valid http: or https: URL, else null.
 *
 * `shell.openExternal` hands an arbitrary string to the operating system, so it
 * must only ever receive user-meaningful web URLs. A file:, smb:, javascript:,
 * registered-custom-scheme URL, or an unparseable string must be dropped
 * (return null), never launched.
 */
export function externalUrlOrNull(raw) {
  if (typeof raw !== "string") return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url;
}

/**
 * What the desktop's openExternal bridge will open: the web policy above, plus
 * a mailto: link that names an address (chat renders mailto: links and routes
 * them through the same bridge). Everything else is null.
 */
export function openableUrlOrNull(raw) {
  const web = externalUrlOrNull(raw);
  if (web) return web;
  if (typeof raw !== "string") return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "mailto:" || url.pathname === "") return null;
  return url;
}
