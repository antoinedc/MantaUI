// Runs in a SUB-frame (a page or widget) in the preload's isolated world, which the page's own scripts can't reach (HTML artifacts, review item 1). It tells the main process when a PERSON clicked a link in the
// frame: a `click` (or `auxclick`) that is `isTrusted`, which only the browser itself creates for a real click or Enter, never a script's `a.click()` or `dispatchEvent`. It reports the address the link
// resolves to, the same way the box's link script resolves it. The main process decides what to do with the report (`main/windowSecurity.ts` `createLinkGate`); nothing is exposed to the page.
import { ipcRenderer } from "electron";
import { IPC } from "../shared/types.js";

export function installPageLinkReporter(): void {
  const report = (event: Event) => {
    if (!event.isTrusted) return;
    const link = event.composedPath().find((n): n is Element => n instanceof Element && n.localName === "a" && n.hasAttribute("href"));
    if (!link) return;
    let href: string;
    try {
      href = new URL(link.getAttribute("href") ?? "", document.baseURI).href;
    } catch {
      return;
    }
    ipcRenderer.send(IPC.pageLinkClicked, href);
  };
  window.addEventListener("click", report, true);
  window.addEventListener("auxclick", report, true);
}
