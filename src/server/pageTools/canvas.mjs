// Mockup boards (spec docs/superpowers/specs/2026-12-28-visual-mockups.md §5): the part of the in-page script that fits, pans, zooms and enlarges a page's boards. A page asks for it with
// `<div data-manta-canvas>` around one row of `<div data-manta-board="<name>">`: the canvas clips, its first child that holds every board (the plane) is moved with a transform, and the page's markup
// is never re-arranged. It works by itself once the page is in a frame; the app's `{ mantaTools }` only adds the theme, the height it covers at the foot, and Full size.
//
//   - Two boards or more in a valid canvas: fitted, names above them, the zoom figure in the corner. Below 760 px nothing is transformed: the boards stack by the page's own CSS, with plain names.
//   - Space + drag, dragging what is not a control, Ctrl/Cmd + wheel, pinch, arrows, + and -, Shift + 1, a board's name, the zoom figure. In the page a plain wheel stays the page's.
//   - Every inline style and attribute the script writes is put back exactly when it stops.
//
// One self-contained function (it is stringified into the page by `index.mjs`): it touches nothing but its three arguments. Its listeners are on `window` in the capture phase and are added before the
// pins' (`pinScript.mjs`), so that a drag while a note is being added moves the boards and does not also place a pin.

/* eslint-disable */
export function canvasFrame(window, document, parent) {
  var none = { pins: function () {}, tools: function () {}, ours: function () { return false; }, clip: function () { return null; }, reveal: function () {} };
  if (parent === window) return none;

  var NARROW = 760;
  var MAXZOOM = 4;
  var FITZOOM = 1.25;
  var NAMEROOM = 28;
  var CONTROL = "a[href],area[href],button,input,select,textarea,label,summary,video,audio,canvas,[contenteditable],[draggable=true],[onclick],[tabindex],[role=button],[role=link],[role=tab],[role=slider]," +
    "[role=checkbox],[role=radio],[role=switch],[role=option],[role=menuitem],[role=textbox],[role=separator],[role=scrollbar]";

  var cv = null; // the canvas element, while the boards are handled
  var plane = null;
  var boards = [];
  var count = 0; // boards in the document
  var valid = false;
  var narrow = false;
  var full = null; // while Full size: what to put back
  var z = { x: 0, y: 0, s: 1 };
  var moved = false; // the person has panned or zoomed: stop refitting
  var tools = null; // the toolbar and its glass (`tools.mjs`), when the served script has them
  var dark = false;
  var foot = 0;
  var heard = false;
  var said = "";
  var lastDo = 0;
  var pinsApi = null;
  var overlay = null;
  var shadow = null;
  var names = [];
  var figure = null;
  var resizer = null;
  var queued = false;
  var drag = null;
  var touches = {};
  var pinch = null;
  var swallow = false;
  var space = false;
  var grab = null;
  var hovering = false;
  var pressed = false; // the last press was in the canvas
  var tabbed = false; // focus was moved by the keyboard

  // ---- every write to the page's own elements goes through a ledger, so that it can be taken back exactly
  function ledger() {
    var items = [];
    function of(el) {
      for (var i = 0; i < items.length; i++) if (items[i].el === el) return items[i];
      var it = { el: el, attr: el.getAttribute("style"), css: el.style.cssText, props: {}, attrs: {} };
      items.push(it);
      return it;
    }
    function back(it) {
      var name;
      for (name in it.props) {
        if (it.props[name][0]) it.el.style.setProperty(name, it.props[name][0], it.props[name][1]);
        else it.el.style.removeProperty(name);
      }
      for (name in it.attrs) {
        if (it.attrs[name] === null) it.el.removeAttribute(name);
        else it.el.setAttribute(name, it.attrs[name]);
      }
      // the same declarations as before the first write: give back the author's own text of them
      if (it.el.style.cssText === it.css) {
        // (the browser brings the attribute up to date only when it is read: removing it unread leaves style="")
        if (it.attr === null && it.el.getAttribute("style") !== null) it.el.removeAttribute("style");
        else if (it.attr !== null) it.el.setAttribute("style", it.attr);
      }
    }
    return {
      style: function (el, name, value) {
        var it = of(el);
        if (!it.props[name]) it.props[name] = [el.style.getPropertyValue(name), el.style.getPropertyPriority(name)];
        el.style.setProperty(name, value, "important");
      },
      reset: function (el, name) {
        var it = of(el);
        if (!it.props[name]) return;
        if (it.props[name][0]) el.style.setProperty(name, it.props[name][0], it.props[name][1]);
        else el.style.removeProperty(name);
      },
      attr: function (el, name, value) {
        var it = of(el);
        if (!(name in it.attrs)) it.attrs[name] = el.getAttribute(name);
        el.setAttribute(name, value);
      },
      undo: function () {
        for (var i = items.length - 1; i >= 0; i--) back(items[i]);
        items = [];
      },
    };
  }
  var base = ledger();
  var mode = null; // "wide" or "narrow": which styles the ledger holds

  // ---- what is in the document
  function say() {
    if (!heard) return;
    var m = { v: 1, boards: count, narrow: narrow, full: !!full, zoom: valid };
    var text = JSON.stringify(m);
    if (text === said) return;
    said = text;
    parent.postMessage({ canvas: m }, "*");
  }
  function boardsIn(root) {
    var all = root.querySelectorAll("[data-manta-board]");
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var name = (all[i].getAttribute("data-manta-board") || "").trim();
      if (name && name.length <= 60 && !(all[i].parentElement && all[i].parentElement.closest("[data-manta-board]"))) out.push(all[i]);
    }
    return out;
  }
  function scan() {
    var found = boardsIn(document);
    var c = document.querySelector("[data-manta-canvas]");
    var p = null;
    if (c && found.length > 1) {
      for (var n = c.firstElementChild; n && !p; n = n.nextElementSibling) {
        if (found.every(function (b) { return b !== n && n.contains(b); })) p = n;
      }
    }
    count = found.length;
    valid = !!p;
    var same = (p ? c : null) === cv && p === plane && (!p || (found.length === boards.length && found.every(function (b, i) { return b === boards[i]; })));
    narrow = window.innerWidth < NARROW;
    if (!same) {
      // boards re-drawn inside the same plane: the view and Full size stay as the person has them
      if (p && c === cv && p === plane) take(found);
      else {
        stop();
        if (p) start(c, p, found);
      }
    }
    say();
    if (tools) tools.draw();
  }
  function start(c, p, found) {
    cv = c;
    plane = p;
    moved = false;
    if (window.ResizeObserver) {
      resizer = new window.ResizeObserver(later);
      resizer.observe(cv);
      resizer.observe(plane);
    }
    take(found);
    layout();
  }
  function take(found) {
    // (a board already here has this script's margin on it: keep what was read from the page)
    own = found.map(function (b) {
      var i = boards.indexOf(b);
      return i >= 0 ? own[i] : parseFloat(window.getComputedStyle(b).marginTop) || 0;
    });
    boards = found;
    if (resizer) boards.forEach(function (b) { resizer.observe(b); });
    if (overlay) overlay.remove();
    overlay = shadow = figure = null;
    names = [];
  }
  function stop() {
    if (!cv) return;
    leaveFull();
    drag = pinch = null;
    touches = {};
    if (resizer) resizer.disconnect();
    resizer = null;
    base.undo();
    mode = null;
    if (overlay) overlay.remove();
    overlay = shadow = figure = null;
    names = [];
    cv = plane = null;
    boards = [];
    own = [];
    redrawPins();
  }

  // ---- the layout: where the boards sit and how large they are shown
  function viewWidth() { return cv.clientWidth; }
  function viewHeight() { return cv.clientHeight; }
  /** In Full size the foot of the canvas is covered (the app's message box). */
  function shownHeight() { return full ? Math.min(viewHeight(), window.innerHeight - foot) : viewHeight(); }
  /** The height the canvas may take: what is left of the window under its top, or the window when it starts far down the page. */
  function room() {
    var h = window.innerHeight - foot;
    var top = cv.getBoundingClientRect().top + (window.pageYOffset || 0);
    return Math.max(240, top + 360 <= h ? h - top - 8 : h - 16);
  }
  /** The boards' box in the plane's own pixels, the room for the names included. Only true while the plane is not transformed. */
  function bounds(gap) {
    var o = plane.getBoundingClientRect();
    var box = null;
    function add(el, above) {
      var r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      var l = r.left - o.left, t = r.top - o.top - above, rt = l + r.width, bm = r.top - o.top + r.height;
      box = box ? { l: Math.min(box.l, l), t: Math.min(box.t, t), r: Math.max(box.r, rt), b: Math.max(box.b, bm) } : { l: l, t: t, r: rt, b: bm };
    }
    for (var i = 0; i < boards.length; i++) add(boards[i], gap);
    for (var n = plane.firstElementChild; n; n = n.nextElementSibling) if (boards.indexOf(n) < 0) add(n, 0);
    return box || { l: 0, t: 0, r: 1, b: 1 };
  }
  var own = []; // each board's own top margin, as the page has it
  var nameRoom = NAMEROOM; // the room for a name added to it
  function margins(gap) {
    nameRoom = gap;
    for (var i = 0; i < boards.length; i++) base.style(boards[i], "margin-top", own[i] + gap + "px");
  }
  /** Try the row at a few widths and as one line, and keep the one that shows the boards largest. */
  function fit() {
    var W = viewWidth();
    if (!W) return false;
    var H = full ? window.innerHeight - foot : room();
    var widths = [W, W * 1.5, W * 2, W * 3, 0];
    var gap = NAMEROOM;
    var best = null;
    base.style(plane, "transform", "none");
    var under = tools && tools.shown() ? 36 : 0; // more room below the boards, so that the toolbar covers none of them
    for (var pass = 0; pass < 2; pass++) {
      margins(gap);
      best = null;
      for (var i = 0; i < widths.length; i++) {
        var width = widths[i] ? Math.round(widths[i]) + "px" : "max-content";
        base.style(plane, "width", width);
        var b = bounds(gap);
        var s = Math.min((W - 24) / (b.r - b.l), (H - 48 - under) / (b.b - b.t), FITZOOM);
        if (!best || s > best.s + 0.001) best = { s: s, width: width, b: b };
      }
      var need = Math.ceil(NAMEROOM / Math.max(best.s, 0.05));
      if (pass || need <= gap) break;
      gap = need;
    }
    base.style(plane, "width", best.width);
    var w = (best.b.r - best.b.l) * best.s, h = (best.b.b - best.b.t) * best.s;
    var tall = full ? H : Math.min(H, Math.ceil(h) + 48 + under);
    if (!full) base.style(cv, "height", tall + "px");
    z = { s: best.s, x: (W - w) / 2 - best.b.l * best.s, y: 8 + Math.max(0, (tall - 48 - under - h) / 2) - best.b.t * best.s };
    return true;
  }
  function dress(next) {
    if (next === mode) return;
    base.undo();
    mode = next;
    if (next === "narrow") return;
    // the page's scrollbar keeps its room: otherwise a height that brings it narrows the boards, which takes it away again, without end
    base.style(document.documentElement, "scrollbar-gutter", "stable");
    var sized = []; // the canvas and everything around it, outermost first, as wide as the page has them
    for (var n = cv; n && n !== document.documentElement; n = n.parentElement) sized.unshift([n, n.getBoundingClientRect().width]);
    if (window.getComputedStyle(cv).position === "static") base.style(cv, "position", "relative");
    base.style(cv, "overflow", "clip");
    base.style(cv, "touch-action", "pan-y");
    base.style(plane, "position", "absolute");
    base.style(plane, "left", "0px");
    base.style(plane, "top", "0px");
    base.style(plane, "margin", "0px");
    base.style(plane, "box-sizing", "border-box");
    base.style(plane, "transform-origin", "0 0");
    // what was sized by the row, which no longer counts, takes the room there is instead: the canvas, a wrapper, or else the grid column around it
    sized.forEach(function (it) {
      var el = it[0];
      function shrunk() { return el.getBoundingClientRect().width < it[1] - 1; }
      if (shrunk()) base.style(el, "width", "-webkit-fill-available");
      if (shrunk()) base.style(el.parentElement, "justify-content", "stretch");
    });
  }
  function layout() {
    if (!cv) return;
    narrow = window.innerWidth < NARROW;
    if (narrow) {
      leaveFull();
      dress("narrow");
      margins(NAMEROOM);
      moved = false;
      draw();
    } else {
      // (a new dress starts from the page's own styles, so it is fitted again)
      if (mode !== "wide") moved = false;
      dress("wide");
      // (boards drawn since the last fit need room for their names too)
      if (moved) margins(nameRoom);
      else fit();
      apply();
    }
    say();
  }
  function apply() {
    base.style(plane, "transform", "translate(" + z.x + "px, " + z.y + "px) scale(" + z.s + ")");
    draw();
  }
  function later() {
    if (queued) return;
    queued = true;
    var go = function () { if (!queued) return; queued = false; scan(); if (cv) layout(); };
    if (window.requestAnimationFrame) window.requestAnimationFrame(go);
    else window.setTimeout(go, 16);
  }

  // ---- the names and the zoom figure: in a shadow root over the page, so the page's CSS can't reach them
  function raise(el) {
    if (!el.showPopover) return;
    if (el.matches(":popover-open")) el.hidePopover();
    el.showPopover();
  }
  function ensureOverlay() {
    if (overlay && overlay.isConnected && names.length === boards.length) return;
    if (overlay) overlay.remove();
    overlay = document.createElement("div");
    overlay.setAttribute("data-manta-canvas-ui", "");
    overlay.setAttribute("popover", "manual");
    overlay.style.cssText = "all:initial;position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483646";
    shadow = overlay.attachShadow({ mode: "closed" });
    var st = document.createElement("style");
    st.textContent = "button,span{position:absolute;box-sizing:border-box;margin:0;border:0;border-radius:6px;height:24px;min-width:24px;padding:0 6px;font:600 12px/24px system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:rgba(255,255,255,.92);color:#1b2433}" +
      "button{cursor:pointer;text-align:left}button.z{text-align:center;min-width:48px;box-shadow:0 1px 6px rgba(16,40,80,.3)}button:focus-visible{outline:2px solid #1764D8;outline-offset:1px}" +
      ":host([data-dark]) button,:host([data-dark]) span{background:rgba(32,37,48,.94);color:#e8ecf4}[hidden]{display:none!important}";
    shadow.appendChild(st);
    names = boards.map(function (board) {
      var el = document.createElement("button");
      el.type = "button";
      el.addEventListener("click", zoomFor(board));
      shadow.appendChild(el);
      return el;
    });
    figure = document.createElement("button");
    figure.type = "button";
    figure.className = "z";
    figure.addEventListener("click", refit);
    shadow.appendChild(figure);
    document.documentElement.appendChild(overlay);
    raise(overlay);
  }
  function place() {
    if (!overlay) return;
    var sx = window.pageXOffset || 0, sy = window.pageYOffset || 0;
    var c = cv.getBoundingClientRect();
    for (var i = 0; i < boards.length; i++) {
      var el = names[i];
      var r = boards[i].getBoundingClientRect();
      var left = r.left, top = r.top - 26;
      if (!narrow) left = Math.max(left, Math.min(c.left, r.right - 24));
      var out = !r.width || (!narrow && (left < c.left - 1 || left > c.right - 24 || top < c.top - 1 || top > c.bottom - 24));
      el.hidden = out;
      if (out) continue;
      var max = Math.max(24, narrow ? r.width : Math.min(r.right, c.right) - left);
      el.style.cssText = "left:" + (left + sx) + "px;top:" + (top + sy) + "px;max-width:" + max + "px";
    }
    if (!figure) return;
    var bottom = Math.min(c.bottom, window.innerHeight - foot);
    figure.hidden = narrow || bottom - Math.max(c.top, 0) < 32;
    if (!figure.hidden) figure.style.cssText = "left:" + (c.right - 60 + sx) + "px;top:" + (bottom - 30 + sy) + "px;width:52px";
  }
  function draw() {
    ensureOverlay();
    overlay.toggleAttribute("data-dark", dark);
    for (var i = 0; i < boards.length; i++) {
      var label = boards[i].getAttribute("data-manta-board").trim();
      var el = names[i];
      // a phone shows the name; there is nothing to press
      if ((el.localName === "span") !== narrow) {
        var next = document.createElement(narrow ? "span" : "button");
        if (!narrow) {
          next.type = "button";
          next.addEventListener("click", zoomFor(boards[i]));
        }
        shadow.replaceChild(next, el);
        names[i] = el = next;
      }
      if (el.textContent !== label) el.textContent = label;
      if (!narrow) el.setAttribute("aria-label", "Zoom to " + label);
    }
    var percent = Math.round(z.s * 100) + "%";
    if (figure.textContent !== percent) {
      figure.textContent = percent;
      figure.setAttribute("aria-label", "Zoom " + percent + ", show all boards");
    }
    place();
    redrawPins();
  }
  function zoomFor(board) {
    return function () { zoomTo(board); };
  }
  function redrawPins() {
    if (pinsApi) pinsApi.redraw();
    if (tools) tools.draw();
  }

  // ---- moving
  function clampZoom(s) { return Math.min(MAXZOOM, Math.max(0.05, s)); }
  function move(dx, dy) {
    z.x += dx;
    z.y += dy;
    moved = true;
    apply();
  }
  function zoomAt(cx, cy, factor) {
    var r = cv.getBoundingClientRect();
    var px = cx - r.left - cv.clientLeft, py = cy - r.top - cv.clientTop;
    var s = clampZoom(z.s * factor), k = s / z.s;
    z = { s: s, x: px - (px - z.x) * k, y: py - (py - z.y) * k };
    moved = true;
    apply();
  }
  function zoomCentre(factor) {
    var r = cv.getBoundingClientRect();
    zoomAt(r.left + r.width / 2, r.top + r.height / 2, factor);
  }
  /** Where an element is in the plane's own pixels. */
  function inPlane(el) {
    var o = plane.getBoundingClientRect(), r = el.getBoundingClientRect();
    return { x: (r.left - o.left) / z.s, y: (r.top - o.top) / z.s, w: r.width / z.s, h: r.height / z.s };
  }
  function centreOn(b, s) {
    z = { s: s, x: viewWidth() / 2 - (b.x + b.w / 2) * s, y: shownHeight() / 2 - (b.y + b.h / 2) * s };
    moved = true;
    apply();
  }
  function zoomTo(board) {
    var b = inPlane(board);
    var s = clampZoom(Math.min((viewWidth() - 48) / b.w, (shownHeight() - 76) / b.h, 2));
    centreOn(b, s);
  }
  function refit() {
    moved = false;
    layout();
  }

  // ---- Full size: the canvas in the top layer, the rest of the page out of reach
  function background() {
    var els = [document.body, document.documentElement];
    for (var i = 0; i < els.length; i++) {
      var c = window.getComputedStyle(els[i]).backgroundColor;
      if (c && c !== "transparent" && c !== "rgba(0, 0, 0, 0)") return c;
    }
    return "#fff";
  }
  function enterFull() {
    if (full || !cv || narrow || !cv.showPopover) return;
    var led = ledger();
    var color = background();
    var ink = window.getComputedStyle(cv).color;
    full = { led: led, z: z, moved: moved, x: window.pageXOffset || 0, y: window.pageYOffset || 0 };
    for (var n = cv; n && n !== document.body && n.parentElement; n = n.parentElement) {
      for (var s = n.parentElement.firstElementChild; s; s = s.nextElementSibling) if (s !== n && !s.hasAttribute("inert")) led.attr(s, "inert", "");
    }
    var css = { position: "fixed", inset: "0px", width: "100%", height: "100%", "max-width": "none", "max-height": "none", "min-height": "0px", margin: "0px", padding: "0px", border: "0px", "touch-action": "none", "background-color": color, color: ink };
    for (var k in css) led.style(cv, k, css[k]);
    led.style(document.documentElement, "overflow", "hidden"); // no scrollbar beside a canvas that fills the window
    led.style(document.documentElement, "scrollbar-gutter", "auto");
    led.attr(cv, "popover", "manual");
    cv.showPopover();
    moved = false;
    layout();
    raise(overlay);
    if (pinsApi) pinsApi.raise(true);
    if (tools) tools.draw(true);
  }
  function leaveFull() {
    if (!full) return;
    var was = full;
    full = null;
    if (pinsApi) pinsApi.raise(false);
    if (cv.isConnected && cv.matches(":popover-open")) cv.hidePopover();
    was.led.undo();
    z = was.z;
    moved = was.moved;
    window.scrollTo({ left: was.x, top: was.y, behavior: "instant" });
    if (!narrow) {
      if (!moved) fit();
      apply();
      raise(overlay);
    }
    if (tools) tools.draw(true);
  }

  // ---- input
  function pathOf(e) { return typeof e.composedPath === "function" ? e.composedPath() : [e.target]; }
  function named(e) { return !!overlay && pathOf(e).indexOf(overlay) >= 0; }
  function ours(e) { return named(e) || (!!tools && tools.ours(e)); }
  // (the tools' glass lies over the canvas: what happens on it happens on the canvas)
  function inCanvas(e) { return !!cv && (pathOf(e).indexOf(cv) >= 0 || (!!tools && tools.glass(e))); }
  function live() { return !!cv && !narrow; }
  function element(e) { var t = pathOf(e)[0]; return t && t.nodeType === 1 ? t : t && t.parentElement; }
  function control(el) {
    var c = el && el.closest ? el.closest(CONTROL) : null;
    return !!c && c !== cv && cv.contains(c);
  }
  function typing(el) {
    return !!el && (el.isContentEditable || /^(input|textarea|select)$/.test(el.localName));
  }
  function onScrollbar(e, el) {
    return !!el && el.clientWidth > 0 && (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight) && (e.offsetX > el.clientWidth || e.offsetY > el.clientHeight);
  }
  function stopIt(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  function touchList() { return Object.keys(touches).map(function (k) { return touches[k]; }); }
  function down(e) {
    pressed = live() && (inCanvas(e) || ours(e));
    tabbed = false;
    if (!live() || !inCanvas(e)) return;
    if (e.pointerType === "touch") {
      touches[e.pointerId] = { x: e.clientX, y: e.clientY };
      var two = touchList();
      if (two.length === 2) {
        drag = null;
        pinch = { d: Math.hypot(two[0].x - two[1].x, two[0].y - two[1].y), x: (two[0].x + two[1].x) / 2, y: (two[0].y + two[1].y) / 2 };
        return;
      }
    }
    if (e.button !== 0) return;
    var el = element(e);
    var free = space || (!!tools && tools.tool() === "hand");
    if (!free && ((tools && tools.glass(e)) || control(el) || onScrollbar(e, el))) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, zx: z.x, zy: z.y, free: free, moved: false };
    if (free) stopIt(e);
  }
  function pointerMove(e) {
    if (!live()) return;
    hovering = inCanvas(e) || ours(e);
    if (touches[e.pointerId]) {
      touches[e.pointerId] = { x: e.clientX, y: e.clientY };
      var two = touchList();
      if (pinch && two.length === 2) {
        var d = Math.hypot(two[0].x - two[1].x, two[0].y - two[1].y), x = (two[0].x + two[1].x) / 2, y = (two[0].y + two[1].y) / 2;
        z.x += x - pinch.x;
        z.y += y - pinch.y;
        if (pinch.d > 0 && d > 0) zoomAt(x, y, d / pinch.d);
        else apply();
        pinch = { d: d, x: x, y: y };
        swallow = true;
        return;
      }
    }
    if (!drag || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      // in the page, a finger moving up or down is scrolling the page
      if (e.pointerType === "touch" && !full && !drag.free && Math.abs(dy) > Math.abs(dx)) { drag = null; return; }
      drag.moved = true;
      try { cv.setPointerCapture(drag.id); } catch (x2) {} // (a pointer that is already gone can't be captured: the drag still follows its events)
      base.style(cv, "user-select", "none");
      var sel = window.getSelection && window.getSelection();
      if (sel) sel.removeAllRanges();
    }
    e.preventDefault();
    z.x = drag.zx + dx;
    z.y = drag.zy + dy;
    moved = true;
    apply();
  }
  function up(e) {
    delete touches[e.pointerId];
    if (pinch && touchList().length < 2) pinch = null;
    var d = drag && drag.id === e.pointerId ? drag : null;
    if (d) drag = null;
    if (d && d.moved) {
      if (cv) base.reset(cv, "user-select");
      swallow = true;
    }
    if (d && d.free) swallow = true;
    // the click of this press comes right after this event
    if (swallow) window.setTimeout(function () { swallow = false; }, 0);
  }
  function click(e) {
    // (wherever it lands: Electron 126 sends the click of a drag that began on the tools' glass to <html>)
    if (!swallow) return;
    swallow = false;
    stopIt(e);
  }
  function dragStart(e) {
    if (drag && inCanvas(e)) stopIt(e);
  }
  function touchMove(e) {
    if (live() && inCanvas(e) && e.touches && e.touches.length > 1) e.preventDefault();
  }
  function wheel(e) {
    if (!live() || !(inCanvas(e) || ours(e))) return;
    var unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewHeight() : 1;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, Math.exp(-Math.max(-100, Math.min(100, e.deltaY * unit)) * 0.004));
      return;
    }
    if (!full) return;
    e.preventDefault();
    var side = e.shiftKey && !e.deltaX;
    move(-(side ? e.deltaY : e.deltaX) * unit, side ? 0 : -e.deltaY * unit);
  }
  function cursor() {
    if (space && !grab) {
      grab = document.createElement("style");
      grab.textContent = "html,html *{cursor:grab!important}";
      document.documentElement.appendChild(grab);
    } else if (!space && grab) {
      grab.remove();
      grab = null;
    }
  }
  function engaged() {
    var a = document.activeElement;
    return !!full || hovering || pressed || (!!tools && tools.focused()) || (!!a && a !== document.body && (a === overlay || cv.contains(a)));
  }
  function keyDown(e) {
    if (e.key === "Tab") tabbed = true;
    if (!live() || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || (tools && tools.claims(e))) return;
    var el = element(e);
    // a name or the zoom figure has the focus: Enter and Space are its own
    if (typing(el) || !engaged()) return;
    // a focused control elsewhere on the page keeps its keys, wherever the pointer rests
    if (el && !cv.contains(el) && !el.contains(cv) && !ours(e)) return;
    var on = (ours(e) && !(tools && tools.surface(e))) || control(el);
    if (e.code === "Space") {
      if (on && tabbed) return;
      stopIt(e);
      space = true;
      cursor();
      return;
    }
    var step = 60;
    var arrows = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (e.shiftKey && e.code === "Digit1") refit();
    else if (e.key === "+" || e.key === "=") zoomCentre(1.2);
    else if (e.key === "-" || e.key === "_") zoomCentre(1 / 1.2);
    else if (arrows.hasOwnProperty(e.key) && !(control(el) && tabbed)) move(arrows[e.key][0], arrows[e.key][1]);
    else return;
    e.preventDefault();
  }
  function keyUp(e) {
    if (e.code !== "Space" || !space) return;
    stopIt(e);
    release();
  }
  function release() {
    space = false;
    cursor();
  }

  // ---- the app's message
  function message(e) {
    if (e.source !== parent) return;
    var t = e.data && typeof e.data === "object" ? e.data.mantaTools : null;
    if (!t || typeof t !== "object" || t.v !== 1) return;
    heard = true;
    var newDark = t.dark === true;
    var newFoot = typeof t.foot === "number" && t.foot >= 0 && t.foot <= 1000 ? t.foot : foot;
    var changed = newDark !== dark || newFoot !== foot;
    dark = newDark;
    foot = newFoot;
    scan();
    if (changed && cv) layout();
    var act = t["do"];
    if (act && typeof act === "object" && typeof act.seq === "number" && act.seq !== lastDo) {
      lastDo = act.seq;
      if (act.kind === "full") enterFull();
      else if (act.kind === "unfull") leaveFull();
    }
    say();
  }

  window.addEventListener("pointerdown", down, true);
  window.addEventListener("pointermove", pointerMove, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
  window.addEventListener("click", click, true);
  window.addEventListener("dragstart", dragStart, true);
  window.addEventListener("touchmove", touchMove, { capture: true, passive: false });
  window.addEventListener("wheel", wheel, { capture: true, passive: false });
  window.addEventListener("keydown", keyDown, true);
  window.addEventListener("keyup", keyUp, true);
  window.addEventListener("blur", release);
  window.addEventListener("message", message);
  window.addEventListener("resize", later);
  window.addEventListener("load", later);
  window.addEventListener("scroll", function () { if (cv) place(); }, true);
  document.documentElement.addEventListener("pointerleave", function () { hovering = false; });

  function ready() {
    scan();
    if (!window.MutationObserver) return;
    // boards drawn, added or taken away by the page's own script. Only such changes: this script's and the other in-page scripts' own writes must not start a new layout
    new window.MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        if (records[i].type === "attributes" || [].some.call(records[i].addedNodes, holdsBoards) || [].some.call(records[i].removedNodes, holdsBoards)) return later();
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-manta-board", "data-manta-canvas"] });
  }
  function holdsBoards(n) {
    var marks = "[data-manta-board],[data-manta-canvas]";
    return n.nodeType === 1 && (n.matches(marks) || !!n.querySelector(marks));
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
  else ready();

  return {
    pins: function (api) { pinsApi = api; },
    ours: ours,
    tools: function (api) { tools = api; },
    info: function () { return { cv: cv, valid: valid && !!cv, narrow: narrow, full: !!full, boards: count }; },
    refit: refit,
    /** The toolbar came or went: fit again, unless the person has moved the view. */
    relayout: function () { if (cv && !moved) layout(); },
    /** The boards' names and the zoom figure above whatever was shown after them. */
    raiseNames: function () { if (overlay && overlay.isConnected) raise(overlay); },
    /** Which of them an event is on: a board (its name), "figure", or null. */
    part: function (e) {
      if (!named(e) || !shadow) return null;
      var keyed = /^key/.test(e.type) || (e.type === "click" && e.detail === 0);
      var el = keyed || !shadow.elementFromPoint ? shadow.activeElement : shadow.elementFromPoint(e.clientX, e.clientY);
      if (el === figure) return keyed && e.type !== "click" ? null : "figure";
      var i = names.indexOf(el);
      return i >= 0 && !(keyed && e.type !== "click") ? boards[i] : null;
    },
    /** Where a mark on `el` may be drawn: null = anywhere. */
    clip: function (el) {
      if (!cv || narrow) return null;
      if (cv.contains(el)) return cv.getBoundingClientRect();
      return full ? { left: 0, top: 0, right: 0, bottom: 0 } : null;
    },
    /** Move the view so that `el` can be seen (before the page scrolls to it). */
    reveal: function (el) {
      if (!live() || !cv.contains(el)) return;
      var c = cv.getBoundingClientRect(), r = el.getBoundingClientRect();
      if (r.left >= c.left && r.right <= c.right && r.top >= c.top && r.bottom <= c.bottom) return;
      centreOn(inPlane(el), z.s);
    },
  };
}
/* eslint-enable */
