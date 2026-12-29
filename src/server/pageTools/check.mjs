// What became of each sent change on the NEXT version (technical plan P1.6, spec §7.7). The app loads that version in a hidden frame and sends `{ mantaCheck }`; this sets each change's
// screen through the page's declared choices, finds the element with the engine's `next`, measures it and answers `{ checked }` with facts. The verdict is the box's (`outcomeOf`).
// A FALSE "BUILT" IS NEVER ACCEPTED: whatever can't be told is left out or null, which reads as "Not placed".
//
// It also gives the pins their finder for the markers of those changes on the version a person looks at (a mark's `find`).
//
// One self-contained factory (turned to text into the page): it touches nothing but its arguments. It never throws into the page: a failure sends no answer, and the app says so.

/* eslint-disable */
export function checkKit(window, document, parent, pins, kit, locate, parts) {
  var BOARD = "data-manta-board";
  var latest = 0;

  function collapse(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
  function list(sel, root) { try { return Array.prototype.slice.call(root.querySelectorAll(sel)); } catch (x) { return []; } }

  /** The engine's answer, only when a person can see what it found. */
  function find(job) {
    var hit = locate.next(job.target, job.edits, job.id);
    return hit.el && locate.showing(hit.el) ? hit : { el: null, how: "none" };
  }
  pins.finder(find);

  /** The size in the page's own pixels: the boards' zoom is not part of it. */
  function sizeOf(el) {
    if (typeof el.offsetWidth === "number") return { w: el.offsetWidth, h: el.offsetHeight };
    var board = el.closest("[" + BOARD + "]");
    var zoom = board && board.offsetWidth ? board.getBoundingClientRect().width / board.offsetWidth : 1;
    var r = el.getBoundingClientRect();
    return { w: r.width / zoom, h: r.height / zoom };
  }
  /** At most 1,000 characters; a longer text never reads as the asked one. */
  function textOf(el) {
    var t = collapse(el.textContent);
    return t.length > 1000 ? t.slice(0, 999) + "…" : t;
  }

  // ---- a move: the asked neighbours among the parts both versions have

  /** `true`, `false`, or null where the neighbours can't tell. `asked` and `now` are the other parts of a container, `at` and `nowAt` where ours stands among them. */
  function neighbours(asked, at, now, nowAt, renamed, inPlace) {
    var ids = {};
    asked.forEach(function (s) { if (s.id) ids[s.id] = now.some(function (n) { return n.id === s.id; }); });
    function key(s) {
      if (s.id && ids[s.id]) return "#" + s.id;
      var words = s.tag + "\n" + collapse(s.text);
      return renamed.has(words) ? renamed.get(words) : words;
    }
    var a = asked.map(key);
    var b = now.map(key);
    function among(keys, other) { return keys.filter(function (k) { return other.indexOf(k) >= 0; }); }
    function count(keys, k) { return keys.filter(function (x) { return x === k; }).length; }
    // none of the asked neighbours is in the box the stored path leads to: nothing says it is the asked one (the path may now mean another)
    if (inPlace && a.length && !among(a, b).length) return null;
    var sides = [
      [among(a.slice(0, at), b).pop(), among(b.slice(0, nowAt), a).pop()],
      [among(a.slice(at), b)[0], among(b.slice(nowAt), a)[0]],
    ];
    if (sides.some(function (s) { return s[0] !== s[1]; })) return false;
    // an asked neighbour is missing while there is a part nobody asked about: it may be that neighbour, reworded
    var missing = [a[at - 1], a[at]].some(function (k) { return k !== undefined && b.indexOf(k) < 0; });
    if (missing && b.some(function (k) { return a.indexOf(k) < 0; })) return null;
    // alike neighbours are told apart by how many of them stand on each side
    var verdict = true;
    sides.forEach(function (s) {
      var k = s[0];
      if (k === undefined || (count(a, k) === 1 && count(b, k) === 1) || verdict === null) return;
      if (count(a, k) !== count(b, k)) verdict = null;
      else if (count(a.slice(0, at), k) !== count(b.slice(0, nowAt), k)) verdict = false;
    });
    return verdict;
  }
  function placed(el, place, renamed) {
    var now = parts.placeOf(el);
    if (!now) return { ok: null, words: "somewhere else" };
    var into = locate.findRef(place.to.in);
    if (!into || !locate.showing(into)) return { ok: null, words: now.words };
    function others(order, at) { return order.filter(function (s, i) { return i !== at; }); }
    var asked = others(place.order, place.at);
    var at = locate.findRef(now.slot.in) === into;
    var verdict = neighbours(asked, place.at, others(now.order, now.at), now.at, renamed, at);
    if (at) return { ok: verdict, words: now.words };
    // among exactly the asked neighbours but not at the stored path: the path may stand for another box now
    return { ok: asked.length && verdict === true ? null : false, words: now.words };
  }

  // ---- a delete

  /** Where a deleted part stood: its container, what shows in its board, and whether its own words are still there. Null when the container is not found. */
  function around(target) {
    var a = target.anchor;
    var roots = target.board === null ? [document.body] : list("[" + BOARD + "]", document).filter(function (b) { return String(b.getAttribute(BOARD)).slice(0, 60) === target.board; });
    var cut = a.path.lastIndexOf(" > ");
    var boxes = cut < 0 ? roots : list(a.path.slice(0, cut), document);
    if (!roots.length || boxes.length !== 1) return null;
    var box = boxes[0];
    if (!locate.showing(box) || !roots.some(function (r) { return r.contains(box); })) return null;
    var left = [];
    roots.forEach(function (r) { left = left.concat([r], list("*", r)); });
    left = left.filter(locate.showing);
    var worded = a.text && left.some(function (el) { return reads(el).slice(0, 120) === a.text; });
    // (no `exact` in the quote of a part with words: several had them, and words still there say nothing)
    var own = !!a.text && !!a.quote.exact;
    var still = own && (worded || digits(reads(box)).indexOf(digits(a.text)) >= 0);
    return { box: box, left: left, worded: worded, still: still };
  }
  /**
   * Whether the element that was not found is really gone, not reworded. Its container is there, and:
   * - it was the only one of its shape there: no part of its shape is left in its board, the container holds fewer of its tag than the stored path counted, and its words show
   *   nowhere in the board;
   * - it was one of several (`target.alike`): the container holds fewer of them, by at least as many as the deletes there that may claim that drop (`claims`), and its words
   *   show neither as a part of the board nor anywhere in the container, numbers aside. Where several had the same words, only the drop in number can tell.
   */
  function fewer(target, claims) {
    var a = target.anchor;
    var at = /:nth-of-type\((\d+)\)$/.exec(a.path);
    var seen = around(target);
    if (!seen) return false;
    var box = seen.box;
    if (target.alike > 1) {
      var now = locate.alikeIn(box, a.tag, target.shape);
      // none of its shape left while parts of its tag are: the list may only have been restyled
      return !seen.still && now <= target.alike - claims && (now > 0 || !locate.partsIn(box, a.tag).length);
    }
    var same = seen.worded || seen.left.some(function (el) { return locate.shapeOf(el) === target.shape; });
    return !same && locate.partsIn(box, a.tag).length < (at ? Number(at[1]) : 1);
  }
  function reads(el) { return collapse(el.innerText != null ? el.innerText : el.textContent); }
  function digits(s) { return s.replace(/\d+/g, "#"); }
  /** The same container and shape: deletes that the one drop in number has to account for together. */
  function listOf(target) { return JSON.stringify([target.board, target.anchor.path.slice(0, target.anchor.path.lastIndexOf(" > ")), target.shape]); }

  function measure(job, hit, claims, renamed) {
    var out = { id: job.id, how: hit.how };
    var edits = job.edits || {};
    if (!hit.el) {
      if (edits.gone) out.fewer = fewer(job.target, claims.get(listOf(job.target)));
      return out;
    }
    if (edits.size) out.size = sizeOf(hit.el);
    if (edits.text) out.text = textOf(hit.el);
    if (edits.place) out.place = placed(hit.el, edits.place, renamed);
    return out;
  }

  // ---- the app's message

  function guard(fn) {
    return function (arg) {
      try {
        fn(arg);
      } catch (x) {
        window.console.warn("manta: this page could not be checked");
      }
    };
  }
  function frames(fn) { window.requestAnimationFrame(function () { window.requestAnimationFrame(fn); }); }

  function run(seq, views, jobs) {
    var turn = ++latest;
    function stale() { return turn !== latest; }
    // the screen the page opened on: what a change says nothing about goes back to it after another change's screen
    var opened = kit.screen(views);
    var groups = new window.Map();
    // a neighbour that was also reworded is the same part under either text
    var renamed = new window.Map();
    var results = [];
    jobs.forEach(function (job) {
      // a note on the whole page: there is no element to measure
      if (job.target === null) return results.push({ id: job.id, how: "none" });
      var wanted = Object.assign({}, opened, pins.screenOf(job.target.screen));
      var key = JSON.stringify(Object.keys(wanted).sort().map(function (n) { return [n, wanted[n]]; }));
      if (!groups.has(key)) groups.set(key, { wanted: wanted, jobs: [] });
      groups.get(key).jobs.push(job);
      var text = job.edits && job.edits.text;
      var tag = job.target.anchor.tag + "\n";
      if (text) renamed.set(tag + collapse(text.from).slice(0, 40).trim(), tag + collapse(text.to).slice(0, 40).trim());
    });
    var queue = Array.from(groups.values());
    (function step() {
      var group = queue.shift();
      if (!group) return parent.postMessage({ checked: { seq: seq, results: results } }, "*");
      kit.restore(group.wanted, views, guard(function (failed) {
        frames(guard(function () {
          if (stale()) return;
          locate.forget();
          // on another screen than its own nothing is measured: whatever is there is not what was asked about
          if (failed.length) {
            group.jobs.forEach(function (job) { results.push({ id: job.id, how: "none", screenFailed: failed }); });
            return step();
          }
          var hits = group.jobs.map(find);
          // the deletes of each list that found nothing and whose words are gone: asked to delete two and left one fewer, neither is told to be gone
          var claims = new window.Map();
          group.jobs.forEach(function (job, i) {
            if (!job.edits || !job.edits.gone || hits[i].el) return;
            var seen = around(job.target);
            if (seen && !seen.still) claims.set(listOf(job.target), (claims.get(listOf(job.target)) || 0) + 1);
          });
          group.jobs.forEach(function (job, i) { results.push(measure(job, hits[i], claims, renamed)); });
          step();
        }));
      }), stale);
    })();
  }

  window.addEventListener("message", guard(function (e) {
    if (e.source !== parent) return;
    var m = e.data && typeof e.data === "object" ? e.data.mantaCheck : null;
    if (!m || typeof m !== "object" || m.v !== 1 || typeof m.seq !== "number" || !Array.isArray(m.jobs) || m.jobs.length > 100) return;
    var jobs = m.jobs.map(function (j) { return j && typeof j.id === "string" && j.target === null ? { id: j.id, target: null, edits: null } : pins.jobOf(j); }).filter(Boolean);
    var start = guard(function () { run(m.seq, pins.viewsOf(m.views), jobs); });
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
  }));
}
/* eslint-enable */
