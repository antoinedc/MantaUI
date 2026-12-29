// One press of a declared control, asked by the app for a voice call (spec docs/superpowers/specs/2026-12-29-mockups-by-voice-technical.md §2.5): `{ mantaPress: { v, seq, ageMs, views, actions, press } }`
// from the app, one answer `{ pressed: { seq, verdict, choice? } }` (`choice` with "needs" only). Nothing is pressed when the page was loaded or used by a person less than `ageMs` ago (the age of the
// words that asked), while a text is being typed in place, or before an action's prerequisite; "done" and "already" are only said of a result with some visible area, and a result that
// can't be seen, even once the view has moved to it, is pressed for.
//
// One self-contained function (it is stringified into the page by `index.mjs`, last): it touches nothing but its arguments.

/* eslint-disable */
export function pressKit(window, document, parent, canvas, tools, kit) {
  var NAME = /^[a-z][a-z0-9-]{0,39}$/;
  var loadedAt = window.performance.now();
  var usedAt = -Infinity;

  window.addEventListener("load", function () { loadedAt = window.performance.now(); });
  // a person's own use of the page: not this script's presses, and not a press on our own pieces (the boards' names, the pins' markers)
  function used(e) {
    if (!e.isTrusted || kit.pressing() || canvas.ours(e)) return;
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    var path = e.composedPath();
    for (var i = 0; i < path.length; i++) if (path[i].nodeType === 1 && path[i].hasAttribute("data-manta-pins")) return;
    usedAt = window.performance.now();
  }
  ["click", "input", "change", "keydown"].forEach(function (type) { window.addEventListener(type, used, true); });

  function text(s) { return typeof s === "string" && s.length <= 80; }
  function name(s) { return typeof s === "string" && NAME.test(s); }
  /** `{ name, shows, when: [[choice, value]] }` in that form, else null. */
  function actionOf(a) {
    if (!a || typeof a !== "object" || !name(a.name) || !(a.shows === "" || name(a.shows)) || !Array.isArray(a.when) || a.when.length > 8) return null;
    var fine = a.when.every(function (w) { return Array.isArray(w) && name(w[0]) && text(w[1]); });
    return fine ? { name: a.name, shows: a.shows, when: a.when.map(function (w) { return [w[0], w[1]]; }) } : null;
  }
  function viewsOf(list) {
    if (!Array.isArray(list) || list.length > 8) return null;
    var fine = list.every(function (c) {
      return c && typeof c === "object" && name(c.name) && Array.isArray(c.values) && c.values.length <= 64 &&
        c.values.every(function (v) { return Array.isArray(v) && text(v[0]) && (v[1] === "" || name(v[1])); });
    });
    return fine ? list : null;
  }
  /** The message's parts in the expected form, else null (then nothing is pressed and nothing answered: the app gives up by itself). */
  function read(m) {
    if (!m || typeof m !== "object" || m.v !== 1 || !(m.seq >= 0 && m.seq % 1 === 0) || !(typeof m.ageMs === "number" && m.ageMs >= 0)) return null;
    var views = viewsOf(m.views);
    var actions = Array.isArray(m.actions) && m.actions.length <= 32 ? m.actions.map(actionOf) : null;
    var p = m.press;
    if (!views || !actions || actions.indexOf(null) >= 0 || !p || typeof p !== "object") return null;
    var fine = p.kind === "value" ? name(p.choice) && text(p.value) : p.kind === "action" && name(p.action);
    return fine ? { seq: m.seq, ageMs: m.ageMs, views: views, actions: actions, press: p } : null;
  }
  function named(list, n) {
    for (var i = 0; i < list.length; i++) if (list[i].name === n) return list[i];
    return null;
  }

  // ---- in sight
  // The page's styles say a result is there; only the browser says a person can see it (`IntersectionObserver`: clipping and scrolling boxes, the window, transforms).
  function results(result) {
    return Array.prototype.filter.call(document.querySelectorAll('[data-result~="' + result + '"]'), kit.showing);
  }
  /** What to look at for `el`: itself, or its shown children when it has no area of its own (a `display: contents` wrapper). */
  function parts(el) {
    var r = el.getBoundingClientRect();
    if ((r.width && r.height) || !el.children.length) return [el];
    return flat(Array.prototype.filter.call(el.children, kit.showing));
  }
  function flat(list) { return Array.prototype.concat.apply([], Array.prototype.map.call(list, parts)); }
  /** Moved off the boards' canvas, or behind it in Full size. An element around the canvas is neither: it holds it. */
  function offBoards(el) {
    var box = canvas.clip(el);
    if (!box || el.contains(canvas.info().cv)) return false;
    var r = el.getBoundingClientRect();
    return r.right < box.left || r.left > box.right || r.bottom < box.top || r.top > box.bottom;
  }
  function clips(overflow) { return overflow === "hidden" || overflow === "clip"; }
  /** Scroll to `el` as far as a person could: a box that only clips is put back where it was, at once (a smooth one would still show the result at the next look). */
  function bring(el) {
    var root = document.documentElement;
    var held = [];
    for (var n = el.parentNode; n && n.nodeType === 1; n = n.parentNode) {
      var s = window.getComputedStyle(n);
      // the window takes the body's overflow when the root has none
      if (n === root && s.overflowX !== "hidden" && s.overflowX !== "clip" && s.overflowY !== "hidden" && s.overflowY !== "clip" && document.body) s = window.getComputedStyle(document.body);
      if (clips(s.overflowX)) held.push([n, "scrollLeft", "left", n.scrollLeft]);
      if (clips(s.overflowY)) held.push([n, "scrollTop", "top", n.scrollTop]);
    }
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    held.forEach(function (h) {
      if (h[0][h[1]] === h[3]) return;
      var to = { behavior: "instant" };
      to[h[2]] = h[3];
      h[0].scrollTo(to);
    });
  }
  /** Move the view to the result: the boards fitted back first, then the page and its scrolling boxes. */
  function move(result) {
    var found = flat(results(result));
    if (found.length && found.every(offBoards)) {
      canvas.refit();
      found = flat(results(result));
    }
    var target = found.filter(function (el) { return !offBoards(el); })[0];
    if (target && target.scrollIntoView) bring(target);
  }
  /** Is a transition or an animation that ends still running on one of these, or around it? */
  function animating(list) {
    return !!document.getAnimations && document.getAnimations().some(function (a) {
      var on = a.effect && a.effect.target;
      return !!on && a.playState === "running" && a.effect.getComputedTiming().endTime !== Infinity && list.some(function (el) { return on.contains(el); });
    });
  }
  /**
   * Wait up to 600 ms for the result to be there (`there()`) with some of it really visible, and say whether it is. The view is moved only once it has stopped moving and is still
   * out of sight (or, never stopping, at the end). `first` (nothing pressed yet): don't wait further once moving the view didn't help.
   * A window that isn't drawn gets no answer from the browser, so none is given here: the app gives up by itself.
   */
  function look(result, there, first, done) {
    var end = window.performance.now() + kit.wait;
    var last = null;
    var moved = false;
    function again() { window.setTimeout(check, kit.step); }
    function check() {
      var list = there() ? flat(results(result)) : [];
      if (!list.length) {
        last = null;
        return window.performance.now() >= end ? done(false) : again();
      }
      var observer = new window.IntersectionObserver(function (entries) {
        observer.disconnect();
        if (entries.some(function (e) { return e.intersectionRect.width * e.intersectionRect.height > 0 && !offBoards(e.target); })) return done(true);
        var late = window.performance.now() >= end;
        var at = entries.map(function (e) { var r = e.boundingClientRect; return [r.left, r.top, r.width, r.height].join(); }).join(";");
        var moving = (last !== null && at !== last) || animating(list);
        if (moving && !late) moved = false;
        else if (!moved && (late || last !== null)) {
          move(result);
          moved = true;
          last = null;
          return again();
        }
        last = at;
        if (late || (first && moved && !moving)) return done(false);
        again();
      });
      list.forEach(function (el) { observer.observe(el); });
    }
    check();
  }

  function run(m) {
    function say(verdict, choice) {
      var out = { seq: m.seq, verdict: verdict };
      if (choice !== undefined) out.choice = choice;
      parent.postMessage({ pressed: out }, "*");
    }
    var words = window.performance.now() - m.ageMs; // when the words that asked ended
    function refusal() { return loadedAt > words || usedAt > words ? "stale" : tools.typing() ? "typing" : null; }
    var no = refusal();
    if (no) return say(no);
    var p = m.press;
    function answer(verdict) { say(verdict === "nothing" ? "gone" : verdict); }
    // the first look takes a moment: a person may have used the page, or started typing, before the press that follows it
    function sight(result, there, first, done) {
      look(result, there, first, function (seen) {
        var no = first && !seen && refusal();
        if (no) return say(no);
        done(seen);
      });
    }
    if (p.kind === "value") {
      var choice = named(m.views, p.choice);
      var pair = choice && choice.values.filter(function (v) { return v[0] === p.value; })[0];
      if (!pair) return say("gone");
      return kit.press(choice, p.value, answer, sight);
    }
    var action = named(m.actions, p.action);
    if (!action) return say("gone");
    var on = kit.screen(m.views);
    for (var i = 0; i < action.when.length; i++) if (on[action.when[i][0]] !== action.when[i][1]) return say("needs", action.when[i][0]);
    kit.act(action, m.views, answer, sight);
  }

  window.addEventListener("message", function (e) {
    if (e.source !== parent || !e.data || typeof e.data !== "object") return;
    var m = read(e.data.mantaPress);
    if (m) run(m);
  });
}
/* eslint-enable */
