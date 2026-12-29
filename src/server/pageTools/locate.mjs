// Describe an element of a page, and find it again: on this version (`here`) and on a later one (`next`). Shapes: the technical plan P1.3; finding rules: P2.2 and P1.6.
// A WRONG HIT IS WORSE THAN A REFUSAL: several equal hits are no hit.
//
// One self-contained factory (it is turned to text into the page, P2.1): it touches nothing but its arguments. `pins` is what `pinFrame` (../pinScript.mjs) hands out: the one way an
// element is described, the text quote and its measure, and the screen of the page's declared controls.

/* eslint-disable */
export function locateKit(window, document, pins) {
  var DATA = "data-feedback";
  var BOARD = "data-manta-board";

  function collapse(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
  function said(el) { return collapse(el.innerText != null ? el.innerText : el.textContent); }
  function textOf(el) { return said(el).slice(0, 120); }
  function digits(s) { return s.replace(/\d+/g, "#"); }
  function own(el) { return (el.getAttribute(DATA) || "").trim().slice(0, 80); }
  function all(sel, root) { try { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); } catch (x) { return []; } }
  function one(list) { return list.length === 1 ? list[0] : null; }
  function withId(id) { return all("[" + DATA + "]").filter(function (e) { return own(e) === id; }); }

  function showing(el) {
    if (!el.isConnected) return false;
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true });
    for (var n = el; n && n.nodeType === 1; n = n.parentNode) {
      var s = window.getComputedStyle(n);
      if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    }
    return true;
  }

  function shapeOf(el) {
    var names = String(el.getAttribute("class") || "").split(/\s+/).filter(Boolean).sort();
    return (el.localName + names.map(function (c) { return "." + c; }).join("")).slice(0, 160);
  }
  function boardName(el) {
    var b = el.closest("[" + BOARD + "]");
    return b ? String(b.getAttribute(BOARD)).slice(0, 60) || null : null;
  }
  function screenNow() {
    var s = pins.screen();
    return s && Object.keys(s).length ? s : null;
  }

  /** The element a stored path stands for, only when it stands for one. */
  function byPath(path) { return path ? one(all(path)) : null; }
  // Stored paths are of the page as delivered: while previews show, the layer takes them back around each description (`asDelivered`).
  var onDelivered = function (fn) { return fn(); };

  /** `{ path, id? }` of an element, or null when the path does not lead back to it. */
  function ref(el) { return onDelivered(function () { return refNow(el); }); }
  function refNow(el) {
    var d = pins.describe(el, 0, 0, true).anchor;
    if (byPath(d.path) !== el) return null;
    var out = { path: d.path };
    if (d.id) out.id = d.id;
    return out;
  }
  function findRef(r) {
    if (!r) return null;
    if (r.id) {
      var hit = one(withId(r.id));
      if (hit) return hit;
    }
    return byPath(r.path);
  }

  function firstText(el) {
    var w = document.createTreeWalker(el, 4, null);
    var n;
    while ((n = w.nextNode())) {
      var p = n.parentElement;
      if (p && !/^(script|style|noscript|template)$/.test(p.localName) && collapse(n.data)) return collapse(n.data);
    }
    return "";
  }
  function ownText(el) {
    var out = "";
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3) out += n.data;
    return collapse(out);
  }
  function roleWord(el) {
    var tag = el.localName;
    var role = el.getAttribute("role");
    var type = String(el.getAttribute("type") || "").toLowerCase();
    if (tag === "button" || role === "button" || (tag === "input" && /^(button|submit|reset)$/.test(type))) return "Button";
    if ((tag === "a" && el.hasAttribute("href")) || role === "link") return "Link";
    if (/^(input|select|textarea)$/.test(tag) || role === "textbox") return "Field";
    if (/^h[1-6]$/.test(tag) || role === "heading") return "Title";
    if (/^(ul|ol|menu|dl)$/.test(tag) || role === "list") return "List";
    if (tag === "li" || tag === "tr" || role === "row" || role === "listitem") return "Row";
    if (tag === "table") return "Table";
    if (tag === "img") return "Image";
    if (tag.toLowerCase() === "svg") return "Picture";
    return ownText(el) ? "Text" : "Box";
  }
  /** "Button “Start a sandbox”": a role word and a short text. */
  function nameOf(el) {
    var word = roleWord(el);
    var short = collapse(el.getAttribute("aria-label"));
    if (!short) {
      if (word === "Button" || word === "Link" || word === "Title" || word === "Text") short = textOf(el) || (word === "Button" ? collapse(el.value) : "");
      else if (word === "Row") short = firstText(el);
      else short = ownText(el);
    }
    if (word === "Field" && el.localName === "select" && !el.getAttribute("aria-label")) short = "";
    if (!short) short = collapse(el.getAttribute("alt") || el.getAttribute("placeholder"));
    if (short.length > 40) short = short.slice(0, 39).trim() + "…";
    return short ? word + " “" + short + "”" : word;
  }

  function sig(el) {
    var out = { tag: el.localName, text: textOf(el).slice(0, 40) };
    if (own(el)) out.id = own(el);
    return out;
  }

  /** Everything of a tag in the boards of one name (in the whole page when there is none). */
  function inBoard(name, tag) {
    var boards = all("[" + BOARD + "]").filter(function (b) { return String(b.getAttribute(BOARD)).slice(0, 60) === name; });
    var out = [];
    (boards.length ? boards : [document.body]).forEach(function (root) {
      if (tag === "*" || root.localName === tag) out.push(root);
      out = out.concat(all(tag, root));
    });
    return out;
  }
  /**
   * What stands round `el`, as the two 32 characters a quote keeps: the words before and after its own, or for a part without words what the nearest
   * box round it says (the start and the end of it).
   */
  function surroundings(el) {
    if (textOf(el)) {
      var q = pins.quoteOf(el);
      return [q.prefix, q.suffix];
    }
    var board = el.closest("[" + BOARD + "]");
    for (var p = el.parentElement; p && el !== board; el = p, p = p.parentElement) {
      var t = said(p);
      if (t) return [t.length > 32 ? t.slice(0, 16) + t.slice(-16) : t, ""];
      if (p === board) break;
    }
    return ["", ""];
  }
  // A part that had a double when it was described keeps a mark in its quote, which has no other room for it: one with words loses `exact`,
  // one without words has a `suffix`.
  function hadDouble(a) { return a.text ? !a.quote.exact : !!a.quote.suffix; }

  /** The element of `target` in the document as it is now (this version), or none. `screen` is read once by a caller that asks for many. */
  function here(target, screen) {
    var none = { el: null, how: "none" };
    var a = target.anchor;
    var el = null;
    var how = "id";
    if (a.id) el = one(withId(a.id));
    if (!el) {
      el = byPath(a.path);
      how = "path";
    }
    if (!el || el.localName !== a.tag || boardName(el) !== target.board) return none;
    var now = screen === undefined ? screenNow() : screen;
    var told = 0;
    var other = false;
    var names = Object.keys(target.screen || {});
    for (var i = 0; i < names.length; i++) {
      if (!now || now[names[i]] === undefined) continue;
      if (now[names[i]] === target.screen[names[i]]) told++;
      else other = true;
    }
    var same = names.length > 0 && told === names.length;
    var text = textOf(el);
    var shape = shapeOf(el) === target.shape;
    // What stands round the element now, against what was stored: the same but for numbers, one of which may have grown and pushed a letter out.
    function unchanged() {
      if (screen === undefined) pins.forget();
      var round = surroundings(el);
      if (screen === undefined) pins.forget();
      return [a.quote.prefix, a.quote.suffix].every(function (was, i) {
        var x = digits(was);
        var y = digits(round[i]);
        var n = Math.min(x.length, y.length);
        return !x === !y && (i ? x.slice(0, n) === y.slice(0, n) : x.slice(x.length - n) === y.slice(y.length - n));
      });
    }
    function twins(read) { return inBoard(target.board, el.localName).filter(function (e) { return shapeOf(e) === shapeOf(el) && read(textOf(e)) === read(text); }); }
    var hit;
    // another declared screen: only what reads and is built exactly the same is the same thing (a title above the switched part)
    if (other) hit = !!text && text === a.text && shape;
    else if (text === a.text) hit = !!text || shape || same;
    // A redrawn list keeps the path and the shape and puts another row there, so different words are another element. Only its numbers may have ticked,
    // and only when nothing else of its shape in its board reads the same once the numbers are out ("Item 1" and "Item 2" do).
    // The row after a removed one moves to its path, and a table's rows differ in numbers only: what stands round it must be the same too.
    else hit = digits(text) === digits(a.text) && (shape || same) && twins(digits).length === 1 && unchanged();
    if (!hit) return none;
    // A sorted or shortened list puts another row's copy of it at the same path: where there is, or was, a double, what stands round it must be the same.
    if (how === "path" && (hadDouble(a) || twins(String).length > 1)) {
      if (screen === undefined) pins.forget();
      var round = surroundings(el);
      if (screen === undefined) pins.forget();
      if (round[0] !== a.quote.prefix || (text ? round[1] !== a.quote.suffix : nameOf(el).slice(0, 80) !== target.name)) return none;
    }
    return { el: el, how: how };
  }

  /** `el` as a `Target` (P1.3), or null when it could not be found again: the edit is then refused. */
  function describe(el) { return onDelivered(function () { return describeNow(el); }); }
  function describeNow(el) {
    var r = el.getBoundingClientRect();
    var a = pins.describe(el, r.left + r.width / 2, r.top + r.height / 2, true).anchor;
    var target = { anchor: a, name: nameOf(el).slice(0, 80), board: boardName(el), shape: shapeOf(el), screen: screenNow(), view: { w: window.innerWidth, h: window.innerHeight } };
    var twin = inBoard(target.board, a.tag).some(function (e) {
      return e !== el && showing(e) && (a.text ? textOf(e) === a.text : shapeOf(e) === target.shape);
    });
    if (!a.text) {
      a.quote = { exact: "", prefix: surroundings(el)[0], suffix: twin ? "+" : "" };
      pins.forget();
    } else if (twin) a.quote = { exact: "", prefix: a.quote.prefix, suffix: a.quote.suffix };
    return here(target, target.screen).el === el ? target : null;
  }

  /** How alike the words around `el`'s text are to the ones around the stored quote (today's measure of a quote). */
  function around(q, mine) { return (pins.sim(q.prefix, mine.prefix) + pins.sim(q.suffix, mine.suffix)) / 2; }

  /**
   * The element of `target` on a LATER version, on the screen the caller has set (P1.6). `changeId` finds the id the agent was asked to keep. `how`: "id", "quote" (rule 2), "path" (rule 3), "none".
   */
  function next(target, edits, changeId) {
    var none = { el: null, how: "none" };
    var a = target.anchor;
    var keep = a.id || (changeId ? "chg-" + String(changeId).replace(/^chg_/, "").slice(0, 8) : "");
    if (keep) {
      var marked = withId(keep);
      if (marked.length) return marked.length === 1 ? { el: marked[0], how: "id" } : none;
    }
    // one of two alike that the next version removed leaves the other looking like it: a part that had a double is found by its id only
    if (hadDouble(a)) return none;
    if (!a.text) {
      // Nothing but its place tells a part without words: it must be alone of its shape in its board, and labelled as it was.
      var at = byPath(a.path);
      if (!at || textOf(at) || shapeOf(at) !== target.shape || boardName(at) !== target.board || !showing(at) || nameOf(at).slice(0, 80) !== target.name) return none;
      var alike = inBoard(target.board, a.tag).filter(function (e) { return showing(e) && shapeOf(e) === target.shape; });
      return alike.length === 1 ? { el: at, how: "path" } : none;
    }
    var asked = edits && edits.text ? collapse(edits.text.to).slice(0, 120) : null;
    var quote = a.quote;
    pins.forget();
    var hits = [];
    inBoard(target.board, a.tag).forEach(function (el) {
      if (!showing(el)) return;
      var text = textOf(el);
      var reads = !!text && (text === a.text || text === asked);
      if (!reads && !(quote.exact && collapse(el.textContent).indexOf(quote.exact) >= 0)) return;
      var mine = pins.quoteOf(el);
      var close = around(quote, mine) >= 0.8;
      if (reads || (close && mine.exact === quote.exact)) hits.push({ el: el, close: close });
    });
    pins.forget();
    if (hits.length !== 1) return none;
    // One that stands among other words may be another of its kind. Only an element asked to move may, between the neighbours it was asked to have.
    if (!hits[0].close && !(edits && edits.place && asAsked(hits[0].el, edits.place))) return none;
    return { el: hits[0].el, how: "quote" };
  }

  /** `el` or, under it, the only child of an only child: a `Sig` is read from the part inside its wrappers. */
  function reads(s, el) {
    for (; el; el = el.children.length === 1 && !ownText(el) ? el.children[0] : null) {
      var g = sig(el);
      if (g.tag === s.tag && g.text === s.text && g.id === s.id) return true;
    }
    return false;
  }
  /** Whether `el` stands between the neighbours a move asked for (`order` is its container as previewed, `at` its own place in it), and one of them says which. */
  function asAsked(el, place) {
    var order = place.order;
    if (!order || !order[place.at]) return false;
    while (el.parentElement && !el.parentElement.hasAttribute(BOARD) && el.parentElement.children.length === 1 && !ownText(el.parentElement)) el = el.parentElement;
    var told = false;
    var sides = [[-1, "previousElementSibling"], [1, "nextElementSibling"]];
    for (var i = 0; i < sides.length; i++) {
      var want = order[place.at + sides[i][0]];
      var n = el[sides[i][1]];
      while (n && (/^(script|style|template|br|wbr|option|source)$/.test(n.localName) || !showing(n))) n = n[sides[i][1]];
      if (!want ? n : !n || !reads(want, n)) return false;
      if (want && (want.text || want.id)) told = true;
    }
    return told;
  }

  return { describe: describe, ref: ref, findRef: findRef, sig: sig, nameOf: nameOf, here: here, next: next, screen: screenNow, forget: function () { pins.forget(); }, showing: showing, asDelivered: function (wrap) { onDelivered = wrap; } };
}
/* eslint-enable */
