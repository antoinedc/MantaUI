// The frame a page runs in (HTML artifacts step 1, spec §2). The rules this file keeps, each pinned by PageFrame.test.tsx:
//   - `<iframe src sandbox="allow-scripts" referrerpolicy="no-referrer">`, nothing more granted. NEVER `srcdoc` (it inherits the app's CSP, `script-src 'self'`, and no inline script would run) and NEVER
//     `allow-same-origin` (with allow-scripts the page could take its own sandbox off). The address is the box's page route, which sends its own CSP (`connect-src 'none'`); the box token is not in it.
//   - the page can say one thing to the app: `{ open: <address> }`, a link the person clicked. It is accepted only from THIS frame's window (`event.source`: a sandboxed frame's origin reads "null", so the
//     origin can't tell frames apart), with exactly that shape, an http(s) address, and while the person's click is still fresh (`navigator.userActivation`), and goes to the system browser. Everything
//     else is dropped without a word: a page can send what it likes.
//   - the frame never navigates away: the box's link script stops link clicks, the desktop's main process refuses any other navigation of a sub-frame (`will-frame-navigate`).

import { useEffect, useRef } from "react";
import { useStore } from "../store";
import { linkFromFrameMessage } from "./pageView";

/** Is the person's click still fresh? A click inside the frame activates the frame and the window above it (user activation propagates up); a page's own script can't make it so. Where the platform can't say, a message is not refused. */
const freshClick = (): boolean => {
  const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
  return activation ? activation.isActive : true;
};

export function PageFrame({ src, title, onLoad }: { src: string; title: string; onLoad?: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || event.source !== win) return;
      const href = linkFromFrameMessage(event.data);
      if (!href || !freshClick()) return;
      // the system browser, on a click; a refusal or a failure is said, never swallowed
      void Promise.resolve()
        .then(() => window.api.openExternal(href))
        .catch(() => useStore.getState().pushAppToast({ tone: "error", message: "Couldn’t open the link in your browser." }));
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
      onLoad={onLoad}
    />
  );
}
