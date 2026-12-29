import assert from "node:assert/strict";
import { test } from "node:test";
import { boot, change } from "./fixtures.mjs";

// a board with a heading, a list of two rows and a toolbar of two buttons side by side
const PAGE = `<div id="plane" data-box="0 0 600 300">
<div data-manta-board="A" id="a" data-box="0 0 300 300">
  <div id="wrap" data-box="0 0 300 40"><h2 data-box="0 0 300 40">Title</h2></div>
  <ul data-box="0 50 300 80"><li id="r1" data-box="0 50 300 40"><b data-box="10 60 50 20">one</b></li><li id="r2" data-box="0 90 300 40">two</li></ul>
  <div id="bar" data-box="0 200 300 50"><button id="x" data-box="10 210 80 30">x</button><button id="y" data-box="100 210 80 30">y</button><script></script></div>
</div>
<div data-manta-board="B" id="b" data-box="300 0 300 300"><p data-box="310 10 100 20">other</p></div>
</div>`;
const id = (el) => el && (el.id || el.localName);

test("a click selects the outer part, one level in once selected, and the deepest when asked", () => {
  const f = boot(PAGE);
  const { pick } = f.parts;
  assert.equal(id(pick(20, 65, false)), "ul");
  assert.equal(id(pick(20, 65, false, f.$("ul"))), "ul");
  assert.equal(id(pick(20, 65, false, f.$("#r2"))), "r1");
  assert.equal(id(pick(20, 65, true)), "b");
  assert.equal(id(pick(5, 5, false)), "h2", "a wrapper with the same box is passed over");
  assert.equal(id(pick(5, 280, false)), "a", "empty board: the board");
  assert.equal(pick(700, 5, false), null);
});

test("down, up and siblings walk the parts, passing over wrappers and scripts", () => {
  const f = boot(PAGE);
  assert.deepEqual(f.parts.down(f.$("#a")).map(id), ["h2", "ul", "bar"]);
  assert.equal(id(f.parts.up(f.$("h2"))), "a");
  assert.equal(f.parts.up(f.$("#a")), null);
  assert.deepEqual(f.parts.siblings(f.$("#x")).map(id), ["x", "y"]);
  assert.deepEqual(f.parts.siblings(f.$("#a")).map(id), ["a", "b"]);
});

test("a drag lands between the parts of the container under it, along its direction", () => {
  const f = boot(PAGE);
  const at = (x, y, el) => {
    const s = f.parts.slotAt(x, y, f.$(el));
    return s && [id(s.p), id(s.b), s.ax];
  };
  assert.deepEqual(at(20, 95, "#x"), ["ul", "r2", "y"], "a button over a row goes into the list");
  assert.deepEqual(at(20, 65, "#r2"), ["ul", "r1", "y"], "over a part of a row, a row still lands beside it");
  assert.deepEqual(at(20, 115, "#r1"), ["ul", null, "y"], "a row never lands in a row");
  assert.deepEqual(at(20, 225, "#y"), ["bar", "x", "x"]);
  assert.deepEqual(at(20, 52, "#x"), ["a", "ul", "y"], "within 8 px of the list's edge the place is beside it");
  assert.equal(f.parts.slotAt(320, 15, f.$("#x")), null, "never into another board");
  assert.deepEqual(at(500, 15, "#a"), ["plane", null, "x"], "a board moves among the boards");
});

test("step walks a move in and out of containers", () => {
  const f = boot(PAGE);
  const to = (el, dir) => {
    const s = f.parts.step(f.$(el), dir);
    return s && [id(s.p), id(s.b)];
  };
  assert.deepEqual(to("#x", 1), ["bar", null], "after its neighbour");
  assert.deepEqual(to("#y", -1), ["bar", "x"]);
  assert.deepEqual(to("#x", -1), ["a", "bar"], "out, before its container");
  assert.deepEqual(to("#bar", -1), ["ul", null], "into the list before it, at its end");
  assert.equal(f.parts.step(f.$("#wrap h2"), -1), null);
  assert.equal(f.parts.same(f.$("#x"), { p: f.$("#bar"), b: f.$("#y") }), true);
});

test("placeOf keeps the slot, the order of the container and words for the person", () => {
  const f = boot(PAGE);
  const p = f.parts.placeOf(f.$("#r2"));
  assert.equal(p.slot.before, null);
  assert.match(p.slot.in.path, /ul:nth-of-type\(1\)$/);
  assert.deepEqual(p.order.map((s) => s.text), ["one", "two"]);
  assert.equal(p.at, 1);
  assert.equal(p.words, "in List, after Row “one”");
  assert.equal(f.parts.placeOf(f.$("#r1")).words, "first in List, before Row “two”");
});

test("a wrapper that only fills its board is passed over, and places are inside it", () => {
  const f = boot(`<div data-manta-board="A" id="a" data-box="0 0 300 300"><div id="fill" data-box="0 0 300 300">
    <h2 data-box="0 0 300 40">Title</h2><p id="p" data-box="0 50 300 40">text</p><p id="q" data-box="0 100 300 40">more</p></div></div>`);
  assert.equal(id(f.parts.pick(5, 60, false)), "p", "the first click lands on something useful");
  assert.deepEqual(f.parts.down(f.$("#a")).map(id), ["h2", "p", "q"]);
  assert.equal(id(f.parts.up(f.$("#p"))), "a");
  const s = f.parts.slotAt(20, 250, f.$("#p"));
  assert.deepEqual([id(s.p), id(s.b)], ["fill", null], "empty space of the wrapper is inside it");
  assert.equal(f.parts.step(f.$("h2"), -1), null, "nothing to step out to");
});

test("a grid whose first item fills its row: a drop between two cards below lands between them", () => {
  const f = boot(`<div data-manta-board="A" data-box="0 0 300 300"><div id="grid" data-box="0 0 300 140">
    <div id="hero" data-box="0 0 300 40">hero</div><div id="c1" data-box="0 50 145 40">one</div><div id="c2" data-box="155 50 145 40">two</div></div>
    <p id="p" data-box="0 200 300 40">text</p></div>`);
  const at = (x, y) => {
    const s = f.parts.slotAt(x, y, f.$("#p"));
    return s && [id(s.p), id(s.b), s.ax];
  };
  assert.deepEqual(at(150, 70), ["grid", "c2", "x"]);
  assert.deepEqual(at(250, 10), ["grid", "hero", "y"], "a full row is before or after by its middle, not its side");
});

test("a control never lands inside another control: it goes beside it, by drag and by arrow keys", () => {
  const holder = (tag, attrs = "") => `<${tag} id="p" ${attrs} data-box="0 0 90 30"><span data-box="10 5 30 20">Run</span><span data-box="50 5 30 20">now</span></${tag}>`;
  for (const [tag, attrs] of [["button", ""], ["a", 'href="#"'], ["summary", ""], ["div", 'role="button"']]) {
    for (const moving of ['<button id="m" data-box="100 0 80 30">Edit</button>', '<input id="m" data-box="100 0 80 30">', '<div class="wraps" id="m" data-box="100 0 80 30"><a href="#">Edit</a></div>']) {
      const f = boot(`<div data-manta-board="A" data-box="0 0 300 100"><div id="bar" data-box="0 0 300 40">${holder(tag, attrs)}${moving}</div></div>`);
      const drag = f.parts.slotAt(30, 15, f.$("#m"));
      assert.deepEqual([id(drag.p), id(drag.b)], ["bar", "p"], `${tag} ${moving}`);
      const step = f.parts.step(f.$("#m"), -1);
      assert.deepEqual([id(step.p), id(step.b)], ["bar", "p"], `${tag} ${moving}: arrow key`);
    }
  }
  // what is no control still goes in, and what is in a control already moves about in it
  const f = boot(`<div data-manta-board="A" data-box="0 0 300 100"><div id="bar" data-box="0 0 300 40">${holder("button")}<i id="m" data-box="100 0 80 30">new</i></div></div>`);
  assert.equal(id(f.parts.slotAt(45, 15, f.$("#m")).p), "p");
  const inside = boot(`<div data-manta-board="A" data-box="0 0 300 100"><a id="p" href="#" data-box="0 0 200 40"><button id="m" data-box="10 5 40 20">a</button><em data-box="60 5 40 20">b</em></a></div>`);
  assert.equal(id(inside.parts.slotAt(95, 15, inside.$("#m")).p), "p");
});

test("a move's words name a container and a neighbour as on the delivered page, without the part moved in", () => {
  const f = boot(`<div data-manta-board="A" data-box="0 0 300 200"><h3 id="h" data-box="0 0 200 30">Run now <em data-box="100 0 50 30">beta</em></h3><p id="m" data-box="0 40 200 30">Edit</p></div>`);
  const el = f.$("#m");
  const place = { from: f.parts.placeOf(el).slot, to: { in: f.locate.ref(f.$("#h")), before: null }, order: [], at: 0, words: "", seq: 0, stuck: false };
  f.layer.apply([change(f.locate.describe(el), { place })]);
  assert.equal(el.parentElement.id, "h");
  assert.equal(f.parts.placeOf(el).words, "in Title “Run now beta”, after Text “beta”");
});
