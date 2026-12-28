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
