// The check of a next version (`check.mjs`): a change described on one page, measured on another, and what `outcomeOf` makes of the answer. jsdom lays nothing out, so a size is the
// element's `data-box`; the sizes, the screens and the markers are also checked in a real browser (scripts/visual/page-next-version.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFound, outcomeOf } from "../../shared/pageChanges.mjs";
import { viewsKit } from "../pageViewsScript.mjs";
import { checkKit } from "./check.mjs";
import { boot } from "./fixtures.mjs";

const ID = (n) => `chg_${String(n).padStart(16, "0")}`;
const KEEP = (n) => ID(n).slice(4, 12);

/** A page with the check in it, and the app's side of it. */
function page(body) {
  const f = boot(body);
  const { window, document } = f;
  // the size a page would lay out: the element's own box
  for (const [name, side] of [["offsetWidth", "width"], ["offsetHeight", "height"]]) Object.defineProperty(window.HTMLElement.prototype, name, { get() { return this.getBoundingClientRect()[side]; } });
  const said = [];
  let heard = () => {};
  const pinsApp = f.app;
  const app = { postMessage: (m) => { said.push(m); heard(m); } };
  const bare = (fn) => new Function(`return (${fn.toString()})`)();
  bare(checkKit)(window, document, app, f.pins, bare(viewsKit)(window, document), f.locate, f.parts);
  const post = (data, source = app) => {
    const e = new window.Event("message");
    Object.defineProperty(e, "data", { value: data });
    Object.defineProperty(e, "source", { value: source });
    window.dispatchEvent(e);
  };
  const check = (jobs, views = []) => new Promise((ok, fail) => {
    const late = setTimeout(() => fail(new Error("no answer")), 3000);
    heard = (m) => { if (m.checked) { clearTimeout(late); ok(m.checked.results); } };
    post({ mantaCheck: { v: 1, seq: 7, views, jobs } });
  });
  return { ...f, app: pinsApp, pinsApp, said, post, check, checkApp: app };
}

/** The job for `sel` of `body`, described as the person saw it. `edits` may be made from the page. */
function job(body, sel, edits, n = 1) {
  const f = boot(body);
  const el = f.$(sel);
  const target = f.locate.describe(el);
  assert.ok(target, sel);
  return { id: ID(n), target, edits: typeof edits === "function" ? edits(f, el) : edits };
}

/** Measure one change on `after` and give the box's verdict. */
async function verdict(before, sel, edits, after) {
  const j = job(before, sel, edits);
  const [found] = await page(after).check([j]);
  const ok = checkFound(found);
  assert.ok(ok.ok, ok.reason);
  return { found, ...outcomeOf({ edits: j.edits, draw: null }, found) };
}

const BOARD = ({ h = 40, title = "Sandboxes", go = `<button class="go">Start a sandbox</button>`, foot = `<p class="foot">Sandboxes stop when idle.</p>`, rows = ["web-preview", "api-worker", "docs-build"] } = {}) =>
  `<section data-manta-board="A"><h2 data-box="0 0 200 20">${title}</h2><div class="meter" data-box="0 30 200 ${h}">m</div><ul>${rows.map((r) => `<li>${r}</li>`).join("")}</ul>${go}${foot}</section>`;
const size = (h) => ({ size: { from: { w: 200, h: 40 }, to: { h } } });
const text = (to) => ({ text: { from: "Sandboxes", to } });

test("size: met within 4 px on the changed axis, open with what was measured otherwise", async () => {
  const met = await verdict(BOARD(), ".meter", size(60), BOARD({ h: 63 }));
  assert.deepEqual([met.result, met.found.size], ["built", { w: 200, h: 63 }]);
  const not = await verdict(BOARD(), ".meter", size(60), BOARD({ h: 40 }));
  assert.deepEqual([not.result, not.met], ["open", { size: false }]);
});

test("text: met when it reads the asked words, open when it still reads the old ones", async () => {
  const met = await verdict(BOARD(), "h2", text("Your sandboxes"), BOARD({ title: "Your   sandboxes" }));
  assert.deepEqual([met.result, met.found.text], ["built", "Your sandboxes"]);
  assert.equal((await verdict(BOARD(), "h2", text("Your sandboxes"), BOARD())).result, "open");
});

test("several edits with one unmet stay open", async () => {
  const edits = { size: { from: { w: 180, h: 40 }, to: { w: 200 } }, ...text("Your sandboxes") };
  const out = await verdict(BOARD(), "h2", edits, BOARD());
  assert.deepEqual([out.result, out.met], ["open", { size: true, text: false }]);
});

test("delete: built when nothing of it is left, open when it is still there", async () => {
  const gone = await verdict(BOARD(), ".foot", { gone: true }, BOARD({ foot: "" }));
  assert.deepEqual([gone.result, gone.found.how, gone.found.fewer], ["built", "none", true]);
  assert.equal((await verdict(BOARD(), ".foot", { gone: true }, BOARD())).result, "open");
});

test("delete: a reworded element never reads as deleted", async () => {
  for (const go of [
    `<button class="go">Launch</button>`, // other words
    `<button class="primary">Launch</button>`, // other words and another class
    `<a class="go" href="#">Start a sandbox</a>`, // the same words on another tag
    `<div><button class="wrap go">Launch</button></div>`,
  ]) {
    const out = await verdict(BOARD(), ".go", { gone: true }, BOARD({ go }));
    assert.equal(out.result, "gone", go);
  }
});

test("delete: parts of the same tag deeper in the container don't keep it from being told gone", async () => {
  const pair = `<div><button class="mini">Open</button><button class="mini">Open</button></div>`;
  const out = await verdict(BOARD({ foot: pair }), ".go", { gone: true }, BOARD({ go: "", foot: pair }));
  assert.equal(out.result, "built");
});

test("delete: a part hidden on the page is not shown, so it is gone; a container that went with it decides nothing", async () => {
  assert.equal((await verdict(BOARD(), ".foot", { gone: true }, BOARD({ foot: `<p class="foot" hidden>Sandboxes stop when idle.</p>` }))).result, "built");
  const box = BOARD({ foot: `<div class="note"><p class="foot">Idle ones stop.</p></div>` });
  assert.equal((await verdict(box, ".foot", { gone: true }, BOARD({ foot: "" }))).result, "gone");
});

// ---- one of several alike: the change says how many there were (`target.alike`)

const FOUR = ["web-preview", "api-worker", "docs-build", "test-runner"];
const LIST = (rows, extra = "") => `<section data-manta-board="A"><ul>${rows.map((r) => `<li class="row">${r}</li>`).join("")}${extra}<li class="more">and more</li></ul></section>`;
/** Delete these rows (1-based) of `before`, and what each reads on `after`. */
async function deleted(before, nths, after) {
  const jobs = nths.map((n, i) => job(before, `li:nth-of-type(${n})`, { gone: true }, i + 1));
  const found = await page(after).check(jobs);
  return found.map((f, i) => { assert.ok(checkFound(f).ok); return outcomeOf({ edits: jobs[i].edits, draw: null }, f).result; });
}

test("delete one row of four, or two as two changes: built", async () => {
  assert.equal(job(LIST(FOUR), "li:nth-of-type(2)", { gone: true }).target.alike, 4);
  assert.deepEqual(await deleted(LIST(FOUR), [2], LIST([FOUR[0], FOUR[2], FOUR[3]])), ["built"]);
  assert.deepEqual(await deleted(LIST(FOUR), [2, 3], LIST([FOUR[0], FOUR[3]])), ["built", "built"]);
});

test("delete of a row: nothing deleted, reworded, or swapped for another is never built", async () => {
  assert.deepEqual(await deleted(LIST(FOUR), [2], LIST(FOUR)), ["open"]);
  assert.deepEqual(await deleted(LIST(FOUR), [2], LIST([FOUR[0], "api-server", FOUR[2], FOUR[3]])), ["gone"]);
  assert.deepEqual(await deleted(LIST(FOUR), [2], LIST([FOUR[0], FOUR[2], FOUR[3], "new-one"])), ["gone"]);
  // fewer rows, but the words are still in the list, only with another number or more words round them
  assert.deepEqual(await deleted(LIST(["web 4 min", "api 11 min", "docs"]), [2], LIST(["api 12 min", "docs"])), ["gone"]);
  assert.deepEqual(await deleted(LIST(FOUR), [2], LIST([FOUR[0], "api-worker (stopped)", FOUR[2]])), ["gone"]);
});

test("delete of two rows: one done and the other reworded decides neither; one done and the other untouched decides both", async () => {
  assert.deepEqual(await deleted(LIST(FOUR), [2, 3], LIST([FOUR[0], "docs-site", FOUR[3]])), ["gone", "gone"]);
  // (the engine finds the untouched one only while its neighbours read alike: here it is "not placed", never built)
  assert.deepEqual(await deleted(LIST(FOUR), [2, 3], LIST([FOUR[0], FOUR[2], FOUR[3]])), ["built", "gone"]);
});

test("delete among rows with identical words: the drop in number decides", async () => {
  const same = ["Idle", "Idle", "Idle", "Idle"];
  assert.deepEqual(await deleted(LIST(same), [2], LIST(same.slice(1))), ["built"]);
  assert.deepEqual(await deleted(LIST(same), [2], LIST(same)), ["gone"]);
  assert.deepEqual(await deleted(LIST(same), [2, 3], LIST(same.slice(1))), ["gone", "gone"]);
  assert.deepEqual(await deleted(LIST(same), [2, 3], LIST(same.slice(2))), ["built", "built"]);
});

test("delete of a row: a row that got another class still counts, and renamed rows are not deleted ones", async () => {
  const same = ["Idle", "Idle", "Idle"];
  assert.deepEqual(await deleted(LIST(same), [2], LIST(same).replace('class="row"', 'class="row active"')), ["gone"]);
  assert.deepEqual(await deleted(LIST(same), [2], LIST(same).replaceAll('class="row"', 'class="item"')), ["gone"]);
  // a list with a selected row: it counts when the part is described, so a plain one deleted is still told
  assert.deepEqual(await deleted(LIST(same).replace('class="row"', 'class="row active"'), [2], LIST(same.slice(1)).replace('class="row"', 'class="row active"')), ["built"]);
});

test("delete of one of several alike without the count (an older change) is not decided", async () => {
  const j = job(LIST(FOUR), "li:nth-of-type(2)", { gone: true });
  delete j.target.alike;
  const [found] = await page(LIST([FOUR[0], FOUR[2], FOUR[3]])).check([j]);
  assert.equal(found.fewer, false);
});

test("an element that is gone: nothing is claimed for any edit", async () => {
  for (const edits of [size(60), text("x")]) {
    const out = await verdict(BOARD(), "h2", edits, `<section data-manta-board="A"><p>nothing</p></section>`);
    assert.deepEqual([out.result, out.found.how], ["gone", "none"]);
  }
});

test("two identical elements: found only by the id the agent kept", async () => {
  const twice = (a = "") => `<section data-manta-board="A"><button ${a} data-box="0 0 90 30">Go</button><button data-box="0 40 90 30">Go</button></section>`;
  const edits = { size: { from: { w: 60, h: 30 }, to: { w: 90 } } };
  assert.equal((await verdict(twice(), "button", edits, twice())).result, "gone");
  assert.equal((await verdict(twice(), "button", edits, twice(`data-feedback="chg-${KEEP(1)}"`))).result, "built");
  assert.equal((await verdict(twice(), "button", { gone: true }, twice())).result, "gone");
});

test("what a person can't see is not measured, even under the kept id", async () => {
  const out = await verdict(BOARD(), "h2", text("Yours"), BOARD().replace("<h2 ", `<h2 hidden data-feedback="chg-${KEEP(1)}" `).replace(">Sandboxes</h2>", ">Yours</h2>"));
  assert.deepEqual([out.result, out.found.how, out.found.text], ["gone", "none", undefined]);
});

test("text: a longer text that only starts as asked is not met", async () => {
  const to = "x".repeat(1000);
  const out = await verdict(BOARD(), "h2", text(to), BOARD({ title: `${to}y` }).replace("<h2 ", `<h2 data-feedback="chg-${KEEP(1)}" `));
  assert.deepEqual([out.result, out.found.text.length], ["open", 1000]);
});

// ---- places

const ITEMS = (order) => `<section data-manta-board="A"><div class="bar">${order.map((t) => `<b>${t}</b>`).join("")}</div></section>`;
/** The next version of such a page, with the id the agent was asked to keep on the part that was moved. */
const KEPT = (html) => html.replace("<b>three</b>", `<b data-feedback="chg-${KEEP(1)}">three</b>`);
/** A move of `name` to stand as in `after` (the preview), from the page `before`. */
function moveJob(before, after, name, n = 1) {
  const pick = (f) => [...f.document.querySelectorAll("b")].find((e) => e.textContent === name);
  const from = boot(before);
  const target = from.locate.describe(pick(from));
  const then = boot(after);
  const now = then.parts.placeOf(pick(then));
  return { id: ID(n), target, edits: { place: { from: from.parts.placeOf(pick(from)).slot, to: now.slot, order: now.order, at: now.at, words: now.words, seq: 1, stuck: false } } };
}
const moved = async (j, after) => {
  const [found] = await page(after).check([j]);
  assert.ok(checkFound(found).ok, JSON.stringify(found));
  return { found, ...outcomeOf({ edits: j.edits, draw: null }, found) };
};

test("place: met between the asked neighbours, open where it was, parts only one version has don't count", async () => {
  const old = ITEMS(["one", "two", "three"]);
  const j = moveJob(old, ITEMS(["three", "one", "two"]), "three");
  assert.equal((await moved(j, KEPT(ITEMS(["three", "one", "two"])))).result, "built");
  assert.equal((await moved(j, KEPT(ITEMS(["banner", "three", "one", "two"])))).result, "built");
  const not = await moved(j, old);
  assert.deepEqual([not.result, not.found.place.ok], ["open", false]);
  assert.match(not.found.place.words, /after Text “two”$/);
});

test("place: a neighbour that was renamed leaves it undecided, unless its new words were asked for too", async () => {
  const j = moveJob(ITEMS(["one", "two", "three"]), ITEMS(["one", "three", "two"]), "three");
  const renamed = KEPT(ITEMS(["one", "three", "TWO renamed"]));
  assert.equal((await moved(j, renamed)).result, "gone");
  const rename = job(ITEMS(["one", "two", "three"]), "b:nth-of-type(2)", { text: { from: "two", to: "TWO renamed" } }, 2);
  const results = await page(renamed).check([j, rename]);
  assert.equal(results[0].place.ok, true);
});

test("place: no neighbour left to tell by is undecided, and another container is not the asked one", async () => {
  const j = moveJob(ITEMS(["one", "two", "three"]), ITEMS(["three", "one", "two"]), "three");
  assert.equal((await moved(j, KEPT(ITEMS(["three", "new", "other"])))).found.place.ok, null);
  const two = (a, b) => `<section data-manta-board="A"><div class="x">${a}</div><div class="y">${b}</div></section>`;
  const across = moveJob(two("<b>one</b>", "<b>two</b><b>three</b>"), two("<b>one</b><b>three</b>", "<b>two</b>"), "three");
  assert.equal((await moved(across, KEPT(two("<b>one</b><b>three</b>", "<b>two</b>")))).result, "built");
  assert.equal((await moved(across, KEPT(two("<b>one</b>", "<b>two</b><b>three</b>")))).result, "open");
});

test("place: between exactly the asked neighbours but not at the stored path is undecided, not refused", async () => {
  const j = moveJob(ITEMS(["one", "two", "three"]), ITEMS(["one", "three", "two"]), "three");
  const shifted = KEPT(ITEMS(["one", "three", "two"])).replace('<div class="bar">', '<div><i>new</i></div><div class="bar">');
  assert.equal((await moved(j, shifted)).found.place.ok, null);
});

test("place: none of the asked neighbours is there: not placed, though the stored path still leads to a box", async () => {
  const boxes = (top, one, two) => `<section data-manta-board="A">${top}<div class="act" data-box="0 0 200 50">${one}</div><div class="two" data-box="0 60 200 50">${two}</div></section>`;
  const before = boxes("", "<b>three</b>", "<i>usage</i>");
  const after = boxes("", "", "<i>usage</i><b>three</b>");
  const j = moveJob(before, after, "three");
  // not moved, and a box added above: the stored path of the asked box now means the old one
  const not = await moved(j, KEPT(boxes('<div class="new"><i>header</i></div>', "<b>three</b>", "<i>usage</i>")));
  assert.deepEqual([not.result, not.found.place.ok], ["gone", null]);
  assert.equal((await moved(j, KEPT(after))).result, "built");
  const empty = moveJob(boxes("", "<b>three</b>", ""), boxes("", "", "<b>three</b>"), "three");
  assert.equal((await moved(empty, KEPT(boxes("", "", "<b>three</b>")))).result, "built");
});

// ---- screens

const VIEWS = [{ name: "state", values: [["ready", "r"], ["full", "f"]] }];
const SCREENS = `<button id="ready" data-manta-control="state" data-manta-value="ready" aria-pressed="true">Ready</button><button id="full" data-manta-control="state" data-manta-value="full" aria-pressed="false">Full</button>
<section data-manta-board="A"><div data-result="r"><p class="p" data-box="0 0 100 20">ready words</p></div><div data-result="f" hidden><p class="q" data-box="0 0 100 50">full words</p></div></section>`;
/** jsdom runs no page script: the controls are wired here. */
function screens(body = SCREENS) {
  const p = page(body);
  p.pressed = [];
  p.document.addEventListener("click", (e) => {
    const value = e.target.getAttribute("data-manta-value");
    if (!value) return;
    p.pressed.push(value);
    for (const b of p.document.querySelectorAll("[data-manta-value]")) b.setAttribute("aria-pressed", String(b === e.target));
    for (const r of p.document.querySelectorAll("[data-result]")) r.hidden = r.dataset.result !== value[0];
  });
  return p;
}
const onScreen = (sel, state, h, n) => {
  const f = boot(SCREENS);
  f.views(VIEWS);
  if (state === "full") { f.$('[data-result="r"]').hidden = true; f.$('[data-result="f"]').hidden = false; f.$("#ready").setAttribute("aria-pressed", "false"); f.$("#full").setAttribute("aria-pressed", "true"); }
  return { id: ID(n), target: f.locate.describe(f.$(sel)), edits: { size: { to: { h } } } };
};

test("each screen is set once through the page's controls, and a change without one is measured on the screen the page opened on", async () => {
  const plain = { id: ID(3), target: { ...onScreen(".p", "ready", 20, 3).target, screen: null }, edits: { size: { to: { h: 20 } } } };
  const p = screens();
  const results = await p.check([onScreen(".q", "full", 50, 1), plain, onScreen(".p", "ready", 20, 2), onScreen(".q", "full", 50, 4)], VIEWS);
  assert.deepEqual(results.map((r) => [r.id, r.size?.h]).sort(), [[ID(1), 50], [ID(2), 20], [ID(3), 20], [ID(4), 50]]);
  assert.deepEqual(p.pressed, ["full", "ready"]);
});

test("a screen that can't be set is named and nothing is measured on the one showing", async () => {
  const j = onScreen(".p", "ready", 20, 1);
  j.target.screen = { state: "empty" };
  const gone = { ...j, id: ID(2), edits: { gone: true } };
  const results = await screens().check([j, gone], VIEWS);
  assert.deepEqual(results, [{ id: ID(1), how: "none", screenFailed: ["state"] }, { id: ID(2), how: "none", screenFailed: ["state"] }]);
  assert.deepEqual(results.map((r, i) => outcomeOf({ edits: [j, gone][i].edits, draw: null }, r).result), ["gone", "gone"]);
});

test("only the app's own message in the expected form is answered, and a job in another form is left out", async () => {
  const p = page(BOARD());
  const j = job(BOARD(), "h2", text("x"));
  p.post({ mantaCheck: { v: 1, seq: 1, views: [], jobs: [j] } }, {});
  for (const bad of [null, { v: 2, seq: 1, jobs: [] }, { v: 1, seq: "1", jobs: [] }, { v: 1, seq: 1, jobs: Array(101).fill(j) }]) p.post({ mantaCheck: bad });
  await p.frames(6);
  assert.deepEqual(p.said, []);
  const results = await p.check([null, { id: 1 }, { ...j, edits: { text: {} } }, j]);
  assert.deepEqual(results.map((r) => r.id), [ID(1)]);
  // a note on the whole page has no element: it is answered, with nothing measured
  assert.deepEqual(await p.check([{ id: ID(2), target: null, edits: null }]), [{ id: ID(2), how: "none" }]);
});

// ---- the markers of those changes on the version a person looks at

const mark = (j, find) => ({ key: "k", n: 1, state: "sent", label: "Note 1", anchor: j.target.anchor, ...(find !== undefined ? { find } : {}) });
/** The pins' answer for one mark (the pins talk to the parent `boot` gave them). */
function placedBy(body, m, views) {
  const p = page(body);
  const answers = [];
  p.app.postMessage = (x) => answers.push(x);
  // the check's own parent in these tests is another object: the pins' is the one `boot` made
  const e = new p.window.Event("message");
  Object.defineProperty(e, "data", { value: { mantaPins: { mode: false, marks: [m], ...(views ? { views } : {}) } } });
  Object.defineProperty(e, "source", { value: p.pinsApp });
  p.window.dispatchEvent(e);
  return answers.find((x) => x.placed).placed.results[0].how;
}

test("a mark with `find` is placed by the engine's answer only; one without is placed as before", () => {
  const j = job(BOARD(), ".go", { gone: true });
  // the same words on another tag: the note finder takes it, the engine does not
  const after = BOARD({ go: `<a class="go" href="#">Start a sandbox</a>` });
  assert.equal(placedBy(after, mark(j)), "quote");
  assert.equal(placedBy(after, mark(j, j)), "none");
  assert.equal(placedBy(after, mark(j, { id: ID(1) })), "none");
  assert.equal(placedBy(BOARD(), mark(j, j)), "quote");
});

test("a mark with `find` on another screen is away, and one whose screen the page no longer offers is not placed", () => {
  const j = onScreen(".p", "ready", 20, 1);
  assert.equal(placedBy(SCREENS, mark(j, j), VIEWS), "quote");
  const full = SCREENS.replace('data-result="r"', 'data-result="r" hidden').replace('data-result="f" hidden', 'data-result="f"');
  assert.equal(placedBy(full, mark(j, j), VIEWS), "away");
  assert.equal(placedBy(SCREENS, mark(j, j)), "none");
  // a part that shows on every screen is still placed on its own screen only
  const both = SCREENS.replace("<section data-manta-board=\"A\">", "<section data-manta-board=\"A\"><h2>Title</h2>");
  const title = { ...j, target: { ...j.target, anchor: { tag: "h2", path: "h2", text: "Title", quote: { exact: "Title", prefix: "", suffix: "" }, ox: 0, oy: 0, id: undefined }, shape: "h2" } };
  const titleOn = (body) => placedBy(body.replace("<h2>", `<h2 data-feedback="chg-${KEEP(1)}">`), mark(title, title), VIEWS);
  assert.equal(titleOn(both), "id");
  assert.equal(titleOn(both.replace('aria-pressed="true">Ready', 'aria-pressed="false">Ready').replace('aria-pressed="false">Full', 'aria-pressed="true">Full').replace('data-result="r"', 'data-result="r" hidden').replace('data-result="f" hidden', 'data-result="f"')), "away");
});
