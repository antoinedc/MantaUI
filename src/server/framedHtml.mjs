// What the box adds to an HTML document it serves to the app's frame (`/widgets/<id>`, `/artifact-pages/<id>`): two small scripts before the last `</body>`. The stored file and any shared copy stay the agent's own.
//
//   - LINK_SCRIPT: a click on a link (or a middle click) is handed to the app as `{ open: <absolute url> }` and does not navigate the frame; a `#fragment` link keeps working in the page. The app decides what to
//     do with it (http and https only, to the system browser, and only after a real click: `PageFrame.tsx`, `main/windowSecurity.ts`).
//   - HEIGHT_SCRIPT (inline HTML, HTML artifacts step 2): the document's CONTENT height is told to the app as `{ height: <px> }` once it has loaded and again whenever it changes, so the card can take the content's height.
//     The shape is fixed (one key, a number) and the app accepts it only from this frame's window, clamps it, and never lets it past the card's cap (`work/pageView.ts` `heightFromFrameMessage`). Both scripts do nothing
//     when the document is not in a frame. The phone loads a widget in a frame of its own wrapper page: it listens for the height only, and a link there is inert.
//
// A PAGE (never a widget) also gets PAGE_TOOLS_SCRIPT (`pageTools/index.mjs`: pinned feedback, `pinScript.mjs`, and mockup boards), as the first thing in <head> so that its listeners are first in line when Comment mode stops a click.
// And the end-space script (`pageEndScript.mjs`): room at the end of the page for the composer that floats over it.
// These are all in the page's own realm, so what they say proves nothing about a person or about the real height: the app treats it as a request and bounds it.

import { PAGE_END_SCRIPT } from "./pageEndScript.mjs";
import { PAGE_TOOLS_SCRIPT } from "./pageTools/index.mjs";

/** A click on a link (or a middle click) is handed to the app as `{ open: <absolute url> }`; a `#fragment` link stays the page's own. */
export const LINK_SCRIPT = `<script>(function(){function a(e){while(e&&e.nodeType===1){if(e.localName==="a"&&e.hasAttribute("href"))return e;e=e.parentNode}return null}function c(e){var l=a(e.target);if(!l)return;var h=l.getAttribute("href");if(h.charAt(0)==="#")return;e.preventDefault();var u;try{u=new URL(h,document.baseURI).href}catch(x){return}parent.postMessage({open:u},"*")}document.addEventListener("click",c,true);document.addEventListener("auxclick",c,true)})();</script>`;

// The height script's source, readable; the shipped copy is this with its comments and indentation removed. What it does and why:
//   - It measures the CONTENT: the bounding box of everything inside <body> (a Range over its contents) plus the insets around it (margins, padding, borders). It does NOT measure the root element's own box,
//     which is at least as tall as the frame: a page with `body { min-height: 100vh }` and the default margin is always 16 px taller than whatever viewport it is given, so measuring the box and then resizing the
//     frame to it chased its own tail.
//   - A box that is sized by the viewport inside the body can still do that, so a second rule. Every measurement is compared with the PREVIOUS measurement (reported or not) and the frame's height then (`innerHeight`).
//     Growth over what was last reported, with no change to the document (no mutation, no load, no transition or animation end) and the same width, is reported only when the content grew since the previous
//     measurement WHILE THE FRAME'S HEIGHT STAYED THE SAME: that is the content's own growth (a CSS transition or animation, an image, a font). Growth that comes with a new frame height, or that was already
//     seen by the previous measurement (the second look at what the frame's own resize made), is the frame's own height talking and is not reported. A mutation, a load, the end of a transition or animation, or
//     a change of width (text reflows) always is. A change to the document is spent by the first measurement after it, whether or not the height moved (a ticking clock), so it never excuses a later growth.
//   - A CSS TRANSITION that the frame's own resize starts (`height: calc(100vh + 16px); transition: height .15s`: every new frame height retargets it) grows step by step with the frame's height unchanged, so the
//     rule above would report every step and the frame would chase it. Cause is told by events: a `transitionrun` within 250 ms of a height-only resize of the frame, when the document had not changed in the 250 ms
//     before that resize (a transition a page's change starts is only run a frame or two later, and the resize event comes first in that frame) and has not changed since (a change voids the claim at once, so one
//     made between the resize and the `transitionrun` is the page's), is the frame's (tracked per element and property); until it ends or is cancelled, or its element leaves the document, growth is not reported, and neither is its end. A transition that starts after a change to the document (a class set,
//     a style written) is the page's own and is told as before. A person's input (a pointer press, a key, a changed control) voids the claim and restarts the 250 ms quiet period like a change does: a CSS-only toggle (`input:checked + .panel`, `:focus`)
//     starts its transition without touching a node or an attribute, and the input is the only sign of it. Unlike a change it does not mark the document as changed: an input alone moves nothing, so a page sized to the viewport
//     (a `100vh` wrapper with the default body margin) must not be told one step of growth for every key.
//   - The quiet period alone lets a ratchet back in: a toggle's own `transitionend`, and every key, restart it, and the frame's retargeted transition is then claimed by nobody. So an (element, property) once claimed
//     is remembered, and is claimed again when it starts within 250 ms of a height-only resize of the frame that came after the last input or document change, quiet or not. An attribute set on the element or on a node around it
//     that starts a transition of that property (`.open .panel`: still pending when the change is observed, before any frame resize can answer it) forgets it, as that transition is the page's; one that starts none
//     (`body.open .panel` leaves a viewport-tall wrapper alone) does not, and nor does any other change (a button's script opening or inserting a panel). A remembered one that starts unclaimed, with no resize in the
//     last 250 ms or none since the last input or change, was not started by the frame (a panel sized in `vh`, opened again, possibly after a loading line): it is forgotten.
//   - A box whose `min-height` is in viewport units (`body { margin: 0 } .w { min-height: 100vh; padding: 24px }`) is always a little taller than the frame it is given, and every change to the page excuses one more
//     step (#241). So once the frame is seen to FOLLOW the page (a height-only resize that lands within 2 px of the height last told, from a frame that did not already have it: the full view's `100vh` page, dragged by
//     a pixel, did), `min-height` and `min-block-size` values in `vh`/`dvh`/`svh`/`lvh` are rewritten, in style rules and inline styles, to a variable that keeps the card's STARTING size. It is set on `body > *`
//     only, so a centred `body { min-height: 100vh }` keeps following the frame. `height` in viewport units stays the page's (an app shell grows to show everything). Styles added later are held on the next page
//     change. A card that comes back starts at its remembered height, so the app names its frame `manta-start:<px>` and the hold applies from the start.
//   - What the page does not show is not measured (a Range counts it): the content of a closed `details`, of a clipped box of height 0 (a collapsed panel), and what is past the edge of an `auto`/`scroll` box with
//     a px `height` or `max-height` of its own (a scrolling log). Without `computedStyleMap` that last rule is skipped.
//     A box sized by the viewport is neither: leaving its rows out would shrink the card, the card the box, and so on down to nothing, and one the frame leaves 0 px tall (`calc(100vh - 300px)`) could never
//     open. `computedStyleMap` gives `60vh` in px, so the DECLARATIONS say it: any rule that matches the box, or its own style, with a height or max-height in viewport units, written or held by a `var()`
//     it uses, keeps the box measured. The cascade is not worked out, and a sheet that can't be read or a nested selector counts as matching: measuring too much only shows more.
//     A box sized by something AROUND it (a parent's `80vh`, a `height: 90%` chain, the page's script) declares nothing of its own, so it is also watched: a scrolling box whose height changes when the frame's
//     does, at the same width and with the same `scrollHeight`, is measured from then on, and that growth is told. One squeezed to 0 px from the start is never seen to move, so a scrolling box 0 px tall is a
//     closed panel only when it is declared 0 tall (`max-height: 0`).
//     Siblings are measured in runs with one Range (one Range per child is far too slow on a big page).
//   - The rewrite takes the page's changes not yet delivered first, so what it drops afterwards is only what it did itself. A sheet that can't be read throws and is left as it is.
//   - Messages are coalesced to one per animation frame (with a timer as the fallback where frames are not run), and only a changed height is sent.
const HEIGHT_SOURCE = `
(function () {
  if (parent === window) return;
  var d = document.documentElement, last = -1, lastW = -1, meas = -1, measH = -1, dirty = true, waiting = 0;
  var turnAt = 0, rw = window.innerWidth, rh = window.innerHeight, claims = [], seenAt = 0, settling = false, known = [], sizedAt = 0, actedAt = 0;
  var boxes = new WeakMap();
  var named = /^manta-start:([0-9]+)$/.exec(window.name), start = named ? +named[1] : window.innerHeight, holding = false, varSet = false, mo = null;
  function px(v) { v = parseFloat(v); return v > 0 ? v : 0; }
  function content() {
    var b = document.body;
    if (!b) return 0;
    var cs = getComputedStyle(b), ds = getComputedStyle(d), le = b.lastElementChild;
    var r = document.createRange();
    r.selectNodeContents(b);
    var box = r.getBoundingClientRect(), low = box.bottom, hides = [].filter.call(b.querySelectorAll("*"), hidesContent);
    if (hides.length) {
      var around = new Set();
      hides.forEach(function (h) { for (var n = h; n && n !== b; n = n.parentNode) around.add(n); });
      low = lowest(b, hides, around, r);
    }
    var ml = le ? px(getComputedStyle(le).marginBottom) : 0;
    var inner = px(cs.paddingBottom) + px(cs.borderBottomWidth);
    var below = (inner ? ml + inner + px(cs.marginBottom) : Math.max(ml, px(cs.marginBottom))) + px(ds.marginBottom) + px(ds.paddingBottom) + px(ds.borderBottomWidth);
    var above = px(ds.marginTop) + px(ds.paddingTop) + px(cs.marginTop) + px(cs.paddingTop) + px(cs.borderTopWidth);
    var bottom = box.width > 0 || box.height > 0 ? low + (window.pageYOffset || 0) : 0;
    return Math.ceil(Math.max(bottom, above) + below);
  }
  function hidesContent(e) {
    if (e.localName === "details") return !e.open;
    if (e.scrollHeight <= e.clientHeight) return false;
    var y = getComputedStyle(e).overflowY;
    if (y === "visible") return false;
    var scrolls = /auto|scroll/.test(y);
    if (scrolls && followsFrame(e)) return false;
    var h = ownPx(e, "height"), m = ownPx(e, "max-height");
    var hidden = e.clientHeight === 0 ? !scrolls || h === 0 || m === 0 : scrolls && (h >= 0 || m >= 0);
    return hidden && !viewportSized(e);
  }
  function followsFrame(e) {
    var was = boxes.get(e), now = { h: window.innerHeight, w: window.innerWidth, c: e.clientHeight, s: e.scrollHeight, follows: was && was.follows };
    if (was && !now.follows && now.h !== was.h && now.w === was.w && now.s === was.s && now.c !== was.c) now.follows = dirty = true;
    boxes.set(e, now);
    return now.follows;
  }
  function ownPx(e, p) {
    var v = e.computedStyleMap ? e.computedStyleMap().get(p) : null;
    return v && v.unit === "px" ? v.value : -1;
  }
  function viewportSized(e) {
    return byViewport(e.style, e) || [].some.call(document.styleSheets, function (sheet) {
      try { return ruledByViewport(sheet.cssRules, e); } catch (x) { return true; }
    });
  }
  function ruledByViewport(rules, e) {
    return [].some.call(rules, function (r) {
      var s = r.selectorText;
      return (!!r.style && byViewport(r.style, e) && (!s || /&|:scope/.test(s) || e.matches(s))) || (!!r.cssRules && ruledByViewport(r.cssRules, e));
    });
  }
  function byViewport(style, e) {
    return ["height", "max-height", "block-size", "max-block-size"].some(function (p) {
      var v = style.getPropertyValue(p);
      var held = (v.match(/--[^,\\s)]+/g) || []).map(function (name) { return getComputedStyle(e).getPropertyValue(name); });
      return /\\d[dsl]?v(h|b|min|max)\\b/.test([v].concat(held).join(" "));
    });
  }
  function lowest(n, hides, around, r) {
    if (hides.indexOf(n) >= 0) return n.getBoundingClientRect().bottom;
    var m = n === document.body ? 0 : n.getBoundingClientRect().bottom, from = null;
    function measureRun(to) {
      if (!from) return;
      r.setStartBefore(from);
      r.setEndAfter(to);
      from = null;
      var x = r.getBoundingClientRect();
      if (x.width > 0 || x.height > 0) m = Math.max(m, x.bottom);
    }
    for (var c = n.firstChild; c; c = c.nextSibling) {
      if (around.has(c)) {
        measureRun(c.previousSibling);
        m = Math.max(m, lowest(c, hides, around, r));
      } else from = from || c;
    }
    measureRun(n.lastChild);
    return m;
  }
  function pin(style) {
    ["min-height", "min-block-size"].forEach(function (p) {
      var v = style.getPropertyValue(p);
      if (!/\\dd?s?l?vh/.test(v) || v.indexOf("--manta-vh") >= 0) return;
      style.setProperty(p, v.replace(/(-?[\\d.]+)([dsl]?vh)/g, "calc($1 * var(--manta-vh, 1$2))"), style.getPropertyPriority(p));
      if (!varSet) {
        varSet = true;
        var s = document.createElement("style");
        s.textContent = "body > * { --manta-vh: " + start / 100 + "px }";
        document.head.appendChild(s);
      }
    });
  }
  function pinRules(rules) {
    for (var i = 0; i < rules.length; i++) {
      if (rules[i].style) pin(rules[i].style);
      if (rules[i].cssRules) pinRules(rules[i].cssRules);
    }
  }
  function pinAll() {
    var theirs = mo ? mo.takeRecords() : [];
    for (var i = 0; i < document.styleSheets.length; i++) try { pinRules(document.styleSheets[i].cssRules); } catch (x) {}
    [].forEach.call(document.querySelectorAll('[style*="vh"]'), function (e) { pin(e.style); });
    if (mo) mo.takeRecords();
    if (theirs.length) noted(theirs);
  }
  function hold() {
    holding = true;
    pinAll();
  }
  function send() {
    waiting = 0;
    var v = content();
    claims = claims.filter(function (c) { return c.el.isConnected !== false; });
    var framed = window.innerHeight !== measH, grew = meas >= 0 && v > meas, held = claims.length > 0 || settling;
    settling = false;
    meas = v;
    measH = window.innerHeight;
    var changed = dirty;
    dirty = false;
    if (v === last) return;
    if (last >= 0 && !changed && v > last && window.innerWidth === lastW && (framed || !grew || held)) return;
    last = v;
    lastW = window.innerWidth;
    parent.postMessage({ height: v }, "*");
  }
  function wake(changed) {
    if (changed) dirty = true;
    if (waiting) return;
    var mine = (waiting = waiting + 1);
    var go = function () { if (waiting === mine) send(); };
    if (window.requestAnimationFrame) requestAnimationFrame(go);
    setTimeout(go, 100);
  }
  function seen() { turnAt = 0; seenAt = Date.now(); wake(true); }
  function input() { turnAt = 0; seenAt = actedAt = Date.now(); }
  function resized() { wake(false); }
  function frameResized() {
    var only = window.innerWidth === rw && window.innerHeight !== rh;
    turnAt = only && Date.now() - seenAt > 250 ? Date.now() : 0;
    if (only) sizedAt = Date.now();
    if (!start) start = window.innerHeight;
    else if (only && !holding && Math.abs(window.innerHeight - last) < 2 && Math.abs(rh - last) >= 2) hold();
    rw = window.innerWidth;
    rh = window.innerHeight;
    resized();
  }
  function started(e) {
    if (!e.target) return;
    var quiet = turnAt && Date.now() - turnAt <= 250;
    var again = Date.now() - sizedAt <= 250 && sizedAt > actedAt && find(known, e) >= 0;
    if (!quiet && !again) {
      var k = find(known, e);
      if (k >= 0 && (Date.now() - sizedAt > 250 || sizedAt <= actedAt)) known.splice(k, 1);
      return;
    }
    var c = { el: e.target, p: e.propertyName };
    if (find(known, e) < 0) known.push(c);
    if (find(claims, e) < 0) claims.push(c);
  }
  function find(list, e) {
    for (var i = 0; i < list.length; i++) if (list[i].el === e.target && list[i].p === e.propertyName) return i;
    return -1;
  }
  function ended(e) {
    var i = find(claims, e);
    if (i < 0) return false;
    claims.splice(i, 1);
    settling = true;
    wake(false);
    return true;
  }
  function over(e) { if (!ended(e)) seen(); }
  function starts(c) {
    return c.el.getAnimations().some(function (a) { return a.pending && a.transitionProperty === c.p; });
  }
  function changes(records) {
    if (holding) pinAll();
    noted(records);
  }
  function noted(records) {
    known = known.filter(function (c) { return !(records.some(function (r) { return r.type === "attributes" && r.target.contains(c.el); }) && starts(c)); });
    seen();
    actedAt = Date.now();
  }
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(resized);
    ro.observe(d);
    if (document.body) ro.observe(document.body);
  }
  if (window.MutationObserver) (mo = new MutationObserver(changes)).observe(d, { childList: true, subtree: true, attributes: true, characterData: true });
  window.addEventListener("load", seen);
  window.addEventListener("resize", frameResized);
  document.addEventListener("load", seen, true);
  document.addEventListener("pointerdown", input, true);
  document.addEventListener("keydown", input, true);
  document.addEventListener("change", input, true);
  document.addEventListener("transitionrun", started, true);
  document.addEventListener("transitionend", over, true);
  document.addEventListener("transitioncancel", ended, true);
  document.addEventListener("animationend", seen, true);
  if (named) hold();
  send();
})();
`;

/** The shipped copy: no comments' worth of indentation, one line. */
export const HEIGHT_SCRIPT = `<script>${HEIGHT_SOURCE.replace(/\s*\n\s*/g, " ").replace(/\s{2,}/g, " ").trim()}</script>`;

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

// ---- a page: the same two scripts, and the page tools first in <head> ---------------------------------------------------------------------------------------------------

/** `text` with comments and the insides of <script> and <style> blanked (same length), so a tag is only found where the browser would see one. */
const masked = (text) => text.replace(/<!--[\s\S]*?(?:-->|$)|<script\b[\s\S]*?(?:<\/script\s*>|$)|<style\b[\s\S]*?(?:<\/style\s*>|$)/gi, (m) => " ".repeat(m.length));

/** `html` with `script` right after its opening <head> (else after <html>, else after the doctype, else first). */
export function withEarlyScript(html, script) {
  const text = Buffer.isBuffer(html) ? html.toString("utf8") : String(html);
  const seen = masked(text);
  for (const open of [/<head(?:\s[^>]*)?>/i, /<html(?:\s[^>]*)?>/i, /^\s*<!doctype[^>]*>/i]) {
    const m = open.exec(seen);
    if (m) return text.slice(0, m.index + m[0].length) + script + text.slice(m.index + m[0].length);
  }
  return script + text;
}

/** The document as the app's frame gets it for a PAGE: the link, height and end-space scripts before `</body>`, the page tools at the top of <head>. */
export const withPageScripts = (html) => withEarlyScript(withScripts(html, FRAME_SCRIPTS + PAGE_END_SCRIPT), PAGE_TOOLS_SCRIPT);
