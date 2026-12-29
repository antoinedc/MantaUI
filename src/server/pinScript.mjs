// The in-page script of pinned feedback (HTML artifacts step 4, spec docs/superpowers/specs/2026-12-20-html-artifacts-proposal.md §2, §3, §4.D). The box adds it to a PAGE it serves to the app's frame
// (`/artifact-pages/<id>`, never to a widget and never to the shared public copy), as the FIRST thing in <head>, so that its listeners are the first in line.
//
// What it does, and nothing else:
//   - `{ mantaPins: { mode, show, marks, reveal } }` from the app (accepted only from `parent`) turns adding a note (`mode`) on or off, says whether the person's notes are open (`show`: the markers are drawn, the page
//     works as usual) and which spots to draw. The script resolves each mark in THIS document (the agent's
//     marked id, else, on the version the pin was made on, its path, else its text quote) and draws numbered markers (buttons, in a closed shadow root, so they are in the tab order and the page's CSS can't reach them)
//     and a dashed outline round each marked spot. It answers `{ placed: { results: [{ key, how, x, y }] } }`: where each mark was found (`how`: "id", "path", "quote", "none" = not placed, or "away" = it
//     was made on another screen of a declared page). On a declared page a mark whose element is not displayed is not drawn.
//   - while the markers are drawn, the person's Esc is `{ esc: true }` and does not reach the page: the app goes back one step (note, then adding or the list). With no notes open Esc is the page's.
//   - in Comment mode a click does not reach the page: its own handlers and its links never run (`click`, `mousedown`, `pointerdown`, … are stopped in the capture phase of `window`, before any listener the page
//     added later; Enter and Space on a focused control too). A real click (`isTrusted`) is reported as `{ pin: { x, y, rect, anchor } }`: where, and the element under it: its marked id, its tag, a short CSS path, the
//     first 120 characters of its text, a text quote (exact, prefix, suffix: at most 32 characters each) and the offset of the click inside the element.
//   - in Comment mode the pointer over the page is a crosshair.
//   - a mark with `find: { id, target, edits }` (a sent change, on a later version) is placed by the editing engine's `next` only (`finder`, given by `pageTools/check.mjs`), never by the above;
//     it is not placed when the change's screen can't be set, and "away" while the page shows another screen.
//   - a marker pressed (or Enter on it) is `{ spot: { key, x, y } }`. `reveal` scrolls a mark into view and says the same.
//   - on a page that declares its controls (`views` in the app's message, `pageViewsScript.mjs`) a pin also says the `screen` it was made on; opening a mark that carries a `screen` first sets
//     that screen through the page's own controls; `spot.failed` names the choices that could not be set.
// Every message has this fixed shape, and the app accepts them only from this frame's own window (`work/pageView.ts`). The script lives in the page's own realm, so a page can fake a pin position: that only
// misleads its own feedback, it reaches nothing of Manta.
//
// It also hands its describe and quote functions to the editing tools, so that an element is described one way.
//
// It is written as one self-contained function so that it is linted, typechecked-by-reading and run by the tests as it is: `PIN_SCRIPT` is that function's source in a <script> tag. It touches no global
// other than through its arguments (`window`, `document`, `parent`, `viewsKit`'s answers, and the boards' `canvas` when the served script has one).

import { viewsKit } from "./pageViewsScript.mjs";

/* eslint-disable */
export function pinFrame(window, document, parent, kit, canvas) {
  if (parent === window) return;
  var DATA = "data-feedback";
  var MAXTEXT = 120;
  var MAXQUOTE = 32;
  var mode = false;
  var show = false;
  var marks = [];
  var host = null;
  var cross = null;
  var shadow = null;
  var lastReveal = 0;
  var views = [];
  var opening = 0;
  var timer = 0;
  var observed = false;
  var cache = null;
  var raised = false;
  var frame = 0;
  var finder = null;
  var unset = {};

  function collapse(s) { return String(s).replace(/\s+/g, " "); }
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function round(v) { return Math.round(v * 100) / 100; }
  function body() { return document.body || document.documentElement; }
  function say(m) { parent.postMessage(m, "*"); }
  // (the boards' names and zoom figure are the canvas script's own controls, `pageTools/canvas.mjs`)
  function ours(e) { return (!!host && typeof e.composedPath === "function" && e.composedPath().indexOf(host) >= 0) || (!!canvas && canvas.ours(e)); }

  // ---- the document's text, as one string, and where each text node sits in it (the same function makes the quote of a pin and finds it again in a later version)
  function textIndex() {
    if (cache) return cache;
    var segs = [];
    var text = "";
    var w = document.createTreeWalker(body(), 4, null);
    var n;
    while ((n = w.nextNode())) {
      var p = n.parentNode;
      if (!p || (host && host.contains(p))) continue;
      var tag = p.localName;
      if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") continue;
      var t = collapse(n.data);
      if (!t.trim()) continue;
      segs.push({ node: n, start: text.length, end: text.length + t.length });
      text += t;
    }
    cache = { text: text, segs: segs };
    return cache;
  }

  function lev(a, b) {
    if (a === b) return 0;
    var prev = [];
    var i, j;
    for (j = 0; j <= b.length; j++) prev.push(j);
    for (i = 1; i <= a.length; i++) {
      var cur = [i];
      for (j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1)));
      prev = cur;
    }
    return prev[b.length];
  }
  function sim(a, b) {
    var m = Math.max(a.length, b.length);
    return m === 0 ? 1 : 1 - lev(a, b) / m;
  }

  /** The element holding the best place of a text quote: the exact text, with its context at least 0.8 alike. */
  function findQuote(q) {
    if (!q || !q.exact) return null;
    var idx = textIndex();
    var best = null;
    var bestScore = 0.8;
    var from = 0;
    for (;;) {
      var at = idx.text.indexOf(q.exact, from);
      if (at < 0) break;
      from = at + 1;
      var before = idx.text.slice(Math.max(0, at - q.prefix.length), at);
      var after = idx.text.slice(at + q.exact.length, at + q.exact.length + q.suffix.length);
      var score = (sim(q.prefix, before) + sim(q.suffix, after)) / 2;
      if (score >= bestScore) {
        for (var i = 0; i < idx.segs.length; i++) {
          if (idx.segs[i].start <= at && at < idx.segs[i].end) {
            best = idx.segs[i].node.parentNode;
            bestScore = score;
            break;
          }
        }
      }
    }
    return best;
  }

  function quoteOf(el) {
    var idx = textIndex();
    var first = -1;
    var last = -1;
    for (var i = 0; i < idx.segs.length; i++) {
      if (el.contains(idx.segs[i].node)) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) return { exact: "", prefix: "", suffix: "" };
    var start = idx.segs[first].start;
    var exact = idx.text.slice(start, Math.min(idx.segs[last].end, start + MAXQUOTE));
    return { exact: exact, prefix: idx.text.slice(Math.max(0, start - MAXQUOTE), start), suffix: idx.text.slice(start + exact.length, start + exact.length + MAXQUOTE) };
  }

  function pathOf(el) {
    var parts = [];
    var n = el;
    while (n && n.nodeType === 1 && parts.length < 12) {
      var seg = n.localName;
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) {
        parts.unshift(seg + "#" + n.id);
        break;
      }
      var parent2 = n.parentElement;
      if (parent2 && n !== document.documentElement) {
        var i = 1;
        var s = n;
        while ((s = s.previousElementSibling)) if (s.localName === n.localName) i++;
        seg += ":nth-of-type(" + i + ")";
      }
      parts.unshift(seg);
      n = parent2;
    }
    var out = parts.join(" > ");
    while (out.length > 300 && parts.length > 1) {
      parts.shift();
      out = parts.join(" > ");
    }
    return out;
  }

  function byId(id) {
    var all = document.querySelectorAll("[" + DATA + "]");
    for (var i = 0; i < all.length; i++) if ((all[i].getAttribute(DATA) || "").trim() === id) return all[i];
    return null;
  }
  function spotOf(el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentNode) if ((n.getAttribute(DATA) || "").trim()) return n;
    return null;
  }

  /** The element a mark stands on in this document, and how it was found. */
  function resolve(m) {
    // a sent change on a later version: the editing engine's answer or nothing, on the change's own screen
    if (m.find !== undefined) return m.find && finder && !cantSet(m.screen) ? finder(m.find) : { el: null, how: "none" };
    var a = m.anchor;
    var el = null;
    if (a.id) {
      el = byId(a.id);
      if (el) return { el: el, how: "id" };
    }
    if (m.fresh && a.path) {
      try { el = document.querySelector(a.path); } catch (x) { el = null; }
      if (el) return { el: el, how: "path" };
    }
    el = findQuote(a.quote);
    return el ? { el: el, how: "quote" } : { el: null, how: "none" };
  }

  /** A screen that names a choice the page no longer declares, or one whose controls did not put it back. */
  function cantSet(screen) {
    return !!screen && (unset[JSON.stringify(screen)] === true || Object.keys(screen).some(function (name) { return !views.some(function (v) { return v.name === name; }); }));
  }
  /** Whether the page can be told to show another screen than `screen`. */
  function onAnother(screen) {
    var now = kit.screen(views);
    return Object.keys(screen).some(function (name) { return now[name] !== undefined && now[name] !== screen[name]; });
  }

  function placeOf(m, hit) {
    var r = hit.el.getBoundingClientRect();
    var a = m.anchor;
    var asked = !!a.id;
    var x = asked ? Math.max(4, r.left - 30) : r.left + (a.ox || 0) * r.width - 4;
    var y = asked ? r.top - 6 : r.top + (a.oy || 0) * r.height - 24;
    return { x: x, y: y, rect: r };
  }

  // ---- the markers
  var COLORS = { ask: ["#fff", "#1764D8", "#1764D8"], draft: ["#1764D8", "#fff", "#fff"], sent: ["#7C8899", "#fff", "#fff"], resolved: ["#127A52", "#fff", "#fff"] };
  function ensureHost() {
    if (host) return;
    host = document.createElement("div");
    host.setAttribute("data-manta-pins", "");
    host.style.cssText = "all:initial;position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647";
    shadow = host.attachShadow({ mode: "closed" });
    var st = document.createElement("style");
    st.textContent = "button{position:absolute;display:grid;place-items:center;width:24px;height:24px;padding:0;margin:0;border:0;border-radius:50% 50% 50% 2px;font:700 12px/1 system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 6px rgba(16,40,80,.35)}" +
      "button:focus-visible{outline:2px solid #1764D8;outline-offset:2px}" +
      "div.box{position:absolute;pointer-events:none;border-radius:6px;outline:2px dashed rgba(23,100,216,.7);outline-offset:4px}";
    shadow.appendChild(st);
    document.documentElement.appendChild(host);
    if (raised) raise(true);
  }
  // while the boards fill the window (they are in the top layer then), the markers must be above them
  function raise(on) {
    raised = on;
    if (!host || !host.showPopover) return;
    if (host.hasAttribute("popover")) {
      host.hidePopover();
      host.removeAttribute("popover");
    }
    if (!on) return;
    host.setAttribute("popover", "manual");
    host.showPopover();
  }
  function clear() {
    if (!host) return;
    while (shadow.lastChild && shadow.childNodes.length > 1) shadow.removeChild(shadow.lastChild);
  }

  /** Resolve every mark and (while adding, or with the notes open) draw them. Returns where each one is, for the app. */
  function render() {
    cache = null;
    var sx = window.pageXOffset || 0;
    var sy = window.pageYOffset || 0;
    if (show) ensureHost();
    clear();
    var results = [];
    // a note made on the screen that shows is drawn last, so that another screen's on the same spot does not cover it
    var order = [];
    for (var k = 0; k < marks.length; k++) order.push(k);
    if (views.length) order.sort(function (a, b) { return here(marks[a]) - here(marks[b]) || a - b; });
    function here(x) { return x.screen && !kit.elsewhere(x.screen, views) ? 1 : 0; }
    for (var o = 0; o < order.length; o++) {
      var i = order[o];
      var m = marks[i];
      // (the engine is not asked on another screen: something else there may read the same)
      if (m.find && m.screen && !cantSet(m.screen) && onAnother(m.screen)) {
        results[i] = { key: m.key, how: "away" };
        continue;
      }
      var hit = resolve(m);
      var unseen = views.length > 0 && !(hit.el && kit.showing(hit.el));
      if (unseen && m.screen && kit.elsewhere(m.screen, views) && !(m.find !== undefined && cantSet(m.screen))) {
        results[i] = { key: m.key, how: "away" };
        continue;
      }
      if (!hit.el) {
        results[i] = { key: m.key, how: "none" };
        continue;
      }
      var at = placeOf(m, hit);
      results[i] = { key: m.key, how: hit.how, x: round(at.x + 12), y: round(at.y + 12) };
      if (!show || unseen) continue;
      var view = canvas ? canvas.clip(hit.el) : null;
      var seen = view ? inset(at.rect, view) : "";
      if ((m.anchor.id || m.state === "ask") && seen !== null) {
        var box = document.createElement("div");
        box.className = "box";
        box.style.cssText = "left:" + (at.rect.left + sx) + "px;top:" + (at.rect.top + sy) + "px;width:" + at.rect.width + "px;height:" + at.rect.height + "px";
        if (seen) box.style.clipPath = seen;
        shadow.appendChild(box);
      }
      if (view && !(at.x + 12 >= view.left && at.x + 12 <= view.right && at.y + 12 >= view.top && at.y + 12 <= view.bottom)) continue;
      var c = Object.prototype.hasOwnProperty.call(COLORS, m.state) ? COLORS[m.state] : COLORS.draft;
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = m.state === "resolved" ? "\u2713" : String(m.n);
      b.setAttribute("aria-label", m.label);
      b.setAttribute("data-key", m.key);
      b.style.cssText = "left:" + (at.x + sx) + "px;top:" + (at.y + sy) + "px;background:" + c[0] + ";color:" + c[1] + ";" + (m.state === "ask" ? "box-shadow:0 2px 6px rgba(16,40,80,.25),inset 0 0 0 2px " + c[2] : "");
      b.addEventListener("click", spotClick);
      shadow.appendChild(b);
    }
    cache = null;
    return results;
  }

  /** The part of a marked element's outline that `view` (the canvas) shows, as a clip: "" = all of it, null = none. The outline reaches 6 px past the element. */
  function inset(r, view) {
    if (r.left + r.width <= view.left || r.left >= view.right || r.top + r.height <= view.top || r.top >= view.bottom) return null;
    var sides = [view.top - r.top, r.left + r.width - view.right, r.top + r.height - view.bottom, view.left - r.left];
    if (sides.every(function (v) { return v <= -6; })) return "";
    return "inset(" + sides.map(function (v) { return round(Math.max(-6, v)) + "px"; }).join(" ") + ")";
  }
  /** The boards moved under the markers: draw them again where their elements are now, once a frame. */
  function redraw() {
    if (!observed || frame) return;
    var go = function () { frame = 0; render(); };
    frame = window.requestAnimationFrame ? window.requestAnimationFrame(go) : window.setTimeout(go, 16);
  }

  /** A marked spot nobody has written on, pressed (or asked for): it is the pin a click in the middle of its element would be. */
  function askPin(m) {
    var hit = resolve(m);
    if (!hit.el) return false;
    var r = hit.el.getBoundingClientRect();
    var pin = describe(hit.el, r.left + r.width / 2, r.top + r.height / 2);
    // a spot that can't be seen was not noted on this screen
    if (views.length && !kit.showing(hit.el)) delete pin.screen;
    say({ pin: pin });
    return true;
  }

  function spotClick(e) {
    var b = e.currentTarget;
    var key = b.getAttribute("data-key");
    for (var i = 0; i < marks.length; i++) {
      if (marks[i].key !== key) continue;
      if (marks[i].screen) return openMark(marks[i]);
      if (marks[i].state === "ask" && askPin(marks[i])) return;
    }
    var r = b.getBoundingClientRect();
    say({ spot: { key: key, x: round(r.left + 12), y: round(r.top + 12) } });
  }

  function sayPlaced() { say({ placed: { results: render() } }); }

  /** Scroll to a mark and tell the app to open it there. A mark made on a screen gets that screen back first, and opens even when it could not be. */
  function openMark(m) {
    var turn = ++opening;
    function at(failed) {
      if (m.find && failed) unset[JSON.stringify(m.screen)] = failed.length > 0;
      var hit = resolve(m);
      // (a screen that could not be put back leaves the element hidden: there is nowhere to move the boards to)
      if (hit.el && canvas && (!views.length || kit.showing(hit.el))) canvas.reveal(hit.el);
      if (hit.el && hit.el.scrollIntoView) hit.el.scrollIntoView({ block: "center" });
      if (failed) sayPlaced();
      else render();
      if (!hit.el && !failed) return;
      if (m.state === "ask") return void askPin(m);
      var spot = hit.el && (!views.length || kit.showing(hit.el)) ? placeOf(m, hit) : { x: (window.innerWidth || 0) / 2 - 12, y: 28 };
      var out = { key: m.key, x: round(spot.x + 12), y: round(spot.y + 12) };
      if (failed && failed.length) out.failed = failed;
      say({ spot: out });
    }
    if (m.screen) kit.restore(m.screen, views, at, function () { return turn !== opening; });
    else at(null);
  }

  // the pointer is a cross wherever a click places a pin, over the page's own cursors; the markers keep theirs (closed shadow root)
  function pointer() {
    if (mode && !cross) {
      cross = document.createElement("style");
      cross.textContent = "html,html *{cursor:crosshair!important}";
      document.documentElement.appendChild(cross);
    } else if (!mode && cross) {
      cross.remove();
      cross = null;
    }
  }

  function later() {
    if (timer) return;
    timer = window.setTimeout(function () { timer = 0; render(); }, 60);
  }
  function watch() {
    if (observed) return;
    observed = true;
    window.addEventListener("resize", later);
    window.addEventListener("load", later);
    window.addEventListener("change", later, true); // a screen switched by a radio and CSS alone changes no attribute
    if (window.ResizeObserver) new window.ResizeObserver(later).observe(document.documentElement);
    if (window.MutationObserver && document.body) new window.MutationObserver(later).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  }

  // ---- a pin: where the person clicked, and what is under it
  function describe(el, cx, cy, itself) {
    cache = null;
    // `itself` (the editing tools): the element asked for, never the marked spot around it
    var spot = itself ? ((el.getAttribute(DATA) || "").trim() ? el : null) : spotOf(el);
    var a = spot || el;
    var r = a.getBoundingClientRect();
    var text = collapse(a.innerText != null ? a.innerText : a.textContent || "").trim().slice(0, MAXTEXT);
    var anchor = {
      tag: a.localName,
      path: pathOf(a),
      text: text,
      quote: quoteOf(a),
      ox: r.width > 0 ? round(clamp01((cx - r.left) / r.width)) : 0,
      oy: r.height > 0 ? round(clamp01((cy - r.top) / r.height)) : 0,
    };
    if (spot) anchor.id = (spot.getAttribute(DATA) || "").trim().slice(0, 80);
    cache = null;
    var out = { x: round(cx), y: round(cy), rect: { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) }, anchor: anchor };
    if (views.length) out.screen = kit.screen(views);
    return out;
  }

  var STOPPED = ["click", "dblclick", "auxclick", "mousedown", "mouseup", "pointerdown", "pointerup", "contextmenu", "submit", "dragstart", "touchstart", "touchend"];
  function block(e) {
    // (the script's own press of a declared control, to reopen a note's screen, is let through)
    if (!mode || ours(e) || kit.pressing()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "click" && e.isTrusted) {
      var el = e.target && e.target.nodeType === 1 ? e.target : body();
      say({ pin: describe(el, e.clientX, e.clientY) });
    }
  }
  // Esc goes back one step in the app while the notes are open (a marker focused too); a script's own, and the one that ends a text composition, are the page's
  function escape(e) {
    if (!show || e.key !== "Escape" || !e.isTrusted || e.isComposing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) say({ esc: true });
  }
  function keys(e) {
    if (!mode || ours(e)) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }
  var i;
  for (i = 0; i < STOPPED.length; i++) window.addEventListener(STOPPED[i], block, true);
  window.addEventListener("keydown", escape, true);
  window.addEventListener("keydown", keys, true);
  window.addEventListener("keyup", keys, true);
  window.addEventListener("keypress", keys, true);

  // ---- the app's message
  var NAME = /^[a-z][a-z0-9-]{0,39}$/;
  function viewsOf(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < 8; i++) {
      var c = list[i];
      if (!c || typeof c.name !== "string" || !NAME.test(c.name) || !Array.isArray(c.values)) continue;
      var values = [];
      for (var j = 0; j < c.values.length && values.length < 64; j++) {
        var v = c.values[j];
        if (Array.isArray(v) && typeof v[0] === "string" && v[0].length <= 80 && typeof v[1] === "string") values.push([v[0], NAME.test(v[1]) ? v[1] : ""]);
      }
      out.push({ name: c.name, values: values });
    }
    return out;
  }
  function screenOf(s) {
    if (!s || typeof s !== "object") return null;
    var out = {};
    var names = Object.keys(s).slice(0, 8);
    var n = 0;
    for (var i = 0; i < names.length; i++) if (NAME.test(names[i]) && typeof s[names[i]] === "string" && s[names[i]].length <= 80) { out[names[i]] = s[names[i]]; n++; }
    return n ? out : null;
  }
  /** `{ id, target, edits }` with what the engine reads of it in the expected form, else null (`mantaCheck`'s jobs and a mark's `find`). */
  function jobOf(j) {
    function words() { return Array.prototype.every.call(arguments, function (s) { return typeof s === "string"; }); }
    var t = j && typeof j === "object" && typeof j.id === "string" ? j.target : null;
    var a = t && typeof t === "object" ? t.anchor : null;
    var q = a && typeof a === "object" ? a.quote : null;
    if (!q || !words(a.tag, a.path, a.text, q.exact, q.prefix, q.suffix, t.shape, t.name) || (t.board !== null && !words(t.board))) return null;
    var e = j.edits;
    if (e !== null) {
      if (!e || typeof e !== "object") return null;
      if (e.size && !(e.size.to && typeof e.size.to === "object")) return null;
      if (e.text && !words(e.text.from, e.text.to)) return null;
      if (e.place && !(e.place.to && e.place.to.in && Array.isArray(e.place.order) && typeof e.place.at === "number" && e.place.order.every(function (s) { return !!s && words(s.tag, s.text); }))) return null;
    }
    return { id: j.id, target: t, edits: e };
  }
  function mark(m) {
    if (!m || typeof m !== "object" || typeof m.key !== "string" || typeof m.label !== "string" || !m.anchor || typeof m.anchor !== "object") return null;
    var q = m.anchor.quote;
    var out = {
      key: m.key.slice(0, 100),
      n: Number(m.n) || 0,
      state: typeof m.state === "string" ? m.state : "draft",
      fresh: m.fresh === true,
      label: m.label.slice(0, 160),
      screen: screenOf(m.screen),
      anchor: {
        id: typeof m.anchor.id === "string" && m.anchor.id ? m.anchor.id : "",
        path: typeof m.anchor.path === "string" ? m.anchor.path : "",
        ox: Number(m.anchor.ox) || 0,
        oy: Number(m.anchor.oy) || 0,
        quote: q && typeof q.exact === "string" && typeof q.prefix === "string" && typeof q.suffix === "string" ? { exact: q.exact, prefix: q.prefix, suffix: q.suffix } : null,
      },
    };
    // (a `find` that is not in the expected form places nothing: the note finder never stands in for it)
    if (m.find !== undefined) {
      out.find = jobOf(m.find);
      if (out.find) out.screen = screenOf(out.find.target.screen);
    }
    return out;
  }
  window.addEventListener("message", function (e) {
    if (e.source !== parent) return;
    var d = e.data;
    if (!d || typeof d !== "object" || !d.mantaPins || typeof d.mantaPins !== "object") return;
    var p = d.mantaPins;
    mode = p.mode === true;
    show = mode || p.show === true;
    pointer();
    views = viewsOf(p.views);
    marks = [];
    if (Array.isArray(p.marks)) for (var j = 0; j < p.marks.length && marks.length < 200; j++) { var m = mark(p.marks[j]); if (m) marks.push(m); }
    watch();
    var results = render();
    say({ placed: { results: results } });
    var rv = p.reveal;
    if (rv && typeof rv === "object" && typeof rv.key === "string" && typeof rv.seq === "number" && rv.seq !== lastReveal) {
      lastReveal = rv.seq;
      for (var k = 0; k < marks.length; k++) {
        if (marks[k].key === rv.key) {
          openMark(marks[k]);
          break;
        }
      }
    }
  });

  // what the boards' canvas calls (`redraw`, `raise`), and what the editing tools (`pageTools/locate.mjs`) use: one way to describe an element and to measure a quote. `forget` drops the
  // text index the quotes are read from.
  return {
    redraw: redraw,
    raise: raise,
    /** Whether the person's notes are open: Esc is then the app's. */
    open: function () { return show; },
    describe: describe,
    quoteOf: quoteOf,
    sim: sim,
    forget: function () { cache = null; },
    /** `fn({ id, target, edits })` → `{ el, how }`: the engine's finder for a mark's `find`. */
    finder: function (fn) { finder = fn; },
    viewsOf: viewsOf,
    screenOf: screenOf,
    jobOf: jobOf,
    screen: function () { return views.length ? kit.screen(views) : {}; },
  };
}
/* eslint-enable */

/** The script as the box adds it: the function above, called with the frame's own `window`, `document` and `parent`. */
export const PIN_SCRIPT = `<script>(${pinFrame.toString()})(window,document,parent,(${viewsKit.toString()})(window,document));</script>`;
