// The frame a page runs in (HTML artifacts step 1, spec §2). The rules this file keeps, each pinned by PageFrame.test.tsx:
//   - `<iframe src sandbox="allow-scripts" referrerpolicy="no-referrer">`, nothing more granted. NEVER `srcdoc` (it inherits the app's CSP, `script-src 'self'`, and no inline script would run) and NEVER
//     `allow-same-origin` (with allow-scripts the page could take its own sandbox off). The address is the box's page route, which sends its own CSP (`connect-src 'none'`); the box token is not in it.
//   - the page can say one thing to the app: `{ open: <address> }`, a link the person clicked. It is accepted only from THIS frame's window (`event.source`: a sandboxed frame's origin reads "null", so the
//     origin can't tell frames apart), with exactly that shape and an http(s) address. Everything else is dropped without a word: a page can send what it likes.
//   - an inline frame (a chat snippet, a report's page) may also say `{ height: <px> }`, the content's height: the same rule (this frame's window only, exactly that shape), and the number is bounded by `heightFromFrameMessage`.
//   - and even the link is only a request. What the page says proves nothing (its script runs in the page's realm), so WHETHER a link opens is not decided here: on the desktop the main process opens it, and only when
//     the browser itself saw a real click (or Enter) on that very link a moment ago (`main/windowSecurity.ts` `createLinkGate`). Where there is no main process (the web client) the best check there is is the window's
//     transient user activation, and where the browser can't say, nothing opens (fail closed). A refusal is said, never silence: in the panel (`onLinkSaid`), elsewhere in a toast.
//   - a page in the panel may also say `{ canvas: … }` about its mockup boards (`pageTools.ts`), the same rule, and the app says things back with `{ mantaTools }`.
//   - a page in the panel may also say `{ endSpace: <px> }`: it left the room at its end that the app asked for (`{ mantaEndSpace }`, `pagePins.ts`); the same rule.
//   - a page in the panel (not an inline one) may also tell the app about PINS, when the panel asked for them (`onPins`): one of four fixed shapes (`pagePins.ts`), the same rule (this frame's window only, exactly that shape,
//     every field within bounds), and the app says things back to the frame with `post` (`{ mantaPins }`: adding on or off, whether to draw, the marks). The target origin of that `postMessage` is "*": a sandboxed frame's
//     origin is opaque and can't be named; what is sent is the person's marks' places (never the words of a note), to the one window this frame has.
//   - while Comment mode is on (`linksOff`) no link request of the page is handed on at all, and the main process's link gate refuses them too (the renderer tells it: `setPageCommentMode`); the trusted-click rule
//     above is for outside Comment mode.
//   - the frame never navigates away: the box's link script stops link clicks, the desktop's main process refuses any other navigation of a sub-frame (`will-frame-navigate`).

import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { getMantaPreload } from "../preloadAccess";
import { useStore } from "../store";
import { endSpaceFromFrame, type FrameEndSpaceMessage, type FrameMessage, type FramePinsMessage, pinMessageFromFrame } from "./pagePins";
import { canvasFromFrame, toolFromFrame, type ToolMessage, type FrameCanvas, type FrameToolsMessage } from "./pageTools";
import { frameAddress, heightFromFrameMessage, linkFromFrameMessage } from "./pageView";

const REFUSED = "The page tried to open a link without a click on it, so it was blocked.";
const LINKS_OFF = "The page asked to open a link while you were adding a note, so it was blocked.";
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

/** What a parent can do with the frame: say something to the page's script, and ask where the frame is (to place a popover over a spot, and to say which rectangle a screenshot may take). */
export type PageFrameHandle = { post(message: FramePinsMessage | FrameEndSpaceMessage | FrameToolsMessage): void; rect(): { left: number; top: number; width: number; height: number } | null };

<<<<<<< HEAD
export const PageFrame = forwardRef<PageFrameHandle, { src: string; title: string; onLoad?: () => void; /** the frame's `window.name`, read by the box's height script */ name?: string; onHeight?: (height: number) => void; /** the panel's page only: what the page says about pins (`pagePins.ts`) */ onPins?: (message: FrameMessage) => void; /** the panel's page only: the page has left the room it was asked for at its end */ onEndSpace?: (px: number) => void; /** the panel's page only: what the page says about its mockup boards (`pageTools.ts`) */ onCanvas?: (canvas: FrameCanvas) => void; /** the panel's page only: Comment mode is on, so the frame hands NO link of the page to the system browser, whatever the page says (the main process's link gate refuses too: windowSecurity.ts) */ linksOff?: boolean; lazy?: boolean; /** the panel's page only: what the page's editing tools ask */ onTool?: (message: ToolMessage) => void }>(function PageFrame(
  { src: written, title, name, onLoad, onHeight, onPins, onEndSpace, onCanvas, linksOff = false, lazy = false, onTool },
=======
export const PageFrame = forwardRef<PageFrameHandle, { src: string; title: string; onLoad?: () => void; /** the frame's `window.name`, read by the box's height script */ name?: string; onHeight?: (height: number) => void; /** the panel's page only: what the page says about pins (`pagePins.ts`) */ onPins?: (message: FrameMessage) => void; /** the panel's page only: the page has left the room it was asked for at its end */ onEndSpace?: (px: number) => void; /** the panel's page only: what the page says about its mockup boards (`pageTools.ts`) */ onCanvas?: (canvas: FrameCanvas) => void; /** the panel's page only: why the link just pressed didn't open (null: a new press, the last sentence goes). The panel says it itself, because a toast is held while a modal is open; without this it is a toast */ onLinkSaid?: (message: string | null) => void; /** the panel's page only: Comment mode is on, so the frame hands NO link of the page to the system browser, whatever the page says (the main process's link gate refuses too: windowSecurity.ts) */ linksOff?: boolean; lazy?: boolean }>(function PageFrame(
  { src: written, title, name, onLoad, onHeight, onPins, onEndSpace, onCanvas, onLinkSaid, linksOff = false, lazy = false },
>>>>>>> origin/page-panel-link-reason
  handle,
) {
  const serverUrl = useStore((s) => s.serverUrl);
  const src = frameAddress(written, serverUrl);
  const frame = useRef<HTMLIFrameElement>(null);
  const heightRef = useRef(onHeight);
  heightRef.current = onHeight;
  const pinsRef = useRef(onPins);
  pinsRef.current = onPins;
  const endSpaceRef = useRef(onEndSpace);
  endSpaceRef.current = onEndSpace;
  const canvasRef = useRef(onCanvas);
  canvasRef.current = onCanvas;
<<<<<<< HEAD
  const toolRef = useRef(onTool);
  toolRef.current = onTool;
=======
  const linkSaidRef = useRef(onLinkSaid);
  linkSaidRef.current = onLinkSaid;
>>>>>>> origin/page-panel-link-reason
  const linksOffRef = useRef(linksOff);
  linksOffRef.current = linksOff;
  useImperativeHandle(
    handle,
    () => ({
      post: (message) => frame.current?.contentWindow?.postMessage(message, "*"),
      rect: () => {
        const r = frame.current?.getBoundingClientRect();
        return r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
      },
    }),
    [],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || event.source !== win) return;
      const height = heightFromFrameMessage(event.data);
      if (height !== null) {
        heightRef.current?.(height);
        return;
      }
      const space = endSpaceRef.current ? endSpaceFromFrame(event.data) : null;
      if (space !== null) {
        endSpaceRef.current?.(space);
        return;
      }
      const canvas = canvasRef.current ? canvasFromFrame(event.data) : null;
      if (canvas) {
        canvasRef.current?.(canvas);
        return;
      }
      const tool = toolRef.current ? toolFromFrame(event.data) : null;
      if (tool) {
        toolRef.current?.(tool);
        return;
      }
      const href = linkFromFrameMessage(event.data);
      if (!href) {
        const pin = pinsRef.current ? pinMessageFromFrame(event.data) : null;
        if (pin) pinsRef.current?.(pin);
        return;
      }
      // a refusal or a failure is said, never swallowed
      // (the panel's callback is taken now: a late answer about a link of the version that was on screen stays that version's)
      const panel = linkSaidRef.current;
      const say = panel ?? ((message: string) => useStore.getState().pushAppToast({ tone: "error", message }));
      panel?.(null);
      // Comment mode: the person is pinning, never following links. The page's own script already stops its links; a request that comes anyway is refused here and in the main process, whatever the page says.
      if (linksOffRef.current) return say(LINKS_OFF);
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
      name={name}
      src={src}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      title={title}
      loading={lazy ? "lazy" : undefined}
      onLoad={onLoad}
    />
  );
});
