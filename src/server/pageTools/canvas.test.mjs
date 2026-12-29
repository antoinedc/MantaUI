// Mockup boards in the page (spec 2026-12-28-visual-mockups.md §5): the SHIPPED `PAGE_TOOLS_SCRIPT` run as the frame runs it, in jsdom with a stand-in layout (jsdom has none): a canvas at (20, 60),
// 1000 px wide, boards of 300 x 400 in a row that wraps at the plane's width. What only a real browser can show (real input, the top layer, painting) is `scripts/visual/wm-boards-electron.cjs`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { PAGE_TOOLS_SCRIPT } from "./index.mjs";

const SOURCE = PAGE_TOOLS_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
const boardsHtml = (n) => Array.from({ length: n }, (_, i) => `<section data-manta-board="B${i + 1}"><p data-feedback="p${i + 1}">text ${i + 1}</p><button>go</button></section>`).join("");
const page = (n, { canvas = true } = {}) => `<!doctype html><html><head></head><body><h1>Pick</h1><div ${canvas ? "data-manta-canvas" : ""}><div class="row" style="gap: 20px">${boardsHtml(n)}</div></div><p id="after">after</p></body></html>`;

const wait = (ms = 60) => new Promise((ok) => setTimeout(ok, ms));

async function boot(html, { width = 1100, height = 800, top = false, trust = false } = {}) {
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const size = { width, height };
  Object.defineProperty(window, "innerWidth", { get: () => size.width });
  Object.defineProperty(window, "innerHeight", { get: () => size.height });
  window.scrollTo = () => {};
  const shadows = [];
  const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) { const root = attach.call(this, { ...init, mode: "open" }); shadows.push([this, root]); return root; };
  const open = new Set();
  window.HTMLElement.prototype.showPopover = function () { open.add(this); };
  window.HTMLElement.prototype.hidePopover = function () { open.delete(this); };
  const matches = window.Element.prototype.matches;
  window.Element.prototype.matches = function (s) { return s === ":popover-open" ? open.has(this) : matches.call(this, s); };

  // ---- the stand-in layout
  const canvas = () => document.querySelector("[data-manta-canvas]") ?? document.querySelector(".row")?.parentElement;
  const isFull = () => open.has(canvas());
  const canvasRect = () => (isFull() ? rect(0, 0, size.width, size.height) : rect(20, 60, 1000, parseFloat(canvas().style.height) || 900));
  const rect = (left, top_, w, h) => ({ left, top: top_, width: w, height: h, right: left + w, bottom: top_ + h, x: left, y: top_ });
  const view = () => {
    const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([\d.e-]+)\)/.exec(document.querySelector(".row").style.transform);
    return m ? { x: +m[1], y: +m[2], s: +m[3] } : { x: 0, y: 0, s: 1 };
  };
  const layout = () => {
    const row = document.querySelector(".row");
    const boards = [...row.children];
    const limit = row.style.width === "max-content" ? Infinity : parseFloat(row.style.width) || canvasRect().width;
    let x = 0, y = 0, tallest = 0;
    return boards.map((b) => {
      const margin = parseFloat(b.style.marginTop) || 0;
      if (x && x + 300 > limit) { x = 0; y += tallest; tallest = 0; }
      const box = { el: b, x, y: y + margin, w: 300, h: 400 };
      x += 320;
      tallest = Math.max(tallest, margin + 400 + 20);
      return box;
    });
  };
  window.Element.prototype.getBoundingClientRect = function () {
    if (this === canvas()) return canvasRect();
    const row = document.querySelector(".row");
    if (!row || !row.contains(this)) return rect(0, 0, 100, 20);
    const c = canvasRect(), v = view();
    const at = (x, y, w, h) => rect(c.left + v.x + x * v.s, c.top + v.y + y * v.s, w * v.s, h * v.s);
    if (this === row) return at(0, 0, parseFloat(row.style.width) || 1000, 900);
    const box = layout().find((b) => b.el.contains(this));
    return box.el === this ? at(box.x, box.y, box.w, box.h) : at(box.x + 20, box.y + 20, 200, 30);
  };
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { get() { return this === canvas() ? canvasRect().width : 0; } });
  Object.defineProperty(window.HTMLElement.prototype, "clientHeight", { get() { return this === canvas() ? canvasRect().height : 0; } });

  // jsdom's events are not trusted; a listener added before the script, so first in line, stands in for the browser
  if (trust) window.addEventListener("click", (e) => { e[Object.getOwnPropertySymbols(e).find((s) => String(s) === "Symbol(impl)")].isTrusted = true; }, true);
  const told = [];
  const app = { postMessage: (m) => told.push(m) };
  new Function("window", "document", "parent", SOURCE)(window, document, top ? window : app);
  document.dispatchEvent(new window.Event("DOMContentLoaded"));
  await wait();

  const send = (data, source = app) => { const e = new window.Event("message"); e.data = data; e.source = source; window.dispatchEvent(e); };
  const tools = async (over = {}) => { send({ mantaTools: { v: 1, tool: "use", can: "none", latest: 1, dark: false, foot: 0, ack: 0, changes: [], views: [], ...over } }); await wait(); };
  const fire = (el, type, init = {}) => {
    const Type = type === "wheel" ? window.WheelEvent : type.startsWith("key") ? window.KeyboardEvent : window.MouseEvent;
    const e = new Type(type, { bubbles: true, cancelable: true, composed: true, button: 0, ...init });
    if (type.startsWith("pointer")) Object.defineProperties(e, { pointerId: { value: init.pointerId ?? 1 }, pointerType: { value: init.pointerType ?? "mouse" } });
    el.dispatchEvent(e);
    return e;
  };
  const drag = (el, dx, dy, at = { x: 400, y: 300 }, pointerType) => {
    fire(el, "pointerdown", { clientX: at.x, clientY: at.y, pointerType });
    fire(el, "pointermove", { clientX: at.x + dx, clientY: at.y + dy, pointerType });
    fire(el, "pointerup", { clientX: at.x + dx, clientY: at.y + dy, pointerType });
    return fire(el, "click", { clientX: at.x + dx, clientY: at.y + dy });
  };
  const ui = (attr) => shadows.filter(([h]) => h.isConnected && h.hasAttribute(attr)).flatMap(([, r]) => [...r.querySelectorAll("button,span,div.box")]);
  const resize = async (w, h = size.height) => { size.width = w; size.height = h; window.dispatchEvent(new window.Event("resize")); await wait(); };
  const said = () => told.filter((m) => m.canvas).map((m) => m.canvas);
  const $ = (s) => document.querySelector(s);
  const inside = () => { const c = canvasRect(); return [...document.querySelectorAll("[data-manta-board]")].every((b) => { const r = b.getBoundingClientRect(); return r.left >= c.left - 0.5 && r.right <= c.right + 0.5 && r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5; }); };
  return { window, document, $, view, send, tools, fire, drag, ui, resize, told, said, inside, app };
}

test("the served script is one element with no comment lines, and runs with nothing but window, document and parent", async () => {
  assert.equal(PAGE_TOOLS_SCRIPT.match(/<\/script>/g).length, 1);
  assert.equal(PAGE_TOOLS_SCRIPT.includes("<!--"), false);
  assert.equal(/^\s*(\/\/|\/\*)/m.test(PAGE_TOOLS_SCRIPT), false);
  const f = await boot(page(4)); // a name of a module-level helper would be a ReferenceError here
  await f.tools();
  assert.equal(f.said().length, 1);
});

test("a page with boards is fitted by itself, before any app message: names above the boards, the zoom figure, the canvas clipping", async () => {
  const f = await boot(page(4));
  assert.ok(f.view().s > 0 && f.view().s <= 1.25, String(f.view().s));
  assert.ok(f.inside());
  assert.equal(f.$("[data-manta-canvas]").style.overflow, "clip");
  assert.deepEqual(f.ui("data-manta-canvas-ui").map((e) => e.textContent), ["B1", "B2", "B3", "B4", `${Math.round(f.view().s * 100)}%`]);
  assert.equal(f.ui("data-manta-canvas-ui")[0].getAttribute("aria-label"), "Zoom to B1");
  assert.deepEqual(f.said(), [], "it answers the app only once the app has spoken");
});

test("twelve boards are wrapped into the width that shows them largest, not left as one line", async () => {
  const f = await boot(page(12));
  assert.ok(f.inside());
  assert.notEqual(f.$(".row").style.width, "max-content");
  // wrapped at the canvas's own width they would be shown at 39%; at twice that, 51%
  assert.ok(f.view().s > 0.45, String(f.view().s));
});

test("the answer to mantaTools says boards, narrow, full and zoom, and only the app is heard", async () => {
  const f = await boot(page(3));
  f.send({ mantaTools: { v: 1, tool: "use", do: { seq: 1, kind: "full" } } }, { postMessage() {} });
  assert.deepEqual(f.said(), []);
  await f.tools();
  await f.tools();
  assert.deepEqual(f.said(), [{ v: 1, boards: 3, narrow: false, full: false, zoom: true }]);
});

test("no boards, one board or no canvas mark: the page is left alone and the frame says there is no canvas", async () => {
  for (const [html, boards] of [[page(0), 0], [page(1), 1], [page(3, { canvas: false }), 3]]) {
    const f = await boot(html);
    const before = f.document.body.outerHTML;
    await f.tools({ do: { seq: 1, kind: "full" } });
    assert.equal(f.document.body.outerHTML, before);
    assert.equal(f.$("[data-manta-canvas-ui]"), null);
    assert.deepEqual(f.said(), [{ v: 1, boards, narrow: false, full: false, zoom: false }]);
    assert.equal(f.fire(f.$(".row"), "wheel", { ctrlKey: true, deltaY: -50 }).defaultPrevented, false);
  }
});

test("in the top document nothing happens", async () => {
  const f = await boot(page(4), { top: true });
  assert.equal(f.$(".row").style.transform, "");
  assert.equal(f.$("[data-manta-canvas-ui]"), null);
});

test("below 760 px nothing is transformed and the names are plain labels; wider again, the boards are fitted again", async () => {
  const f = await boot(page(4), { width: 390 });
  const row = f.$(".row");
  assert.equal(row.style.transform, "");
  assert.equal(f.$("[data-manta-canvas]").getAttribute("style"), null);
  assert.deepEqual(f.ui("data-manta-canvas-ui").filter((e) => e.localName === "span").map((e) => e.textContent), ["B1", "B2", "B3", "B4"]);
  await f.tools();
  assert.equal(f.said().at(-1).narrow, true);
  await f.resize(1100);
  assert.ok(f.view().s < 1);
  assert.equal(f.ui("data-manta-canvas-ui")[0].localName, "button");
  assert.equal(f.said().at(-1).narrow, false);
  await f.resize(390);
  assert.equal(row.getAttribute("style"), "gap: 20px", "the page's own style text is back");
});

test("a drag on what is not a control moves the view and does not click; under 4 px it is a click; a drag from a control is the control's", async () => {
  const f = await boot(page(4));
  let clicks = 0;
  f.document.addEventListener("click", () => clicks++);
  const before = f.view();
  f.drag(f.$("p[data-feedback]"), 90, 40);
  assert.deepEqual([f.view().x - before.x, f.view().y - before.y, clicks], [90, 40, 0]);
  await wait(10);
  f.drag(f.$("p[data-feedback]"), 2, 2);
  assert.equal(clicks, 1);
  const here = f.view().x;
  f.drag(f.$("button"), 50, 0);
  assert.deepEqual([f.view().x, clicks], [here, 2]);
});

test("Space + drag moves the view from a control too, and presses nothing", async () => {
  const f = await boot(page(4));
  let pressed = 0;
  f.$("button").addEventListener("click", () => pressed++);
  f.fire(f.$("p"), "pointermove", { clientX: 100, clientY: 100 });
  assert.equal(f.fire(f.document.body, "keydown", { key: " ", code: "Space" }).defaultPrevented, true);
  const before = f.view().x;
  f.drag(f.$("button"), -60, 0);
  f.fire(f.document.body, "keyup", { key: " ", code: "Space" });
  assert.deepEqual([f.view().x - before, pressed], [-60, 0]);
});

test("a finger moving up or down in the page is left to scroll it; sideways it moves the boards", async () => {
  const f = await boot(page(4));
  const before = f.view().x;
  f.drag(f.$("p"), 10, 80, undefined, "touch");
  assert.equal(f.view().x, before);
  f.drag(f.$("p"), 80, 10, undefined, "touch");
  assert.equal(f.view().x - before, 80);
});

test("Ctrl or Cmd + wheel zooms and keeps the point under the pointer; a plain wheel is the page's", async () => {
  const f = await boot(page(4));
  const board = f.$("section");
  const at = { x: 200, y: 200 };
  for (const [deltaY, mod] of [[-100, "ctrlKey"], [-30, "metaKey"], [60, "ctrlKey"]]) {
    const was = board.getBoundingClientRect(), s = f.view().s;
    assert.equal(f.fire(board, "wheel", { [mod]: true, deltaY, clientX: at.x, clientY: at.y }).defaultPrevented, true);
    const is = board.getBoundingClientRect();
    assert.notEqual(f.view().s, s);
    assert.ok(Math.abs(is.left + ((at.x - was.left) / was.width) * is.width - at.x) < 1e-6);
    assert.ok(Math.abs(is.top + ((at.y - was.top) / was.height) * is.height - at.y) < 1e-6);
  }
  const t = f.view();
  assert.equal(f.fire(board, "wheel", { deltaY: 100 }).defaultPrevented, false);
  assert.deepEqual(f.view(), t);
});

test("arrows move, + and - zoom, Shift + 1 and the zoom figure fit again, a name zooms to its board; a text field keeps its keys", async () => {
  const f = await boot(page(4).replace("<button>go</button>", "<input>"));
  const fitted = f.view();
  const press = (key, init = {}) => f.fire(f.document.body, "keydown", { key, code: key, ...init });
  press("ArrowRight");
  assert.equal(f.view().x, fitted.x, "with the pointer elsewhere the arrows are the page's");
  f.fire(f.$("p"), "pointermove", { clientX: 100, clientY: 100 });
  press("ArrowRight");
  press("ArrowDown");
  assert.deepEqual([f.view().x - fitted.x, f.view().y - fitted.y], [-60, -60]);
  press("+");
  assert.ok(f.view().s > fitted.s);
  press("-");
  assert.ok(Math.abs(f.view().s - fitted.s) < 1e-9);
  press("!", { code: "Digit1", shiftKey: true });
  assert.deepEqual(f.view(), fitted);
  f.fire(f.$("input"), "keydown", { key: "ArrowRight", code: "ArrowRight" });
  assert.deepEqual(f.view(), fitted);
  f.ui("data-manta-canvas-ui")[2].click();
  const r = f.$("section:nth-of-type(3)").getBoundingClientRect();
  assert.ok(f.view().s > fitted.s && Math.abs(r.left + r.width / 2 - 520) < 0.5, "the third board is centred");
  f.ui("data-manta-canvas-ui").at(-1).click();
  assert.deepEqual(f.view(), fitted);
});

test("after the person has moved the view a resize does not refit it", async () => {
  const f = await boot(page(4));
  f.drag(f.$("p"), 40, 0);
  const t = f.view();
  await f.resize(900);
  assert.deepEqual(f.view(), t);
});

test("a board added by the page's script is counted and fitted", async () => {
  const f = await boot(page(2));
  await f.tools();
  f.$(".row").insertAdjacentHTML("beforeend", '<section data-manta-board="New">n</section>');
  await wait(100);
  assert.equal(f.said().at(-1).boards, 3);
  assert.equal(f.ui("data-manta-canvas-ui").length, 4);
  assert.ok(f.inside());
});

test("full size puts the canvas over the window with the rest inert, the plain wheel moves the view, and leaving returns the markup exactly", async () => {
  const f = await boot(page(4));
  await f.tools();
  const markup = f.document.documentElement.querySelector("body").outerHTML;
  const root = f.document.documentElement.getAttribute("style"); // (the fitted page keeps the scrollbar's room there)
  await f.tools({ do: { seq: 1, kind: "full" } });
  const canvas = f.$("[data-manta-canvas]");
  assert.equal(canvas.getAttribute("popover"), "manual");
  assert.equal(f.said().at(-1).full, true);
  assert.equal(f.document.documentElement.style.overflow, "hidden", "no scrollbar beside it");
  assert.deepEqual([f.$("h1").hasAttribute("inert"), f.$("#after").hasAttribute("inert"), canvas.hasAttribute("inert")], [true, true, false]);
  const before = f.view();
  assert.equal(f.fire(f.$("p"), "wheel", { deltaY: 100, deltaX: 30 }).defaultPrevented, true);
  assert.deepEqual([f.view().x - before.x, f.view().y - before.y], [-30, -100]);
  f.fire(f.$("p"), "keydown", { key: "Escape", code: "Escape" });
  assert.equal(canvas.getAttribute("popover"), "manual", "Esc does not leave");
  await f.tools({ do: { seq: 2, kind: "unfull" } });
  assert.equal(f.document.body.outerHTML, markup);
  assert.equal(f.document.documentElement.getAttribute("style"), root);
  assert.equal(f.said().at(-1).full, false);
  await f.resize(390);
  assert.equal(f.document.documentElement.getAttribute("style"), null);
});

const mark = { key: "note:1", n: 1, state: "ask", fresh: true, label: "Note 1", anchor: { id: "p1", path: "", ox: 0.5, oy: 0.5, quote: null } };

test("pins follow the boards, are not drawn where the canvas clips them, and are brought into view when asked for", async () => {
  const f = await boot(page(4));
  const pins = async (over = {}) => { f.send({ mantaPins: { mode: false, show: true, marks: [mark], ...over } }); await wait(); };
  const marker = () => f.ui("data-manta-pins").find((e) => e.localName === "button");
  const outline = () => f.ui("data-manta-pins").find((e) => e.localName === "div");
  await pins();
  const left = () => parseFloat(marker().style.left);
  const was = left();
  f.drag(f.$("p"), 70, 0);
  await wait();
  assert.equal(left() - was, 70);
  f.drag(f.$("p"), -2000, 0);
  await wait();
  assert.equal(marker(), undefined);
  assert.equal(outline(), undefined);
  await pins({ reveal: { key: "note:1", seq: 1 } });
  assert.ok(marker(), "the view moved to it");
});

test("while a note is being added a drag moves the boards and places no pin; a name still zooms and places none", async () => {
  const f = await boot(page(4), { trust: true });
  f.send({ mantaPins: { mode: true, marks: [] } });
  const pins = () => f.told.filter((m) => m.pin).length;
  const before = f.view().x;
  f.drag(f.$("p"), 50, 0);
  assert.deepEqual([f.view().x - before, pins()], [50, 0]);
  const s = f.view().s;
  f.ui("data-manta-canvas-ui")[1].click();
  assert.ok(f.view().s > s);
  assert.equal(pins(), 0);
  await wait(10);
  f.drag(f.$("p"), 0, 0);
  assert.equal(pins(), 1, "a click still places one");
});

test("boards re-drawn by the page's script keep the view the person chose, and full size", async () => {
  const f = await boot(page(3));
  await f.tools({ do: { seq: 1, kind: "full" } });
  f.drag(f.$("p"), 40, 0);
  const t = f.view();
  f.$(".row").innerHTML = '<section data-manta-board="X">x</section><section data-manta-board="Y">y</section><section data-manta-board="Z">z</section>';
  await wait(100);
  assert.deepEqual(f.view(), t);
  assert.equal(f.said().at(-1).full, true);
  assert.deepEqual(f.ui("data-manta-canvas-ui").slice(0, 3).map((e) => e.textContent), ["X", "Y", "Z"]);
  assert.ok(f.$("section").style.marginTop, "room for its name");
  f.ui("data-manta-canvas-ui")[1].click();
  const r = f.$("section:nth-of-type(2)").getBoundingClientRect();
  assert.ok(Math.abs(r.left + r.width / 2 - 550) < 0.5, "the name zooms to the new board");
});

test("a note whose screen could not be put back does not move the boards to a spot that isn't shown", async () => {
  const f = await boot(page(4));
  f.$("p").style.display = "none";
  f.drag(f.$("[data-manta-board]"), -2000, 0);
  const before = f.view();
  f.send({ mantaPins: { mode: false, show: true, views: [{ name: "state", values: [["ok", ""], ["full", ""]] }], marks: [{ ...mark, state: "draft", screen: { state: "full" } }], reveal: { key: "note:1", seq: 1 } } });
  await wait();
  assert.equal(f.told.filter((m) => m.spot).at(-1).spot.failed[0], "state", "the note still opens, saying what could not be set");
  assert.deepEqual(f.view(), before);
});
