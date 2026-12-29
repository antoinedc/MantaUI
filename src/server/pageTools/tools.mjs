// The toolbar and the gestures of a mockup (spec 2026-12-28-visual-mockups.md §7; technical plan P1.2, P2.5; the behaviour and the logic are the approved example's,
// docs/screens/visual-mockups/src/template.html). The app owns the tool and the changes: this asks for a tool, and each finished gesture is ONE message (`edit`, `mark`, `drop` or `note`). Nothing is
// saved here: the preview is the app's list, plus what was sent and not answered yet (dropped after 1 s).
//
// The named operations of §7.8 (resize, move, setText, remove, mark, comment) are one function each, called by pointer and keyboard alike.
//
// Our pieces are one `<div popover>` on <html> with a closed shadow root. While a tool other than Use is on, a transparent "glass" over the canvas takes every click, and every event on our pieces is
// stopped on `window` in the capture phase, before any handler of the page: so the pieces can't have listeners of their own, and the target is read from the shadow root.
//
// Self-contained factory (turned to text into the page): it touches nothing but its arguments. It never throws into the page: a failure turns the tools off and says so.

/* eslint-disable */
export function toolsKit(window, document, parent, canvas) {
  var off = { start: function () {}, typing: function () { return false; } };
  if (parent === window) return off;

  var TOOLS = ["use", "move", "hand", "text", "comment", "pen", "arrow", "box"];
  var KINDS = ["pen", "arrow", "box"];
  var OLD = ["use", "hand", "comment"];
  var KEY = { v: "move", h: "hand", t: "text", c: "comment", p: "draw" };
  var NAMES = { use: "Use the mockup", move: "Move", hand: "Hand", text: "Text", comment: "Comment", draw: "Draw", pen: "Pen", arrow: "Arrow", box: "Box" };
  var ICONS = {
    use: "M8 5.5v13l10-6.5Z",
    move: "m6 4 12.5 6.5-5.3 1.7L11 18Z",
    hand: "M8.5 12V6.5a1.5 1.5 0 0 1 3 0V11m0-5.5a1.5 1.5 0 0 1 3 0V11m0-3.5a1.5 1.5 0 0 1 3 0V14a6 6 0 0 1-6 6h-.5a6 6 0 0 1-5-2.7L4.7 14a1.5 1.5 0 0 1 2.5-1.7l1.3 1.7",
    text: "M6 7V5.5h12V7M12 5.5v13M9.5 18.5h5",
    comment: "M5 5.5h14v10.5h-8l-4 3.5V16H5Z",
    draw: "m5 19 1-4.5L15.5 5l3.5 3.5L9.5 18ZM13.5 7l3.5 3.5",
    pen: "M4 17c4-9 6 3 9-4s4-6 7-6",
    arrow: "M5 19 19 5M11 5h8v8",
    box: "M4.5 6.5h15v11h-15Z",
  };
  var STOPPED = ["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerover", "pointerout", "mousedown", "mousemove", "mouseup", "mouseover", "mouseout", "click", "dblclick", "auxclick",
    "contextmenu", "touchstart", "touchmove", "touchend", "keydown", "keyup", "keypress", "beforeinput", "input"];

  var deps = null;
  var app = null; // the last `mantaTools`
  var opened; // the app has a comment or the notes list open (`mantaPins.open`); an older app never says
  var changes = [];
  var pending = []; // sent, not answered: [{ seq, key, el, target, set, draw, drop, timer }]
  var live = null; // a resize in progress, shown before it is sent
  var seq = null;
  var where = new window.Map(); // change key -> element
  var previewed = false;
  var tool = "use";
  var lastKind = "pen";
  var sel = null; // { el } or { draw: key }
  var selectNewDraw = null;
  var hovered = null;
  var gesture = null;
  var edit = null;
  var outside = false;
  var wantKeys = false; // Move was chosen by keyboard: the canvas takes the keys once the app has turned it on
  var swallow = false;
  var lastPointer = "mouse";
  var statusTimer = 0;
  var queued = false;
  var broken = false;
  var host = null, shadow = null, ui = null;
  var shownAs = "";

  function say(m) { parent.postMessage(m, "*"); }
  function guard(fn) {
    return function (a) {
      if (broken) return;
      try { return fn(a); } catch (x) { fail(); }
    };
  }
  function fail() {
    broken = true;
    try { if (edit) endEdit(false); if (host) host.remove(); deps.layer.clear(); } catch (x) {}
    host = null;
    say({ fault: "redraws" });
  }

  // ---- where we are
  function info() { return canvas.info ? canvas.info() : { cv: null, valid: false, narrow: false, full: false, boards: 0 }; }
  function on() { return !!deps && !broken && !!app && app.can !== "none"; }
  function mockup() { return info().boards > 0; }
  function phone() { return window.innerWidth < 760; }
  function allowed(t) { return app.can === "all" || OLD.indexOf(t) >= 0; }
  function effective() {
    if (!on() || !mockup()) return "use";
    var t = app.tool;
    return allowed(t) ? t : "use";
  }
  function why() { return app.can === "old" ? "This is an older version. Open v" + app.latest + " to edit." : "Sending…"; }
  function boards() { return Array.prototype.slice.call(document.querySelectorAll("[data-manta-board]")).filter(deps.locate.showing); }
  function boardNamed(name) {
    var all = boards();
    for (var i = 0; i < all.length; i++) if (all[i].getAttribute("data-manta-board").trim() === String(name).trim()) return all[i];
    return null;
  }
  function isBoard(el) { return el.hasAttribute("data-manta-board"); }
  function textOnly(el) {
    if (isBoard(el) || /^(input|textarea|select|img|br|hr|iframe|canvas|video|svg)$/.test(el.localName)) return false;
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) return false;
    return true;
  }
  /** A board goes by its own name. */
  function nameOf(el) { return isBoard(el) ? el.getAttribute("data-manta-board").trim().slice(0, 40) : deps.locate.nameOf(el); }
  function words(s) { return String(s).replace(/\s+/g, " ").trim(); }
  function movable(el) { return !isBoard(el) || deps.parts.siblings(el).length > 1; }

  // ---- the changes as shown: the app's list, plus what it has not answered yet
  function merge(edits, set) {
    var out = {}, k;
    for (k in edits || {}) out[k] = edits[k];
    for (k in set) {
      if (set[k] === null) delete out[k];
      else out[k] = set[k];
    }
    return out;
  }
  function effectiveList() {
    var list = changes.map(function (c) { return { key: c.key, target: c.target, edits: c.edits, draw: c.draw, el: null }; });
    pending.concat(live ? [live] : []).forEach(function (p) {
      var at = -1;
      for (var i = 0; i < list.length; i++) if (list[i].key === p.key) at = i;
      if (p.drop) return void (at >= 0 && list.splice(at, 1));
      if (at < 0) at = list.push({ key: p.key, target: p.target, edits: null, draw: p.draw || null }) - 1;
      var set = merge({}, p.set || {});
      if (set.draw) { list[at].draw = set.draw; return; }
      if (p.set) list[at].edits = merge(list[at].edits, p.set);
    });
    return list;
  }
  function busy() { return !!edit || (!!gesture && gesture.kind === "move" && gesture.started); }
  function apply() {
    if (busy()) return;
    var list = effectiveList().filter(function (c) { return c.edits && c.target; });
    if (!list.length && !previewed) return draw();
    previewed = list.length > 0;
    where = new window.Map();
    deps.layer.apply(list).forEach(function (r) { where.set(r.key, r.el); });
    draw();
  }
  function entryOf(el) {
    var list = effectiveList();
    for (var i = 0; i < list.length; i++) if (list[i].edits && where.get(list[i].key) === el) return list[i];
    return null;
  }
  function editsOf(el) { var c = entryOf(el); return (c && c.edits) || {}; }
  function drawingOf(key) {
    var list = effectiveList();
    for (var i = 0; i < list.length; i++) if (list[i].key === key && list[i].draw) return list[i];
    return null;
  }

  // ---- sending: one message per finished gesture
  function send(kind, body, p) {
    p.seq = ++seq;
    if (!p.key) p.key = "~" + p.seq;
    var m = { seq: p.seq };
    if (body.key && body.key.charAt(0) !== "~") m.key = body.key;
    m.target = body.target;
    m[kind === "mark" ? "draw" : "set"] = body.value;
    var out = {};
    out[kind] = m;
    say(out);
    pending.push(p);
    p.timer = window.setTimeout(guard(function () {
      pending = pending.filter(function (o) { return o !== p; });
      apply();
    }), 1000);
    apply();
  }
  /** What an element's edit is about: the change it has, or a new description. Null (and says so) when it could not be found again. */
  function subject(el) {
    var c = entryOf(el);
    var target = c ? c.target : deps.locate.describe(el);
    if (!target) return void status("Can’t edit this part. Leave a comment.");
    return { key: c ? c.key : null, target: target };
  }
  function change(el, set, known) {
    var s = known || subject(el);
    if (!s) return false;
    send("edit", { key: s.key, target: s.target, value: set }, { key: s.key, target: s.target, set: set });
    return true;
  }

  // ---- the named operations
  var AXES = [["w", "width", "wide"], ["h", "height", "tall"]];
  function sizeOf(el) {
    var size = editsOf(el).size;
    var from = size ? size.from : { w: el.offsetWidth, h: el.offsetHeight };
    var was = { w: size && size.to.w != null ? size.to.w : from.w, h: size && size.to.h != null ? size.to.h : from.h };
    return { had: !!size, from: from, was: was };
  }
  /** The `size` part of a change after asking for `ask` (`{ w?, h? }`), or undefined when nothing changes. */
  function sizeSet(el, ask, base) {
    var s = base || sizeOf(el);
    var to = {}, changed = false, keep = false;
    AXES.forEach(function (a) {
      var k = a[0];
      var v = ask[k] != null ? Math.max(8, Math.min(1600, Math.round(ask[k]))) : s.was[k];
      if (v !== s.was[k]) changed = true;
      if (Math.abs(v - s.from[k]) >= 1) { to[k] = Math.max(8, Math.min(4000, Math.round(v))); keep = true; }
    });
    if (!changed) return undefined;
    return keep ? { from: s.from, to: to } : s.had ? null : undefined;
  }
  function resize(el, ask) {
    var set = sizeSet(el, ask);
    if (set !== undefined) change(el, { size: set });
  }
  function placeText(el) { var p = deps.parts.placeOf(el); return p ? p.words : "somewhere else"; }
  function rects(board) {
    var out = [];
    (function walk(el) { deps.parts.down(el).forEach(function (c) { out.push([c, c.getBoundingClientRect()]); walk(c); }); })(board);
    return out;
  }
  function slide(was) {
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    var moved = [];
    was.forEach(function (it) {
      var el = it[0], b = el.getBoundingClientRect(), dx = it[1].left - b.left, dy = it[1].top - b.top;
      if (!el.isConnected || !el.animate || Math.abs(dx) + Math.abs(dy) <= 1 || moved.some(function (m) { return m.contains(el); })) return;
      moved.push(el);
      window.setTimeout(guard(draw), 220); // the overlay goes where the element lands
      var k = deps.ink.zoomOf(el.closest("[data-manta-board]"));
      el.animate([{ translate: dx / k + "px " + dy / k + "px" }, { translate: "0 0" }], { duration: 160, easing: "ease-out" });
    });
  }
  function samePlace(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  function move(el, slot) {
    if (!slot || deps.parts.same(el, slot)) return;
    var s = subject(el);
    if (!s) return;
    var had = editsOf(el).place;
    var from = had ? had.from : (deps.parts.placeOf(el) || {}).slot;
    var into = deps.locate.ref(slot.p);
    var before = slot.b ? deps.locate.ref(slot.b) : null;
    if (!from || !into || (slot.b && !before)) return void status("Can’t edit this part. Leave a comment.");
    var next = 0;
    effectiveList().forEach(function (c) { if (c.edits && c.edits.place) next = Math.max(next, c.edits.place.seq + 1); });
    var place = { from: from, to: { in: into, before: before }, order: [], at: 0, words: "", seq: next, stuck: false };
    var board = el.closest("[data-manta-board]");
    var was = isBoard(el) ? [] : rects(board);
    var a = el.getBoundingClientRect();
    // shown first, so that the place can be read back in words
    live = { key: s.key || "~live", target: s.target, set: { place: place } };
    apply();
    var now = deps.parts.placeOf(el);
    var b = el.getBoundingClientRect();
    live = null;
    var set = null;
    if (now && !samePlace(now.slot, from)) {
      set = { from: from, to: place.to, order: now.order, at: now.at, words: now.words, seq: next, stuck: Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 };
    }
    change(el, { place: set }, s);
    slide(was);
    var thin = el.offsetWidth < 8 ? "width" : el.offsetHeight < 4 ? "height" : "";
    status("Moved. " + nameOf(el) + " is now " + placeText(el) + ". " + (thin ? "The layout gives it no " + thin + " there, so it can’t be seen: resize it, or move it again."
      : set && set.stuck ? "The layout decides the place here, so nothing moved on screen. Send still asks for it." : "The rest of the layout followed."));
  }
  function setText(el, value, from, was, known) {
    var v = words(value);
    if (!v || v === words(was)) return;
    if (v.length > 1000) status("Only the first 1,000 characters were kept.");
    change(el, { text: v === words(from) ? null : { from: words(from).slice(0, 1000), to: v.slice(0, 1000) } }, known);
  }
  function remove() {
    if (!sel) return;
    if (sel.draw) {
      var d = drawingOf(sel.draw);
      // (the app has no key for it yet)
      if (!d || d.key.charAt(0) === "~") return;
      sel = null;
      say({ drop: { key: d.key } });
      var p = { seq: seq, key: d.key, drop: true };
      pending.push(p);
      p.timer = window.setTimeout(guard(function () {
        pending = pending.filter(function (o) { return o !== p; });
        apply();
      }), 1000);
      apply();
      return status("Removed. Undo brings it back.");
    }
    var el = sel.el;
    if (!change(el, { gone: true })) return;
    select(null);
    status("Deleted. " + nameOf(el) + " is out of your preview. Undo brings it back; Send asks the agent to remove it.");
  }
  function mark(board, kind, pts) {
    var target = deps.locate.describe(board);
    if (!target) return void status("Can’t edit this part. Leave a comment.");
    var shape = { kind: kind, pts: pts, dx: 0, dy: 0, about: deps.ink.about(kind, pts, 0, 0, board) };
    selectNewDraw = changes.map(function (c) { return c.key; });
    send("mark", { target: target, value: shape }, { key: null, target: target, draw: shape });
    say({ tool: { ask: "move" } }); // one mark, then Move comes back
  }
  function moveDrawing(c, dx, dy) {
    var board = boardNamed(c.target.board);
    if (!board) return;
    var shape = { kind: c.draw.kind, pts: c.draw.pts, dx: dx, dy: dy, about: deps.ink.about(c.draw.kind, c.draw.pts, dx, dy, board) };
    send("edit", { key: c.key, target: c.target, value: { draw: shape } }, { key: c.key, target: c.target, set: { draw: shape } });
    status("Moved. It is now " + shape.about + ".");
  }
  /** A comment: on an element, a drawing, or (`el` null) the whole mockup. The bubble is the app's. */
  function comment(el, x, y, drawing) {
    var note = { target: null, x: Math.round(x), y: Math.round(y) };
    if (drawing) { note.key = drawing.key; note.target = drawing.target; }
    else if (el) {
      var s = subject(el);
      if (!s) return;
      if (s.key && s.key.charAt(0) !== "~") note.key = s.key;
      note.target = s.target;
    }
    say({ note: note });
  }
  function commentSelected() {
    if (sel.draw) {
      var d = drawingOf(sel.draw);
      var p = ui.ink.querySelector('[data-key="' + window.CSS.escape(sel.draw) + '"]');
      var q = p ? p.getBoundingClientRect() : { right: 0, top: 0 };
      if (d && d.key.charAt(0) !== "~") comment(null, q.right, q.top, d);
      return;
    }
    var r = sel.el.getBoundingClientRect();
    comment(sel.el, r.right, r.top);
  }

  // ---- text, edited in place on the element itself
  function startEdit(el) {
    if (!textOnly(el)) return status(nameOf(el) + " is more than one piece of text. Go one level in, or leave a comment.");
    var s = subject(el);
    if (!s) return;
    if (effective() === "move") select(el);
    var had = editsOf(el).text;
    deps.layer.pause();
    var nodes = Array.prototype.slice.call(el.childNodes);
    edit = { el: el, s: s, was: el.textContent, from: had ? had.from : el.textContent, nodes: nodes, data: nodes.map(function (n) { return n.data; }), attr: el.getAttribute("contenteditable"), styled: el.hasAttribute("style") };
    el.setAttribute("contenteditable", "plaintext-only");
    if (el.contentEditable !== "plaintext-only") el.contentEditable = "true";
    hovered = null;
    draw();
    el.focus({ preventScroll: true });
    var range = document.createRange();
    range.selectNodeContents(el);
    var s2 = window.getSelection();
    s2.removeAllRanges();
    s2.addRange(range);
    // a page that draws the element again while it is typed in: the words are kept
    if (window.MutationObserver) {
      edit.watch = new window.MutationObserver(guard(function () { if (edit && !edit.el.isConnected) endEdit(true); }));
      edit.watch.observe(document.documentElement, { childList: true, subtree: true });
    }
  }
  /** `away`: the focus has gone to the app, so it is not taken back. */
  function endEdit(keep, away) {
    var e = edit;
    if (!e) return;
    edit = null;
    if (e.watch) e.watch.disconnect();
    var typed = e.el.textContent; // read before anything takes the previews back
    if (e.attr === null) e.el.removeAttribute("contenteditable");
    else e.el.setAttribute("contenteditable", e.attr);
    // typing can leave an empty `style` on the element (Chromium, seen by touch): the page gets back what it had
    if (!e.styled && e.el.getAttribute("style") === "") e.el.removeAttribute("style");
    var s = window.getSelection();
    if (s) s.removeAllRanges();
    // the element's own text nodes, as they were: the layer takes its writes back from them
    e.el.textContent = "";
    e.nodes.forEach(function (n, i) { n.data = e.data[i]; e.el.appendChild(n); });
    deps.layer.resume();
    if (keep) setText(e.el, typed, e.from, e.was, e.s);
    apply();
    if (ui && !away) ui.surface.focus({ preventScroll: true });
  }

  // ---- selection
  function select(el) {
    sel = el ? { el: el } : null;
    hovered = null;
    if (el) announce(nameOf(el) + " selected, " + el.offsetWidth + " by " + el.offsetHeight);
    draw();
  }
  function goIn(x, y) {
    if (!sel || !sel.el) return;
    var el = sel.el;
    var deepest = deps.parts.pick(x, y, true);
    if (!deepest) return;
    var chain = [];
    for (var n = deepest; n; n = deps.parts.up(n)) chain.unshift(n);
    var i = chain.indexOf(el);
    if (i >= 0 && i < chain.length - 1) return select(chain[i + 1]);
    if (i === chain.length - 1) startEdit(el);
  }
  function drawingAt(x, y) {
    if (!shadow.elementsFromPoint) return null;
    var list = shadow.elementsFromPoint(x, y);
    for (var i = 0; i < list.length; i++) {
      var g = list[i].closest && list[i].closest("[data-key]");
      if (g && ui.ink.contains(g)) return drawingOf(g.getAttribute("data-key"));
    }
    return null;
  }
  /** A click (or a tap) on the glass. */
  function act(x, y, deep) {
    var t = effective();
    var d = drawingAt(x, y);
    if (t === "text") {
      var deepest = deps.parts.pick(x, y, true);
      if (deepest) startEdit(deepest);
    } else if (t === "comment") {
      if (d) return comment(null, x, y, d);
      comment(deps.parts.pick(x, y, true), x, y);
    } else if (t === "move") {
      if (d) { sel = { draw: d.key }; return draw(); }
      var el = deps.parts.pick(x, y, deep, sel && sel.el);
      if (!el) return select(null);
      if (sel && el === sel.el) {
        if (lastPointer === "touch") goIn(x, y);
        return;
      }
      select(el);
    }
  }
  function actName(board, x, y) {
    var t = effective();
    if (t === "move") {
      ui.surface.focus({ preventScroll: true }); // the press was on the name: the keys (Esc, arrows, Delete) are the canvas's
      select(board);
    } else if (t === "comment") comment(board, x, y);
  }

  // ---- our own pieces
  function css() {
    return ":host{--a:#1764D8;--on:#fff;--card:#fff;--tx:#1b2433;--line:#ccd2dc;--warn:#9a5200;--ink:#B4136F}:host([data-dark]){--a:#7DB0FF;--on:#0d1118;--card:#202530;--tx:#e8ecf4;--line:#404857;--warn:#ffb457;--ink:#FF7AC3}" +
      "*{box-sizing:border-box;margin:0;padding:0;font-family:system-ui,sans-serif}[hidden]{display:none!important}" +
      ".surface{position:fixed;left:0;top:0;width:0;height:0;outline:none}" +
      ".glass{position:fixed;pointer-events:auto;touch-action:pan-y pinch-zoom}[data-tool=hand] .glass{cursor:grab;touch-action:none}[data-tool=text] .glass{cursor:text}[data-tool=comment] .glass{cursor:copy}" +
      "[data-tool=pen] .glass,[data-tool=arrow] .glass,[data-tool=box] .glass{cursor:crosshair;touch-action:none}.surface:not([data-pointer]):focus-visible .glass{outline:2px solid var(--a);outline-offset:-2px}" +
      ".ink{position:fixed;left:0;top:0;width:100vw;height:100vh;overflow:hidden;pointer-events:none}.ink g{color:var(--ink)}.ink path{fill:none}.ink .line{stroke:currentColor;stroke-width:2.5;vector-effect:non-scaling-stroke;stroke-linecap:round;stroke-linejoin:round}" +
      ".ink .fillink{fill:currentColor}.ink .hit{stroke:transparent;stroke-width:14;vector-effect:non-scaling-stroke}.ink [data-key]{pointer-events:visiblePainted}.ink .on{filter:drop-shadow(0 0 3px var(--a))}" +
      ".hov,.sel{position:fixed;pointer-events:none;border:1.5px solid var(--a)}[data-tool=move] .sel{pointer-events:auto;touch-action:none;cursor:grab}.drop{position:fixed;pointer-events:none;border-radius:2px;background:var(--a);box-shadow:0 0 0 2px var(--card)}" +
      ".sname{position:fixed;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:1.2;color:var(--on);background:var(--a);padding:2px 4px;border-radius:3px;pointer-events:none}" +
      ".ssize{position:fixed;translate:-50% 0;padding:3px 5px;border-radius:3px;background:var(--a);color:var(--on);font-size:11px;line-height:1;white-space:nowrap;pointer-events:none}.ssize.warn{background:var(--warn)}" +
      ".h{position:fixed;touch-action:none;pointer-events:auto}.c{width:8px;height:8px;margin:-4px 0 0 -4px;background:var(--card);border:1.5px solid var(--a)}.c::after{content:'';position:absolute;inset:var(--t,-9.5px) var(--r,-9.5px) var(--b,-9.5px) var(--l,-9.5px)}" +
      "[data-h=nw],[data-h=se]{cursor:nwse-resize}[data-h=ne],[data-h=sw]{cursor:nesw-resize}[data-h=n],[data-h=s]{cursor:ns-resize}[data-h=e],[data-h=w]{cursor:ew-resize}" +
      ".dock{position:fixed;display:flex;flex-direction:column;align-items:center;gap:6px;width:max-content;max-width:calc(100vw - 16px)}" +
      ".tb{display:flex;align-items:center;gap:2px;padding:4px;pointer-events:auto;border:1px solid var(--line);border-radius:12px;background:var(--card);box-shadow:0 6px 20px rgba(13,17,24,.16)}" +
      "button{position:relative;display:grid;place-items:center;min-width:36px;min-height:36px;border:0;border-radius:8px;background:none;color:var(--tx);cursor:pointer}" +
      "button[aria-pressed=true]{background:var(--a);color:var(--on)}button[aria-disabled=true]{opacity:.4}button:focus-visible{outline:2px solid var(--a);outline-offset:2px}" +
      "button svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}" +
      ".sep{width:0;height:20px;margin:0 4px;border-left:1px solid var(--line)}" +
      "button::after{content:attr(data-tip);position:absolute;left:50%;bottom:calc(100% + 10px);translate:-50% 0;padding:5px 8px;border-radius:6px;background:var(--tx);color:var(--card);font-size:12px;line-height:1;white-space:nowrap;pointer-events:none;opacity:0}" +
      "@media (hover:hover){button:hover::after{opacity:1}}button:focus-visible::after{opacity:1}@media (pointer:coarse){button{min-width:44px;min-height:44px}.c::after{inset:var(--t,-19.5px) var(--r,-19.5px) var(--b,-19.5px) var(--l,-19.5px)}}" +
      ".status{max-width:min(560px,calc(100vw - 32px));padding:7px 12px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--tx);font-size:13px;line-height:1.35;pointer-events:auto}.status:empty{display:none}" +
      ".vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}";
  }
  function el(tag, cls, into) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (into) into.appendChild(n);
    return n;
  }
  function build() {
    host = document.createElement("div");
    host.setAttribute("data-manta-tools", "");
    host.setAttribute("popover", "manual");
    host.style.cssText = "all:initial;position:fixed;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;z-index:2147483645";
    shadow = host.attachShadow({ mode: "closed" });
    el("style", "", shadow).textContent = css();
    ui = {};
    ui.root = el("div", "", shadow);
    ui.surface = el("div", "surface", ui.root);
    ui.surface.setAttribute("role", "application");
    ui.surface.setAttribute("aria-label", "Mockup canvas");
    ui.ink = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    ui.ink.setAttribute("class", "ink");
    ui.ink.setAttribute("aria-hidden", "true");
    ui.root.appendChild(ui.ink);
    ui.hov = el("div", "hov", ui.root);
    ui.drop = el("div", "drop", ui.root);
    ui.sel = el("div", "sel", ui.root);
    ui.sname = el("span", "sname", ui.root);
    ui.ssize = el("span", "ssize", ui.root);
    ui.handles = ["n", "s", "e", "w", "nw", "ne", "sw", "se"].map(function (d) {
      var h = el("i", "h" + (d.length === 2 ? " c" : ""), ui.root);
      h.setAttribute("data-h", d);
      return h;
    });
    ui.dock = el("div", "dock", ui.root);
    ui.status = el("p", "status", ui.dock);
    ui.status.setAttribute("role", "status");
    ui.kinds = el("div", "tb", ui.dock);
    ui.bar = el("div", "tb", ui.dock);
    [[ui.kinds, "Draw"], [ui.bar, "Tools"]].forEach(function (b) {
      b[0].setAttribute("role", "toolbar");
      b[0].setAttribute("aria-label", b[1]);
      b[0].setAttribute("focusgroup", "toolbar wrap");
    });
    ui.sr = el("p", "vh", ui.root);
    ui.sr.setAttribute("role", "status");
    shownAs = "";
    document.documentElement.appendChild(host);
    raise();
  }
  /** Our pieces above the page and Full size; the boards' names and the numbered pins above ours. */
  function raise() {
    if (!host || !host.showPopover) return;
    if (host.matches(":popover-open")) host.hidePopover();
    host.showPopover();
    if (canvas.raiseNames) canvas.raiseNames();
    deps.pins.raise(true);
  }
  function status(text) {
    if (!ui) return;
    ui.status.textContent = text;
    window.clearTimeout(statusTimer);
    statusTimer = window.setTimeout(function () { if (ui) ui.status.textContent = ""; }, 8000);
    place();
  }
  function announce(text) { if (ui) ui.sr.textContent = text; }
  function button(into, name, key) {
    var b = el("button", "", into);
    b.type = "button";
    b.setAttribute("data-tool", name);
    b.setAttribute("aria-label", NAMES[name]);
    var letter = mockup() && !phone() ? Object.keys(KEY).filter(function (k) { return KEY[k] === name; })[0] : null;
    if (letter) b.setAttribute("aria-keyshortcuts", letter.toUpperCase());
    b.setAttribute("data-tip", NAMES[name] + (letter ? " · " + letter.toUpperCase() + (name === "hand" ? " or hold Space" : "") : ""));
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    var p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", ICONS[name]);
    svg.appendChild(p);
    b.appendChild(svg);
  }
  function toolbar() {
    var t = effective();
    var i = info();
    var names = !mockup() ? ["use", "comment"] : phone() ? ["use", "|", "move", "text", "comment"]
      : ["use", "|", "move"].concat(i.valid && !i.narrow ? ["hand"] : [], ["text", "comment", "|", "draw"]);
    if (names.join() !== shownAs) {
      shownAs = names.join();
      var had = shadow.activeElement && shadow.activeElement.getAttribute("data-tool");
      ui.bar.textContent = ui.kinds.textContent = "";
      names.forEach(function (n) {
        if (n !== "|") return button(ui.bar, n);
        var sep = el("span", "sep", ui.bar);
        sep.setAttribute("role", "separator");
        sep.setAttribute("aria-orientation", "vertical");
      });
      KINDS.forEach(function (n) { button(ui.kinds, n); });
      if (had) { var again = shadow.querySelector('[data-tool="' + had + '"]'); if (again) again.focus(); }
    }
    var drawing = KINDS.indexOf(t) >= 0;
    // a page with no board: the app maps Use and Comment onto the pins, so the pressed one is what it says
    var pressed = mockup() ? t : app.tool === "comment" ? "comment" : "use";
    Array.prototype.forEach.call(shadow.querySelectorAll("button[data-tool]"), function (b) {
      var n = b.getAttribute("data-tool");
      b.setAttribute("aria-pressed", String(n === pressed || (n === "draw" && drawing)));
      if (allowed(n === "draw" ? "pen" : n)) b.removeAttribute("aria-disabled");
      else b.setAttribute("aria-disabled", "true");
    });
    ui.kinds.hidden = !drawing || phone();
    if (!("focusGroup" in window.HTMLElement.prototype)) {
      [ui.bar, ui.kinds].forEach(function (bar) {
        var all = Array.prototype.slice.call(bar.querySelectorAll("button"));
        // one tab stop: the pressed tool, until the arrows move it
        if (bar.contains(shadow.activeElement)) return;
        var cur = all.filter(function (b) { return b.getAttribute("aria-pressed") === "true"; })[0] || all[0];
        all.forEach(function (b) { b.tabIndex = b === cur ? 0 : -1; });
      });
    }
  }
  /** A phone has no Hand and no Draw; a page whose boards can't be panned has no Hand. */
  function offered(t) {
    var i = info();
    if (t === "hand") return !phone() && i.valid && !i.narrow;
    return !phone() || KINDS.indexOf(t) < 0;
  }
  function ask(t) {
    if (t === "draw") t = lastKind;
    if (!mockup() && t !== "use" && t !== "comment") return;
    if (mockup() && !offered(t)) return;
    if (!allowed(t)) return status(why());
    say({ tool: { ask: t } });
  }

  // ---- drawing the overlay where things are now
  function box(node, r) {
    node.hidden = !r;
    if (r) node.style.cssText = "left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px";
  }
  function at(node, x, y) { node.style.cssText = "left:" + x + "px;top:" + y + "px"; }
  function shown(node) { return !!node && node.isConnected && node.getClientRects().length > 0; }
  /** Where the glass lies: the canvas, or each board when there is no canvas to cover. Cut to the window above the app's foot. */
  function areas() {
    var i = info();
    var list = i.valid && !i.narrow ? [i.cv] : boards();
    var foot = app.foot || 0;
    return list.map(function (n) {
      var r = n.getBoundingClientRect();
      var top = Math.max(0, r.top), left = Math.max(0, r.left);
      var w = Math.min(window.innerWidth, r.right) - left, h = Math.min(window.innerHeight - foot, r.bottom) - top;
      return { left: left, top: top, width: Math.max(0, w), height: Math.max(0, h) };
    });
  }
  function glass(t) {
    var list = t === "use" || edit ? [] : areas();
    var had = ui.surface.children;
    while (had.length > list.length) ui.surface.removeChild(ui.surface.lastChild);
    while (had.length < list.length) el("div", "glass", ui.surface);
    list.forEach(function (r, k) { box(had[k], r); });
    if (mockup() && t !== "use") ui.surface.tabIndex = 0;
    else ui.surface.removeAttribute("tabindex");
  }
  function ink(t) {
    ui.ink.textContent = "";
    var i = info();
    var clip = i.valid && !i.narrow ? i.cv.getBoundingClientRect() : null;
    ui.ink.style.clipPath = clip ? "inset(" + Math.max(0, clip.top) + "px " + Math.max(0, window.innerWidth - clip.right) + "px " + Math.max(0, window.innerHeight - clip.bottom) + "px " + Math.max(0, clip.left) + "px)" : "none";
    var screen = deps.locate.screen();
    var list = effectiveList().filter(function (c) { return c.draw && c.target; });
    if (gesture && gesture.kind === "draw") list.push({ key: "", target: { board: gesture.name, screen: screen }, draw: { kind: gesture.tool, pts: gesture.pts, dx: 0, dy: 0 } });
    list.forEach(function (c) {
      var board = boardNamed(c.target.board);
      var other = c.target.screen && Object.keys(c.target.screen).some(function (k) { return screen && screen[k] !== undefined && screen[k] !== c.target.screen[k]; });
      if (!board || other || c.draw.pts.length < 2) return;
      var r = board.getBoundingClientRect(), k = deps.ink.zoomOf(board);
      var d = gesture && gesture.kind === "drawing" && gesture.key === c.key && gesture.started ? gesture : c.draw;
      var g = deps.ink.shape(c.draw.kind, c.draw.pts);
      g.setAttribute("transform", "translate(" + r.left + " " + r.top + ") scale(" + k + ") translate(" + d.dx + " " + d.dy + ")");
      // only Move and Comment can point at a drawing
      if (c.key && (t === "move" || t === "comment")) g.setAttribute("data-key", c.key);
      if (sel && sel.draw === c.key) g.setAttribute("class", "on");
      ui.ink.appendChild(g);
    });
  }
  function selection(t) {
    if (sel && sel.el && !shown(sel.el)) sel = null;
    var node = sel && sel.el;
    var on2 = !!node && t === "move";
    var r = on2 ? node.getBoundingClientRect() : null;
    box(ui.sel, r);
    ui.sname.hidden = ui.ssize.hidden = !on2 || !!(gesture && gesture.kind === "move" && gesture.started);
    var handles = on2 && !edit && !(gesture && gesture.kind === "move" && gesture.started);
    ui.handles.forEach(function (h) { h.hidden = !handles; });
    if (edit) ui.sel.style.pointerEvents = "none";
    if (!on2 || edit) ui.ssize.hidden = true;
    if (!on2) return;
    var name = nameOf(node);
    ui.sname.textContent = name;
    at(ui.sname, r.left, r.top - 19);
    var size = editsOf(node).size;
    var now = { w: node.offsetWidth, h: node.offsetHeight };
    var off2 = size ? AXES.filter(function (a) { return size.to[a[0]] != null && Math.abs(now[a[0]] - size.to[a[0]]) > 1; }) : [];
    ui.ssize.textContent = now.w + " × " + now.h + (off2.length ? " · asked " + off2.map(function (a) { return size.to[a[0]] + " " + a[2]; }).join(", ") : "");
    at(ui.ssize, r.left + r.width / 2, r.bottom + 6);
    ui.ssize.classList.toggle("warn", off2.length > 0);
    // an edge is grabbed from just outside, and a corner's target moves out on a small element, so it can still be dragged by its middle
    var coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
    var out = coarse ? 18 : 7, half = coarse ? 22 : 12; // half a corner's target; 2.5 is half of its square inside the border
    ui.handles.forEach(function (h) {
      var d = h.getAttribute("data-h");
      var css2;
      if (d.length === 2) {
        var inx = Math.min(half, r.width / 4), iny = Math.min(half, r.height / 4);
        var side = function (name, reach) { return ";--" + name + ":" + (2.5 - reach) + "px"; };
        css2 = "left:" + (r.left + (d.charAt(1) === "e" ? r.width : 0)) + "px;top:" + (r.top + (d.charAt(0) === "s" ? r.height : 0)) + "px" +
          side("l", d.charAt(1) === "e" ? inx : 2 * half - inx) + side("r", d.charAt(1) === "e" ? 2 * half - inx : inx) + side("t", d.charAt(0) === "s" ? iny : 2 * half - iny) + side("b", d.charAt(0) === "s" ? 2 * half - iny : iny);
      }
      else if (d === "n" || d === "s") { var inn = r.height < 24 ? 0 : 3; css2 = "left:" + (r.left + 8) + "px;width:" + Math.max(0, r.width - 16) + "px;top:" + (d === "s" ? r.bottom - inn : r.top - out) + "px;height:" + (out + inn) + "px"; }
      else { var inn2 = r.width < 24 ? 0 : 3; css2 = "top:" + (r.top + 8) + "px;height:" + Math.max(0, r.height - 16) + "px;left:" + (d === "e" ? r.right - inn2 : r.left - out) + "px;width:" + (out + inn2) + "px"; }
      h.style.cssText = css2;
    });
  }
  function dock() {
    var i = info();
    var foot = app.foot || 0;
    var r = i.valid && !i.narrow ? i.cv.getBoundingClientRect() : { left: 0, right: window.innerWidth, bottom: window.innerHeight };
    var w = ui.dock.offsetWidth, h = ui.dock.offsetHeight;
    var low = window.innerHeight - foot - 8 - h;
    var top = Math.max(8, Math.min(low, Math.min(r.bottom, window.innerHeight - foot) - 14 - h));
    var left = Math.max(8, Math.min(window.innerWidth - w - 8, (r.left + r.right - w) / 2));
    ui.dock.style.cssText = "left:" + left + "px;top:" + top + "px";
  }
  function place() {
    if (!ui || !on()) return;
    var t = effective();
    if (t !== "move") sel = null;
    ui.root.setAttribute("data-tool", t);
    toolbar();
    glass(t);
    ink(t);
    selection(t);
    var outlined = gesture && gesture.kind === "move" && gesture.started ? gesture.into : hovered;
    box(ui.hov, outlined && shown(outlined) && !edit ? outlined.getBoundingClientRect() : null);
    if (!(gesture && gesture.kind === "move" && gesture.started)) ui.drop.hidden = true;
    dock();
  }
  function draw() {
    if (queued || !ui) return;
    queued = true;
    (window.requestAnimationFrame || window.setTimeout)(guard(function () { queued = false; place(); }));
    place();
  }

  // ---- input
  function path(e) { return typeof e.composedPath === "function" ? e.composedPath() : [e.target]; }
  function mine(e) { return !!host && path(e).indexOf(host) >= 0; }
  /** What of ours an event is on. The shadow root is closed, so it is asked. */
  function targetOf(e) {
    // (a touch event and its kind have no place of their own: the pointer events beside them do)
    if (typeof e.clientX !== "number" || (e.type === "click" && e.detail === 0)) return shadow.activeElement;
    return (shadow.elementFromPoint && shadow.elementFromPoint(e.clientX, e.clientY)) || shadow.activeElement;
  }
  function stopIt(e) { e.stopImmediatePropagation(); }
  function onCanvas(e) {
    var i = info();
    return path(e).some(function (n) { return n === i.cv || (n.nodeType === 1 && n.hasAttribute("data-manta-board")); });
  }
  function within(r, x, y) { return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; }

  /** Give an element its `style` attribute back. (Read first: the browser brings it up to date only then, and removing it unread leaves `style=""`.) */
  function restyle(el, value) {
    el.getAttribute("style");
    if (value === null) el.removeAttribute("style");
    else el.setAttribute("style", value);
  }
  function cancel() {
    var g = gesture;
    gesture = null;
    if (!g) return;
    live = null;
    if (g.kind === "move" && g.started) {
      restyle(g.el, g.style);
      deps.layer.resume();
    }
    apply();
    draw();
  }
  function down(e, node) {
    lastPointer = e.pointerType || "mouse";
    if (gesture) return cancel(); // a second finger: that is a pinch
    if (node && node.closest(".dock")) return;
    var t = effective();
    if (t === "use" || e.button !== 0) return;
    e.preventDefault();
    ui.surface.setAttribute("data-pointer", ""); // no ring round the canvas for a press; a key brings it back
    ui.surface.focus({ preventScroll: true });
    var g = { id: e.pointerId, x: e.clientX, y: e.clientY, started: false };
    var handle = node && node.getAttribute("data-h");
    var d = t === "move" && !handle ? drawingAt(e.clientX, e.clientY) : null;
    if (KINDS.indexOf(t) >= 0) {
      var board = boards().filter(function (b) { return within(b.getBoundingClientRect(), e.clientX, e.clientY); })[0];
      if (!board) return status("Start the mark on a board.");
      lastKind = t;
      g.kind = "draw"; g.tool = t; g.board = board; g.name = board.getAttribute("data-manta-board").trim().slice(0, 60); g.pts = [deps.ink.pointOn(board, e)];
    } else if (handle && sel && sel.el) {
      var dir = handle;
      g.kind = "resize"; g.el = sel.el; g.base = sizeOf(sel.el); g.subject = subject(sel.el);
      if (!g.subject) return;
      g.sx = dir.indexOf("e") >= 0 ? 1 : dir.indexOf("w") >= 0 ? -1 : 0;
      g.sy = dir.indexOf("s") >= 0 ? 1 : dir.indexOf("n") >= 0 ? -1 : 0;
    } else if (d) {
      g.kind = "drawing"; g.key = d.key; g.draw = d;
      if (d.key.charAt(0) === "~") return;
    } else if (t === "move" && sel && sel.el && node === ui.sel && movable(sel.el)) {
      g.kind = "move"; g.el = sel.el;
    } else return;
    gesture = g;
    // (on a piece that is never redrawn)
    try { ui.surface.setPointerCapture(e.pointerId); } catch (x) {} // (a pointer already gone: its events are still followed)
    draw();
  }
  function dragged(e) {
    var g = gesture;
    var dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (g.kind === "draw") {
      deps.ink.add(g.tool, g.pts, deps.ink.pointOn(g.board, e));
      return draw();
    }
    if (!g.started) {
      if (Math.hypot(dx, dy) < 4) return;
      g.started = true;
      if (g.kind === "move") {
        deps.layer.pause();
        g.style = g.el.getAttribute("style");
        g.el.style.setProperty("opacity", "0.6", "important");
        hovered = null;
      }
    }
    if (g.kind === "resize") {
      var k = deps.ink.zoomOf(g.el.closest("[data-manta-board]"));
      var set = sizeSet(g.el, { w: g.sx ? g.base.was.w + g.sx * dx / k : null, h: g.sy ? g.base.was.h + g.sy * dy / k : null }, g.base);
      g.set = set;
      live = set === undefined ? null : { key: g.subject.key || "~live", target: g.subject.target, set: { size: set } };
      apply();
    } else if (g.kind === "drawing") {
      var z = deps.ink.zoomOf(boardNamed(g.draw.target.board));
      g.dx = Math.round(g.draw.draw.dx + dx / z);
      g.dy = Math.round(g.draw.draw.dy + dy / z);
      sel = { draw: g.key };
      draw();
    } else {
      var zoom = deps.ink.zoomOf(g.el.closest("[data-manta-board]"));
      g.el.style.setProperty("translate", dx / zoom + "px " + dy / zoom + "px", "important");
      var s = (g.slot = deps.parts.slotAt(e.clientX, e.clientY, g.el));
      var seen = s && !deps.parts.same(g.el, s);
      g.into = seen && s.p.closest("[data-manta-board]") ? s.p : null; // outlined while it is dragged over
      draw();
      ui.drop.hidden = !seen;
      if (!seen) return;
      var p = s.p.getBoundingClientRect(), a = s.prev && s.prev.getBoundingClientRect(), b = s.next && s.next.getBoundingClientRect();
      if (s.ax === "y") {
        var y = a && b ? (a.bottom + b.top) / 2 : a ? Math.min(a.bottom + 4 * zoom, p.bottom - 2) : b ? Math.max(b.top - 4 * zoom, p.top + 2) : p.top + p.height / 2;
        ui.drop.style.cssText = "left:" + (p.left + 4) + "px;top:" + (y - 1) + "px;width:" + Math.max(0, p.width - 8) + "px;height:2px";
      } else {
        var x = a && b ? (a.right + b.left) / 2 : a ? Math.min(a.right + 4 * zoom, p.right - 2) : b ? Math.max(b.left - 4 * zoom, p.left + 2) : p.left + p.width / 2;
        ui.drop.style.cssText = "left:" + (x - 1) + "px;top:" + (p.top + 4) + "px;width:2px;height:" + Math.max(0, p.height - 8) + "px";
      }
    }
  }
  function release(e) {
    var g = gesture;
    if (!g || e.pointerId !== g.id) return;
    if (e.type === "pointercancel") return cancel();
    gesture = null;
    if (g.kind === "draw") {
      swallow = true;
      var b = g.pts.length > 1 ? deps.ink.boxOf(g.pts) : { w: 0, h: 0 };
      if (Math.max(b.w, b.h) < 8) status("That was too small to see. Drag on a board to draw.");
      else mark(g.board, g.tool, g.pts);
    } else if (g.started) {
      swallow = true;
      if (g.kind === "resize") {
        live = null;
        if (g.set !== undefined) change(g.el, { size: g.set }, g.subject);
        else apply();
      } else if (g.kind === "drawing") moveDrawing(g.draw, g.dx, g.dy);
      else {
        restyle(g.el, g.style);
        deps.layer.resume();
        apply();
        move(g.el, g.slot);
      }
    }
    // the click of this press comes right after this event
    if (swallow) window.setTimeout(function () { swallow = false; }, 0);
    draw();
  }
  function hover(e) {
    var t = effective();
    var node = null;
    if (e.pointerType === "mouse" && !edit && targetOf(e) && targetOf(e).className === "glass") {
      if (t === "move") node = drawingAt(e.clientX, e.clientY) ? null : deps.parts.pick(e.clientX, e.clientY, e.ctrlKey || e.metaKey, sel && sel.el);
      else if (t === "comment") node = deps.parts.pick(e.clientX, e.clientY, true);
      else if (t === "text") {
        node = deps.parts.pick(e.clientX, e.clientY, true);
        if (node && !textOnly(node)) node = null;
      }
      if (sel && node === sel.el) node = null;
    }
    if (node === hovered) return;
    hovered = node;
    draw();
  }

  /** An event on the element being typed in: the page's handlers never see it, typing goes on. */
  function typing(e) {
    stopIt(e);
    if (e.type === "click" || e.type === "auxclick") e.preventDefault();
    if (e.type !== "keydown") return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" || e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      endEdit(true);
    } else if (e.key === " " && edit.el.closest("button,summary")) {
      e.preventDefault(); // a space would press the button
      document.execCommand("insertText", false, " ");
    }
  }

  function keys(e, node) {
    var mod = e.ctrlKey || e.metaKey;
    var key = e.key;
    var low = key.length === 1 ? key.toLowerCase() : key;
    var surface = node === ui.surface;
    ui.surface.removeAttribute("data-pointer");
    var bar = node && node.closest && node.closest(".tb");
    if (mod && !e.altKey && (low === "z" || low === "y") && on() && mockup()) {
      e.preventDefault();
      return say({ step: low === "y" || e.shiftKey ? "redo" : "undo" });
    }
    if (bar) {
      var all = Array.prototype.slice.call(bar.querySelectorAll("button"));
      var i = all.indexOf(node);
      var to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: all.length - 1 }[key];
      if (to !== undefined && i >= 0 && !("focusGroup" in window.HTMLElement.prototype)) {
        e.preventDefault();
        var next = all[(to + all.length) % all.length];
        all.forEach(function (b) { b.tabIndex = b === next ? 0 : -1; });
        return next.focus();
      }
      if (key === "Enter" || key === " ") return;
    }
    var t = effective();
    if (key === "Escape") return void escape(e);
    var arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
    var picked = t === "move" && sel && sel.el;
    if (mod || e.altKey) {
      if (mod && arrow && surface && picked) {
        e.preventDefault();
        var s = sizeOf(picked).was, d = e.shiftKey ? 10 : 1;
        resize(picked, { w: arrow[0] ? s.w + arrow[0] * d : null, h: arrow[1] ? s.h + arrow[1] * d : null });
      }
      return;
    }
    if (e.isComposing) return;
    if (low === "c" && !e.shiftKey && surface && t === "move" && sel) { e.preventDefault(); return commentSelected(); }
    if (!e.shiftKey && Object.prototype.hasOwnProperty.call(KEY, low)) { e.preventDefault(); return ask(KEY[low]); }
    if (!surface || t !== "move") return;
    if (key === "Enter") {
      e.preventDefault();
      if (sel && sel.draw) return commentSelected();
      if (e.shiftKey) { var up = picked && deps.parts.up(picked); if (up) select(up); return; }
      if (!picked) { var first = boards()[0]; if (first) select(first); return; }
      var inner = deps.parts.down(picked)[0];
      return inner ? select(inner) : startEdit(picked);
    }
    if (key === "Tab" && picked) {
      var sibs = deps.parts.siblings(picked);
      var n = sibs[(sibs.indexOf(picked) + (e.shiftKey ? -1 : 1) + sibs.length) % sibs.length];
      if (n && n !== picked) { e.preventDefault(); select(n); }
      return;
    }
    if ((key === "Delete" || key === "Backspace") && sel) { e.preventDefault(); return remove(); }
    if (arrow && picked) {
      e.preventDefault();
      if (movable(picked)) move(picked, deps.parts.step(picked, arrow[0] + arrow[1]));
    }
  }
  /** One step out at a time: a gesture (typing is handled where it happens), the app's comment or list, the selection, the tool, and only then whatever the app does with it. */
  function escape(e) {
    var t = effective();
    if (gesture) { e.preventDefault(); return cancel(); }
    if (opened) return appEsc(e);
    if (sel) { e.preventDefault(); return select((sel.el && deps.parts.up(sel.el)) || null); }
    if (opened === false && t !== "use" && t !== "move" && allowed("move")) { e.preventDefault(); return ask("move"); }
    if (deps.pins.open()) return appEsc(e);
    if (t === "use") return;
    e.preventDefault();
    if (t !== "move") ask("move");
  }
  function appEsc(e) {
    e.preventDefault();
    if (!e.repeat) say({ esc: true });
  }

  function event(e) {
    if (!on()) return;
    if (edit) {
      if (path(e).indexOf(edit.el) >= 0) return typing(e);
      // a press anywhere else ends the typing, and its click acts as a click with the tool
      if (e.type === "pointerdown") {
        var onBar = mine(e) && targetOf(e) && targetOf(e).closest(".dock");
        endEdit(true);
        outside = !onBar;
        if (outside) { ui.surface.setAttribute("data-pointer", ""); stopIt(e); e.preventDefault(); return; }
      }
    }
    // the rest of that press is the glass's, not the page's
    if (outside && !mine(e) && /^(pointer|mouse|touch)/.test(e.type)) return stopIt(e);
    var names = canvas.part && effective() !== "use" ? canvas.part(e) : null;
    if (names) {
      stopIt(e);
      if (e.type === "click") {
        if (names === "figure") canvas.refit();
        else actName(names, e.clientX, e.clientY);
      }
      return;
    }
    if (e.type === "click" && (outside || swallow) && !(mine(e) && targetOf(e) && targetOf(e).closest(".dock"))) {
      stopIt(e);
      e.preventDefault();
      var again = outside && !swallow;
      outside = swallow = false;
      if (again) act(e.clientX, e.clientY, e.ctrlKey || e.metaKey);
      return;
    }
    // a gesture is followed wherever the pointer goes
    if (gesture && e.pointerId === gesture.id) {
      if (e.type === "pointermove") { stopIt(e); e.preventDefault(); return dragged(e); }
      if (e.type === "pointerup" || e.type === "pointercancel") { stopIt(e); return release(e); }
    }
    // nor does the page hear a real one on the canvas itself (a drag with Hand is let go there)
    if (!mine(e) && e.isTrusted && effective() !== "use" && onCanvas(e)) {
      if (e.type === "click" || e.key === "Enter" || e.key === " ") e.preventDefault();
      return stopIt(e);
    }
    if (!mine(e)) {
      // (the focus can rest on nothing, e.g. when the app gives it back: Esc steps out from there too)
      if (e.type === "keydown" && e.key === "Escape" && !e.isComposing && e.isTrusted && e.target === document.body && opened !== undefined && effective() !== "use") { stopIt(e); return escape(e); }
      // undo and redo also work when nothing has the focus
      if (e.type === "keydown" && (e.ctrlKey || e.metaKey) && e.target === document.body && effective() !== "use") keys(e, null);
      return;
    }
    stopIt(e);
    var node = targetOf(e);
    var button = node && node.closest && node.closest("button[data-tool]");
    switch (e.type) {
      case "pointerdown": return down(e, node);
      case "pointermove": return hover(e);
      case "click":
        if (button) {
          // chosen by keyboard: the keys now belong to the canvas
          wantKeys = e.detail === 0 && button.getAttribute("data-tool") === "move";
          if (wantKeys && effective() === "move") ui.surface.focus({ preventScroll: true });
          return ask(button.getAttribute("data-tool"));
        }
        if (effective() === "use" || !node || node.closest(".dock") || node.getAttribute("data-h")) return;
        e.preventDefault();
        return act(e.clientX, e.clientY, e.ctrlKey || e.metaKey);
      case "dblclick": {
        // by finger each tap is already one step
        if (effective() !== "move" || lastPointer === "touch" || (node && node.closest(".dock"))) return;
        e.preventDefault();
        var d = drawingAt(e.clientX, e.clientY);
        if (d) return d.key.charAt(0) === "~" ? undefined : comment(null, e.clientX, e.clientY, d);
        return goIn(e.clientX, e.clientY);
      }
      case "contextmenu": return e.preventDefault();
      case "keydown": return keys(e, node);
    }
  }

  // ---- the app's message
  function ok(c) { return c && typeof c === "object" && typeof c.key === "string" && (c.edits || c.draw) && c.target && typeof c.target === "object"; }
  function message(e) {
    if (e.source !== parent) return;
    var p = e.data && typeof e.data === "object" ? e.data.mantaPins : null;
    if (p && typeof p === "object") return void (opened = typeof p.open === "boolean" ? p.open : undefined);
    var t = e.data && typeof e.data === "object" ? e.data.mantaTools : null;
    if (!t || typeof t !== "object" || t.v !== 1 || TOOLS.indexOf(t.tool) < 0 || ["none", "all", "old", "sending"].indexOf(t.can) < 0) return;
    var ack = typeof t.ack === "number" ? t.ack : 0;
    if (seq === null) seq = ack;
    var was = app ? effective() : "use";
    app = { tool: t.tool, can: t.can, latest: Number(t.latest) || 0, dark: t.dark === true, foot: Number(t.foot) || 0 };
    changes = Array.isArray(t.changes) ? t.changes.slice(0, 100).filter(ok) : [];
    pending = pending.filter(function (p) {
      if (p.seq > ack) return true;
      window.clearTimeout(p.timer);
      return false;
    });
    var now = effective();
    if (edit && now !== was) endEdit(true);
    if (gesture && now !== was) cancel();
    if (KINDS.indexOf(now) >= 0) lastKind = now;
    // a field of the mockup that has the focus must not go on taking keys once a tool is on
    var focused = document.activeElement;
    if (now !== "use" && was === "use" && focused && focused !== document.body && focused !== host && focused.blur && focused.closest("[data-manta-board]")) focused.blur();
    if (now !== was) { hovered = null; outside = false; }
    if (app.can === "none") close();
    else if (!host) {
      build();
      canvas.relayout();
    }
    apply();
    if (host) {
      host.toggleAttribute("data-dark", app.dark);
      if (mockup() && now !== "use" && !offered(now)) say({ tool: { ask: "move" } });
    }
    if (selectNewDraw) {
      var fresh = changes.filter(function (c) { return c.draw && selectNewDraw.indexOf(c.key) < 0; })[0];
      if (fresh) { sel = { draw: fresh.key }; selectNewDraw = null; }
    }
    draw();
    // (the canvas can take the focus only once it is drawn)
    if (host && wantKeys && now === "move") {
      wantKeys = false;
      place(); // now, not at the next frame
      ui.surface.focus({ preventScroll: true });
    }
    // the app is about to send or to close: what is being typed goes first (messages keep their order)
    if (t.do && t.do.kind === "settle") {
      if (edit) endEdit(true, true);
      say({ settled: t.do.seq });
    }
  }
  function close() {
    if (!host) return;
    cancel();
    sel = hovered = null;
    host.remove();
    host = shadow = ui = null;
    deps.pins.raise(!!info().full);
    canvas.relayout();
  }

  var handle = guard(event);
  STOPPED.forEach(function (type) { window.addEventListener(type, handle, { capture: true, passive: false }); });

  if (canvas.tools) canvas.tools({
    glass: function (e) { return mine(e) && !!shadow && !!targetOf(e) && targetOf(e).className === "glass"; },
    ours: mine,
    shown: function () { return !!host; },
    surface: function (e) { return mine(e) && shadow.activeElement === ui.surface; },
    focused: function () { return !!host && document.activeElement === host; },
    tool: function () { return effective(); },
    /** A key the tools use: the canvas leaves it alone. */
    claims: function (e) {
      if (!mine(e) || !/^Arrow/.test(e.key)) return false;
      var node = shadow.activeElement;
      return node !== ui.surface || (effective() === "move" && !!sel);
    },
    draw: function (changedFull) {
      if (changedFull) raise();
      draw();
    },
  });

  return {
    /** A text is being typed in place. */
    typing: function () { return !!edit; },
    start: function (pins, locate, layer, parts, inking) {
      deps = { pins: pins, locate: locate, layer: layer, parts: parts, ink: inking };
      layer.onFault(function () { say({ fault: "redraws" }); });
      window.addEventListener("message", guard(message));
      // the focus left the frame (a press in the app): typing is submitted
      window.addEventListener("blur", guard(function () { if (edit) endEdit(true, true); }));
      window.addEventListener("resize", guard(draw));
      window.addEventListener("scroll", guard(draw), true);
      function watch() {
        if (window.MutationObserver) new window.MutationObserver(guard(function () { if (on()) draw(); })).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      }
      if (document.body) watch();
      else document.addEventListener("DOMContentLoaded", watch);
    },
  };
}
/* eslint-enable */
