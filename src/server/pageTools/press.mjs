// One press of a declared control, asked by the app for a voice call (spec docs/superpowers/specs/2026-12-29-mockups-by-voice-technical.md §2.5): `{ mantaPress: { v, seq, ageMs, views, actions, press } }`
// from the app, one answer `{ pressed: { seq, verdict, choice? } }` (`choice` with "needs" only). Nothing is pressed when the page was loaded or used by a person less than `ageMs` ago (the age of the
// words that asked), while a text is being typed in place, or before an action's prerequisite; "done" and "already" are only said of a result that is in sight.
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
  function meets(r, box) { return r.right >= box.left && r.left <= box.right && r.bottom >= box.top && r.top <= box.bottom; }
  /** Does some part of `el` lie in `box`? An element without an area of its own (a `display: contents` wrapper) is where its shown children are. */
  function within(el, box) {
    var r = el.getBoundingClientRect();
    if ((r.width && r.height) || !el.children.length) return meets(r, box);
    return Array.prototype.some.call(el.children, function (child) { return kit.showing(child) && within(child, box); });
  }
  function screenBox() { return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }; }
  function results(result) {
    return Array.prototype.filter.call(document.querySelectorAll('[data-result~="' + result + '"]'), kit.showing);
  }
  /** Bring one element of the result into view if none of them is: the boards fitted back first, then the page scrolled. False when it still can't be seen. */
  function inSight(result) {
    var all = results(result);
    function onBoards(el) { var box = canvas.clip(el); return !box || within(el, box); }
    function seen(el) { return onBoards(el) && within(el, screenBox()); }
    if (all.some(seen)) return true;
    if (!all.some(onBoards)) {
      canvas.refit();
      all = results(result);
    }
    var target = all.filter(onBoards)[0];
    if (!target) return false;
    if (!within(target, screenBox()) && target.scrollIntoView) target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    return all.some(seen);
  }

  function run(m) {
    function say(verdict, choice) {
      var out = { seq: m.seq, verdict: verdict };
      if (choice !== undefined) out.choice = choice;
      parent.postMessage({ pressed: out }, "*");
    }
    var now = window.performance.now();
    if (now - loadedAt < m.ageMs || now - usedAt < m.ageMs) return say("stale");
    if (tools.typing()) return say("typing");
    var p = m.press;
    function answer(result) {
      return function (verdict) {
        if (verdict === "nothing") return say("gone");
        if ((verdict === "done" || verdict === "already") && !inSight(result)) return say("not-done");
        say(verdict);
      };
    }
    if (p.kind === "value") {
      var choice = named(m.views, p.choice);
      var pair = choice && choice.values.filter(function (v) { return v[0] === p.value; })[0];
      if (!pair) return say("gone");
      return kit.press(choice, p.value, answer(pair[1]));
    }
    var action = named(m.actions, p.action);
    if (!action) return say("gone");
    var on = kit.screen(m.views);
    for (var i = 0; i < action.when.length; i++) if (on[action.when[i][0]] !== action.when[i][1]) return say("needs", action.when[i][0]);
    kit.act(action, m.views, answer(action.shows));
  }

  window.addEventListener("message", function (e) {
    if (e.source !== parent || !e.data || typeof e.data !== "object") return;
    var m = read(e.data.mantaPress);
    if (m) run(m);
  });
}
/* eslint-enable */
