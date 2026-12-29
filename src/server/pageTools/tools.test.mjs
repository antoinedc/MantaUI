// The toolbar (spec 2026-12-28-visual-mockups.md §7.1; plan task T5): when there is one, which tools it has, and that a press or a letter only ASKS the app. The SHIPPED script in jsdom, which has no
// layout: the gestures are checked in a real browser, scripts/visual/page-tools.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { PAGE_TOOLS_SCRIPT } from "./index.mjs";

const SOURCE = PAGE_TOOLS_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
const BOARDS = `<main><section data-manta-board="One"><h2>One</h2></section></main>`;
const wait = () => new Promise((ok) => setTimeout(ok, 40));

async function boot(body) {
  const { window } = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const { document } = window;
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
  const told = [];
  const app = { postMessage: (m) => told.push(m) };
  const heard = [];
  new Function("window", "document", "parent", SOURCE)(window, document, app);
  // the page's own listeners, added after the script as a page's are
  for (const type of ["click", "keydown"]) document.addEventListener(type, () => heard.push(type), true);
  document.dispatchEvent(new window.Event("DOMContentLoaded"));
  await wait();
  const tools = async (over = {}) => {
    const e = new window.Event("message");
    e.data = { mantaTools: { v: 1, tool: "use", can: "all", latest: 4, dark: false, foot: 0, ack: 0, changes: [], views: [], ...over } };
    e.source = app;
    window.dispatchEvent(e);
    await wait();
  };
  const host = () => document.querySelector("[data-manta-tools]");
  const names = () => [...shadow.querySelectorAll('[aria-label="Tools"] button')].map((b) => b.dataset.tool);
  const button = (name) => shadow.querySelector(`button[data-tool="${name}"]`);
  const press = (name) => { button(name).focus(); button(name).dispatchEvent(new window.MouseEvent("click", { bubbles: true, composed: true, cancelable: true })); };
  const key = (name, k, init = {}) => { button(name).focus(); button(name).dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true, composed: true, cancelable: true, ...init })); };
  const asked = () => told.splice(0).filter((m) => m.tool || m.step);
  return { window, document, tools, host, names, button, press, key, asked, heard, status: () => shadow.querySelector(".status").textContent };
}

test("no message, or `can: \"none\"`: no toolbar, and it goes away again", async () => {
  const f = await boot(BOARDS);
  assert.equal(f.host(), null);
  await f.tools({ can: "none", tool: "move" });
  assert.equal(f.host(), null);
  await f.tools();
  assert.ok(f.host());
  await f.tools({ can: "none" });
  assert.equal(f.host(), null);
});

test("a mockup without a canvas has no Hand; a page with no board has only Use and Comment", async () => {
  const mockup = await boot(BOARDS);
  await mockup.tools();
  assert.deepEqual(mockup.names(), ["use", "move", "text", "comment", "draw"]);
  const plain = await boot("<p>A report</p>");
  await plain.tools();
  assert.deepEqual(plain.names(), ["use", "comment"]);
});

test("a press and a letter ask the app for the tool and change nothing themselves; the page hears neither", async () => {
  const f = await boot(BOARDS);
  await f.tools();
  f.press("move");
  assert.deepEqual(f.asked(), [{ tool: { ask: "move" } }]);
  assert.equal(f.button("use").getAttribute("aria-pressed"), "true");
  f.key("use", "t");
  f.key("use", "p");
  assert.deepEqual(f.asked(), [{ tool: { ask: "text" } }, { tool: { ask: "pen" } }]);
  assert.deepEqual(f.heard, []);
});

test("undo and redo keys are sent to the app", async () => {
  const f = await boot(BOARDS);
  await f.tools({ tool: "move" });
  f.key("move", "z", { ctrlKey: true });
  f.key("move", "z", { ctrlKey: true, shiftKey: true });
  f.key("move", "y", { metaKey: true });
  assert.deepEqual(f.asked(), [{ step: "undo" }, { step: "redo" }, { step: "redo" }]);
});

test("on an older version Move, Text and Draw are disabled, and a press says why", async () => {
  const f = await boot(BOARDS);
  await f.tools({ can: "old" });
  assert.deepEqual(["use", "move", "text", "comment", "draw"].map((n) => f.button(n).getAttribute("aria-disabled")), [null, "true", "true", null, "true"]);
  f.press("move");
  assert.equal(f.status(), "This is an older version. Open v4 to edit.");
  assert.deepEqual(f.asked(), []);
});
