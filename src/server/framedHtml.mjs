// What the box adds to an HTML document it serves to the app's frame (`/widgets/<id>`, `/artifact-pages/<id>`): two small scripts before the last `</body>`. The stored file and any shared copy stay the agent's own.
//
//   - LINK_SCRIPT: a click on a link (or a middle click) is handed to the app as `{ open: <absolute url> }` and does not navigate the frame; a `#fragment` link keeps working in the page. The app decides what to
//     do with it (http and https only, to the system browser, and only after a real click: `PageFrame.tsx`, `main/windowSecurity.ts`).
//   - HEIGHT_SCRIPT (inline HTML, HTML artifacts step 2): the document's own height is told to the app as `{ height: <px> }` once it has loaded and again whenever it changes, so the card can take the content's height.
//     The shape is fixed (one key, a number) and the app accepts it only from this frame's window, clamps it, and never lets it past the card's cap (`work/pageView.ts` `heightFromFrameMessage`). Both scripts do nothing
//     when the document is not in a frame (the phone's own web view loads a widget as its top document: it never listens, and a link there is already inert).
//
// Both are in the page's own realm, so what they say proves nothing about a person or about the real height: the app treats it as a request and bounds it.

/** A click on a link (or a middle click) is handed to the app as `{ open: <absolute url> }`; a `#fragment` link stays the page's own. */
export const LINK_SCRIPT = `<script>(function(){function a(e){while(e&&e.nodeType===1){if(e.localName==="a"&&e.hasAttribute("href"))return e;e=e.parentNode}return null}function c(e){var l=a(e.target);if(!l)return;var h=l.getAttribute("href");if(h.charAt(0)==="#")return;e.preventDefault();var u;try{u=new URL(h,document.baseURI).href}catch(x){return}parent.postMessage({open:u},"*")}document.addEventListener("click",c,true);document.addEventListener("auxclick",c,true)})();</script>`;

/** The document's height, told to the parent as `{ height }` (whole px) on load and on every change: a resize, a mutation, an image arriving. Coalesced into one timer tick. */
export const HEIGHT_SCRIPT = `<script>(function(){if(parent===window)return;var last=-1,t=0,d=document.documentElement;function m(){var b=document.body,v=d.getBoundingClientRect().height;if(b)v=Math.max(v,b.scrollHeight+b.getBoundingClientRect().top+(window.pageYOffset||0));return Math.ceil(v)}function s(){t=0;var v=m();if(v===last)return;last=v;parent.postMessage({height:v},"*")}function q(){if(!t)t=setTimeout(s,16)}if(window.ResizeObserver){var r=new ResizeObserver(q);r.observe(d);if(document.body)r.observe(document.body)}if(window.MutationObserver)new MutationObserver(q).observe(d,{childList:true,subtree:true,attributes:true,characterData:true});window.addEventListener("load",q);window.addEventListener("resize",q);document.addEventListener("load",q,true);s()})();</script>`;

export const FRAME_SCRIPTS = LINK_SCRIPT + HEIGHT_SCRIPT;

/** `html` with `scripts` before its last `</body>` (at the end when it has none). */
export function withScripts(html, scripts) {
  const text = Buffer.isBuffer(html) ? html.toString("utf8") : String(html);
  let at = -1;
  for (const m of text.matchAll(/<\/body\s*>/gi)) at = m.index;
  return at < 0 ? text + scripts : text.slice(0, at) + scripts + text.slice(at);
}

/** The link script only (a document whose height nobody follows). */
export const withLinkScript = (html) => withScripts(html, LINK_SCRIPT);
/** The document as the app's frame gets it: the link script and the height script. */
export const withFrameScripts = (html) => withScripts(html, FRAME_SCRIPTS);
