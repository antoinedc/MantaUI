// The editing engine (src/server/pageTools: locate, layer, parts) on real pages, in a real browser: the checks of the plan's task T3. No page loads the engine yet, so this is its only run.
//
//   node scripts/visual/page-engine.mjs                 Chromium (playwright's; CHROMIUM=<path> picks another)
//   xvfb-run -a -s "-screen 0 1600x1000x24" node scripts/visual/page-engine.mjs --electron      the app's own Electron
//   SEED=<n>   the seed of the random edits (printed)
//
// Each page is framed as the app frames it (`sandbox="allow-scripts"`), with the box's pin script and the three factories first in <head>, built from their text. Board marks are added in memory.
// Exits 1 on a failed check.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, _electron } from "playwright";
import { pinFrame } from "../../src/server/pinScript.mjs";
import { viewsKit } from "../../src/server/pageViewsScript.mjs";
import { withEarlyScript } from "../../src/server/framedHtml.mjs";
import { readPageViews } from "../../src/server/work/pageViews.mjs";
import { locateKit } from "../../src/server/pageTools/locate.mjs";
import { layerKit } from "../../src/server/pageTools/layer.mjs";
import { partsKit } from "../../src/server/pageTools/parts.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ELECTRON = process.argv.includes("--electron");
const SEED = Number(process.env.SEED) || 20261228;

const ENGINE = `<script>(function(w,d,p){var pins=(${pinFrame})(w,d,p,(${viewsKit})(w,d));if(!pins)return;var locate=(${locateKit})(w,d,pins);w.__engine={locate:locate,layer:(${layerKit})(w,d,locate),parts:(${partsKit})(w,d,locate)}})(window,document,parent)</script>`;

// `board`: what gets the mark. `screens`: how the page shows each of its screens. `redraw`: its own render.
// `refit`: the page's own "fit" button, for a page that sizes its canvas to what is on it. When it fits while previews show (seen with seed 777) the canvas keeps that zoom after they are gone,
// so it is pressed before each of the two readings that are compared. It writes the canvas's zoom only.
const press = (state) => `document.querySelector('#m-state [data-manta-value="${state}"]').click()`;
const PAGES = [
  { name: "freestyle", file: "docs/screens/servers/freestyle-mockup.html", board: ".win", screens: ["running", "full", "first", "idle"].map((s) => `load(${JSON.stringify(s)})`), redraw: "draw()" },
  { name: "asks", file: "docs/screens/asks/mockup.html", board: ".win", screens: ["S.v='home';render()", "S.v=null;S.show=false;render()", "S.v='home';render()"], redraw: "render()" },
  { name: "failed-tasks", file: "docs/screens/failed-tasks/mockup.html", board: "#app", screens: ["st.s=2;render()", "st.s=0;render()", "st.s=1;render()"], redraw: "render()" },
  // its script is closed to us: its own switch is how a screen is shown and how it is drawn again
  { name: "example", file: "docs/screens/visual-mockups/proposal.html", board: ".board", screens: ["ready", "full", "error"].map(press), redraw: press("ready"), refit: "document.querySelector('#zfit').click()" },
];

// ---- the page's side. Everything below `lib` runs inside the frame.

const lib = `
window.__t = {};
(function (t) {
  var E = window.__engine;
  t.E = E;
  t.frames = function (n) { return new Promise(function (ok) { (function go(i) { if (!i) return ok(); requestAnimationFrame(function () { go(i - 1); }); })(n || 3); }); };
  t.settle = async function () { await new Promise(function (ok) { setTimeout(ok, 250); }); await t.frames(3); };
  t.rng = function (seed) { var a = seed >>> 0; return function (n) { a = (a + 0x6D2B79F5) | 0; var x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) % n; }; };
  t.boards = function () { return Array.from(document.querySelectorAll("[data-manta-board]")); };
  /* every selectable part, outer first */
  t.parts = function () {
    var out = [];
    t.boards().forEach(function walk(el) { if (el.getClientRects().length) { out.push(el); E.parts.down(el).forEach(walk); } });
    return out;
  };
  /* failed-tasks numbers its radio groups anew on every redraw */
  t.markup = function () { return document.documentElement.outerHTML.replace(/name="g\\d+"/g, 'name="g"'); };
  t.rects = function () { return Array.from(document.body.querySelectorAll("*")).map(function (e) { var r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(","); }).join(";"); };
  /* the page's own redraws write to the console nothing; its clocks would make two readings differ, so a reading is taken twice */
  t.state = function () { return { markup: t.markup(), rects: t.rects() }; };
  t.differs = function (a, b) {
    if (a.markup !== b.markup) { var i = 0; while (a.markup[i] === b.markup[i]) i++; return "markup at " + i + ": " + JSON.stringify(a.markup.slice(i - 60, i + 60)) + " / " + JSON.stringify(b.markup.slice(i - 60, i + 60)); }
    if (a.rects !== b.rects) { var x = a.rects.split(";"), y = b.rects.split(";"), n = 0; for (var k = 0; k < x.length; k++) if (x[k] !== y[k]) n++; return n + " positions"; }
    return "";
  };

  /* one more random edit on the list (one change per element, as the app keeps it) */
  t.edit = function (rnd, list, parts) {
    for (var tries = 0; tries < 50; tries++) {
      var el = parts[rnd(parts.length)];
      var had = list.find(function (c) { return c.el === el; });
      var target = had ? had.target : E.locate.describe(el);
      if (!target) continue;
      var edits = had ? Object.assign({}, had.edits) : {};
      var kind = ["size", "place", "text", "gone", "size", "place", "text", "size"][rnd(8)];
      if (kind === "size") edits.size = { to: { w: 40 + rnd(300), h: 16 + rnd(80) } };
      else if (kind === "gone") { if (rnd(3)) continue; edits.gone = true; }
      else if (kind === "text") { if (el === t.ticking || el.children.length || !el.textContent.trim()) continue; edits.text = { from: target.anchor.text, to: "Words " + rnd(1000) }; }
      else {
        if (el.hasAttribute("data-manta-board") || had) continue;
        var other = parts[rnd(parts.length)], p = other.parentElement;
        if (other === el || el.contains(p) || el.closest("[data-manta-board]") !== other.closest("[data-manta-board]") || other.hasAttribute("data-manta-board")) continue;
        var into = E.locate.ref(p), before = E.locate.ref(other);
        if (!into || !before) continue;
        edits.place = { to: { in: into, before: rnd(4) ? before : null }, seq: list.length + 1 };
      }
      if (had) had.edits = edits; else list.push({ el: el, key: "c" + list.length, target: target, edits: edits });
      return true;
    }
    return false;
  };
  t.changes = function (list) { return list.map(function (c) { return { key: c.key, target: c.target, edits: c.edits }; }); };
  t.random = async function (seed, count, first) {
    var rnd = t.rng(seed), list = (first || []).slice(), parts = t.parts(), made = 0, shown = 0;
    for (var i = 0; i < count; i++) {
      if (t.edit(rnd, list, parts)) made++;
      shown = E.layer.apply(t.changes(list)).filter(function (w) { return w.el; }).length;
      if (i % 25 === 24) await t.frames(1);
    }
    var where = E.layer.apply(t.changes(list));
    var wrong = where.filter(function (w, i) { return w.el && w.el !== list[i].el; }).length;
    return { list: list, made: made, shown: shown, listed: list.length, wrong: wrong };
  };
  /* the row an element is in (or is): the nearest thing with a sibling built like it */
  t.rowOf = function (el) {
    var shape = function (e) { return e.localName + "." + e.getAttribute("class"); };
    for (; el && !el.hasAttribute("data-manta-board"); el = el.parentElement) if (Array.prototype.some.call(el.parentElement.children, function (s) { return s !== el && shape(s) === shape(el) && s.getClientRects().length > 0; })) return el;
    return null;
  };
  t.swapped = function (el) {
    var row = t.rowOf(el);
    if (!row) return null;
    var p = row.parentElement, all = Array.from(p.children).filter(function (s) { return s.localName === row.localName && s.getAttribute("class") === row.getAttribute("class") && s.getClientRects().length > 0; });
    var other = all[(all.indexOf(row) + 1) % all.length];
    var swap = function (a, b) { var mark = document.createComment(""); a.before(mark); b.before(a); mark.replaceWith(b); };
    swap(row, other);
    return { truth: el, undo: function () { swap(row, other); } };
  };
  t.ours = function () { return Array.from(document.querySelectorAll("[style*=important]")); };
})(window.__t);
`;

/** 200 random edits, then none. `between` happens to the page while they show; the baseline is the page after the same, without them. */
const roundTrip = async ([seed, between, noMoveBefore, refit]) => {
  const t = window.__t;
  const E = t.E;
  if (noMoveBefore) delete Element.prototype.moveBefore;
  const moveBefore = "moveBefore" in Element.prototype;
  const tick = (by) => {
    const el = window.__ticked;
    el.firstChild.data = el.firstChild.data.replace(/\d+/, (n) => String(Number(n) + by));
    return el;
  };
  const act = async () => {
    if (between.kind === "redraw") (0, eval)(between.code);
    if (between.kind === "tick") tick(1);
    await t.settle();
  };
  await t.settle();
  if (between.kind === "redraw") await act();
  // a clock or a count: the first selectable words with a number in them. It gets a size edit of its own, first
  const first = [];
  if (between.kind === "tick") {
    for (const el of t.parts()) {
      // (one that reads like no other once the numbers are out: among several that do, a ticked one waits, by design)
      const masked = (e) => e.localName + e.getAttribute("class") + e.textContent.replace(/\d+/g, "#");
      if (el.children.length || !/\d/.test(el.textContent) || Array.from(el.closest("[data-manta-board]").querySelectorAll(el.localName)).filter((e) => masked(e) === masked(el)).length > 1) continue;
      const target = E.locate.describe(el);
      if (!target) continue;
      window.__ticked = el;
      t.ticking = el;
      first.push({ el, key: "tick", target, edits: { size: { to: { w: 200 } } } });
      break;
    }
  }
  const fit = async () => {
    if (refit) (0, eval)(refit);
    await t.settle();
  };
  await fit();
  const base = t.state();
  await t.settle();
  const still = t.differs(base, t.state());
  const run = await t.random(seed, 200, first);
  const changed = t.differs(base, t.state());
  let kept = null;
  if (between.kind !== "none") await act();
  if (between.kind === "tick") kept = !!window.__ticked.style.getPropertyPriority("width");
  E.layer.apply([]);
  await fit();
  // back to the number the baseline had: nothing of a preview may be left
  if (between.kind === "tick") {
    tick(-1);
    await t.settle();
  }
  return { made: run.made, shown: run.shown, listed: run.listed, wrong: run.wrong, changed: !!changed, still, moveBefore, kept, left: t.differs(base, t.state()) };
};

/** describe then here, on every selectable part of every screen. */
const describeAll = async (screens) => {
  const t = window.__t;
  let parts = 0, refused = 0, wrong = 0, noName = 0;
  const names = [];
  for (let i = 0; i < screens.length; i++) {
    (0, eval)(screens[i]);
    await t.settle();
    for (const el of t.parts()) {
      parts++;
      const name = t.E.locate.nameOf(el);
      if (!name.trim()) noName++;
      if (!i) names.push(name);
      const target = t.E.locate.describe(el);
      if (!target) refused++;
      else if (t.E.locate.here(target).el !== el) wrong++;
    }
  }
  return { parts, refused, wrong, noName, names };
};

/** Size edits made on one screen, applied on every other one: which elements get them there, and whether they come back. */
const acrossScreens = async (screens) => {
  const t = window.__t;
  const collapse = (s) => s.replace(/\s+/g, " ").trim().slice(0, 120).replace(/\d+/g, "#");
  let edits = 0, elsewhere = 0, violations = 0, containers = 0, back = 0;
  const examples = [];
  for (let a = 0; a < screens.length; a++) {
    (0, eval)(screens[a]);
    await t.settle();
    const made = [];
    for (const el of t.parts()) {
      const target = t.E.locate.describe(el);
      if (target) made.push({ key: "s" + made.length, target, edits: { size: { to: { w: 33 } } }, was: el, region: el.closest("[data-result]")?.getAttribute("data-result") ?? null });
    }
    const first = t.E.layer.apply(made.map(({ key, target, edits }) => ({ key, target, edits }))).filter((w) => w.el).length;
    edits += first;
    for (let b = 0; b < screens.length; b++) {
      if (screens[b] === screens[a]) continue;
      t.E.layer.apply([]);
      (0, eval)(screens[b]);
      await t.settle();
      // what every element is on this screen, read before any preview changes the layout
      const is = new Map(t.parts().map((el) => [el, { text: collapse(el.innerText ?? el.textContent), name: t.E.locate.nameOf(el), holds: t.E.parts.down(el).length > 0, cls: [el.localName, ...(el.getAttribute("class") || "").split(/\s+/).filter(Boolean).sort()].join(".") }]));
      const where = t.E.layer.apply(made.map(({ key, target, edits }) => ({ key, target, edits })));
      where.forEach((w, i) => {
        const now = w.el && is.get(w.el);
        if (!now) return;
        elsewhere++;
        // the same thing: the same tag, and for something with no parts of its own the same words. A container may hold other things, or wear another state class.
        const m = made[i];
        const tag = now.cls.split(".")[0] !== m.target.anchor.tag;
        const other = tag || (now.holds ? now.cls !== m.target.shape && now.name !== m.target.name : now.text !== collapse(m.target.anchor.text));
        if (other) {
          violations++;
          if (examples.length < 6) examples.push(screens[a] + " → " + screens[b] + ": " + m.target.name + " on " + now.name + " " + now.cls);
        } else if (now.holds && now.name !== m.target.name) containers++;
      });
    }
    t.E.layer.apply([]);
    (0, eval)(screens[a]);
    await t.settle();
    back += first - t.E.layer.apply(made.map(({ key, target, edits }) => ({ key, target, edits }))).filter((w) => w.el).length;
    t.E.layer.apply([]);
  }
  return { edits, elsewhere, violations, containers, lost: back, examples };
};

/** A later version made by changing the page, one part at a time, and put back after. `next` must find that part or nothing. */
const laterVersion = async (seed) => {
  const t = window.__t;
  const L = t.E.locate;
  await t.settle();
  const rnd = t.rng(seed);
  const described = t.parts().filter((el) => !el.hasAttribute("data-manta-board")).map((el) => ({ el, target: L.describe(el) })).filter((d) => d.target);
  const sample = [];
  const pool = described.slice();
  while (sample.length < 120 && pool.length) sample.push(pool.splice(rnd(pool.length), 1)[0]);
  const leaf = (el) => !el.children.length && el.textContent.trim();
  const gone = (el, edits) => {
    const p = el.parentElement, after = el.nextSibling;
    el.remove();
    return { truth: null, edits, undo: () => p.insertBefore(el, after) };
  };
  const { rowOf, swapped } = t;
  const cases = {
    unchanged: (el) => ({ truth: el, undo() {} }),
    reworded: (el) => {
      if (!leaf(el)) return null;
      const had = el.textContent;
      el.textContent = "Entirely different words here";
      return { truth: el, undo: () => (el.textContent = had) };
    },
    "reworded as asked": (el, target) => {
      if (!leaf(el)) return null;
      const had = el.textContent;
      el.textContent = "Asked words " + had.trim().length;
      return { truth: el, edits: { text: { from: target.anchor.text, to: el.textContent } }, undo: () => (el.textContent = had) };
    },
    "moved (asked)": (el) => {
      const p = el.parentElement, after = el.nextSibling, up = p.closest("[data-manta-board]") === p ? p : p.parentElement;
      up.appendChild(el);
      return { truth: el, edits: { place: t.E.parts.placeOf(el) ?? {} }, undo: () => p.insertBefore(el, after) };
    },
    removed: (el) => gone(el, { size: { to: { w: 100 } } }),
    "removed (Delete asked)": (el) => gone(el, { gone: true }),
    // the neighbours it has now stand for the ones a move asked for: the hardest thing for a look-alike not to have
    "removed (Move asked)": (el) => gone(el, { place: t.E.parts.placeOf(el) ?? {} }),
    "a row added on top": (el) => {
      const row = rowOf(el);
      if (!row) return null;
      const more = row.cloneNode(true);
      // the new row says other things, as a real one does
      const walk = document.createTreeWalker(more, 4);
      for (let n; (n = walk.nextNode()); ) if (n.data.trim()) n.data = "New " + n.data.trim();
      [more, ...more.querySelectorAll("[aria-label]")].forEach((e) => e.hasAttribute("aria-label") && e.setAttribute("aria-label", "New " + e.getAttribute("aria-label")));
      row.parentElement.prepend(more);
      return { truth: el, undo: () => more.remove() };
    },
    "its row removed": (el) => {
      const row = rowOf(el);
      return row ? gone(row, { size: { to: { w: 100 } } }) : null;
    },
    "rows swapped": (el) => swapped(el),
    "two alike": (el) => {
      const twin = el.cloneNode(true);
      el.after(twin);
      return { truth: null, either: [el, twin], undo: () => twin.remove() };
    },
    "renamed classes": (el) => {
      const all = Array.from(el.closest("[data-manta-board]").querySelectorAll("[class]"));
      const had = all.map((e) => e.getAttribute("class"));
      // names added beside the old ones, so that the page still looks the same
      all.forEach((e) => e.setAttribute("class", e.getAttribute("class").replace(/\S+/g, "$& $&-v2")));
      return { truth: el, undo: () => all.forEach((e, i) => e.setAttribute("class", had[i])) };
    },
  };
  const out = {};
  for (const [name, make] of Object.entries(cases)) {
    const r = (out[name] = { tried: 0, found: 0, wrong: 0, examples: [] });
    for (const { el, target } of sample) {
      const made = make(el, target);
      if (!made) continue;
      r.tried++;
      const hit = L.next(target, made.edits ?? { size: { to: { w: 100 } } }, "chg_0000000000000000").el;
      if (hit && hit !== made.truth) {
        r.wrong++;
        if (r.examples.length < 3) r.examples.push(target.name + " → " + L.nameOf(hit) + (made.either?.includes(hit) ? " (one of the two)" : ""));
      } else if (hit) r.found++;
      made.undo();
    }
  }
  return out;
};

/** The page sorts or shortens its rows itself: a preview of a part of a row may wait, and never shows on another row's part. */
const sameVersionRows = async (seed) => {
  const t = window.__t;
  const L = t.E.locate;
  await t.settle();
  const described = t.parts().filter((el) => !el.hasAttribute("data-manta-board")).map((el) => ({ el, target: L.describe(el) })).filter((d) => d.target);
  const out = {};
  const cases = {
    "rows swapped": (el) => t.swapped(el),
    "its row removed": (el) => {
      const row = t.rowOf(el);
      if (!row) return null;
      const p = row.parentElement, after = row.nextSibling;
      row.remove();
      return { truth: null, undo: () => p.insertBefore(row, after) };
    },
  };
  for (const [name, make] of Object.entries(cases)) {
    const r = (out[name] = { tried: 0, found: 0, wrong: 0, examples: [] });
    for (const { el, target } of described) {
      const made = make(el);
      if (!made) continue;
      r.tried++;
      const hit = L.here(target).el;
      if (hit && hit !== made.truth) {
        r.wrong++;
        if (r.examples.length < 3) r.examples.push(target.name + " → " + L.nameOf(hit));
      } else if (hit) r.found++;
      made.undo();
    }
  }
  return out;
};

const timing = async (seed) => {
  const t = window.__t;
  await t.settle();
  const rnd = t.rng(seed), list = [], parts = t.parts();
  for (let i = 0; i < 2000 && list.length < 100; i++) t.edit(rnd, list, parts);
  const changes = t.changes(list);
  t.E.layer.apply(changes);
  const times = [];
  for (let i = 0; i < 21; i++) {
    await t.frames(1);
    const at = performance.now();
    t.E.layer.apply(changes);
    document.body.offsetHeight;
    times.push(performance.now() - at);
  }
  // where the time goes: finding (reading) alone
  t.E.layer.apply([]);
  const at = performance.now();
  const screen = t.E.locate.screen();
  list.forEach((c) => t.E.locate.here(c.target, screen));
  const find = performance.now() - at;
  return { changes: changes.length, parts: parts.length, elements: document.querySelectorAll("*").length, median: times.sort((a, b) => a - b)[10].toFixed(1), worst: times[20].toFixed(1), find: find.toFixed(1) };
};

// ---- the run

const FAULTING = `<!doctype html><body><div data-manta-board="A"><p id="p">Hello</p><button id="b" onclick="this.textContent='pressed'">Press</button></div>
<script>new MutationObserver(function(){var p=document.getElementById("p");if(p.getAttribute("style"))p.removeAttribute("style")}).observe(document.getElementById("p"),{attributes:true})</script></body>`;

// what none of the pages has: a counter that redraws while someone types in a moved panel, and a grid whose first item fills its row
const TYPING = `<!doctype html><body style="margin:0"><div data-manta-board="A"><div id="panel"><input id="q" oninput="n.textContent=this.value.length"><span id="n">0</span></div><div id="to"><p>Here</p></div></div>
<div data-manta-board="B" style="display:grid;grid-template-columns:200px 200px;gap:10px;width:410px"><div style="grid-column:1/-1;height:40px">All</div><div id="c1" style="height:60px">One</div><div id="c2" style="height:60px">Two</div><p id="p">Text</p></div></body>`;

// tables whose rows differ only in their first cell, too far from a row's buttons for the words around one to tell it
const rowsOf = (names, cells) => names.map((n) => `<tr><td>${n}</td>${cells}</tr>`).join("");
const SERVER = "<td>Ubuntu 24.04</td><td>2 vCPU</td><td>4 GB</td><td>running</td><td><button>Stop</button> <button>Delete</button></td>";
const PERSON = "<td>Member</td><td>Engineering</td><td>Active today</td><td><button>Edit</button> <button>Remove</button></td>";
const TABLES = "<!doctype html><body>" + [[["web-preview", "test-runner", "api-gateway"], SERVER], [["web-preview", "test-runner", "api-gateway", "mail-relay", "db-primary"], SERVER], [["Zoe Park", "Liam Ford", "Ana Ruiz", "Mo Chen", "Kit Vale"], PERSON]]
  .map(([names, cells], i) => `<div data-manta-board="${i}"><h3>Servers</h3><table><tbody>${rowsOf(names, cells)}</tbody></table><p>Foot</p></div>`).join("");

const pageOf = (p) => withEarlyScript(p.html ?? fs.readFileSync(path.join(ROOT, p.file), "utf8"), ENGINE);
const server = http.createServer((req, res) => {
  const [, kind, name] = req.url.split("/");
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (kind === "host") return res.end(`<!doctype html><body style="margin:0"><iframe sandbox="allow-scripts" src="/page/${name}" style="border:0;width:1440px;height:900px"></iframe>`);
  const p = name === "faulting" ? { html: FAULTING } : name === "typing" ? { html: TYPING } : name === "tables" ? { html: TABLES } : PAGES.find((x) => x.name === name);
  res.end(pageOf(p));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}`;

let failed = 0;
const say = (m) => process.stdout.write(`[page-engine] ${m}\n`);
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let browser, page;
if (ELECTRON) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "page-engine-"));
  const main = path.join(dir, "main.cjs");
  fs.writeFileSync(main, `const{app,BrowserWindow}=require("electron");app.commandLine.appendSwitch("no-sandbox");app.disableHardwareAcceleration();app.whenReady().then(()=>{new BrowserWindow({show:true,width:1500,height:980}).loadURL("about:blank")});`);
  browser = await _electron.launch({ executablePath: createRequire(import.meta.url)("electron"), args: ["--no-sandbox", main] });
  page = await browser.firstWindow();
} else {
  browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
}

const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

async function open(name) {
  await page.goto(`${base}/host/${name}`, { waitUntil: "load" });
  const frame = page.frames()[1];
  await frame.waitForLoadState("load");
  const p = PAGES.find((x) => x.name === name);
  if (!p) return frame;
  const views = (readPageViews(fs.readFileSync(path.join(ROOT, p.file), "utf8")).views?.choices ?? []).map((c) => ({ name: c.name, values: c.values.map((v) => [v.value, v.shows ?? ""]) }));
  await page.evaluate((views) => document.querySelector("iframe").contentWindow.postMessage({ mantaPins: { mode: false, marks: [], views } }, "*"), views);
  await frame.evaluate(lib);
  // an animation would move things between two readings of the same page
  await frame.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
  await frame.evaluate(async ([board, name]) => {
    await window.__t.settle();
    document.querySelectorAll(board).forEach((el, i) => el.setAttribute("data-manta-board", el.querySelector(".bname")?.textContent ?? "Board " + (i + 1)));
    if (name === "example") {
      // the example carries its own names on every element; a real page does not
      document.querySelectorAll("[data-n], [data-k]").forEach((el) => { el.removeAttribute("data-n"); el.removeAttribute("data-k"); });
      document.querySelector("[data-manta-board]").parentElement.parentElement.setAttribute("data-manta-canvas", "");
    }
    await window.__t.settle();
  }, [p.board, name]);
  return frame;
}

say(`${ELECTRON ? "Electron" : "Chromium"} ${await page.evaluate(() => navigator.userAgent.match(/Chrome\/([\d.]+)/)[1])}, seed ${SEED}`);

for (const p of PAGES) {
  say(`---- ${p.name}: ${p.file}`);
  const runs = [
    ["200 random edits, then none", { kind: "none" }, false],
    ["the same after the page redrew itself", { kind: "redraw", code: p.redraw }, false],
    ["the same after a text ticked", { kind: "tick" }, false],
    ["the same with moveBefore removed", { kind: "none" }, true],
  ];
  for (const [title, between, noMove] of runs) {
    const frame = await open(p.name);
    const r = await frame.evaluate(roundTrip, [SEED, between, noMove, p.refit]);
    check(`${title}: the page is exactly as before`, !r.left && r.changed && r.kept !== false && r.wrong === 0, `${r.kept === null ? "" : `preview still on the ticked element: ${r.kept}, `}${r.made} edits, ${r.shown} of ${r.listed} changed elements shown at the end, ${r.wrong} on another element, page differed: ${r.changed}, moveBefore: ${r.moveBefore}${r.still ? `, the page moves by itself: ${r.still}` : ""}${r.left ? `, left: ${r.left}` : ""}`);
  }

  let frame = await open(p.name);
  const d = await frame.evaluate(describeAll, p.screens);
  check("describe then here: the same element, or a refusal", d.wrong === 0, `${d.parts} parts over ${p.screens.length} screens, refused ${d.refused} (${((100 * d.refused) / d.parts).toFixed(1)}%), wrong ${d.wrong}`);
  check("no part's name is empty", d.noName === 0);
  if (p.name === "freestyle") say(`names on the first screen: ${d.names.join(" | ")}`);

  frame = await open(p.name);
  const s = await frame.evaluate(acrossScreens, p.screens);
  check("an edit never shows on another screen's element, and is back with its screen", s.violations === 0 && s.lost === 0, `${s.edits} edits, ${s.elsewhere} shown on another screen as the same thing, ${s.violations} on something else, ${s.containers} on a container that now reads otherwise, ${s.lost} not back${s.examples.length ? `: ${s.examples.join("; ")}` : ""}`);

  frame = await open(p.name);
  const n = await frame.evaluate(laterVersion, SEED);
  for (const [kind, r] of Object.entries(n)) check(`later version, ${kind}: no wrong hit`, r.wrong === 0, `tried ${r.tried}, found ${r.found}, wrong ${r.wrong}${r.examples.length ? `: ${r.examples.join("; ")}` : ""}`);

  frame = await open(p.name);
  const rows = await frame.evaluate(sameVersionRows, SEED);
  for (const [kind, r] of Object.entries(rows)) check(`this version, ${kind}: no preview on another part`, r.wrong === 0, `tried ${r.tried}, found ${r.found}, wrong ${r.wrong}${r.examples.length ? `: ${r.examples.join("; ")}` : ""}`);

  frame = await open(p.name);
  const time = await frame.evaluate(timing, SEED);
  say(`one apply, ${time.changes} changes (${time.elements} elements, ${time.parts} parts): median ${time.median} ms, worst ${time.worst} ms; finding alone ${time.find} ms`);
}

say("---- typing in a moved panel, and a grid");
{
  const frame = await open("typing");
  await frame.evaluate(() => {
    const { locate, layer } = window.__engine;
    const panel = document.getElementById("panel");
    window.__move = [{ key: "c", target: locate.describe(panel), edits: { place: { to: { in: locate.ref(document.getElementById("to")), before: null }, seq: 1 } } }];
    layer.apply(window.__move);
  });
  // a real click: it is what gives the frame the keyboard. One sent before a new frame is ready for input reaches nothing (seen in Electron): click until the field has it.
  for (let i = 0; i < 50 && !(await frame.evaluate(() => document.activeElement.id === "q")); i++) {
    await frame.click("#q");
    await page.waitForTimeout(100);
  }
  const active = () => frame.evaluate(() => [document.activeElement.id, document.activeElement.value, document.activeElement.selectionStart, document.getElementById("panel").parentElement.id].join());
  // as fast as a person types
  await page.keyboard.type("hello", { delay: 100 });
  check("typing in a moved panel arrives whole, the caret kept", (await active()) === "q,hello,5,to", await active());
  await page.keyboard.press("ArrowLeft");
  const after = await frame.evaluate(() => {
    const { locate, layer } = window.__engine;
    const q = document.getElementById("q");
    const at = () => [document.activeElement.id, q.selectionStart].join();
    locate.describe(q);
    const described = at();
    layer.apply([]);
    const undone = at();
    layer.apply(window.__move);
    return [described, undone, at()].join(";");
  });
  check("describing, undoing and applying keep the focus and the caret", after === "q,4;q,4;q,4", after);
  const slot = await frame.evaluate(() => {
    const c2 = document.getElementById("c2").getBoundingClientRect();
    const s = window.__engine.parts.slotAt(c2.left - 5, c2.top + 30, document.getElementById("p"));
    return s && [s.p.getAttribute("data-manta-board"), s.b && s.b.id, s.ax].join();
  });
  check("a drop between two cards under a full-row item lands between them", slot === "B,c2,x", String(slot));
}

say("---- tables sorted by the page");
{
  const frame = await open("tables");
  const r = await frame.evaluate(() => {
    const L = window.__engine.locate;
    const out = { parts: 0, refused: 0, wrong: 0, lost: 0, kept: 0 };
    for (const body of document.querySelectorAll("tbody")) {
      const rows = Array.from(body.children);
      const parts = Array.from(body.querySelectorAll("td, button")).map((el) => ({ el, target: L.describe(el), row: el.closest("tr") }));
      out.parts += parts.length;
      out.refused += parts.filter((p) => !p.target).length;
      // the page redraws its rows: the same markup, in another order
      const draw = (order) => (body.innerHTML = order.map((tr) => tr.outerHTML).join(""));
      const rowName = (el) => el.closest("tr").cells[0].textContent;
      for (const order of [rows.slice().sort((a, b) => a.cells[0].textContent.localeCompare(b.cells[0].textContent)), rows.slice().reverse()]) {
        draw(order);
        for (const p of parts) {
          const hit = p.target && L.here(p.target).el;
          if (hit && rowName(hit) !== p.row.cells[0].textContent) out.wrong++;
          else if (hit) out.kept++;
        }
        draw(rows);
        out.lost += parts.filter((p) => p.target && !L.here(p.target).el).length;
      }
    }
    return out;
  });
  check("a sorted table: no preview on another row, and each is back with the order", r.parts > 0 && !r.refused && !r.wrong && !r.lost, `${r.parts} parts, refused ${r.refused}, shown on their own row while sorted ${r.kept}, on another row ${r.wrong}, not back ${r.lost}`);
}

say("---- a page that redraws in answer to us");
const frame = await open("faulting");
const faults = await frame.evaluate(async () => {
  const { locate, layer } = window.__engine;
  const faults = [];
  layer.onFault((why) => faults.push(why));
  layer.apply([{ key: "c", target: locate.describe(document.getElementById("p")), edits: { size: { to: { w: 200 } } } }]);
  for (let i = 0; i < 60; i++) await new Promise((ok) => requestAnimationFrame(ok));
  return faults;
});
await frame.click("#b");
check("it raises the fault once and the page stays usable", faults.join() === "redraws" && (await frame.textContent("#b")) === "pressed", faults.join());
check("no script error in any page", errors.length === 0, errors.slice(0, 3).join("; "));

await browser.close();
server.close();
process.exit(failed ? 1 : 0);
