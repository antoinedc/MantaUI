// The in-page end-space script: the SHIPPED string is run, as the frame runs it, in a jsdom document with a stand-in `parent`. jsdom lays nothing out, so the content's end is given to it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { PAGE_END_SCRIPT } from "./pageEndScript.mjs";
import { FRAME_SCRIPTS, withPageScripts, withFrameScripts } from "./framedHtml.mjs";

const SOURCE = PAGE_END_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");

function boot({ top = false, scrollHeight = 2000, clientHeight = 600 } = {}) {
  const { window } = new JSDOM("<!doctype html><html><head><style>body { margin: 0 }</style></head><body><p>Last line</p></body></html>", { runScripts: "outside-only", pretendToBeVisual: true });
  const root = window.document.documentElement;
  Object.defineProperty(root, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(root, "clientHeight", { configurable: true, get: () => clientHeight });
  window.Range.prototype.getBoundingClientRect = () => ({ width: 100, height: 40, bottom: 500 });
  const told = [];
  const app = { postMessage: (message) => told.push(message) };
  new Function("window", "document", "parent", SOURCE)(window, window.document, top ? window : app);
  const send = (data, source = app) => {
    const e = new window.Event("message");
    e.data = data;
    e.source = source;
    window.dispatchEvent(e);
  };
  const room = () => [...window.document.querySelectorAll("manta-end-space")];
  return { window, told, send, room };
}

test("it leaves that much room just past the content's end, answers, and leaves the page's own body alone", () => {
  const f = boot();
  f.send({ mantaEndSpace: { px: 174 } });
  assert.deepEqual(f.told, [{ endSpace: 174 }]);
  const [box] = f.room();
  assert.equal(box.parentNode, f.window.document.documentElement);
  assert.match(box.getAttribute("style"), /position: absolute/);
  assert.match(box.getAttribute("style"), /top: 2000px/);
  assert.match(box.getAttribute("style"), /height: 174px/);
  assert.equal(f.window.document.body.innerHTML, "<p>Last line</p>");
});

test("a page that doesn't scroll yet measures where its content ends, not the viewport", () => {
  const f = boot({ scrollHeight: 600 });
  f.send({ mantaEndSpace: { px: 100 } });
  assert.match(f.room()[0].getAttribute("style"), /top: 500px/);
});

test("asking again keeps one box; 0 takes it away", () => {
  const f = boot();
  f.send({ mantaEndSpace: { px: 100 } });
  f.send({ mantaEndSpace: { px: 120 } });
  assert.equal(f.room().length, 1);
  f.send({ mantaEndSpace: { px: 0 } });
  assert.equal(f.room().length, 0);
});

test("anything malformed, or from another window, is ignored", () => {
  const f = boot();
  f.send({ mantaEndSpace: { px: 100 } }, { postMessage() {} });
  for (const bad of [null, "x", {}, { mantaEndSpace: null }, { mantaEndSpace: 100 }, { mantaEndSpace: {} }, { mantaEndSpace: { px: -1 } }, { mantaEndSpace: { px: 1001 } }, { mantaEndSpace: { px: 1.5 } }, { mantaEndSpace: { px: "100" } }, { mantaEndSpace: { px: 100, more: 1 } }, { mantaEndSpace: { px: 100 }, more: 1 }]) f.send(bad);
  assert.deepEqual(f.told, []);
  assert.equal(f.room().length, 0);
});

test("outside a frame it does nothing", () => {
  const f = boot({ top: true });
  f.send({ mantaEndSpace: { px: 100 } }, f.window);
  assert.equal(f.room().length, 0);
});

test("only a PAGE gets it, never a widget", () => {
  assert.ok(withPageScripts("<body></body>").includes(PAGE_END_SCRIPT));
  assert.ok(!withFrameScripts("<body></body>").includes(PAGE_END_SCRIPT));
  assert.ok(!FRAME_SCRIPTS.includes("mantaEndSpace"));
});
