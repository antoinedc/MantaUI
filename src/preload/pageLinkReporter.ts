// Runs in a SUB-frame (a page or widget) in the preload's isolated world, which the page's own scripts can't reach (HTML artifacts, review item 1). It tells the main process when a PERSON clicked a link in the
// frame: a `click` (or `auxclick`) that is `isTrusted`, which only the browser itself creates for a real click or Enter, never a script's `a.click()` or `dispatchEvent`. It reports the address the link
// resolves to, the same way the box's link script resolves it. The main process decides what to do with the report (`main/windowSecurity.ts` `createLinkGate`); nothing is exposed to the page.
// (The preload is compiled without the DOM lib: the few things it touches are described here, and `defaultEnv` is the frame's own `window` and `document`.)
import { ipcRenderer } from "electron";
import { IPC } from "../shared/types.js";

type NodeLike = { localName?: string; hasAttribute?(name: string): boolean; getAttribute?(name: string): string | null };
type ClickLike = { isTrusted: boolean; composedPath(): unknown[] };
export type ReporterEnv = {
  /** Listen for `type` on the frame's window in the capture phase (so before any script of the page that registered later). */
  listen(type: "click" | "auxclick", fn: (event: ClickLike) => void): void;
  /** The address a link's `href` resolves to in this document. */
  resolve(href: string): string;
  report(href: string): void;
};

const defaultEnv = (): ReporterEnv => {
  const g = globalThis as unknown as { addEventListener(type: string, fn: (e: ClickLike) => void, capture: boolean): void; document: { baseURI: string } };
  return {
    listen: (type, fn) => g.addEventListener(type, fn, true),
    resolve: (href) => new URL(href, g.document.baseURI).href,
    report: (href) => ipcRenderer.send(IPC.pageLinkClicked, href),
  };
};

export function installPageLinkReporter(env: ReporterEnv = defaultEnv()): void {
  const report = (event: ClickLike) => {
    if (!event.isTrusted) return;
    const link = (event.composedPath() as NodeLike[]).find((n) => n?.localName === "a" && n.hasAttribute?.("href"));
    if (!link) return;
    try {
      env.report(env.resolve(link.getAttribute?.("href") ?? ""));
    } catch {
      // an address that can't be resolved is no link to report
    }
  };
  env.listen("click", report);
  env.listen("auxclick", report);
}
