// The part of the in-page script that knows a page's declared controls (spec docs/superpowers/specs/2026-12-28-visual-mockups.md §4, §6): which screen is showing, and pressing one
// of the page's own controls with a check that the result can actually be SEEN. Added with the pin script (`pinScript.mjs`), to the same frame, and reused by whatever else presses a
// control later. One self-contained function (it is stringified into the page): it touches nothing but its two arguments.
//
// `views` is the app's copy of what the box read at delivery: `[{ name, values: [[value, result]] }]` ("" = no result named). Only a declared choice is ever read or pressed, only
// on a `select`, a button or a radio the page itself marked with that name; an action (no `data-manta-value`), an unmarked control and a link are never pressed.

/* eslint-disable */
export function viewsKit(window, document) {
  var WAIT = 600;
  var STEP = 50;
  var busy = false;

  /** A value as the box stored it (`pageViews.mjs` `clean`): control characters and any run of spaces, the non-breaking one included, are one space. */
  function same(s) {
    return String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  }

  /** Can a person see it: in the document and not hidden by `display`, `visibility` or `opacity` (its own or an ancestor's). */
  function showing(el) {
    if (!el || !el.isConnected) return false;
    // a wrapper with `display: contents` has no box of its own (`checkVisibility` says no): what it holds is what is seen
    if (window.getComputedStyle(el).display === "contents") return Array.prototype.some.call(el.children, showing);
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true });
    var first = window.getComputedStyle(el);
    if (first.visibility === "hidden" || first.visibility === "collapse") return false;
    for (var n = el; n && n.nodeType === 1; n = n.parentNode) {
      var s = window.getComputedStyle(n);
      if (s.display === "none" || s.opacity === "0") return false;
    }
    return true;
  }
  function resultShowing(name) {
    var all = document.querySelectorAll('[data-result~="' + name + '"]');
    for (var i = 0; i < all.length; i++) if (showing(all[i])) return true;
    return false;
  }
  function byName(list, name) {
    for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
  }
  function resultOf(choice, value) {
    for (var i = 0; i < choice.values.length; i++) if (choice.values[i][0] === value) return choice.values[i][1];
    return null;
  }
  /** `result` is showing and no other result of this choice is. */
  function alone(choice, result) {
    if (!resultShowing(result)) return false;
    for (var i = 0; i < choice.values.length; i++) {
      var other = choice.values[i][1];
      if (other && other !== result && resultShowing(other)) return false;
    }
    return true;
  }

  /** More than one value of this choice names `result`: seeing it doesn't say which one is chosen. */
  function shared(choice, result) {
    var n = 0;
    for (var i = 0; i < choice.values.length; i++) if (choice.values[i][1] === result) n++;
    return n > 1;
  }
  /** `value` is what a person sees: its result alone, and, for a shared result, not another value on the control. */
  function reached(choice, value, result) {
    if (!alone(choice, result)) return false;
    if (!shared(choice, result)) return true;
    var own = held(choice.name);
    return own === null || own === value;
  }

  function members(name) {
    return document.querySelectorAll('[data-manta-control="' + name + '"]');
  }
  function isRadio(el) { return el.localName === "input" && el.type === "radio"; }
  function pressable(el) {
    if (el.localName === "button" || isRadio(el) || (el.localName === "input" && el.type === "button")) return true;
    var role = el.getAttribute("role");
    return el.localName !== "a" && el.localName !== "input" && (role === "button" || role === "radio" || role === "tab");
  }
  /** What the control itself holds (only ever its claim): a select's value, or the option button or radio marked as chosen. */
  function held(name) {
    var all = members(name);
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.localName === "select") return same(el.value);
      var value = el.getAttribute("data-manta-value");
      if (value === null) continue;
      value = same(value);
      var current = el.getAttribute("aria-current");
      if ((isRadio(el) && el.checked) || el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-selected") === "true" || (current && current !== "false")) return value;
    }
    return null;
  }
  /** The value of a choice that is on screen, or null when it can't be told. A value that names a result is told by what is SHOWING, never by what the control reads. */
  function current(choice) {
    var seen = [];
    for (var i = 0; i < choice.values.length; i++) if (choice.values[i][1] && resultShowing(choice.values[i][1])) seen.push(choice.values[i][0]);
    if (seen.length === 1) return seen[0];
    var value = held(choice.name);
    if (value === null || resultOf(choice, value) === null) return null;
    if (seen.length) return seen.indexOf(value) >= 0 ? value : null;
    return resultOf(choice, value) ? null : value;
  }
  /** The screen now: `{ choice: value }` for every declared choice that can be told. */
  function screen(views) {
    var out = {};
    for (var i = 0; i < views.length; i++) {
      var value = current(views[i]);
      if (value !== null) out[views[i].name] = value;
    }
    return out;
  }
  /** The control that offers `value`, and for a select the option's own value to set. */
  function controlFor(name, value) {
    var all = members(name);
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.disabled) continue;
      if (el.localName === "select") {
        for (var j = 0; j < el.options.length; j++) if (same(el.options[j].value) === value && !el.options[j].disabled) return { el: el, raw: el.options[j].value };
      } else if (pressable(el) && el.getAttribute("data-manta-value") !== null && same(el.getAttribute("data-manta-value")) === value) return { el: el };
    }
    return null;
  }
  function insideControl(node, name) {
    for (var n = node; n; n = n.parentNode) if (n.nodeType === 1 && (n.getAttribute("data-manta-control") === name || n.hasAttribute("data-manta-pins"))) return true;
    return false;
  }

  /**
   * Press one value of a declared choice through the page's own control, then say what a person can see, within 600 ms:
   * "done", "changed" (no result named; something changed outside the control), "not-done", "already", "selected" (no result named, already chosen) or "nothing" (no such control).
   * Without `sight` (a note reopening its screen) "seen" is what the page's styles say. With it (a voice press, `press.mjs`), `sight(result, there, first, done)` also asks whether a
   * person can really see it, before the press (`first`) and after.
   */
  function press(choice, value, say, sight) {
    var result = resultOf(choice, value);
    if (result === null) return say("nothing");
    if (!result && held(choice.name) === value) return say("selected");
    if (!(result && alone(choice, result) && !(shared(choice, result) && held(choice.name) !== value))) return set();
    if (!sight) return say("already");
    sight(result, function () { return alone(choice, result); }, true, function (seen) { if (seen) say("already"); else set(); });
    function set() {
      var found = controlFor(choice.name, value);
      if (!found) return say("nothing");
      var el = found.el;
      perform(choice.name, !result, function () {
        if (el.localName === "select") {
          el.value = found.raw;
          el.dispatchEvent(new window.Event("input", { bubbles: true }));
          el.dispatchEvent(new window.Event("change", { bubbles: true }));
        } else el.click();
      }, function () { return reached(choice, value, result); }, function (ok) {
        say(ok ? (result ? "done" : "changed") : "not-done");
      }, result && sight && function (there, done) { sight(result, there, false, done); });
    }
  }

  /** Run `go`, then look for up to 600 ms: for `seen()` (through `look`, when given), or (`watch`, no result named) for a change outside the control `name`. */
  function perform(name, watch, go, seen, say, look) {
    var changed = false;
    function note(records) {
      for (var i = 0; i < records.length; i++) if (!insideControl(records[i].target, name)) changed = true;
    }
    var watcher = watch && window.MutationObserver ? new window.MutationObserver(note) : null;
    if (watcher) watcher.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    busy = true;
    try {
      go();
    } finally {
      busy = false;
    }
    if (look) return look(seen, say);
    var waited = 0;
    (function check() {
      if (watcher) note(watcher.takeRecords());
      var ok = watch ? changed : seen();
      if (!ok && waited < WAIT) {
        waited += STEP;
        return window.setTimeout(check, STEP);
      }
      if (watcher) watcher.disconnect();
      say(ok);
    })();
  }

  /** A declared action's button: marked without a value, enabled and in sight. */
  function buttonFor(name) {
    var all = members(name);
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.getAttribute("data-manta-value") === null && pressable(el) && !isRadio(el) && !el.disabled && showing(el)) return el;
    }
    return null;
  }
  /** `result` is showing and, when it belongs to a choice, no other result of that choice is. */
  function arrived(result, views) {
    if (!resultShowing(result)) return false;
    return views.every(function (choice) {
      return !choice.values.some(function (v) { return v[1] === result; }) || alone(choice, result);
    });
  }

  /** Press a declared action (`{ name, shows }`) through the page's own button: "done", "changed", "not-done", "already" or "nothing", as `press` says them. */
  function act(action, views, say, sight) {
    var result = action.shows;
    function there() { return arrived(result, views); }
    if (!(result && there())) return go();
    if (!sight) return say("already");
    sight(result, there, true, function (seen) { if (seen) say("already"); else go(); });
    function go() {
      var el = buttonFor(action.name);
      if (!el) return say("nothing");
      perform(action.name, !result, function () { el.click(); }, there, function (ok) {
        say(ok ? (result ? "done" : "changed") : "not-done");
      }, result && sight && function (seen, done) { sight(result, seen, false, done); });
    }
  }

  /** Put a note's screen back, one choice after another; `done` gets the names of the choices that could not be set. Synchronous when nothing needs pressing. Once `stale()` says
   *  something else was opened, nothing more is pressed. */
  function restore(wanted, views, done, stale) {
    var names = Object.keys(wanted);
    var failed = [];
    var at = 0;
    (function next() {
      if (stale()) return;
      if (at >= names.length) {
        // a later press may have undone an earlier one
        for (var i = 0; i < names.length; i++) {
          var choice = byName(views, names[i]);
          if (failed.indexOf(names[i]) >= 0 || !choice) continue;
          var result = resultOf(choice, wanted[names[i]]);
          var value = held(names[i]);
          if (result ? !reached(choice, wanted[names[i]], result) : value !== null && value !== wanted[names[i]]) failed.push(names[i]);
        }
        return done(failed);
      }
      var name = names[at++];
      var c = byName(views, name);
      if (!c) {
        failed.push(name);
        return next();
      }
      press(c, wanted[name], function (verdict) {
        if (verdict === "not-done" || verdict === "nothing") failed.push(name);
        next();
      });
    })();
  }

  /** Is the page showing another screen than `wanted`: some declared choice of it is not (or can't be told to be) on the value it names. */
  function elsewhere(wanted, views) {
    var now = screen(views);
    var names = Object.keys(wanted);
    for (var i = 0; i < names.length; i++) if (byName(views, names[i]) && now[names[i]] !== wanted[names[i]]) return true;
    return false;
  }

  return { screen: screen, press: press, act: act, restore: restore, showing: showing, elsewhere: elsewhere, pressing: function () { return busy; }, wait: WAIT, step: STEP };
}
/* eslint-enable */
