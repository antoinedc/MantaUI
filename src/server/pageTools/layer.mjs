// The preview of a list of changes on the page as delivered (technical plan P2.2). `apply` is always the whole list: take back everything this wrote, find every element, write again,
// so undo is "send a shorter list". A write is taken back only while the page still holds it; otherwise the page changed it and its value is the new base.
// The page changes something: apply again, once per animation frame. More than 20 such passes in a second is a page that redraws in answer to us: previews off.
//
// One self-contained factory (turned to text into the page): it touches nothing but its arguments. It never throws into the page: a failure turns previews off and says so (`onFault`).

/* eslint-disable */
export function layerKit(window, document, locate) {
  var MOST = 20;
  var changes = [];
  var writes = [];
  var watcher = null;
  var paused = false;
  var dead = false;
  var frame = 0;
  var passes = [];
  var faulted = null;

  // ---- writing, each write with what takes it back

  /** Inline styles with `!important`, one record per element: the attribute as it was, so that taking back gives the same characters. */
  function style(el, props) {
    var record = null;
    for (var i = 0; i < writes.length; i++) if (writes[i].kind === "style" && writes[i].el === el) record = writes[i];
    if (!record) {
      record = { kind: "style", el: el, before: el.getAttribute("style"), after: null, props: [] };
      writes.push(record);
    }
    for (var name in props) {
      var had = el.style.getPropertyValue(name);
      var priority = el.style.getPropertyPriority(name);
      el.style.setProperty(name, props[name], "important");
      record.props.push({ name: name, had: had, priority: priority, wrote: el.style.getPropertyValue(name) });
    }
    record.after = el.getAttribute("style");
  }
  function unstyle(w) {
    var el = w.el;
    if (el.getAttribute("style") === w.after) {
      if (w.before === null) el.removeAttribute("style");
      else el.setAttribute("style", w.before);
      return;
    }
    for (var i = w.props.length - 1; i >= 0; i--) {
      var p = w.props[i];
      if (el.style.getPropertyValue(p.name) !== p.wrote || el.style.getPropertyPriority(p.name) !== "important") continue;
      if (p.had) el.style.setProperty(p.name, p.had, p.priority);
      else el.style.removeProperty(p.name);
    }
    if (w.before === null && !el.getAttribute("style")) el.removeAttribute("style");
  }

  /** The words go into the element's own text nodes (a page that keeps one of them keeps writing where it did). */
  function write(el, words) {
    var nodes = [];
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3) nodes.push(n);
    var made = !nodes.length;
    if (made) nodes.push(el.appendChild(document.createTextNode("")));
    writes.push({ kind: "text", el: el, made: made, nodes: nodes.map(function (node, i) {
      var had = node.data;
      var wrote = i ? "" : words;
      node.data = wrote;
      return { node: node, had: had, wrote: wrote };
    }) });
  }
  function unwrite(w) {
    var held = w.nodes.every(function (t) { return t.node.parentNode === w.el && t.node.data === t.wrote; });
    if (!held) return;
    if (w.made) return void w.el.removeChild(w.nodes[0].node);
    w.nodes.forEach(function (t) { t.node.data = t.had; });
  }

  /** A comment where the element was and one where it went: they tell a redraw of either place from the page moving the element itself. */
  function move(el, parent, before) {
    var from = el.parentNode;
    var left = from.insertBefore(document.createComment(""), el);
    // Always insertBefore, also where `moveBefore` exists: in Chromium 149 it crashed the tab after a few places on a real page (scripts/visual/page-engine.mjs), and the app's Chromium 126 lacks it.
    parent.insertBefore(el, before);
    var came = parent.insertBefore(document.createComment(""), el);
    writes.push({ kind: "move", el: el, from: from, left: left, to: parent, came: came });
  }
  function unmove(w) {
    var el = w.el;
    var redrawn = w.came.parentNode !== w.to;
    // off the page only because another move of ours, not yet taken back, carried it away: that is no redraw
    var carried = writes.some(function (o) { return o.kind === "move" && o.el.contains(w.from); });
    if (w.left.parentNode !== w.from || (!w.left.isConnected && !carried)) {
      // where it came from was drawn again, with its own copy: ours is left over
      if (el.parentNode === w.to) w.to.removeChild(el);
    } else if (el.parentNode === w.to || redrawn) w.from.insertBefore(el, w.left);
    if (w.left.parentNode) w.left.parentNode.removeChild(w.left);
    if (w.came.parentNode) w.came.parentNode.removeChild(w.came);
  }

  function takeBack() {
    while (writes.length) {
      var w = writes.pop();
      if (w.kind === "style") unstyle(w);
      else if (w.kind === "text") unwrite(w);
      else unmove(w);
    }
  }

  function textOnly(el) {
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) return false;
    return !/^(input|textarea|select|img|br|hr|iframe|canvas|video)$/.test(el.localName);
  }

  /** Find every element on the delivered page first, then write: places (oldest first), sizes, words, deletions. */
  function pass() {
    takeBack();
    var screen = locate.screen();
    // the words of the page are read afresh, once for all the finds
    locate.forget();
    var found = changes.map(function (c) {
      var el = c.edits && c.target ? locate.here(c.target, screen).el : null;
      var place = el && c.edits.place;
      var into = place ? locate.findRef(place.to.in) : null;
      var before = place && place.to.before ? locate.findRef(place.to.before) : null;
      // the place it was asked next to is not there: it waits, rather than land somewhere else
      if (into && place.to.before && !before) into = null;
      return { key: c.key, el: el, edits: c.edits, into: into, before: before };
    });
    locate.forget();
    var here = found.filter(function (f) { return f.el; });
    here.filter(function (f) { return f.into; })
      .sort(function (a, b) { return a.edits.place.seq - b.edits.place.seq; })
      .forEach(function (f) {
        if (f.el.contains(f.into)) return;
        move(f.el, f.into, f.before && f.before !== f.el && f.before.parentNode === f.into ? f.before : null);
      });
    here.forEach(function (f) {
      var to = f.edits.size && f.edits.size.to;
      if (!to) return;
      var props = { "box-sizing": "border-box" };
      if (to.w != null) props.width = to.w + "px";
      if (to.h != null) props.height = to.h + "px";
      style(f.el, props);
    });
    here.forEach(function (f) { if (f.edits.text && textOnly(f.el)) write(f.el, f.edits.text.to); });
    here.forEach(function (f) { if (f.edits.gone) style(f.el, { display: "none" }); });
    return found.map(function (f) { return { key: f.key, el: f.el }; });
  }

  /** Writing takes a moved element out of the page for a moment, and with it the focus and the caret inside it: answers what puts them back. */
  function holdFocus() {
    var el = document.activeElement;
    if (!el || el === document.body) return function () {};
    var caret = typeof el.selectionStart === "number" ? [el.selectionStart, el.selectionEnd, el.selectionDirection] : null;
    var sel = window.getSelection();
    var range = !caret && sel.anchorNode && el.contains(sel.anchorNode) ? [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset] : null;
    function within(node, offset) { return Math.min(offset, node.nodeType === 3 ? node.length : node.childNodes.length); }
    return function () {
      if (document.activeElement === el || !el.isConnected) return;
      el.focus({ preventScroll: true });
      if (caret) el.setSelectionRange(caret[0], caret[1], caret[2]);
      else if (range && range[0].isConnected && range[2].isConnected) sel.setBaseAndExtent(range[0], within(range[0], range[1]), range[2], within(range[2], range[3]));
    };
  }

  /**
   * Moving an element out of a scrolling box, even to put it straight back, moves that box's scroll: what the person was looking at stays put.
   * A preview that is shorter can force a box up (`short`): it goes back once the preview allows, unless the person has scrolled since.
   */
  var short = new window.Map();
  function keepingScroll(fn) {
    var want = new window.Map();
    var list = document.querySelectorAll("*");
    for (var i = 0; i < list.length; i++) if (list[i].scrollTop || list[i].scrollLeft) want.set(list[i], [list[i].scrollTop, list[i].scrollLeft]);
    short.forEach(function (s, el) { if (el.scrollTop === s.left[0] && el.scrollLeft === s.left[1]) want.set(el, s.was); });
    short.clear();
    var refocus = holdFocus();
    try {
      return fn();
    } finally {
      refocus();
      want.forEach(function (to, el) {
        // assigned even when it still reads the same: the browser's scroll anchoring moves it at the next frame unless a scroll was asked for
        el.scrollTop = to[0];
        el.scrollLeft = to[1];
        var got = [el.scrollTop, el.scrollLeft];
        if (got[0] !== to[0] || got[1] !== to[1]) short.set(el, { was: to, left: got });
      });
    }
  }

  // ---- watching the page

  /** The pan and zoom of the canvas is a style on it or on its plane, many times a second: not the page redrawing. */
  function ours(record) {
    var t = record.target;
    if (record.type !== "attributes" || record.attributeName !== "style" || !t.hasAttribute) return false;
    return t.hasAttribute("data-manta-canvas") || !!(t.parentElement && t.parentElement.hasAttribute("data-manta-canvas"));
  }
  function changed(records) {
    if (frame || records.every(ours)) return;
    frame = window.requestAnimationFrame(again);
  }
  function watch() {
    if (paused || dead || !changes.length) return;
    if (!watcher) watcher = new window.MutationObserver(changed);
    watcher.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  function stop() {
    if (watcher) {
      watcher.takeRecords();
      watcher.disconnect();
    }
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
  }
  function fault(reason) {
    dead = true;
    stop();
    try { keepingScroll(takeBack); } catch (x) { writes = []; }
    if (faulted) faulted(reason);
  }
  /** One pass with the watcher off, so that our own writes are never seen. */
  function run() {
    if (dead) return [];
    stop();
    try {
      var out = keepingScroll(pass);
      watch();
      return out;
    } catch (x) {
      fault("error");
      return [];
    }
  }
  function again() {
    frame = 0;
    var now = window.performance.now();
    passes = passes.filter(function (t) { return now - t < 1000; });
    passes.push(now);
    if (passes.length > MOST) return fault("redraws");
    run();
  }

  // an element or a place asked about while previews show: answered on the page as delivered, and the previews put back before anything is painted
  locate.asDelivered(function (fn) {
    if (!writes.length) return fn();
    stop();
    return keepingScroll(function () {
      try {
        takeBack();
        return fn();
      } finally {
        run();
      }
    });
  });

  return {
    /** `[{ key, target, edits }]`, the whole list. Answers where each one is: `[{ key, el }]`, `el: null` when it waits. */
    apply: function (list) {
      // what the page did since the last frame is part of what is taken back against
      changes = list.slice();
      return run();
    },
    pause: function () { paused = true; stop(); },
    resume: function () {
      if (!paused) return [];
      paused = false;
      return run();
    },
    clear: function () {
      changes = [];
      run();
      stop();
    },
    /** `fn("redraws")`, or `fn("error")` when a preview could not be written. */
    onFault: function (fn) { faulted = fn; },
  };
}
/* eslint-enable */
