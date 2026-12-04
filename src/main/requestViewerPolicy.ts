import type { WebContents } from "electron";

/** Ticket URLs never carry a login token and may only address the paired box. */
export function isRequestTicket(url: string, boxUrl: string): boolean {
  try {
    const u = new URL(url), box = new URL(boxUrl);
    return u.protocol === "https:" && u.origin === box.origin && !u.username && !u.password && !u.search && !u.hash && /^\/api\/requests\/view\/[A-Za-z0-9_-]+$/.test(u.pathname);
  } catch { return false; }
}
export function allowRequestFrameNavigation({ url, current, initiator, frameName, boxUrl }: { url: string; current: string; initiator: string; frameName: string; boxUrl: string }): boolean {
  // An untrusted document can never initiate another navigation, even to a
  // different valid ticket. Only the trusted host may mount a fresh viewer.
  if (isRequestTicket(current, boxUrl) || isRequestTicket(initiator, boxUrl)) return false;
  return frameName !== "manta-request-viewer" || isRequestTicket(url, boxUrl);
}

/** Host-owned defense; HTML never receives a navigation or message bridge. */
export function installRequestViewerGuard(contents: WebContents, boxUrl: () => string): void {
  const ticketFrames = new WeakSet<object>();
  let viewerActive = false;
  contents.on("ipc-message", (event, channel, value) => {
    if (channel === "requests:viewer-active" && event.senderFrame === contents.mainFrame) viewerActive = value === true;
  });
  contents.on("will-frame-navigate", (event) => {
    const frame = event.frame;
    const allowed = allowRequestFrameNavigation({ url: event.url, current: frame.url, initiator: event.initiator?.url ?? "", frameName: frame.name, boxUrl: boxUrl() });
    if (!allowed || ticketFrames.has(frame)) event.preventDefault();
    else if (frame.name === "manta-request-viewer") ticketFrames.add(frame);
  });
  contents.on("will-redirect", (event) => {
    if (ticketFrames.has(event.frame) || isRequestTicket(event.frame.url, boxUrl())) event.preventDefault();
  });
  // Escape typed inside an opaque cross-origin iframe does not bubble to the
  // native dialog's document. Capture the trusted desktop key, not page messages.
  contents.on("before-input-event", (event, input) => {
    if (viewerActive && input.type === "keyDown" && input.key === "Escape") {
      event.preventDefault();
      contents.send("requests:viewer-escape");
    }
  });
}
