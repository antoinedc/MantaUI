// The in-page script of pinned feedback (HTML artifacts step 4, spec docs/superpowers/specs/2026-12-20-html-artifacts-proposal.md §2, §3, §4.D). The box adds it to a PAGE it serves to the app's frame
// (`/artifact-pages/<id>`, never to a widget and never to the shared public copy), as the FIRST thing in <head>, so that its listeners are the first in line.
//
// What it does, and nothing else:
//   - `{ mantaPins: { mode, show, marks, reveal } }` from the app (accepted only from `parent`) turns adding a note (`mode`) on or off, says whether the person's notes are open (`show`: the markers are drawn, the page
//     works as usual) and which spots to draw. The script resolves each mark in THIS document (the agent's
//     marked id, else, on the version the pin was made on, its path, else its text quote) and draws numbered markers (buttons, in a closed shadow root, so they are in the tab order and the page's CSS can't reach them)
//     and a dashed outline round each marked spot. It answers `{ placed: { results: [{ key, how, x, y }] } }`: where each mark was found (`how`: "id", "path", "quote", or "none" = not placed).
//   - while the markers are drawn, the person's Esc is `{ esc: true }` and does not reach the page: the app goes back one step (note, then adding or the list). With no notes open Esc is the page's.
//   - in Comment mode a click does not reach the page: its own handlers and its links never run (`click`, `mousedown`, `pointerdown`, … are stopped in the capture phase of `window`, before any listener the page
//     added later; Enter and Space on a focused control too). A real click (`isTrusted`) is reported as `{ pin: { x, y, rect, anchor } }`: where, and the element under it: its marked id, its tag, a short CSS path, the
//     first 120 characters of its text, a text quote (exact, prefix, suffix: at most 32 characters each) and the offset of the click inside the element.
//   - in Comment mode the pointer over the page is a crosshair.
//   - a marker pressed (or Enter on it) is `{ spot: { key, x, y } }`. `reveal` scrolls a mark into view and says the same.
// Every message has this fixed shape, and the app accepts them only from this frame's own window (`work/pageView.ts`). The script lives in the page's own realm, so a page can fake a pin position: that only
// misleads its own feedback, it reaches nothing of Manta.
//
// It is written as one self-contained function so that it is linted, typechecked-by-reading and run by the tests as it is: `PIN_SCRIPT` is that function's source in a <script> tag. It touches no global
// other than through its three arguments (`window`, `document`, `parent`).

/* eslint-disable */
export function pinFrame(window, document, parent) {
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
  var timer = 0;
  var observed = false;
  var cache = null;

  function collapse(s) { return String(s).replace(/\s+/g, " "); }
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function round(v) { return Math.round(v * 100) / 100; }
  function body() { return document.body || document.documentElement; }
  function say(m) { parent.postMessage(m, "*"); }
  function ours(e) { return !!host && typeof e.composedPath === "function" && e.composedPath().indexOf(host) >= 0; }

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
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      var hit = resolve(m);
      if (!hit.el) {
        results.push({ key: m.key, how: "none" });
        continue;
      }
      var at = placeOf(m, hit);
      results.push({ key: m.key, how: hit.how, x: round(at.x + 12), y: round(at.y + 12) });
      if (!show) continue;
      if (m.anchor.id || m.state === "ask") {
        var box = document.createElement("div");
        box.className = "box";
        box.style.cssText = "left:" + (at.rect.left + sx) + "px;top:" + (at.rect.top + sy) + "px;width:" + at.rect.width + "px;height:" + at.rect.height + "px";
        shadow.appendChild(box);
      }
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

  /** A marked spot nobody has written on, pressed (or asked for): it is the pin a click in the middle of its element would be. */
  function askPin(m) {
    var hit = resolve(m);
    if (!hit.el) return false;
    var r = hit.el.getBoundingClientRect();
    say({ pin: describe(hit.el, r.left + r.width / 2, r.top + r.height / 2) });
    return true;
  }

  function spotClick(e) {
    var b = e.currentTarget;
    var key = b.getAttribute("data-key");
    for (var i = 0; i < marks.length; i++) if (marks[i].key === key && marks[i].state === "ask" && askPin(marks[i])) return;
    var r = b.getBoundingClientRect();
    say({ spot: { key: key, x: round(r.left + 12), y: round(r.top + 12) } });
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
    if (window.ResizeObserver) new window.ResizeObserver(later).observe(document.documentElement);
    if (window.MutationObserver && document.body) new window.MutationObserver(later).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  }

  // ---- a pin: where the person clicked, and what is under it
  function describe(el, cx, cy) {
    cache = null;
    var spot = spotOf(el);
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
    return { x: round(cx), y: round(cy), rect: { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) }, anchor: anchor };
  }

  var STOPPED = ["click", "dblclick", "auxclick", "mousedown", "mouseup", "pointerdown", "pointerup", "contextmenu", "submit", "dragstart", "touchstart", "touchend"];
  function block(e) {
    if (!mode || ours(e)) return;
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
  function mark(m) {
    if (!m || typeof m !== "object" || typeof m.key !== "string" || typeof m.label !== "string" || !m.anchor || typeof m.anchor !== "object") return null;
    var q = m.anchor.quote;
    return {
      key: m.key.slice(0, 100),
      n: Number(m.n) || 0,
      state: typeof m.state === "string" ? m.state : "draft",
      fresh: m.fresh === true,
      label: m.label.slice(0, 160),
      anchor: {
        id: typeof m.anchor.id === "string" && m.anchor.id ? m.anchor.id : "",
        path: typeof m.anchor.path === "string" ? m.anchor.path : "",
        ox: Number(m.anchor.ox) || 0,
        oy: Number(m.anchor.oy) || 0,
        quote: q && typeof q.exact === "string" && typeof q.prefix === "string" && typeof q.suffix === "string" ? { exact: q.exact, prefix: q.prefix, suffix: q.suffix } : null,
      },
    };
  }
  window.addEventListener("message", function (e) {
    if (e.source !== parent) return;
    var d = e.data;
    if (!d || typeof d !== "object" || !d.mantaPins || typeof d.mantaPins !== "object") return;
    var p = d.mantaPins;
    mode = p.mode === true;
    show = mode || p.show === true;
    pointer();
    marks = [];
    if (Array.isArray(p.marks)) for (var j = 0; j < p.marks.length && marks.length < 200; j++) { var m = mark(p.marks[j]); if (m) marks.push(m); }
    watch();
    var results = render();
    say({ placed: { results: results } });
    var rv = p.reveal;
    if (rv && typeof rv === "object" && typeof rv.key === "string" && typeof rv.seq === "number" && rv.seq !== lastReveal) {
      lastReveal = rv.seq;
      for (var k = 0; k < marks.length; k++) {
        if (marks[k].key !== rv.key) continue;
        var hit = resolve(marks[k]);
        if (!hit.el) break;
        if (hit.el.scrollIntoView) hit.el.scrollIntoView({ block: "center" });
        render();
        if (marks[k].state === "ask") askPin(marks[k]);
        else {
          var at = placeOf(marks[k], hit);
          say({ spot: { key: rv.key, x: round(at.x + 12), y: round(at.y + 12) } });
        }
        break;
      }
    }
  });
}
/* eslint-enable */

/** The script as the box adds it: the function above, called with the frame's own `window`, `document` and `parent`. */
export const PIN_SCRIPT = `<script>(${pinFrame.toString()})(window,document,parent);</script>`;
