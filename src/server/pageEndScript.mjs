// Room at the end of a page (the app's note composer floats over the foot of the frame, and the app can't style a sandboxed document). The box adds this to a PAGE it serves to the app's frame, never to a widget
// or to the shared public copy.
//
//   - `{ mantaEndSpace: { px } }` from the app (accepted only from `parent`, exactly that shape, a whole number from 0 to 1000; anything else is ignored) keeps `px` of scrollable room after the page's content,
//     so its last lines can be scrolled clear. It answers `{ endSpace: px }`; a box without this script never answers, and the app then keeps the frame above the composer.
//   - It answers only when the user can scroll that room. On a page whose document is locked (`overflow: hidden`, a fixed body) it adds nothing and stays silent, so the app does the same; if the page unlocks
//     later it answers then.
//   - The room is one invisible box placed just past the content's end: the page's own styles and layout are not touched. It is measured again when the page changes size or content.
//   - What an inner pane clips is not content of the document: on a page that doesn't scroll as a document, the content ends at the window's foot at the latest.
//
// Written as one function so the tests run exactly what ships. It touches no global other than through its three arguments.

/* eslint-disable */
export function pageEndFrame(window, document, parent) {
  if (parent === window) return;
  var MAX = 1000;
  var px = 0;
  var box = null;
  var timer = 0;
  var watching = false;
  var owed = false; // asked, and not answered yet

  function num(v) { v = parseFloat(v); return v > 0 ? v : 0; }
  /** Where the page's content ends, in document pixels, the room left out. */
  function end() {
    var d = document.documentElement;
    var b = document.body;
    var view = d.clientHeight;
    var top = window.pageYOffset || 0;
    // the document scrolls: everything that can be scrolled to
    if (d.scrollHeight > view) return d.scrollHeight;
    if (!b) return 0;
    var range = document.createRange();
    range.selectNodeContents(b);
    var r = range.getBoundingClientRect();
    var cs = window.getComputedStyle(b);
    // the range also measures what inner panes clip, far below the window. Nothing that isn't clipped can be there, or the document would scroll
    return r.width > 0 || r.height > 0 ? Math.min(view + top, Math.ceil(r.bottom + top + num(cs.paddingBottom) + num(cs.marginBottom))) : 0;
  }
  /** The user can't scroll the document: the window's overflow is the root's, or the body's when the root leaves it visible. */
  function locked() {
    var b = document.body;
    var o = window.getComputedStyle(document.documentElement).overflowY;
    if (b && (o === "" || o === "visible")) o = window.getComputedStyle(b).overflowY;
    return o === "hidden" || o === "clip" || (!!b && window.getComputedStyle(b).position === "fixed");
  }
  function place() {
    if (px && locked()) {
      // room nobody can scroll to is none: no answer. A lock that comes after the answer (a dialog opening) leaves the room as it is
      if (owed && box && box.parentNode) box.parentNode.removeChild(box);
      return;
    }
    if (!box) {
      if (!px) return answer();
      box = document.createElement("manta-end-space");
      box.setAttribute("aria-hidden", "true");
    }
    // measured without the box; taking it away can move a page that was scrolled to its end, so put it back where it was
    var y = window.pageYOffset || 0;
    if (box.parentNode) box.parentNode.removeChild(box);
    if (!px) return answer();
    var at = end();
    box.style.cssText = "all:initial !important;display:block !important;position:absolute !important;left:0 !important;top:" + at + "px !important;width:1px !important;height:" + px + "px !important;visibility:hidden !important;pointer-events:none !important";
    document.documentElement.appendChild(box);
    if ((window.pageYOffset || 0) !== y && window.scrollTo) window.scrollTo({ top: y, behavior: "instant" });
    answer();
  }
  function answer() {
    if (!owed) return;
    owed = false;
    parent.postMessage({ endSpace: px }, "*");
  }
  function later() {
    if (timer) return;
    timer = window.setTimeout(function () { timer = 0; place(); }, 100);
  }
  function watch() {
    if (watching) return;
    watching = true;
    window.addEventListener("resize", later);
    window.addEventListener("load", later);
    if (window.ResizeObserver && document.body) new window.ResizeObserver(later).observe(document.body);
    if (window.MutationObserver && document.body) new window.MutationObserver(later).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  }
  window.addEventListener("message", function (e) {
    if (e.source !== parent) return;
    var d = e.data;
    if (!d || typeof d !== "object" || Object.keys(d).length !== 1) return;
    var m = d.mantaEndSpace;
    if (!m || typeof m !== "object" || Object.keys(m).length !== 1) return;
    var v = m.px;
    if (typeof v !== "number" || Math.floor(v) !== v || v < 0 || v > MAX) return;
    px = v;
    owed = true;
    watch();
    place();
  });
}
/* eslint-enable */

/** The script as the box adds it. */
export const PAGE_END_SCRIPT = `<script>(${pageEndFrame.toString()})(window,document,parent);</script>`;
