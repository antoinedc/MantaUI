// The frame a page runs in (HTML artifacts step 1, spec §2). The rules this file keeps, each pinned by PageFrame.test.tsx:
//   - `<iframe src sandbox="allow-scripts" referrerpolicy="no-referrer">`, nothing more granted. NEVER `srcdoc` (it inherits the app's CSP, `script-src 'self'`, and no inline script would run) and NEVER
//     `allow-same-origin` (with allow-scripts the page could take its own sandbox off). The address is the box's page route, which sends its own CSP (`connect-src 'none'`); the box token is not in it.
//   - the page can say one thing to the app: `{ open: <address> }`, a link the person clicked. It is accepted only from THIS frame's window (`event.source`: a sandboxed frame's origin reads "null", so the
//     origin can't tell frames apart), with exactly that shape and an http(s) address. Everything else is dropped without a word: a page can send what it likes.
//   - an inline frame (a chat snippet, a report's page) may also say `{ height: <px> }`, the content's height: the same rule (this frame's window only, exactly that shape), and the number is bounded by `heightFromFrameMessage`.
//   - and even the link is only a request. What the page says proves nothing (its script runs in the page's realm), so WHETHER a link opens is not decided here: on the desktop the main process opens it, and only when
//     the browser itself saw a real click (or Enter) on that very link a moment ago (`main/windowSecurity.ts` `createLinkGate`). Where there is no main process (the web client) the best check there is is the window's
//     transient user activation, and where the browser can't say, nothing opens (fail closed). A refusal is said in a toast, never silence.
//   - the frame never navigates away: the box's link script stops link clicks, the desktop's main process refuses any other navigation of a sub-frame (`will-frame-navigate`).

import { useEffect, useRef } from "react";
import { getMantaPreload } from "../preloadAccess";
import { useStore } from "../store";
import { heightFromFrameMessage, linkFromFrameMessage } from "./pageView";

const REFUSED = "The page tried to open a link without a click on it, so it was blocked.";
const FAILED = "Couldn’t open the link in your browser.";

/** Hand a link the page offered to the system browser, if the person really clicked it. Resolves to what to tell them (null: it opened). */
export async function openPageLink(href: string): Promise<string | null> {
  const preload = getMantaPreload();
  if (preload) {
    // the desktop: the main process decides, from the input and the link under the pointer that the browser itself saw
    const out = await preload.openPageLink(href);
    return out.opened ? null : REFUSED;
  }
  // no main process: the window's transient user activation is all there is; no way to check it means no open
  const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
  if (!activation?.isActive) return REFUSED;
  await window.api.openExternal(href);
  return null;
}

export function PageFrame({ src, title, onLoad, onHeight, lazy = false }: { src: string; title: string; onLoad?: () => void; onHeight?: (height: number) => void; lazy?: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const heightRef = useRef(onHeight);
  heightRef.current = onHeight;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || event.source !== win) return;
      const height = heightFromFrameMessage(event.data);
      if (height !== null) {
        heightRef.current?.(height);
        return;
      }
      const href = linkFromFrameMessage(event.data);
      if (!href) return;
      // a refusal or a failure is said, never swallowed
      const say = (message: string) => useStore.getState().pushAppToast({ tone: "error", message });
      void openPageLink(href).then((refusal) => refusal && say(refusal), () => say(FAILED));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    // keyed by its address: another version is another frame (a frame that has loaded one page may not navigate to another: `will-frame-navigate`)
    <iframe
      key={src}
      ref={frame}
      className="wm-pframe"
      src={src}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      title={title}
      loading={lazy ? "lazy" : undefined}
      onLoad={onLoad}
    />
  );
}
