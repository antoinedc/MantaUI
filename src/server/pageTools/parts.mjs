// What a click selects and where a move lands (technical plan P2.3, spec §7.2 and §7.3; the logic is the approved example's). A PART is a showing element of a board that a person
// can select. A move is always a place in the layout: between the parts of a container of the same board.
//
// One self-contained factory (turned to text into the page): it touches nothing but its arguments.

/* eslint-disable */
export function partsKit(window, document, locate) {
  var BOARD = "data-manta-board";
  var LEFT_OUT = /^(script|style|template|br|wbr|option|source)$/;

  function isBoard(el) { return el.hasAttribute(BOARD); }
  function boardOf(el) { return el.closest("[" + BOARD + "]"); }
  function rect(el) { return el.getBoundingClientRect(); }
  function showing(el) { return el.getClientRects().length > 0 && locate.showing(el); }
  function elements(el) { return Array.prototype.slice.call(el.children); }
  function svg(el) { return el.localName.toLowerCase() === "svg"; }
  /** A wrapper with one element child, no text of its own and the same box: passed over. */
  function wrapper(el) {
    if (isBoard(el) || svg(el) || el.children.length !== 1) return false;
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3 && n.data.trim()) return false;
    var a = rect(el);
    var b = rect(el.children[0]);
    return Math.abs(a.left - b.left) <= 1 && Math.abs(a.top - b.top) <= 1 && Math.abs(a.right - b.right) <= 1 && Math.abs(a.bottom - b.bottom) <= 1;
  }
  /** A box that only wraps its whole board, however many it holds: passed over like a wrapper (spec 7.2). */
  function filler(el) {
    if (isBoard(el) || svg(el) || !el.children.length || !el.parentElement) return false;
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3 && n.data.trim()) return false;
    var a = rect(el);
    var board = boardOf(el);
    var b = rect(board);
    // in the board's own pixels: a zoomed canvas must not change what a click selects
    var k = board.offsetWidth ? b.width / board.offsetWidth : 1;
    var near = 1.01 * k;
    return Math.abs(a.left - b.left) <= near && Math.abs(a.top - b.top) <= near && Math.abs(a.right - b.right) <= near && Math.abs(a.bottom - b.bottom) <= near;
  }
  function passed(el) { return wrapper(el) || filler(el); }
  function isPart(el) {
    if (!el || el.nodeType !== 1 || LEFT_OUT.test(el.localName) || !boardOf(el)) return false;
    if (el.parentElement && el.parentElement.closest("svg")) return false;
    return showing(el) && !passed(el);
  }

  /** The parts directly inside `el`. */
  function down(el) {
    var out = [];
    if (svg(el)) return out;
    elements(el).forEach(function (c) {
      if (isPart(c)) out.push(c);
      else if (!LEFT_OUT.test(c.localName) && showing(c) && passed(c)) out = out.concat(down(c));
    });
    return out;
  }
  /** The part `el` is in, up to its board; null for a board. */
  function up(el) {
    if (isBoard(el)) return null;
    for (var p = el.parentElement; p; p = p.parentElement) if (isPart(p)) return p;
    return null;
  }
  function boards() { return Array.prototype.slice.call(document.querySelectorAll("[" + BOARD + "]")).filter(showing); }
  function siblings(el) {
    var p = up(el);
    return p ? down(p) : boards();
  }

  /** The deepest element of a board at a point, `not` and what is in it left out. */
  function hit(x, y, not) {
    var list = document.elementsFromPoint(x, y);
    for (var i = 0; i < list.length; i++) if (boardOf(list[i]) && !(not && not.contains(list[i]))) return list[i];
    return null;
  }
  /** Board first, the deepest part last. */
  function chain(t) {
    var out = [];
    for (var el = t; el; el = el.parentElement) if (isPart(el)) out.unshift(el);
    return out;
  }
  /** What a click at (x, y) selects: the outer part first; `inside` is what is selected now, and once inside it a click picks at that level; `deep` goes to the deepest. */
  function pick(x, y, deep, inside) {
    var t = hit(x, y);
    if (!t) return null;
    var c = chain(t);
    if (!c.length) return null;
    if (deep || c.length < 2) return c[c.length - 1];
    for (var i = 1; i < c.length; i++) if (c[i] === inside || !inside || !c[i].contains(inside)) return c[i];
    return c[c.length - 1];
  }

  // ---- places. `items` are the DOM children a part can be put between: the parts, and the wrappers that hold one.

  function items(p) { return elements(p).filter(function (c) { return !LEFT_OUT.test(c.localName) && showing(c); }); }
  /** `el`, or the outermost wrapper round it: what stands among its neighbours. */
  function unit(el) {
    while (el.parentElement && !isBoard(el.parentElement) && wrapper(el.parentElement)) el = el.parentElement;
    return el;
  }
  function inner(el) { while (wrapper(el)) el = el.children[0]; return el; }
  function holds(el) { return !svg(el) && down(el).length > 0; }
  var CONTROL = "button,a[href],select,summary,[role=button],[role=link]";
  var HELD = CONTROL + ",input,textarea";
  /** A control, or a box holding one, never goes into a control that doesn't already hold it. */
  function nested(a, b) {
    var c = a.closest(CONTROL);
    return !!c && !c.contains(b) && (b.matches(HELD) || !!b.querySelector(HELD));
  }
  /** A part does not go inside another of its own kind: a row never lands in a row. Nor a control inside a control. */
  function peer(a, b) { return nested(a, b) || (a !== b && a.localName === b.localName && a.getAttribute("class") === b.getAttribute("class")); }
  function follows(el) {
    for (var n = el.nextElementSibling; n; n = n.nextElementSibling) if (!LEFT_OUT.test(n.localName)) return n;
    return null;
  }
  /** Whether two stand on one line, side by side. */
  function beside(a, b) {
    var p = rect(a);
    var q = rect(b);
    return (q.left >= p.right - 1 || p.left >= q.right - 1) && q.top < p.bottom - 1 && p.top < q.bottom - 1;
  }
  function lined(k, list) { return !!k && list.some(function (o) { return o !== k && beside(k, o); }); }
  /** Side by side ("x") or one under the other ("y"): "x" when any two neighbours share a line (a grid may start with an item that fills a row). */
  function axis(p) {
    var c = items(p);
    if (c.length > 1) return c.some(function (k, i) { return i && beside(c[i - 1], k); }) ? "x" : "y";
    var s = window.getComputedStyle(p);
    return s.display.indexOf("flex") >= 0 && s.flexDirection.indexOf("row") === 0 ? "x" : "y";
  }
  /** Whether a slot leaves `el` where it is. */
  function same(el, slot) {
    var u = unit(el);
    if (slot.p !== u.parentElement) return false;
    function shownFrom(s) { while (s && !showing(s)) s = s.nextElementSibling; return s; }
    return shownFrom(slot.b === u ? u.nextElementSibling : slot.b) === shownFrom(u.nextElementSibling);
  }

  /** The place under the pointer for `el`: `{ p, b, ax, prev, next }` (into `p`, before `b`, at the end when null), or null. A board goes among the boards, anything else stays in its board. */
  function slotAt(x, y, el) {
    var p;
    var u = unit(el);
    if (isBoard(el)) p = el.parentElement;
    else {
      var t = hit(x, y, u);
      var board = boardOf(el);
      if (!t || boardOf(t) !== board) return null;
      var c = chain(t);
      t = c[c.length - 1];
      if (!t) return null;
      p = holds(t) ? t : unit(t).parentElement;
      while (p !== board && (wrapper(p) || peer(p, el))) p = p.parentElement;
      // the empty room of a box that fills the board is in that box, not beside it
      for (var only = items(p); only.length === 1 && filler(only[0]); only = items(p)) p = only[0];
      // near the edge of a container the place is beside it; where edges lie on each other, each step out needs the pointer twice as close (8, 4, 2 px)
      for (var zone = 8; p !== board && !filler(p); zone /= 2) {
        var r = rect(p);
        var outer = unit(p).parentElement;
        var around = items(outer);
        var a = (around.length > 1 ? lined(unit(p), around) : axis(outer) === "x") ? [x, r.left, r.right] : [y, r.top, r.bottom];
        var z = Math.min(zone, (a[2] - a[1]) / 4);
        if (a[0] - a[1] < z || a[2] - a[0] < z) p = outer;
        else break;
      }
      if (u.contains(p)) return null;
    }
    var list = items(p).filter(function (k) { return k !== u; });
    var ax = axis(p);
    // on a row that wraps, "before" is in reading order; on one line or one column it is the middle along that line
    var wraps = ax === "x" && list.some(function (k) { return rect(k).top >= rect(list[0]).bottom - 1; });
    var i = 0;
    for (; i < list.length; i++) {
      var q = rect(list[i]);
      // among lines, one that has its line to itself is before or after by its middle height
      if (wraps ? (lined(list[i], list) ? y < q.top || (y < q.bottom && x < q.left + q.width / 2) : y < q.top + q.height / 2) : ax === "x" ? x < q.left + q.width / 2 : y < q.top + q.height / 2) break;
    }
    var next = list[i] || null;
    var b = next;
    if (!b && list.length) {
      b = follows(list[list.length - 1]);
      if (b === u) b = follows(u);
    }
    // the line drawn for the place: upright between two on one line
    if (wraps) ax = lined(next || list[list.length - 1], list) ? "x" : "y";
    var out = { p: p, b: b, ax: ax, prev: (next ? list[i - 1] : list[list.length - 1]) || null, next: next };
    return out;
  }

  /** The next place before (`dir` < 0) or after, walking in and out of containers: a move without dragging. Null at the end. */
  function step(el, dir) {
    var u = unit(el);
    var p = u.parentElement;
    var board = isBoard(el);
    var list = items(p);
    var i = list.indexOf(u);
    var out = !board && !isBoard(p) && !filler(p) ? unit(p) : null;
    function into(c) { var real = inner(c); return !board && holds(real) && !peer(real, el) ? real : null; }
    var k = list[i + (dir < 0 ? -1 : 1)];
    var slot;
    if (k) {
      var real = into(k);
      slot = real ? { p: real, b: dir < 0 ? null : items(real)[0] || null } : { p: p, b: dir < 0 ? k : follows(k) };
    } else if (out) slot = { p: out.parentElement, b: dir < 0 ? out : follows(out) };
    else return null;
    slot.ax = axis(slot.p);
    return slot;
  }

  /** Where `el` is now, as a change keeps it: `{ slot: { in, before }, order, at, words }`, or null when the place could not be found again. */
  function placeOf(el) {
    var u = unit(el);
    var p = u.parentElement;
    var into = locate.ref(p);
    var after = follows(u);
    var before = after ? locate.ref(after) : null;
    if (!into || (after && !before)) return null;
    var list = items(p);
    var i = list.indexOf(u);
    if (i < 0) return null;
    var from = Math.max(0, Math.min(i - 12, list.length - 24));
    var order = list.slice(from, from + 24).map(function (c) { return locate.sig(inner(c)); });
    // named as on the delivered page, which is what the agent has: a container's words don't include the part moved into it
    var named = locate.deliveredName;
    var where = isBoard(el) ? "the boards" : named(p);
    var words = list.length === 1 ? "alone in " + where : i === 0 ? "first in " + where + ", before " + named(inner(list[1])) : "in " + where + ", after " + named(inner(list[i - 1]));
    return { slot: { in: into, before: before }, order: order, at: i - from, words: words.slice(0, 160) };
  }

  return { pick: pick, down: down, up: up, siblings: siblings, slotAt: slotAt, step: step, placeOf: placeOf, same: same, isPart: isPart };
}
/* eslint-enable */
