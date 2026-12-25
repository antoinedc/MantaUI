// The height script on ordinary pages (#241): a `min-height` in viewport units is held at the card's starting size, and content the page hides is not measured. The SHIPPED string is run in a jsdom document.
// jsdom lays nothing out, so the layout is written on the elements: `data-bottom` (where an element's box ends), `data-scroll` / `data-client` (scrollHeight / clientHeight) and `data-px-height` /
// `data-px-max-height` (what `computedStyleMap` says in px). A Range's box ends where the lowest element inside it ends, hidden or not, as a browser's does.

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { HEIGHT_SCRIPT } from "./framedHtml.mjs";

const SOURCE = HEIGHT_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A stylesheet's or an element's declarations: `{ "min-height": "100vh !important" }`. */
function style(declared) {
  const values = new Map();
  for (const [p, v] of Object.entries(declared)) values.set(p, [v.replace(/\s*!important$/, ""), v.endsWith("!important") ? "important" : ""]);
  return {
    getPropertyValue: (p) => values.get(p)?.[0] ?? "",
    getPropertyPriority: (p) => values.get(p)?.[1] ?? "",
    setProperty: (p, v, priority) => void values.set(p, [v, priority]),
  };
}
const read = (s, p) => `${s.getPropertyValue(p)}${s.getPropertyPriority(p) ? " !important" : ""}`;

async function boot(body, { innerHeight = 240, name = "", rules = [], typedOm = true } = {}) {
  const { window } = new JSDOM(`<!doctype html><html><head></head><body style="margin:0">${body}</body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const doc = window.document;
  const env = { innerHeight, innerWidth: 600, content: null };
  Object.defineProperty(window, "innerHeight", { configurable: true, get: () => env.innerHeight });
  Object.defineProperty(window, "innerWidth", { configurable: true, get: () => env.innerWidth });
  window.name = name;
  Object.defineProperty(doc, "styleSheets", { configurable: true, get: () => [{ cssRules: rules }] });
  const bottomOf = (n) => (n.nodeType === 1 ? Math.max(Number(n.dataset.bottom ?? 0), ...[...n.childNodes].map(bottomOf)) : 0);
  window.Range.prototype.getBoundingClientRect = function () {
    const inside = [...this.startContainer.childNodes].slice(this.startOffset, this.endOffset);
    const bottom = env.content ?? Math.max(0, ...inside.map(bottomOf));
    return { width: bottom ? 10 : 0, height: bottom, bottom };
  };
  const proto = window.Element.prototype;
  proto.getBoundingClientRect = function () {
    const bottom = Number(this.dataset.bottom ?? 0);
    return { width: bottom ? 10 : 0, height: bottom, bottom };
  };
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return Number(this.dataset.scroll ?? 0); } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get() { return Number(this.dataset.client ?? 0); } });
  if (typedOm) {
    proto.computedStyleMap = function () {
      return { get: (p) => {
        const v = this.getAttribute(`data-px-${p}`);
        return v === null ? { value: "auto" } : { unit: "px", value: Number(v) };
      } };
    };
  }
  const told = [];
  const frames = [];
  new Function("window", "document", "parent", "ResizeObserver", "MutationObserver", "requestAnimationFrame", "setTimeout", "getComputedStyle", "Date", SOURCE)(
    window, doc, { postMessage: (m) => told.push(m.height) }, undefined, window.MutationObserver, (f) => frames.push(f), () => {}, window.getComputedStyle.bind(window), Date,
  );
  const frame = () => frames.splice(0).forEach((f) => f());
  // past the document's own `load`, which counts as a change to the page
  if (doc.readyState !== "complete") await new Promise((r) => window.addEventListener("load", r));
  frame();
  return {
    window, doc, env, told, frame,
    /** The app resized the frame (the window's own `resize` event), and the next animation frame. */
    resize(height, width = env.innerWidth) {
      env.innerHeight = height;
      env.innerWidth = width;
      window.dispatchEvent(new window.Event("resize"));
      frame();
    },
    /** The mutation observer delivers, then the next animation frame. */
    async settle() {
      await tick();
      frame();
    },
    variable: () => [...doc.head.querySelectorAll("style")].map((s) => s.textContent),
  };
}

const page = () => [
  { style: style({ "min-height": "100vh", height: "100vh" }) },
  { style: style({ "min-block-size": "calc(100dvh - 60px) !important" }) },
  { cssRules: [{ style: style({ "min-height": "50svh" }), cssRules: [{ style: style({ "min-height": "12.5lvh" }) }] }] },
];
const HELD = "body > * { --manta-vh: 2.4px }";

test("when the frame takes the height it was told, min-height and min-block-size in viewport units are held at the card's starting size", async () => {
  const rules = page();
  const f = await boot('<div data-bottom="550">x</div>', { rules });
  const inline = style({ "min-height": "90vh" });
  Object.defineProperty(f.doc.body.firstChild, "style", { value: inline });
  f.doc.body.firstChild.setAttribute("style", "min-height: 90vh");
  assert.equal(read(rules[0].style, "min-height"), "100vh", "nothing is touched at load");
  assert.deepEqual(f.told, [550]);

  f.resize(550);

  assert.equal(read(rules[0].style, "min-height"), "calc(100 * var(--manta-vh, 1vh))");
  assert.equal(read(rules[0].style, "height"), "100vh", "a height stays the page's");
  assert.equal(read(rules[1].style, "min-block-size"), "calc(calc(100 * var(--manta-vh, 1dvh)) - 60px) !important");
  assert.equal(read(rules[2].cssRules[0].style, "min-height"), "calc(50 * var(--manta-vh, 1svh))");
  assert.equal(read(rules[2].cssRules[0].cssRules[0].style, "min-height"), "calc(12.5 * var(--manta-vh, 1lvh))");
  assert.equal(read(inline, "min-height"), "calc(90 * var(--manta-vh, 1vh))");
  // on the body's children only: a centred `body { min-height: 100vh }` keeps following the frame
  assert.deepEqual(f.variable(), [HELD]);
});

test("a second hold does nothing", async () => {
  const rules = page();
  const f = await boot('<div data-bottom="550">x</div>', { rules });
  f.resize(550);
  const once = read(rules[0].style, "min-height");
  f.env.content = 600;
  f.doc.body.appendChild(f.doc.createElement("i"));
  f.resize(600);
  assert.equal(read(rules[0].style, "min-height"), once);
  assert.deepEqual(f.variable(), [HELD]);
});

test("the full view is untouched: a frame that does not follow the height it was told, or already had it (a 100vh page dragged by a pixel), keeps the page's styles", async () => {
  const rules = page();
  const f = await boot('<div data-bottom="500">x</div>', { rules, innerHeight: 500 });
  assert.deepEqual(f.told, [500]);
  f.resize(501);
  f.resize(720);
  f.resize(640, 800);
  assert.equal(read(rules[0].style, "min-height"), "100vh");
  assert.deepEqual(f.variable(), []);
});

test("a card that comes back is named with its starting size and holds from the start", async () => {
  const rules = page();
  const f = await boot('<div data-bottom="550">x</div>', { rules, innerHeight: 550, name: "manta-start:240" });
  assert.equal(read(rules[0].style, "min-height"), "calc(100 * var(--manta-vh, 1vh))");
  assert.deepEqual(f.variable(), [HELD]);
});

test("a style the page adds later is held too, and the script's own edits are not a change to the page", async () => {
  const rules = page();
  const f = await boot('<div data-bottom="550">x</div>', { rules });
  f.resize(550);
  await tick();
  // growth that only the frame made: still not told, so the script's own <style> did not count as the page changing
  f.env.content = 600;
  f.resize(560);
  assert.deepEqual(f.told, [550]);

  const late = { style: style({ "min-height": "80vh" }) };
  rules.push(late);
  f.doc.body.appendChild(f.doc.createElement("i"));
  await f.settle();
  assert.equal(read(late.style, "min-height"), "calc(80 * var(--manta-vh, 1vh))");
  assert.deepEqual(f.told, [550, 600]);
});

test("a page change still waiting when the hold starts is still handled", async () => {
  const f = await boot('<div data-bottom="550">x</div>', { rules: page() });
  f.doc.body.appendChild(f.doc.createElement("i"));
  f.env.content = 700;
  f.resize(550); // the same task: the observer has not delivered the change yet
  await f.settle();
  assert.deepEqual(f.told, [550, 700]);
});

const measured = async (body, options) => (await boot(body, options)).told[0];

test("the content of a closed details is not measured; an open one is", async () => {
  const inside = '<summary>Q</summary><p data-bottom="374">answer</p>';
  assert.equal(await measured(`<div><details data-bottom="72">${inside}</details></div>`), 72);
  assert.equal(await measured(`<details open data-bottom="374">${inside}</details>`), 374);
});

test("what follows a hidden part, beside it or above it in the tree, is still measured", async () => {
  const closed = '<details data-bottom="40"><p data-bottom="900">a</p></details>';
  assert.equal(await measured(`<p data-bottom="20">a</p><div data-bottom="150">${closed}<p data-bottom="130">b</p></div><p data-bottom="180">c</p>`), 180);
  assert.equal(await measured(`<div data-bottom="50">${closed}<p data-bottom="90">overflows its parent</p></div>`), 90);
});

test("the content of a clipped box of height 0 (a collapsed panel) is not measured", async () => {
  assert.equal(await measured('<div style="overflow-y:hidden" data-bottom="118" data-scroll="392" data-client="0"><p data-bottom="510">t</p></div>'), 118);
  assert.equal(await measured('<div style="overflow-y:visible" data-bottom="118" data-scroll="392" data-client="0"><p data-bottom="510">t</p></div>'), 510, "visible overflow is seen");
  assert.equal(await measured('<div style="overflow-y:hidden" data-bottom="118" data-scroll="392" data-client="100"><p data-bottom="510">t</p></div>'), 510, "a fixed-height clipped box still counts its text");
});

test("the rows past the edge of a scrolling box with a height or max-height of its own are not measured", async () => {
  const box = (attrs) => `<div style="overflow-y:auto" data-bottom="136" data-scroll="1000" data-client="120" ${attrs}><p data-bottom="1214">t</p></div>`;
  assert.equal(await measured(box('data-px-height="120"')), 136);
  assert.equal(await measured(box('data-px-max-height="120"')), 136);
  assert.equal(await measured(box("")), 1214, "no height of its own");
  assert.equal(await measured(box('data-px-height="120"'), { typedOm: false }), 1214, "no computedStyleMap: the rule is skipped");
  assert.equal(await measured('<details data-bottom="40"><p data-bottom="900">a</p></details>', { typedOm: false }), 40);
});

// a browser computes `60vh` to px, so only the declaration says whether a scrolling box follows the frame (the card would collapse if such a box's rows were left out)
const list = (computed, attrs = "") => `<div data-bottom="40">head</div><div class="l" style="overflow-y:auto" data-bottom="184" data-scroll="1200" data-client="144" data-px-${computed}="144" ${attrs}><p data-bottom="1238">rows</p></div>`;
const rule = (selectorText, declared) => ({ selectorText, style: style(declared) });

test("a scrolling box sized by the viewport is measured, before and after the frame is resized", async () => {
  const sized = {
    "max-height": [rule(".l", { "max-height": "60vh" })],
    height: [rule("div.l", { height: "calc(100vh - 60px)" })],
    "in a media rule": [{ cssRules: [rule(".l", { height: "50dvh" })] }],
    "a variable with a viewport fallback": [rule(".l", { "max-height": "var(--unset, 60vh)" })],
    "block-size": [rule(".l", { "max-block-size": "70vmin" })],
    "a nested rule": [{ ...rule("main", {}), cssRules: [rule("main:scope .l", { height: "60vh" })] }],
    "declarations nested after a rule": [{ ...rule(".l", {}), cssRules: [{ style: style({ height: "60vh" }) }] }],
  };
  for (const [name, rules] of Object.entries(sized)) {
    const f = await boot(list(name === "max-height" ? "max-height" : "height"), { rules });
    assert.deepEqual(f.told, [1238], name);
    f.resize(1238);
    f.doc.body.appendChild(f.doc.createElement("i"));
    await f.settle();
    assert.deepEqual(f.told, [1238], `${name}, after a resize and a page change`);
  }
});

test("a scrolling box sized by the viewport in its own style is measured", async () => {
  const f = await boot(list("height"));
  Object.defineProperty(f.doc.querySelector(".l"), "style", { value: style({ height: "60vh" }) });
  f.doc.body.appendChild(f.doc.createElement("i"));
  await f.settle();
  assert.deepEqual(f.told, [184, 1238]);
});

test("a rule for another element, or a min-height in viewport units, does not make a box viewport-sized", async () => {
  const rules = [rule(".other", { height: "60vh" }), rule(".l", { height: "144px", "min-height": "10vh" })];
  assert.equal(await measured(list("height"), { rules }), 184);
});

test("a stylesheet that can't be read may size the box by the viewport: its rows are measured", async () => {
  const unreadable = { get cssRules() { throw new Error("SecurityError"); } };
  assert.equal(await measured(list("height"), { rules: [unreadable] }), 1238);
});

test("a 300 px log stays one height in a frame that is itself 300 px", async () => {
  const f = await boot('<div class="l" style="overflow-y:auto" data-bottom="300" data-scroll="1200" data-client="300" data-px-height="300"><p data-bottom="1200">rows</p></div>', { rules: [rule(".l", { height: "300px" })] });
  f.resize(300);
  for (let i = 0; i < 3; i++) {
    f.doc.body.firstChild.appendChild(f.doc.createElement("i"));
    await f.settle();
  }
  assert.deepEqual(f.told, [300]);
});

test("a variable makes a box viewport-sized only when what it holds does", async () => {
  const rules = [rule(".l", { height: "var(--list)" })];
  const sized = (held) => list("height").replace("overflow-y:auto", `overflow-y:auto; --list: ${held}`);
  assert.equal(await measured(sized("60vh"), { rules }), 1238);
  assert.equal(await measured(sized("calc(100vh - 60px)"), { rules }), 1238);
  assert.equal(await measured(sized("144px"), { rules }), 184, "a log sized by a variable in px");
});

// `calc(100vh - 300px)` in a 240 px card: the list is 0 px tall, and leaving it out would keep the card too short to ever open it
test("a viewport-sized box that the frame leaves 0 px tall is not taken for a collapsed panel", async () => {
  const body = '<div data-bottom="40">head</div><div style="overflow-y:auto" data-bottom="40" data-scroll="1200" data-client="0" data-px-max-height="0"><p data-bottom="1238">rows</p></div>';
  const f = await boot(body);
  assert.deepEqual(f.told, [40], "declared 0 tall, with no viewport-sized declaration, it is a collapsed panel");
  assert.equal(await measured(body.replace("<div style=", '<div class="l" style='), { rules: [rule(".l", { height: "calc(100vh - 300px)" })] }), 1238);
});

// A box sized by something AROUND it (a parent's `80vh`, a `height: 90%` chain, the page's script) says nothing about the viewport itself. It is seen instead: the card's height changes and the box's does too,
// with the same rows. Leaving such a box's rows out would shrink the card, the card the box, and so on down to nothing.
const shelled = (client, overflow = "auto") => `<div data-bottom="40">head</div><div class="shell"><div class="l" style="overflow-y:${overflow}" data-bottom="${40 + client}" data-scroll="1200" data-client="${client}" data-px-max-height="400"><p data-bottom="1238">rows</p></div></div>`;
/** The card changes height and the browser lays the box out again: `client` px tall, with no change to the document. */
async function follow(f, height, client, width) {
  const l = f.doc.querySelector(".l");
  Object.defineProperty(l, "clientHeight", { configurable: true, get: () => client });
  l.getBoundingClientRect = () => ({ width: 10, height: client, bottom: 40 + client });
  f.resize(height, width);
  await f.settle();
}

// `.shell { height: 80vh; display: flex; flex-direction: column } .l { flex: 1; max-height: 400px }`
test("a scrolling box that gets shorter with the card, sized by a box around it, is measured from then on", async () => {
  const f = await boot(shelled(150), { innerHeight: 292 });
  assert.deepEqual(f.told, [190]);
  await follow(f, 190, 68);
  assert.deepEqual(f.told, [190, 1238], "the growth is told although only the frame changed");
  await follow(f, 1238, 400);
  f.doc.body.appendChild(f.doc.createElement("i"));
  await f.settle();
  f.resize(292);
  assert.deepEqual(f.told, [190, 1238]);
});

test("a box the card squeezes to 0 px is not then taken for a collapsed panel", async () => {
  const f = await boot(shelled(150), { innerHeight: 292 });
  await follow(f, 190, 0);
  assert.deepEqual(f.told, [190, 1238]);
});

test("a box that gets taller with the card is measured too", async () => {
  const f = await boot(shelled(150), { innerHeight: 292 });
  await follow(f, 600, 400);
  assert.deepEqual(f.told, [190, 1238]);
});

test("a log that keeps its height while the card changes stays left out", async () => {
  const f = await boot(shelled(120), { innerHeight: 292 });
  await follow(f, 160, 120);
  assert.deepEqual(f.told, [160]);
});

test("a box that changes height because its rows did is not one that follows the card", async () => {
  const f = await boot(shelled(40), { innerHeight: 292 });
  assert.deepEqual(f.told, [80]);
  // rows added, the box grows with them up to its max-height, in the same step as a card resize
  f.doc.querySelector(".l").dataset.scroll = "1300";
  await follow(f, 80, 120);
  assert.deepEqual(f.told, [80, 160]);
});

test("a new width that rewraps the page is not the box following the card", async () => {
  const f = await boot(shelled(150), { innerHeight: 292 });
  await follow(f, 300, 130, 500);
  assert.deepEqual(f.told, [190, 170]);
});

test("a clipped panel that closes while the card shrinks is still a collapsed panel", async () => {
  const f = await boot(shelled(150, "hidden"), { innerHeight: 292 });
  assert.deepEqual(f.told, [1238], "open, its text is counted");
  await follow(f, 190, 0);
  assert.deepEqual(f.told, [1238, 40]);
});

// the start-work mockup: `.frame { max-height: 70vh } .scroll { flex: 1; min-height: 0 }` in a 292 px card leaves the list no room at all, so it is never seen to move
test("a scrolling box squeezed to 0 px from the start is measured: only one declared 0 tall is a closed panel", async () => {
  assert.equal(await measured(shelled(0).replace(' data-px-max-height="400"', "")), 1238);
  assert.equal(await measured(shelled(0)), 1238, "a max-height it never reaches");
  assert.equal(await measured(shelled(0).replace('max-height="400"', 'max-height="0"')), 40);
  assert.equal(await measured(shelled(0).replace('max-height="400"', 'height="0"')), 40);
  assert.equal(await measured(shelled(0, "hidden").replace(' data-px-max-height="400"', "")), 40, "a clipped one is a closed panel as before");
});
