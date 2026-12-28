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
  function textOf(el) { return collapse(el.innerText != null ? el.innerText : el.textContent).slice(0, 120); }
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
    // another declared screen: only what reads and is built exactly the same is the same thing (a title above the switched part)
    if (other) return text && text === a.text && shape ? { el: el, how: how } : none;
    if (text === a.text) return text || shape || same ? { el: el, how: how } : none;
    // A redrawn list keeps the path and the shape and puts another row there, so different words are another element. Only its numbers may have ticked,
    // and only when nothing else of its shape in its board reads the same once the numbers are out ("Item 1" and "Item 2" do).
    if (digits(text) !== digits(a.text) || !(shape || same)) return none;
    var twins = all(el.localName).filter(function (e) { return boardName(e) === target.board && shapeOf(e) === shapeOf(el) && digits(textOf(e)) === digits(text); });
    return twins.length === 1 ? { el: el, how: how } : none;
  }

  /** `el` as a `Target` (P1.3), or null when it could not be found again: the edit is then refused. */
  function describe(el) { return onDelivered(function () { return describeNow(el); }); }
  function describeNow(el) {
    var r = el.getBoundingClientRect();
    var a = pins.describe(el, r.left + r.width / 2, r.top + r.height / 2, true).anchor;
    var target = { anchor: a, name: nameOf(el).slice(0, 80), board: boardName(el), shape: shapeOf(el), screen: screenNow(), view: { w: window.innerWidth, h: window.innerHeight } };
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
    if (!a.text) {
      var at = byPath(a.path);
      if (!at || textOf(at) || shapeOf(at) !== target.shape || boardName(at) !== target.board || !showing(at)) return none;
      // an exact copy right beside it is a second hit: which of the two it was can't be told
      var copied = [at.previousElementSibling, at.nextElementSibling].some(function (s) { return s && s.outerHTML === at.outerHTML; });
      return copied ? none : { el: at, how: "path" };
    }
    var boards = all("[" + BOARD + "]").filter(function (b) { return String(b.getAttribute(BOARD)).slice(0, 60) === target.board; });
    var roots = boards.length ? boards : [document.body];
    var asked = edits && edits.text ? collapse(edits.text.to).slice(0, 120) : null;
    var quote = a.quote;
    pins.forget();
    var hits = [];
    roots.forEach(function (root) {
      var list = all(a.tag, root);
      if (root.localName === a.tag) list.unshift(root);
      list.forEach(function (el) {
        if (!showing(el)) return;
        var text = textOf(el);
        var said = !!text && (text === a.text || text === asked);
        if (!said && !(quote.exact && collapse(el.textContent).indexOf(quote.exact) >= 0)) return;
        var mine = pins.quoteOf(el);
        var close = around(quote, mine) >= 0.8;
        if (said || (close && mine.exact === quote.exact)) hits.push({ el: el, close: close });
      });
    });
    pins.forget();
    if (hits.length !== 1) return none;
    // One of two alike that the next version removed leaves the other as the only hit. It stands among other words: so for an element that was not
    // asked to move, the words around it must still be alike. A Delete takes any hit: "still there" is the careful answer for it.
    if (!hits[0].close && !(edits && (edits.place || edits.gone))) return none;
    return { el: hits[0].el, how: "quote" };
  }

  return { describe: describe, ref: ref, findRef: findRef, sig: sig, nameOf: nameOf, here: here, next: next, screen: screenNow, showing: showing, asDelivered: function (wrap) { onDelivered = wrap; } };
}
/* eslint-enable */
