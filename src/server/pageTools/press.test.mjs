// One press asked by the app (spec 2026-12-29-mockups-by-voice-technical.md §2.5): the SHIPPED `PAGE_TOOLS_SCRIPT` run as the frame runs it, in a jsdom page whose own script switches screens.
// jsdom lays nothing out: an element with `data-box="left top width height"` is there, any other at the origin. Real layout and real input: scripts/visual/wm-voice-press-electron.cjs.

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

async function boot() {
  const { window } = new JSDOM(PAGE, { runScripts: "dangerously", pretendToBeVisual: true });
  const { document } = window;
  window.Element.prototype.getBoundingClientRect = function () {
    const [left, top, width, height] = (this.getAttribute("data-box") ?? "0 0 10 10").split(" ").map(Number);
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
  };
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
  const { window } = new JSDOM(`<main><p data-result="s-ok" data-box="900 0 50 50">Far off the boards</p></main>`, { pretendToBeVisual: true });
  const el = window.document.querySelector("p");
  window.Element.prototype.getBoundingClientRect = function () {
    const [left, top, width, height] = this.getAttribute("data-box").split(" ").map(Number);
    return { left, top, width, height, right: left + width, bottom: top + height };
  };
  let refits = 0;
  const canvas = { ours: () => false, clip: () => ({ left: 0, top: 0, right: 500, bottom: 500 }), refit: () => { refits++; back(el); } };
  const told = [];
  const app = { postMessage: (m) => told.push(m.pressed) };
  pressKit(window, window.document, app, canvas, { typing: () => false }, viewsKit(window, window.document));
  const e = new window.Event("message");
  e.data = { mantaPress: { v: 1, seq: 1, ageMs: 0, views: [{ name: "state", values: [["ok", "s-ok"]] }], actions: [], press: { kind: "value", choice: "state", value: "ok" } } };
  e.source = app;
  window.dispatchEvent(e);
  await wait();
  return { told, refits };
}

test("boards moved away are fitted back before the result is called shown; still out of them, it is 'not done'", async () => {
  assert.deepEqual(await onBoards((el) => el.setAttribute("data-box", "10 10 50 50")), { told: [{ seq: 1, verdict: "already" }], refits: 1 });
  assert.deepEqual(await onBoards(() => {}), { told: [{ seq: 1, verdict: "not-done" }], refits: 1 });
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
