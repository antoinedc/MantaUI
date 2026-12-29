// One press asked by the app (spec 2026-12-29-mockups-by-voice-technical.md §2.5): the SHIPPED `PAGE_TOOLS_SCRIPT` run as the frame runs it, in a jsdom page whose own script switches screens.
// jsdom lays nothing out: an element with `data-box="left top width height"` is there, any other at the origin; an ancestor with `data-clip` hides what is outside its box. Real layout and real input: scripts/visual/wm-voice-press-electron.cjs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { viewsKit } from "../pageViewsScript.mjs";
import { PAGE_TOOLS_SCRIPT } from "./index.mjs";
import { pressKit } from "./press.mjs";

const SOURCE = PAGE_TOOLS_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
const wait = (ms = 40) => new Promise((ok) => setTimeout(ok, ms));

const PAGE = `<!doctype html><html><head><style>.off{display:none}</style></head><body><main data-manta-board="One" data-box="0 0 500 500">
<select id="state" data-manta-control="state"><option value="ok">Usual</option><option value="full">Full</option><option value="dead">Dead</option><option value="error">Error</option><option value="far">Far</option></select>
<button id="compact" data-manta-control="density" data-manta-value="compact" aria-pressed="false">Compact</button>
<button id="ring" data-manta-control="ring">Ring</button><button id="mute" data-manta-control="mute">Mute</button>
<input type="radio" id="big" name="s" data-manta-control="size" data-manta-value="big"><input type="radio" name="s" data-manta-control="size" data-manta-value="small" checked>
<p id="words" data-box="0 0 100 20">Some words</p>
<section data-result="s-ok">Usual</section><section data-result="s-full" class="off">Full</section><section data-result="s-error" class="off">Error <button id="retry" data-manta-control="retry">Try again</button></section>
<section data-result="s-far" class="off" data-box="0 5000 100 100">Far</section>
</main><script>
  var $ = (id) => document.getElementById(id);
  const show = (name) => { for (const s of document.querySelectorAll("section[data-result]")) s.classList.toggle("off", s.dataset.result !== name); };
  $("state").addEventListener("change", (e) => { window.__heard = (window.__heard || 0) + 1; if (e.target.value !== "dead") show("s-" + e.target.value); });
  $("retry").addEventListener("click", () => show("s-ok"));
  $("compact").addEventListener("click", () => { document.body.dataset.density = "compact"; });
  $("ring").addEventListener("click", () => { $("words").textContent = "Rang"; });
</script></body></html>`;

const VIEWS = [
  { name: "state", values: [["ok", "s-ok"], ["full", "s-full"], ["dead", "s-dead"], ["error", "s-error"], ["far", "s-far"]] },
  { name: "density", values: [["compact", ""]] },
  { name: "size", values: [["big", ""], ["small", ""]] },
];
const ACTIONS = [
  { name: "retry", shows: "s-ok", when: [["state", "error"]] },
  { name: "ring", shows: "", when: [] },
  { name: "mute", shows: "", when: [] },
  { name: "lost", shows: "", when: [] },
];
const value = (choice, v) => ({ kind: "value", choice, value: v });
const action = (name) => ({ kind: "action", action: name });

/** The browser's side that jsdom lacks: rectangles, and an `IntersectionObserver` that answers once with what of each element is in the window and in every `data-clip` box around it. */
function layOut(window, { drawn = true } = {}) {
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
  window.Element.prototype.getBoundingClientRect = function () {
    return rect(...(this.getAttribute("data-box") ?? "0 0 10 10").split(" ").map(Number));
  };
  const visible = (el) => {
    let { left, top, right, bottom } = el.getBoundingClientRect();
    const boxes = [rect(0, 0, window.innerWidth, window.innerHeight)];
    for (let n = el.parentElement; n; n = n.parentElement) if (n.hasAttribute("data-clip")) boxes.push(n.getBoundingClientRect());
    for (const b of boxes) [left, top, right, bottom] = [Math.max(left, b.left), Math.max(top, b.top), Math.min(right, b.right), Math.min(bottom, b.bottom)];
    return rect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
  };
  window.IntersectionObserver = class {
    constructor(tell) { this.tell = tell; this.targets = []; }
    observe(el) {
      if (!drawn) return;
      if (this.targets.push(el) === 1) window.setTimeout(() => this.targets.length && this.tell(this.targets.map((t) => ({ target: t, boundingClientRect: t.getBoundingClientRect(), intersectionRect: visible(t) }))), 0);
    }
    disconnect() { this.targets = []; }
  };
}

async function boot({ page = PAGE, drawn } = {}) {
  const { window } = new JSDOM(page, { runScripts: "dangerously", pretendToBeVisual: true });
  const { document } = window;
  layOut(window, { drawn });
  window.Element.prototype.getClientRects = function () { return [this.getBoundingClientRect()]; };
  let shadow = null;
  const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) {
    const root = attach.call(this, { ...init, mode: "open" });
    if (this.hasAttribute("data-manta-tools")) shadow = root;
    return root;
  };
  const open = new Set();
  window.HTMLElement.prototype.showPopover = function () { open.add(this); };
  window.HTMLElement.prototype.hidePopover = function () { open.delete(this); };
  const matches = window.Element.prototype.matches;
  window.Element.prototype.matches = function (s) { return s === ":popover-open" ? open.has(this) : matches.call(this, s); };
  // jsdom's events are not trusted; a listener added before the script, so first in line, stands in for the browser for a person's own
  const trusted = new WeakSet();
  for (const type of ["click", "input", "change", "keydown"]) {
    window.addEventListener(type, (e) => { if (trusted.has(e)) e[Object.getOwnPropertySymbols(e).find((s) => String(s) === "Symbol(impl)")].isTrusted = true; }, true);
  }
  const told = [];
  const app = { postMessage: (m) => told.push(m) };
  new Function("window", "document", "parent", SOURCE)(window, document, app);
  document.dispatchEvent(new window.Event("DOMContentLoaded"));
  await wait();

  const send = (data, source = app) => { const e = new window.Event("message"); e.data = data; e.source = source; window.dispatchEvent(e); };
  const $ = (id) => document.getElementById(id);
  const person = (el, type = "click", init = {}) => {
    const Type = type === "keydown" ? window.KeyboardEvent : window.MouseEvent;
    const e = new Type(type, { bubbles: true, cancelable: true, composed: true, ...init });
    trusted.add(e);
    el.dispatchEvent(e);
  };
  let seq = 0;
  /** `ageMs` 0: the words just ended, so nothing before them can refuse. */
  const press = async (what, { ageMs = 0, ...over } = {}) => {
    const mine = ++seq;
    send({ mantaPress: { v: 1, seq: mine, ageMs, views: VIEWS, actions: ACTIONS, press: what, ...over } });
    for (let i = 0; i < 100; i++) {
      const found = told.find((m) => m.pressed?.seq === mine);
      if (found) {
        const { seq: _seq, ...rest } = found.pressed;
        return rest;
      }
      await wait(20);
    }
    return null;
  };
  return { window, document, $, send, told, press, person, shadow: () => shadow };
}
const verdict = (v) => ({ verdict: v });

test("every verdict comes from the page itself: done, already, not done, changed, selected, needs and gone", async () => {
  const f = await boot();
  assert.deepEqual(await f.press(value("state", "ok")), verdict("already"));
  assert.deepEqual(await f.press(value("state", "full")), verdict("done"));
  assert.deepEqual(await f.press(value("state", "dead")), verdict("not-done"), "a control wired to nothing");
  assert.deepEqual(await f.press(value("density", "compact")), verdict("changed"), "no result named, something changed");
  assert.deepEqual(await f.press(value("size", "small")), verdict("selected"));
  assert.deepEqual(await f.press(action("ring")), verdict("changed"));
  assert.deepEqual(await f.press(action("mute")), verdict("not-done"), "an action wired to nothing");
  assert.deepEqual(await f.press(action("lost")), verdict("gone"), "no such button");
  assert.deepEqual(await f.press(action("unknown")), verdict("gone"));
  assert.deepEqual(await f.press(value("state", "nowhere")), verdict("gone"));
  f.$("compact").disabled = true;
  assert.deepEqual(await f.press(value("density", "compact")), verdict("gone"), "a disabled control");
});

test("an action before its prerequisite says which choice, and nothing is set for him; on it, the action is pressed", async () => {
  const f = await boot();
  assert.deepEqual(await f.press(action("retry")), { verdict: "needs", choice: "state" });
  assert.equal(f.window.__heard, undefined);
  assert.deepEqual(await f.press(value("state", "error")), verdict("done"));
  assert.deepEqual(await f.press(action("retry")), verdict("done"));
});

test("an action whose button is hidden is gone", async () => {
  const f = await boot();
  f.$("ring").style.display = "none";
  assert.deepEqual(await f.press(action("ring")), verdict("gone"));
  assert.equal(f.$("words").textContent, "Some words");
});

test("used by a person since the words: nothing is pressed (click, input, change, Enter and Space)", async () => {
  for (const [type, init] of [["click"], ["input"], ["change"], ["keydown", { key: "Enter" }], ["keydown", { key: " " }]]) {
    const f = await boot();
    await wait(80);
    f.person(f.$("words"), type, init);
    assert.deepEqual(await f.press(value("state", "full"), { ageMs: 60 }), verdict("stale"), type);
    assert.equal(f.window.__heard, undefined, "the control's own handler was not called");
  }
});

test("a use before the words, a script's own event, another key and an earlier voice press don't refuse", async () => {
  const f = await boot();
  await wait(900);
  f.person(f.$("words"));
  await wait(120);
  f.$("words").click(); // the page's own script, not a person
  f.person(f.$("words"), "keydown", { key: "a" });
  assert.deepEqual(await f.press(value("state", "full"), { ageMs: 60 }), verdict("done"));
  // a browser marks the input and change that follow a scripted radio click as trusted: a radio with no handler, looked at for 600 ms
  assert.deepEqual(await f.press(value("size", "big"), { ageMs: 60 }), verdict("not-done"));
  // the words of this one ended before that press did
  assert.deepEqual(await f.press(value("state", "ok"), { ageMs: 700 }), verdict("done"));
});

test("loaded after the words (a reload): nothing is pressed", async () => {
  const f = await boot();
  assert.deepEqual(await f.press(value("state", "full"), { ageMs: 60_000 }), verdict("stale"));
  assert.equal(f.window.__heard, undefined);
});

test("a text being typed in place: nothing is pressed", async () => {
  const f = await boot();
  f.send({ mantaTools: { v: 1, tool: "text", can: "all", latest: 1, dark: false, foot: 0, ack: 0, changes: [] } });
  await wait();
  f.window.document.elementsFromPoint = () => [f.$("words")];
  const glass = f.shadow().querySelector(".glass");
  f.shadow().elementFromPoint = () => glass;
  f.person(glass, "click", { clientX: 5, clientY: 5, detail: 1 });
  await wait();
  assert.equal(f.$("words").hasAttribute("contenteditable"), true, "typing has started");
  assert.deepEqual(await f.press(value("state", "full")), verdict("typing"));
  assert.equal(f.window.__heard, undefined);
});

test("with Move and Comment on the press reaches the page's control", async () => {
  for (const tool of ["move", "comment"]) {
    const f = await boot();
    f.send({ mantaPins: { mode: tool === "comment", show: true, marks: [] } });
    f.send({ mantaTools: { v: 1, tool, can: "all", latest: 1, dark: false, foot: 0, ack: 0, changes: [] } });
    await wait();
    assert.deepEqual(await f.press(action("ring")), verdict("changed"), tool);
    assert.equal(f.$("words").textContent, "Rang", tool);
  }
});

test("a result out of sight that nothing brings back is 'not done', never 'done'", async () => {
  const f = await boot();
  assert.deepEqual(await f.press(value("state", "far")), verdict("not-done"));
  assert.deepEqual(await f.press(value("state", "far")), verdict("not-done"), "already there, but out of sight");
});

test("a result below the window is scrolled to", async () => {
  const f = await boot();
  const section = f.document.querySelector('[data-result="s-far"]');
  section.scrollIntoView = () => section.setAttribute("data-box", "0 0 100 100");
  assert.deepEqual(await f.press(value("state", "far")), verdict("done"));
});

test("a message from anyone else, or not in the shape, presses nothing and is not answered", async () => {
  const f = await boot();
  const good = { v: 1, seq: 99, ageMs: 0, views: VIEWS, actions: ACTIONS, press: value("state", "full") };
  f.send({ mantaPress: good }, { postMessage() {} });
  for (const over of [{ v: 2 }, { seq: -1 }, { ageMs: "0" }, { views: null }, { actions: [{ name: "x" }] }, { press: { kind: "link" } }, { press: value("state", 3) }]) f.send({ mantaPress: { ...good, ...over } });
  await wait(100);
  assert.equal(f.window.__heard, undefined);
  assert.deepEqual(f.told.filter((m) => m.pressed), []);
});

/** `pressKit` on its own, with a stand-in for the boards' canvas: what is inside `view` is seen, and `refit` does `back`. */
async function onBoards(back) {
  const { window } = new JSDOM(`<main><select data-manta-control="state"><option value="ok">Usual</option></select><p data-result="s-ok" data-box="900 0 50 50">Far off the boards</p></main>`, { pretendToBeVisual: true });
  const el = window.document.querySelector("p");
  layOut(window);
  let refits = 0;
  const canvas = { ours: () => false, info: () => ({ cv: null }), clip: () => ({ left: 0, top: 0, right: 500, bottom: 500 }), refit: () => { refits++; back(el); } };
  const told = [];
  const app = { postMessage: (m) => told.push(m.pressed) };
  pressKit(window, window.document, app, canvas, { typing: () => false }, viewsKit(window, window.document));
  await wait(); // loaded before the words
  const e = new window.Event("message");
  e.data = { mantaPress: { v: 1, seq: 1, ageMs: 0, views: [{ name: "state", values: [["ok", "s-ok"]] }], actions: [], press: { kind: "value", choice: "state", value: "ok" } } };
  e.source = app;
  window.dispatchEvent(e);
  for (let i = 0; i < 100 && !told.length; i++) await wait(20);
  return { told, refits };
}

test("boards moved away are fitted back before the result is called shown; still out of them, it is 'not done'", async () => {
  assert.deepEqual(await onBoards((el) => el.setAttribute("data-box", "10 10 50 50")), { told: [{ seq: 1, verdict: "already" }], refits: 1 });
  // out of sight both times it is looked for: before the press, and after it
  assert.deepEqual(await onBoards(() => {}), { told: [{ seq: 1, verdict: "not-done" }], refits: 2 });
});

test("an edit's preview is still there after a press, with Use, Move and Comment on", async () => {
  for (const tool of ["use", "move", "comment"]) {
    const f = await boot();
    const target = {
      board: "One", shape: "p", name: "Words", screen: null,
      anchor: { tag: "p", path: "html > body > main > p", text: "Some words", quote: { exact: "Some words", prefix: "", suffix: "" }, ox: 0, oy: 0 },
    };
    const changes = [{ key: "chg_0123456789abcdef", n: 1, target, draw: null, edits: { text: { from: "Some words", to: "Other words" } } }];
    f.send({ mantaTools: { v: 1, tool, can: "all", latest: 1, dark: false, foot: 0, ack: 0, changes } });
    await wait(100);
    assert.equal(f.$("words").textContent, "Other words", `${tool}: previewed`);
    assert.deepEqual(await f.press(value("state", "full")), verdict("done"), tool);
    await wait(100);
    assert.equal(f.$("words").textContent, "Other words", `${tool}: still previewed`);
  }
});

/** One action per way a result can be there and not seen: clipped by a box its button opens (or nothing opens), or still moving into the window. */
const HIDDEN = `<!doctype html><html><body>
<button data-manta-control="open" data-manta-shows="r-open">open</button><button data-manta-control="dead" data-manta-shows="r-dead">dead</button>
<button data-manta-control="slide" data-manta-shows="r-slide">slide</button><button data-manta-control="pulse" data-manta-shows="r-pulse">pulse</button>
<div id="fold" data-clip data-box="0 100 500 0"><p data-result="r-open" data-box="0 110 100 20">Details</p></div>
<div data-clip data-box="0 100 500 0"><p data-result="r-dead" data-box="0 110 100 20">Dead details</p></div>
<div data-result="r-slide" data-box="0 900 100 60" hidden>Slides in</div>
<div id="box" style="overflow-x: auto; overflow-y: auto"><div id="frame" style="overflow-x: hidden; overflow-y: hidden"><p data-result="r-pulse" data-box="0 900 100 20" hidden>Pulses</p></div></div>
<script>
  window.hits = [];
  const $ = (s) => document.querySelector(s);
  $('[data-manta-control="open"]').onclick = () => { hits.push("open"); $("#fold").setAttribute("data-box", "0 100 500 100"); };
  $('[data-manta-control="dead"]').onclick = () => hits.push("dead");
  $('[data-manta-control="slide"]').onclick = () => {
    const el = $('[data-result="r-slide"]');
    el.hidden = false;
    let top = 900;
    const step = () => { top -= 40; el.setAttribute("data-box", "0 " + top + " 100 60"); if (top > 700) setTimeout(step, 30); };
    setTimeout(step, 30);
  };
  $('[data-manta-control="pulse"]').onclick = () => {
    const el = $('[data-result="r-pulse"]');
    el.hidden = false;
    let n = 0;
    (function beat() { if (++n < 70) { el.setAttribute("data-box", "0 " + ((window.scrolled ? 300 : 900) + n) + " 100 20"); setTimeout(beat, 20); } })();
  };
</script></body></html>`;
const SHOWN = ["open", "dead", "slide", "pulse"].map((name) => ({ name, shows: `r-${name}`, when: [] }));
const hidden = async (opts) => {
  const f = await boot({ page: HIDDEN, ...opts });
  const moves = [];
  for (const el of f.document.querySelectorAll("[data-result]")) el.scrollIntoView = () => moves.push(el.dataset.result);
  return { ...f, moves, ask: (name, over) => f.press(action(name), { actions: SHOWN, views: [], ...over }) };
};

test("a result its box clips away is pressed for, not 'already'; once opened it is 'done', and asked again 'already' with nothing pressed", async () => {
  const f = await hidden();
  assert.deepEqual(await f.ask("open"), verdict("done"));
  assert.deepEqual(await f.ask("open"), verdict("already"));
  assert.deepEqual([...f.window.hits], ["open"]);
});

test("a button wired to nothing on a clipped result is 'not done'", async () => {
  const f = await hidden();
  assert.deepEqual(await f.ask("dead"), verdict("not-done"));
  assert.deepEqual([...f.window.hits], ["dead"]);
});

test("a result still moving in is waited for, and the view is not moved", async () => {
  const f = await hidden();
  assert.deepEqual(await f.ask("slide"), verdict("done"));
  assert.deepEqual(f.moves, []);
});

test("a result that never stops moving is still scrolled to before the answer", async () => {
  const f = await hidden();
  const el = f.document.querySelector('[data-result="r-pulse"]');
  el.scrollIntoView = () => { f.window.scrolled = true; el.setAttribute("data-box", "0 300 100 20"); };
  assert.deepEqual(await f.ask("pulse"), verdict("done"));
});

test("moving to a result scrolls the boxes a person can scroll, never one that only clips", async () => {
  const f = await hidden();
  const [box, frame] = [f.$("box"), f.$("frame")];
  f.document.querySelector('[data-result="r-pulse"]').scrollIntoView = () => { box.scrollTop = 7; frame.scrollTop = 9; };
  await f.ask("pulse");
  assert.deepEqual([box.scrollTop, frame.scrollTop], [7, 0]);
});

test("a use while the first look is still going: nothing is pressed", async () => {
  const f = await hidden();
  await wait(80);
  const asked = f.ask("dead", { ageMs: 60 });
  await wait(10);
  f.person(f.document.body);
  assert.deepEqual(await asked, verdict("stale"));
  assert.deepEqual([...f.window.hits], []);
});

test("a window that isn't drawn gives no verdict", async () => {
  const f = await hidden({ drawn: false });
  assert.equal(await f.ask("open"), null);
});

test("in Full size a result on the element around the boards is seen, and the view is left as it is", async () => {
  const { window } = new JSDOM(`<div data-result="s-ok"><div id="canvas">boards</div></div>`, { pretendToBeVisual: true });
  layOut(window);
  const cv = window.document.getElementById("canvas");
  let refits = 0;
  // as the canvas's own `clip` in Full size: what is not inside it is behind it
  const canvas = { ours: () => false, info: () => ({ cv }), clip: (el) => (cv.contains(el) ? cv.getBoundingClientRect() : { left: 0, top: 0, right: 0, bottom: -1 }), refit: () => refits++ };
  const told = [];
  const app = { postMessage: (m) => told.push(m.pressed) };
  pressKit(window, window.document, app, canvas, { typing: () => false }, viewsKit(window, window.document));
  await wait(); // loaded before the words
  window.document.querySelector("[data-result]").setAttribute("data-box", "0 40 500 50");
  const e = new window.Event("message");
  e.data = { mantaPress: { v: 1, seq: 1, ageMs: 0, views: [{ name: "state", values: [["ok", "s-ok"]] }], actions: [], press: { kind: "value", choice: "state", value: "ok" } } };
  e.source = app;
  window.dispatchEvent(e);
  for (let i = 0; i < 100 && !told.length; i++) await wait(20);
  assert.deepEqual([told, refits], [[{ seq: 1, verdict: "already" }], 0]);
});

test("a box still opening by a transition is waited for: the view is not moved under it", async () => {
  const f = await hidden();
  let running = [];
  f.document.getAnimations = () => running;
  // the result's own rectangle stays put while the box around it grows
  f.document.querySelector('[data-manta-control="open"]').onclick = () => {
    running = [{ playState: "running", effect: { target: f.$("fold"), getComputedTiming: () => ({ endTime: 250 }) } }];
    setTimeout(() => { running = []; f.$("fold").setAttribute("data-box", "0 100 500 100"); }, 250);
  };
  assert.deepEqual(await f.ask("open"), verdict("done"));
  // moved once by the look before the press, never while the box was opening
  assert.deepEqual(f.moves, ["r-open"]);
});
