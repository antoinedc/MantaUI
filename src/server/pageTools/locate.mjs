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

  /** `nameOf` on the page as delivered, previews taken back. */
  function deliveredName(el) { return onDelivered(function () { return nameOf(el); }); }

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
  // one without words has a `suffix`. Its `prefix` is then the fingerprint of its row.
  function hadDouble(a) { return a.text ? !a.quote.exact : !!a.quote.suffix; }

  // Read once for all the finds of one apply (a table's every row is a look-alike of every other): emptied with the pins' words.
  var read = new window.Map();
  function once(key, fn) {
    if (!read.has(key)) read.set(key, fn());
    return read.get(key);
  }
  function forget() {
    pins.forget();
    read.clear();
  }
  /** The other elements that could be taken for `el`: of its tag in boards of its name, with its words or, without words, its shape. */
  function lookalikes(el, board) {
    var text = textOf(el);
    var shape = shapeOf(el);
    return once(JSON.stringify([board, el.localName, text, text ? "" : shape]), function () {
      return inBoard(board, el.localName).filter(function (e) { return text ? textOf(e) === text : shapeOf(e) === shape; });
    }).filter(function (e) { return e !== el; });
  }

  // What a row says and what names its parts, as a short hash: never the words themselves.
  var NAMING = ["aria-label", "alt", "title", "value", "href", "src", DATA];
  function fingerprint(el) { return once(el, function () { return printOf(el); }); }
  function printOf(el) {
    var said = [];
    [el].concat(all("*", el)).forEach(function (n) {
      if (/^(script|style|noscript|template)$/.test(n.localName)) return;
      NAMING.forEach(function (name) { if (n.hasAttribute(name)) said.push(name, n.getAttribute(name)); });
      for (var c = n.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && collapse(c.data)) said.push(collapse(c.data));
    });
    var s = said.join("\n");
    var a = 0x811c9dc5;
    var b = 0x01000193;
    for (var i = 0; i < s.length; i++) {
      a = Math.imul(a ^ s.charCodeAt(i), 16777619);
      b = Math.imul(b ^ s.charCodeAt(i), 2246822519);
    }
    return [a, b].map(function (n) { return ("0000000" + (n >>> 0).toString(16)).slice(-8); }).join("");
  }
  function above(el, levels) {
    while (el && levels--) el = el.parentElement;
    return el;
  }
  /** Whether a look-alike outside the box `levels` above `el` has, as far above itself, a box that says the same. */
  function sameRowElsewhere(el, levels, others) {
    var row = above(el, levels);
    var print = fingerprint(row);
    return others.some(function (e) {
      if (row.contains(e)) return false;
      var theirs = above(e, levels);
      return !!theirs && showing(e) && fingerprint(theirs) === print;
    });
  }
  /**
   * `~<levels up>.<fingerprint>` of the row of `el`: the box just below the closest one that also holds a look-alike. Where another row says the same,
   * the box round them both: the preview then stays only while nothing in it changed.
   */
  function rowMark(el, others) {
    var levels = Math.min.apply(null, others.map(function (e) {
      var n = 0;
      for (var p = el; p.parentElement && !p.parentElement.contains(e); p = p.parentElement) n++;
      return n;
    }));
    while (above(el, levels) !== document.body && sameRowElsewhere(el, levels, others)) levels++;
    return "~" + levels + "." + fingerprint(above(el, levels));
  }
  function rowIsThere(el, mark, board) {
    var read = /^~(\d+)\.[0-9a-f]{16}$/.exec(mark);
    var row = read && above(el, Number(read[1]));
    return !!row && "~" + read[1] + "." + fingerprint(row) === mark && !sameRowElsewhere(el, Number(read[1]), lookalikes(el, board));
  }
  /** The same surrounding words but for numbers: one that grew pushes a letter out of the start or the end that are kept (`surroundings`). */
  function nearly(was, is) {
    if (was.length < 32 && is.length < 32) return digits(was) === digits(is);
    return [[0, 16], [-16]].every(function (cut, end) {
      var x = digits(was.slice(cut[0], cut[1]));
      var y = digits(is.slice(cut[0], cut[1]));
      var n = Math.min(x.length, y.length);
      return end ? x.slice(x.length - n) === y.slice(y.length - n) : x.slice(0, n) === y.slice(0, n);
    });
  }

  /** The element of `target` in the document as it is now (this version), or none. `screen` is read once by a caller that asks for many. */
  function here(target, screen) {
    if (screen === undefined) read.clear();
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
    // A sorted or shortened list puts another row's copy of it at the same path. Where there was a double, its row must be the same one; a part without
    // words has only what stands round it and its label to tell it by; one whose double came later must be the only one with both.
    if (how === "path") {
      if (hadDouble(a)) {
        if (!rowIsThere(el, a.quote.prefix, target.board) || (!text && nameOf(el).slice(0, 80) !== target.name)) return none;
      } else {
        var others = twins(String).filter(function (e) { return e !== el; });
        if (screen === undefined) pins.forget();
        var matches = function (e) {
          var round = surroundings(e);
          if (text) return round[0] === a.quote.prefix && round[1] === a.quote.suffix;
          return others.length ? round[0] === a.quote.prefix && nameOf(e).slice(0, 80) === target.name : nearly(a.quote.prefix, round[0]) && digits(nameOf(e).slice(0, 80)) === digits(target.name);
        };
        var sure = (text && !others.length) || (matches(el) && !others.some(function (e) { return showing(e) && matches(e); }));
        if (screen === undefined) pins.forget();
        if (!sure) return none;
      }
    }
    return { el: el, how: how };
  }

  /**
   * The parts of `el`'s shape in `box`: its showing children of a tag (one wrapped on its own counts as its wrapper's place) that carry every class of `shape`. A part that got a
   * class of its own ("selected") is still one of them. A class with a dot in it is found piece by piece.
   */
  function partsIn(box, tag) {
    return Array.prototype.filter.call(box.children, function (el) {
      while (el.localName !== tag && el.children.length === 1) el = el.children[0];
      return el.localName === tag && showing(el);
    }).map(function (el) {
      while (el.localName !== tag) el = el.children[0];
      return el;
    });
  }
  function alikeIn(box, tag, shape) {
    var wanted = shape.slice(tag.length).split(".").filter(Boolean);
    return partsIn(box, tag).filter(function (el) {
      var has = shapeOf(el) + ".";
      return wanted.every(function (name) { return has.indexOf("." + name + ".") >= 0; });
    }).length;
  }

  /** `el` as a `Target` (P1.3), or null when it could not be found again: the edit is then refused. */
  function describe(el) { return onDelivered(function () { return describeNow(el); }); }
  function describeNow(el) {
    read.clear();
    var r = el.getBoundingClientRect();
    var a = pins.describe(el, r.left + r.width / 2, r.top + r.height / 2, true).anchor;
    var target = { anchor: a, name: nameOf(el).slice(0, 80), board: boardName(el), shape: shapeOf(el), screen: screenNow(), view: { w: window.innerWidth, h: window.innerHeight } };
    var alike = el.parentElement ? alikeIn(el.parentElement, el.localName, target.shape) : 0;
    if (alike) target.alike = alike;
    var others = lookalikes(el, target.board).filter(showing);
    if (!a.text) {
      a.quote = { exact: "", prefix: others.length ? rowMark(el, others) : surroundings(el)[0], suffix: others.length ? "+" : "" };
      pins.forget();
    } else if (others.length) a.quote = { exact: "", prefix: rowMark(el, others), suffix: "" };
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

  return { describe: describe, ref: ref, findRef: findRef, sig: sig, nameOf: nameOf, deliveredName: deliveredName, here: here, next: next, partsIn: partsIn, alikeIn: alikeIn, shapeOf: shapeOf, screen: screenNow, forget: forget, showing: showing, asDelivered: function (wrap) { onDelivered = wrap; } };
}
/* eslint-enable */
