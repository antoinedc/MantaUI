import assert from "node:assert/strict";
import { test } from "node:test";
import { boot, change } from "./fixtures.mjs";

const PAGE = `<div data-manta-board="A">
  <p class="count" style="color:red">8 of 16 running</p>
  <ul id="one"><li>alpha</li><li>beta</li></ul>
  <ul id="two"><li>gamma</li></ul>
</div>`;

/** A move of `el` to the end of `into`, or before `before`. */
const place = (f, el, into, before, seq = 1) => ({ place: { to: { in: f.locate.ref(into), before: before ? f.locate.ref(before) : null }, seq } });
function everyKind(f) {
  const [alpha, beta] = f.document.querySelectorAll("#one li");
  const t = (el) => f.locate.describe(el);
  return [
    change(t(f.$(".count")), { size: { to: { w: 200, h: 40 } }, text: { from: "8 of 16 running", to: "Eight running" } }, "a"),
    change(t(alpha), place(f, alpha, f.$("#two"), null), "b"),
    change(t(beta), { gone: true }, "c"),
  ];
}

test("apply shows every edit, and an empty list gives back the exact markup", () => {
  const f = boot(PAGE);
  const before = f.document.body.innerHTML;
  const where = f.layer.apply(everyKind(f));
  assert.ok(where.every((w) => w.el));
  assert.equal(f.$(".count").textContent, "Eight running");
  assert.equal(f.$(".count").style.width, "200px");
  assert.equal(f.$(".count").style.getPropertyPriority("width"), "important");
  assert.equal(f.$("#two").textContent.replace(/\s/g, ""), "gammaalpha");
  assert.equal(f.$("#one li").style.display, "none");
  f.layer.apply([]);
  assert.equal(f.document.body.innerHTML, before);
});

test("an element described while previews show is described as delivered, so the edit lands on it", () => {
  const f = boot(PAGE);
  const [alpha, beta] = f.document.querySelectorAll("#one li");
  const first = change(f.locate.describe(alpha), place(f, alpha, f.$("#two"), null), "a");
  f.layer.apply([first]);
  // beta now stands where alpha did; `into` and `alpha` are asked for with the move on screen
  const second = change(f.locate.describe(beta), { size: { to: { w: 200 } } }, "b");
  const where = f.layer.apply([first, second]);
  assert.equal(where[1].el, beta);
  assert.equal(beta.style.width, "200px");
  assert.match(f.locate.ref(alpha).path, /ul#one > li:nth-of-type\(1\)$/);
  assert.equal(alpha.parentElement.id, "two", "and the preview is back");
});

test("a scrolling box keeps its place when a preview moves what is in it", () => {
  const f = boot(PAGE);
  const box = f.$("#one");
  let top = 40;
  Object.defineProperty(box, "scrollTop", { get: () => top, set: (v) => (top = v) });
  // as a browser does when something leaves a scrolling box
  const insert = box.parentElement.insertBefore;
  const alpha = f.$("#one li");
  const two = f.$("#two");
  two.insertBefore = function (node, before) {
    if (node === alpha) top = 0;
    return insert.call(this, node, before);
  };
  f.layer.apply([change(f.locate.describe(alpha), place(f, alpha, two, null))]);
  assert.equal(top, 40);
});

test("a box a shorter preview forced up goes back, unless the person scrolled since", () => {
  const f = boot(PAGE);
  const box = f.$("#one");
  const gone = f.$("#one li");
  let top = 40;
  // it can't scroll past 25 while one of its rows is hidden
  const most = () => (gone.style.display === "none" ? 25 : 100);
  Object.defineProperty(box, "scrollTop", { get: () => Math.min(top, most()), set: (v) => (top = Math.min(v, most())) });
  const list = [change(f.locate.describe(gone), { gone: true })];
  f.layer.apply(list);
  assert.equal(box.scrollTop, 25);
  f.layer.apply(list);
  f.layer.apply([]);
  assert.equal(box.scrollTop, 40);
  f.layer.apply(list);
  box.scrollTop = 10;
  f.layer.apply([]);
  assert.equal(box.scrollTop, 10);
});

test("applying the same list twice writes it once", () => {
  const f = boot(PAGE);
  const list = everyKind(f);
  f.layer.apply(list);
  const once = f.document.body.innerHTML;
  f.layer.apply(list);
  assert.equal(f.document.body.innerHTML, once);
});

test("what the page changed under a preview is the new base", async () => {
  const f = boot(PAGE);
  const p = f.$(".count");
  f.layer.apply([change(f.locate.describe(p), { size: { to: { w: 200 } }, text: { from: "8 of 16 running", to: "Eight running" } })]);
  p.textContent = "12 of 16 running";
  p.style.color = "blue";
  await f.frames();
  assert.equal(p.textContent, "Eight running");
  f.layer.apply([]);
  assert.equal(p.textContent, "12 of 16 running");
  assert.equal(p.getAttribute("style"), "color: blue;");
});

test("words the page wrote into the very text node under a preview are not overwritten by taking it back", () => {
  const f = boot(PAGE);
  const p = f.$(".count");
  f.layer.apply([change(f.locate.describe(p), { text: { from: "8 of 16 running", to: "Eight running" } })]);
  f.layer.pause();
  p.firstChild.data = "12 of 16 running";
  f.layer.clear();
  assert.equal(p.textContent, "12 of 16 running");
});

test("a redraw of the place an element was moved from, or to, leaves no second copy and loses none", async () => {
  const f = boot(PAGE);
  const alpha = f.$("#one li");
  const list = [change(f.locate.describe(alpha), place(f, alpha, f.$("#two"), null))];
  f.layer.apply(list);
  f.$("#one").innerHTML = "<li>alpha</li><li>beta</li>";
  await f.frames();
  f.layer.apply([]);
  assert.equal(f.$("#one").innerHTML, "<li>alpha</li><li>beta</li>");
  assert.equal(f.$("#two").innerHTML, "<li>gamma</li>");
  f.layer.apply([change(f.locate.describe(f.$("#one li")), place(f, f.$("#one li"), f.$("#two"), null))]);
  f.$("#two").innerHTML = "<li>gamma</li>";
  await f.frames();
  f.layer.apply([]);
  assert.equal(f.$("#one").innerHTML, "<li>alpha</li><li>beta</li>");
  assert.equal(f.$("#two").innerHTML, "<li>gamma</li>");
});

test("an element moved out of a box that another move carried into a redrawn part is put back, not dropped", async () => {
  const f = boot(`<div data-manta-board="A"><ul id="one"><li>alpha</li></ul><div id="main"><div id="two"></div></div></div>`);
  const box = f.$("#one");
  const alpha = f.$("#one li");
  f.layer.apply([
    change(f.locate.describe(box), place(f, box, f.$("#two"), null, 1), "a"),
    change(f.locate.describe(alpha), place(f, alpha, f.$("#two"), null, 2), "b"),
  ]);
  f.$("#main").innerHTML = `<div id="two"></div>`;
  await f.frames();
  f.layer.apply([]);
  assert.equal(f.$("#one").innerHTML, "<li>alpha</li>");
});

test("a move whose neighbour is no longer there waits", () => {
  const f = boot(PAGE);
  const alpha = f.$("#one li");
  const list = [change(f.locate.describe(alpha), place(f, alpha, f.$("#two"), f.$("#two li")))];
  f.$("#two").innerHTML = "";
  const before = f.document.body.innerHTML;
  f.layer.apply(list);
  assert.equal(f.document.body.innerHTML, before);
});

test("a preview waits while its element reads as something else, and comes back with it", async () => {
  const f = boot(PAGE);
  const p = f.$(".count");
  f.layer.apply([change(f.locate.describe(p), { size: { to: { w: 200 } } })]);
  p.textContent = "Sandbox limit reached";
  await f.frames();
  assert.equal(p.style.width, "");
  p.textContent = "8 of 16 running";
  await f.frames();
  assert.equal(p.style.width, "200px");
});

test("a page that redraws in answer to us raises the fault once, keeps the page as it is and stays off", async () => {
  const f = boot(PAGE);
  const p = f.$(".count");
  const faults = [];
  f.layer.onFault((why) => faults.push(why));
  // it puts its own width back every time ours appears
  new f.window.MutationObserver(() => { if (p.style.width) p.setAttribute("style", "color:red"); }).observe(p, { attributes: true });
  const list = [change(f.locate.describe(p), { size: { to: { w: 200 } } })];
  f.layer.apply(list);
  await f.frames(40);
  assert.deepEqual(faults, ["redraws"]);
  assert.equal(p.getAttribute("style"), "color:red");
  assert.deepEqual(f.layer.apply(list), []);
  assert.equal(p.getAttribute("style"), "color:red");
});

test("the canvas panning (a style on the plane) is not the page redrawing", async () => {
  const f = boot(`<div data-manta-canvas><div id="plane">${PAGE}</div></div>`);
  const faults = [];
  f.layer.onFault((why) => faults.push(why));
  f.layer.apply([change(f.locate.describe(f.$(".count")), { size: { to: { w: 200 } } })]);
  for (let i = 0; i < 30; i++) {
    f.$("#plane").style.transform = `translate(${i}px, 0px)`;
    await f.frames(1);
  }
  assert.deepEqual(faults, []);
});

test("pause stops watching until resume; clear takes everything back", async () => {
  const f = boot(PAGE);
  const p = f.$(".count");
  const before = f.document.body.innerHTML;
  f.layer.apply([change(f.locate.describe(p), { size: { to: { w: 200 } } })]);
  f.layer.pause();
  p.textContent = "typing";
  await f.frames();
  assert.equal(p.style.width, "200px");
  p.textContent = "8 of 16 running";
  f.layer.resume();
  assert.equal(p.style.width, "200px");
  f.layer.clear();
  assert.equal(f.document.body.innerHTML, before);
  p.textContent = "9 of 16 running";
  await f.frames();
  assert.equal(p.style.width, "");
});

test("a panel moved into an area, a card moved from that area into the panel, the area redrawn: undo leaves one of each", async () => {
  const AREA = `<div id="card">card</div>`;
  const f = boot(`<div data-manta-board="A"><aside><div id="filters"><b>Filters</b></div></aside><main>${AREA}</main></div>`);
  const filters = f.$("#filters");
  const card = f.$("#card");
  f.layer.apply([
    change(f.locate.describe(filters), place(f, filters, f.$("main"), null, 1), "a"),
    change(f.locate.describe(card), place(f, card, filters, null, 2), "b"),
  ]);
  f.$("main").innerHTML = AREA;
  await f.frames();
  f.layer.apply([]);
  assert.equal(f.$("main").innerHTML, AREA);
  assert.equal(f.$("aside").innerHTML, `<div id="filters"><b>Filters</b></div>`);
});

test("a field in a moved element keeps the focus and the caret through every pass", async () => {
  const f = boot(`<div data-manta-board="A"><div id="panel"><input id="q" value="hello"><div contenteditable="true" id="e">words</div></div><div id="to"></div></div>`);
  const input = f.$("#q");
  const move = change(f.locate.describe(f.$("#panel")), place(f, f.$("#panel"), f.$("#to"), null));
  input.focus();
  input.setSelectionRange(2, 4);
  const at = () => [f.document.activeElement.id, input.selectionStart, input.selectionEnd];
  f.layer.apply([move]);
  assert.deepEqual(at(), ["q", 2, 4], "applying");
  f.$("h1, #to").append(f.document.createElement("i"));
  await f.frames();
  assert.deepEqual(at(), ["q", 2, 4], "a pass the page caused");
  f.locate.describe(f.$("#e"));
  assert.deepEqual(at(), ["q", 2, 4], "describing");
  f.layer.apply([]);
  assert.deepEqual(at(), ["q", 2, 4], "undoing");
  const edit = f.$("#e");
  edit.tabIndex = 0;
  edit.focus();
  f.window.getSelection().setBaseAndExtent(edit.firstChild, 1, edit.firstChild, 3);
  f.layer.apply([move]);
  assert.equal(f.document.activeElement, edit);
  assert.equal(String(f.window.getSelection()), "or");
});
